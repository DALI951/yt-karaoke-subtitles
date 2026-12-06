(function (root, factory) {
  const exported = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.YTKT = root.YTKT || {};
    root.YTKT.geminiTranslator = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1/interactions';
  const INTERACTIONS_V1BETA_ENDPOINT =
    'https://generativelanguage.googleapis.com/v1beta/interactions';

  const MODEL_THINKING_LEVELS = {
    'gemini-3.5-flash-lite': 'minimal',
    'gemini-3.1-flash-lite': 'minimal',
    'gemini-3.6-flash': 'minimal',
    'gemini-3.5-flash': 'minimal',
    'gemini-4-hydrogen': 'low',
    'gemma-4-31b-it': null,
    'gemma-4-26b-a4b-it': null,
  };

  // Ordered fast fallback chain if the primary model hits a temporary 503/429 high-demand spike
  const FAST_FALLBACK_ORDER = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-4-hydrogen',
    'gemma-4-31b-it',
  ];

  // Multimodal video-understanding fallback chain (supports YouTube URL video input on v1beta)
  const VIDEO_FALLBACK_ORDER = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-4-hydrogen',
  ];

  // Expected Unicode script ranges for distinct non-Latin target languages
  const TARGET_SCRIPT_REGEX = {
    ar: /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/,
    ur: /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/,
    fa: /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/,
    he: /[\u0590-\u05FF]/,
    iw: /[\u0590-\u05FF]/,
    ru: /[\u0400-\u04FF]/,
    hi: /[\u0900-\u097F]/,
    ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
    ko: /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/,
    zh: /[\u4E00-\u9FFF\u3400-\u4DBF]/,
  };

  const REPAIR_JSON_SCHEMA = {
    type: 'object',
    properties: {
      translations: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer', description: 'Exact 0-based index of the input line.' },
            t: { type: 'string', description: 'Translated text strictly in the target language.' },
          },
          required: ['i', 't'],
        },
      },
    },
    required: ['translations'],
  };

  function getFallbackChain(primaryModel, videoMode) {
    const order = videoMode ? VIDEO_FALLBACK_ORDER : FAST_FALLBACK_ORDER;
    const primary = primaryModel && order.includes(primaryModel) ? primaryModel : order[0];
    return [primary, ...order.filter((m) => m !== primary)];
  }

  /**
   * Detects whether a model output forgot to translate the source line and echoed the
   * original language instead (e.g., returned English text when targetLang is Arabic!).
   */
  function isUntranslatedEcho(sourceText, translatedText, sourceLangCode, targetLangCode) {
    const src = String(sourceText || '').trim();
    const out = String(translatedText || '').trim();
    if (!out) return true;

    const srcBase = String(sourceLangCode || '').toLowerCase().split(/[-_]/)[0];
    const tgtBase = String(targetLangCode || '').toLowerCase().split(/[-_]/)[0];
    if (!tgtBase || (srcBase && srcBase === tgtBase)) return false;

    // Ignore pure sound symbols / numbers / punctuation (e.g. "♪", "123", "...")
    const srcLettersOnly = src.replace(/[^\p{L}]/gu, '');
    if (srcLettersOnly.length < 2) return false;

    const scriptRe = TARGET_SCRIPT_REGEX[tgtBase];
    if (scriptRe) {
      // If target language has a distinct non-Latin script (Arabic, Japanese, Russian, etc.)
      // and output has ZERO characters in that script while still containing >=2 foreign letters,
      // the model forgot to translate it!
      if (!scriptRe.test(out)) {
        const outForeignLetters = out.replace(/[^\p{L}]/gu, '');
        if (outForeignLetters.length >= 2) {
          return true;
        }
      }
      return false;
    }

    // For Latin-script target languages (e.g., en -> fr/es/de), flag verbatim multi-word echoes
    const srcWords = src
      .toLowerCase()
      .replace(/[^\p{L}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    if (srcWords.length >= 3) {
      const normSrc = src.toLowerCase().replace(/\s+/g, ' ').trim();
      const normOut = out.toLowerCase().replace(/\s+/g, ' ').trim();
      if (normSrc === normOut) return true;
    }

    return false;
  }

  /**
   * Deduplicates repeated lines (e.g. song choruses!) before sending to Gemini.
   */
  function deduplicateCuesForTranslation(cues) {
    const uniqueByKey = new Map();
    const uniqueItems = [];

    for (const cue of cues) {
      if (!cue || typeof cue.text !== 'string') continue;
      const key = cue.text.trim();
      if (!key) continue;

      if (uniqueByKey.has(key)) {
        const entry = uniqueByKey.get(key);
        entry.allIds.push(cue.id);
        if (typeof cue.startMs === 'number' && cue.startMs < entry.firstStartMs) {
          entry.firstStartMs = cue.startMs;
        }
      } else {
        const entry = {
          id: cue.id,
          text: key,
          firstStartMs: typeof cue.startMs === 'number' ? cue.startMs : 0,
          endMs: typeof cue.endMs === 'number' ? cue.endMs : 0,
          allIds: [cue.id],
        };
        uniqueByKey.set(key, entry);
        uniqueItems.push(entry);
      }
    }

    return uniqueItems;
  }

  /**
   * Plans ultra-fast streaming batches starting right around `currentTimeMs`:
   * - Batch 0 is compact (`firstBatchSize` = 10 unique lines) so live subtitles appear ASAP!
   * - Subsequent batches (`batchSize` = 20) stream concurrently across parallel workers.
   */
  function planTranslationBatches(cues, options) {
    if (!Array.isArray(cues) || cues.length === 0) return [];

    const opts = options || {};
    const currentTimeMs = Math.max(0, opts.currentTimeMs || 0);
    const firstBatchSize = opts.firstBatchSize || 10;
    const regularBatchSize = opts.batchSize || 20;
    const contextSize = opts.contextSize || 2;

    const uniqueItems = deduplicateCuesForTranslation(cues);
    if (uniqueItems.length === 0) return [];

    const windowStart = Math.max(0, currentTimeMs - 2000);
    const upcoming = [];
    const earlier = [];

    for (const item of uniqueItems) {
      if (item.firstStartMs >= windowStart || item.endMs >= windowStart) {
        upcoming.push(item);
      } else {
        earlier.push(item);
      }
    }

    const ordered = [...upcoming, ...earlier];
    const batches = [];

    const firstSlice = ordered.slice(0, Math.min(firstBatchSize, ordered.length));
    batches.push({
      batchIndex: 0,
      prevContext: [],
      items: firstSlice,
    });

    for (let i = firstSlice.length; i < ordered.length; i += regularBatchSize) {
      const slice = ordered.slice(i, i + regularBatchSize);
      const prevContext = ordered.slice(Math.max(0, i - contextSize), i).map((x) => x.text);
      batches.push({
        batchIndex: batches.length,
        prevContext,
        items: slice,
      });
    }

    return batches;
  }

  /**
   * Plans parallel time clips for Tier 4 (No-CC videos) using Gemini direct YouTube URL audio.
   */
  function planVideoAudioClips(durationSec, currentTimeSec, clipLengthSec) {
    const clipLen = clipLengthSec || 60;
    if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
      return [{ clipIndex: 0, startSec: 0, endSec: 0, unclipped: true }];
    }

    const cappedEnd = Math.min(
      Math.ceil(durationSec),
      Math.max(900, Math.floor(currentTimeSec || 0) + 900)
    );
    const startAnchor = Math.max(0, Math.floor((currentTimeSec || 0) / clipLen) * clipLen);

    const forward = [];
    for (let s = startAnchor; s < cappedEnd; s += clipLen) {
      forward.push({ startSec: s, endSec: Math.min(Math.ceil(durationSec), s + clipLen) });
    }

    const before = [];
    for (let s = 0; s < startAnchor; s += clipLen) {
      before.push({ startSec: s, endSec: Math.min(startAnchor, s + clipLen) });
    }

    return [...forward, ...before].map((c, idx) => ({
      clipIndex: idx,
      startSec: c.startSec,
      endSec: c.endSec,
      unclipped: false,
    }));
  }

  function encodeLineForPrompt(text) {
    return String(text || '').replace(/\r\n/g, '\n').replace(/\n+/g, ' ⏎ ').trim();
  }

  function decodeLineFromModel(text) {
    return String(text || '')
      .replace(/\s*⏎\s*/g, '\n')
      .replace(/\\n/g, '\n')
      .trim();
  }

  /**
   * Builds a compact streaming request using CONTIGUOUS local indices `0..N-1`
   * (eliminates the #1 cause of small models renumbering & dropping lines on later batches!).
   */
  function buildStreamRequest({
    items,
    prevContext,
    sourceLangName,
    targetLangName,
    targetLangCode,
    videoTitle,
    model,
  }) {
    const isArabic = String(targetLangCode || '').toLowerCase().startsWith('ar');
    const arabicNote = isArabic
      ? ' ALWAYS write EVERY translation in natural, expressive Modern Standard Arabic script (العربية الفصحى السلسة). Transliterate proper names into Arabic script too (e.g. Thorfinn->ثورفين, Odin->أودين). NEVER leave a line in English or Latin letters.'
      : ` ALWAYS translate EVERY line into ${targetLangName || targetLangCode}. NEVER copy or leave lines in the source language.`;

    const systemInstruction =
      `Translate EVERY numbered line from ${sourceLangName || 'source'} into concise, natural ${targetLangName || targetLangCode} subtitles/lyrics for karaoke highlighting.` +
      arabicNote +
      ` Input uses contiguous indices 0..${Math.max(0, items.length - 1)} in format \`index|text\`. Output EVERY single line as \`index|translation\` (0 to ${Math.max(0, items.length - 1)}), keeping \`⏎\` if present. Do not skip any index. No intro, no markdown, no extra text.`;

    const parts = [];
    if (videoTitle) parts.push(`Title: ${videoTitle}`);
    if (Array.isArray(prevContext) && prevContext.length > 0) {
      parts.push(`Context (do not translate): ${prevContext.map(encodeLineForPrompt).join(' / ')}`);
    }
    parts.push(items.map((it, localIdx) => `${localIdx}|${encodeLineForPrompt(it.text)}`).join('\n'));

    const chosenModel = model || 'gemini-3.5-flash-lite';
    const body = {
      model: chosenModel,
      system_instruction: systemInstruction,
      input: parts.join('\n'),
      store: false,
      stream: true,
    };

    const thinkingLevel = Object.prototype.hasOwnProperty.call(MODEL_THINKING_LEVELS, chosenModel)
      ? MODEL_THINKING_LEVELS[chosenModel]
      : 'minimal';

    if (thinkingLevel) {
      body.generation_config = { thinking_level: thinkingLevel };
    }

    return body;
  }

  /**
   * Forgiving parser for streamed `id|translation` lines (also strips HTML/markdown wrappers).
   */
  function parseStreamedLine(rawLine) {
    if (!rawLine || typeof rawLine !== 'string') return null;
    const cleaned = rawLine
      .replace(/<[^>]+>/g, '')
      .trim()
      .replace(/^```.*$/, '')
      .replace(/^[-*•]\s*/, '')
      .replace(/^\*\*(\d+)\*\*/, '$1')
      .trim();
    if (!cleaned) return null;

    const match = /^\[?(\d+)\]?\s*[|｜:：\-.]\s*(.+)$/.exec(cleaned);
    if (!match) return null;

    const id = parseInt(match[1], 10);
    const text = decodeLineFromModel(match[2]);
    if (!Number.isFinite(id) || !text) return null;
    return { id, text };
  }

  function extractInteractionText(responseJson) {
    if (!responseJson || typeof responseJson !== 'object') return '';
    if (typeof responseJson.output_text === 'string' && responseJson.output_text.trim()) {
      return responseJson.output_text.trim();
    }
    const steps = Array.isArray(responseJson.steps) ? responseJson.steps : [];
    const out = [];
    for (const s of steps) {
      if (s && s.type === 'model_output' && Array.isArray(s.content)) {
        for (const p of s.content) {
          if (p && p.type === 'text' && typeof p.text === 'string') out.push(p.text);
        }
      }
    }
    return out.join('').trim();
  }

  function parseTimestampToMs(str) {
    if (!str || typeof str !== 'string') return null;
    const parts = str.trim().split(':');
    if (parts.length === 2) {
      const m = parseInt(parts[0], 10);
      const s = parseFloat(parts[1].replace(',', '.'));
      if (!Number.isFinite(m) || !Number.isFinite(s)) return null;
      return Math.round((m * 60 + s) * 1000);
    }
    if (parts.length === 3) {
      const h = parseInt(parts[0], 10);
      const m = parseInt(parts[1], 10);
      const s = parseFloat(parts[2].replace(',', '.'));
      if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return null;
      return Math.round((h * 3600 + m * 60 + s) * 1000);
    }
    return null;
  }

  function parseTimestampedAiLine(rawLine, clipStartSec, clipEndSec) {
    if (!rawLine || typeof rawLine !== 'string') return null;
    const cleaned = rawLine
      .replace(/<[^>]+>/g, '')
      .replace(/[`*_]/g, '')
      .trim()
      .replace(/^```.*$/, '')
      .replace(/^[-•]\s*/, '')
      .trim();
    if (!cleaned) return null;

    const tsRe =
      /^\[?\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*(?:-|–|—|-->|to)\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*\]?\s*[|｜:：]?\s*(.+)$/i;
    const m = tsRe.exec(cleaned);
    if (!m) return null;

    let startMs = parseTimestampToMs(m[1]);
    let endMs = parseTimestampToMs(m[2]);
    const text = decodeLineFromModel(m[3]);
    if (startMs === null || endMs === null || !text) return null;

    const clipOffsetMs = Math.max(0, (clipStartSec || 0) * 1000);
    const clipLenMs =
      clipEndSec && clipEndSec > (clipStartSec || 0)
        ? (clipEndSec - (clipStartSec || 0)) * 1000
        : 0;

    if (
      clipOffsetMs >= 20000 &&
      startMs < clipOffsetMs - 5000 &&
      (clipLenMs === 0 || startMs <= clipLenMs + 5000)
    ) {
      startMs += clipOffsetMs;
      endMs += clipOffsetMs;
    }

    if (endMs <= startMs) {
      endMs = startMs + 2500;
    }

    return { startMs, endMs, text };
  }

  function classifyApiError(status, bodyText) {
    let apiMessage = '';
    try {
      const parsed = JSON.parse(bodyText);
      apiMessage = parsed?.error?.message || parsed?.message || '';
    } catch (_) {
      apiMessage = (bodyText || '').slice(0, 200);
    }

    if (status === 400 && /api key|invalid/i.test(apiMessage)) {
      return {
        code: 'INVALID_KEY',
        retryable: false,
        fallbackModel: false,
        message: 'Invalid Gemini API key.',
      };
    }
    if (status === 401 || status === 403) {
      return {
        code: 'AUTH_ERROR',
        retryable: false,
        fallbackModel: false,
        message: 'Translation service authorization error.',
      };
    }
    if (status === 404) {
      return {
        code: 'MODEL_NOT_FOUND',
        retryable: true,
        fallbackModel: true,
        message: `Model unavailable: ${apiMessage || '404 Not Found'}`,
      };
    }
    if (status === 429) {
      return {
        code: 'RATE_LIMIT',
        retryable: true,
        fallbackModel: true,
        message: 'Translation service busy — retrying automatically…',
      };
    }
    if (status >= 500) {
      return {
        code: 'SERVER_ERROR',
        retryable: true,
        fallbackModel: true,
        message: `Translation service busy (${status}) — retrying automatically…`,
      };
    }
    return {
      code: 'API_ERROR',
      retryable: false,
      fallbackModel: false,
      message: apiMessage || `Translation error (HTTP ${status}).`,
    };
  }

  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const id = setTimeout(resolve, ms);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true }
        );
      }
    });
  }

  async function readSseLines(res, onCompleteLine) {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = '';
      let textBuf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuf += decoder.decode(value, { stream: true });

        let nlIdx;
        while ((nlIdx = sseBuf.indexOf('\n')) !== -1) {
          const sseLine = sseBuf.slice(0, nlIdx).trim();
          sseBuf = sseBuf.slice(nlIdx + 1);
          if (!sseLine.startsWith('data:')) continue;
          const payloadStr = sseLine.slice(5).trim();
          if (!payloadStr || payloadStr === '[DONE]') continue;

          try {
            const ev = JSON.parse(payloadStr);
            let chunkText = '';
            if (ev?.event_type === 'step.delta' && ev?.delta?.type === 'text') {
              chunkText = ev.delta.text || '';
            } else if (ev?.delta?.type === 'text' && typeof ev.delta.text === 'string') {
              chunkText = ev.delta.text;
            } else if (ev?.event_type === 'error' || ev?.error) {
              throw new Error(ev?.error?.message || 'Stream error from translation service.');
            }

            if (chunkText) {
              textBuf += chunkText;
              let lineEnd;
              while ((lineEnd = textBuf.indexOf('\n')) !== -1) {
                const completeLine = textBuf.slice(0, lineEnd);
                textBuf = textBuf.slice(lineEnd + 1);
                onCompleteLine(completeLine);
              }
            }
          } catch (parseErr) {
            if (parseErr && /Stream error/i.test(parseErr.message)) throw parseErr;
          }
        }
      }

      if (textBuf.trim()) {
        onCompleteLine(textBuf);
      }
    } else {
      const rawBody = await res.text();
      for (const line of rawBody.split('\n')) {
        if (line.startsWith('data:')) {
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev?.delta?.type === 'text' && ev.delta.text) {
              for (const sub of ev.delta.text.split('\n')) onCompleteLine(sub);
            }
          } catch (_) {}
        } else {
          onCompleteLine(line);
        }
      }
    }
  }

  /**
   * Strict JSON-schema repair pass for any lines that a fast stream skipped or echoed untranslated.
   */
  async function repairMissingItems({
    apiKey,
    model,
    items,
    sourceLangCode,
    sourceLangName,
    targetLangName,
    targetLangCode,
    videoTitle,
    signal,
    fetchImpl,
  }) {
    if (!Array.isArray(items) || items.length === 0) return { translations: {}, modelUsed: model };
    const doFetch = fetchImpl || fetch;
    const isArabic = String(targetLangCode || '').toLowerCase().startsWith('ar');
    const scriptRule = isArabic
      ? ' Every single output string MUST be written in Arabic script (العربية الفصحى السلسة). Transliterate names (e.g. Odin -> أودين, Thorfinn -> ثورفين). Never output English/Latin sentences.'
      : ` Every single output string MUST be translated into ${targetLangName || targetLangCode}. Never leave text in the original language.`;

    const payloadItems = items.map((it, i) => ({ i, text: it.text }));
    const chain = getFallbackChain(model, false);

    for (const candidateModel of chain) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const body = {
        model: candidateModel,
        system_instruction:
          `Translate every JSON item from ${sourceLangName || 'source'} into concise, natural ${targetLangName || targetLangCode} subtitles.` +
          scriptRule +
          ' Return JSON matching the schema with an entry for every index `i`.',
        input:
          (videoTitle ? `Video: ${videoTitle}\n` : '') + JSON.stringify(payloadItems),
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: REPAIR_JSON_SCHEMA,
        },
      };
      const tLevel = MODEL_THINKING_LEVELS[candidateModel];
      if (tLevel) body.generation_config = { thinking_level: tLevel };

      try {
        const res = await doFetch(INTERACTIONS_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          const classified = classifyApiError(res.status, txt);
          if (!classified.retryable) break;
          continue;
        }
        const json = await res.json();
        let raw = extractInteractionText(json);
        if (raw.startsWith('```')) {
          raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        }
        const parsed = JSON.parse(raw);
        const arr = Array.isArray(parsed?.translations) ? parsed.translations : [];
        const repaired = {};
        for (const entry of arr) {
          const idx = Number(entry?.i);
          const text = decodeLineFromModel(entry?.t || '');
          if (!Number.isInteger(idx) || idx < 0 || idx >= items.length || !text) continue;
          const item = items[idx];
          if (isUntranslatedEcho(item.text, text, sourceLangCode, targetLangCode)) continue;
          const targetIds =
            Array.isArray(item.allIds) && item.allIds.length > 0 ? item.allIds : [item.id];
          for (const tid of targetIds) repaired[tid] = text;
        }
        if (Object.keys(repaired).length > 0) {
          return { translations: repaired, modelUsed: candidateModel };
        }
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
      }
    }

    return { translations: {}, modelUsed: model };
  }

  /**
   * Streams one subtitle translation batch (Manual or ASR CC) using contiguous local indices `0..N-1`,
   * rejects untranslated source-language echoes, automatically runs a strict JSON repair pass
   * for any dropped/echoed lines, and NEVER silently substitutes original source text!
   *
   * Returns `{ translations, failedItems, modelUsed }`.
   */
  async function streamTranslateBatch({
    apiKey,
    model,
    items,
    prevContext,
    sourceLangCode,
    sourceLangName,
    targetLangName,
    targetLangCode,
    videoTitle,
    signal,
    onLine,
    fetchImpl,
  }) {
    const cleanKey = (apiKey || '').trim();
    if (!cleanKey) {
      const err = new Error('Missing API key.');
      err.code = 'NO_KEY';
      throw err;
    }

    const doFetch = fetchImpl || fetch;
    const candidateModels = getFallbackChain(model, false);
    const attemptModels = [...candidateModels, candidateModels[0]];

    let lastError = null;
    const translations = {};
    const acceptedLocalIdx = new Set();
    let finalModelUsed = model || candidateModels[0];

    const recordItemTranslation = (item, localIdx, text, usedModel) => {
      const targetIds =
        Array.isArray(item.allIds) && item.allIds.length > 0 ? item.allIds : [item.id];
      const deltaMap = {};
      for (const tid of targetIds) {
        translations[tid] = text;
        deltaMap[tid] = text;
      }
      acceptedLocalIdx.add(localIdx);
      if (typeof onLine === 'function') {
        onLine(deltaMap, usedModel);
      }
    };

    for (let attemptIdx = 0; attemptIdx < attemptModels.length; attemptIdx++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const activeModel = attemptModels[attemptIdx];
      const body = buildStreamRequest({
        items,
        prevContext,
        sourceLangName,
        targetLangName,
        targetLangCode,
        videoTitle,
        model: activeModel,
      });

      try {
        const res = await doFetch(INTERACTIONS_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'x-goog-api-key': cleanKey,
          },
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const classified = classifyApiError(res.status, text);
          const err = new Error(classified.message);
          err.code = classified.code;
          err.retryable = classified.retryable;

          if (!classified.retryable || attemptIdx === attemptModels.length - 1) {
            throw err;
          }
          lastError = err;
          if (attemptIdx === candidateModels.length - 1) {
            await delay(800, signal);
          }
          continue;
        }

        // Collect all parsed lines (supports 0-based live streaming AND detects 1-based drift!)
        const rawParsed = [];
        let sawZero = false;
        const emitParsedLine = (rawLine) => {
          const parsed = parseStreamedLine(rawLine);
          if (!parsed) return;
          rawParsed.push(parsed);
          if (parsed.id === 0) sawZero = true;

          // If index is within valid 0..N-1 range and we've either seen 0 or started at 0,
          // stream immediately to the video overlay!
          if (sawZero && parsed.id >= 0 && parsed.id < items.length) {
            const item = items[parsed.id];
            if (!isUntranslatedEcho(item.text, parsed.text, sourceLangCode, targetLangCode)) {
              recordItemTranslation(item, parsed.id, parsed.text, activeModel);
            }
          }
        };

        await readSseLines(res, emitParsedLine);

        // If the model emitted 1-based indices (1..N instead of 0..N-1), map cleanly via id - 1!
        if (!sawZero && rawParsed.length > 0) {
          const isOneBased =
            rawParsed.some((p) => p.id === items.length) ||
            (rawParsed[0].id === 1 && rawParsed.every((p) => p.id >= 1 && p.id <= items.length));
          const shift = isOneBased ? 1 : 0;
          for (const p of rawParsed) {
            const localIdx = p.id - shift;
            if (localIdx < 0 || localIdx >= items.length) continue;
            if (acceptedLocalIdx.has(localIdx)) continue;
            const item = items[localIdx];
            if (!isUntranslatedEcho(item.text, p.text, sourceLangCode, targetLangCode)) {
              recordItemTranslation(item, localIdx, p.text, activeModel);
            }
          }
        }

        finalModelUsed = activeModel;

        // If stream yielded zero valid translated lines, try the next fallback model!
        if (acceptedLocalIdx.size === 0 && attemptIdx < attemptModels.length - 1) {
          lastError = new Error(`Model ${activeModel} returned no valid translations.`);
          continue;
        }

        // Success on primary stream — stop iterating fallback models and run targeted repair if needed
        break;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        if (err.retryable === false || attemptIdx === attemptModels.length - 1) {
          if (acceptedLocalIdx.size === 0) throw err;
          break;
        }
      }
    }

    // Targeted strict JSON repair pass ONLY for any lines that were skipped or echoed untranslated!
    let missing = items.filter((_, idx) => !acceptedLocalIdx.has(idx));
    if (missing.length > 0 && !signal?.aborted) {
      const { translations: repaired, modelUsed: repairModel } = await repairMissingItems({
        apiKey: cleanKey,
        model: finalModelUsed,
        items: missing,
        sourceLangCode,
        sourceLangName,
        targetLangName,
        targetLangCode,
        videoTitle,
        signal,
        fetchImpl: doFetch,
      });

      if (Object.keys(repaired).length > 0) {
        Object.assign(translations, repaired);
        finalModelUsed = repairModel || finalModelUsed;
        if (typeof onLine === 'function') {
          onLine(repaired, finalModelUsed);
        }
        items.forEach((it, idx) => {
          if (translations[it.id]) acceptedLocalIdx.add(idx);
        });
      }
    }

    // IMPORTANT: NEVER silently substitute original untranslated `it.text` into `translations`!
    // Return remaining `failedItems` so `background.js` retries them instead of flashing/caching English.
    const failedItems = items.filter((it) => !translations[it.id]);

    if (acceptedLocalIdx.size === 0 && lastError) {
      throw lastError;
    }

    return { translations, failedItems, modelUsed: finalModelUsed };
  }

  /**
   * Tier 4 (NO CC AT ALL!): Passes the YouTube URL directly to Gemini Interactions API (`v1beta`)
   * with low resolution + 0.2 fps clipped audio/video segment, streaming timestamped translated
   * subtitles directly from the video's speech/vocals!
   */
  async function streamGenerateSubtitlesFromYouTube({
    apiKey,
    model,
    videoId,
    videoTitle,
    startSec,
    endSec,
    unclipped,
    targetLangName,
    targetLangCode,
    signal,
    onCue,
    fetchImpl,
  }) {
    const cleanKey = (apiKey || '').trim();
    if (!cleanKey) {
      const err = new Error('Missing API key.');
      err.code = 'NO_KEY';
      throw err;
    }

    const doFetch = fetchImpl || fetch;
    const isArabic = String(targetLangCode || '').toLowerCase().startsWith('ar');
    const arabicNote = isArabic
      ? ' ALWAYS write EVERY subtitle strictly in Modern Standard Arabic script (العربية الفصحى السلسة). Never output English or original-language text.'
      : ` ALWAYS translate every spoken line into ${targetLangName || targetLangCode}.`;

    const systemInstruction =
      `Listen carefully to all spoken dialogue or sung vocals in this YouTube video clip and produce accurate timestamped ${targetLangName || targetLangCode} subtitles.` +
      arabicNote +
      ' Output ONLY lines in exact format: MM:SS.s-MM:SS.s|translation (short natural 2-5 second phrases matching when words are spoken). Use timestamps starting from 00:00 at the start of this clip. Skip purely instrumental silence. No HTML tags, no markdown, no intro, no extra text.';

    const videoPart = {
      type: 'video',
      uri: `https://www.youtube.com/watch?v=${videoId}`,
      resolution: 'low',
    };
    if (!unclipped && endSec > startSec) {
      videoPart.processing = {
        type: 'static',
        start_offset: `${startSec}s`,
        end_offset: `${endSec}s`,
        fps: 0.2,
      };
    }

    const promptText =
      (videoTitle ? `Video title: ${videoTitle}. ` : '') +
      `Listen to the speech/vocals and output timestamped ${targetLangName || targetLangCode} subtitles as MM:SS.s-MM:SS.s|text lines.`;

    const candidateModels = getFallbackChain(model, true);
    const attemptModels = [...candidateModels, candidateModels[0]];
    let lastError = null;

    for (let attemptIdx = 0; attemptIdx < attemptModels.length; attemptIdx++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const activeModel = attemptModels[attemptIdx];
      const body = {
        model: activeModel,
        system_instruction: systemInstruction,
        input: [{ type: 'text', text: promptText }, videoPart],
        store: false,
        stream: true,
      };

      const thinkingLevel = MODEL_THINKING_LEVELS[activeModel];
      if (thinkingLevel) {
        body.generation_config = { thinking_level: thinkingLevel };
      }

      try {
        const res = await doFetch(INTERACTIONS_V1BETA_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            'x-goog-api-key': cleanKey,
          },
          body: JSON.stringify(body),
          signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const classified = classifyApiError(res.status, text);
          const err = new Error(classified.message);
          err.code = classified.code;
          err.retryable = classified.retryable;

          if (!classified.retryable || attemptIdx === attemptModels.length - 1) {
            throw err;
          }
          lastError = err;
          if (attemptIdx === candidateModels.length - 1) {
            await delay(1000, signal);
          }
          continue;
        }

        const cues = [];
        const untranslatedIdx = [];
        const tgtBase = String(targetLangCode || '').toLowerCase().split(/[-_]/)[0];
        const scriptRe = TARGET_SCRIPT_REGEX[tgtBase] || null;

        await readSseLines(res, (rawLine) => {
          const parsed = parseTimestampedAiLine(
            rawLine,
            unclipped ? 0 : startSec,
            unclipped ? 0 : endSec
          );
          if (!parsed) return;
          const idx = cues.length;
          cues.push(parsed);

          // If target language requires a non-Latin script (e.g. Arabic) and model echoed Latin
          // speech verbatim, hold it for instant text translation instead of flashing foreign text!
          const foreignEcho =
            scriptRe &&
            !scriptRe.test(parsed.text) &&
            parsed.text.replace(/[^\p{L}]/gu, '').length >= 2;

          if (foreignEcho) {
            untranslatedIdx.push(idx);
          } else if (typeof onCue === 'function') {
            onCue(parsed, activeModel);
          }
        });

        // Auto-translate any clip cues that came back in the original language!
        if (untranslatedIdx.length > 0 && !signal?.aborted) {
          const toFix = untranslatedIdx.map((idx) => ({
            id: idx,
            text: cues[idx].text,
            allIds: [idx],
          }));
          const { translations: fixed } = await repairMissingItems({
            apiKey: cleanKey,
            model: activeModel,
            items: toFix,
            sourceLangCode: '',
            sourceLangName: 'the spoken language',
            targetLangName,
            targetLangCode,
            videoTitle,
            signal,
            fetchImpl: doFetch,
          });
          for (const idx of untranslatedIdx) {
            if (fixed[idx]) {
              cues[idx].text = fixed[idx];
              if (typeof onCue === 'function') onCue(cues[idx], activeModel);
            }
          }
        }

        const verifiedCues = scriptRe
          ? cues.filter(
              (c) => scriptRe.test(c.text) || c.text.replace(/[^\p{L}]/gu, '').length < 2
            )
          : cues;

        return { cues: verifiedCues, modelUsed: activeModel };
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        lastError = err;
        if (err.retryable === false || attemptIdx === attemptModels.length - 1) {
          throw err;
        }
      }
    }

    throw lastError || new Error('Audio subtitle generation failed.');
  }

  async function testApiKey(apiKey, model, fetchImpl) {
    const cleanKey = (apiKey || '').trim();
    if (!cleanKey) {
      return { ok: false, message: 'Missing API key.' };
    }
    const doFetch = fetchImpl || fetch;
    const chain = getFallbackChain(model, false);

    let lastMsg = 'Connection failed.';
    for (const candidate of chain.slice(0, 3)) {
      try {
        const body = {
          model: candidate,
          input: 'Reply OK.',
          store: false,
          generation_config: { max_output_tokens: 16 },
        };
        const tLevel = MODEL_THINKING_LEVELS[candidate];
        if (tLevel) body.generation_config.thinking_level = tLevel;

        const res = await doFetch(INTERACTIONS_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey,
          },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          return {
            ok: true,
            modelUsed: candidate,
            message: `Connected to ${candidate}!`,
          };
        }
        const bodyText = await res.text().catch(() => '');
        const classified = classifyApiError(res.status, bodyText);
        lastMsg = classified.message;
        if (!classified.fallbackModel) {
          return { ok: false, message: classified.message };
        }
      } catch (err) {
        lastMsg = err?.message || 'Network error.';
      }
    }

    return { ok: false, message: lastMsg };
  }

  return {
    INTERACTIONS_ENDPOINT,
    INTERACTIONS_V1BETA_ENDPOINT,
    MODEL_THINKING_LEVELS,
    FAST_FALLBACK_ORDER,
    VIDEO_FALLBACK_ORDER,
    TARGET_SCRIPT_REGEX,
    getFallbackChain,
    isUntranslatedEcho,
    deduplicateCuesForTranslation,
    planTranslationBatches,
    planVideoAudioClips,
    encodeLineForPrompt,
    decodeLineFromModel,
    buildStreamRequest,
    parseStreamedLine,
    parseTimestampToMs,
    parseTimestampedAiLine,
    classifyApiError,
    repairMissingItems,
    streamTranslateBatch,
    streamGenerateSubtitlesFromYouTube,
    testApiKey,
  };
});

(function (root, factory) {
  const exported = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.YTKT = root.YTKT || {};
    root.YTKT.karaokeTiming = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Arabic harakat / tashkeel + combining diacritical marks (should not distort spoken length)
  const DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0300-\u036F]/g;
  const PUNCT_ONLY_RE = /^[\p{P}\p{S}]+$/u;
  const PAUSE_END_RE = /[,،;؛:.!?؟…—–]$/;
  const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

  /**
   * Tokenizes translated subtitle text into lines -> word tokens,
   * preserving explicit line breaks and keeping whole Arabic/Latin words intact
   * (so cursive Arabic shaping is never broken!).
   * Uses Intl.Segmenter for CJK scripts without spaces.
   */
  function tokenizeLines(text, langCode) {
    if (!text || typeof text !== 'string') return [];

    const rawLines = text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const lines = [];
    for (const line of rawLines) {
      let words;
      if (CJK_RE.test(line) && !/\s/.test(line) && typeof Intl !== 'undefined' && Intl.Segmenter) {
        const segmenter = new Intl.Segmenter(langCode || 'ja', { granularity: 'word' });
        const segs = [];
        for (const seg of segmenter.segment(line)) {
          const val = seg.segment.trim();
          if (!val) continue;
          // Attach trailing punctuation to the preceding word token
          if (PUNCT_ONLY_RE.test(val) && segs.length > 0) {
            segs[segs.length - 1] += val;
          } else {
            segs.push(val);
          }
        }
        words = segs;
      } else {
        const split = line.split(/\s+/).filter(Boolean);
        // Attach standalone punctuation tokens to the preceding word if any
        words = [];
        for (const tok of split) {
          if (PUNCT_ONLY_RE.test(tok) && words.length > 0) {
            words[words.length - 1] += ' ' + tok;
          } else {
            words.push(tok);
          }
        }
      }

      if (words.length > 0) {
        lines.push(words);
      }
    }

    return lines;
  }

  /**
   * Estimates phonetic duration weight of a word token.
   * Strips Arabic diacritics/tashkeel so vocalization marks don't skew timing.
   */
  function computeWordWeight(word) {
    const stripped = word.replace(DIACRITICS_RE, '').replace(/[\p{P}\p{S}]/gu, '');
    const baseLen = Math.max(1, stripped.length);
    const pauseBonus = PAUSE_END_RE.test(word) ? 1.25 : 0;
    return 1.6 + baseLen + pauseBonus;
  }

  /**
   * Piecewise-linear interpolation of timestamp (ms) at normalized vocal progress p in [0, 1]
   * given beat anchors [{ timeMs, progress }].
   */
  function interpolateBeatTime(beats, progress) {
    const p = Math.min(1, Math.max(0, progress));
    if (!Array.isArray(beats) || beats.length === 0) return 0;
    if (beats.length === 1 || p <= beats[0].progress) return beats[0].timeMs;

    const last = beats[beats.length - 1];
    if (p >= last.progress) return last.timeMs;

    for (let i = 0; i < beats.length - 1; i++) {
      const a = beats[i];
      const b = beats[i + 1];
      if (p >= a.progress && p <= b.progress) {
        const span = b.progress - a.progress;
        if (span <= 1e-6) return a.timeMs;
        const frac = (p - a.progress) / span;
        return a.timeMs + frac * (b.timeMs - a.timeMs);
      }
    }

    return last.timeMs;
  }

  /**
   * Builds per-word startMs / endMs schedule for a translated cue, preserving line breaks
   * and mapping word proportions onto the original cue's vocal beats curve when available.
   *
   * @param {{ startMs: number, endMs: number, beats?: Array|null }} cue
   * @param {string} translatedText
   * @param {string} [targetLang]
   * @returns {{ lines: Array<Array<{ text: string, index: number, startMs: number, endMs: number }>>, totalWords: number }}
   */
  function buildWordSchedule(cue, translatedText, targetLang) {
    const tokenizedLines = tokenizeLines(translatedText, targetLang);
    const flatWords = tokenizedLines.flat();
    if (flatWords.length === 0) {
      return { lines: [], totalWords: 0 };
    }

    const startMs = cue.startMs;
    const endMs = Math.max(cue.endMs, cue.startMs + 250);
    const vocalStartMs =
      typeof cue.vocalStartMs === 'number' && cue.vocalStartMs >= startMs && cue.vocalStartMs < endMs
        ? cue.vocalStartMs
        : startMs;
    const vocalEndMs =
      typeof cue.vocalEndMs === 'number' && cue.vocalEndMs > vocalStartMs && cue.vocalEndMs <= endMs
        ? cue.vocalEndMs
        : endMs;

    const weights = flatWords.map(computeWordWeight);
    const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

    // Build vocal cadence curve:
    // - When exact karaoke/ASR beats exist, use them directly (matches exact spoken rhythm!).
    // - Otherwise, sweep across [vocalStartMs, vocalEndMs] capped at a generous natural
    //   speaking/singing pace so a short 2-word subtitle sitting on screen during a 7s pause
    //   doesn't crawl unnaturally slowly!
    let curve;
    if (Array.isArray(cue.beats) && cue.beats.length >= 2) {
      curve = cue.beats;
    } else {
      const vocalDurationMs = Math.max(180, vocalEndMs - vocalStartMs);
      const totalBaseChars = flatWords.reduce(
        (sum, w) => sum + Math.max(1, w.replace(DIACRITICS_RE, '').replace(/[\p{P}\p{S}]/gu, '').length),
        0
      );
      const maxNaturalMs = Math.max(2200, flatWords.length * 720 + totalBaseChars * 55);
      const effectiveDur = Math.min(vocalDurationMs * 0.92, maxNaturalMs);
      const effectiveEnd = Math.min(endMs, vocalStartMs + Math.max(120, effectiveDur));
      curve = [
        { timeMs: vocalStartMs, progress: 0 },
        { timeMs: effectiveEnd, progress: 1 },
      ];
    }

    let cumWeight = 0;
    let globalIdx = 0;
    const scheduledLines = [];

    for (const lineWords of tokenizedLines) {
      const outLine = [];
      for (const wordText of lineWords) {
        const w = weights[globalIdx];
        const pStart = cumWeight / totalWeight;
        cumWeight += w;
        const pEnd = cumWeight / totalWeight;

        const wStartMs = Math.min(endMs, Math.round(interpolateBeatTime(curve, pStart)));
        const rawEndMs = Math.round(interpolateBeatTime(curve, pEnd));
        const wEndMs = Math.min(endMs, Math.max(wStartMs + 25, rawEndMs));

        outLine.push({
          text: wordText,
          index: globalIdx,
          startMs: wStartMs,
          endMs: wEndMs,
        });
        globalIdx++;
      }
      scheduledLines.push(outLine);
    }

    return { lines: scheduledLines, totalWords: globalIdx };
  }

  /**
   * Computes a word's visual karaoke state at timestamp `nowMs`:
   * - 'upcoming': not spoken yet (progress = 0)
   * - 'active': currently being spoken (progress in [0, 1))
   * - 'lit': already spoken (progress = 1)
   */
  function getWordState(word, nowMs) {
    if (nowMs < word.startMs) {
      return { state: 'upcoming', progress: 0 };
    }
    if (nowMs >= word.endMs) {
      return { state: 'lit', progress: 1 };
    }
    const span = Math.max(1, word.endMs - word.startMs);
    const progress = Math.min(1, Math.max(0, (nowMs - word.startMs) / span));
    return { state: 'active', progress };
  }

  /**
   * Finds all cues active at `nowMs` (usually 0 or 1; up to 2 for simultaneous dual lines).
   * Expects cues sorted by `startMs`.
   */
  function findActiveCues(cues, nowMs) {
    if (!Array.isArray(cues) || cues.length === 0) return [];

    // Binary search for the last cue with startMs <= nowMs
    let lo = 0;
    let hi = cues.length - 1;
    let upper = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].startMs <= nowMs) {
        upper = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (upper === -1) return [];

    // Scan backwards slightly to catch overlapping dual cues
    const active = [];
    for (let i = upper; i >= Math.max(0, upper - 6); i--) {
      const c = cues[i];
      if (nowMs >= c.startMs && nowMs < c.endMs) {
        active.push(c);
      }
    }

    active.sort((a, b) => a.startMs - b.startMs);
    return active.slice(0, 2);
  }

  return {
    tokenizeLines,
    computeWordWeight,
    interpolateBeatTime,
    buildWordSchedule,
    getWordState,
    findActiveCues,
  };
});

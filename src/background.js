/* global importScripts, chrome, YTKT */
importScripts('lib/languages.js', 'lib/gemini-translator.js');

const CACHE_INDEX_KEY = 'ytkt_cache_index';
const CACHE_PREFIX = 'ytkt_cache_v5_';
const MAX_CACHED_VIDEOS = 45;
const SETTINGS_KEY = 'ytkt_settings';
const MAX_PARALLEL_TEXT_WORKERS = 3;
const MAX_PARALLEL_AUDIO_WORKERS = 2;

// Track in-flight background jobs by cacheKey so pausing, toggling overlay, or switching tabs
// NEVER stops an active translation or audio transcription!
const activeJobs = new Map();

function delayMs(ms, signal) {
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

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const normalized = YTKT.languages.normalizeSettings(stored[SETTINGS_KEY]);
  if (!stored[SETTINGS_KEY] || stored[SETTINGS_KEY].settingsVersion !== normalized.settingsVersion) {
    chrome.storage.local.set({ [SETTINGS_KEY]: normalized }).catch(() => {});
  }
  return normalized;
}

function makeCacheKey(kind, videoId, sourceLang, targetLang, model) {
  return `${CACHE_PREFIX}${kind}__${videoId}__${sourceLang}__${targetLang}__${model}`;
}

async function readCache(cacheKey) {
  const data = await chrome.storage.local.get([cacheKey, CACHE_INDEX_KEY]);
  const entry = data[cacheKey];
  if (!entry) return null;

  const index = Array.isArray(data[CACHE_INDEX_KEY]) ? data[CACHE_INDEX_KEY] : [];
  const filtered = index.filter((item) => item.key !== cacheKey);
  filtered.push({ key: cacheKey, updatedAt: Date.now() });
  chrome.storage.local.set({ [CACHE_INDEX_KEY]: filtered }).catch(() => {});

  return entry;
}

async function writeCache(cacheKey, payload) {
  try {
    const data = await chrome.storage.local.get(CACHE_INDEX_KEY);
    let index = Array.isArray(data[CACHE_INDEX_KEY]) ? data[CACHE_INDEX_KEY] : [];
    index = index.filter((item) => item.key !== cacheKey);
    index.push({ key: cacheKey, updatedAt: Date.now() });

    const keysToRemove = [];
    while (index.length > MAX_CACHED_VIDEOS) {
      const oldest = index.shift();
      if (oldest && oldest.key) keysToRemove.push(oldest.key);
    }

    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
    }

    await chrome.storage.local.set({
      [cacheKey]: {
        ...payload,
        cachedAt: Date.now(),
      },
      [CACHE_INDEX_KEY]: index,
    });
  } catch (_) {}
}

async function clearAllCache() {
  const data = await chrome.storage.local.get(CACHE_INDEX_KEY);
  const index = Array.isArray(data[CACHE_INDEX_KEY]) ? data[CACHE_INDEX_KEY] : [];
  const keys = index.map((item) => item.key).filter(Boolean);
  if (keys.length > 0) {
    await chrome.storage.local.remove(keys);
  }
  await chrome.storage.local.set({ [CACHE_INDEX_KEY]: [] });
  return keys.length;
}

async function clearVideoCache(videoId) {
  const data = await chrome.storage.local.get(CACHE_INDEX_KEY);
  const index = Array.isArray(data[CACHE_INDEX_KEY]) ? data[CACHE_INDEX_KEY] : [];
  const matching = index.filter((item) => item.key && item.key.includes(`__${videoId}__`));
  const remaining = index.filter((item) => !item.key || !item.key.includes(`__${videoId}__`));
  if (matching.length > 0) {
    await chrome.storage.local.remove(matching.map((m) => m.key));
  }
  await chrome.storage.local.set({ [CACHE_INDEX_KEY]: remaining });
  return matching.length;
}

function broadcastToJob(job, msgBuilder) {
  for (const listener of Array.from(job.listeners)) {
    try {
      listener.port.postMessage(msgBuilder(listener.requestId));
    } catch (_) {
      job.listeners.delete(listener);
    }
  }
}

/**
 * Tiers 1-3 (Manual English, Manual Any Language, Auto-generated ASR CC):
 * Parallel streaming translation with local 0..N-1 indexing, echo detection,
 * targeted JSON repair pass, automatic retry rounds for failed batches,
 * and strict cache integrity (ONLY caches 100% genuinely translated tracks!).
 */
async function startOrAttachCcJob(params, port, requestId) {
  const settings = await getSettings();
  const targetLangCode = params.targetLang || settings.targetLang || 'ar';
  const targetLangInfo = YTKT.languages.getLanguageInfo(targetLangCode);
  const model = params.model || settings.model || 'gemini-3.5-flash-lite';
  const apiKey = settings.apiKey || '';
  const cues = Array.isArray(params.cues) ? params.cues : [];

  if (cues.length === 0) {
    port.postMessage({
      type: 'ERROR',
      requestId,
      targetLang: targetLangCode,
      code: 'EMPTY_CUES',
      message: 'No subtitle lines to translate.',
    });
    return;
  }

  const kindTag = params.isAsr ? 'asr' : 'manual';
  const cacheKey = makeCacheKey(
    kindTag,
    params.videoId,
    params.sourceLang || 'src',
    targetLangCode,
    model
  );

  // Only trust cache entries explicitly marked `complete: true` with matching language & cue count
  if (!params.forceRefresh) {
    const cached = await readCache(cacheKey);
    if (
      cached &&
      cached.complete === true &&
      cached.targetLang === targetLangCode &&
      cached.translations &&
      cached.cueCount === cues.length &&
      Object.keys(cached.translations).length === cues.length
    ) {
      port.postMessage({
        type: 'BATCH_RESULT',
        requestId,
        targetLang: targetLangCode,
        translations: cached.translations,
        progress: { done: cues.length, total: cues.length },
        fromCache: true,
      });
      port.postMessage({
        type: 'COMPLETE',
        requestId,
        targetLang: targetLangCode,
        fromCache: true,
        total: cues.length,
        complete: true,
      });
      return;
    }
  }

  if (!params.forceRefresh && activeJobs.has(cacheKey)) {
    const existingJob = activeJobs.get(cacheKey);
    existingJob.listeners.add({ port, requestId });

    if (Object.keys(existingJob.translations).length > 0) {
      port.postMessage({
        type: 'BATCH_RESULT',
        requestId,
        targetLang: targetLangCode,
        translations: existingJob.translations,
        progress: { done: existingJob.doneCount, total: existingJob.totalCues },
        modelUsed: existingJob.modelUsed,
        fromCache: false,
      });
    }
    if (existingJob.completed) {
      port.postMessage({
        type: 'COMPLETE',
        requestId,
        targetLang: targetLangCode,
        fromCache: false,
        total: existingJob.totalCues,
        complete: existingJob.doneCount === existingJob.totalCues,
      });
    }
    return;
  }

  if (!apiKey.trim()) {
    port.postMessage({
      type: 'ERROR',
      requestId,
      targetLang: targetLangCode,
      code: 'NO_KEY',
      message: 'Translation temporarily unavailable.',
    });
    return;
  }

  if (params.forceRefresh && activeJobs.has(cacheKey)) {
    const prev = activeJobs.get(cacheKey);
    prev.controller.abort();
    activeJobs.delete(cacheKey);
  }

  const batches = YTKT.geminiTranslator.planTranslationBatches(cues, {
    currentTimeMs: params.currentTimeMs || 0,
    firstBatchSize: 10,
    batchSize: 20,
    contextSize: 2,
  });

  const controller = new AbortController();
  const job = {
    type: 'cc',
    cacheKey,
    videoId: params.videoId,
    targetLang: targetLangCode,
    controller,
    listeners: new Set([{ port, requestId }]),
    translations: {},
    doneIds: new Set(),
    doneCount: 0,
    totalCues: cues.length,
    modelUsed: model,
    completed: false,
  };
  activeJobs.set(cacheKey, job);

  const keepaliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 15000);

  broadcastToJob(job, (reqId) => ({
    type: 'PROGRESS',
    requestId: reqId,
    targetLang: targetLangCode,
    progress: { done: 0, total: job.totalCues },
  }));

  const runOneBatch = async (batch) => {
    if (controller.signal.aborted) return [];

    let pendingDelta = {};
    let flushTimer = null;

    const flushDelta = () => {
      flushTimer = null;
      if (Object.keys(pendingDelta).length === 0) return;
      const payload = pendingDelta;
      pendingDelta = {};

      broadcastToJob(job, (reqId) => ({
        type: 'BATCH_RESULT',
        requestId: reqId,
        targetLang: targetLangCode,
        translations: payload,
        progress: { done: job.doneCount, total: job.totalCues },
        modelUsed: job.modelUsed,
        fromCache: false,
      }));
    };

    try {
      const { failedItems, modelUsed } = await YTKT.geminiTranslator.streamTranslateBatch({
        apiKey,
        model,
        items: batch.items,
        prevContext: batch.prevContext,
        sourceLangCode: params.sourceLang || '',
        sourceLangName: params.sourceLangName || params.sourceLang || 'the source language',
        targetLangName: targetLangInfo.name,
        targetLangCode: targetLangInfo.code,
        videoTitle: params.videoTitle,
        signal: controller.signal,
        onLine: (deltaMap, usedModel) => {
          job.modelUsed = usedModel || job.modelUsed;
          for (const [idStr, text] of Object.entries(deltaMap)) {
            const id = Number(idStr);
            if (!text || !String(text).trim()) continue;
            job.translations[id] = String(text).trim();
            pendingDelta[id] = String(text).trim();
            if (!job.doneIds.has(id)) {
              job.doneIds.add(id);
              job.doneCount = job.doneIds.size;
            }
          }
          if (!flushTimer) {
            flushTimer = setTimeout(flushDelta, 60);
          }
        },
      });

      job.modelUsed = modelUsed || job.modelUsed;
      if (flushTimer) clearTimeout(flushTimer);
      flushDelta();
      return Array.isArray(failedItems) ? failedItems : [];
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
    }
  };

  try {
    let pendingBatches = [...batches];
    let firstFatalError = null;

    // Run primary wave + up to 2 automatic retry rounds for any failed/partial batches!
    for (let round = 0; round < 3 && pendingBatches.length > 0; round++) {
      if (controller.signal.aborted) return;
      if (round > 0) {
        await delayMs(round === 1 ? 1800 : 3500, controller.signal);
      }

      const nextRoundFailedItems = [];
      const workerCount = Math.min(MAX_PARALLEL_TEXT_WORKERS, pendingBatches.length);
      let cursor = 0;

      const worker = async () => {
        while (cursor < pendingBatches.length && !controller.signal.aborted && !firstFatalError) {
          const myBatch = pendingBatches[cursor++];
          try {
            const leftover = await runOneBatch(myBatch);
            if (leftover.length > 0) {
              nextRoundFailedItems.push(...leftover);
            }
          } catch (err) {
            if (err && err.name === 'AbortError') return;
            if (err.code === 'NO_KEY' || err.code === 'INVALID_KEY' || err.code === 'AUTH_ERROR') {
              firstFatalError = err;
              controller.abort();
              return;
            }
            // Queue the whole batch's still-missing items for the next retry round instead of dropping them!
            const stillMissing = myBatch.items.filter((it) => !job.translations[it.id]);
            nextRoundFailedItems.push(...stillMissing);
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstFatalError) throw firstFatalError;

      // Re-chunk any still-missing unique items into compact retry batches of 12
      const uniqueLeftover = [];
      const seenLeft = new Set();
      for (const it of nextRoundFailedItems) {
        if (!job.translations[it.id] && !seenLeft.has(it.id)) {
          seenLeft.add(it.id);
          uniqueLeftover.push(it);
        }
      }

      pendingBatches = [];
      for (let i = 0; i < uniqueLeftover.length; i += 12) {
        pendingBatches.push({
          batchIndex: i,
          prevContext: [],
          items: uniqueLeftover.slice(i, i + 12),
        });
      }
    }

    if (controller.signal.aborted) return;

    if (job.doneCount === 0) {
      throw new Error('Translation service temporarily busy. Retrying…');
    }

    const isFullyComplete = job.doneCount >= cues.length;
    job.completed = true;

    // STRICT CACHE RULE: ONLY cache when 100% of cues are genuinely translated!
    // Prevents partial or failed batches from poisoning future playback!
    if (isFullyComplete) {
      await writeCache(cacheKey, {
        complete: true,
        videoId: params.videoId,
        sourceLang: params.sourceLang,
        targetLang: targetLangCode,
        model,
        cueCount: cues.length,
        translations: job.translations,
      });
    }

    broadcastToJob(job, (reqId) => ({
      type: 'COMPLETE',
      requestId: reqId,
      targetLang: targetLangCode,
      fromCache: false,
      total: job.totalCues,
      done: job.doneCount,
      complete: isFullyComplete,
      modelUsed: job.modelUsed,
    }));
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    broadcastToJob(job, (reqId) => ({
      type: 'ERROR',
      requestId: reqId,
      targetLang: targetLangCode,
      code: err?.code || 'TRANSLATE_ERROR',
      retryable: err?.code !== 'NO_KEY' && err?.code !== 'INVALID_KEY' && err?.code !== 'AUTH_ERROR',
      message: err?.message || 'Subtitle translation failed.',
    }));
  } finally {
    clearInterval(keepaliveTimer);
    if (activeJobs.get(cacheKey) === job) {
      activeJobs.delete(cacheKey);
    }
  }
}

/**
 * Tier 4 (NO CC AT ALL!):
 * Streams clipped 60s YouTube audio segments directly through Gemini Interactions API (v1beta),
 * with automatic retry for failed clips and strict target-language script enforcement.
 */
async function startOrAttachNoCcJob(params, port, requestId) {
  const settings = await getSettings();
  const targetLangCode = params.targetLang || settings.targetLang || 'ar';
  const targetLangInfo = YTKT.languages.getLanguageInfo(targetLangCode);
  const model = params.model || settings.model || 'gemini-3.5-flash-lite';
  const apiKey = settings.apiKey || '';

  const cacheKey = makeCacheKey('nocc', params.videoId, 'audio', targetLangCode, model);

  if (!params.forceRefresh) {
    const cached = await readCache(cacheKey);
    if (
      cached &&
      cached.complete === true &&
      cached.targetLang === targetLangCode &&
      Array.isArray(cached.aiCues) &&
      cached.aiCues.length > 0
    ) {
      port.postMessage({
        type: 'AI_CUES_RESULT',
        requestId,
        targetLang: targetLangCode,
        cues: cached.aiCues,
        clipsDone: 1,
        clipsTotal: 1,
        fromCache: true,
      });
      port.postMessage({
        type: 'COMPLETE',
        requestId,
        targetLang: targetLangCode,
        fromCache: true,
        total: cached.aiCues.length,
        complete: true,
        isAiAudio: true,
      });
      return;
    }
  }

  if (!params.forceRefresh && activeJobs.has(cacheKey)) {
    const existingJob = activeJobs.get(cacheKey);
    existingJob.listeners.add({ port, requestId });

    if (existingJob.aiCues.length > 0) {
      port.postMessage({
        type: 'AI_CUES_RESULT',
        requestId,
        targetLang: targetLangCode,
        cues: existingJob.aiCues,
        clipsDone: existingJob.clipsDone,
        clipsTotal: existingJob.clipsTotal,
        modelUsed: existingJob.modelUsed,
        fromCache: false,
      });
    }
    if (existingJob.completed) {
      port.postMessage({
        type: 'COMPLETE',
        requestId,
        targetLang: targetLangCode,
        fromCache: false,
        total: existingJob.aiCues.length,
        isAiAudio: true,
      });
    }
    return;
  }

  if (!apiKey.trim()) {
    port.postMessage({
      type: 'ERROR',
      requestId,
      targetLang: targetLangCode,
      code: 'NO_KEY',
      message: 'Subtitles temporarily unavailable.',
    });
    return;
  }

  if (params.forceRefresh && activeJobs.has(cacheKey)) {
    const prev = activeJobs.get(cacheKey);
    prev.controller.abort();
    activeJobs.delete(cacheKey);
  }

  const clips = YTKT.geminiTranslator.planVideoAudioClips(
    params.durationSec || 0,
    params.currentTimeSec || 0,
    60
  );

  const controller = new AbortController();
  const job = {
    type: 'nocc',
    cacheKey,
    videoId: params.videoId,
    targetLang: targetLangCode,
    controller,
    listeners: new Set([{ port, requestId }]),
    aiCues: [],
    clipsDone: 0,
    clipsTotal: clips.length,
    modelUsed: model,
    completed: false,
  };
  activeJobs.set(cacheKey, job);

  const keepaliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 15000);

  broadcastToJob(job, (reqId) => ({
    type: 'PROGRESS',
    requestId: reqId,
    targetLang: targetLangCode,
    isAiAudio: true,
    clipsDone: 0,
    clipsTotal: clips.length,
  }));

  const runClip = async (clip) => {
    if (controller.signal.aborted) return;

    let pendingCues = [];
    let flushTimer = null;

    const flushCues = () => {
      flushTimer = null;
      if (pendingCues.length === 0) return;
      const chunk = pendingCues;
      pendingCues = [];
      broadcastToJob(job, (reqId) => ({
        type: 'AI_CUES_RESULT',
        requestId: reqId,
        targetLang: targetLangCode,
        cues: chunk,
        clipsDone: job.clipsDone,
        clipsTotal: job.clipsTotal,
        modelUsed: job.modelUsed,
        fromCache: false,
      }));
    };

    try {
      const { modelUsed } = await YTKT.geminiTranslator.streamGenerateSubtitlesFromYouTube({
        apiKey,
        model,
        videoId: params.videoId,
        videoTitle: params.videoTitle,
        startSec: clip.startSec,
        endSec: clip.endSec,
        unclipped: clip.unclipped,
        targetLangName: targetLangInfo.name,
        targetLangCode: targetLangInfo.code,
        signal: controller.signal,
        onCue: (cue, usedModel) => {
          job.modelUsed = usedModel || job.modelUsed;
          job.aiCues.push(cue);
          pendingCues.push(cue);
          if (!flushTimer) {
            flushTimer = setTimeout(flushCues, 100);
          }
        },
      });
      job.modelUsed = modelUsed || job.modelUsed;
      job.clipsDone++;
      if (flushTimer) clearTimeout(flushTimer);
      flushCues();
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
    }
  };

  try {
    let pendingClips = [...clips];
    let firstFatalError = null;

    for (let round = 0; round < 2 && pendingClips.length > 0; round++) {
      if (controller.signal.aborted) return;
      if (round > 0) await delayMs(2500, controller.signal);

      const failedClips = [];
      const workerCount = Math.min(MAX_PARALLEL_AUDIO_WORKERS, pendingClips.length);
      let cursor = 0;

      const worker = async () => {
        while (cursor < pendingClips.length && !controller.signal.aborted && !firstFatalError) {
          const clip = pendingClips[cursor++];
          try {
            await runClip(clip);
          } catch (err) {
            if (err && err.name === 'AbortError') return;
            if (err.code === 'NO_KEY' || err.code === 'INVALID_KEY' || err.code === 'AUTH_ERROR') {
              firstFatalError = err;
              controller.abort();
              return;
            }
            failedClips.push(clip);
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstFatalError) throw firstFatalError;
      pendingClips = failedClips;
    }

    if (controller.signal.aborted) return;

    // Sort, deduplicate clip-boundary repeats, and normalize cues cleanly before caching
    job.aiCues.sort((a, b) => a.startMs - b.startMs);
    const dedupedAi = [];
    for (const c of job.aiCues) {
      const prev = dedupedAi[dedupedAi.length - 1];
      if (prev && prev.text.trim() === c.text.trim() && Math.abs(c.startMs - prev.startMs) <= 3000) {
        prev.endMs = Math.max(prev.endMs, c.endMs);
        continue;
      }
      dedupedAi.push(c);
    }
    job.aiCues = dedupedAi;
    for (let i = 0; i < job.aiCues.length - 1; i++) {
      if (job.aiCues[i].endMs > job.aiCues[i + 1].startMs) {
        job.aiCues[i].endMs = Math.max(job.aiCues[i].startMs + 250, job.aiCues[i + 1].startMs);
      }
    }

    const allClipsSucceeded = job.clipsDone >= job.clipsTotal;
    job.completed = true;
    if (job.aiCues.length > 0 && allClipsSucceeded) {
      await writeCache(cacheKey, {
        complete: true,
        videoId: params.videoId,
        targetLang: targetLangCode,
        model,
        aiCues: job.aiCues,
      });
    }

    broadcastToJob(job, (reqId) => ({
      type: 'COMPLETE',
      requestId: reqId,
      targetLang: targetLangCode,
      fromCache: false,
      total: job.aiCues.length,
      complete: allClipsSucceeded,
      isAiAudio: true,
      modelUsed: job.modelUsed,
    }));
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    broadcastToJob(job, (reqId) => ({
      type: 'ERROR',
      requestId: reqId,
      targetLang: targetLangCode,
      code: err?.code || 'AUDIO_ERROR',
      retryable: err?.code !== 'NO_KEY' && err?.code !== 'INVALID_KEY' && err?.code !== 'AUTH_ERROR',
      message: err?.message || 'Could not generate audio subtitles for this video.',
    }));
  } finally {
    clearInterval(keepaliveTimer);
    if (activeJobs.get(cacheKey) === job) {
      activeJobs.delete(cacheKey);
    }
  }
}

/**
 * Port connection handler: detaching never kills active jobs; only explicit video navigation cancels.
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ytkt-translate') return;

  port.onDisconnect.addListener(() => {
    for (const job of activeJobs.values()) {
      for (const listener of Array.from(job.listeners)) {
        if (listener.port === port) {
          job.listeners.delete(listener);
        }
      }
    }
  });

  port.onMessage.addListener((msg) => {
    if (!msg) return;

    if (msg.type === 'TRANSLATE_TRACK') {
      startOrAttachCcJob(msg, port, msg.requestId);
    } else if (msg.type === 'GENERATE_NO_CC_SUBTITLES') {
      startOrAttachNoCcJob(msg, port, msg.requestId);
    } else if (msg.type === 'CANCEL_VIDEO' && msg.videoId) {
      for (const [key, job] of activeJobs.entries()) {
        if (job.videoId === msg.videoId) {
          for (const listener of Array.from(job.listeners)) {
            if (listener.port === port) job.listeners.delete(listener);
          }
          if (job.listeners.size === 0) {
            job.controller.abort();
            activeJobs.delete(key);
          }
        }
      }
    }
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details?.reason !== 'install') return;
  getSettings()
    .then((settings) => {
      if (!settings.apiKey) {
        chrome.tabs.create({ url: chrome.runtime.getURL('src/popup.html?setup=1') }).catch(() => {});
      }
    })
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'TEST_API_KEY') {
    YTKT.geminiTranslator
      .testApiKey(msg.apiKey, msg.model)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, message: err?.message || 'Test failed.' }));
    return true;
  }

  if (msg.type === 'CLEAR_CACHE') {
    const op = msg.videoId ? clearVideoCache(msg.videoId) : clearAllCache();
    op.then((count) => sendResponse({ ok: true, removed: count })).catch((err) =>
      sendResponse({ ok: false, message: err?.message || 'Failed to clear cache.' })
    );
    return true;
  }

  if (msg.type === 'GET_CACHE_STATS') {
    chrome.storage.local
      .get(CACHE_INDEX_KEY)
      .then((data) => {
        const index = Array.isArray(data[CACHE_INDEX_KEY]) ? data[CACHE_INDEX_KEY] : [];
        sendResponse({ ok: true, count: index.length });
      })
      .catch(() => sendResponse({ ok: true, count: 0 }));
    return true;
  }

  return false;
});

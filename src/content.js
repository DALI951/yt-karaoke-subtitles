/* global chrome, YTKT */
(function () {
  if (window.__YTKT_CONTENT_INSTALLED__) return;
  window.__YTKT_CONTENT_INSTALLED__ = true;

  const HOOK_SOURCE = 'ytkt-page-hook';
  const CONTENT_SOURCE = 'ytkt-content';
  const SETTINGS_KEY = 'ytkt_settings';
  const ORIGIN = window.location.origin;

  const {
    DEFAULT_SETTINGS,
    COLOR_THEMES,
    normalizeSettings,
    isRtlLanguage,
    hasRtlCharacters,
    getLanguageInfo,
  } = YTKT.languages;
  const { selectSourceTrack, isMatchingTimedTextUrl } = YTKT.trackSelector;
  const { parseTimedText } = YTKT.subtitleParser;
  const { buildWordSchedule, getWordState, findActiveCues } = YTKT.karaokeTiming;

  // --- Runtime state ---
  let settings = { ...DEFAULT_SETTINGS };
  let currentVideoId = '';
  let currentVideoTitle = '';
  let currentDurationSec = 0;
  let selectedSourceTrack = null; // null in Tier 4 (AI audio / No CC)
  let sourceMode = 'none'; // 'none' | 'manual' | 'asr' | 'ai_audio'
  let parsedCues = []; // [{ id, startMs, endMs, text, beats }]
  let detectedPalette = null;
  let translationsById = new Map(); // id -> translatedText
  let schedulesById = new Map(); // id -> { lines, totalWords }
  let aiCueDedupKeys = new Set(); // prevents duplicate cues on AI audio reconnect
  let activePort = null;
  let activeRequestId = 0;
  let isJobActive = false;
  let reconnectTimer = null;
  let autoRetryTimer = null;
  let autoRetryCount = 0;
  let timedTextFallbackTimer = null;

  let statusState = {
    phase: 'idle', // idle | disabled | discovering | no_key | loading_captions | translating | ai_listening | ready | error
    message: '',
    sourceMode: 'none',
    sourceTrackName: '',
    sourceLang: '',
    targetLang: 'ar',
    progressDone: 0,
    progressTotal: 0,
    fromCache: false,
    hasKaraokeBeats: false,
    modelUsed: '',
  };

  // DOM references
  let overlayEl = null;
  let toastEl = null;
  let toastTextEl = null;
  let toastHideTimer = null;
  let playerBtnEl = null;
  let resizeObserver = null;
  let playerClassObserver = null;
  let observedPlayerEl = null;
  let boundVideoEl = null;
  let rafId = null;

  // Render diffing state (zero DOM thrash at 60fps)
  let renderedCueSignature = '';
  let renderedWordNodes = []; // [{ word, el, lastState }]

  let reqCounter = 1;
  const pendingStateReqs = new Map();

  // --- Helpers ---
  function getVideoIdFromUrl() {
    try {
      const u = new URL(window.location.href);
      if (u.pathname === '/watch') return u.searchParams.get('v') || '';
      const shorts = /^\/shorts\/([^/?#]+)/.exec(u.pathname);
      if (shorts) return shorts[1];
      const live = /^\/live\/([^/?#]+)/.exec(u.pathname);
      if (live) return live[1];
      return u.searchParams.get('v') || '';
    } catch (_) {
      return '';
    }
  }

  function postToHook(msg) {
    try {
      window.postMessage({ source: CONTENT_SOURCE, ...msg }, ORIGIN);
    } catch (_) {}
  }

  function requestPlayerState(videoId) {
    return new Promise((resolve) => {
      const requestId = reqCounter++;
      const timer = setTimeout(() => {
        pendingStateReqs.delete(requestId);
        resolve(null);
      }, 1200);
      pendingStateReqs.set(requestId, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      postToHook({ type: 'GET_PLAYER_STATE', requestId, videoId });
    });
  }

  function updateStatus(patch) {
    statusState = { ...statusState, ...patch, targetLang: settings.targetLang, sourceMode };
    updatePlayerButtonState();
  }

  // --- Toast notifications ---
  function showToast(message, options) {
    ensureOverlayMounted();
    if (!toastEl || !toastTextEl) return;

    const opts = options || {};
    clearTimeout(toastHideTimer);
    toastTextEl.textContent = message;
    toastEl.classList.toggle('ytkt-toast-loading', Boolean(opts.loading));
    toastEl.classList.toggle('ytkt-toast-error', Boolean(opts.error));
    toastEl.classList.add('ytkt-toast-visible');

    if (opts.autoHideMs) {
      toastHideTimer = setTimeout(() => {
        toastEl?.classList.remove('ytkt-toast-visible');
      }, opts.autoHideMs);
    }
  }

  function hideToast() {
    clearTimeout(toastHideTimer);
    toastEl?.classList.remove('ytkt-toast-visible');
  }

  // --- Overlay DOM & styling ---
  function getPlayerContainer() {
    return document.querySelector('#movie_player');
  }

  function getVideoElement() {
    return (
      document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function isAdPlaying() {
    const player = getPlayerContainer();
    return Boolean(
      player &&
        (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))
    );
  }

  function shouldHideNativeCc() {
    if (!settings.enabled || isAdPlaying()) return false;
    return (
      translationsById.size > 0 ||
      isJobActive ||
      statusState.phase === 'translating' ||
      statusState.phase === 'ai_listening'
    );
  }

  function setNativeCcHidden(hidden) {
    const player = getPlayerContainer();
    if (!player) return;
    const want = Boolean(hidden);
    if (player.classList.contains('ytkt-hide-native-cc') !== want) {
      player.classList.toggle('ytkt-hide-native-cc', want);
    }
  }

  function syncNativeCcVisibility() {
    setNativeCcHidden(shouldHideNativeCc());
  }

  function hexToRgba(hex, alpha) {
    if (!hex || !hex.startsWith('#') || hex.length !== 7) {
      return `rgba(249, 196, 125, ${alpha})`;
    }
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function applyOverlayThemeAndScale() {
    if (!overlayEl) return;

    const themePreset = COLOR_THEMES[settings.theme] || COLOR_THEMES.auto;
    let litColor = themePreset.litColor;
    let unlitColor = themePreset.unlitColor;
    let shadowColor = themePreset.shadowColor;
    let glowColor = themePreset.glowColor;

    if (settings.theme === 'auto' && detectedPalette) {
      litColor = detectedPalette.litColor || litColor;
      unlitColor = detectedPalette.unlitColor || unlitColor;
      if (detectedPalette.shadowColor) {
        shadowColor = hexToRgba(detectedPalette.shadowColor, 0.96);
      }
      glowColor = hexToRgba(litColor, 0.55);
    }

    overlayEl.style.setProperty('--ytkt-lit', litColor);
    overlayEl.style.setProperty('--ytkt-unlit', unlitColor);
    overlayEl.style.setProperty('--ytkt-shadow', shadowColor);
    overlayEl.style.setProperty('--ytkt-glow', glowColor);
    overlayEl.dataset.backdrop = settings.backdrop || 'none';

    const player = getPlayerContainer();
    const playerH = player ? player.clientHeight : 480;
    const scale = Number(settings.fontScale) || 1.0;
    const computedPx = Math.max(15, Math.min(58, Math.round(playerH * 0.046 * scale)));
    overlayEl.style.setProperty('--ytkt-font-size', `${computedPx}px`);
  }

  function ensurePlayerToggleButton() {
    const controls = document.querySelector('#movie_player .ytp-right-controls');
    if (!controls) return;

    if (playerBtnEl && playerBtnEl.isConnected) {
      updatePlayerButtonState();
      return;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ytp-button ytkt-player-btn';
    btn.title = 'Toggle Karaoke Subtitle Translation';
    btn.setAttribute('aria-label', 'Toggle Karaoke Subtitle Translation');
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0014.07 6H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"/>
      </svg>
    `;
    btn.addEventListener('click', async () => {
      const nextEnabled = !settings.enabled;
      settings.enabled = nextEnabled;
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
      applyEnabledState();
    });

    const subtitlesBtn = controls.querySelector('.ytp-subtitles-button');
    if (subtitlesBtn && subtitlesBtn.parentNode === controls) {
      controls.insertBefore(btn, subtitlesBtn.nextSibling);
    } else {
      controls.prepend(btn);
    }
    playerBtnEl = btn;
    updatePlayerButtonState();
  }

  function updatePlayerButtonState() {
    if (!playerBtnEl) return;
    playerBtnEl.classList.toggle('ytkt-btn-active', Boolean(settings.enabled));
    const langInfo = getLanguageInfo(settings.targetLang);
    playerBtnEl.title = settings.enabled
      ? `Karaoke Subtitles (${langInfo.name}) — Click to hide`
      : `Karaoke Subtitles Hidden — Click to show (${langInfo.name})`;
  }

  function ensureOverlayMounted() {
    const player = getPlayerContainer();
    if (!player) return false;

    if (!overlayEl || !overlayEl.isConnected || overlayEl.parentElement !== player) {
      if (overlayEl) overlayEl.remove();
      overlayEl = document.createElement('div');
      overlayEl.id = 'ytkt-overlay';
      overlayEl.setAttribute('aria-live', 'off');
      player.appendChild(overlayEl);
    }

    if (!toastEl || !toastEl.isConnected || toastEl.parentElement !== player) {
      if (toastEl) toastEl.remove();
      toastEl = document.createElement('div');
      toastEl.id = 'ytkt-toast';
      toastEl.innerHTML = '<span class="ytkt-spinner"></span><span class="ytkt-toast-msg"></span>';
      toastTextEl = toastEl.querySelector('.ytkt-toast-msg');
      player.appendChild(toastEl);
    }

    if (!resizeObserver) {
      resizeObserver = new ResizeObserver(() => applyOverlayThemeAndScale());
    }
    if (observedPlayerEl !== player) {
      resizeObserver.disconnect();
      resizeObserver.observe(player);

      // Watch #movie_player class changes so YouTube toggling fullscreen/theater/ads
      // can NEVER strip `ytkt-hide-native-cc` and leak original captions back on screen!
      if (!playerClassObserver) {
        playerClassObserver = new MutationObserver(() => syncNativeCcVisibility());
      }
      playerClassObserver.disconnect();
      playerClassObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
      observedPlayerEl = player;
    }

    syncNativeCcVisibility();
    applyOverlayThemeAndScale();
    ensurePlayerToggleButton();
    bindVideoEvents();
    return true;
  }

  // --- Video synchronization & 60fps Karaoke Renderer ---
  function clearRenderedOverlay() {
    renderedCueSignature = '';
    renderedWordNodes = [];
    if (overlayEl) {
      overlayEl.textContent = '';
      overlayEl.classList.add('ytkt-hidden');
    }
  }

  function getCueSchedule(cue) {
    const translated = translationsById.get(cue.id);
    if (!translated) return null;

    let sched = schedulesById.get(cue.id);
    if (!sched || sched.sourceText !== translated) {
      const built = buildWordSchedule(cue, translated, settings.targetLang);
      sched = { ...built, sourceText: translated };
      schedulesById.set(cue.id, sched);
    }
    return sched;
  }

  function renderFrame() {
    syncNativeCcVisibility();
    if (!settings.enabled || !overlayEl || parsedCues.length === 0 || isAdPlaying()) {
      clearRenderedOverlay();
      return;
    }

    const video = getVideoElement();
    if (!video) return;

    const nowMs = Math.round(video.currentTime * 1000);
    const activeCues = findActiveCues(parsedCues, nowMs);

    // Filter to translated cues and deduplicate identical simultaneous text so the same line
    // is never rendered twice stacked on screen.
    const seenText = new Set();
    const readyCues = [];
    for (const c of activeCues) {
      const t = translationsById.get(c.id);
      if (!t) continue;
      const norm = t.replace(/\s+/g, ' ').trim();
      if (seenText.has(norm)) continue;
      seenText.add(norm);
      readyCues.push(c);
    }
    if (readyCues.length === 0) {
      if (renderedCueSignature !== '') {
        clearRenderedOverlay();
      }
      return;
    }

    overlayEl.classList.remove('ytkt-hidden');

    const sig = readyCues
      .map((c) => `${c.id}:${translationsById.get(c.id)}:${settings.showOriginal ? 1 : 0}`)
      .join('|');

    if (sig !== renderedCueSignature) {
      renderedCueSignature = sig;
      renderedWordNodes = [];
      overlayEl.textContent = '';

      const targetIsRtl = isRtlLanguage(settings.targetLang);

      for (const cue of readyCues) {
        const schedule = getCueSchedule(cue);
        if (!schedule || schedule.lines.length === 0) continue;

        const cueDiv = document.createElement('div');
        cueDiv.className = 'ytkt-cue';

        const translatedFull = translationsById.get(cue.id) || '';
        const lineDir = targetIsRtl || hasRtlCharacters(translatedFull) ? 'rtl' : 'ltr';

        for (const lineWords of schedule.lines) {
          const lineDiv = document.createElement('div');
          lineDiv.className = 'ytkt-line';
          lineDiv.setAttribute('dir', lineDir);

          for (let i = 0; i < lineWords.length; i++) {
            const word = lineWords[i];
            const span = document.createElement('span');
            span.className = 'ytkt-word';
            span.textContent = word.text;
            span.dataset.state = 'upcoming';
            lineDiv.appendChild(span);

            if (i < lineWords.length - 1) {
              lineDiv.appendChild(document.createTextNode(' '));
            }

            renderedWordNodes.push({
              word,
              el: span,
              lastState: 'upcoming',
            });
          }

          cueDiv.appendChild(lineDiv);
        }

        if (settings.showOriginal && cue.text && sourceMode !== 'ai_audio') {
          const origDiv = document.createElement('div');
          origDiv.className = 'ytkt-original-line';
          origDiv.setAttribute('dir', hasRtlCharacters(cue.text) ? 'rtl' : 'ltr');
          origDiv.textContent = cue.text;
          cueDiv.appendChild(origDiv);
        }

        overlayEl.appendChild(cueDiv);
      }
    }

    for (let i = 0; i < renderedWordNodes.length; i++) {
      const node = renderedWordNodes[i];
      const { state } = getWordState(node.word, nowMs);
      if (state !== node.lastState) {
        node.lastState = state;
        node.el.dataset.state = state;
      }
    }
  }

  function startRafLoop() {
    if (rafId !== null) return;
    const tick = () => {
      const video = getVideoElement();
      if (!video || video.paused || video.ended || !settings.enabled) {
        rafId = null;
        renderFrame(); // Keep active subtitle cleanly visible while paused!
        return;
      }
      renderFrame();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function stopRafLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function onVideoPlay() {
    renderFrame();
    startRafLoop();
  }

  function onVideoPauseOrSeek() {
    // Pausing NEVER stops background translation/transcription!
    renderFrame();
  }

  function onVideoTimeUpdate() {
    if (rafId === null && settings.enabled && translationsById.size > 0) {
      const video = getVideoElement();
      if (video && !video.paused && !video.ended) {
        startRafLoop();
      } else {
        renderFrame();
      }
    }
  }

  function bindVideoEvents() {
    const video = getVideoElement();
    if (!video || video === boundVideoEl) return;

    if (boundVideoEl) {
      boundVideoEl.removeEventListener('play', onVideoPlay);
      boundVideoEl.removeEventListener('playing', onVideoPlay);
      boundVideoEl.removeEventListener('pause', onVideoPauseOrSeek);
      boundVideoEl.removeEventListener('seeked', onVideoPauseOrSeek);
      boundVideoEl.removeEventListener('loadedmetadata', onVideoPauseOrSeek);
      boundVideoEl.removeEventListener('timeupdate', onVideoTimeUpdate);
    }

    boundVideoEl = video;
    video.addEventListener('play', onVideoPlay);
    video.addEventListener('playing', onVideoPlay);
    video.addEventListener('pause', onVideoPauseOrSeek);
    video.addEventListener('seeked', onVideoPauseOrSeek);
    video.addEventListener('loadedmetadata', onVideoPauseOrSeek);
    video.addEventListener('timeupdate', onVideoTimeUpdate);

    if (!video.paused && !video.ended) {
      startRafLoop();
    }
  }

  // --- Job lifecycle helpers ---
  function detachPortOnly() {
    clearTimeout(reconnectTimer);
    if (activePort) {
      try {
        activePort.disconnect();
      } catch (_) {}
      activePort = null;
    }
  }

  function cancelVideoJob(videoId) {
    clearTimeout(reconnectTimer);
    clearTimeout(autoRetryTimer);
    clearTimeout(timedTextFallbackTimer);
    isJobActive = false;
    autoRetryCount = 0;
    if (activePort) {
      try {
        if (videoId) {
          activePort.postMessage({ type: 'CANCEL_VIDEO', videoId });
        }
        activePort.disconnect();
      } catch (_) {}
      activePort = null;
    }
  }

  // --- Tiers 1-3: Translate CC (Manual English -> Manual Any -> Auto-Generated ASR) ---
  function startCcTranslation({ forceRefresh, silentReconnect } = {}) {
    clearTimeout(reconnectTimer);
    if (!currentVideoId || parsedCues.length === 0 || !selectedSourceTrack) return;

    const sourceBase = (selectedSourceTrack.languageCode || '').toLowerCase().split('-')[0];
    const targetBase = (settings.targetLang || 'ar').toLowerCase().split('-')[0];
    const targetInfo = getLanguageInfo(settings.targetLang);
    const sourceLabel = selectedSourceTrack.isAsr
      ? `${selectedSourceTrack.name} (Auto)`
      : selectedSourceTrack.name;

    // Same language already? Render karaoke directly with 0 API calls!
    if (sourceBase && sourceBase === targetBase) {
      translationsById = new Map();
      schedulesById = new Map();
      for (const cue of parsedCues) {
        translationsById.set(cue.id, cue.text);
      }
      isJobActive = false;
      if (settings.enabled) {
        setNativeCcHidden(true);
        renderFrame();
        startRafLoop();
      }
      updateStatus({
        phase: 'ready',
        message: `${sourceLabel} karaoke active`,
        progressDone: parsedCues.length,
        progressTotal: parsedCues.length,
        fromCache: true,
      });
      showToast(`${targetInfo.nativeName} karaoke ready`, { autoHideMs: 2000 });
      return;
    }

    if (!settings.apiKey || !settings.apiKey.trim()) {
      setNativeCcHidden(false);
      updateStatus({
        phase: 'no_key',
        message: 'Add your Gemini API key in the extension popup to start.',
      });
      showToast('Click the extension icon to add your Gemini API key', { error: true, autoHideMs: 4500 });
      return;
    }

    if (!silentReconnect) {
      translationsById = new Map();
      schedulesById = new Map();
      renderedCueSignature = '';
    }

    detachPortOnly();

    const requestId = ++activeRequestId;
    const videoIdForJob = currentVideoId;
    const port = chrome.runtime.connect({ name: 'ytkt-translate' });
    activePort = port;
    isJobActive = true;

    const video = getVideoElement();
    const currentTimeMs =
      video && !isAdPlaying() ? Math.max(0, Math.round(video.currentTime * 1000)) : 0;

    if (!silentReconnect) {
      updateStatus({
        phase: 'translating',
        message: `Translating ${sourceLabel} → ${targetInfo.name}…`,
        progressDone: translationsById.size,
        progressTotal: parsedCues.length,
        fromCache: false,
      });
      if (settings.enabled) {
        syncNativeCcVisibility();
        showToast(`Translating ${sourceLabel} → ${targetInfo.nativeName}…`, { loading: true });
      }
    }

    port.onMessage.addListener((msg) => {
      if (!msg || msg.requestId !== requestId || videoIdForJob !== currentVideoId) return;
      if (msg.targetLang && msg.targetLang !== settings.targetLang) return;

      if (msg.type === 'PROGRESS') {
        syncNativeCcVisibility();
        updateStatus({
          phase: 'translating',
          progressDone: msg.progress?.done || translationsById.size,
          progressTotal: msg.progress?.total || parsedCues.length,
        });
      } else if (msg.type === 'BATCH_RESULT') {
        autoRetryCount = 0;
        clearTimeout(autoRetryTimer);
        const map = msg.translations || {};
        for (const [idStr, text] of Object.entries(map)) {
          const id = Number(idStr);
          if (Number.isFinite(id) && typeof text === 'string' && text.trim()) {
            translationsById.set(id, text.trim());
          }
        }

        if (settings.enabled && translationsById.size > 0) {
          setNativeCcHidden(true);
          renderedCueSignature = '';
          renderFrame();
          startRafLoop();
        }

        const done = Math.max(msg.progress?.done || 0, translationsById.size);
        const total = msg.progress?.total || parsedCues.length;
        updateStatus({
          phase: done >= total ? 'ready' : 'translating',
          progressDone: done,
          progressTotal: total,
          fromCache: Boolean(msg.fromCache),
          modelUsed: msg.modelUsed || statusState.modelUsed,
          message:
            done >= total
              ? `${sourceLabel} → ${targetInfo.name}${msg.fromCache ? ' (saved)' : ''}`
              : `Translating ${sourceLabel} → ${targetInfo.name} (${done}/${total})…`,
        });

        if (settings.enabled && !msg.fromCache && done < total) {
          showToast(`Translating ${targetInfo.nativeName} (${done}/${total})…`, { loading: true });
        }
      } else if (msg.type === 'COMPLETE') {
        isJobActive = false;
        const missingCount = Math.max(0, parsedCues.length - translationsById.size);
        if (settings.enabled) {
          setNativeCcHidden(translationsById.size > 0);
          renderedCueSignature = '';
          renderFrame();
          startRafLoop();
        }

        // If a few lines still failed during a transient spike, quietly keep existing translations
        // and schedule a background retry without blanking out translated subtitles!
        if (msg.complete === false && missingCount > 0 && autoRetryCount < 2 && settings.enabled) {
          autoRetryCount++;
          clearTimeout(autoRetryTimer);
          autoRetryTimer = setTimeout(() => {
            if (videoIdForJob === currentVideoId && settings.enabled && !isJobActive) {
              startCcTranslation({ silentReconnect: true });
            }
          }, 3000 * autoRetryCount);
        } else if (settings.enabled && translationsById.size > 0) {
          showToast(
            `${targetInfo.nativeName} karaoke ready${msg.fromCache ? ' (saved)' : ''}`,
            { autoHideMs: 2200 }
          );
        }

        updateStatus({
          phase: 'ready',
          progressDone: translationsById.size,
          progressTotal: parsedCues.length,
          fromCache: Boolean(msg.fromCache),
          modelUsed: msg.modelUsed || statusState.modelUsed,
          message: `${sourceLabel} → ${targetInfo.name}${msg.fromCache ? ' (saved)' : ''}`,
        });
      } else if (msg.type === 'ERROR') {
        isJobActive = false;
        const canRetry = msg.retryable !== false && msg.code !== 'NO_KEY' && autoRetryCount < 3;
        if (canRetry && settings.enabled) {
          autoRetryCount++;
          // Never reveal native original CC while auto-retrying or if we already have translations!
          setNativeCcHidden(true);
          updateStatus({
            phase: 'translating',
            message: `Retrying ${targetInfo.name} translation (${autoRetryCount}/3)…`,
          });
          showToast(`Retrying ${targetInfo.nativeName} translation…`, { loading: true });
          clearTimeout(autoRetryTimer);
          autoRetryTimer = setTimeout(() => {
            if (videoIdForJob === currentVideoId && settings.enabled && !isJobActive) {
              startCcTranslation({ silentReconnect: translationsById.size > 0 });
            }
          }, 3000 * autoRetryCount);
          return;
        }
        // Keep translated subtitles visible if any succeeded; only restore native CC if 0 cues exist
        setNativeCcHidden(translationsById.size > 0 && settings.enabled);
        updateStatus({
          phase: msg.code === 'NO_KEY' ? 'no_key' : 'error',
          message: 'Translation temporarily unavailable.',
        });
        showToast('Translation paused — click ↻ in popup to retry', { error: true, autoHideMs: 4500 });
      }
    });

    port.onDisconnect.addListener(() => {
      if (activePort === port) activePort = null;
      if (
        isJobActive &&
        videoIdForJob === currentVideoId &&
        translationsById.size < parsedCues.length
      ) {
        reconnectTimer = setTimeout(() => {
          if (isJobActive && videoIdForJob === currentVideoId) {
            startCcTranslation({ silentReconnect: true });
          }
        }, 600);
      }
    });

    port.postMessage({
      type: 'TRANSLATE_TRACK',
      requestId,
      videoId: currentVideoId,
      videoTitle: currentVideoTitle,
      sourceLang: selectedSourceTrack.languageCode,
      sourceLangName: selectedSourceTrack.name,
      isAsr: Boolean(selectedSourceTrack.isAsr),
      targetLang: settings.targetLang,
      model: settings.model,
      currentTimeMs,
      cues: parsedCues.map((c) => ({
        id: c.id,
        startMs: c.startMs,
        endMs: c.endMs,
        text: c.text,
      })),
      forceRefresh: Boolean(forceRefresh),
    });
  }

  // --- Tier 4: NO CC AT ALL! Direct Gemini YouTube Audio Listening & Translation ---
  function startNoCcAiSubtitles({ forceRefresh, silentReconnect } = {}) {
    clearTimeout(reconnectTimer);
    if (!currentVideoId) return;

    const targetInfo = getLanguageInfo(settings.targetLang);
    sourceMode = 'ai_audio';
    selectedSourceTrack = null;

    if (!settings.apiKey || !settings.apiKey.trim()) {
      setNativeCcHidden(false);
      updateStatus({
        phase: 'no_key',
        message: 'Add your Gemini API key in the extension popup to start.',
      });
      showToast('Click the extension icon to add your Gemini API key', { error: true, autoHideMs: 4500 });
      return;
    }

    if (!silentReconnect) {
      parsedCues = [];
      translationsById = new Map();
      schedulesById = new Map();
      aiCueDedupKeys = new Set();
      renderedCueSignature = '';
    }

    detachPortOnly();

    const requestId = ++activeRequestId;
    const videoIdForJob = currentVideoId;
    const port = chrome.runtime.connect({ name: 'ytkt-translate' });
    activePort = port;
    isJobActive = true;

    const video = getVideoElement();
    const durationSec =
      currentDurationSec ||
      (video && Number.isFinite(video.duration) ? Math.round(video.duration) : 0);
    const currentTimeSec =
      video && !isAdPlaying() ? Math.max(0, Math.floor(video.currentTime)) : 0;

    if (!silentReconnect) {
      updateStatus({
        phase: 'ai_listening',
        sourceTrackName: 'Audio',
        sourceLang: 'audio',
        message: `Listening to audio → ${targetInfo.name}…`,
        progressDone: 0,
        progressTotal: 0,
        fromCache: false,
      });
      if (settings.enabled) {
        showToast(`Listening to audio (${targetInfo.nativeName})…`, { loading: true });
      }
    }

    port.onMessage.addListener((msg) => {
      if (!msg || msg.requestId !== requestId || videoIdForJob !== currentVideoId) return;
      if (msg.targetLang && msg.targetLang !== settings.targetLang) return;

      if (msg.type === 'AI_CUES_RESULT') {
        autoRetryCount = 0;
        clearTimeout(autoRetryTimer);
        const incoming = Array.isArray(msg.cues) ? msg.cues : [];
        let added = 0;

        for (const raw of incoming) {
          if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) continue;
          const cleanTxt = raw.text.trim();
          const key = `${Math.round(raw.startMs / 1000)}:${cleanTxt}`;
          if (aiCueDedupKeys.has(key)) continue;
          // Also avoid duplicate lines emitted right across adjacent 60s clip boundaries (within 3s)
          const nearDup = parsedCues.some(
            (existing) => existing.text === cleanTxt && Math.abs(existing.startMs - raw.startMs) <= 3000
          );
          if (nearDup) continue;
          aiCueDedupKeys.add(key);

          const id = parsedCues.length;
          const cue = {
            id,
            startMs: raw.startMs,
            endMs: raw.endMs,
            text: cleanTxt,
            beats: null,
          };
          parsedCues.push(cue);
          translationsById.set(id, cue.text);
          added++;
        }

        if (added > 0) {
          parsedCues.sort((a, b) => a.startMs - b.startMs);
          for (let i = 0; i < parsedCues.length - 1; i++) {
            if (parsedCues[i].endMs > parsedCues[i + 1].startMs) {
              parsedCues[i].endMs = Math.max(
                parsedCues[i].startMs + 250,
                parsedCues[i + 1].startMs
              );
            }
          }
          if (settings.enabled) {
            setNativeCcHidden(true);
            renderedCueSignature = '';
            renderFrame();
            startRafLoop();
          }
        }

        const clipsDone = msg.clipsDone || 0;
        const clipsTotal = msg.clipsTotal || 1;
        updateStatus({
          phase: clipsDone >= clipsTotal ? 'ready' : 'ai_listening',
          progressDone: parsedCues.length,
          progressTotal: parsedCues.length,
          fromCache: Boolean(msg.fromCache),
          modelUsed: msg.modelUsed || statusState.modelUsed,
          message:
            clipsDone >= clipsTotal
              ? `Audio → ${targetInfo.name}${msg.fromCache ? ' (saved)' : ''}`
              : `Audio → ${targetInfo.name} (${parsedCues.length} lines)…`,
        });

        if (settings.enabled && !msg.fromCache && clipsDone < clipsTotal) {
          showToast(
            `Subtitles → ${targetInfo.nativeName} (${parsedCues.length} lines ready)…`,
            { loading: true }
          );
        }
      } else if (msg.type === 'COMPLETE') {
        isJobActive = false;
        if (parsedCues.length === 0) {
          updateStatus({
            phase: 'ready',
            message: 'No speech/vocals detected in this video.',
          });
          showToast('No speech detected in audio', { autoHideMs: 3000 });
          return;
        }
        if (settings.enabled) {
          setNativeCcHidden(true);
          renderedCueSignature = '';
          renderFrame();
          startRafLoop();
          showToast(
            `${targetInfo.nativeName} subtitles ready${msg.fromCache ? ' (saved)' : ''}`,
            { autoHideMs: 2400 }
          );
        }
        updateStatus({
          phase: 'ready',
          progressDone: parsedCues.length,
          progressTotal: parsedCues.length,
          fromCache: Boolean(msg.fromCache),
          modelUsed: msg.modelUsed || statusState.modelUsed,
          message: `Audio → ${targetInfo.name}${msg.fromCache ? ' (saved)' : ''}`,
        });
      } else if (msg.type === 'ERROR') {
        isJobActive = false;
        const canRetry = msg.retryable !== false && msg.code !== 'NO_KEY' && autoRetryCount < 2;
        if (canRetry && settings.enabled) {
          autoRetryCount++;
          syncNativeCcVisibility();
          updateStatus({
            phase: 'ai_listening',
            message: `Retrying audio subtitles (${autoRetryCount}/2)…`,
          });
          showToast(`Retrying ${targetInfo.nativeName} subtitles…`, { loading: true });
          clearTimeout(autoRetryTimer);
          autoRetryTimer = setTimeout(() => {
            if (videoIdForJob === currentVideoId && settings.enabled && !isJobActive) {
              startNoCcAiSubtitles({ silentReconnect: parsedCues.length > 0 });
            }
          }, 3500 * autoRetryCount);
          return;
        }
        setNativeCcHidden(translationsById.size > 0 && settings.enabled);
        updateStatus({
          phase: msg.code === 'NO_KEY' ? 'no_key' : 'error',
          message: 'Audio subtitles temporarily unavailable.',
        });
        showToast('Subtitles temporarily unavailable — click ↻ to retry', { error: true, autoHideMs: 4500 });
      }
    });

    port.onDisconnect.addListener(() => {
      if (activePort === port) activePort = null;
      if (isJobActive && videoIdForJob === currentVideoId) {
        reconnectTimer = setTimeout(() => {
          if (isJobActive && videoIdForJob === currentVideoId) {
            startNoCcAiSubtitles({ silentReconnect: true });
          }
        }, 800);
      }
    });

    port.postMessage({
      type: 'GENERATE_NO_CC_SUBTITLES',
      requestId,
      videoId: currentVideoId,
      videoTitle: currentVideoTitle,
      durationSec,
      currentTimeSec,
      targetLang: settings.targetLang,
      model: settings.model,
      forceRefresh: Boolean(forceRefresh),
    });
  }

  // --- Track Discovery & TimedText Ingestion ---
  function ingestTimedTextPayload(msg) {
    if (!currentVideoId) return;
    if (msg.videoId && msg.videoId !== currentVideoId) return;
    // Wait until discoverForCurrentVideo picks the preferred source track (page-hook caches
    // the payload and replays it immediately on ACTIVATE_TRACK).
    if (!selectedSourceTrack) return;

    if (msg.url && !isMatchingTimedTextUrl(msg.url, selectedSourceTrack)) {
      return;
    }

    const parsed = parseTimedText(msg.body, {
      isAsr: Boolean(msg.isAsr || selectedSourceTrack?.isAsr),
    });
    if (!parsed.cues || parsed.cues.length === 0) return;

    clearTimeout(timedTextFallbackTimer);

    // Never restart an already-active or completed translation for duplicate timedtext fetches!
    if (
      sourceMode !== 'ai_audio' &&
      parsedCues.length === parsed.cues.length &&
      parsedCues.length > 0 &&
      parsedCues[0].text === parsed.cues[0].text &&
      (isJobActive || statusState.phase === 'ready' || translationsById.size > 0)
    ) {
      return;
    }

    // If AI audio was running as a fallback and real CC arrived, switch cleanly to real CC!
    if (sourceMode === 'ai_audio') {
      cancelVideoJob(currentVideoId);
    }

    sourceMode = selectedSourceTrack?.isAsr || msg.isAsr ? 'asr' : 'manual';
    parsedCues = parsed.cues;
    detectedPalette = parsed.palette;
    applyOverlayThemeAndScale();

    updateStatus({
      hasKaraokeBeats: parsed.hasKaraokeBeats,
      progressTotal: parsedCues.length,
    });

    if (settings.enabled) {
      startCcTranslation();
    }
  }

  let discoveryTimer = null;
  async function discoverForCurrentVideo(attempt = 0) {
    clearTimeout(discoveryTimer);

    const videoId = getVideoIdFromUrl();
    if (!videoId) {
      resetVideoState();
      updateStatus({ phase: 'idle', message: 'Open a YouTube video to start.' });
      return;
    }

    ensureOverlayMounted();

    if (videoId !== currentVideoId) {
      resetVideoState();
      currentVideoId = videoId;
    }

    if (!settings.enabled) {
      setNativeCcHidden(false);
      clearRenderedOverlay();
      updateStatus({ phase: 'disabled', message: 'Subtitles hidden (toggle ON to show).' });
      return;
    }

    // Already translating or ready for this video? Keep going without interrupting!
    if (isJobActive || translationsById.size > 0) {
      return;
    }

    updateStatus({ phase: 'discovering', message: 'Checking subtitles…' });

    const state = await requestPlayerState(videoId);
    if (videoId !== currentVideoId) return;

    if (!state || (!state.hasPlayer && attempt < 10)) {
      discoveryTimer = setTimeout(() => discoverForCurrentVideo(attempt + 1), 350);
      return;
    }

    currentVideoTitle = state.title || document.title.replace(/\s*-\s*YouTube$/, '');
    currentDurationSec = state.durationSec || 0;
    const tracks = Array.isArray(state.captionTracks) ? state.captionTracks : [];

    // Wait briefly for playerResponse to populate before concluding there are zero CC tracks
    if (tracks.length === 0 && (!state.isPlayerReadyForVideo || attempt < 4)) {
      discoveryTimer = setTimeout(() => discoverForCurrentVideo(attempt + 1), 400);
      return;
    }

    const chosen = selectSourceTrack(tracks, {
      activeVssId: state.activeTrack?.vssId,
      activeLang: state.activeTrack?.languageCode,
    });

    if (!chosen) {
      // TIER 4: ZERO CC tracks exist at all -> use Gemini direct YouTube audio transcription!
      startNoCcAiSubtitles();
      return;
    }

    selectedSourceTrack = chosen;
    sourceMode = chosen.isAsr ? 'asr' : 'manual';
    const trackLabel = chosen.isAsr ? `${chosen.name} (Auto)` : chosen.name;

    updateStatus({
      phase: 'loading_captions',
      sourceTrackName: trackLabel,
      sourceLang: chosen.languageCode,
      message: `Loading subtitles (${trackLabel})…`,
    });

    postToHook({
      type: 'ACTIVATE_TRACK',
      videoId,
      track: {
        languageCode: chosen.languageCode,
        vssId: chosen.vssId,
        isAsr: chosen.isAsr,
        name: chosen.name,
        baseUrl: chosen.baseUrl,
      },
    });

    // Safety fallback: if YouTube refuses to serve timedtext within 5 seconds (e.g. broken track),
    // automatically fall back to Tier 4 AI Audio listening so the user STILL gets subtitles!
    clearTimeout(timedTextFallbackTimer);
    timedTextFallbackTimer = setTimeout(() => {
      if (
        videoId === currentVideoId &&
        settings.enabled &&
        parsedCues.length === 0 &&
        !isJobActive
      ) {
        startNoCcAiSubtitles();
      }
    }, 5000);
  }

  function resetVideoState() {
    const prevVid = currentVideoId;
    cancelVideoJob(prevVid);
    stopRafLoop();
    clearRenderedOverlay();
    setNativeCcHidden(false);
    hideToast();
    currentVideoId = '';
    currentVideoTitle = '';
    currentDurationSec = 0;
    selectedSourceTrack = null;
    sourceMode = 'none';
    parsedCues = [];
    detectedPalette = null;
    translationsById = new Map();
    schedulesById = new Map();
    aiCueDedupKeys = new Set();
  }

  function applyEnabledState() {
    updatePlayerButtonState();
    if (!settings.enabled) {
      // Hide overlay cleanly WITHOUT aborting any active background translation/transcription!
      stopRafLoop();
      setNativeCcHidden(false);
      clearRenderedOverlay();
      hideToast();
      updateStatus({ phase: 'disabled', message: 'Subtitles hidden (background progress preserved).' });
      return;
    }

    if (translationsById.size > 0) {
      setNativeCcHidden(true);
      renderedCueSignature = '';
      renderFrame();
      startRafLoop();
      const targetInfo = getLanguageInfo(settings.targetLang);
      updateStatus({
        phase: isJobActive ? (sourceMode === 'ai_audio' ? 'ai_listening' : 'translating') : 'ready',
        message: `${statusState.sourceTrackName || 'Subtitles'} → ${targetInfo.name}`,
      });
    } else if (parsedCues.length > 0 && selectedSourceTrack) {
      startCcTranslation();
    } else {
      discoverForCurrentVideo(0);
    }
  }

  // --- Listeners: MAIN-world hook messages ---
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== HOOK_SOURCE) return;
    const msg = event.data;

    if (msg.type === 'PLAYER_STATE' && msg.requestId) {
      const cb = pendingStateReqs.get(msg.requestId);
      if (cb) {
        pendingStateReqs.delete(msg.requestId);
        cb(msg);
      }
    } else if (msg.type === 'TIMEDTEXT_CAPTURED') {
      ingestTimedTextPayload(msg);
    } else if (msg.type === 'PLAYER_DATA_CAPTURED') {
      const vid = getVideoIdFromUrl();
      if (vid && msg.videoId === vid && (!isJobActive && translationsById.size === 0)) {
        discoverForCurrentVideo(0);
      }
    }
  });

  // --- Listeners: Storage changes & Popup direct messages ---
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    const prev = settings;
    settings = normalizeSettings(changes[SETTINGS_KEY].newValue);

    applyOverlayThemeAndScale();
    updatePlayerButtonState();

    const needsRetranslate =
      prev.targetLang !== settings.targetLang ||
      prev.model !== settings.model ||
      (prev.apiKey !== settings.apiKey && settings.apiKey);

    if (prev.enabled !== settings.enabled) {
      applyEnabledState();
      return;
    }

    if (prev.showOriginal !== settings.showOriginal) {
      renderedCueSignature = '';
      renderFrame();
    }

    if (needsRetranslate && settings.enabled) {
      // Cancel any previous language job cleanly before starting the new target language
      cancelVideoJob(currentVideoId);
      translationsById = new Map();
      schedulesById = new Map();
      renderedCueSignature = '';
      if (sourceMode === 'ai_audio') {
        startNoCcAiSubtitles();
      } else if (parsedCues.length > 0 && selectedSourceTrack) {
        startCcTranslation();
      } else {
        discoverForCurrentVideo(0);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return false;

    if (msg.type === 'GET_TAB_STATUS') {
      sendResponse({
        ok: true,
        videoId: currentVideoId || getVideoIdFromUrl(),
        videoTitle: currentVideoTitle,
        status: statusState,
        detectedPalette,
      });
      return false;
    }

    if (msg.type === 'RETRANSLATE_VIDEO') {
      if (sourceMode === 'ai_audio') {
        startNoCcAiSubtitles({ forceRefresh: true });
      } else if (parsedCues.length > 0 && selectedSourceTrack) {
        startCcTranslation({ forceRefresh: true });
      } else {
        discoverForCurrentVideo(0);
      }
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  // --- Listeners: YouTube SPA navigation ---
  let lastObservedUrl = window.location.href;
  function handleNavigation() {
    const newVideoId = getVideoIdFromUrl();
    if (newVideoId !== currentVideoId) {
      discoverForCurrentVideo(0);
    } else if (newVideoId) {
      ensureOverlayMounted();
    }
  }

  window.addEventListener('yt-navigate-finish', handleNavigation);
  window.addEventListener('yt-page-data-updated', handleNavigation);
  window.addEventListener('popstate', handleNavigation);

  setInterval(() => {
    if (window.location.href !== lastObservedUrl) {
      lastObservedUrl = window.location.href;
      handleNavigation();
    } else if (currentVideoId) {
      ensureOverlayMounted();
    }
  }, 1000);

  // --- Boot ---
  async function boot() {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      settings = normalizeSettings(stored[SETTINGS_KEY]);
      if (!stored[SETTINGS_KEY] || stored[SETTINGS_KEY].settingsVersion !== settings.settingsVersion) {
        chrome.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
      }
    } catch (_) {
      settings = normalizeSettings(null);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => discoverForCurrentVideo(0), { once: true });
    } else {
      discoverForCurrentVideo(0);
    }
  }

  boot();
})();

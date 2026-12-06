/**
 * MAIN-world YouTube hook (runs at document_start before YouTube's player scripts).
 *
 * Responsibilities:
 * 1. Passively intercept YouTube's `/api/timedtext` responses (both manual AND auto-generated ASR,
 *    with valid Proof-of-Origin `pot` tokens) and forward them to the isolated content script.
 * 2. Passively capture `/youtubei/v1/player` responses so captionTracks stay accurate across SPA navigations.
 * 3. Expose safe player-API commands (`GET_PLAYER_STATE`, `ACTIVATE_TRACK`) to load the selected
 *    subtitle track (manual preferred, else ASR) cleanly.
 */
(function () {
  if (window.__YTKT_PAGE_HOOK_INSTALLED__) return;
  window.__YTKT_PAGE_HOOK_INSTALLED__ = true;

  const HOOK_SOURCE = 'ytkt-page-hook';
  const CONTENT_SOURCE = 'ytkt-content';
  const ORIGIN = window.location.origin;

  const playerResponsesByVideo = new Map();
  const capturedTimedTextByKey = new Map();
  const observedPotByVideo = new Map();

  function postToContent(payload) {
    try {
      window.postMessage({ source: HOOK_SOURCE, ...payload }, ORIGIN);
    } catch (_) {}
  }

  function extractVideoIdFromUrl(href) {
    try {
      const u = new URL(href || window.location.href, ORIGIN);
      if (u.pathname === '/watch') return u.searchParams.get('v') || '';
      const shortsMatch = /^\/shorts\/([^/?#]+)/.exec(u.pathname);
      if (shortsMatch) return shortsMatch[1];
      const liveMatch = /^\/live\/([^/?#]+)/.exec(u.pathname);
      if (liveMatch) return liveMatch[1];
      return u.searchParams.get('v') || '';
    } catch (_) {
      return '';
    }
  }

  function sanitizeTracks(rawTracks) {
    if (!Array.isArray(rawTracks)) return [];
    return rawTracks
      .filter((t) => t && typeof t === 'object')
      .map((t) => ({
        languageCode: t.languageCode || '',
        vssId: t.vssId || '',
        kind: t.kind || '',
        name:
          typeof t.name === 'string'
            ? t.name
            : t.name?.simpleText ||
              (Array.isArray(t.name?.runs) ? t.name.runs.map((r) => r.text || '').join('') : '') ||
              t.displayName ||
              t.languageCode ||
              '',
        baseUrl: typeof t.baseUrl === 'string' ? t.baseUrl : '',
        isTranslatable: Boolean(t.isTranslatable),
      }));
  }

  function recordPlayerResponse(resp) {
    if (!resp || typeof resp !== 'object') return;
    const videoId = resp?.videoDetails?.videoId || '';
    const rawTracks = resp?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!videoId) return;

    const durationSec = Number(resp?.videoDetails?.lengthSeconds) || 0;
    const entry = {
      videoId,
      title: resp?.videoDetails?.title || '',
      durationSec,
      captionTracks: sanitizeTracks(rawTracks),
      updatedAt: Date.now(),
    };
    playerResponsesByVideo.set(videoId, entry);

    if (playerResponsesByVideo.size > 30) {
      const firstKey = playerResponsesByVideo.keys().next().value;
      playerResponsesByVideo.delete(firstKey);
    }

    postToContent({
      type: 'PLAYER_DATA_CAPTURED',
      videoId: entry.videoId,
      title: entry.title,
      durationSec: entry.durationSec,
      captionTracks: entry.captionTracks,
    });
  }

  function makeTimedTextKeys(videoId, lang, kind, name) {
    const langLower = (lang || '').toLowerCase();
    const kindKey = kind === 'asr' ? 'asr' : 'manual';
    return [
      `${videoId}__${langLower}__${kindKey}__${name || ''}`,
      `${videoId}__${langLower}__${kindKey}`,
    ];
  }

  function handleTimedTextBody(urlString, bodyText) {
    if (!urlString || !bodyText || !bodyText.trim()) return;
    try {
      const u = new URL(urlString, ORIGIN);
      if (!u.pathname.includes('/api/timedtext')) return;

      const videoId = u.searchParams.get('v') || extractVideoIdFromUrl(window.location.href);
      const lang = u.searchParams.get('lang') || '';
      const kind = u.searchParams.get('kind') || '';
      const tlang = u.searchParams.get('tlang') || '';
      const name = u.searchParams.get('name') || '';
      const fmt = u.searchParams.get('fmt') || '';
      const pot = u.searchParams.get('pot') || '';

      if (videoId && pot) {
        observedPotByVideo.set(videoId, pot);
      }

      // Skip YouTube's own auto-translated feed (`tlang`), keep both manual and ASR source tracks!
      if (tlang) return;
      if (!videoId || !lang) return;

      const record = {
        videoId,
        lang,
        kind,
        isAsr: kind === 'asr',
        name,
        fmt,
        url: u.toString(),
        body: bodyText,
        capturedAt: Date.now(),
      };

      for (const k of makeTimedTextKeys(videoId, lang, kind, name)) {
        capturedTimedTextByKey.set(k, record);
      }

      if (capturedTimedTextByKey.size > 80) {
        const firstKey = capturedTimedTextByKey.keys().next().value;
        capturedTimedTextByKey.delete(firstKey);
      }

      postToContent({
        type: 'TIMEDTEXT_CAPTURED',
        ...record,
      });
    } catch (_) {}
  }

  // --- 1. Wrap window.fetch ---
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const urlString =
        typeof input === 'string'
          ? input
          : input && typeof input.url === 'string'
          ? input.url
          : '';

      const promise = origFetch.apply(this, arguments);

      if (urlString && (urlString.includes('/api/timedtext') || urlString.includes('/youtubei/v1/player'))) {
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            const cloned = res.clone();
            if (urlString.includes('/api/timedtext')) {
              cloned
                .text()
                .then((txt) => handleTimedTextBody(res.url || urlString, txt))
                .catch(() => {});
            } else if (urlString.includes('/youtubei/v1/player')) {
              cloned
                .json()
                .then((json) => recordPlayerResponse(json))
                .catch(() => {});
            }
          })
          .catch(() => {});
      }

      return promise;
    };
  }

  // --- 2. Wrap XMLHttpRequest ---
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ytktUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const urlString = this.__ytktUrl || '';
    if (urlString.includes('/api/timedtext') || urlString.includes('/youtubei/v1/player')) {
      this.addEventListener('load', function () {
        try {
          if (this.status < 200 || this.status >= 300) return;
          if (this.responseType && this.responseType !== 'text') return;
          const text = this.responseText;
          if (!text) return;
          if (urlString.includes('/api/timedtext')) {
            handleTimedTextBody(this.responseURL || urlString, text);
          } else if (urlString.includes('/youtubei/v1/player')) {
            const json = JSON.parse(text);
            recordPlayerResponse(json);
          }
        } catch (_) {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // --- 3. Authoritative player state ---
  function getMoviePlayer() {
    return document.querySelector('#movie_player');
  }

  function collectPlayerState(requestedVideoId) {
    const player = getMoviePlayer();
    const urlVideoId = requestedVideoId || extractVideoIdFromUrl(window.location.href);

    let playerResp = null;
    if (player && typeof player.getPlayerResponse === 'function') {
      try {
        playerResp = player.getPlayerResponse();
      } catch (_) {}
    }

    const playerRespVideoId = playerResp?.videoDetails?.videoId || '';
    const initResp = window.ytInitialPlayerResponse;
    const initRespVideoId = initResp?.videoDetails?.videoId || '';

    let videoId = urlVideoId || playerRespVideoId || initRespVideoId;
    let title = '';
    let durationSec = 0;
    let captionTracks = [];
    let isPlayerReadyForVideo = false;

    if (playerResp && (!videoId || playerRespVideoId === videoId)) {
      videoId = playerRespVideoId || videoId;
      title = playerResp?.videoDetails?.title || '';
      durationSec = Number(playerResp?.videoDetails?.lengthSeconds) || 0;
      captionTracks = sanitizeTracks(
        playerResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks
      );
      isPlayerReadyForVideo = true;
    }

    if (captionTracks.length === 0 && videoId && playerResponsesByVideo.has(videoId)) {
      const cached = playerResponsesByVideo.get(videoId);
      captionTracks = cached.captionTracks;
      title = title || cached.title;
      durationSec = durationSec || cached.durationSec;
      isPlayerReadyForVideo = true;
    }

    if (captionTracks.length === 0 && initResp && (!videoId || initRespVideoId === videoId)) {
      captionTracks = sanitizeTracks(
        initResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks
      );
      title = title || initResp?.videoDetails?.title || '';
      durationSec = durationSec || Number(initResp?.videoDetails?.lengthSeconds) || 0;
      isPlayerReadyForVideo = true;
    }

    let activeTrack = null;
    if (player && typeof player.getOption === 'function') {
      try {
        const playerVid = player.getVideoData?.()?.video_id || '';
        if (!videoId || !playerVid || playerVid === videoId) {
          const current = player.getOption('captions', 'track');
          if (current && current.languageCode) {
            activeTrack = {
              languageCode: current.languageCode || '',
              vssId: current.vss_id || current.vssId || '',
              kind: current.kind || '',
              name: current.displayName || current.name || current.languageCode || '',
            };
          }
          if (captionTracks.length === 0) {
            const tracklist = player.getOption('captions', 'tracklist');
            if (Array.isArray(tracklist) && tracklist.length > 0) {
              captionTracks = tracklist.map((t) => ({
                languageCode: t.languageCode || '',
                vssId: t.vss_id || t.vssId || '',
                kind: t.kind || '',
                name: t.displayName || t.name || t.languageCode || '',
                baseUrl: '',
                isTranslatable: Boolean(t.is_translateable),
              }));
            }
          }
        }
      } catch (_) {}
    }

    if (!durationSec && player && typeof player.getDuration === 'function') {
      try {
        durationSec = Math.round(player.getDuration() || 0);
      } catch (_) {}
    }

    if (!title) {
      try {
        title = player?.getVideoData?.()?.title || document.title.replace(/\s*-\s*YouTube$/, '');
      } catch (_) {}
    }

    return {
      videoId,
      title,
      durationSec,
      captionTracks,
      activeTrack,
      hasPlayer: Boolean(player),
      isPlayerReadyForVideo,
    };
  }

  function findCachedTimedText(videoId, desiredTrack) {
    if (!videoId || !desiredTrack || !desiredTrack.languageCode) return null;
    const langLower = desiredTrack.languageCode.toLowerCase();
    const kindKey = desiredTrack.isAsr ? 'asr' : 'manual';
    return capturedTimedTextByKey.get(`${videoId}__${langLower}__${kindKey}`) || null;
  }

  async function activateTrack(videoId, desiredTrack) {
    if (!desiredTrack || !desiredTrack.languageCode) return;

    // 1. Return already-intercepted timedtext immediately if cached!
    const existing = findCachedTimedText(videoId, desiredTrack);
    if (existing && existing.body) {
      postToContent({ type: 'TIMEDTEXT_CAPTURED', ...existing });
      return;
    }

    const player = getMoviePlayer();
    if (player && typeof player.loadModule === 'function') {
      try {
        player.loadModule('captions');
      } catch (_) {}
    }

    const trySelectViaPlayer = () => {
      if (!player || typeof player.getOption !== 'function' || typeof player.setOption !== 'function') {
        return false;
      }
      try {
        const playerVid = player.getVideoData?.()?.video_id || '';
        if (playerVid && videoId && playerVid !== videoId) {
          return false;
        }

        const list = player.getOption('captions', 'tracklist');
        if (!Array.isArray(list) || list.length === 0) {
          if (typeof player.loadModule === 'function') {
            player.loadModule('captions');
          }
          return false;
        }

        // Filter pool by whether we want manual vs ASR
        const wantAsr = Boolean(desiredTrack.isAsr);
        const pool = list.filter((t) => {
          if (!t) return false;
          const tIsAsr =
            t.kind === 'asr' || (typeof t.vss_id === 'string' && t.vss_id.startsWith('a.'));
          return wantAsr ? tIsAsr : !tIsAsr;
        });

        const match =
          pool.find(
            (t) =>
              desiredTrack.vssId &&
              (t.vss_id === desiredTrack.vssId || t.vssId === desiredTrack.vssId)
          ) ||
          pool.find(
            (t) =>
              (t.languageCode || '').toLowerCase() === desiredTrack.languageCode.toLowerCase()
          );

        if (!match) return false;

        const current = player.getOption('captions', 'track');
        const currentIsAsr = Boolean(
          current &&
            (current.kind === 'asr' ||
              (typeof current.vss_id === 'string' && current.vss_id.startsWith('a.')))
        );
        const alreadySelected =
          current &&
          (current.languageCode || '').toLowerCase() === (match.languageCode || '').toLowerCase() &&
          currentIsAsr === wantAsr;

        if (alreadySelected) {
          player.setOption('captions', 'track', {});
          setTimeout(() => {
            try {
              player.setOption('captions', 'track', match);
            } catch (_) {}
          }, 80);
        } else {
          player.setOption('captions', 'track', match);
        }
        return true;
      } catch (_) {
        return false;
      }
    };

    let triggered = trySelectViaPlayer();
    if (!triggered) {
      for (let attempt = 0; attempt < 8; attempt++) {
        await new Promise((r) => setTimeout(r, 200));
        const hit = findCachedTimedText(videoId, desiredTrack);
        if (hit) {
          postToContent({ type: 'TIMEDTEXT_CAPTURED', ...hit });
          return;
        }
        triggered = trySelectViaPlayer();
        if (triggered) break;
      }
    }

    // Fallback direct fetch if player didn't issue timedtext XHR within 1.4s
    setTimeout(async () => {
      if (findCachedTimedText(videoId, desiredTrack)) return;
      if (!desiredTrack.baseUrl) return;
      try {
        const u = new URL(desiredTrack.baseUrl, ORIGIN);
        u.searchParams.set('fmt', 'json3');
        const pot = observedPotByVideo.get(videoId);
        if (pot && !u.searchParams.get('pot')) {
          u.searchParams.set('pot', pot);
          u.searchParams.set('potc', '1');
        }
        const res = await origFetch(u.toString(), { credentials: 'include' });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.trim()) {
            handleTimedTextBody(u.toString(), txt);
          }
        }
      } catch (_) {}
    }, 1400);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== CONTENT_SOURCE) return;
    const msg = event.data;

    if (msg.type === 'GET_PLAYER_STATE') {
      const state = collectPlayerState(msg.videoId);
      postToContent({
        type: 'PLAYER_STATE',
        requestId: msg.requestId,
        ...state,
      });
    } else if (msg.type === 'ACTIVATE_TRACK' || msg.type === 'ACTIVATE_MANUAL_TRACK') {
      activateTrack(msg.videoId, msg.track);
    }
  });
})();

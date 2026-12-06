/* global chrome, YTKT */
(function () {
  const SETTINGS_KEY = 'ytkt_settings';
  const {
    TARGET_LANGUAGES,
    GEMINI_MODELS,
    COLOR_THEMES,
    normalizeSettings,
    maskApiKey,
    getLanguageInfo,
  } = YTKT.languages;

  const isSetupTab = new URLSearchParams(window.location.search).get('setup') === '1';
  if (isSetupTab) {
    document.body.classList.add('setup-tab');
  }

  const els = {
    enabledSwitchWrap: document.getElementById('enabledSwitchWrap'),
    enabledToggle: document.getElementById('enabledToggle'),
    apiKeyGate: document.getElementById('apiKeyGate'),
    gateApiKeyInput: document.getElementById('gateApiKeyInput'),
    gatePasteBtn: document.getElementById('gatePasteBtn'),
    gateToggleVisBtn: document.getElementById('gateToggleVisBtn'),
    gateModelSelect: document.getElementById('gateModelSelect'),
    gateFeedback: document.getElementById('gateFeedback'),
    gateSaveTestBtn: document.getElementById('gateSaveTestBtn'),
    gateSaveOnlyBtn: document.getElementById('gateSaveOnlyBtn'),
    gateCancelBtn: document.getElementById('gateCancelBtn'),
    mainControls: document.getElementById('mainControls'),
    setupDoneBanner: document.getElementById('setupDoneBanner'),
    statusCard: document.getElementById('statusCard'),
    statusMain: document.getElementById('statusMain'),
    statusSub: document.getElementById('statusSub'),
    retranslateBtn: document.getElementById('retranslateBtn'),
    targetLangSelect: document.getElementById('targetLangSelect'),
    modelSelect: document.getElementById('modelSelect'),
    themeSelect: document.getElementById('themeSelect'),
    backdropSelect: document.getElementById('backdropSelect'),
    fontScaleRange: document.getElementById('fontScaleRange'),
    fontScaleValue: document.getElementById('fontScaleValue'),
    showOriginalCheck: document.getElementById('showOriginalCheck'),
    keyMaskedLabel: document.getElementById('keyMaskedLabel'),
    testKeyBtn: document.getElementById('testKeyBtn'),
    changeKeyBtn: document.getElementById('changeKeyBtn'),
    clearKeyBtn: document.getElementById('clearKeyBtn'),
    inlineKeyFeedback: document.getElementById('inlineKeyFeedback'),
    cacheInfo: document.getElementById('cacheInfo'),
    clearCacheBtn: document.getElementById('clearCacheBtn'),
  };

  let settings = normalizeSettings(null);
  let activeTabId = null;
  let editingExistingKey = false;
  let statusInterval = null;

  function setFeedback(el, text, kind) {
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.dataset.kind = '';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.dataset.kind = kind || 'info';
  }

  function populateDropdowns() {
    for (const lang of TARGET_LANGUAGES) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent =
        lang.nativeName !== lang.name ? `${lang.nativeName} (${lang.name})` : lang.name;
      els.targetLangSelect.appendChild(opt);
    }

    for (const m of GEMINI_MODELS) {
      for (const sel of [els.modelSelect, els.gateModelSelect]) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.label;
        sel.appendChild(opt);
      }
    }

    for (const theme of Object.values(COLOR_THEMES)) {
      const opt = document.createElement('option');
      opt.value = theme.id;
      opt.textContent = theme.label;
      els.themeSelect.appendChild(opt);
    }
  }

  function renderViewMode(justSaved) {
    const hasKey = Boolean(settings.apiKey && settings.apiKey.trim());
    const showGate = !hasKey || editingExistingKey;
    els.apiKeyGate.hidden = !showGate;
    els.mainControls.hidden = showGate;
    els.enabledSwitchWrap.hidden = showGate;
    els.gateCancelBtn.hidden = !(hasKey && editingExistingKey);
    els.setupDoneBanner.hidden = !(isSetupTab && hasKey && justSaved);

    if (showGate) {
      els.gateModelSelect.value = settings.model || 'gemini-3.5-flash-lite';
      els.gateApiKeyInput.type = 'password';
      els.gateApiKeyInput.value = editingExistingKey ? settings.apiKey : '';
      setFeedback(els.gateFeedback, '', '');
      setTimeout(() => els.gateApiKeyInput.focus(), 40);
    } else {
      els.keyMaskedLabel.textContent = `Saved • ${maskApiKey(settings.apiKey)}`;
    }
  }

  function applySettingsToUi() {
    els.enabledToggle.checked = Boolean(settings.enabled);
    els.targetLangSelect.value = settings.targetLang || 'ar';
    els.modelSelect.value = settings.model || 'gemini-3.5-flash-lite';
    els.gateModelSelect.value = settings.model || 'gemini-3.5-flash-lite';
    els.themeSelect.value = settings.theme || 'auto';
    els.backdropSelect.value = settings.backdrop || 'none';
    const scale = Number(settings.fontScale) || 1.0;
    els.fontScaleRange.value = String(scale);
    els.fontScaleValue.textContent = `${Math.round(scale * 100)}%`;
    els.showOriginalCheck.checked = Boolean(settings.showOriginal);
    els.keyMaskedLabel.textContent = `Saved • ${maskApiKey(settings.apiKey)}`;
  }

  async function saveSettings(patch) {
    settings = normalizeSettings({ ...settings, ...patch });
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  }

  async function testKeyConnection(apiKey, model) {
    return chrome.runtime.sendMessage({
      type: 'TEST_API_KEY',
      apiKey,
      model,
    });
  }

  async function refreshCacheStats() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_CACHE_STATS' });
      const count = res?.count || 0;
      els.cacheInfo.textContent = `${count} ${count === 1 ? 'video' : 'videos'} cached`;
    } catch (_) {
      els.cacheInfo.textContent = 'Ready';
    }
  }

  async function refreshTabStatus() {
    if (!settings.apiKey || editingExistingKey) return;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
        els.statusCard.dataset.phase = 'idle';
        els.statusMain.textContent = 'Open a YouTube video';
        els.statusSub.textContent = 'Works on videos with or without captions.';
        els.retranslateBtn.hidden = true;
        return;
      }

      activeTabId = tab.id;
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TAB_STATUS' }).catch(() => null);
      if (!resp || !resp.ok) {
        els.statusCard.dataset.phase = 'idle';
        els.statusMain.textContent = 'Refresh YouTube tab once';
        els.statusSub.textContent = 'Reload the open YouTube tab to start subtitles.';
        els.retranslateBtn.hidden = true;
        return;
      }

      const st = resp.status || {};
      const targetInfo = getLanguageInfo(st.targetLang || settings.targetLang);
      const visualPhase = st.phase === 'ai_listening' ? 'translating' : st.phase || 'idle';
      els.statusCard.dataset.phase = visualPhase;

      if (st.phase === 'ready') {
        const srcLabel =
          st.sourceMode === 'ai_audio'
            ? 'Audio'
            : st.sourceTrackName || st.sourceLang || 'Subtitles';
        els.statusMain.textContent = `${srcLabel} → ${targetInfo.nativeName}`;
        const extras = [];
        if (st.sourceMode === 'ai_audio') extras.push('From video audio');
        else if (st.hasKaraokeBeats) extras.push('Beat-synced');
        else extras.push('Word-synced');
        if (st.fromCache) extras.push('Saved');
        if (st.progressTotal) extras.push(`${st.progressTotal} lines`);
        els.statusSub.textContent = extras.join(' • ');
        els.retranslateBtn.hidden = false;
      } else if (st.phase === 'ai_listening') {
        els.statusMain.textContent = 'Listening to audio…';
        els.statusSub.textContent = st.progressDone
          ? `${st.progressDone} lines ready (${targetInfo.nativeName})`
          : `Generating ${targetInfo.name} subtitles from video audio…`;
        els.retranslateBtn.hidden = true;
      } else if (st.phase === 'translating') {
        els.statusMain.textContent = `Translating (${st.progressDone || 0}/${st.progressTotal || '?'})…`;
        els.statusSub.textContent = `${st.sourceTrackName || st.sourceLang} → ${targetInfo.name}`;
        els.retranslateBtn.hidden = true;
      } else if (st.phase === 'no_key') {
        els.statusMain.textContent = 'Gemini API key required';
        els.statusSub.textContent = 'Click Change below to add or update your key.';
        els.retranslateBtn.hidden = true;
      } else if (st.phase === 'error') {
        els.statusMain.textContent = 'Translation paused';
        els.statusSub.textContent = st.message || 'Check your API key or click ↻ to retry.';
        els.retranslateBtn.hidden = false;
      } else if (st.phase === 'disabled') {
        els.statusMain.textContent = 'Subtitles hidden';
        els.statusSub.textContent = 'Toggle ON above to show translated subtitles.';
        els.retranslateBtn.hidden = true;
      } else {
        els.statusMain.textContent = st.message || 'Waiting for YouTube video…';
        els.statusSub.textContent = resp.videoTitle || 'Works on videos with or without captions.';
        els.retranslateBtn.hidden = true;
      }
    } catch (_) {
      els.statusCard.dataset.phase = 'idle';
    }
  }

  async function handleGateSave(shouldTest) {
    const rawKey = els.gateApiKeyInput.value.trim();
    const chosenModel = els.gateModelSelect.value || 'gemini-3.5-flash-lite';
    if (!rawKey) {
      setFeedback(els.gateFeedback, 'Please paste your Gemini API key first.', 'err');
      els.gateApiKeyInput.focus();
      return;
    }

    if (shouldTest) {
      els.gateSaveTestBtn.disabled = true;
      els.gateSaveOnlyBtn.disabled = true;
      els.gateSaveTestBtn.textContent = 'Testing key…';
      setFeedback(els.gateFeedback, 'Verifying key with Gemini API…', 'info');
      try {
        const res = await testKeyConnection(rawKey, chosenModel);
        if (!res || !res.ok) {
          setFeedback(
            els.gateFeedback,
            res?.message || 'Key check failed. Double-check your key or save without testing.',
            'err'
          );
          return;
        }
        setFeedback(els.gateFeedback, res.message || 'Key verified!', 'ok');
      } catch (err) {
        setFeedback(els.gateFeedback, err?.message || 'Could not reach Gemini API.', 'err');
        return;
      } finally {
        els.gateSaveTestBtn.disabled = false;
        els.gateSaveOnlyBtn.disabled = false;
        els.gateSaveTestBtn.textContent = 'Save & Test Key';
      }
    }

    await saveSettings({ apiKey: rawKey, model: chosenModel });
    editingExistingKey = false;
    applySettingsToUi();
    setFeedback(els.inlineKeyFeedback, shouldTest ? 'Key verified and saved.' : 'Key saved locally.', 'ok');
    renderViewMode(true);
    await Promise.all([refreshCacheStats(), refreshTabStatus()]);
  }

  function bindEvents() {
    els.gatePasteBtn.addEventListener('click', async () => {
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
          setFeedback(els.gateFeedback, 'Clipboard access unavailable — paste with Ctrl+V.', 'err');
          els.gateApiKeyInput.focus();
          return;
        }
        const text = (await navigator.clipboard.readText() || '').trim();
        if (!text) {
          setFeedback(els.gateFeedback, 'Your clipboard is empty. Copy your Gemini API key first.', 'err');
          return;
        }
        els.gateApiKeyInput.value = text;
        setFeedback(els.gateFeedback, `Pasted key (${maskApiKey(text)}) — click Save & Test Key.`, 'ok');
      } catch (_) {
        setFeedback(els.gateFeedback, 'Could not read clipboard — press Ctrl+V in the box.', 'err');
        els.gateApiKeyInput.focus();
      }
    });

    els.gateToggleVisBtn.addEventListener('click', () => {
      const isHidden = els.gateApiKeyInput.type === 'password';
      els.gateApiKeyInput.type = isHidden ? 'text' : 'password';
    });

    els.gateSaveTestBtn.addEventListener('click', () => handleGateSave(true));
    els.gateSaveOnlyBtn.addEventListener('click', () => handleGateSave(false));

    els.gateApiKeyInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleGateSave(true);
      }
    });

    els.gateCancelBtn.addEventListener('click', () => {
      editingExistingKey = false;
      renderViewMode(false);
    });

    els.changeKeyBtn.addEventListener('click', () => {
      editingExistingKey = true;
      setFeedback(els.inlineKeyFeedback, '', '');
      renderViewMode(false);
    });

    els.clearKeyBtn.addEventListener('click', async () => {
      await saveSettings({ apiKey: '' });
      editingExistingKey = false;
      setFeedback(els.inlineKeyFeedback, '', '');
      renderViewMode(false);
    });

    els.testKeyBtn.addEventListener('click', async () => {
      els.testKeyBtn.disabled = true;
      els.testKeyBtn.textContent = '…';
      setFeedback(els.inlineKeyFeedback, 'Testing saved key…', 'info');
      try {
        const res = await testKeyConnection(settings.apiKey, settings.model);
        setFeedback(
          els.inlineKeyFeedback,
          res?.ok ? (res.message || 'Key is working.') : (res?.message || 'Key test failed.'),
          res?.ok ? 'ok' : 'err'
        );
      } catch (err) {
        setFeedback(els.inlineKeyFeedback, err?.message || 'Key test failed.', 'err');
      } finally {
        els.testKeyBtn.disabled = false;
        els.testKeyBtn.textContent = 'Test';
      }
    });

    els.enabledToggle.addEventListener('change', async () => {
      await saveSettings({ enabled: els.enabledToggle.checked });
      setTimeout(refreshTabStatus, 200);
    });

    els.targetLangSelect.addEventListener('change', async () => {
      await saveSettings({ targetLang: els.targetLangSelect.value });
      setTimeout(refreshTabStatus, 300);
    });

    els.modelSelect.addEventListener('change', async () => {
      await saveSettings({ model: els.modelSelect.value });
      setTimeout(refreshTabStatus, 300);
    });

    els.themeSelect.addEventListener('change', async () => {
      await saveSettings({ theme: els.themeSelect.value });
    });

    els.backdropSelect.addEventListener('change', async () => {
      await saveSettings({ backdrop: els.backdropSelect.value });
    });

    els.fontScaleRange.addEventListener('input', () => {
      const val = parseFloat(els.fontScaleRange.value);
      els.fontScaleValue.textContent = `${Math.round(val * 100)}%`;
    });

    els.fontScaleRange.addEventListener('change', async () => {
      await saveSettings({ fontScale: parseFloat(els.fontScaleRange.value) });
    });

    els.showOriginalCheck.addEventListener('change', async () => {
      await saveSettings({ showOriginal: els.showOriginalCheck.checked });
    });

    els.retranslateBtn.addEventListener('click', async () => {
      if (!activeTabId) return;
      await chrome.tabs.sendMessage(activeTabId, { type: 'RETRANSLATE_VIDEO' }).catch(() => {});
      setTimeout(refreshTabStatus, 300);
    });

    els.clearCacheBtn.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
      await refreshCacheStats();
    });
  }

  async function init() {
    populateDropdowns();
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    settings = normalizeSettings(stored[SETTINGS_KEY]);
    if (!stored[SETTINGS_KEY] || stored[SETTINGS_KEY].settingsVersion !== settings.settingsVersion) {
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
    }
    applySettingsToUi();
    bindEvents();
    renderViewMode(false);
    await Promise.all([refreshCacheStats(), refreshTabStatus()]);

    if (statusInterval) clearInterval(statusInterval);
    statusInterval = setInterval(refreshTabStatus, 900);
  }

  init();
})();

(function (root, factory) {
  const exported = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  } else {
    root.YTKT = root.YTKT || {};
    root.YTKT.languages = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const TARGET_LANGUAGES = [
    { code: 'ar', name: 'Arabic', nativeName: 'العربية', rtl: true },
    { code: 'en', name: 'English', nativeName: 'English', rtl: false },
    { code: 'fr', name: 'French', nativeName: 'Français', rtl: false },
    { code: 'es', name: 'Spanish', nativeName: 'Español', rtl: false },
    { code: 'de', name: 'German', nativeName: 'Deutsch', rtl: false },
    { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', rtl: false },
    { code: 'ja', name: 'Japanese', nativeName: '日本語', rtl: false },
    { code: 'ko', name: 'Korean', nativeName: '한국어', rtl: false },
    { code: 'zh-Hans', name: 'Chinese (Simplified)', nativeName: '简体中文', rtl: false },
    { code: 'pt', name: 'Portuguese', nativeName: 'Português', rtl: false },
    { code: 'ru', name: 'Russian', nativeName: 'Русский', rtl: false },
    { code: 'it', name: 'Italian', nativeName: 'Italiano', rtl: false },
    { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', rtl: false },
    { code: 'ur', name: 'Urdu', nativeName: 'اردو', rtl: true },
    { code: 'fa', name: 'Persian', nativeName: 'فارسی', rtl: true },
    { code: 'he', name: 'Hebrew', nativeName: 'עברית', rtl: true },
    { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', rtl: false },
  ];

  const RTL_LANG_CODES = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'ps', 'sd', 'yi', 'ku', 'ug']);

  const GEMINI_MODELS = [
    {
      id: 'gemini-3.5-flash-lite',
      label: 'Gemini 3.5 Flash-Lite (Fastest & Recommended)',
      thinkingLevel: 'minimal',
    },
    {
      id: 'gemini-3.1-flash-lite',
      label: 'Gemini 3.1 Flash-Lite (Ultra-Fast Backup)',
      thinkingLevel: 'minimal',
    },
    {
      id: 'gemini-3.6-flash',
      label: 'Gemini 3.6 Flash (Fast High-Quality)',
      thinkingLevel: 'minimal',
    },
    {
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen (Literary Quality, Low Thinking)',
      thinkingLevel: 'low',
    },
    {
      id: 'gemma-4-31b-it',
      label: 'Gemma 4 31B (Fast Open Fallback)',
      thinkingLevel: null,
    },
  ];

  const COLOR_THEMES = {
    auto: {
      id: 'auto',
      label: 'Auto (Match Video Colors)',
      litColor: '#F9C47D',
      unlitColor: '#FEFEFE',
      shadowColor: 'rgba(42, 22, 0, 0.95)',
      glowColor: 'rgba(249, 196, 125, 0.55)',
    },
    gold: {
      id: 'gold',
      label: 'Warm Gold',
      litColor: '#FFD166',
      unlitColor: '#FFFFFF',
      shadowColor: 'rgba(45, 24, 0, 0.95)',
      glowColor: 'rgba(255, 209, 102, 0.55)',
    },
    cyan: {
      id: 'cyan',
      label: 'Cyan Glow',
      litColor: '#5CE1E6',
      unlitColor: '#FFFFFF',
      shadowColor: 'rgba(0, 26, 38, 0.95)',
      glowColor: 'rgba(92, 225, 230, 0.55)',
    },
    emerald: {
      id: 'emerald',
      label: 'Emerald',
      litColor: '#6EE7B7',
      unlitColor: '#FFFFFF',
      shadowColor: 'rgba(4, 34, 22, 0.95)',
      glowColor: 'rgba(110, 231, 183, 0.55)',
    },
    classic: {
      id: 'classic',
      label: 'Classic Bright / Soft White',
      litColor: '#FFFFFF',
      unlitColor: 'rgba(255, 255, 255, 0.52)',
      shadowColor: 'rgba(0, 0, 0, 0.95)',
      glowColor: 'rgba(255, 255, 255, 0.45)',
    },
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    apiKey: '',
    model: 'gemini-3.5-flash-lite',
    targetLang: 'ar',
    theme: 'auto',
    fontScale: 1.0,
    backdrop: 'none', // 'none' | 'subtle' | 'solid'
    showOriginal: false,
    settingsVersion: 3,
  };

  function getModelConfig(modelId) {
    return GEMINI_MODELS.find((m) => m.id === modelId) || GEMINI_MODELS[0];
  }

  function normalizeSettings(stored) {
    const merged = { ...DEFAULT_SETTINGS, ...(stored || {}) };

    merged.apiKey = typeof merged.apiKey === 'string' ? merged.apiKey.trim() : '';

    if (!stored || !stored.settingsVersion || stored.settingsVersion < 3) {
      if (!stored?.model || stored.model === 'gemini-4-hydrogen' || stored.model === 'gemini-4-argon') {
        merged.model = 'gemini-3.5-flash-lite';
      }
      merged.settingsVersion = 3;
    }

    if (!GEMINI_MODELS.some((m) => m.id === merged.model)) {
      merged.model = DEFAULT_SETTINGS.model;
    }

    delete merged.bufferSeconds;
    return merged;
  }

  function isRtlLanguage(langCode) {
    if (!langCode || typeof langCode !== 'string') return false;
    const base = langCode.toLowerCase().split(/[-_]/)[0];
    return RTL_LANG_CODES.has(base);
  }

  function hasRtlCharacters(text) {
    if (!text) return false;
    return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(text);
  }

  function getLanguageInfo(code) {
    if (!code) return TARGET_LANGUAGES[0];
    const lower = code.toLowerCase();
    return (
      TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === lower) ||
      TARGET_LANGUAGES.find((l) => l.code.toLowerCase().split('-')[0] === lower.split('-')[0]) || {
        code,
        name: code,
        nativeName: code,
        rtl: isRtlLanguage(code),
      }
    );
  }

  function maskApiKey(key) {
    const clean = typeof key === 'string' ? key.trim() : '';
    if (!clean) return 'Not set';
    if (clean.length <= 6) return '••••';
    return `••••${clean.slice(-4)}`;
  }

  return {
    TARGET_LANGUAGES,
    GEMINI_MODELS,
    COLOR_THEMES,
    DEFAULT_SETTINGS,
    getModelConfig,
    normalizeSettings,
    maskApiKey,
    isRtlLanguage,
    hasRtlCharacters,
    getLanguageInfo,
  };
});

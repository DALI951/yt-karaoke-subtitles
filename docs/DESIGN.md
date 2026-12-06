# YouTube Karaoke Subtitles — Design & Architecture

## 1. Goal
Watch any YouTube video with manual subtitles translated into Arabic (or any selected target language) using the **Gemini API**, rendered in the **exact same screen position** as YouTube's native subtitles with **word-by-word karaoke highlighting** synced to the spoken cadence (right-to-left for Arabic/RTL languages, left-to-right for LTR languages).

## 2. Requirements & Constraints
- **Platform:** Chrome / Edge Manifest V3 extension (`chrome://extensions` → Load unpacked). Zero build step required.
- **Subtitle Source Selection (Strict Priority):**
  1. Manual English track (`en`, `en-*`) where `kind !== 'asr'` and `vssId` does not start with `a.`.
  2. Otherwise, any available manual (non-auto-generated) subtitle track in any language.
  3. **Never** select auto-generated (`asr`) tracks. If none exist, leave native YouTube captions untouched and report status clearly.
- **Translation Backend:** Gemini API (`POST https://generativelanguage.googleapis.com/v1/interactions`) using current models (`gemini-4-hydrogen` default, with `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-4-argon` selectable), strict JSON schema via `response_format`, `store: false`, and local per-video caching.
- **Modern YouTube TimedText Reliability:** YouTube attaches Proof-of-Origin Tokens (`pot`) to `/api/timedtext` requests. A `MAIN`-world hook (`src/page-hook.js` at `document_start`) intercepts YouTube's own `fetch`/`XHR` timedtext responses AND uses `#movie_player.setOption('captions', 'track', ...)` to trigger YouTube's own authenticated fetch for the selected manual track while CSS keeps native `.ytp-caption-window-container` invisible (`opacity: 0`).

## 3. Core Architecture

```
yt-karaoke-subtitles/
├── manifest.json                 # MV3 manifest (MAIN hook, ISOLATED content script, background worker, popup)
├── icons/                        # Clean extension icons (16, 48, 128 PNG)
├── src/
│   ├── lib/
│   │   ├── languages.js          # Supported target languages + RTL detection + default settings
│   │   ├── track-selector.js     # Strict manual-only subtitle selection (English -> any manual -> none)
│   │   ├── subtitle-parser.js    # json3 + XML/SRV3 parser: strips zero-opacity spacers, deduplicates 4-layer YTT shadow stacks, collapses karaoke steps into lines + exact vocal beats + detects video karaoke colors
│   │   ├── karaoke-timing.js     # Word tokenizer (RTL/Arabic/Latin/CJK via Intl.Segmenter), Arabic tashkeel-aware weighting, piecewise-linear beat interpolation, active word state lookup
│   │   └── gemini-translator.js  # Gemini Interactions API v1 client, progressive batching with context overlap, structured JSON output parsing, retry & error classification
│   ├── page-hook.js              # MAIN world: intercepts /api/timedtext & /youtubei/v1/player, controls #movie_player captions API
│   ├── content.js                # ISOLATED world: coordinates video changes (yt-navigate-finish), requests progressive translation, drives 60fps requestAnimationFrame karaoke overlay
│   ├── overlay.css               # Pixel-matched YouTube subtitle placement, controls-bar awareness, RTL karaoke glow styles & themes
│   ├── background.js             # MV3 service worker: runs Gemini API calls (CORS-free), manages LRU translation cache in chrome.storage.local
│   ├── popup.html                # Sleek extension settings & live status popup
│   ├── popup.css                 # Modern dark UI styling
│   └── popup.js                  # Settings persistence, API key test, live tab status, cache clear
├── tests/
│   ├── track-selector.test.js
│   ├── subtitle-parser.test.js
│   ├── karaoke-timing.test.js
│   └── gemini-translator.test.js
└── docs/
    └── DESIGN.md
```

## 4. Key Technical Decisions
1. **Handling YTT / SRV3 Karaoke Captions (e.g. `Daarui - Não Tenho Inimigos`):**
   - Creators often render 4 stacked `.caption-window` shadow layers at identical timestamps + transparent (`fo: 0`) padding spacers + sequential identical-text cues advancing pen colors word-by-word.
   - `subtitle-parser.js` strips `fo === 0` spacers, collapses simultaneous identical-text shadow layers, detects lit-prefix progression across consecutive cues (splitting properly if highlight resets for a repeated chorus line), outputs clean unique lyric lines with exact `beats` (`[{ timeMs, progress }]`), and extracts the video's native `{ litColor, unlitColor }` palette.
2. **Arabic RTL Cursive Integrity & Musical Pacing:**
   - Every whole word is wrapped in a single `<span class="ytkt-word">` inside a `dir="rtl"` container so Arabic cursive letter shaping never breaks.
   - Word durations ignore diacritics/tashkeel and map onto the original line's `beats` curve so Arabic highlighting matches pauses, held notes, and fast vocal bursts.
3. **Progressive Streaming Batches:**
   - First 20 lines around the current playback timestamp translate first (~2s), lighting up subtitles immediately while remaining batches complete seamlessly in the background.

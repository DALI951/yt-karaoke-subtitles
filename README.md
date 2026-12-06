# YouTube Karaoke Subtitles

A clean, **Bring-Your-Own-Key** Chrome / Edge (Manifest V3) extension that translates YouTube subtitles (manual captions or direct video audio) into **Arabic** or any target language using the **Gemini API**, rendered in YouTube's native subtitle position with **word-by-word karaoke highlighting** synced to the spoken cadence.

## Features
- **Bring Your Own Gemini API Key:** Zero embedded keys or backend servers. On install (and whenever the popup opens without a key), you are prompted to paste your own Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) — stored strictly on your device in `chrome.storage.local`.
- **Manual Subtitle Priority + Audio Fallback:** Selects manual English captions first, then any manual track, or generates synced subtitles directly from video audio when captions are missing.
- **True Karaoke Rhythm Sync:** Parses YouTube `json3` / SRV3 styled karaoke captions, collapses shadow stacks, extracts exact vocal beat timing, and maps translated words onto the cadence.
- **Native RTL Support:** Renders Arabic and other RTL scripts inside `dir="rtl"` containers without breaking cursive letter shaping.
- **Auto Video Color Matching:** Adopts karaoke highlight colors from styled lyric videos, with customizable themes, backdrop, font scale, and model selection.
- **Progressive Streaming & Local Caching:** Streams lines around your current playback position first and caches completed translations locally per video and language.

## Install in Chrome or Edge
1. Download the latest `yt-karaoke-subtitles-latest.zip` from [GitHub Releases](https://github.com/DALI951/yt-karaoke-subtitles/releases/latest) and extract it (or clone this repository).
2. Open `chrome://extensions` (or `edge://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted extension folder.
5. On first install, the setup tab opens automatically — paste your **Gemini API key** and click **Save & Test Key** (you can also click the extension icon anytime to test, change, or clear your key).
6. Open any YouTube video (refresh once if it was already open).

## Run Tests
```bash
node --test tests/*.test.js
```

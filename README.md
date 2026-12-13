# LyricStage

A **mood-adaptive karaoke & lyric studio** for **Suno AI** links, **YouTube** videos, local audio (`MP3`, `M4A`, `WAV`, `OGG`, `FLAC`), and pasted lyric sheets — **100% user-owned & Bring-Your-Own-Key (BYOK)** using the Google Gemini API.

> Latest Releases (Windows Setup `.exe`, Portable `.exe`, Android `.apk`, Browser Extension): **[GitHub Releases](https://github.com/DALI951/lyricstageusers/releases/latest)**

## What's Inside

- **Karaoke Audio Studio (Web Audio DSP):** Real-time Mid/Side Vocal Remover, 5-Band EQ, Concert Reverb, Key/Pitch Shift, A–B Practice Loop, Live Pitch Tuner, plus optional local AI Vocal/Instrumental Stem Separation (Demucs).
- **Sing & Record Studio + Karaoke Video Export:** Record covers with mic latency calibration and export 9:16 / 16:9 / 1:1 karaoke MP4 videos.
- **Party / TV Cast Mode:** Full-screen LAN lyric stage for second monitors and TVs.
- **Smart Import, Sync & Translation:** Suno AI, YouTube, local audio with automatic ID3/LRCLIB synced lyrics, `.LRC`/`.SRT`/`.VTT`/`.ASS` import & export, Gemini word-level sync, English & custom-language translations, and plain-English `"Sounds Like"` phonetic tracks.
- **User-Owned Sync & Zero-Knowledge Account Login:**
  - Connect **your own** Google Drive folder / Apps Script (`docs/gdrive-backup-apps-script.gs`), **your own** Private GitHub Repo, or **Direct PC ↔ Phone Wi-Fi LAN Sync** (with encrypted Setup Codes).
  - Sign in with Email & Password to securely sync your **client-side AES-256-GCM encrypted** Gemini API key and Drive/GitHub links across devices — your songs and MP3s always stay on your own devices and your own cloud storage.

## Quick Start

1. Download **`LyricStage-Setup-x.y.z.exe`** (or **`LyricStage-Portable-x.y.z.exe`**) for Windows and **`lyricstage-android.apk`** for Android from **[Releases](https://github.com/DALI951/lyricstageusers/releases/latest)**.
2. Start offline right away, or sign in / create an account to sync your personal Drive/GitHub links across devices.
3. Open **Settings** to paste your free **[Google Gemini API key](https://aistudio.google.com/apikey)** (stored locally) and optionally connect your own Google Drive or Private GitHub repository.

## Development & Tests

```powershell
npm ci
npm test           # Run Node unit tests (including privacy guard & version consistency)
npm run build      # Build production Vite frontend
npm run build:desktop  # Build Windows Setup + Portable EXEs
```

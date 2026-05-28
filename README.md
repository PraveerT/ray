# Ray — Local Video Transcription

Electron desktop app that transcribes video and audio files entirely on your machine using OpenAI Whisper (via Transformers.js / ONNX runtime). No API keys, no cloud, no recurring cost. After the first model download you can run it offline.

## What it does

- Drag-and-drop any video or audio file (`mp4`, `mov`, `mkv`, `webm`, `mp3`, `wav`, `m4a`, `flac`, `ogg`, `opus`)
- Live streaming transcript while inference runs
- Built-in player with click-a-line-to-seek, zoom (wheel) and pan (click-drag)
- Tabs: **Transcript** · **Summary** (stats + paragraph view) · **Chapters** (auto-split every 5 min) · **Speakers**
- Export to **SRT**, **VTT**, **TXT**, **JSON**, **Markdown**
- Persistent job queue + transcripts (JSON in your app userData)
- Rename / delete jobs from the sidebar
- 6 Whisper models from `tiny.en` (~75 MB) to `small` multilingual (~244 MB)

## Requirements

- **Node.js 20+**
- **Windows 10 / 11** (build script targets `win32 x64`; macOS / Linux work with a flag tweak)
- **Visual Studio Build Tools** *only if* you want to develop with the MSVC Rust toolchain. Not required for Electron — Node is enough.
- ~500 MB free disk space for the first Whisper model (cached afterward)

## Two install routes

### A. For end users — single installer .exe (recommended)

Grab `Ray-Setup-X.Y.Z.exe` (from a GitHub Release or built with `npm run dist:installer`), then:

1. Double-click `Ray-Setup-X.Y.Z.exe`
2. Click Next through the wizard (installs per-user — **no admin prompt**)
3. Ray appears in Start menu, Desktop, and Add/Remove Programs

No Node, no npm, no git. The installer bundles the Electron runtime and all dependencies. Uninstall via Settings → Apps → Ray, or `%LOCALAPPDATA%\Programs\Ray\uninstall.exe /S` for silent.

### B. For developers — build from source

```bash
# 1. clone
git clone https://github.com/PraveerT/ray.git
cd ray

# 2. install dependencies
npm install

# 3a. run in dev (edits to src/* require `npm run build` then restart)
npm start

# 3b. produce a portable .exe folder (no installer)
npm run dist
# output: out/Ray-win32-x64/Ray.exe

# 3c. produce a single-file installer (needs NSIS — `winget install NSIS.NSIS`)
npm run dist:installer
# output: out/Ray-Setup-0.1.0.exe
```

The portable folder is fully self-contained — copy `out/Ray-win32-x64/` anywhere and double-click `Ray.exe`.

## Updating to a new version

**For developers:**
```bash
git pull
npm install              # pick up any new dependencies
npm run dist:installer   # rebuild the installer (or `npm run dist` for the portable folder)
```

If `npm install` reports errors after a major dependency bump, delete `node_modules` and `package-lock.json` and re-run.

**For end users:** download the latest `Ray-Setup-X.Y.Z.exe` from the GitHub Releases page and run it — it installs on top of the previous version.

## Project structure

```
ray/
├─ src/
│  ├─ main.ts             ← Electron main process: file IO, custom media:// protocol, IPC handlers
│  ├─ preload.ts          ← contextBridge — safe API exposed to the renderer
│  ├─ renderer.ts         ← UI logic (bundled by esbuild → dist/renderer.js)
│  ├─ whisper-worker.ts   ← Web Worker running Whisper inference off the main thread
│  └─ types.ts            ← shared TypeScript types
├─ index.html             ← app shell + CSP
├─ styles.css             ← dark theme
├─ package.json           ← scripts, dependencies, electron-packager config
├─ tsconfig.json          ← TypeScript config for the main process build
└─ .gitignore
```

### Build pipeline

| step | command | output |
|---|---|---|
| compile main + preload | `tsc` | `dist/main.js`, `dist/preload.js` |
| bundle renderer | `esbuild src/renderer.ts ...` | `dist/renderer.js` |
| bundle worker | `esbuild src/whisper-worker.ts ...` | `dist/whisper-worker.js` |
| package app | `electron-packager` | `out/Ray-win32-x64/Ray.exe` |
| build installer (optional) | `makensis installer.nsi` | `out/Ray-Setup-0.1.0.exe` |

All four base steps run via `npm run dist`. `npm run dist:installer` chains the NSIS step on top.

## How transcription actually works

1. User drops a file → renderer hands the absolute path back via `webUtils.getPathForFile()` (done in the preload because `File` objects lose path info across `contextBridge`).
2. Main process reads the file bytes; renderer decodes audio with the browser's `AudioContext.decodeAudioData()` (16 kHz, mono `Float32Array`).
3. Audio buffer is **transferred** (zero-copy) to a Web Worker.
4. Worker loads the Whisper ONNX model (downloads from Hugging Face on first use, then cached in IndexedDB).
5. Worker streams `{ start, end, text }` chunks back to the renderer as inference progresses.
6. Renderer renders the live partial transcript and saves the final JSON to userData.

## Configuration

- **Default model**: `Xenova/whisper-small.en`. Change in Settings (⚙ in the top bar) or edit `DEFAULT_SETTINGS` in `src/renderer.ts`.
- **Available models**: see `MODEL_OPTIONS` in `src/renderer.ts`. Anything in the `Xenova/whisper-*` namespace on Hugging Face should drop in.
- **Persistent state lives in** `%APPDATA%\hello-electron\` on Windows:
  - `jobs.json` — job queue
  - `transcripts/<jobId>.json` — completed transcripts
  - `settings.json` — preferences

## Caveats

- First file → ~150–250 MB model download from Hugging Face. After that the app is fully offline.
- Speaker diarization is **not** implemented — every segment is labeled `Speaker 1`. The UI is plumbed for real speaker detection, but no diarization model is bundled.
- Some `.mkv` or unusual codec containers may fail to play in the embedded `<video>` element but **still transcribe correctly** (we decode audio with Web Audio, separate from playback).
- The packaging step ignores the unused `electron-builder`-style signing tooling — `electron-packager` produces an unsigned portable build. SmartScreen may warn on first launch.

## License

MIT — see `LICENSE`.

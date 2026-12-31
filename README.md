# ReelMint

**Screen recorder & instant video trimmer — free, offline, no watermarks.**

![ReelMint](docs/hero.png)

Other recorders add watermarks, cap your exports, or charge a subscription just to record a clip and trim the ends. ReelMint does the whole job on your computer, for free, forever.

## What it does

- **Record** any screen or window, with microphone + system audio, pause/resume, countdown, live mic meter, and real thumbnails to pick from
- **Trim instantly** on a timeline with drag handles — the editor opens automatically when you stop recording
- **Crop** to 16:9, 9:16, 1:1 or 4:3, plus fine crop sliders
- **Remove silences** automatically, with adjustable threshold
- **Export** MP4, WebM or GIF completely offline — no caps, no watermark
- **Library** of your recordings: edit, show in folder, delete
- Light / Dark / Device themes, modern animated buttons everywhere, and every setting saves
- **Updates built in**: check GitHub from Settings, download the new version and restart into it (optional auto-check on startup, off by default)
- Optional: minimize to tray while recording, Ctrl+Shift+R global hotkey

Your recordings never leave your computer. No account, no telemetry.

## Download

Grab the latest build from the [Releases page](https://github.com/Makerxm800/ReelMint/releases):
Windows x64 (Setup + Portable), macOS (Apple Silicon + Intel), Linux (AppImage).

Builds are unsigned, so Windows SmartScreen / macOS Gatekeeper may warn on first launch.

## Honest limits

- macOS does not allow system-audio capture without extra drivers, so Mac recordings include the microphone only (the app says so in the UI).
- Very long GIFs get big — GIF is best for short clips.

## Build from source

```bash
npm install
npm test
npm start
```

Node 24+. Packaging: `npm run dist` (electron-builder).

## License

MIT

# ReelMint

A clean, fast, native screen recorder written in Rust.

- **Record** a screen or a window — H.264 MP4 or VP9 WebM
- **Audio**: system audio and/or microphone, mixed into the video
- **Pause / resume**, stop, and a live elapsed timer
- **Screenshots** of any screen or window (PNG)
- **Settings** — source, resolution (native / 1080p / 720p / 480p), frame rate (15–60 fps), format, audio, all saved automatically
- Files are saved to `Videos/ReelMint` in your user folder

Keyboard: `Ctrl+Shift+R` start/stop · `Ctrl+Shift+P` pause/resume · `Ctrl+Shift+S` screenshot

## Requirements

1. **Rust** (stable, 1.75+) — https://rustup.rs
2. **FFmpeg** on your `PATH` — used for encoding and muxing
   - Windows: `winget install Gyan.FFmpeg`
   - macOS: `brew install ffmpeg`
   - Linux: `sudo apt install ffmpeg`
3. Linux only, for the window/UI toolkit: `libxkbcommon-dev libxcb1-dev libgtk-3-dev` (or your distro's equivalents)

## Run

```bash
cargo run --release
```

## Build a standalone binary

```bash
cargo build --release
# target/release/reelmint  (reelmint.exe on Windows)
```

## System audio notes

- **Windows**: uses WASAPI loopback on the default output device — works out of the box.
- **Linux**: uses a PulseAudio/PipeWire *monitor* source (usually present by default).
- **macOS**: the OS does not expose system audio to apps; install a loopback driver such as BlackHole and select it as the output.

## Project layout

```
src/main.rs      entry point and window setup
src/app.rs       egui user interface
src/recorder.rs  capture pipeline (xcap frames → ffmpeg), screenshots, source list
src/audio.rs     microphone / system audio capture (cpal → WAV)
src/settings.rs  settings model and persistence
```

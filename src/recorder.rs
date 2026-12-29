//! Recording pipeline.
//!
//! - Frames are grabbed with `xcap` on a dedicated thread and piped as raw RGBA
//!   into an `ffmpeg` process, which encodes the video (H.264/MP4 or VP9/WebM).
//! - Audio (mic and/or system) is captured by `audio.rs` into temporary WAV files.
//! - On stop, the audio is mixed into the video with a final `ffmpeg` pass.
//! - Screenshots are grabbed the same way and saved as PNG.

use crate::audio::{self, AudioCapture, AudioKind};
use crate::settings::{Format, Resolution, Settings, SourceKind};
use image::{imageops::FilterType, Rgba, RgbaImage};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// A capturable screen or window.
#[derive(Clone, Debug)]
pub struct SourceInfo {
    pub kind: SourceKind,
    pub id: u32,
    pub label: String,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn timestamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

/// Enumerate screens and visible, titled windows.
pub fn list_sources() -> Vec<SourceInfo> {
    let mut out = Vec::new();

    if let Ok(monitors) = xcap::Monitor::all() {
        for m in monitors {
            let Ok(id) = m.id() else { continue };
            let name = m.name().unwrap_or_else(|_| format!("Display {id}"));
            let w = m.width().unwrap_or(0);
            let h = m.height().unwrap_or(0);
            out.push(SourceInfo {
                kind: SourceKind::Screen,
                id,
                label: format!("{name} ({w}×{h})"),
            });
        }
    }

    if let Ok(windows) = xcap::Window::all() {
        for w in windows {
            if w.is_minimized().unwrap_or(false) {
                continue;
            }
            let title = w.title().unwrap_or_default();
            if title.trim().is_empty() {
                continue;
            }
            let Ok(id) = w.id() else { continue };
            out.push(SourceInfo {
                kind: SourceKind::Window,
                id,
                label: title,
            });
        }
    }

    out
}

/// A live handle to one screen or window, used on the thread that captures it.
enum Grabber {
    Screen(xcap::Monitor),
    Window(xcap::Window),
}

impl Grabber {
    fn open(kind: SourceKind, id: u32) -> Result<Self, String> {
        match kind {
            SourceKind::Screen => xcap::Monitor::all()
                .map_err(err)?
                .into_iter()
                .find(|m| m.id().ok() == Some(id))
                .map(Grabber::Screen)
                .ok_or_else(|| "The selected screen is no longer available.".to_string()),
            SourceKind::Window => xcap::Window::all()
                .map_err(err)?
                .into_iter()
                .find(|w| w.id().ok() == Some(id))
                .map(Grabber::Window)
                .ok_or_else(|| "The selected window is no longer available.".to_string()),
        }
    }

    fn capture(&self) -> Result<RgbaImage, String> {
        match self {
            Grabber::Screen(m) => m.capture_image().map_err(err),
            Grabber::Window(w) => w.capture_image().map_err(err),
        }
    }
}

/// Output frame size. yuv420p requires even dimensions.
fn output_dims(first: &RgbaImage, res: Resolution) -> (u32, u32) {
    let (w, h) = res.dims().unwrap_or((first.width(), first.height()));
    ((w & !1).max(2), (h & !1).max(2))
}

/// Scale `img` to fit inside w×h, preserving aspect ratio, with black bars.
fn letterbox(img: RgbaImage, w: u32, h: u32) -> RgbaImage {
    if img.width() == w && img.height() == h {
        return img;
    }
    let sx = w as f32 / img.width().max(1) as f32;
    let sy = h as f32 / img.height().max(1) as f32;
    let s = sx.min(sy);
    let nw = ((img.width() as f32 * s).round() as u32).clamp(1, w);
    let nh = ((img.height() as f32 * s).round() as u32).clamp(1, h);
    let scaled = image::imageops::resize(&img, nw, nh, FilterType::Triangle);
    let mut canvas = RgbaImage::from_pixel(w, h, Rgba([0, 0, 0, 255]));
    image::imageops::overlay(
        &mut canvas,
        &scaled,
        i64::from((w - nw) / 2),
        i64::from((h - nh) / 2),
    );
    canvas
}

fn ffmpeg_cmd() -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new("ffmpeg");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: don't flash a console window.
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn ffmpeg_available() -> bool {
    ffmpeg_cmd()
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[derive(Clone)]
struct Plan {
    kind: SourceKind,
    id: u32,
    resolution: Resolution,
    fps: u32,
    format: Format,
    video_tmp: PathBuf,
    log: PathBuf,
}

/// Runs on the capture thread: opens the source, starts ffmpeg, then feeds frames.
fn capture_thread(
    plan: Plan,
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    ready: Sender<Result<(), String>>,
) -> Result<(), String> {
    let setup = (|| -> Result<(Grabber, Child, u32, u32, RgbaImage), String> {
        let grabber = Grabber::open(plan.kind, plan.id)?;
        let first = grabber.capture()?;
        let (w, h) = output_dims(&first, plan.resolution);

        let log = File::create(&plan.log).map_err(err)?;
        let size = format!("{w}x{h}");
        let mut cmd = ffmpeg_cmd();
        cmd.arg("-hide_banner")
            .arg("-loglevel")
            .arg("error")
            .arg("-y")
            .arg("-f")
            .arg("rawvideo")
            .arg("-pix_fmt")
            .arg("rgba")
            .arg("-s")
            .arg(&size)
            .arg("-r")
            .arg(plan.fps.to_string())
            .arg("-i")
            .arg("-");
        match plan.format {
            Format::Mp4 => {
                cmd.args([
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
                ]);
            }
            Format::Webm => {
                cmd.args([
                    "-c:v",
                    "libvpx-vp9",
                    "-crf",
                    "34",
                    "-b:v",
                    "0",
                    "-deadline",
                    "realtime",
                    "-cpu-used",
                    "8",
                    "-pix_fmt",
                    "yuv420p",
                ]);
            }
        }
        cmd.arg(&plan.video_tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::from(log));
        let child = cmd
            .spawn()
            .map_err(|e| format!("Could not start FFmpeg: {e}"))?;
        Ok((grabber, child, w, h, first))
    })();

    let (grabber, mut child, w, h, first) = match setup {
        Ok(v) => v,
        Err(e) => {
            let _ = ready.send(Err(e.clone()));
            return Err(e);
        }
    };
    let _ = ready.send(Ok(()));

    let mut stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            return Err("FFmpeg input is unavailable.".to_string());
        }
    };

    let interval = Duration::from_secs_f64(1.0 / plan.fps.max(1) as f64);
    let mut next = Instant::now();
    let mut pending = Some(first);
    let mut failure: Option<String> = None;

    while !stop.load(Ordering::Relaxed) {
        if paused.load(Ordering::Relaxed) {
            pending = None;
            thread::sleep(Duration::from_millis(15));
            next = Instant::now();
            continue;
        }
        let now = Instant::now();
        if now < next {
            thread::sleep(next - now);
            continue;
        }
        next += interval;
        if next < now {
            next = now;
        }

        let img = match pending.take() {
            Some(img) => img,
            None => match grabber.capture() {
                Ok(img) => img,
                Err(_) => {
                    thread::sleep(Duration::from_millis(30));
                    continue;
                }
            },
        };
        let frame = letterbox(img, w, h);
        if let Err(e) = stdin.write_all(frame.as_raw()) {
            failure = Some(format!("The video encoder stopped: {e}"));
            break;
        }
    }

    drop(stdin);
    let status = child.wait().map_err(err)?;
    if let Some(f) = failure {
        return Err(f);
    }
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "FFmpeg failed ({status}). See log: {}",
            plan.log.display()
        ))
    }
}

pub struct Recorder {
    stop: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    capture: Option<JoinHandle<Result<(), String>>>,
    audio: Vec<AudioCapture>,
    video_tmp: PathBuf,
    output: PathBuf,
    format: Format,
    started: Instant,
    paused_total: Duration,
    pause_started: Option<Instant>,
}

impl Recorder {
    /// Start recording. Returns the recorder plus non-fatal warnings
    /// (for example, a microphone that could not be opened).
    pub fn start(
        settings: &Settings,
        source: &SourceInfo,
        dir: &Path,
    ) -> Result<(Self, Vec<String>), String> {
        if !ffmpeg_available() {
            return Err(
                "FFmpeg was not found. Install FFmpeg and make sure `ffmpeg` is on your PATH."
                    .to_string(),
            );
        }
        fs::create_dir_all(dir).map_err(err)?;

        let stamp = timestamp();
        let ext = settings.format.extension();
        let output = dir.join(format!("ReelMint-{stamp}.{ext}"));
        let video_tmp = dir.join(format!(".ReelMint-{stamp}-video.{ext}"));
        let log = std::env::temp_dir().join("reelmint-ffmpeg.log");

        let stop = Arc::new(AtomicBool::new(false));
        let paused = Arc::new(AtomicBool::new(false));

        let plan = Plan {
            kind: source.kind,
            id: source.id,
            resolution: settings.resolution,
            fps: settings.fps,
            format: settings.format,
            video_tmp: video_tmp.clone(),
            log,
        };

        let (ready_tx, ready_rx) = mpsc::channel();
        let capture = {
            let stop = stop.clone();
            let paused = paused.clone();
            thread::spawn(move || capture_thread(plan, stop, paused, ready_tx))
        };
        match ready_rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                let _ = capture.join();
                return Err(e);
            }
            Err(_) => {
                let _ = capture.join();
                return Err("The capture thread failed to start.".to_string());
            }
        }

        let mut warnings = Vec::new();
        let mut audio_caps = Vec::new();
        if settings.system_audio {
            let path = dir.join(format!(".ReelMint-{stamp}-system.wav"));
            match audio::start(AudioKind::System, path, paused.clone()) {
                Ok(a) => audio_caps.push(a),
                Err(e) => warnings.push(format!("System audio: {e}")),
            }
        }
        if settings.mic {
            let path = dir.join(format!(".ReelMint-{stamp}-mic.wav"));
            match audio::start(AudioKind::Mic, path, paused.clone()) {
                Ok(a) => audio_caps.push(a),
                Err(e) => warnings.push(format!("Microphone: {e}")),
            }
        }

        let rec = Recorder {
            stop,
            paused,
            capture: Some(capture),
            audio: audio_caps,
            video_tmp,
            output,
            format: settings.format,
            started: Instant::now(),
            paused_total: Duration::ZERO,
            pause_started: None,
        };
        Ok((rec, warnings))
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    pub fn toggle_pause(&mut self) {
        if self.is_paused() {
            self.paused.store(false, Ordering::Relaxed);
            if let Some(p) = self.pause_started.take() {
                self.paused_total += p.elapsed();
            }
        } else {
            self.paused.store(true, Ordering::Relaxed);
            self.pause_started = Some(Instant::now());
        }
    }

    /// Recorded time, excluding paused time.
    pub fn elapsed(&self) -> Duration {
        let now = Instant::now();
        let current_pause = self
            .pause_started
            .map(|p| now.duration_since(p))
            .unwrap_or_default();
        now.duration_since(self.started)
            .saturating_sub(self.paused_total + current_pause)
    }

    /// True if the capture thread has ended on its own (e.g. source closed, encoder crashed).
    pub fn has_failed(&self) -> bool {
        self.capture.as_ref().map_or(true, |h| h.is_finished())
    }

    /// Stop in the background. The receiver yields the saved file path once muxing is done.
    pub fn stop(self) -> Receiver<Result<PathBuf, String>> {
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let result = finalize(self);
            let _ = tx.send(result);
        });
        rx
    }
}

fn finalize(mut rec: Recorder) -> Result<PathBuf, String> {
    rec.stop.store(true, Ordering::SeqCst);

    let video = match rec.capture.take() {
        Some(h) => h
            .join()
            .unwrap_or_else(|_| Err("The capture thread panicked.".to_string())),
        None => Ok(()),
    };

    let mut audio_files = Vec::new();
    for a in rec.audio.drain(..) {
        match a.finish() {
            Ok(p) => audio_files.push(p),
            Err(e) => eprintln!("ReelMint: {e}"),
        }
    }

    if let Err(e) = video {
        let _ = fs::remove_file(&rec.video_tmp);
        for p in &audio_files {
            let _ = fs::remove_file(p);
        }
        return Err(e);
    }

    if audio_files.is_empty() {
        fs::rename(&rec.video_tmp, &rec.output).map_err(err)?;
        return Ok(rec.output);
    }

    // Mux: video from the temp file (copied, no re-encode) + mixed audio.
    let mut cmd = ffmpeg_cmd();
    cmd.arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-i")
        .arg(&rec.video_tmp);
    for p in &audio_files {
        cmd.arg("-i").arg(p);
    }
    let n = audio_files.len();
    if n > 1 {
        let mut filter = String::new();
        for i in 1..=n {
            filter.push_str(&format!("[{i}:a]"));
        }
        filter.push_str(&format!("amix=inputs={n}:duration=longest:dropout_transition=0[aout]"));
        cmd.arg("-filter_complex")
            .arg(filter)
            .arg("-map")
            .arg("0:v:0")
            .arg("-map")
            .arg("[aout]");
    } else {
        cmd.arg("-map").arg("0:v:0").arg("-map").arg("1:a:0");
    }
    cmd.args(["-c:v", "copy"]);
    match rec.format {
        Format::Mp4 => {
            cmd.args(["-c:a", "aac", "-b:a", "192k"]);
        }
        Format::Webm => {
            cmd.args(["-c:a", "libopus", "-b:a", "128k"]);
        }
    }
    cmd.arg("-shortest").arg(&rec.output);

    let out = cmd.output().map_err(err)?;
    if out.status.success() {
        let _ = fs::remove_file(&rec.video_tmp);
        for p in &audio_files {
            let _ = fs::remove_file(p);
        }
        Ok(rec.output)
    } else {
        // Keep the video so nothing is lost.
        let _ = fs::rename(&rec.video_tmp, &rec.output);
        let msg = String::from_utf8_lossy(&out.stderr)
            .lines()
            .last()
            .unwrap_or("")
            .to_string();
        Err(format!(
            "Saved without audio ({}). Mixing failed: {msg}",
            rec.output.display()
        ))
    }
}

/// Capture one screenshot of the given source in the background.
pub fn spawn_screenshot(
    kind: SourceKind,
    id: u32,
    dir: PathBuf,
) -> Receiver<Result<(PathBuf, RgbaImage), String>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let result = (|| -> Result<(PathBuf, RgbaImage), String> {
            let grabber = Grabber::open(kind, id)?;
            let img = grabber.capture()?;
            fs::create_dir_all(&dir).map_err(err)?;
            let path = dir.join(format!("ReelMint-shot-{}.png", timestamp()));
            img.save(&path).map_err(err)?;
            Ok((path, img))
        })();
        let _ = tx.send(result);
    });
    rx
}

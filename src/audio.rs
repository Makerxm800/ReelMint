//! Audio capture via cpal. Writes 16-bit PCM WAV files that are muxed into
//! the final video when the recording stops.
//!
//! - Microphone: the default input device.
//! - System audio: WASAPI loopback on Windows, a PulseAudio/PipeWire
//!   "monitor" source on Linux. macOS needs a loopback driver (e.g. BlackHole).

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AudioKind {
    Mic,
    System,
}

type WavHandle = Arc<Mutex<Option<hound::WavWriter<BufWriter<File>>>>>;

pub struct AudioCapture {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<Result<PathBuf, String>>>,
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// Start capturing audio into `path`. While `paused` is true, samples are dropped
/// so the audio timeline matches the video timeline.
pub fn start(kind: AudioKind, path: PathBuf, paused: Arc<AtomicBool>) -> Result<AudioCapture, String> {
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel();
    let stop_thread = stop.clone();
    let handle = thread::spawn(move || run(kind, path, paused, stop_thread, ready_tx));
    match ready_rx.recv() {
        Ok(Ok(())) => Ok(AudioCapture {
            stop,
            handle: Some(handle),
        }),
        Ok(Err(e)) => {
            let _ = handle.join();
            Err(e)
        }
        Err(_) => {
            let _ = handle.join();
            Err("The audio thread failed to start.".to_string())
        }
    }
}

impl AudioCapture {
    /// Stop capturing, finish the WAV file and return its path.
    pub fn finish(mut self) -> Result<PathBuf, String> {
        self.stop.store(true, Ordering::SeqCst);
        match self.handle.take() {
            Some(h) => h
                .join()
                .unwrap_or_else(|_| Err("The audio thread panicked.".to_string())),
            None => Err("Audio capture was already finished.".to_string()),
        }
    }
}

fn run(
    kind: AudioKind,
    path: PathBuf,
    paused: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    ready: Sender<Result<(), String>>,
) -> Result<PathBuf, String> {
    let (stream, writer) = match prepare(kind, &path, &paused) {
        Ok(v) => v,
        Err(e) => {
            let _ = ready.send(Err(e.clone()));
            return Err(e);
        }
    };
    if let Err(e) = stream.play() {
        let msg = err(e);
        let _ = ready.send(Err(msg.clone()));
        return Err(msg);
    }
    let _ = ready.send(Ok(()));

    while !stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(20));
    }

    drop(stream);
    let taken = writer.lock().map_err(err)?.take();
    if let Some(w) = taken {
        w.finalize().map_err(err)?;
    }
    Ok(path)
}

fn prepare(
    kind: AudioKind,
    path: &PathBuf,
    paused: &Arc<AtomicBool>,
) -> Result<(cpal::Stream, WavHandle), String> {
    let host = cpal::default_host();
    let (device, loopback) = pick_device(&host, kind)?;

    let config_result = if loopback {
        device.default_output_config()
    } else {
        device.default_input_config()
    };
    let supported = config_result.map_err(err)?;
    let sample_format = supported.sample_format();
    let config: cpal::StreamConfig = supported.config();

    let spec = hound::WavSpec {
        channels: config.channels,
        sample_rate: config.sample_rate.0,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let writer = hound::WavWriter::create(path, spec).map_err(err)?;
    let handle: WavHandle = Arc::new(Mutex::new(Some(writer)));

    let stream = match sample_format {
        cpal::SampleFormat::F32 => build::<f32>(&device, &config, &handle, paused)?,
        cpal::SampleFormat::I16 => build::<i16>(&device, &config, &handle, paused)?,
        cpal::SampleFormat::U16 => build::<u16>(&device, &config, &handle, paused)?,
        other => return Err(format!("Unsupported audio sample format: {other:?}")),
    };
    Ok((stream, handle))
}

/// Returns the device and whether it should be opened as a loopback (output) device.
fn pick_device(host: &cpal::Host, kind: AudioKind) -> Result<(cpal::Device, bool), String> {
    match kind {
        AudioKind::Mic => host
            .default_input_device()
            .map(|d| (d, false))
            .ok_or_else(|| "No microphone was found.".to_string()),
        AudioKind::System => {
            if cfg!(target_os = "windows") {
                host.default_output_device()
                    .map(|d| (d, true))
                    .ok_or_else(|| "No output device found for system audio.".to_string())
            } else if cfg!(target_os = "linux") {
                let found = host
                    .input_devices()
                    .map_err(err)?
                    .find(|d| d.name().map(|n| n.to_lowercase().contains("monitor")).unwrap_or(false));
                found.map(|d| (d, false)).ok_or_else(|| {
                    "No system-audio monitor source found. Enable a PulseAudio/PipeWire monitor source."
                        .to_string()
                })
            } else {
                Err("System audio on macOS needs a loopback device such as BlackHole.".to_string())
            }
        }
    }
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    writer: &WavHandle,
    paused: &Arc<AtomicBool>,
) -> Result<cpal::Stream, String>
where
    T: cpal::Sample + cpal::SizedSample + Send + 'static,
{
    let writer = writer.clone();
    let paused = paused.clone();
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                if paused.load(Ordering::Relaxed) {
                    return;
                }
                if let Ok(mut guard) = writer.lock() {
                    if let Some(w) = guard.as_mut() {
                        for s in data {
                            let v: i16 = s.to_sample();
                            let _ = w.write_sample(v);
                        }
                    }
                }
            },
            |e| eprintln!("ReelMint audio error: {e}"),
            None,
        )
        .map_err(err)
}

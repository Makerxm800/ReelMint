'use strict';
// Offline export via bundled ffmpeg-static. Silent spawn (windowsHide),
// progress parsed from stderr, cancellable. Used by main + proof script.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const lib = require('./lib');

function ffmpegPath() {
  let p;
  try { p = require('ffmpeg-static'); } catch { p = null; }
  if (!p) throw new Error('Bundled ffmpeg is missing. Reinstall ReelMint.');
  // Packaged: binary is unpacked from asar (see package.json asarUnpack).
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

function runFfmpeg(args, { onProgress, totalSeconds, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), args, { windowsHide: true });
    let stderr = '';
    const onAbort = () => { try { child.kill('SIGKILL'); } catch {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stderr.on('data', (d) => {
      const text = d.toString();
      stderr = (stderr + text).slice(-200000);
      if (onProgress && totalSeconds > 0) {
        const m = [...text.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
        if (m) {
          const t = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
          onProgress(Math.min(99, Math.round((t / totalSeconds) * 100)));
        }
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(Object.assign(new Error('Export cancelled'), { code: 'CANCELLED' }));
      if (code === 0) resolve({ stderr });
      else reject(new Error(`ffmpeg failed (code ${code}): ${stderr.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

// Probe duration + streams by parsing `ffmpeg -i` stderr (no ffprobe bundled).
async function probe(input) {
  const stderr = await new Promise((resolve) => {
    const child = spawn(ffmpegPath(), ['-hide_banner', '-i', input], { windowsHide: true });
    let s = '';
    child.stderr.on('data', (d) => { s += d; });
    child.on('error', () => resolve(s));
    child.on('close', () => resolve(s));
  });
  const dm = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
  const vline = (stderr.match(/Stream .*Video:.*/) || [''])[0];
  const vm = vline.match(/(\d{2,5})x(\d{2,5})/);
  return {
    duration: dm ? (+dm[1]) * 3600 + (+dm[2]) * 60 + parseFloat(dm[3]) : 0,
    width: vm ? +vm[1] : 0,
    height: vm ? +vm[2] : 0,
    hasAudio: /Stream .*Audio:/.test(stderr),
    hasVideo: /Stream .*Video:/.test(stderr),
  };
}

/**
 * Full export: optional silence detection, then one ffmpeg encode.
 * opts: {input, output, format, start, end, cropPreset, insets,
 *        silence:{enabled,thresholdDb,minSeconds}, gifFps, gifWidth, quality}
 */
async function exportVideo(opts, { onProgress, signal } = {}) {
  if (!fs.existsSync(opts.input)) throw new Error('Input file no longer exists.');
  const info = await probe(opts.input);
  if (!info.hasVideo || !info.duration) throw new Error('That file does not look like a playable video.');
  const trim = lib.validateTrim(opts.start, opts.end, info.duration);
  const crop = (opts.cropPreset && opts.cropPreset !== 'original') || hasInsets(opts.insets)
    ? lib.cropRect(info.width, info.height, opts.cropPreset || 'original', opts.insets || {})
    : null;

  let segments = null;
  let silenceNote = null;
  if (opts.silence && opts.silence.enabled) {
    if (!info.hasAudio) {
      silenceNote = 'No audio track, so silence removal was skipped.';
    } else {
      const { stderr } = await runFfmpeg([
        '-hide_banner', '-i', opts.input,
        '-af', `silencedetect=noise=${opts.silence.thresholdDb}dB:d=${opts.silence.minSeconds}`,
        '-f', 'null', '-',
      ], { signal });
      const silences = lib.parseSilences(stderr, info.duration);
      const segs = lib.keepSegments(silences, trim.start, trim.end);
      const kept = segs.reduce((a, s) => a + (s.end - s.start), 0);
      if (kept < (trim.end - trim.start) - 0.05) segments = segs;
      else silenceNote = 'No long silences found in the trimmed range.';
    }
  }

  const totalSeconds = segments
    ? segments.reduce((a, s) => a + (s.end - s.start), 0)
    : trim.end - trim.start;
  fs.mkdirSync(path.dirname(opts.output), { recursive: true });
  const args = lib.buildExportArgs({
    input: opts.input, output: opts.output, format: opts.format, trim, crop,
    segments, hasAudio: info.hasAudio, gifFps: opts.gifFps, gifWidth: opts.gifWidth,
    quality: opts.quality,
  });
  try {
    await runFfmpeg(args, { onProgress, totalSeconds, signal });
  } catch (err) {
    try { fs.unlinkSync(opts.output); } catch {}
    throw err;
  }
  const stat = fs.statSync(opts.output);
  if (!stat.size) throw new Error('Export produced an empty file.');
  if (onProgress) onProgress(100);
  const outInfo = await probe(opts.output).catch(() => null);
  return { output: opts.output, size: stat.size, duration: outInfo ? outInfo.duration : totalSeconds, silenceNote, segments };
}
const hasInsets = (i) => i && ['left', 'right', 'top', 'bottom'].some((k) => +i[k] > 0);

module.exports = { ffmpegPath, runFfmpeg, probe, exportVideo };

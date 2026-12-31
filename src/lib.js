'use strict';
// Pure logic shared by main process and tests. No Electron imports here.

const DEFAULT_SETTINGS = Object.freeze({
  theme: 'device',            // light | dark | device
  fps: 30,                    // 15 | 24 | 30 | 60
  quality: 'balanced',        // compact | balanced | high
  resolutionScale: 100,       // 50 | 75 | 100
  micEnabled: true,
  micDeviceId: '',
  systemAudio: true,
  countdown: 3,               // seconds, 0 = off
  saveFolder: '',             // '' = default Videos/ReelMint
  filenamePattern: 'ReelMint-{date}-{time}',
  exportFormat: 'mp4',        // mp4 | webm | gif
  gifFps: 15,
  gifWidth: 800,
  silenceThresholdDb: -35,
  silenceMinSeconds: 0.6,
  minimizeToTray: false,      // consequential: off on fresh install
  globalHotkey: false,        // consequential: off on fresh install
  autoUpdateCheck: false,     // network check on startup: off unless user opts in
});

const ENUMS = {
  theme: ['light', 'dark', 'device'],
  fps: [15, 24, 30, 60],
  quality: ['compact', 'balanced', 'high'],
  resolutionScale: [50, 75, 100],
  countdown: [0, 3, 5],
  exportFormat: ['mp4', 'webm', 'gif'],
  gifFps: [10, 15, 24],
  gifWidth: [480, 640, 800, 1280],
};
const BOOLS = ['micEnabled', 'systemAudio', 'minimizeToTray', 'globalHotkey', 'autoUpdateCheck'];
const STRINGS = ['micDeviceId', 'saveFolder', 'filenamePattern'];

function mergeSettings(saved) {
  const out = { ...DEFAULT_SETTINGS };
  if (!saved || typeof saved !== 'object') return out;
  for (const [k, allowed] of Object.entries(ENUMS)) {
    if (allowed.includes(saved[k])) out[k] = saved[k];
  }
  for (const k of BOOLS) if (typeof saved[k] === 'boolean') out[k] = saved[k];
  for (const k of STRINGS) if (typeof saved[k] === 'string') out[k] = saved[k].slice(0, 300);
  if (Number.isFinite(saved.silenceThresholdDb)) out.silenceThresholdDb = clamp(saved.silenceThresholdDb, -60, -15);
  if (Number.isFinite(saved.silenceMinSeconds)) out.silenceMinSeconds = clamp(saved.silenceMinSeconds, 0.2, 3);
  if (!out.filenamePattern.trim()) out.filenamePattern = DEFAULT_SETTINGS.filenamePattern;
  return out;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const even = (v) => Math.max(2, Math.round(v / 2) * 2);

// Bitrate (bits/s) for MediaRecorder by quality + fps.
function videoBitrate(quality, fps) {
  const base = { compact: 2_500_000, balanced: 6_000_000, high: 14_000_000 }[quality] || 6_000_000;
  return Math.round(base * (fps > 30 ? 1.5 : fps < 24 ? 0.7 : 1));
}

// Filename from pattern. Tokens: {date} {time} {datetime}. Sanitized.
function buildFilename(pattern, date = new Date(), ext = 'webm') {
  const p = (n) => String(n).padStart(2, '0');
  const d = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
  const t = `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
  let name = String(pattern || DEFAULT_SETTINGS.filenamePattern)
    .replaceAll('{datetime}', `${d}-${t}`).replaceAll('{date}', d).replaceAll('{time}', t)
    .replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!name) name = `ReelMint-${d}-${t}`;
  return `${name}.${String(ext).replace(/^\./, '')}`;
}

// Crop rectangle (even dims, inside frame) from preset aspect + fine % insets.
// insets: {left,right,top,bottom} in percent 0..45.
function cropRect(srcW, srcH, preset = 'original', insets = {}) {
  if (!(srcW > 0 && srcH > 0)) throw new Error('Invalid source size');
  let w = srcW, h = srcH, x = 0, y = 0;
  const aspects = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:3': 4 / 3 };
  const a = aspects[preset];
  if (a) {
    if (srcW / srcH > a) { w = Math.floor(srcH * a); x = Math.floor((srcW - w) / 2); }
    else { h = Math.floor(srcW / a); y = Math.floor((srcH - h) / 2); }
  }
  const L = clamp(+insets.left || 0, 0, 45) / 100, R = clamp(+insets.right || 0, 0, 45) / 100;
  const T = clamp(+insets.top || 0, 0, 45) / 100, B = clamp(+insets.bottom || 0, 0, 45) / 100;
  x += Math.round(w * L); y += Math.round(h * T);
  w = Math.round(w * (1 - L - R)); h = Math.round(h * (1 - T - B));
  w = even(Math.min(w, srcW - x)); h = even(Math.min(h, srcH - y));
  x = clamp(Math.round(x), 0, srcW - w); y = clamp(Math.round(y), 0, srcH - h);
  return { x, y, w, h };
}

function validateTrim(start, end, duration) {
  const s = clamp(+start || 0, 0, Math.max(0, duration - 0.1));
  const e = clamp(+end || duration, s + 0.1, duration);
  return { start: round3(s), end: round3(e) };
}
const round3 = (v) => Math.round(v * 1000) / 1000;

// Parse ffmpeg silencedetect stderr -> [{start,end}] (end may be duration).
function parseSilences(stderr, duration) {
  const out = []; let cur = null;
  for (const line of String(stderr).split(/\r?\n/)) {
    let m = line.match(/silence_start:\s*([\d.]+)/);
    if (m) { cur = { start: parseFloat(m[1]), end: null }; continue; }
    m = line.match(/silence_end:\s*([\d.]+)/);
    if (m && cur) { cur.end = parseFloat(m[1]); out.push(cur); cur = null; }
  }
  if (cur) { cur.end = duration; out.push(cur); }
  return out.filter((s) => s.end > s.start);
}

// Keep-segments = [trimStart,trimEnd] minus silences (with small padding kept
// around speech so words are not clipped). Merges gaps < 0.15s, drops < 0.1s.
function keepSegments(silences, trimStart, trimEnd, pad = 0.08) {
  let segs = [{ start: trimStart, end: trimEnd }];
  for (const sil of silences) {
    const cs = sil.start + pad, ce = sil.end - pad;
    if (ce <= cs) continue;
    const next = [];
    for (const s of segs) {
      if (ce <= s.start || cs >= s.end) { next.push(s); continue; }
      if (cs > s.start) next.push({ start: s.start, end: cs });
      if (ce < s.end) next.push({ start: ce, end: s.end });
    }
    segs = next;
  }
  segs = segs.filter((s) => s.end - s.start >= 0.1)
    .map((s) => ({ start: round3(s.start), end: round3(s.end) }));
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end < 0.15) last.end = s.end; else merged.push({ ...s });
  }
  return merged.length ? merged : [{ start: trimStart, end: trimEnd }];
}

/**
 * Build ffmpeg args for an export.
 * opts: {input, output, format, trim:{start,end}, crop:{x,y,w,h}|null,
 *        segments: keepSegments|null (silence removal), hasAudio,
 *        gifFps, gifWidth, quality}
 */
function buildExportArgs(o) {
  const args = ['-hide_banner', '-y', '-i', o.input];
  const crop = o.crop ? `crop=${o.crop.w}:${o.crop.h}:${o.crop.x}:${o.crop.y}` : null;
  const segs = o.segments && o.segments.length ? o.segments : null;
  const single = !segs; // plain trim path
  const filters = [];

  if (segs) {
    // Segment concat keeps audio/video in sync after silence removal.
    const parts = [];
    segs.forEach((s, i) => {
      const vchain = [`trim=start=${s.start}:end=${s.end}`, 'setpts=PTS-STARTPTS'];
      if (crop) vchain.push(crop);
      parts.push(`[0:v]${vchain.join(',')}[v${i}]`);
      if (o.hasAudio && o.format !== 'gif') {
        parts.push(`[0:a]atrim=start=${s.start}:end=${s.end},asetpts=PTS-STARTPTS[a${i}]`);
      }
    });
    const labels = segs.map((_, i) => (o.hasAudio && o.format !== 'gif' ? `[v${i}][a${i}]` : `[v${i}]`)).join('');
    const audioOut = o.hasAudio && o.format !== 'gif';
    parts.push(`${labels}concat=n=${segs.length}:v=1:a=${audioOut ? 1 : 0}[vout]${audioOut ? '[aout]' : ''}`);
    filters.push(...parts);
  }

  if (o.format === 'gif') {
    const gifChain = [`fps=${o.gifFps || 15}`, `scale=${o.gifWidth || 800}:-2:flags=lanczos`];
    if (single) {
      const chain = [`trim=start=${o.trim.start}:end=${o.trim.end}`, 'setpts=PTS-STARTPTS'];
      if (crop) chain.push(crop);
      chain.push(...gifChain, 'split[a][b]', '[a]palettegen=stats_mode=diff[p]', '[b][p]paletteuse=dither=bayer:bayer_scale=5');
      args.push('-filter_complex', `[0:v]${chain.join(',')}[vout]`, '-map', '[vout]');
    } else {
      filters.push(`[vout]${gifChain.join(',')},split[a][b]`, '[a]palettegen=stats_mode=diff[p]', '[b][p]paletteuse=dither=bayer:bayer_scale=5[vfinal]');
      args.push('-filter_complex', filters.join(';'), '-map', '[vfinal]');
    }
    args.push('-an', o.output);
    return args;
  }

  if (single) {
    args.push('-ss', String(o.trim.start), '-t', String(round3(o.trim.end - o.trim.start)));
    if (crop) args.push('-vf', crop);
  } else {
    args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
    if (o.hasAudio) args.push('-map', '[aout]');
  }
  if (o.format === 'mp4') {
    const crf = { compact: 26, balanced: 21, high: 17 }[o.quality] ?? 21;
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
    if (o.hasAudio) args.push('-c:a', 'aac', '-b:a', '160k');
    else args.push('-an');
  } else { // webm
    const crf = { compact: 36, balanced: 30, high: 24 }[o.quality] ?? 30;
    args.push('-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', String(crf), '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4');
    if (o.hasAudio) args.push('-c:a', 'libopus', '-b:a', '128k');
    else args.push('-an');
  }
  args.push(o.output);
  return args;
}

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function compareVersions(a, b) { // >0 if a newer than b
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}


// ---------- Updates (GitHub releases of Makerxm800/ReelMint only) ----------
const UPDATE_REPO = 'Makerxm800/ReelMint';

function parseVersion(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}
// compareVersions is defined above for plain x.y.z; this one also handles
// prerelease tags (1.1.0-beta < 1.1.0) and returns null on unparseable input.
function compareSemver(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] - pb.parts[i];
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;   // release > prerelease
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

// Only ever download/execute assets from this repo's own release downloads.
function isTrustedReleaseUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && u.hostname === 'github.com'
      && u.pathname.startsWith(`/${UPDATE_REPO}/releases/download/`)
      && u.pathname.length > `/${UPDATE_REPO}/releases/download/`.length;
  } catch { return false; }
}

// Pick the one asset for this platform/arch. Installed Windows prefers the
// -Setup.exe, portable Windows the -Portable.exe; macOS dmg must match arch
// when arch-tagged dmgs exist; Linux takes the AppImage. Untrusted or
// mismatched assets are never returned.
function pickUpdateAsset(assets, platform, arch = 'x64', opts = {}) {
  const list = (Array.isArray(assets) ? assets : [])
    .filter((a) => a && typeof a.name === 'string' && isTrustedReleaseUrl(a.browser_download_url))
    .map((a) => ({ name: a.name, url: a.browser_download_url, size: Number(a.size) || 0 }));
  const has = (a, token) => a.name.toLowerCase().includes(token);
  let picked = null;
  if (platform === 'win32') {
    picked = opts.portable
      ? list.find((a) => /-portable\.exe$/i.test(a.name))
      : list.find((a) => /-setup\.exe$/i.test(a.name))
        || list.find((a) => /\.exe$/i.test(a.name) && !/-portable\.exe$/i.test(a.name));
  } else if (platform === 'darwin') {
    const dmgs = list.filter((a) => /\.dmg$/i.test(a.name));
    picked = dmgs.find((a) => has(a, `-${arch}.`) || has(a, `-${arch}-`))
      || (dmgs.length === 1 && !/-(arm64|x64)\./i.test(dmgs[0].name) ? dmgs[0] : null);
  } else if (platform === 'linux') {
    const imgs = list.filter((a) => /\.appimage$/i.test(a.name));
    picked = imgs.find((a) => has(a, `-${arch}.`) || has(a, `-${arch}-`)) || imgs[0] || null;
  }
  return picked || null;
}

function summarizeNotes(body, maxLines = 3) {
  return String(body || '').split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .filter((l) => l && !/^reelmint v/i.test(l))
    .slice(0, maxLines).join(' ');
}

// release = GitHub API release object (or null). Pure: no network here.
function evaluateUpdate(release, currentVersion, platform, arch = 'x64', opts = {}) {
  if (!release || !release.tag_name) return { status: 'none', message: 'No releases published yet.' };
  const latest = String(release.tag_name).replace(/^v/i, '');
  const cmp = compareSemver(latest, currentVersion);
  if (cmp === null) return { status: 'error', message: `Could not read the latest version (${release.tag_name}).` };
  if (cmp <= 0) return { status: 'current', latest, current: currentVersion };
  const asset = pickUpdateAsset(release.assets, platform, arch, opts);
  return {
    status: 'update', latest, current: currentVersion,
    notes: summarizeNotes(release.body),
    url: release.html_url || `https://github.com/${UPDATE_REPO}/releases`,
    asset, // may be null: UI then honestly offers the releases page instead
  };
}

// Windows portable swap helper: wait for this app's PID to exit, copy the
// downloaded portable exe over the running one, relaunch it, self-delete.
function portableSwapScript({ downloaded, target, pid }) {
  const q = (p) => '"' + String(p).replace(/%/g, '%%').replace(/"/g, '') + '"';
  return [
    '@echo off',
    ':wait',
    `tasklist /FI "PID eq ${Number(pid) || 0}" 2>nul | find "${Number(pid) || 0}" >nul`,
    'if not errorlevel 1 (timeout /t 1 /nobreak >nul & goto wait)',
    `copy /Y ${q(downloaded)} ${q(target)} >nul`,
    `start "" ${q(target)}`,
    'del "%~f0"',
    '',
  ].join('\r\n');
}

// Windows installed update: wait for this app to exit, run the Setup
// silently (/S --updated, electron-builder NSIS), relaunch the app on
// success, or fall back to the normal installer wizard on failure.
function silentSetupScript({ setup, appExe, pid }) {
  const q = (x) => '"' + String(x).replace(/%/g, '%%').replace(/"/g, '') + '"';
  const id = Number(pid) || 0;
  return [
    '@echo off',
    ':wait',
    `tasklist /FI "PID eq ${id}" 2>nul | find "${id}" >nul`,
    'if not errorlevel 1 (timeout /t 1 /nobreak >nul & goto wait)',
    `${q(setup)} /S --updated`,
    'if errorlevel 1 (',
    `  start "" ${q(setup)}`,
    ') else (',
    `  start "" ${q(appExe)}`,
    ')',
    'del "%~f0"',
    '',
  ].join('\r\n');
}

module.exports = {
  DEFAULT_SETTINGS, mergeSettings, clamp, videoBitrate, buildFilename,
  cropRect, validateTrim, parseSilences, keepSegments, buildExportArgs,
  formatTime, compareVersions,
  UPDATE_REPO, parseVersion, compareSemver, isTrustedReleaseUrl,
  pickUpdateAsset, summarizeNotes, evaluateUpdate, portableSwapScript, silentSetupScript,
};

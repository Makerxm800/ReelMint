'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../src/lib');

test('settings defaults: consequential toggles off, device theme', () => {
  const s = lib.mergeSettings(null);
  assert.equal(s.theme, 'device');
  assert.equal(s.minimizeToTray, false);
  assert.equal(s.globalHotkey, false);
  assert.equal(s.fps, 30);
});

test('settings merge rejects invalid values, keeps valid, clamps numbers', () => {
  const s = lib.mergeSettings({ theme: 'neon', fps: 60, quality: 'high', micEnabled: 'yes',
    silenceThresholdDb: -200, silenceMinSeconds: 99, filenamePattern: '  ', evil: 1 });
  assert.equal(s.theme, 'device');
  assert.equal(s.fps, 60);
  assert.equal(s.quality, 'high');
  assert.equal(s.micEnabled, true); // non-boolean ignored
  assert.equal(s.silenceThresholdDb, -60);
  assert.equal(s.silenceMinSeconds, 3);
  assert.equal(s.filenamePattern, lib.DEFAULT_SETTINGS.filenamePattern);
  assert.equal('evil' in s, false);
});

test('filename pattern tokens + sanitizing', () => {
  const d = new Date(2026, 11, 29, 16, 5, 9);
  assert.equal(lib.buildFilename('ReelMint-{date}-{time}', d, 'webm'), 'ReelMint-2026-12-29-160509.webm');
  assert.equal(lib.buildFilename('a/b:c*{datetime}', d, '.mp4'), 'a-b-c-2026-12-29-160509.mp4');
  assert.match(lib.buildFilename('', d), /^ReelMint-/);
});

test('crop presets are centered, even, inside frame', () => {
  assert.deepEqual(lib.cropRect(1920, 1080, 'original'), { x: 0, y: 0, w: 1920, h: 1080 });
  const sq = lib.cropRect(1920, 1080, '1:1');
  assert.equal(sq.w, 1080); assert.equal(sq.h, 1080); assert.equal(sq.x, 420);
  const vert = lib.cropRect(1920, 1080, '9:16');
  assert.ok(Math.abs(vert.w / vert.h - 9 / 16) < 0.01);
  assert.equal(vert.w % 2, 0); assert.equal(vert.h % 2, 0);
  const fine = lib.cropRect(1000, 500, 'original', { left: 10, right: 10, top: 20, bottom: 0 });
  assert.deepEqual(fine, { x: 100, y: 100, w: 800, h: 400 });
  const clamped = lib.cropRect(640, 480, '16:9', { left: 90, right: 90 });
  assert.ok(clamped.w >= 2 && clamped.x + clamped.w <= 640);
});

test('trim validation', () => {
  assert.deepEqual(lib.validateTrim(2, 8, 10), { start: 2, end: 8 });
  assert.deepEqual(lib.validateTrim(-5, 99, 10), { start: 0, end: 10 });
  const t = lib.validateTrim(9.99, 9.99, 10);
  assert.ok(t.end - t.start >= 0.1 - 1e-9);
});

test('silence parse + keep segments remove middle gap, keep padding', () => {
  const stderr = [
    '[silencedetect @ x] silence_start: 3.0',
    '[silencedetect @ x] silence_end: 5.0 | silence_duration: 2.0',
    '[silencedetect @ x] silence_start: 9.5',
  ].join('\n');
  const sil = lib.parseSilences(stderr, 10);
  assert.deepEqual(sil, [{ start: 3, end: 5 }, { start: 9.5, end: 10 }]);
  const segs = lib.keepSegments(sil, 0, 10);
  assert.equal(segs.length, 2);
  const kept = segs.reduce((a, s) => a + s.end - s.start, 0);
  assert.ok(kept < 8 && kept > 7.4, `kept=${kept}`);
  // no silence -> single full segment
  assert.deepEqual(lib.keepSegments([], 1, 4), [{ start: 1, end: 4 }]);
});

test('ffmpeg args: mp4 trim+crop uses libx264/aac/faststart', () => {
  const args = lib.buildExportArgs({ input: 'in.webm', output: 'out.mp4', format: 'mp4',
    trim: { start: 1, end: 6 }, crop: { x: 10, y: 0, w: 1280, h: 720 }, hasAudio: true, quality: 'balanced' });
  const j = args.join(' ');
  assert.match(j, /-ss 1 -t 5/);
  assert.match(j, /crop=1280:720:10:0/);
  assert.match(j, /libx264/); assert.match(j, /aac/); assert.match(j, /faststart/);
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('ffmpeg args: gif uses palette filters, no audio', () => {
  const args = lib.buildExportArgs({ input: 'in.mp4', output: 'out.gif', format: 'gif',
    trim: { start: 0, end: 4 }, crop: null, hasAudio: true, gifFps: 15, gifWidth: 800 });
  const j = args.join(' ');
  assert.match(j, /palettegen/); assert.match(j, /paletteuse/);
  assert.match(j, /fps=15/); assert.match(j, /scale=800:-2/); assert.match(j, /-an/);
});

test('ffmpeg args: webm vp9/opus; no-audio mp4 gets -an', () => {
  const w = lib.buildExportArgs({ input: 'i', output: 'o.webm', format: 'webm',
    trim: { start: 0, end: 3 }, hasAudio: true }).join(' ');
  assert.match(w, /libvpx-vp9/); assert.match(w, /libopus/);
  const m = lib.buildExportArgs({ input: 'i', output: 'o.mp4', format: 'mp4',
    trim: { start: 0, end: 3 }, hasAudio: false }).join(' ');
  assert.match(m, /-an/); assert.doesNotMatch(m, /aac/);
});

test('ffmpeg args: silence segments concat keeps sync (v+a)', () => {
  const args = lib.buildExportArgs({ input: 'i', output: 'o.mp4', format: 'mp4',
    trim: { start: 0, end: 10 }, crop: { x: 0, y: 0, w: 640, h: 360 }, hasAudio: true,
    segments: [{ start: 0, end: 3 }, { start: 5, end: 10 }] });
  const j = args.join(' ');
  assert.match(j, /trim=start=0:end=3/);
  assert.match(j, /atrim=start=5:end=10/);
  assert.match(j, /concat=n=2:v=1:a=1/);
  assert.match(j, /-map \[vout\]/); assert.match(j, /-map \[aout\]/);
});

test('bitrate, time format, version compare', () => {
  assert.ok(lib.videoBitrate('high', 60) > lib.videoBitrate('compact', 15));
  assert.equal(lib.formatTime(65), '01:05');
  assert.equal(lib.formatTime(3661), '1:01:01');
  assert.ok(lib.compareVersions('v1.1.0', '1.0.0') > 0);
  assert.equal(lib.compareVersions('1.0.0', 'v1.0.0'), 0);
});

const REL = (tag, assets, body = '') => ({ tag_name: tag, body, assets,
  html_url: 'https://github.com/Makerxm800/ReelMint/releases/tag/' + tag });
const A = (name, size = 1000) => ({ name, size,
  browser_download_url: 'https://github.com/Makerxm800/ReelMint/releases/download/v1.2.0/' + name });
const ASSETS = [A('ReelMint-1.2.0-x64-Setup.exe'), A('ReelMint-1.2.0-x64-Portable.exe'),
  A('ReelMint-1.2.0-arm64.dmg'), A('ReelMint-1.2.0-x64.dmg'), A('ReelMint-1.2.0-x64.AppImage')];

test('semver: prerelease, v-prefix, invalid', () => {
  assert.ok(lib.compareSemver('v1.2.0', '1.1.9') > 0);
  assert.ok(lib.compareSemver('1.1.0-beta.1', '1.1.0') < 0);
  assert.equal(lib.compareSemver('1.1.0', 'v1.1.0'), 0);
  assert.equal(lib.compareSemver('banana', '1.0.0'), null);
  assert.equal(lib.mergeSettings(null).autoUpdateCheck, false);
  assert.equal(lib.mergeSettings({ autoUpdateCheck: true }).autoUpdateCheck, true);
});

test('update asset picker: setup vs portable, mac arch, linux, trust', () => {
  assert.equal(lib.pickUpdateAsset(ASSETS, 'win32', 'x64').name, 'ReelMint-1.2.0-x64-Setup.exe');
  assert.equal(lib.pickUpdateAsset(ASSETS, 'win32', 'x64', { portable: true }).name, 'ReelMint-1.2.0-x64-Portable.exe');
  assert.equal(lib.pickUpdateAsset(ASSETS, 'darwin', 'arm64').name, 'ReelMint-1.2.0-arm64.dmg');
  assert.equal(lib.pickUpdateAsset(ASSETS, 'darwin', 'x64').name, 'ReelMint-1.2.0-x64.dmg');
  assert.equal(lib.pickUpdateAsset(ASSETS, 'linux', 'x64').name, 'ReelMint-1.2.0-x64.AppImage');
  // untrusted host / other repo / plain http are never picked
  const evil = [{ name: 'ReelMint-9.9.9-x64-Setup.exe', size: 1,
    browser_download_url: 'https://github.com/Evil/ReelMint/releases/download/v9/ReelMint-9.9.9-x64-Setup.exe' },
    { name: 'ReelMint-9.9.9-x64-Setup.exe', size: 1,
    browser_download_url: 'http://github.com/Makerxm800/ReelMint/releases/download/v9/x.exe' }];
  assert.equal(lib.pickUpdateAsset(evil, 'win32', 'x64'), null);
  assert.equal(lib.isTrustedReleaseUrl('https://github.com/Makerxm800/ReelMint/releases/download/v1.2.0/a.exe'), true);
  assert.equal(lib.isTrustedReleaseUrl('https://objects.githubusercontent.com/x'), false);
});

test('evaluateUpdate: newer, current/no-downgrade, none, notes', () => {
  const up = lib.evaluateUpdate(REL('v1.2.0', ASSETS, '## ReelMint v1.2.0\n- Nicer buttons\n- Faster'), '1.1.0', 'win32', 'x64');
  assert.equal(up.status, 'update'); assert.equal(up.latest, '1.2.0');
  assert.equal(up.asset.name, 'ReelMint-1.2.0-x64-Setup.exe');
  assert.match(up.notes, /Nicer buttons/);
  assert.equal(lib.evaluateUpdate(REL('v1.0.0', ASSETS), '1.1.0', 'linux', 'x64').status, 'current');
  assert.equal(lib.evaluateUpdate(REL('v1.1.0', ASSETS), '1.1.0', 'linux', 'x64').status, 'current');
  assert.equal(lib.evaluateUpdate(null, '1.1.0', 'linux', 'x64').status, 'none');
  const noAsset = lib.evaluateUpdate(REL('v1.2.0', []), '1.1.0', 'win32', 'x64');
  assert.equal(noAsset.status, 'update'); assert.equal(noAsset.asset, null);
});

test('portable swap script: waits for pid, copies, relaunches, self-deletes', () => {
  const s = lib.portableSwapScript({ downloaded: 'C:\\Users\\x\\ReelMint-1.2.0-x64-Portable.exe',
    target: 'D:\\Apps\\ReelMint.exe', pid: 4242 });
  assert.match(s, /PID eq 4242/);
  assert.match(s, /copy \/Y "C:\\Users\\x\\ReelMint-1\.2\.0-x64-Portable\.exe" "D:\\Apps\\ReelMint\.exe"/);
  assert.match(s, /start "" "D:\\Apps\\ReelMint\.exe"/);
  assert.match(s, /del "%~f0"/);
});

test('silent setup script: waits, installs /S --updated, relaunches, wizard fallback', () => {
  const s = lib.silentSetupScript({ setup: 'C:\\Users\\x\\ReelMint-1.2.0-x64-Setup.exe',
    appExe: 'C:\\Users\\x\\AppData\\Local\\Programs\\ReelMint\\ReelMint.exe', pid: 777 });
  assert.match(s, /PID eq 777/);
  assert.match(s, /"C:\\Users\\x\\ReelMint-1\.2\.0-x64-Setup\.exe" \/S --updated/);
  assert.match(s, /start "" "C:\\Users\\x\\AppData\\Local\\Programs\\ReelMint\\ReelMint\.exe"/);
  assert.match(s, /if errorlevel 1/);
  assert.match(s, /del "%~f0"/);
});

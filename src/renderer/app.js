'use strict';
(() => {
if (window.__reelmintLoaded) return; window.__reelmintLoaded = true;
const $ = (s) => document.querySelector(s);
const api = window.reelmint;
document.body.dataset.desktop = api ? '1' : '0';

let settings = null, platform = '', saveFolder = '', version = '';
let selectedSource = null, sources = [];
let recorder = null, chunks = [], streams = [], audioCtx = null, meterRaf = 0;
let recStart = 0, pausedMs = 0, pauseStart = 0, timerInt = 0, stopForClose = false;
let editorFile = null, cropPreset = 'original', exportFormat = 'mp4', silenceOn = false;

const fmt = (sec) => { sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`; };
const fmtSize = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
let toastTimer = 0;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false;
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(toastTimer); toastTimer = setTimeout(() => {
    t.classList.remove('show'); setTimeout(() => { t.hidden = true; }, 220);
  }, 4200); }
function showError(sel, msg) { const el = $(sel); el.textContent = msg || ''; el.hidden = !msg; }

// ---------- theme / settings ----------
function applyTheme() {
  const t = settings.theme === 'device'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : settings.theme;
  document.documentElement.dataset.theme = t;
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => settings && applyTheme());
let savedTimer = 0;
async function updateSettings(patch) {
  const res = await api.setSettings(patch);
  settings = res.settings; saveFolder = res.saveFolder;
  syncSettingsUI(); applyTheme();
  for (const id of ['#savedTag', '#savedTag2']) $(id).hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('#savedTag').hidden = true; $('#savedTag2').hidden = true; }, 1600);
}
function setToggle(el, on) { el.setAttribute('aria-checked', on ? 'true' : 'false'); }
function bindToggle(el, key) { el.addEventListener('click', () => updateSettings({ [key]: el.getAttribute('aria-checked') !== 'true' })); }
function bindSelect(el, key, num) { el.addEventListener('change', () => updateSettings({ [key]: num ? Number(el.value) : el.value })); }

function syncSettingsUI() {
  if (!settings) return;
  $('#setTheme').value = settings.theme;
  $('#setFps').value = String(settings.fps); $('#quickFps').value = String(settings.fps);
  $('#setQuality').value = settings.quality; $('#quickQuality').value = settings.quality;
  $('#setScale').value = String(settings.resolutionScale);
  setToggle($('#setMic'), settings.micEnabled); setToggle($('#quickMic'), settings.micEnabled);
  setToggle($('#setSys'), settings.systemAudio); setToggle($('#quickSys'), settings.systemAudio);
  $('#setMicDevice').value = settings.micDeviceId || '';
  $('#setCountdown').value = String(settings.countdown);
  setToggle($('#setTray'), settings.minimizeToTray);
  setToggle($('#setAutoUpdate'), settings.autoUpdateCheck);
  setToggle($('#setHotkey'), settings.globalHotkey);
  $('#setSaveFolder').textContent = saveFolder;
  $('#saveFolderLabel').textContent = saveFolder;
  if (document.activeElement !== $('#setPattern')) $('#setPattern').value = settings.filenamePattern;
  $('#setFormat').value = settings.exportFormat;
  $('#setGifFps').value = String(settings.gifFps);
  $('#setGifWidth').value = String(settings.gifWidth);
  $('#setSilenceDb').value = settings.silenceThresholdDb;
  $('#setSilenceMin').value = settings.silenceMinSeconds;
  if (!editorFile) { $('#silenceDb').value = settings.silenceThresholdDb; $('#silenceMin').value = settings.silenceMinSeconds; }
  $('#gifLabel').textContent = `${settings.gifFps} fps · ${settings.gifWidth}px wide (change in Settings)`;
  const mac = platform === 'darwin';
  $('#sysAudioNote').hidden = !mac; $('#setSysNote').hidden = !mac;
  $('#hotkeyNote').textContent = settings.globalHotkey
    ? 'Global hotkey on: Ctrl+Shift+R starts/stops recording from anywhere.'
    : 'Tip: enable Ctrl+Shift+R in Settings to start/stop from anywhere.';
  $('#aboutText').textContent = `ReelMint v${version} · MIT licensed · Made by Makerxm800`;
}
async function loadMicDevices() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const sel = $('#setMicDevice');
    sel.innerHTML = '<option value="">System default</option>';
    devices.filter((d) => d.kind === 'audioinput').forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId; o.textContent = d.label || `Microphone ${i + 1}`;
      sel.appendChild(o);
    });
    sel.value = settings.micDeviceId || '';
  } catch { /* labels need permission; default still works */ }
}

// ---------- views ----------
function showView(name) {
  document.querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => {
    const on = v.id === 'view-' + name;
    v.classList.toggle('active', on);
    if (on) { v.classList.remove('enter'); void v.offsetWidth; v.classList.add('enter'); }
  });
  if (name === 'library') loadLibrary();
}
document.querySelectorAll('.seg').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

// ---------- sources ----------
async function loadSources() {
  showError('#sourceError', '');
  $('#sources').innerHTML = '<p class="muted">Loading screens and windows…</p>';
  try {
    sources = await api.listSources();
    if (!sources.length) { $('#sources').innerHTML = '<p class="muted">No screens or windows found yet. ' +
      (platform === 'darwin' ? 'Allow Screen Recording in System Settings → Privacy, then press Refresh.' : 'Open the window you want to record, then press Refresh.') + '</p>'; return; }
    if (!selectedSource || !sources.some((s) => s.id === selectedSource.id)) selectedSource = sources[0];
    $('#sources').innerHTML = '';
    for (const s of sources) {
      const btn = document.createElement('button');
      btn.className = 'source' + (s.id === selectedSource.id ? ' selected' : '');
      btn.innerHTML = `${s.thumb ? `<img alt="">` : ''}<div class="src-name"><span class="src-kind">${s.kind}</span><br></div>`;
      if (s.thumb) btn.querySelector('img').src = s.thumb;
      btn.querySelector('.src-name').append(document.createTextNode(s.name));
      btn.addEventListener('click', () => { selectedSource = s; loadSourcesSelection(); });
      btn.dataset.id = s.id;
      btn.style.animationDelay = Math.min(360, $('#sources').children.length * 45) + 'ms';
      $('#sources').appendChild(btn);
    }
  } catch (err) { showError('#sourceError', 'Could not list screens: ' + err.message); }
}
function loadSourcesSelection() {
  document.querySelectorAll('.source').forEach((el) => el.classList.toggle('selected', el.dataset.id === selectedSource.id));
}
$('#refreshSources').addEventListener('click', loadSources);

// ---------- recording ----------
function setRecUI(state) { // idle | countdown | recording | paused
  const box = $('#recStatus');
  box.className = 'rec-status' + (state === 'recording' ? ' recording' : state === 'paused' ? ' paused' : '');
  $('#recStatusText').textContent = { idle: 'Ready', countdown: 'Starting…', recording: 'Recording', paused: 'Paused' }[state];
  $('#recordBtn').classList.toggle('recording', state === 'recording' || state === 'paused');
  $('#recordLabel').textContent = state === 'idle' ? 'Start recording' : 'Stop recording';
  $('#pauseBtn').hidden = !(state === 'recording' || state === 'paused');
  $('#pauseBtn').textContent = state === 'paused' ? 'Resume' : 'Pause';
  if (state === 'idle') $('#recTimer').textContent = '00:00';
}
function elapsed() { return (Date.now() - recStart - pausedMs - (pauseStart ? Date.now() - pauseStart : 0)) / 1000; }
function startMeter(stream) {
  try {
    audioCtx = new AudioContext();
    const src = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser(); analyser.fftSize = 512;
    src.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
      $('#micMeter').style.width = Math.min(100, peak * 160) + '%';
      meterRaf = requestAnimationFrame(tick);
    }; tick();
  } catch { /* meter is best-effort */ }
}
function stopMeter() { cancelAnimationFrame(meterRaf); $('#micMeter').style.width = '0%';
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; } }

async function countdown() {
  if (!settings.countdown) return;
  const box = $('#countdown'); box.hidden = false;
  for (let n = settings.countdown; n >= 1; n--) {
    const num = $('#countdownNum'); num.textContent = n;
    num.classList.remove('pop'); void num.offsetWidth; num.classList.add('pop');
    await new Promise((r) => setTimeout(r, 1000));
  }
  box.hidden = true;
}

async function startRecording() {
  showError('#recordError', '');
  if (!selectedSource) { showError('#recordError', 'Pick a screen or window first.'); return; }
  setRecUI('countdown');
  try {
    await countdown();
    await api.prepareRecord(selectedSource.id);
    const scale = settings.resolutionScale / 100;
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: settings.fps, width: scale < 1 ? { max: Math.round(3840 * scale) } : undefined },
      audio: settings.systemAudio && platform !== 'darwin',
    });
    streams = [display];
    const tracks = [display.getVideoTracks()[0]];
    const audioStreams = [];
    if (display.getAudioTracks().length) audioStreams.push(new MediaStream(display.getAudioTracks()));
    let micStream = null;
    if (settings.micEnabled) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: settings.micDeviceId ? { deviceId: { exact: settings.micDeviceId } } : true,
        });
        streams.push(micStream); audioStreams.push(micStream);
        startMeter(micStream); loadMicDevices();
      } catch { toast('Microphone unavailable — recording without it.'); }
    }
    if (audioStreams.length === 1) tracks.push(audioStreams[0].getAudioTracks()[0]);
    else if (audioStreams.length > 1) {
      const ctx = new AudioContext(); audioCtx = audioCtx || ctx;
      const dest = ctx.createMediaStreamDestination();
      audioStreams.forEach((s) => ctx.createMediaStreamSource(s).connect(dest));
      tracks.push(dest.stream.getAudioTracks()[0]);
    }
    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      .find((m) => MediaRecorder.isTypeSupported(m));
    const bitrate = { compact: 2500000, balanced: 6000000, high: 14000000 }[settings.quality]
      * (settings.fps > 30 ? 1.5 : settings.fps < 24 ? 0.7 : 1);
    recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: Math.round(bitrate) });
    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = finishRecording;
    display.getVideoTracks()[0].addEventListener('ended', () => { if (recorder && recorder.state !== 'inactive') stopRecording(); });
    recorder.start(1000);
    recStart = Date.now(); pausedMs = 0; pauseStart = 0;
    timerInt = setInterval(() => { $('#recTimer').textContent = fmt(elapsed()); }, 250);
    setRecUI('recording');
    await api.recordState(true);
  } catch (err) {
    setRecUI('idle'); cleanupStreams();
    showError('#recordError', 'Could not start recording: ' + (err.message || err) +
      (platform === 'darwin' ? ' Check Screen Recording permission in System Settings → Privacy.' : ''));
  }
}
function cleanupStreams() { streams.forEach((s) => s.getTracks().forEach((t) => t.stop())); streams = []; stopMeter(); }
function stopRecording() { if (recorder && recorder.state !== 'inactive') recorder.stop(); }
async function finishRecording() {
  clearInterval(timerInt); cleanupStreams();
  await api.recordState(false);
  setRecUI('idle');
  try {
    const blob = new Blob(chunks, { type: 'video/webm' });
    if (!blob.size) throw new Error('Recording was empty.');
    const saved = await api.saveRecording(await blob.arrayBuffer());
    toast(`Saved ${saved.name}`);
    openInEditor(saved);
  } catch (err) { showError('#recordError', 'Could not save recording: ' + err.message); }
  if (stopForClose) api.windowControl('force-close');
}
$('#recordBtn').addEventListener('click', () => {
  if (recorder && recorder.state !== 'inactive') stopRecording(); else startRecording();
});
$('#pauseBtn').addEventListener('click', () => {
  if (!recorder) return;
  if (recorder.state === 'recording') { recorder.pause(); pauseStart = Date.now(); setRecUI('paused'); }
  else if (recorder.state === 'paused') { recorder.resume(); pausedMs += Date.now() - pauseStart; pauseStart = 0; setRecUI('recording'); }
});

// ---------- editor ----------
const video = $('#preview');
function openInEditor(file) {
  editorFile = file;
  $('#editorTitle').textContent = file.name;
  $('#previewWrap').classList.add('has-video');
  $('#editorEmpty').style.display = 'none';
  video.src = file.url;
  exportFormat = settings.exportFormat; syncFormatChips();
  $('#silenceDb').value = settings.silenceThresholdDb;
  $('#silenceMin').value = settings.silenceMinSeconds;
  showError('#exportError', ''); $('#exportMsg').hidden = true;
  showView('editor');
}
video.addEventListener('loadedmetadata', () => {
  const d = video.duration;
  if (!Number.isFinite(d) || d === Infinity) { // webm from MediaRecorder: seek trick
    video.currentTime = 1e7;
    video.addEventListener('timeupdate', function fix() {
      video.removeEventListener('timeupdate', fix); video.currentTime = 0; initTrim();
    });
  } else initTrim();
});
function initTrim() {
  const d = video.duration || 0;
  $('#trimStart').value = 0; $('#trimEnd').value = d.toFixed(1);
  $('#trimStart').max = d; $('#trimEnd').max = d;
  $('#timeline').hidden = !d;
  $('#exportBtn').disabled = !d;
  drawTimeline();
}
function trimValues() {
  const d = video.duration || 0;
  let s = Math.min(Math.max(0, +$('#trimStart').value || 0), Math.max(0, d - 0.1));
  let e = Math.min(Math.max(s + 0.1, +$('#trimEnd').value || d), d);
  return { s, e, d };
}
function drawTimeline() {
  const { s, e, d } = trimValues(); if (!d) return;
  const pct = (v) => (v / d * 100) + '%';
  $('#tlRange').style.left = pct(s); $('#tlRange').style.width = pct(e - s);
  $('#tlStart').style.left = pct(s); $('#tlEnd').style.left = pct(e);
  $('#tlStartLabel').textContent = fmt(s); $('#tlEndLabel').textContent = fmt(e);
  $('#tlDurLabel').textContent = `keeps ${fmt(e - s)} of ${fmt(d)}`;
}
['trimStart', 'trimEnd'].forEach((id) => $('#' + id).addEventListener('input', drawTimeline));
$('#setStartHere').addEventListener('click', () => { $('#trimStart').value = video.currentTime.toFixed(1); drawTimeline(); });
$('#setEndHere').addEventListener('click', () => { $('#trimEnd').value = video.currentTime.toFixed(1); drawTimeline(); });
video.addEventListener('timeupdate', () => {
  const d = video.duration || 0;
  if (d) $('#tlPlayhead').style.left = (video.currentTime / d * 100) + '%';
});
function dragHandle(el, inputId) {
  el.addEventListener('pointerdown', (ev) => {
    el.setPointerCapture(ev.pointerId);
    const move = (e2) => {
      const r = $('#tlTrack').getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e2.clientX - r.left) / r.width));
      $('#' + inputId).value = (ratio * (video.duration || 0)).toFixed(1);
      drawTimeline();
    };
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });
}
dragHandle($('#tlStart'), 'trimStart'); dragHandle($('#tlEnd'), 'trimEnd');
$('#tlTrack').addEventListener('click', (e) => {
  if (e.target.classList.contains('tl-handle')) return;
  const r = $('#tlTrack').getBoundingClientRect();
  video.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (video.duration || 0);
});
$('#cropChips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-crop]'); if (!b) return;
  cropPreset = b.dataset.crop;
  document.querySelectorAll('#cropChips .chip').forEach((c) => c.classList.toggle('active', c === b));
});
for (const id of ['cropLeft', 'cropRight', 'cropTop', 'cropBottom']) {
  $('#' + id).addEventListener('input', (e) => { e.target.nextElementSibling.textContent = e.target.value + '%'; });
}
$('#silenceToggle').addEventListener('click', () => {
  silenceOn = !silenceOn; setToggle($('#silenceToggle'), silenceOn);
});
function syncFormatChips() {
  document.querySelectorAll('#formatChips .chip').forEach((c) => c.classList.toggle('active', c.dataset.format === exportFormat));
  $('#gifRow').hidden = exportFormat !== 'gif';
  $('#exportBtn').textContent = 'Export ' + exportFormat.toUpperCase();
}
$('#formatChips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-format]'); if (!b) return;
  exportFormat = b.dataset.format; syncFormatChips();
});
async function pickVideo() { const f = await api.openVideoDialog(); if (f) openInEditor(f); }
$('#openVideoBtn').addEventListener('click', pickVideo);
$('#openVideoBtn2').addEventListener('click', pickVideo);

$('#exportBtn').addEventListener('click', async () => {
  if (!editorFile) return;
  const { s, e } = trimValues();
  showError('#exportError', ''); $('#exportMsg').hidden = true;
  $('#exportBtn').disabled = true; $('#exportProgress').hidden = false;
  $('#exportBar').style.width = '0%'; $('#exportPct').textContent = '0%';
  try {
    const result = await api.exportRun({
      input: editorFile.path, format: exportFormat, start: s, end: e,
      cropPreset,
      insets: { left: +$('#cropLeft').value, right: +$('#cropRight').value, top: +$('#cropTop').value, bottom: +$('#cropBottom').value },
      silence: { enabled: silenceOn, thresholdDb: +$('#silenceDb').value, minSeconds: +$('#silenceMin').value },
      gifFps: settings.gifFps, gifWidth: settings.gifWidth, quality: settings.quality,
    });
    const msg = $('#exportMsg');
    msg.innerHTML = '';
    msg.append(document.createTextNode(`Exported ${result.name} (${fmtSize(result.size)}, ${fmt(result.duration)}). ` +
      (result.silenceNote ? result.silenceNote + ' ' : '')));
    const btn = document.createElement('button'); btn.className = 'btn ghost'; btn.textContent = 'Show in folder';
    btn.addEventListener('click', () => api.showInFolder(result.path));
    msg.appendChild(btn); msg.hidden = false;
    toast('Export done: ' + result.name);
  } catch (err) {
    showError('#exportError', /cancel/i.test(err.message) ? 'Export cancelled.' : 'Export failed: ' + err.message);
  } finally {
    $('#exportBtn').disabled = false; $('#exportProgress').hidden = true;
  }
});
$('#exportCancel').addEventListener('click', () => api.exportCancel());
api.on('export:progress', (pct) => { $('#exportBar').style.width = pct + '%'; $('#exportPct').textContent = pct + '%'; });

// ---------- library ----------
async function loadLibrary() {
  try {
    const items = await api.listLibrary();
    const box = $('#libraryList'); box.innerHTML = '';
    if (!items.length) { box.innerHTML = '<p class="muted">Nothing here yet. Your recordings and exports will appear in this list.</p>'; return; }
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'lib-item';
      row.style.animationDelay = Math.min(360, box.children.length * 45) + 'ms';
      row.innerHTML = '<div class="lib-meta"><div class="lib-name"></div><div class="lib-sub"></div></div>';
      row.querySelector('.lib-name').textContent = item.name;
      row.querySelector('.lib-sub').textContent = `${new Date(item.mtime).toLocaleString()} · ${fmtSize(item.size)}`;
      const mk = (label, fn, cls = 'btn ghost') => { const b = document.createElement('button');
        b.className = cls; b.textContent = label; b.addEventListener('click', fn); row.appendChild(b); };
      if (!item.name.endsWith('.gif')) mk('Edit', () => openInEditor(item), 'btn');
      mk('Show in folder', () => api.showInFolder(item.path));
      mk('Delete', async () => { if (await api.deleteLibrary(item.path)) { toast('Deleted ' + item.name); loadLibrary(); } });
      box.appendChild(row);
    }
  } catch (err) { $('#libraryList').innerHTML = ''; showError('#sourceError', ''); toast('Library failed: ' + err.message); }
}
$('#refreshLibrary').addEventListener('click', loadLibrary);

// ---------- settings popup ----------
const overlay = $('#settingsOverlay');
function openSettings() { overlay.hidden = false; overlay.classList.remove('closing');
  requestAnimationFrame(() => overlay.classList.add('open')); loadMicDevices(); }
function closeSettings() { if (overlay.hidden) return;
  overlay.classList.remove('open'); overlay.classList.add('closing');
  setTimeout(() => { overlay.hidden = true; overlay.classList.remove('closing'); }, 190); }
$('#gearBtn').addEventListener('click', openSettings);
$('#settingsClose').addEventListener('click', closeSettings);
overlay.addEventListener('click', (e) => { if (e.target === overlay) closeSettings(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSettings(); });

bindSelect($('#setTheme'), 'theme'); bindSelect($('#setFps'), 'fps', true);
bindSelect($('#quickFps'), 'fps', true); bindSelect($('#setQuality'), 'quality');
bindSelect($('#quickQuality'), 'quality'); bindSelect($('#setScale'), 'resolutionScale', true);
bindSelect($('#setMicDevice'), 'micDeviceId'); bindSelect($('#setCountdown'), 'countdown', true);
bindSelect($('#setFormat'), 'exportFormat'); bindSelect($('#setGifFps'), 'gifFps', true);
bindSelect($('#setGifWidth'), 'gifWidth', true);
bindToggle($('#setMic'), 'micEnabled'); bindToggle($('#quickMic'), 'micEnabled');
bindToggle($('#setSys'), 'systemAudio'); bindToggle($('#quickSys'), 'systemAudio');
bindToggle($('#setTray'), 'minimizeToTray'); bindToggle($('#setHotkey'), 'globalHotkey');
bindToggle($('#setAutoUpdate'), 'autoUpdateCheck');
$('#setPattern').addEventListener('change', (e) => updateSettings({ filenamePattern: e.target.value }));
$('#setSilenceDb').addEventListener('change', (e) => updateSettings({ silenceThresholdDb: Number(e.target.value) }));
$('#setSilenceMin').addEventListener('change', (e) => updateSettings({ silenceMinSeconds: Number(e.target.value) }));
$('#pickFolder').addEventListener('click', async () => {
  const dir = await api.saveFolderDialog();
  if (dir) { await updateSettings({ saveFolder: dir }); toast('Save folder updated'); }
});
// ---------- updates: check / download / restart ----------
let pendingUpdate = null, updateBusy = false;
function renderUpdate(r) {
  const msg = $('#updateMsg'), dl = $('#downloadUpdate');
  pendingUpdate = r && r.status === 'update' ? r : null;
  dl.hidden = !(pendingUpdate && pendingUpdate.asset);
  if (!r) return;
  if (r.status === 'current') msg.textContent = `You are on the latest version (v${version}).`;
  else if (r.status === 'update') {
    msg.textContent = `ReelMint v${r.latest} is available${r.asset ? ` (${r.asset.name}, ${fmtSize(r.asset.size)})` : ' — no build for this platform yet, use the Releases page'}.` +
      (r.notes ? ' ' + r.notes : '');
    if (r.asset) {
      $('#updateBannerText').textContent = `ReelMint v${r.latest} is available.`;
      $('#updateBanner').hidden = false;
      requestAnimationFrame(() => $('#updateBanner').classList.add('show'));
    }
  } else msg.textContent = r.message || 'Update check failed. Try again.';
}
async function runUpdateCheck() {
  if (updateBusy) return;
  updateBusy = true;
  const btn = $('#checkUpdates'); btn.disabled = true; btn.textContent = 'Checking…';
  $('#updateMsg').textContent = 'Checking GitHub for the latest ReelMint…';
  try { renderUpdate(await api.checkUpdates()); }
  catch (err) { renderUpdate({ status: 'error', message: 'Update check failed: ' + err.message }); }
  finally { updateBusy = false; btn.disabled = false; btn.textContent = 'Check for updates'; }
}
async function downloadAndRestart() {
  if (updateBusy || !pendingUpdate) return;
  updateBusy = true;
  const dl = $('#downloadUpdate'), bannerBtn = $('#bannerDownload');
  dl.disabled = true; bannerBtn.disabled = true;
  $('#updateProgress').hidden = false;
  $('#updateBar').style.width = '0%'; $('#updatePct').textContent = '0%';
  $('#updateMsg').textContent = `Downloading ReelMint v${pendingUpdate.latest}…`;
  try {
    await api.downloadUpdate();
    $('#updateMsg').textContent = 'Download complete. Restarting into the update…';
    const r = await api.installUpdate();
    if (r && r.message) { $('#updateMsg').textContent = r.message; toast(r.message); }
  } catch (err) {
    $('#updateMsg').textContent = /cancel/i.test(err.message)
      ? 'Update download cancelled.' : 'Update failed: ' + err.message;
  } finally {
    updateBusy = false; dl.disabled = false; bannerBtn.disabled = false;
    $('#updateProgress').hidden = true;
  }
}
$('#checkUpdates').addEventListener('click', runUpdateCheck);
$('#downloadUpdate').addEventListener('click', downloadAndRestart);
$('#bannerDownload').addEventListener('click', () => { openSettings(); downloadAndRestart(); });
$('#bannerLater').addEventListener('click', () => {
  $('#updateBanner').classList.remove('show');
  setTimeout(() => { $('#updateBanner').hidden = true; }, 220);
});
$('#updateCancel').addEventListener('click', () => api.cancelUpdate());
api.on('updates:progress', (p) => {
  $('#updateBar').style.width = p.pct + '%';
  $('#updatePct').textContent = p.total ? `${p.pct}% · ${fmtSize(p.received)} of ${fmtSize(p.total)}` : fmtSize(p.received);
});
api.on('updates:available', (r) => renderUpdate(r));
$('#openReleases').addEventListener('click', () => api.openExternal('https://github.com/Makerxm800/ReelMint/releases'));

// ---------- window controls / events ----------
$('#winMin').addEventListener('click', () => api.windowControl('minimize'));
$('#winMax').addEventListener('click', () => api.windowControl('maximize'));
$('#winClose').addEventListener('click', () => api.windowControl('close'));
api.on('hotkey-toggle-record', () => {
  if (recorder && recorder.state !== 'inactive') stopRecording();
  else { showView('record'); startRecording(); }
});
api.on('hotkey-failed', () => toast('Ctrl+Shift+R is taken by another app.'));
api.on('stop-and-close', () => { stopForClose = true; stopRecording(); });

// ---------- init ----------
(async () => {
  if (!api) { showError('#sourceError', 'Desktop bridge missing — please reinstall ReelMint.'); return; }
  try {
    const init = await Promise.race([
      api.getSettings(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('startup timed out')), 8000)),
    ]);
    settings = init.settings; platform = init.platform; saveFolder = init.saveFolder; version = init.version;
    exportFormat = settings.exportFormat;
    applyTheme(); syncSettingsUI(); syncFormatChips(); setRecUI('idle');
    loadMicDevices(); setTimeout(loadSources, 700);
  } catch (err) { showError('#sourceError', 'Startup problem: ' + err.message + ' — restart ReelMint.'); }
})();

// Smoke-proof hooks (used only by the packaged screenshot test).
window.__smoke = {
  setTheme: (t) => updateSettings({ theme: t }),
  showView,
  openSettings, closeSettings,
  setSetting: (k, v) => updateSettings({ [k]: v }),
  loadSample: (path, url) => openInEditor({ path, url, name: path.split(/[\\/]/).pop() }),
  seek:(t)=>{video.currentTime=t;video.pause();},
  editorReady: () => !!editorFile && video.duration > 0 && !$('#exportBtn').disabled,
};
})();

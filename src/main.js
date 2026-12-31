'use strict';
const { app, BrowserWindow, ipcMain, desktopCapturer, dialog, shell, Tray, Menu, globalShortcut, nativeImage, session } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const lib = require('./lib');
const exporter = require('./exporter');

if (process.env.REELMINT_USERDATA) app.setPath('userData', process.env.REELMINT_USERDATA);
const SMOKE = process.env.REELMINT_SMOKE === '1';
let win = null, tray = null, settings = null, pendingSourceId = null, recording = false;
let exportAbort = null, forceClose = false;
let lastUpdate = null, downloadedUpdate = null, updateAbort = null;
const consoleErrors = [];

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { settings = lib.mergeSettings(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))); }
  catch { settings = lib.mergeSettings(null); }
  return settings;
}
function saveSettings(next) {
  settings = lib.mergeSettings({ ...settings, ...next });
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  const tmp = settingsPath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, settingsPath());
  applyHotkey();
  return settings;
}
function saveFolder() {
  const dir = settings.saveFolder || path.join(app.getPath('videos'), 'ReelMint');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function applyHotkey() {
  try { globalShortcut.unregisterAll(); } catch {}
  if (settings.globalHotkey) {
    const ok = globalShortcut.register('Control+Shift+R', () => win && win.webContents.send('hotkey-toggle-record'));
    if (!ok && win) win.webContents.send('hotkey-failed');
  }
}
function ensureTray() {
  if (tray) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 18, height: 18 });
  tray = new Tray(icon);
  tray.setToolTip('ReelMint — recording');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show ReelMint', click: () => { win.show(); win.focus(); } },
    { label: 'Stop recording', click: () => win.webContents.send('hotkey-toggle-record') },
  ]));
  tray.on('click', () => { win.show(); win.focus(); });
}
function dropTray() { if (tray) { tray.destroy(); tray = null; } }

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 960, minHeight: 640,
    frame: false, show: false, backgroundColor: '#0d1512',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  win.on('maximize', () => win.webContents.send('window-state', { maximized: true }));
  win.on('unmaximize', () => win.webContents.send('window-state', { maximized: false }));
  win.on('close', async (e) => {
    if (recording && !forceClose) {
      e.preventDefault();
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning', buttons: ['Stop and save', 'Keep recording'], defaultId: 0, cancelId: 1,
        title: 'Recording in progress',
        message: 'Stop the recording and save it before closing?',
      });
      if (response === 0) { forceClose = true; win.webContents.send('stop-and-close'); }
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  loadSettings();
  // Display-media handler: return the source the user picked in our UI.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const source = sources.find((s) => s.id === pendingSourceId) || sources[0];
      if (!source) return callback({});
      const wantAudio = request.audioRequested && settings.systemAudio && process.platform !== 'darwin';
      callback(wantAudio ? { video: source, audio: 'loopback' } : { video: source });
    } catch { callback({}); }
  }, { useSystemPicker: false });
  createWindow();
  applyHotkey();
  if (settings.autoUpdateCheck && !SMOKE) {
    setTimeout(async () => {
      const r = await checkForUpdates().catch(() => null);
      if (r && r.status === 'update' && win && !win.isDestroyed()) win.webContents.send('updates:available', r);
    }, 4000);
  }
  if (SMOKE) runSmoke().catch((err) => { console.error('SMOKE FAIL', err); app.exit(1); });
});
app.on('window-all-closed', () => { dropTray(); if (process.platform !== 'darwin') app.quit(); });
app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch {} });

// ---------- IPC ----------
ipcMain.handle('settings:get', () => ({ settings, version: app.getVersion(), platform: process.platform, saveFolder: saveFolder() }));
ipcMain.handle('settings:set', (_e, next) => { const s = saveSettings(next || {}); return { settings: s, saveFolder: saveFolder() }; });

ipcMain.handle('sources:list', async () => {
  const sources = await Promise.race([
    desktopCapturer.getSources({
      types: ['screen', 'window'], thumbnailSize: { width: 360, height: 220 }, fetchWindowIcons: false,
    }),
    new Promise((resolve) => setTimeout(() => resolve([]), 6000)),
  ]);
  return sources
    .filter((s) => s.name && !/reelmint/i.test(s.name))
    .map((s) => ({ id: s.id, name: s.name, kind: s.id.startsWith('screen') ? 'screen' : 'window', thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL() }));
});
ipcMain.handle('record:prepare', (_e, sourceId) => { pendingSourceId = sourceId; return true; });
ipcMain.handle('record:state', (_e, isRecording) => {
  recording = !!isRecording;
  if (recording && settings.minimizeToTray) { ensureTray(); win.hide(); }
  if (!recording) { dropTray(); if (!win.isVisible()) win.show(); }
  return true;
});
ipcMain.handle('record:save', async (_e, arrayBuffer) => {
  const dir = saveFolder();
  let file = path.join(dir, lib.buildFilename(settings.filenamePattern, new Date(), 'webm'));
  for (let i = 2; fs.existsSync(file); i++) file = file.replace(/\.webm$/, `-${i}.webm`);
  fs.writeFileSync(file, Buffer.from(arrayBuffer));
  return { path: file, name: path.basename(file), url: pathToFileURL(file).href };
});

ipcMain.handle('library:list', () => {
  const dir = saveFolder();
  const exts = new Set(['.webm', '.mp4', '.mov', '.mkv', '.gif']);
  return fs.readdirSync(dir)
    .filter((f) => exts.has(path.extname(f).toLowerCase()))
    .map((f) => {
      const p = path.join(dir, f); const st = fs.statSync(p);
      return { path: p, name: f, size: st.size, mtime: st.mtimeMs, url: pathToFileURL(p).href };
    })
    .sort((a, b) => b.mtime - a.mtime);
});
ipcMain.handle('library:delete', async (_e, file) => {
  if (path.dirname(file) !== saveFolder()) throw new Error('Only files in the save folder can be deleted here.');
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1,
    title: 'Delete recording', message: `Delete "${path.basename(file)}"? This cannot be undone.`,
  });
  if (response !== 0) return false;
  fs.unlinkSync(file); return true;
});
ipcMain.handle('shell:show', (_e, file) => { shell.showItemInFolder(file); return true; });
ipcMain.handle('shell:open-external', (_e, url) => {
  if (!/^https:\/\/github\.com\/Makerxm800\/ReelMint/.test(url)) throw new Error('Blocked URL');
  return shell.openExternal(url);
});

ipcMain.handle('dialog:open-video', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Open a video to trim', properties: ['openFile'],
    filters: [{ name: 'Video', extensions: ['webm', 'mp4', 'mov', 'mkv', 'avi', 'm4v'] }],
  });
  if (canceled || !filePaths[0]) return null;
  return { path: filePaths[0], name: path.basename(filePaths[0]), url: pathToFileURL(filePaths[0]).href };
});
ipcMain.handle('dialog:save-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Choose save folder', properties: ['openDirectory', 'createDirectory'],
  });
  return canceled ? null : filePaths[0];
});

ipcMain.handle('export:run', async (e, opts) => {
  if (exportAbort) throw new Error('An export is already running.');
  exportAbort = new AbortController();
  const dir = saveFolder();
  const base = path.basename(opts.input).replace(/\.[^.]+$/, '');
  let output = path.join(dir, `${base}-trimmed.${opts.format}`);
  for (let i = 2; fs.existsSync(output); i++) output = path.join(dir, `${base}-trimmed-${i}.${opts.format}`);
  try {
    const result = await exporter.exportVideo({ ...opts, output }, {
      signal: exportAbort.signal,
      onProgress: (pct) => e.sender.send('export:progress', pct),
    });
    return { ...result, name: path.basename(output), url: pathToFileURL(output).href };
  } finally { exportAbort = null; }
});
ipcMain.handle('export:cancel', () => { if (exportAbort) exportAbort.abort(); return true; });
ipcMain.handle('video:probe', (_e, file) => exporter.probe(file));

// ---------- Updates: check -> download (progress/cancel) -> restart ----------
// Downloads only from github.com/Makerxm800/ReelMint releases (lib validates
// every URL again here). Nothing is executed until the user clicks install.
function portableExePath() {
  if (process.platform !== 'win32') return '';
  if (process.env.PORTABLE_EXECUTABLE_FILE) return process.env.PORTABLE_EXECUTABLE_FILE;
  if (process.env.PORTABLE_EXECUTABLE_DIR && process.env.PORTABLE_EXECUTABLE_APP_FILENAME) {
    return path.join(process.env.PORTABLE_EXECUTABLE_DIR, process.env.PORTABLE_EXECUTABLE_APP_FILENAME);
  }
  return '';
}
async function checkForUpdates() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`https://api.github.com/repos/${lib.UPDATE_REPO}/releases/latest`, {
      signal: ctrl.signal, headers: { 'User-Agent': 'ReelMint', Accept: 'application/vnd.github+json' },
    });
    if (res.status === 404) { lastUpdate = { status: 'none', message: 'No releases published yet.' }; return lastUpdate; }
    if (!res.ok) return { status: 'error', message: `GitHub answered ${res.status}. Try again later.` };
    const data = await res.json();
    lastUpdate = lib.evaluateUpdate(data, app.getVersion(), process.platform, process.arch,
      { portable: !!portableExePath() });
    return lastUpdate;
  } catch (err) {
    return { status: 'error', message: err.name === 'AbortError' ? 'Update check timed out.' : 'Could not reach GitHub. Check your connection.' };
  } finally { clearTimeout(timer); }
}
ipcMain.handle('updates:check', () => checkForUpdates());

ipcMain.handle('updates:download', async (e) => {
  if (updateAbort) throw new Error('An update download is already running.');
  if (!lastUpdate || lastUpdate.status !== 'update' || !lastUpdate.asset) {
    throw new Error('No update download is ready. Check for updates first.');
  }
  const asset = lastUpdate.asset;
  if (!lib.isTrustedReleaseUrl(asset.url)) throw new Error('Blocked download URL.');
  const dir = path.join(app.getPath('userData'), 'updates');
  fs.mkdirSync(dir, { recursive: true });
  const part = path.join(dir, asset.name + '.part');
  const dest = path.join(dir, asset.name);
  updateAbort = new AbortController();
  const timer = setTimeout(() => updateAbort.abort(), 10 * 60 * 1000);
  try {
    const res = await fetch(asset.url, { signal: updateAbort.signal, redirect: 'follow',
      headers: { 'User-Agent': 'ReelMint' } });
    if (!res.ok || !res.body) throw new Error(`Download failed (GitHub answered ${res.status}).`);
    const total = asset.size || Number(res.headers.get('content-length')) || 0;
    const out = fs.createWriteStream(part);
    let received = 0;
    try {
      for await (const chunk of res.body) {
        received += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        e.sender.send('updates:progress', { pct: total ? Math.min(100, Math.round(received / total * 100)) : 0, received, total });
      }
    } finally { out.end(); }
    await new Promise((r, rej) => { out.on('finish', r); out.on('error', rej); });
    if (asset.size && received !== asset.size) {
      fs.rmSync(part, { force: true });
      throw new Error(`Download size mismatch (${received} of ${asset.size} bytes). Try again.`);
    }
    fs.renameSync(part, dest);
    downloadedUpdate = { path: dest, name: asset.name, size: received, version: lastUpdate.latest };
    return downloadedUpdate;
  } catch (err) {
    fs.rmSync(part, { force: true });
    if (err.name === 'AbortError') throw new Error('Update download cancelled.');
    throw err;
  } finally { clearTimeout(timer); updateAbort = null; }
});
ipcMain.handle('updates:cancel', () => { if (updateAbort) updateAbort.abort(); return true; });

function quitSoon() { forceClose = true; recording = false; setTimeout(() => app.quit(), 600); }
ipcMain.handle('updates:install', async () => {
  if (!downloadedUpdate || !fs.existsSync(downloadedUpdate.path)) {
    throw new Error('Download the update first.');
  }
  const file = downloadedUpdate.path;
  if (process.platform === 'win32') {
    const portable = portableExePath();
    if (portable) {
      // Swap helper waits for this process, replaces the portable exe, relaunches.
      const script = path.join(app.getPath('temp'), 'reelmint-update-swap.cmd');
      fs.writeFileSync(script, lib.portableSwapScript({ downloaded: file, target: portable, pid: process.pid }));
      spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      quitSoon();
      return { action: 'portable-swap', message: 'Restarting into the new version…' };
    }
    // Silent reinstall + auto restart; wizard only as fallback on failure.
    const script = path.join(app.getPath('temp'), 'reelmint-update-setup.cmd');
    fs.writeFileSync(script, lib.silentSetupScript({ setup: file, appExe: process.execPath, pid: process.pid }));
    spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    quitSoon();
    return { action: 'setup-silent', message: 'Updating… ReelMint will close, install the new version, and restart itself.' };
  }
  if (process.platform === 'linux') {
    const current = process.env.APPIMAGE;
    if (!current || !fs.existsSync(current)) {
      await shell.openPath(file);
      return { action: 'opened', message: 'Downloaded. This copy is not running as an AppImage, so open the downloaded file to use the new version.' };
    }
    const staged = current + '.new';
    fs.copyFileSync(file, staged);
    fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, current);
    spawn(current, [], { detached: true, stdio: 'ignore' }).unref();
    quitSoon();
    return { action: 'appimage-swap', message: 'Restarting into the new version…' };
  }
  if (process.platform === 'darwin') {
    await shell.openPath(file);
    quitSoon();
    return { action: 'dmg', message: 'Disk image opened — drag ReelMint into Applications to finish updating. ReelMint will close now.' };
  }
  await shell.openPath(file);
  return { action: 'opened', message: 'Downloaded update opened.' };
});

ipcMain.handle('window:control', (_e, action) => {
  if (action === 'minimize') win.minimize();
  else if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (action === 'close') win.close();
  else if (action === 'force-close') { forceClose = true; recording = false; win.close(); }
  return win.isMaximized();
});

// ---------- Smoke proof (packaged screenshots + assertions) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function runSmoke() {
  const shotsDir = process.env.REELMINT_SHOTS;
  const sample = process.env.REELMINT_SAMPLE || '';
  fs.mkdirSync(shotsDir, { recursive: true });
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  await sleep(9000);
  const exec = (code) => win.webContents.executeJavaScript(code, true);
  const assert = async (name, code) => {
    const ok = await exec(code);
    console.log(`SMOKE ${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) throw new Error(`assertion failed: ${name}`);
  };
  await assert('desktop bridge present', `!!window.reelmint && document.body.dataset.desktop==='1'`);
  await assert('exactly one set of window controls', `document.querySelectorAll('.win-controls').length===1 && document.querySelectorAll('.win-controls button').length===3`);
  await assert('settings gear present, no settings tab', `!!document.querySelector('#gearBtn') && !document.body.textContent.includes('Settings tab')`);
  await assert('update check UI present', `!!document.querySelector('#checkUpdates') && !!document.querySelector('#setAutoUpdate') && !!document.querySelector('#updateBanner')`);
  await assert('every visible button is labelled', `[...document.querySelectorAll('button')].every(b => (b.textContent.trim() || b.getAttribute('aria-label') || b.title))`);
  await assert('buttons animate (transition set)', `getComputedStyle(document.querySelector('#recordBtn')).transitionDuration !== '0s'`);
  const shot = async (name) => {
    await sleep(450);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(shotsDir, name), img.toPNG());
    console.log('SMOKE SHOT', name, img.getSize());
  };
  await exec(`window.__smoke.setTheme('dark'); window.__smoke.showView('record')`);
  await sleep(2000); await shot('01-record-dark.png');
  await exec(`window.__smoke.setTheme('light')`);
  await sleep(2000); await shot('02-record-light.png');
  await exec(`window.__smoke.setTheme('dark'); window.__smoke.openSettings(); document.querySelector('#updatesSection').scrollIntoView()`);
  await sleep(900); await shot('03-settings-dark.png');
  // Toggle persistence: flip countdown via UI control, read back from disk.
  await exec(`window.__smoke.setSetting('countdown', 5)`);
  await sleep(500);
  const onDisk = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  console.log('SMOKE persisted countdown =', onDisk.countdown);
  if (onDisk.countdown !== 5) throw new Error('settings did not persist');
  await exec(`window.__smoke.setSetting('countdown', 3); window.__smoke.closeSettings()`);
  if (sample) {
    await exec(`window.__smoke.loadSample(${JSON.stringify(sample)}, ${JSON.stringify(pathToFileURL(sample).href)})`);
    await sleep(1200); await exec(`window.__smoke.seek(2.5)`); await sleep(700);
    await assert('editor loaded sample with duration', `window.__smoke.editorReady()`);
    await shot('04-editor-dark.png');
  }
  await exec(`window.__smoke.showView('library')`);
  await sleep(700); await shot('05-library-dark.png');
  if (consoleErrors.length) throw new Error('console errors: ' + consoleErrors.join(' | '));
  console.log('SMOKE PASS all, no console errors');
  app.exit(0);
}

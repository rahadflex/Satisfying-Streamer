const { app, BrowserWindow, ipcMain, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

let ffmpegPath = require('ffmpeg-static');
ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let ui = null, page = null, ff = null, blocker = null;
let running = false, stopping = false, testMode = false, cfgNow = null;
let lastChunk = 0, gotFirst = false, watchdog = null, restartTimer = null;

const DEFAULTS = { key: '', res: '720', fps: 30, bitrate: 4500, autostart: false };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings(s) { try { fs.writeFileSync(settingsFile(), JSON.stringify(s)); } catch {} }

function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  console.log(line);
  if (ui && !ui.isDestroyed()) ui.webContents.send('log', line);
}
function status(s) { if (ui && !ui.isDestroyed()) ui.webContents.send('status', s); }

function teardown() {
  clearInterval(watchdog);
  if (page && !page.isDestroyed()) page.destroy();
  page = null;
  if (ff) {
    const p = ff;
    ff = null;
    try { p.stdin.end(); } catch {}
    setTimeout(() => { try { p.kill(); } catch {} }, 1500);
  }
}

function scheduleRestart(reason) {
  if (!running || stopping) return;
  log(reason + ' - restarting in 5 seconds...');
  status('starting');
  teardown();
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    if (running && !stopping) startPipeline();
  }, 5000);
}

function finish() {
  running = false;
  stopping = false;
  clearTimeout(restartTimer);
  teardown();
  if (blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  status('idle');
}

function startPipeline() {
  const cfg = cfgNow;
  const [w, h] = cfg.res === '1080' ? [1920, 1080] : [1280, 720];
  const fps = Number(cfg.fps) || 30;
  const br = Number(cfg.bitrate) || 4500;
  gotFirst = false;
  lastChunk = Date.now();

  let outArgs;
  if (testMode) {
    const out = path.join(app.getPath('videos'), 'stream-test.mp4');
    outArgs = ['-t', '30', '-movflags', '+faststart', '-f', 'mp4', '-y', out];
    log('TEST: recording 30 seconds to ' + out);
  } else {
    outArgs = ['-f', 'flv', 'rtmp://a.rtmp.youtube.com/live2/' + cfg.key.trim()];
    log('Connecting to YouTube...');
  }

  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-i', 'pipe:0',
    '-vf', 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease,pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2,format=yuv420p',
    '-r', String(fps),
    '-c:v', 'libx264', '-preset', 'veryfast',
    '-b:v', br + 'k', '-maxrate', br + 'k', '-bufsize', (br * 2) + 'k',
    '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-af', 'aresample=async=1:first_pts=0',
    ...outArgs
  ];

  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  ff = proc;
  proc.stdin.on('error', () => {});
  proc.stderr.on('data', d => {
    const t = d.toString().trim();
    if (t) log('ffmpeg: ' + t.split('\n').slice(-2).join(' | '));
  });
  proc.on('error', e => log('Could not start ffmpeg: ' + e.message));
  proc.on('close', code => {
    if (ff !== proc) return;
    if (testMode) {
      log(code === 0 ? 'Test finished. Open the Videos folder and play stream-test.mp4' : 'Test failed (code ' + code + ').');
      finish();
    } else {
      scheduleRestart('Stream stopped (code ' + code + ')');
    }
  });

  page = new BrowserWindow({
    width: w, height: h, show: false, useContentSize: true,
    webPreferences: {
      offscreen: true,
      preload: path.join(__dirname, 'page-preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  page.webContents.setFrameRate(fps);
  page.webContents.on('render-process-gone', () => scheduleRestart('Page crashed'));
  page.loadFile(path.join(__dirname, 'harmonic_50_simulations.html'));
  page.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      if (page && !page.isDestroyed()) {
        page.webContents.send('start-capture', { fps, bps: br * 2000 });
      }
    }, 800);
  });

  clearInterval(watchdog);
  watchdog = setInterval(() => {
    if (running && !stopping && Date.now() - lastChunk > 25000) {
      scheduleRestart('No video data for 25 seconds');
    }
  }, 5000);
}

ipcMain.on('chunk', (e, data) => {
  if (!page || page.isDestroyed() || e.sender !== page.webContents || !ff) return;
  lastChunk = Date.now();
  if (!gotFirst) {
    gotFirst = true;
    status(testMode ? 'testing' : 'live');
    log(testMode ? 'Recording...' : 'Sending video to YouTube. Check YouTube Studio -> Live.');
  }
  if (ff.stdin.writable) ff.stdin.write(Buffer.from(data));
});
ipcMain.on('cap-log', (e, m) => {
  if (page && !page.isDestroyed() && e.sender === page.webContents) log('Page: ' + m);
});

ipcMain.handle('get-settings', () => loadSettings());
ipcMain.on('start', (e, cfg, test) => {
  if (running) return;
  if (!test && !String(cfg.key || '').trim()) { log('Please paste your YouTube stream key first.'); return; }
  saveSettings(cfg);
  cfgNow = cfg;
  testMode = !!test;
  running = true;
  stopping = false;
  blocker = powerSaveBlocker.start('prevent-app-suspension');
  status('starting');
  startPipeline();
});
ipcMain.on('stop', () => {
  if (!running) return;
  stopping = true;
  log('Stopped.');
  finish();
});

app.whenReady().then(() => {
  ui = new BrowserWindow({
    width: 560, height: 720, title: 'Satisfying Streamer', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'ui-preload.js'), contextIsolation: true }
  });
  ui.loadFile(path.join(__dirname, 'index.html'));
  ui.webContents.once('did-finish-load', () => {
    const s = loadSettings();
    if (s.autostart && s.key) {
      log('Auto-start is on.');
      setTimeout(() => ipcMain.emit('start', {}, s, false), 1500);
    }
  });
});
app.on('window-all-closed', () => app.quit());

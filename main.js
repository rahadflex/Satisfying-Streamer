const { app, BrowserWindow, ipcMain, powerSaveBlocker, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const yt = require('./youtube');

let ffmpegPath = require('ffmpeg-static');
ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const DEFAULT_PAGE = path.join(__dirname, 'harmonic_50_simulations.html');

let ui = null, page = null, ff = null, blocker = null;
let running = false, stopping = false, mode = 'live', cfgNow = null, job = null, liveInfo = null;
let lastChunk = 0, gotFirst = false, lastPreview = 0, downSince = 0, lastPct = -1;
let watchdog = null, restartTimer = null, endTimer = null, switchTimer = null, viewerTimer = null, chatTimer = null;
let playlist = [], playIdx = 0;

const DEFAULTS = {
  key: '', res: '720', fps: 30, bitrate: 4500, autostart: false, files: [], hours: 8, switchMin: 30,
  mode: 'manual', privacy: 'public', makePublic: true,
  postMsg: '👋 Welcome! Sit back, relax and enjoy. Like and subscribe if you enjoy it 💙',
  videoMinutes: 8, shortSeconds: 30, upload: true, uploadPrivacy: 'public',
  clientId: '', clientSecret: ''
};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) };
    if (s.file && !s.files.length) s.files = [s.file];
    return s;
  } catch { return { ...DEFAULTS }; }
}
function saveSettings(s) { try { const { meta, selectedFile, ...rest } = s; fs.writeFileSync(settingsFile(), JSON.stringify(rest)); } catch {} }

function send(channel, payload) { if (ui && !ui.isDestroyed()) ui.webContents.send(channel, payload); }
function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  console.log(line);
  send('log', line);
}
function status(s) { send('status', s); }
const parseTags = t => String(t || '').split(',').map(s => s.trim()).filter(Boolean);
function explain(e) {
  const m = (e && e.message) || String(e);
  if (/invalid_grant|Not logged in/i.test(m)) return 'YouTube login expired. Press "Log in to YouTube" again. (' + m + ')';
  if (/liveStreamingNotEnabled/i.test(m)) return 'Live streaming is not enabled on this channel yet. Enable it in YouTube Studio (it can take 24 hours). (' + m + ')';
  if (/quota/i.test(m)) return 'YouTube daily limit reached. Try again tomorrow. (' + m + ')';
  if (/insufficientPermissions|forbidden/i.test(m)) return 'YouTube refused this action. (' + m + ')';
  return m;
}

function currentFile() { return playlist.length ? playlist[playIdx % playlist.length] : DEFAULT_PAGE; }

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
  if (!downSince) downSince = Date.now();
  if (Date.now() - downSince > 120000) {
    log('Could not reconnect for 2 minutes. Giving up.');
    stopping = true;
    finish();
    return;
  }
  log(reason + ' - retrying in 5 seconds...');
  status('starting');
  teardown();
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => { if (running && !stopping) startPipeline(); }, 5000);
}

// Live: reconnect and carry on. File jobs: cancel (a half recording is no use).
function failOrRestart(reason) {
  if (mode === 'live') return scheduleRestart(reason);
  if (!running || stopping) return;
  log(reason + ' - recording cancelled.');
  stopping = true;
  finish();
}

function switchPage() {
  if (!running || stopping || mode !== 'live' || playlist.length < 2) return;
  playIdx = (playIdx + 1) % playlist.length;
  log('Switching to: ' + path.basename(currentFile()));
  status('starting');
  teardown();
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => { if (running && !stopping) startPipeline(); }, 2500);
}

async function endLiveOnYouTube(info, makePublic) {
  log('Ending the live on YouTube...');
  try {
    await yt.endLive(info.broadcastId, makePublic);
    log('Live ended' + (makePublic ? ' and the recording is set to public.' : '.'));
  } catch (e) { log('Ending the live: ' + explain(e)); }
}

function finish() {
  const info = liveInfo;
  liveInfo = null;
  running = false;
  stopping = false;
  downSince = 0;
  clearTimeout(restartTimer);
  clearTimeout(endTimer);
  clearInterval(switchTimer);
  clearInterval(viewerTimer);
  clearTimeout(chatTimer);
  teardown();
  if (blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  send('timer', null);
  send('preview', '');
  status('idle');
  if (info && cfgNow) endLiveOnYouTube(info, !!cfgNow.makePublic);
}

async function grabThumb() {
  if (!page || page.isDestroyed()) return null;
  const img = await page.webContents.capturePage();
  const s = img.getSize();
  const out = s.width >= s.height ? img.resize({ width: 1280, height: 720 }) : img;
  return out.toJPEG(90);
}

function startLiveInfo() {
  const info = liveInfo;
  if (!info) return;
  const tickViewers = async () => {
    if (liveInfo !== info) return;
    try { send('viewers', await yt.getStats(info.broadcastId)); } catch (e) { log('Viewer count: ' + explain(e)); }
  };
  tickViewers();
  viewerTimer = setInterval(tickViewers, 60000);

  let token = null;
  const pollChat = async () => {
    if (liveInfo !== info || !info.chatId) return;
    let wait = 60000;
    try {
      const r = await yt.listChat(info.chatId, token);
      token = r.nextPageToken;
      (r.items || []).forEach(m => {
        const text = (m.snippet && (m.snippet.displayMessage || '')) || '';
        if (text) send('chat', { author: (m.authorDetails && m.authorDetails.displayName) || '?', text });
      });
      wait = Math.max(25000, Number(r.pollingIntervalMillis) || 0);
    } catch (e) { log('Chat: ' + explain(e)); }
    chatTimer = setTimeout(pollChat, wait);
  };
  chatTimer = setTimeout(pollChat, 20000);

  const msg = String((cfgNow && cfgNow.postMsg) || '').trim();
  if (msg && info.chatId) {
    setTimeout(async () => {
      for (let i = 0; i < 4; i++) {
        if (liveInfo !== info) return;
        try {
          await yt.sendChat(info.chatId, msg);
          log('Posted your welcome message in the chat. Pin it in YouTube Studio if you like.');
          return;
        } catch (err) {
          if (i === 3) log('Could not post the chat message: ' + explain(err));
          else await new Promise(r => setTimeout(r, 20000));
        }
      }
    }, 30000);
  }

  setTimeout(async () => {
    if (liveInfo !== info) return;
    try {
      const jpg = await grabThumb();
      if (jpg) { await yt.setThumbnail(info.broadcastId, jpg); log('Thumbnail set from a screenshot of the stream.'); }
    } catch (err) { log('Thumbnail: ' + explain(err)); }
  }, 20000);
}

async function uploadJob(j) {
  status('uploading');
  log('Uploading to YouTube...');
  lastPct = -1;
  try {
    let title = String(j.meta.title || 'Satisfying video').trim();
    let desc = String(j.meta.desc || '').trim();
    if (j.kind === 'short') {
      title = title.replace(/\s*#shorts\b/ig, '').trim().slice(0, 91) + ' #Shorts';
      if (!/#shorts/i.test(desc)) desc += '\n\n#Shorts';
    }
    const res = await yt.uploadVideo(j.outPath, {
      title, description: desc, tags: parseTags(j.meta.tags), privacy: j.privacy,
      onProgress: p => { const pct = Math.floor(p * 100); if (pct !== lastPct) { lastPct = pct; send('upload-progress', pct); } }
    });
    const got = res.status && res.status.privacyStatus;
    log('Uploaded: https://youtu.be/' + res.id + (got ? ' (privacy: ' + got + ')' : ''));
    if (got && got !== j.privacy) log('YouTube set the video to "' + got + '". New apps start private until Google reviews them. Change it to public in YouTube Studio.');
    if (j.thumb && j.kind === 'video') {
      try { await yt.setThumbnail(res.id, j.thumb); log('Thumbnail set.'); } catch (e) { log('Thumbnail: ' + explain(e)); }
    }
  } catch (e) {
    log('Upload failed: ' + explain(e) + ' The file is still saved at ' + j.outPath);
  }
  send('upload-progress', null);
  status('idle');
}

function fileJobEnded(code) {
  const j = job;
  const ok = code === 0 && fs.existsSync(j.outPath);
  log(ok ? 'Video saved: ' + j.outPath : 'Recording failed (code ' + code + ').');
  finish();
  if (ok && j.upload) uploadJob(j);
}

function startPipeline() {
  const { w, h, fps, br, outArgs } = job;
  gotFirst = false;
  lastChunk = Date.now();
  log(mode === 'live' ? 'Connecting to YouTube...' : 'Recording to ' + job.outPath);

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
    if (mode === 'live') scheduleRestart('Stream stopped (code ' + code + ')');
    else fileJobEnded(code);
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
  page.webContents.on('render-process-gone', () => failOrRestart('Page crashed'));
  page.webContents.on('paint', (e, dirty, image) => {
    const now = Date.now();
    if (now - lastPreview < 1000) return;
    lastPreview = now;
    try { send('preview', image.resize({ width: 320 }).toDataURL()); } catch {}
  });

  const file = currentFile();
  log('Page: ' + file);
  send('now-playing', path.basename(file));
  page.loadFile(file);
  page.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      if (page && !page.isDestroyed()) page.webContents.send('start-capture', { fps, bps: br * 2000 });
    }, 800);
  });

  clearInterval(watchdog);
  watchdog = setInterval(() => {
    if (running && !stopping && Date.now() - lastChunk > 25000) failOrRestart('No video data for 25 seconds');
  }, 5000);
}

ipcMain.on('chunk', (e, data) => {
  if (!page || page.isDestroyed() || e.sender !== page.webContents || !ff) return;
  lastChunk = Date.now();
  if (!gotFirst) {
    gotFirst = true;
    downSince = 0;
    status(mode === 'live' ? 'live' : 'recording');
    log(mode === 'live' ? 'Sending video to YouTube.' : 'Recording...');
    if (mode === 'live' && liveInfo && !liveInfo.started) { liveInfo.started = true; startLiveInfo(); }
    if (mode === 'video') {
      const j = job;
      setTimeout(async () => { try { if (job === j) j.thumb = await grabThumb(); } catch {} }, 10000);
    }
  }
  if (ff.stdin.writable) ff.stdin.write(Buffer.from(data));
});
ipcMain.on('cap-log', (e, m) => {
  if (page && !page.isDestroyed() && e.sender === page.webContents) log('Page: ' + m);
});

ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('pick-files', async () => {
  const r = await dialog.showOpenDialog(ui, {
    filters: [{ name: 'Web page', extensions: ['html', 'htm'] }],
    properties: ['openFile', 'multiSelections']
  });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.on('open-studio', () => shell.openExternal('https://studio.youtube.com'));

ipcMain.handle('yt-status', async (e, id, secret) => {
  yt.setCreds(id, secret);
  if (!yt.isLoggedIn()) return { loggedIn: false };
  try { return { loggedIn: true, name: await yt.channelName() }; }
  catch (err) { return { loggedIn: false, error: explain(err) }; }
});
ipcMain.handle('yt-login', async (e, id, secret) => {
  try {
    yt.setCreds(id, secret);
    await yt.login();
    return { ok: true, name: await yt.channelName() };
  } catch (err) { return { ok: false, error: explain(err) }; }
});
ipcMain.handle('yt-logout', () => { yt.logout(); return true; });
ipcMain.handle('chat-send', async (e, text) => {
  if (!liveInfo || !liveInfo.chatId) return { ok: false, error: 'Not live right now.' };
  try { await yt.sendChat(liveInfo.chatId, String(text || '')); return { ok: true }; }
  catch (err) { return { ok: false, error: explain(err) }; }
});

ipcMain.on('start', async (e, cfg, kind) => {
  if (running) return;
  kind = kind || 'live';
  const isFile = kind !== 'live';
  yt.setCreds(cfg.clientId, cfg.clientSecret);

  // ---- checks ----
  let secs = 0;
  if (kind === 'live') {
    if (cfg.mode === 'auto' && !yt.isLoggedIn()) { log('Log in to YouTube first (section 2), or choose "Manual stream key".'); return; }
    if (cfg.mode !== 'auto' && !String(cfg.key || '').trim()) { log('Please paste your YouTube stream key first (or log in and choose Automatic).'); return; }
    if (!(Number(cfg.hours) > 0)) { log('Please enter how many hours to stream.'); return; }
  } else if (kind === 'test') {
    secs = 30;
  } else {
    secs = Math.round(kind === 'video' ? Number(cfg.videoMinutes) * 60 : Number(cfg.shortSeconds));
    if (!(secs > 0)) { log('Please enter the length first.'); return; }
    if (kind === 'short' && secs > 180) { log('Shorts can be at most 3 minutes (180 seconds).'); return; }
    if (cfg.upload && !yt.isLoggedIn()) { log('Log in to YouTube first (section 2), or untick "Upload when finished".'); return; }
  }

  // ---- which page(s) ----
  const exists = f => f && fs.existsSync(f);
  if (isFile) playlist = [exists(cfg.selectedFile) ? cfg.selectedFile : (cfg.files || []).find(exists)].filter(Boolean);
  else playlist = (cfg.files || []).filter(exists);
  if ((cfg.files || []).length && !playlist.length) log('Chosen files not found - using the built-in page.');
  playIdx = 0;

  saveSettings(cfg);
  cfgNow = cfg;
  mode = kind;
  running = true;
  stopping = false;
  downSince = 0;
  blocker = powerSaveBlocker.start('prevent-app-suspension');
  status('starting');

  // ---- job settings ----
  let w = 1280, h = 720, br = 4500, outArgs;
  if (kind === 'live') {
    [w, h] = cfg.res === '1080' ? [1920, 1080] : [1280, 720];
    br = Number(cfg.bitrate) || 4500;
  } else if (kind === 'video') { w = 1920; h = 1080; br = 8000; }
  else if (kind === 'short') { w = 1080; h = 1920; br = 6000; }
  let outPath = '';
  if (isFile) {
    const dir = kind === 'test' ? app.getPath('videos') : path.join(app.getPath('videos'), 'Satisfying Streamer');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    outPath = path.join(dir, kind === 'test' ? 'stream-test.mp4' : kind + '-' + stamp + '.mp4');
    outArgs = ['-t', String(secs), '-movflags', '+faststart', '-f', 'mp4', '-y', outPath];
  }
  job = {
    kind, w, h, fps: 30, br, outArgs, outPath, thumb: null,
    upload: kind === 'video' || kind === 'short' ? !!cfg.upload : false,
    privacy: cfg.uploadPrivacy || 'public',
    meta: (cfg.meta && cfg.meta[kind]) || {}
  };

  // ---- live: create the broadcast (or use the typed key) ----
  if (kind === 'live') {
    if (cfg.mode === 'auto') {
      log('Creating the live on YouTube...');
      try {
        const m = (cfg.meta && cfg.meta.live) || {};
        const live = await yt.createLive({ title: m.title, description: m.desc, tags: parseTags(m.tags), privacy: cfg.privacy });
        if (!running) { yt.endLive(live.broadcastId, false).catch(() => {}); return; }
        liveInfo = live;
        job.outArgs = ['-f', 'flv', live.rtmp];
        (live.warnings || []).forEach(wm => log(wm));
        log('Live created (' + cfg.privacy + '): https://www.youtube.com/watch?v=' + live.broadcastId);
      } catch (err) {
        log('Could not create the live: ' + explain(err));
        finish();
        return;
      }
    } else {
      job.outArgs = ['-f', 'flv', 'rtmp://a.rtmp.youtube.com/live2/' + cfg.key.trim()];
    }
    const hours = Number(cfg.hours);
    const ms = hours * 3600000;
    send('timer', Date.now() + ms);
    log('Will stream for ' + hours + ' hour(s), then stop automatically.');
    endTimer = setTimeout(() => {
      log('Time is up. Ending the live stream.');
      stopping = true;
      finish();
    }, ms);
    const every = Number(cfg.switchMin) || 30;
    if (playlist.length > 1) {
      log('Playlist: ' + playlist.length + ' pages, switching every ' + every + ' minute(s).');
      switchTimer = setInterval(switchPage, every * 60000);
    }
  } else {
    send('timer', Date.now() + secs * 1000);
    log(kind === 'test' ? 'TEST: recording 30 seconds.' : 'Recording a ' + (kind === 'short' ? 'Short' : 'video') + ' of ' + secs + ' seconds (real time).');
  }
  startPipeline();
});

ipcMain.on('stop', () => {
  if (!running) return;
  stopping = true;
  log('Stopped.');
  finish();
});

app.whenReady().then(() => {
  yt.loadTokens();
  ui = new BrowserWindow({
    width: 640, height: 940, title: 'Satisfying Streamer', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'ui-preload.js'), contextIsolation: true }
  });
  ui.loadFile(path.join(__dirname, 'index.html'));
  ui.webContents.once('did-finish-load', () => {
    const s = loadSettings();
    if (s.autostart && (s.key || s.mode === 'auto')) {
      log('Auto-start is on.');
      setTimeout(() => ipcMain.emit('start', {}, { ...s, meta: {} }, 'live'), 1500);
    }
  });
});
app.on('window-all-closed', () => app.quit());

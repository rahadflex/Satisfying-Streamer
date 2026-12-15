const { app, BrowserWindow, ipcMain, powerSaveBlocker, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const yt = require('./youtube');
const { Pipeline } = require('./pipeline');
const { Commentator } = require('./commentary');
const eleven = require('./eleven');
const voices = require('./voices');

let ffmpegPath = require('ffmpeg-static');
ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const DEFAULT_PAGE = path.join(__dirname, 'harmonic_50_simulations.html');
const AUDIO_BYTES_PER_SEC = 48000 * 2 * 2;

let ui = null, page = null, pl = null, blocker = null;
let running = false, stopping = false, mode = 'live', cfgNow = null, job = null, liveInfo = null;
let latestImage = null, latestBuf = null, frameDirty = false, lastSize = null, firstPaint = false;
let downSince = 0, lastPct = -1, wdFrames = -1, wdStale = 0;
let firstPaintTimer = null, previewTimer = null, watchdog = null, restartTimer = null;
let endTimer = null, switchTimer = null, viewerTimer = null, chatTimer = null, clickTimer = null;
let playlist = [], playIdx = 0;
let commentator = null;
const voiceCache = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const DEFAULTS = {
  key: '', res: '720', fps: 30, bitrate: 4500, autostart: false, files: [], hours: 8, switchMin: 30,
  clickPage: true, clickDelay: 0.5,
  mode: 'manual', privacy: 'public', makePublic: true,
  postMsg: '👋 Welcome! Sit back, relax and enjoy. Like and subscribe if you enjoy it 💙',
  videoMinutes: 8, shortSeconds: 30, upload: true, uploadPrivacy: 'public',
  clientId: '', clientSecret: '',
  commentary: { enabled: false, engine: 'windows', windowsVoice: '', speed: 'normal', piperExe: '', piperModel: '', apiKey: '', voiceId: '', model: 'eleven_flash_v2_5', volume: 100, duck: 35, minGap: 6, maxPerMin: 4, maxChars: 60000, rules: [] }
};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    const s = { ...DEFAULTS, ...raw };
    if (s.file && !s.files.length) s.files = [s.file];
    const sc = raw.commentary || {};
    s.commentary = { ...DEFAULTS.commentary, ...sc };
    if (!sc.engine) s.commentary.engine = sc.apiKey ? 'eleven' : 'windows';   // settings saved before engines existed
    return s;
  } catch { return { ...DEFAULTS, commentary: { ...DEFAULTS.commentary } }; }
}
function saveSettings(s) { try { const { meta, selectedFile, ...rest } = s; fs.writeFileSync(settingsFile(), JSON.stringify(rest)); } catch {} }

const logPath = () => path.join(app.getPath('userData'), 'streamer.log');
function send(channel, payload) { if (ui && !ui.isDestroyed()) ui.webContents.send(channel, payload); }
function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  console.log(line);
  try { fs.appendFileSync(logPath(), line + '\n'); } catch {}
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

/* ---------------- page (what viewers see) ---------------- */
function getFrame() {
  if (!latestImage) return null;
  if (frameDirty) { latestBuf = latestImage.toBitmap(); frameDirty = false; }
  return latestBuf;
}

function destroyPage() {
  clearInterval(previewTimer);
  clearTimeout(firstPaintTimer);
  clearTimeout(clickTimer);
  if (page && !page.isDestroyed()) page.destroy();
  page = null;
  latestImage = null; latestBuf = null; frameDirty = false; firstPaint = false;
}

function onPageLoaded() {
  if (!page || page.isDestroyed()) return;
  if (commentator) commentator.reset();
  page.webContents.send('unlock');
  clearTimeout(clickTimer);
  if (cfgNow && cfgNow.clickPage !== false) {
    clickTimer = setTimeout(() => {
      if (!page || page.isDestroyed()) return;
      const x = Math.round(job.w / 2), y = Math.round(job.h / 2);
      try {
        page.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        page.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        page.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      } catch {}
    }, Math.max(0, Number(cfgNow.clickDelay) || 0) * 1000);
  }
}

function createPage() {
  const { w, h, fps } = job;
  page = new BrowserWindow({
    width: w, height: h, show: false, useContentSize: true,
    webPreferences: {
      offscreen: true,
      preload: path.join(__dirname, 'page-preload.js'),
      contextIsolation: false, nodeIntegration: false, sandbox: false, backgroundThrottling: false
    }
  });
  page.webContents.setFrameRate(fps);
  page.webContents.on('render-process-gone', () => failOrRestart('Page crashed'));
  page.webContents.on('did-finish-load', onPageLoaded);
  page.webContents.on('did-fail-load', (e, code, desc) => log('Page failed to load: ' + desc));
  page.webContents.on('paint', (e, dirty, image) => {
    latestImage = image;
    frameDirty = true;
    if (!firstPaint) {
      firstPaint = true;
      clearTimeout(firstPaintTimer);
      lastSize = image.getSize();
      log('First picture from the page (' + lastSize.width + 'x' + lastSize.height + ').');
      if (running && !stopping) startPipeline();
    }
  });
  const file = currentFile();
  log('Page: ' + file);
  send('now-playing', path.basename(file));
  page.loadFile(file);
  firstPaintTimer = setTimeout(() => failOrRestart('The page did not draw anything within 20 seconds'), 20000);
  previewTimer = setInterval(() => {
    if (!latestImage) return;
    try { send('preview', latestImage.resize({ width: 320 }).toDataURL()); } catch {}
  }, 2000);
}

/* ---------------- encoder pipeline (sends to YouTube / file) ---------------- */
function startPipeline() {
  if (!lastSize || pl) return;
  const p = new Pipeline({
    ffmpegPath, srcW: lastSize.width, srcH: lastSize.height,
    outW: job.w, outH: job.h, fps: job.fps, bitrate: job.br,
    liveLike: mode === 'live' || mode === 'check', outArgs: job.outArgs,
    duck: (cfgNow.commentary && cfgNow.commentary.duck !== undefined && cfgNow.commentary.duck !== null && !isNaN(cfgNow.commentary.duck) ? Number(cfgNow.commentary.duck) : 35) / 100,
    voiceGain: ((cfgNow.commentary && Number(cfgNow.commentary.volume)) || 100) / 100,
    getFrame, onLog: log,
    onClose: code => { if (pl !== p) return; handlePipelineClosed(code); }
  });
  pl = p;
  log(mode === 'live' ? 'Connecting to YouTube...' : job.outPath ? 'Recording to ' + job.outPath : 'Checking setup...');
  p.start();
  wdFrames = -1; wdStale = 0;
  setTimeout(() => { if (pl === p && !p.closed && p.stats.frames > 0) markRunning(); }, 3000);
}

function markRunning() {
  downSince = 0;
  status(mode === 'live' ? 'live' : mode === 'check' ? 'checking' : 'recording');
  if (mode === 'live') {
    log('Sending video to YouTube.');
    if (liveInfo && !liveInfo.started) { liveInfo.started = true; startLiveInfo(); }
  } else if (mode === 'video') {
    const j = job;
    setTimeout(() => { if (job === j) { try { j.thumb = grabThumb(); } catch {} } }, 10000);
  }
}

function stopPipeline() {
  const p = pl;
  pl = null;
  clearInterval(watchdog);
  if (p) p.stop();
}

function handlePipelineClosed(code) {
  if (mode === 'live') scheduleRestart('Stream stopped (ffmpeg code ' + code + ')');
  else fileJobEnded(code);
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
  stopPipeline(); // the page keeps running, only the connection restarts
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => { if (running && !stopping) startPipeline(); }, 5000);
}

// Live: reconnect and carry on. File jobs: cancel (a half recording is no use).
function failOrRestart(reason) {
  if (!running || stopping) return;
  if (mode === 'live') return scheduleRestart(reason);
  log(reason + ' - recording cancelled.');
  stopping = true;
  finish();
}

// Playlist: just load the next page. The stream stays connected, so viewers see no break.
function switchPage() {
  if (!running || stopping || mode !== 'live' || playlist.length < 2 || !page) return;
  playIdx = (playIdx + 1) % playlist.length;
  const file = currentFile();
  log('Switching to: ' + path.basename(file));
  send('now-playing', path.basename(file));
  page.loadFile(file);
}

function grabThumb() {
  if (!latestImage) return null;
  const s = latestImage.getSize();
  const img = s.width >= s.height ? latestImage.resize({ width: 1280, height: 720 }) : latestImage;
  return img.toJPEG(90);
}

/* ---------------- ending ---------------- */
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
  stopCommentary();
  stopPipeline();
  destroyPage();
  if (blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  send('timer', null);
  send('preview', '');
  status('idle');
  if (info && cfgNow) endLiveOnYouTube(info, !!cfgNow.makePublic);
}

/* ---------------- YouTube extras while live ---------------- */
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
      const jpg = grabThumb();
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
  const st = pl ? pl.stats : { frames: 0, dropped: 0, audioReal: 0, audioPad: 0 };
  if (j.kind === 'check') {
    const realSec = (st.audioReal / AUDIO_BYTES_PER_SEC).toFixed(1);
    log('Check numbers: ' + st.frames + ' frames sent (' + st.dropped + ' skipped because ffmpeg was too slow), page sound captured for ' + realSec + ' s.');
    if (code !== 0) log('❌ Check failed (ffmpeg code ' + code + '). Read the lines above.');
    else if (st.frames < 6 * j.fps * 0.8) log('⚠ Check finished, but the page sent too few frames. Try 720p / 30 fps, or a lighter page.');
    else if (st.audioReal < AUDIO_BYTES_PER_SEC * 0.3) log('⚠ Video works, but the page made no sound. If it should have sound, raise "Click delay" or turn on "Click the page once".');
    else log('✅ Check passed: picture and sound both work. You can Go Live.');
    if (cfgNow && cfgNow.commentary && cfgNow.commentary.enabled) {
      const vs = (st.voiceFrames / 48000).toFixed(1);
      log(st.voiceFrames > 24000 ? '🎙 Voice commentary mixed in for ' + vs + ' s.' : '⚠ Commentary is on, but no voice was mixed in. Check the API key and voice (see the lines above).');
    }
    finish();
    return;
  }
  const ok = code === 0 && fs.existsSync(j.outPath);
  log(ok ? 'Video saved: ' + j.outPath : 'Recording failed (code ' + code + ').');
  finish();
  if (ok && j.upload) uploadJob(j);
}

/* ---------------- voice commentary ---------------- */
function startCommentary(cfg, kind) {
  const c = cfg.commentary;
  if (!c || !c.enabled) return;
  const engine = c.engine || 'eleven';
  if (engine === 'eleven' && (!c.apiKey || !c.voiceId)) { log('Commentary is on, but the ElevenLabs API key or voice is missing - skipping it.'); return; }
  if (engine === 'piper' && (!fs.existsSync(c.piperExe || '') || !fs.existsSync(c.piperModel || ''))) { log('Commentary is on, but piper.exe or the Piper voice file is missing - skipping it.'); return; }
  if (!(c.rules || []).length && kind !== 'test' && kind !== 'check') log('Commentary is on, but there are no rules yet - add some in section 6.');
  commentator = new Commentator({
    rules: c.rules || [], minGap: Number(c.minGap) || 6, maxPerMin: Number(c.maxPerMin) || 4, maxChars: Number(c.maxChars) || 60000,
    getReadings: readPage, speak: text => speakLine(c, text), onLog: m => log('Commentary: ' + m)
  });
  commentator.start();
  log('Commentary on: ' + (engine === 'windows' ? 'Windows voice' : engine === 'piper' ? 'Piper' : 'ElevenLabs') + ', ' + (c.rules || []).length + ' rules.');
  if (kind === 'test' || kind === 'check') setTimeout(() => { if (commentator) commentator.say('Commentary check. The voice is working.'); }, 2500);
}

function stopCommentary() {
  if (!commentator) return;
  log('Commentary used ' + commentator.chars + ' characters this run.');
  commentator.stop();
  commentator = null;
}

async function readPage() {
  if (!page || page.isDestroyed() || !commentator) return [];
  try { return await page.webContents.executeJavaScript(commentator.readerScript(), true); } catch { return []; }
}

function synthesize(c, text) {
  if (c.engine === 'windows') return voices.windowsTts({ ffmpegPath, text, voice: c.windowsVoice, speed: c.speed });
  if (c.engine === 'piper') return voices.piperTts({ ffmpegPath, piperExe: c.piperExe, model: c.piperModel, text, speed: c.speed });
  return eleven.tts({ apiKey: c.apiKey, voiceId: c.voiceId, model: c.model, text });
}
const voiceKey = c => c.engine === 'windows' ? 'win|' + c.windowsVoice + '|' + c.speed
  : c.engine === 'piper' ? 'piper|' + c.piperModel + '|' + c.speed : 'el|' + c.voiceId + '|' + c.model;

async function speakLine(c, text) {
  const key = voiceKey(c) + '|' + text;
  let samples = voiceCache.get(key);
  let billed = 0;                                   // repeated lines come from memory; free engines never bill
  if (!samples) {
    samples = await synthesize(c, text);
    if (c.engine === 'eleven') billed = text.length;
    voiceCache.set(key, samples);
    if (voiceCache.size > 150) voiceCache.delete(voiceCache.keys().next().value);
  }
  if (!pl) throw new Error('the stream is not running right now');
  pl.speak(samples);
  log('Says: ' + text);
  const t0 = Date.now();
  while (pl && pl.voiceRemainingFrames() > 0 && Date.now() - t0 < samples.length / 96000 * 1000 + 3000) await sleep(100);
  return billed;
}

/* ---------------- messages from the window ---------------- */
ipcMain.on('audio', (e, ab) => {
  if (!page || page.isDestroyed() || e.sender !== page.webContents || !pl) return;
  pl.pushAudio(Buffer.from(ab));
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
ipcMain.handle('eleven-voices', async (e, apiKey) => {
  try { return { ok: true, voices: await eleven.listVoices(String(apiKey || '').trim()) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('voice-test', async (e, c) => {
  try {
    const s = await synthesize({ ...c, apiKey: String(c.apiKey || '').trim() }, 'Hello! This is your commentary voice.');
    return { ok: true, wav: eleven.toWavBase64(s), seconds: +(s.length / 96000).toFixed(1) };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('windows-voices', async () => {
  try { return { ok: true, voices: await voices.windowsVoices() }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('pick-file', async (e, name, exts) => {
  const r = await dialog.showOpenDialog(ui, { filters: [{ name, extensions: exts }], properties: ['openFile'] });
  return r.canceled ? '' : r.filePaths[0];
});
ipcMain.on('show-log', () => shell.showItemInFolder(logPath()));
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
  } else if (kind === 'check') {
    secs = 6;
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
  if (kind === 'live' || kind === 'check') {
    [w, h] = cfg.res === '1080' ? [1920, 1080] : [1280, 720];
    br = Number(cfg.bitrate) || 4500;
  } else if (kind === 'video') { w = 1920; h = 1080; br = 8000; }
  else if (kind === 'short') { w = 1080; h = 1920; br = 6000; }
  let outPath = '';
  if (kind === 'check') {
    outArgs = ['-t', '6', '-f', 'null', '-'];
  } else if (isFile) {
    const dir = kind === 'test' ? app.getPath('videos') : path.join(app.getPath('videos'), 'Satisfying Streamer');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    outPath = path.join(dir, kind === 'test' ? 'stream-test.mp4' : kind + '-' + stamp + '.mp4');
    outArgs = ['-t', String(secs), '-movflags', '+faststart', '-f', 'mp4', '-y', outPath];
  }
  job = {
    kind, w, h, fps: (kind === 'live' || kind === 'check') ? (Number(cfg.fps) || 30) : 30, br, outArgs, outPath, thumb: null,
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
        job.outArgs = ['-flvflags', 'no_duration_filesize', '-f', 'flv', live.rtmp];
        (live.warnings || []).forEach(wm => log(wm));
        log('Live created (' + cfg.privacy + '): https://www.youtube.com/watch?v=' + live.broadcastId);
      } catch (err) {
        log('Could not create the live: ' + explain(err));
        finish();
        return;
      }
    } else {
      job.outArgs = ['-flvflags', 'no_duration_filesize', '-f', 'flv', 'rtmp://a.rtmp.youtube.com/live2/' + cfg.key.trim()];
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
      log('Playlist: ' + playlist.length + ' pages, switching every ' + every + ' minute(s) with no break in the stream.');
      switchTimer = setInterval(switchPage, every * 60000);
    }
    clearInterval(watchdog);
    watchdog = setInterval(() => {
      if (!running || stopping || !pl) return;
      if (pl.stats.frames === wdFrames) wdStale++; else { wdStale = 0; wdFrames = pl.stats.frames; }
      if (wdStale >= 5) { wdStale = 0; failOrRestart('No video data for 25 seconds'); }
    }, 5000);
  } else {
    send('timer', Date.now() + secs * 1000);
    log(kind === 'check' ? 'CHECK: capturing 6 seconds to test the page, picture, sound and ffmpeg.'
      : kind === 'test' ? 'TEST: recording 30 seconds.'
      : 'Recording a ' + (kind === 'short' ? 'Short' : 'video') + ' of ' + secs + ' seconds (real time).');
  }
  startCommentary(cfg, kind);
  createPage();
});

ipcMain.on('stop', () => {
  if (!running) return;
  stopping = true;
  log('Stopped.');
  finish();
});

app.whenReady().then(() => {
  yt.loadTokens();
  try { if (fs.existsSync(logPath()) && fs.statSync(logPath()).size > 2000000) fs.unlinkSync(logPath()); } catch {}
  ui = new BrowserWindow({
    width: 640, height: 940, title: 'Satisfying Streamer', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'ui-preload.js'), contextIsolation: true }
  });
  ui.loadFile(path.join(__dirname, 'index.html'));
  ui.webContents.once('did-finish-load', () => {
    log('Started. Electron ' + process.versions.electron + ', Chromium ' + process.versions.chrome + '. Log file: ' + logPath());
    try {
      const r = spawnSync(ffmpegPath, ['-version'], { timeout: 8000, windowsHide: true });
      log('ffmpeg: ' + (r.stdout && r.stdout.length ? r.stdout.toString().split('\n')[0] : 'CANNOT RUN (' + ((r.error && r.error.message) || 'blocked?') + ') at ' + ffmpegPath));
    } catch (err) { log('ffmpeg check failed: ' + err.message); }
    const s = loadSettings();
    if (s.autostart && (s.key || s.mode === 'auto')) {
      log('Auto-start is on.');
      setTimeout(() => ipcMain.emit('start', {}, { ...s, meta: {} }, 'live'), 1500);
    }
  });
});
app.on('window-all-closed', () => app.quit());

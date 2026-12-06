// YouTube Data API helper (runs in the main process). No extra packages needed.
const { app, shell } = require('electron');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCOPE = 'https://www.googleapis.com/auth/youtube';
const API = 'https://www.googleapis.com/youtube/v3/';

let creds = { id: '', secret: '' };
let tokens = null;

const b64url = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tokFile = () => path.join(app.getPath('userData'), 'yt-tokens.json');

function loadTokens() { try { tokens = JSON.parse(fs.readFileSync(tokFile(), 'utf8')); } catch { tokens = null; } }
function saveTokens() { try { fs.writeFileSync(tokFile(), JSON.stringify(tokens)); } catch {} }
function setCreds(id, secret) { creds = { id: String(id || '').trim(), secret: String(secret || '').trim() }; }
function isLoggedIn() { return !!(tokens && tokens.refresh_token); }
function logout() { tokens = null; try { fs.unlinkSync(tokFile()); } catch {} }

async function tokenRequest(params) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j.error_description || j.error || 'HTTP ' + res.status) + (j.error ? ' [' + j.error + ']' : ''));
  return j;
}

async function accessToken() {
  if (!tokens || !tokens.refresh_token) throw new Error('Not logged in to YouTube [invalid_grant]');
  if (tokens.access_token && Date.now() < (tokens.expires_at || 0) - 60000) return tokens.access_token;
  const j = await tokenRequest({
    client_id: creds.id, client_secret: creds.secret,
    refresh_token: tokens.refresh_token, grant_type: 'refresh_token'
  });
  tokens.access_token = j.access_token;
  tokens.expires_at = Date.now() + j.expires_in * 1000;
  saveTokens();
  return tokens.access_token;
}

// Opens the browser, waits for Google to call back on a local port, saves the tokens.
function login() {
  return new Promise((resolve, reject) => {
    if (!creds.id || !creds.secret) return reject(new Error('Enter the Client ID and Client secret first.'));
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(12));
    let redirect = '';
    let done = false;
    const finish = err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { server.close(); } catch {}
      err ? reject(err) : resolve();
    };
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/') { res.statusCode = 404; res.end(); return; }
      const code = u.searchParams.get('code');
      const error = u.searchParams.get('error');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (error || !code || u.searchParams.get('state') !== state) {
        res.end('<h3>Login failed. You can close this tab.</h3>');
        return finish(new Error(error || 'Login failed'));
      }
      res.end('<h3>Logged in! You can close this tab and go back to the app.</h3>');
      try {
        const j = await tokenRequest({
          code, client_id: creds.id, client_secret: creds.secret,
          redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier
        });
        tokens = { access_token: j.access_token, refresh_token: j.refresh_token || (tokens && tokens.refresh_token), expires_at: Date.now() + j.expires_in * 1000 };
        saveTokens();
        finish();
      } catch (e) { finish(e); }
    });
    const timer = setTimeout(() => finish(new Error('Login timed out (3 minutes).')), 180000);
    server.listen(0, '127.0.0.1', () => {
      redirect = 'http://127.0.0.1:' + server.address().port;
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: creds.id, redirect_uri: redirect, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent', state,
        code_challenge: challenge, code_challenge_method: 'S256'
      });
      shell.openExternal(url);
    });
  });
}

async function api(method, endpoint, opts = {}) {
  const token = await accessToken();
  const url = new URL(API + endpoint);
  for (const [k, v] of Object.entries(opts.query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch {}
  if (!res.ok) {
    const e = j.error || {};
    const reason = e.errors && e.errors[0] && e.errors[0].reason;
    throw new Error((e.message || 'HTTP ' + res.status) + (reason ? ' [' + reason + ']' : ''));
  }
  return j;
}

const clean = (t, max) => String(t || '').replace(/[<>]/g, '').slice(0, max);
function fitTags(tags) {
  const out = []; let len = 0;
  for (let t of tags || []) {
    t = clean(t, 100).trim();
    if (!t) continue;
    const cost = t.length + (t.includes(' ') ? 2 : 0) + 1;
    if (len + cost > 480) break;
    out.push(t); len += cost;
  }
  return out;
}

async function channelName() {
  const r = await api('GET', 'channels', { query: { part: 'snippet', mine: 'true' } });
  const it = (r.items || [])[0];
  if (!it) throw new Error('No YouTube channel found on this Google account.');
  return it.snippet.title;
}

// Creates the live stream + broadcast, links them, sets tags. Returns what the app needs.
async function createLive({ title, description, tags, privacy }) {
  const t = clean(title, 100) || 'Live stream';
  const d = clean(description, 5000);
  const stream = await api('POST', 'liveStreams', {
    query: { part: 'snippet,cdn,contentDetails' },
    body: {
      snippet: { title: t },
      cdn: { frameRate: 'variable', ingestionType: 'rtmp', resolution: 'variable' },
      contentDetails: { isReusable: false }
    }
  });
  const info = stream.cdn.ingestionInfo;
  const bc = await api('POST', 'liveBroadcasts', {
    query: { part: 'snippet,status,contentDetails' },
    body: {
      snippet: { title: t, description: d, scheduledStartTime: new Date(Date.now() + 15000).toISOString() },
      status: { privacyStatus: privacy || 'public', selfDeclaredMadeForKids: false },
      contentDetails: { enableAutoStart: true, enableAutoStop: false, enableDvr: true, recordFromStart: true, latencyPreference: 'normal' }
    }
  });
  await api('POST', 'liveBroadcasts/bind', { query: { id: bc.id, part: 'id,contentDetails', streamId: stream.id } });
  const warnings = [];
  try {
    await api('PUT', 'videos', {
      query: { part: 'snippet' },
      body: { id: bc.id, snippet: { title: t, description: d, tags: fitTags(tags), categoryId: '24' } }
    });
  } catch (e) { warnings.push('Tags not set: ' + e.message); }
  return {
    broadcastId: bc.id,
    chatId: bc.snippet && bc.snippet.liveChatId,
    rtmp: info.ingestionAddress + '/' + info.streamName,
    warnings
  };
}

async function setPrivacy(id, privacy) {
  const v = await api('GET', 'videos', { query: { part: 'status', id } });
  const s = (v.items && v.items[0] && v.items[0].status) || {};
  await api('PUT', 'videos', {
    query: { part: 'status' },
    body: {
      id,
      status: {
        privacyStatus: privacy,
        embeddable: s.embeddable !== false,
        license: s.license || 'youtube',
        publicStatsViewable: s.publicStatsViewable !== false,
        selfDeclaredMadeForKids: false
      }
    }
  });
}

async function endLive(id, makePublic) {
  try {
    await api('POST', 'liveBroadcasts/transition', { query: { broadcastStatus: 'complete', id, part: 'status' } });
  } catch (e) {
    if (!/redundantTransition|invalidTransition/i.test(e.message)) throw e;
  }
  if (makePublic) await setPrivacy(id, 'public');
}

async function setThumbnail(videoId, jpegBuffer) {
  const token = await accessToken();
  const res = await fetch('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?uploadType=media&videoId=' + encodeURIComponent(videoId), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' },
    body: jpegBuffer
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const e = j.error || {};
    throw new Error((e.message || 'HTTP ' + res.status) + (e.errors && e.errors[0] ? ' [' + e.errors[0].reason + ']' : ''));
  }
}

async function getStats(id) {
  const v = await api('GET', 'videos', { query: { part: 'liveStreamingDetails,statistics', id } });
  const it = (v.items || [])[0] || {};
  return {
    viewers: it.liveStreamingDetails && it.liveStreamingDetails.concurrentViewers,
    likes: it.statistics && it.statistics.likeCount
  };
}

async function listChat(liveChatId, pageToken) {
  return api('GET', 'liveChat/messages', {
    query: { liveChatId, part: 'snippet,authorDetails', maxResults: 200, pageToken }
  });
}

async function sendChat(liveChatId, text) {
  return api('POST', 'liveChat/messages', {
    query: { part: 'snippet' },
    body: { snippet: { liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: String(text).slice(0, 200) } } }
  });
}

// Resumable upload of an mp4. Returns the created video resource.
async function uploadVideo(filePath, { title, description, tags, privacy, onProgress }) {
  const token = await accessToken();
  const size = fs.statSync(filePath).size;
  const init = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(size),
      'X-Upload-Content-Type': 'video/mp4'
    },
    body: JSON.stringify({
      snippet: { title: clean(title, 100) || 'Video', description: clean(description, 5000), tags: fitTags(tags), categoryId: '24' },
      status: { privacyStatus: privacy || 'public', selfDeclaredMadeForKids: false }
    })
  });
  if (!init.ok) {
    const j = await init.json().catch(() => ({}));
    const e = j.error || {};
    throw new Error((e.message || 'HTTP ' + init.status) + (e.errors && e.errors[0] ? ' [' + e.errors[0].reason + ']' : ''));
  }
  const location = init.headers.get('location');
  if (!location) throw new Error('YouTube did not return an upload address.');
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(location), { method: 'PUT', headers: { 'Content-Length': size, 'Content-Type': 'video/mp4' } }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }
        else reject(new Error('Upload failed (HTTP ' + res.statusCode + ') ' + d.slice(0, 200)));
      });
    });
    req.on('error', reject);
    let sent = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', c => { sent += c.length; if (onProgress) onProgress(sent / size); });
    rs.on('error', reject);
    rs.pipe(req);
  });
}

module.exports = {
  loadTokens, setCreds, isLoggedIn, logout, login, channelName,
  createLive, endLive, setPrivacy, setThumbnail, getStats, listChat, sendChat, uploadVideo
};

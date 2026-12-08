// Feeds raw page frames (BGRA) and raw audio (PCM) to ffmpeg. No Electron code in here,
// so it can be tested on its own. Frames come from getFrame(); audio from pushAudio().
const { spawn } = require('child_process');
const net = require('net');

const SR = 48000, CH = 2;
const BYTES_PER_SEC = SR * CH * 2; // s16le stereo

class Pipeline {
  constructor(o) {
    Object.assign(this, o); // ffmpegPath srcW srcH outW outH fps bitrate liveLike outArgs getFrame onLog onClose
    this.stats = { frames: 0, dropped: 0, audioReal: 0, audioPad: 0 };
    this.closed = false;
    this.sent = 0;
  }

  start() {
    this.frameBytes = this.srcW * this.srcH * 4;
    this.server = net.createServer(sock => {
      if (this.sock) { sock.destroy(); return; }
      this.sock = sock;
      sock.on('error', () => {});
    });
    this.server.listen(0, '127.0.0.1', () => {
      this._spawn(this.server.address().port);
      // Start feeding straight away: ffmpeg reads the first video frames before it opens the audio input.
      this.audioStart = Date.now();
      this.padTimer = setInterval(() => this._pad(), 40);
      this._startTicker();
    });
  }

  _spawn(port) {
    const { outW: w, outH: h, fps, bitrate: br } = this;
    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-thread_queue_size', '512', '-use_wallclock_as_timestamps', '1',
      '-f', 'rawvideo', '-pix_fmt', 'bgra', '-video_size', this.srcW + 'x' + this.srcH, '-framerate', String(fps), '-i', 'pipe:0',
      '-thread_queue_size', '512', '-use_wallclock_as_timestamps', '1',
      '-f', 's16le', '-ar', String(SR), '-ac', String(CH), '-i', 'tcp://127.0.0.1:' + port,
      '-vf', 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease,pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2,format=yuv420p',
      '-r', String(fps), '-fps_mode', 'cfr',
      '-c:v', 'libx264', '-preset', 'veryfast', ...(this.liveLike ? ['-tune', 'zerolatency'] : []),
      '-b:v', br + 'k', '-maxrate', br + 'k', '-bufsize', (br * 2) + 'k',
      '-g', String(fps * 2), '-keyint_min', String(fps * 2), '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      '-af', 'aresample=async=1:first_pts=0',
      ...this.outArgs
    ];
    const ff = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    this.ff = ff;
    ff.stdin.on('error', () => {});
    ff.stderr.on('data', d => { const t = d.toString().trim(); if (t && this.onLog) this.onLog('ffmpeg: ' + t.split('\n').slice(-4).join(' | ')); });
    ff.on('error', e => { if (this.onLog) this.onLog('Could not start ffmpeg: ' + e.message); });
    ff.on('close', code => { this._cleanup(); if (this.onClose) this.onClose(code); });
  }

  _startTicker() {
    const interval = 1000 / this.fps;
    this.t0 = Date.now();
    this.n = 0;
    const loop = () => {
      if (this.closed) return;
      this._tick();
      this.n++;
      this.timer = setTimeout(loop, Math.max(0, this.t0 + this.n * interval - Date.now()));
    };
    loop();
  }

  _tick() {
    const ff = this.ff;
    if (!ff || !ff.stdin.writable) return;
    const frame = this.getFrame();
    if (!frame || frame.length !== this.frameBytes) return;
    if (ff.stdin.writableLength > this.frameBytes * 3) { this.stats.dropped++; return; } // ffmpeg too slow: skip, never lag
    ff.stdin.write(frame);
    this.stats.frames++;
  }

  _expected() { return Math.floor((Date.now() - this.audioStart) * BYTES_PER_SEC / 1000 / 4) * 4; }

  // Keeps the audio flowing in real time: silence fills any gap (page loading, no sound, etc.).
  _pad() {
    if (!this.sock || this.sock.destroyed) return;
    const deficit = this._expected() - this.sent;
    if (deficit > BYTES_PER_SEC * 0.06) {
      const n = Math.min(deficit, BYTES_PER_SEC) & ~3;
      this.sock.write(Buffer.alloc(n));
      this.sent += n;
      this.stats.audioPad += n;
    }
  }

  pushAudio(buf) {
    if (this.closed || !this.sock || this.sock.destroyed) return;
    if (this.sent - this._expected() > BYTES_PER_SEC * 0.25) return; // already ahead: drop, never build delay
    if (this.sock.writableLength > BYTES_PER_SEC * 2) return;
    this.sock.write(buf);
    this.sent += buf.length;
    this.stats.audioReal += buf.length;
  }

  _cleanup() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.padTimer);
    try { this.sock && this.sock.destroy(); } catch {}
    try { this.server && this.server.close(); } catch {}
  }

  stop() {
    if (this.closed) return;
    const ff = this.ff;
    this._cleanup();
    try { ff && ff.stdin.end(); } catch {}
    setTimeout(() => { try { ff && ff.kill(); } catch {} }, 1500);
  }
}

module.exports = { Pipeline, SR, CH };

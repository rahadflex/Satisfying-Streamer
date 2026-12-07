// Runs inside the page being streamed. Taps its audio and records canvas + audio.
const { ipcRenderer } = require('electron');

let tapDest = null;
const origConnect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (dest, ...rest) {
  const result = origConnect.call(this, dest, ...rest);
  try {
    if (dest instanceof AudioDestinationNode) {
      if (!tapDest) tapDest = dest.context.createMediaStreamDestination();
      origConnect.call(this, tapDest);
    }
  } catch (e) {}
  return result;
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
let rec = null;

ipcRenderer.on('start-capture', async (_e, opts) => {
  try {
    window.dispatchEvent(new Event('pointerdown')); // unlocks the page's sound
    for (let i = 0; i < 150 && !tapDest; i++) {      // up to ~3 s, polling every 20 ms
      await sleep(20);
      if (i % 40 === 39) window.dispatchEvent(new Event('pointerdown'));
    }
    if (!tapDest) {
      // The page makes no sound: stream silence so YouTube still accepts the stream.
      const c = new AudioContext();
      tapDest = c.createMediaStreamDestination();
      const o = c.createOscillator(), g = c.createGain();
      g.gain.value = 0; o.connect(g); g.connect(tapDest); o.start();
      ipcRenderer.send('cap-log', 'no page audio found - streaming silence');
    }

    let canvas = null;
    for (let i = 0; i < 200 && !canvas; i++) {      // wait up to ~5 s for the canvas
      const list = [...document.querySelectorAll('canvas')].filter(c => c.width > 0 && c.height > 0);
      list.sort((a, b) => b.width * b.height - a.width * a.height);
      canvas = list[0];
      if (!canvas) await sleep(25);
    }
    if (!canvas) throw new Error('this page has no <canvas>, so it cannot be captured');

    const stream = new MediaStream([
      ...canvas.captureStream(opts.fps).getVideoTracks(),
      ...tapDest.stream.getAudioTracks()
    ]);

    const candidates = [];
    if (opts.codec === 'h264') candidates.push('video/webm;codecs=h264,opus', 'video/webm;codecs=avc1,opus');
    candidates.push('video/webm;codecs=vp8,opus');
    const mime = candidates.find(m => MediaRecorder.isTypeSupported(m));
    const codec = /h264|avc1/.test(mime) ? 'h264' : 'vp8';
    const options = {
      mimeType: mime,
      videoBitsPerSecond: codec === 'h264' ? opts.bpsCopy : opts.bpsVp8,
      audioBitsPerSecond: 128000
    };
    if (codec === 'h264') options.videoKeyFrameIntervalDuration = 2000; // keyframe every 2 s (YouTube likes this)
    rec = new MediaRecorder(stream, options);

    let queue = Promise.resolve();
    rec.ondataavailable = ev => {
      if (!ev.data || !ev.data.size) return;
      queue = queue.then(async () => {
        ipcRenderer.send('chunk', new Uint8Array(await ev.data.arrayBuffer()));
      });
    };
    rec.onerror = () => ipcRenderer.send('cap-log', 'recorder error');
    ipcRenderer.send('cap-ready', { codec, mime, w: canvas.width, h: canvas.height });
  } catch (err) {
    ipcRenderer.send('cap-log', 'ERROR: ' + err.message);
  }
});

ipcRenderer.on('cap-go', () => {
  if (rec && rec.state === 'inactive') rec.start(250); // small pieces = low delay
});

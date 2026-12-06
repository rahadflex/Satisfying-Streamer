// Runs inside the hidden page. Taps the page's audio and records canvas + audio.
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

ipcRenderer.on('start-capture', async (_e, opts) => {
  try {
    window.dispatchEvent(new Event('pointerdown')); // unlocks the page's sound
    for (let i = 0; i < 150 && !tapDest; i++) {
      await sleep(100);
      if (i % 20 === 19) window.dispatchEvent(new Event('pointerdown'));
    }
    if (!tapDest) throw new Error('could not find the page audio');

    const canvas = document.querySelector('canvas');
    const vstream = canvas.captureStream(opts.fps);
    const stream = new MediaStream([
      ...vstream.getVideoTracks(),
      ...tapDest.stream.getAudioTracks()
    ]);
    const rec = new MediaRecorder(stream, {
      mimeType: 'video/webm;codecs=vp8,opus',
      videoBitsPerSecond: opts.bps,
      audioBitsPerSecond: 128000
    });
    let queue = Promise.resolve();
    rec.ondataavailable = ev => {
      if (!ev.data || !ev.data.size) return;
      queue = queue.then(async () => {
        const buf = new Uint8Array(await ev.data.arrayBuffer());
        ipcRenderer.send('chunk', buf);
      });
    };
    rec.onerror = () => ipcRenderer.send('cap-log', 'recorder error');
    rec.start(1000);
    ipcRenderer.send('cap-log', 'capture started');
  } catch (err) {
    ipcRenderer.send('cap-log', 'ERROR: ' + err.message);
  }
});

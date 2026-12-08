// Runs inside the page being streamed. It only copies the page's sound to the app
// (the picture is captured by the app itself, so every on-screen element is included).
const { ipcRenderer } = require('electron');

const SR = 48000;
// Make every AudioContext on the page run at 48 kHz so the sound matches the stream.
function wrapContext(name) {
  const Orig = window[name];
  if (!Orig) return;
  const Wrapped = function (opts) { return new Orig({ ...(opts || {}), sampleRate: SR }); };
  Wrapped.prototype = Orig.prototype;
  window[name] = Wrapped;
}
wrapContext('AudioContext');
wrapContext('webkitAudioContext');

let tapProc = null;
const origConnect = AudioNode.prototype.connect;
const origDisconnect = AudioNode.prototype.disconnect;

function setupTap(ctx) {
  if (ctx.sampleRate !== SR) ipcRenderer.send('cap-log', 'warning: page audio runs at ' + ctx.sampleRate + ' Hz');
  const proc = ctx.createScriptProcessor(2048, 2, 2);
  proc.onaudioprocess = e => {
    const inp = e.inputBuffer;
    const l = inp.getChannelData(0);
    const r = inp.numberOfChannels > 1 ? inp.getChannelData(1) : l;
    const out = new Int16Array(l.length * 2);
    for (let i = 0; i < l.length; i++) {
      let a = l[i], b = r[i];
      a = a > 1 ? 1 : a < -1 ? -1 : a;
      b = b > 1 ? 1 : b < -1 ? -1 : b;
      out[2 * i] = a * 32767;
      out[2 * i + 1] = b * 32767;
    }
    ipcRenderer.send('audio', out.buffer);
  };
  const mute = ctx.createGain();
  mute.gain.value = 0;
  origConnect.call(proc, mute);
  origConnect.call(mute, ctx.destination);
  tapProc = proc;
}

AudioNode.prototype.connect = function (dest, ...rest) {
  const result = origConnect.call(this, dest, ...rest);
  try {
    if (dest instanceof AudioDestinationNode) {
      if (!tapProc) setupTap(dest.context);
      origConnect.call(this, tapProc);
    }
  } catch (e) {}
  return result;
};
AudioNode.prototype.disconnect = function (dest, ...rest) {
  const result = origDisconnect.call(this, dest, ...rest);
  try { if (dest instanceof AudioDestinationNode && tapProc) origDisconnect.call(this, tapProc); } catch (e) {}
  return result;
};

// The app asks the page to "wake up" its sound (pages that wait for a first touch).
ipcRenderer.on('unlock', () => {
  window.dispatchEvent(new Event('pointerdown'));
});

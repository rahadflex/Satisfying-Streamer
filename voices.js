// Free, offline voices: the Windows built-in voice and Piper. No Electron code in here.
// Both produce a WAV file, which ffmpeg converts to the stream's format (48 kHz stereo Int16).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function run(cmd, args, { input, cwd, env, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const out = [];
    let err = '';
    let p;
    try { p = spawn(cmd, args, { cwd, env: { ...process.env, ...(env || {}) }, windowsHide: true }); }
    catch (e) { return reject(e); }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('timed out after ' + timeout / 1000 + ' s')); }, timeout);
    p.stdout.on('data', d => out.push(d));
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => {
      clearTimeout(t);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(err.trim().split('\n').slice(-3).join(' | ') || 'exited with code ' + code));
    });
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
  });
}

async function wavToStereo48k(ffmpegPath, wavPath) {
  const raw = await run(ffmpegPath, ['-v', 'error', '-i', wavPath, '-ar', '48000', '-ac', '2', '-f', 's16le', 'pipe:1']);
  const n = raw.length >> 1;
  if (n < 200) throw new Error('the voice produced no audio');
  return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + n * 2));
}

const tmpName = ext => path.join(os.tmpdir(), 'satstreamer-' + crypto.randomBytes(6).toString('hex') + ext);
const rm = f => { try { fs.unlinkSync(f); } catch {} };

/* ---------------- Windows built-in voice (System.Speech) ---------------- */
const SPEAK_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  'if ($env:TTS_VOICE) { try { $s.SelectVoice($env:TTS_VOICE) } catch {} }',
  '$s.Rate = [int]$env:TTS_RATE',
  '$s.SetOutputToWaveFile($env:TTS_OUT)',
  '$s.Speak([System.IO.File]::ReadAllText($env:TTS_TEXT, [System.Text.Encoding]::UTF8))',
  '$s.Dispose()'
].join('\n');
const LIST_SCRIPT = 'Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name }';
const psArgs = script => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
const WIN_RATE = { slow: -2, normal: 0, fast: 2 };

async function windowsVoices(shell = 'powershell.exe') {
  const out = await run(shell, psArgs(LIST_SCRIPT), { timeout: 20000 });
  return out.toString('utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

async function windowsTts({ ffmpegPath, text, voice, speed, shell = 'powershell.exe' }) {
  const txt = tmpName('.txt'), wav = tmpName('.wav');
  try {
    fs.writeFileSync(txt, text, 'utf8');                       // text goes in a file, never into the command line
    await run(shell, psArgs(SPEAK_SCRIPT), { env: { TTS_TEXT: txt, TTS_OUT: wav, TTS_VOICE: voice || '', TTS_RATE: String(WIN_RATE[speed] ?? 0) } });
    return await wavToStereo48k(ffmpegPath, wav);
  } finally { rm(txt); rm(wav); }
}

/* ---------------- Piper (offline neural voice) ---------------- */
const PIPER_LENGTH = { slow: 1.2, normal: 1.0, fast: 0.85 };

async function piperTts({ ffmpegPath, piperExe, model, text, speed }) {
  if (!piperExe || !fs.existsSync(piperExe)) throw new Error('piper.exe not found - choose it in section 6');
  if (!model || !fs.existsSync(model)) throw new Error('Piper voice file (.onnx) not found - choose it in section 6');
  const wav = tmpName('.wav');
  try {
    await run(piperExe, ['--model', model, '--output_file', wav, '--length_scale', String(PIPER_LENGTH[speed] ?? 1)],
      { input: text, cwd: path.dirname(piperExe), timeout: 40000 });   // run inside Piper's folder so it finds its data files
    return await wavToStereo48k(ffmpegPath, wav);
  } finally { rm(wav); }
}

module.exports = { windowsTts, windowsVoices, piperTts };

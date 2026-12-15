// ElevenLabs helper (no Electron code). Speech comes back as raw PCM, converted to the stream's format.
const BASE = 'https://api.elevenlabs.io';

function errText(status, text) {
  let m = '';
  try {
    const j = JSON.parse(text);
    const d = j.detail;
    m = typeof d === 'string' ? d : (d && (d.message || d.status)) || '';
  } catch {}
  return 'ElevenLabs HTTP ' + status + (m ? ': ' + m : '');
}

// 24 kHz mono (what ElevenLabs sends) -> 48 kHz stereo Int16 (what the stream uses)
function toStereo48k(buf) {
  const n = Math.floor(buf.length / 2);
  const s = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * 2));
  const out = new Int16Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a = s[i];
    const b = i + 1 < n ? s[i + 1] : a;
    const mid = (a + b) >> 1;
    out[4 * i] = a; out[4 * i + 1] = a;
    out[4 * i + 2] = mid; out[4 * i + 3] = mid;
  }
  return out;
}

async function tts({ apiKey, voiceId, model, text }) {
  const url = BASE + '/v1/text-to-speech/' + encodeURIComponent(voiceId) + '?output_format=pcm_24000';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, model_id: model || 'eleven_flash_v2_5' })
  });
  if (!res.ok) throw new Error(errText(res.status, await res.text()));
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 400) throw new Error('ElevenLabs returned no audio');
  return toStereo48k(buf);
}

async function listVoices(apiKey) {
  for (const path of ['/v2/voices?page_size=100', '/v1/voices']) {
    const res = await fetch(BASE + path, { headers: { 'xi-api-key': apiKey } });
    if (!res.ok) {
      if (path.startsWith('/v1')) throw new Error(errText(res.status, await res.text()));
      continue;
    }
    const j = await res.json();
    return (j.voices || []).map(v => ({ id: v.voice_id, name: v.name }));
  }
  return [];
}

// For the in-app "Test voice" button: 48 kHz stereo Int16 -> WAV (base64)
function toWavBase64(int16) {
  const data = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(48000, 24); h.writeUInt32LE(48000 * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]).toString('base64');
}

module.exports = { tts, listVoices, toStereo48k, toWavBase64 };

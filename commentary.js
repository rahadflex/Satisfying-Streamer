// Turns on-screen text into short spoken lines, with limits so it never spams or overspends.
const EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

function clean(t) {
  return String(t || '')
    .replace(EMOJI, '')
    .replace(/\b[A-Z]{2,3}\s*·\s*/g, '')            // "BRA · Brazil" -> "Brazil"
    .replace(/\s*\([A-Z]{2,3}\)/g, '')              // "Brazil (BRA)" -> "Brazil"
    .replace(/\s*[·•|]\s*/g, ', ')
    .replace(/#(\d)/g, 'number $1')
    .replace(/(\d+)\s*\/\s*(\d+)/g, '$1 of $2')
    .replace(/\bELIM\b/g, 'eliminations')
    .replace(/\b[A-Z]{4,}\b/g, w => w[0] + w.slice(1).toLowerCase())
    .replace(/\s+/g, ' ')
    .replace(/^[,\s]+|[,\s]+$/g, '')
    .trim();
}
function tidy(line) {
  return line.replace(/\s+([.!?,])/g, '$1').replace(/([.!?])[.!?]+/g, '$1').replace(/\s+/g, ' ').trim();
}

class Commentator {
  constructor(o) {
    // rules: [{selector, say, when:'change'|'every', sec}]
    this.rules = (o.rules || []).filter(r => r && r.selector && r.say);
    this.minGap = o.minGap; this.maxPerMin = o.maxPerMin; this.maxChars = o.maxChars;
    this.getReadings = o.getReadings; this.speak = o.speak; this.onLog = o.onLog || (() => {});
    this.now = o.now || Date.now;
    this.prev = new Map(); this.lastEvery = new Map();
    this.queue = []; this.spokenTimes = [];
    this.chars = 0; this.fails = 0;
    this.speaking = false; this.disabled = false; this.stopped = false; this.collecting = false;
    this.nextAllowed = 0;
  }
  readerScript() {
    const sels = JSON.stringify(this.rules.map(r => r.selector));
    return '(()=>{const S=' + sels + ';return S.map(s=>{try{const e=document.querySelector(s);return e?String(e.innerText||e.textContent||"").trim().slice(0,300):"";}catch(x){return "";}});})()';
  }
  start() { this.timer = setInterval(() => this.tick(), 1000); }
  stop() { this.stopped = true; clearInterval(this.timer); }
  reset() { this.prev.clear(); this.lastEvery.clear(); this.queue = []; }   // new page: start fresh
  say(text) { this.queue.push({ i: -1, pri: 3, line: tidy(text), t: this.now() }); this.pump(); }

  async tick() {
    if (this.collecting || this.disabled || this.stopped || !this.rules.length) return;
    this.collecting = true;
    try {
      const readings = (await this.getReadings()) || [];
      const now = this.now();
      this.rules.forEach((r, i) => {
        const text = String(readings[i] || '').trim();
        if (r.when === 'every') {
          const last = this.lastEvery.get(i);
          if (last === undefined) { this.lastEvery.set(i, now); return; }
          if (text && now - last >= (Number(r.sec) || 60) * 1000) { this.lastEvery.set(i, now); this.enqueue(i, 1, r.say, text); }
        } else {
          const p = this.prev.get(i);
          if (text && text !== p) this.enqueue(i, 2, r.say, text);
          this.prev.set(i, text);
        }
      });
    } catch (e) { this.onLog('could not read the page: ' + e.message); }
    this.collecting = false;
    this.pump();
  }

  enqueue(i, pri, template, text) {
    const line = tidy(template.replace('{text}', clean(text)));
    if (!line) return;
    this.queue = this.queue.filter(q => q.i !== i);          // newest line per rule only
    this.queue.push({ i, pri, line, t: this.now() });
    if (this.queue.length > 4) { this.queue.sort((a, b) => b.pri - a.pri || b.t - a.t); this.queue.length = 4; }
  }

  pump() {
    if (this.speaking || this.disabled || this.stopped) return;
    const now = this.now();
    if (now < this.nextAllowed) return;
    this.queue = this.queue.filter(q => now - q.t < 20000);   // too old: skip
    if (!this.queue.length) return;
    this.spokenTimes = this.spokenTimes.filter(t => now - t < 60000);
    this.queue.sort((a, b) => b.pri - a.pri || a.t - b.t);
    const item = this.queue[0];
    if (item.pri < 3 && this.spokenTimes.length >= this.maxPerMin) return;
    this.queue.shift();
    if (this.chars + item.line.length > this.maxChars) {
      this.onLog('stopped: reached the limit of ' + this.maxChars + ' characters for this run.');
      this.disabled = true;
      return;
    }
    this.speaking = true;
    this.spokenTimes.push(now);
    Promise.resolve().then(() => this.speak(item.line)).then(billed => {
      this.chars += (typeof billed === 'number' ? billed : item.line.length);
      this.fails = 0;
    }).catch(e => {
      if (this.stopped) return;
      this.fails++;
      this.onLog('error: ' + e.message);
      if (this.fails >= 3) { this.disabled = true; this.onLog('switched off after 3 errors in a row.'); }
    }).then(() => {
      this.speaking = false;
      this.nextAllowed = this.now() + (Number(this.minGap) || 6) * 1000;
    });
  }
}

module.exports = { Commentator, clean, tidy };

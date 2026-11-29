// Offscreen document: plays a short two-tone chime (synthesised, so no audio file is needed).
// Card parsing happens in the service worker with a lightweight parser (utils/parser.js).

let ctx = null;

function chime() {
  ctx = ctx || new AudioContext();
  const start = ctx.currentTime + 0.02;
  [880, 1318.5].forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t = start + i * 0.13;
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.2, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.5);
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== 'offscreen') return false;
  if (msg.type === 'chime') chime();
  return false;
});

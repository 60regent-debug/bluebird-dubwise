'use strict';
/* Bluebird Dubwise — standalone web version.
 *
 * Playback engine (do not change the approach):
 * - Stems are fetched per song (lazy) and decoded with decodeAudioData.
 * - All 6 stems start simultaneously as BufferSources for sample sync.
 * - Buffers are released when switching songs.
 * - No streaming playback, no graph rewiring during playback.
 *   Effects are additive taps (reverb/delay sends) plus an always-connected
 *   per-channel filter whose type switches between allpass and bandpass.
 */

const SONGS = [
  { id: 'inesuri',   title: 'イネスリ' },
  { id: 'hounenn',   title: '豊年' },
  { id: 'chukkyari', title: 'ちゅっきゃり' },
  { id: 'nagakumo',  title: '長雲',       sanshinOther: true },
  { id: 'shomichi',  title: 'しょ道' },
  { id: 'yubankadi', title: 'ユバンカディ', sanshinOther: true },
  { id: 'shodon',    title: 'ショドン',    sanshinOther: true },
  { id: 'itokuri',   title: '糸繰り' },
  { id: 'kinkabu',   title: 'キンカブ' },
  { id: 'subayado',  title: 'スバヤド' },
  { id: 'itu',       title: 'イトゥ' },
  { id: 'unnyadaru', title: 'ウンニャダル' },
  { id: 'asabana',   title: '朝花' },
  { id: 'yoisura',   title: 'ヨイスラ' },
];

const STEM_NAMES = ['drums', 'bass', 'vocals', 'guitar', 'piano', 'other'];
const ACCENTS = ['var(--green)', 'var(--gold)', 'var(--red)'];

/* Channel -> stem. Sanshin sits in the guitar stem for most songs and in
   the other stem for nagakumo / yubankadi / shodon; the guitar channel
   takes whichever stem is left. その他 is the piano stem. */
function channelStem(song, channelIndex) {
  switch (channelIndex) {
    case 0: return 'drums';
    case 1: return 'bass';
    case 2: return 'vocals';
    case 3: return song.sanshinOther ? 'other' : 'guitar';
    case 4: return song.sanshinOther ? 'guitar' : 'other';
    case 5: return 'piano';
    default: return 'other';
  }
}

const CHANNEL_LABELS = ['DRUMS', 'BASS', 'VOX', '三線', 'ギター', 'その他'];

const channels = CHANNEL_LABELS.map((label) => ({
  label,
  on: true,
  solo: false,
  level: 0.78,
  rev: { on: false, amount: 0.55 },
  dly: { on: false, amount: 0.55 },
  bpf: { on: false, freq: 900 },
}));

const master = {
  rev:  { on: true, amount: 0.8 },
  dly:  { on: true, amount: 0.75 },
  time: { ms: 375 },
  mst:  { on: true, level: 0.85 },
};

const BPF_MIN = 200;
const BPF_MAX = 4000;
const TIME_MIN = 50;
const TIME_MAX = 1500;

const $ = (id) => document.getElementById(id);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const fmtTime = (sec) => {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
};
const fmtFreq = (hz) => (hz >= 1000 ? (hz / 1000).toFixed(1) + 'kHz' : Math.round(hz) + 'Hz');
const freqToNorm = (hz) => Math.log(hz / BPF_MIN) / Math.log(BPF_MAX / BPF_MIN);
const normToFreq = (n) => BPF_MIN * Math.pow(BPF_MAX / BPF_MIN, clamp01(n));
const msToNorm = (ms) => Math.log(ms / TIME_MIN) / Math.log(TIME_MAX / TIME_MIN);
const normToMs = (n) => Math.round(TIME_MIN * Math.pow(TIME_MAX / TIME_MIN, clamp01(n)));

/* ---------- Swipe / tap control binding ----------
   Tap = toggle (or tap-tempo), vertical swipe = adjust value.
   getNorm/setNorm work in 0..1 so log scales (BPF, TIME) stay simple. */
function bindSwipe(el, { getNorm, setNorm, onTap, ignoreSelector }) {
  let startY = 0;
  let startNorm = 0;
  let moved = false;
  let startTime = 0;
  let activePointer = null;

  el.addEventListener('pointerdown', (e) => {
    if (ignoreSelector && e.target.closest(ignoreSelector)) return;
    if (activePointer !== null) return;
    activePointer = e.pointerId;
    startY = e.clientY;
    startNorm = getNorm();
    moved = false;
    startTime = performance.now();
    try { el.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointer) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 6) moved = true;
    if (moved) setNorm(clamp01(startNorm + dy / 180));
  });
  const finish = (e, cancelled) => {
    if (e.pointerId !== activePointer) return;
    activePointer = null;
    if (!cancelled && !moved && performance.now() - startTime < 600 && onTap) onTap();
  };
  el.addEventListener('pointerup', (e) => finish(e, false));
  el.addEventListener('pointercancel', (e) => finish(e, true));
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    setNorm(clamp01(getNorm() - e.deltaY * 0.0012));
  }, { passive: false });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (onTap) onTap();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setNorm(clamp01(getNorm() + 0.05));
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setNorm(clamp01(getNorm() - 0.05));
    }
  });
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ---------- Audio graph (built once, never rewired) ---------- */
let ctx = null;
let masterGain, revConvolver, revReturn, delayNode, dlyReturn;
let fxBus, boomConvolver, delayFb;
let throwOn = false;
let throwAmt = 0; // 0..1, set by sliding up on the THROW pad
let channelNodes = [];

function makeImpulse(seconds, decayPow) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buffer = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decayPow);
    }
  }
  return buffer;
}

function ensureCtx() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  ctx = new AC();

  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.ratio.value = 4;
  comp.connect(ctx.destination);

  masterGain = ctx.createGain();
  masterGain.connect(comp);

  // Reverb: additive send/return.
  revConvolver = ctx.createConvolver();
  revConvolver.buffer = makeImpulse(2.8, 2.2);
  revReturn = ctx.createGain();
  revConvolver.connect(revReturn);
  revReturn.connect(masterGain);

  // Delay: additive send/return with filtered feedback.
  delayNode = ctx.createDelay(2);
  delayNode.delayTime.value = master.time.ms / 1000;
  const fbGain = ctx.createGain();
  fbGain.gain.value = 0.45;
  delayFb = fbGain;
  const fbFilter = ctx.createBiquadFilter();
  fbFilter.type = 'lowpass';
  fbFilter.frequency.value = 2800;
  delayNode.connect(fbFilter);
  fbFilter.connect(fbGain);
  fbGain.connect(delayNode);
  dlyReturn = ctx.createGain();
  delayNode.connect(dlyReturn);
  dlyReturn.connect(masterGain);

  // Sound-effect bus with fixed sends into reverb/delay.
  fxBus = ctx.createGain();
  fxBus.gain.value = 1;
  fxBus.connect(masterGain);
  const fxRevSend = ctx.createGain();
  fxRevSend.gain.value = 0.35;
  fxBus.connect(fxRevSend);
  fxRevSend.connect(revConvolver);
  const fxDlySend = ctx.createGain();
  fxDlySend.gain.value = 0.22;
  fxBus.connect(fxDlySend);
  fxDlySend.connect(delayNode);

  // BOOM gets its own very long reverb tail.
  boomConvolver = ctx.createConvolver();
  boomConvolver.buffer = makeImpulse(9, 1.6);
  const boomReturn = ctx.createGain();
  boomReturn.gain.value = 0.9;
  boomConvolver.connect(boomReturn);
  boomReturn.connect(masterGain);

  // Per-channel: input -> BPF (always connected) -> dry -> master,
  // plus additive REV/DLY taps from the filter output.
  channelNodes = channels.map(() => {
    const input = ctx.createGain();
    const bpf = ctx.createBiquadFilter();
    bpf.type = 'allpass';
    bpf.frequency.value = 900;
    bpf.Q.value = 1.0;
    const dry = ctx.createGain();
    dry.gain.value = 1;
    input.connect(bpf);
    bpf.connect(dry);
    dry.connect(masterGain);
    const revSend = ctx.createGain();
    revSend.gain.value = 0;
    bpf.connect(revSend);
    revSend.connect(revConvolver);
    const dlySend = ctx.createGain();
    dlySend.gain.value = 0;
    bpf.connect(dlySend);
    dlySend.connect(delayNode);
    return { input, bpf, revSend, dlySend };
  });

  applyMaster();
  channels.forEach((_, i) => applyChannel(i));
  return ctx;
}

function ramp(param, value) {
  param.setTargetAtTime(value, ctx.currentTime, 0.03);
}

function applyChannel(i) {
  if (!ctx) return;
  const ch = channels[i];
  const nodes = channelNodes[i];
  const anySolo = channels.some((c) => c.solo);
  const audible = ch.on && (!anySolo || ch.solo);
  ramp(nodes.input.gain, audible ? Math.pow(ch.level, 1.6) : 0);
  ramp(nodes.revSend.gain, ch.rev.on ? ch.rev.amount * 0.9 : 0);
  ramp(nodes.dlySend.gain, throwOn ? Math.max(0.85 + throwAmt * 0.45, ch.dly.on ? ch.dly.amount * 0.9 : 0) : (ch.dly.on ? ch.dly.amount * 0.9 : 0));
  nodes.bpf.type = ch.bpf.on ? 'bandpass' : 'allpass';
  ramp(nodes.bpf.frequency, ch.bpf.freq);
}

function applyMaster() {
  if (!ctx) return;
  ramp(masterGain.gain, master.mst.on ? Math.pow(master.mst.level, 1.6) : 0);
  ramp(revReturn.gain, master.rev.on ? master.rev.amount * 1.2 : 0);
  ramp(dlyReturn.gain, throwOn ? Math.max(0.9 + throwAmt * 0.6, master.dly.on ? master.dly.amount : 0) : (master.dly.on ? master.dly.amount * 1.0 : 0));
  ramp(delayNode.delayTime, master.time.ms / 1000);
}

/* ---------- Song loading (lazy, per song; buffers released on switch) ---------- */
let songIndex = 0;
let buffersByStem = null;
let duration = 0;
let loadGen = 0;
let loadAbort = null;

let autoPlayNext = false; // switching songs while playing keeps playing
async function loadSong(index) {
  if (playing) autoPlayNext = true;
  songIndex = (index + SONGS.length) % SONGS.length;
  const song = SONGS[songIndex];
  $('songSelect').value = String(songIndex);

  stopPlayback(true);
  buffersByStem = null; // release previous song's buffers
  duration = 0;
  const gen = ++loadGen;
  if (loadAbort) loadAbort.abort();
  loadAbort = new AbortController();

  setPlayEnabled(false);
  setLoadStatus('読み込み中… 0/6', false);
  $('seekBar').disabled = true;
  updateTimeUI(0);

  ensureCtx();
  let decoded = 0;
  try {
    const entries = await Promise.all(STEM_NAMES.map(async (stem) => {
      const res = await fetch('stems/' + song.id + '_' + stem + '.mp3', {
        signal: loadAbort.signal,
      });
      if (!res.ok) throw new Error(stem + ': HTTP ' + res.status);
      const arrayBuffer = await res.arrayBuffer();
      const buffer = await ctx.decodeAudioData(arrayBuffer);
      if (gen === loadGen) {
        decoded += 1;
        setLoadStatus('読み込み中… ' + decoded + '/6', false);
      }
      return [stem, buffer];
    }));
    if (gen !== loadGen) return; // a newer song selection superseded this load
    buffersByStem = Object.fromEntries(entries);
    duration = Math.min(...STEM_NAMES.map((s) => buffersByStem[s].duration));
    setLoadStatus('準備OK', true);
    setPlayEnabled(true);
    $('seekBar').disabled = false;
    updateTimeUI(0);
    if (autoPlayNext) {
      autoPlayNext = false;
      startAt(0);
    }
  } catch (err) {
    if (gen !== loadGen || (err && err.name === 'AbortError')) return;
    buffersByStem = null;
    autoPlayNext = false;
    setLoadStatus('読み込み失敗（曲を選び直してください）', false);
    setPlayEnabled(false);
  }
}

function setLoadStatus(text, ready) {
  const el = $('loadStatus');
  el.textContent = text;
  el.classList.toggle('ready', !!ready);
}

function setPlayEnabled(enabled) {
  $('playBtn').disabled = !enabled;
}

/* ---------- Transport: all stems start together, every time ---------- */
let sources = [];
let playing = false;
let startCtxTime = 0;
let startOffset = 0;
let pausedOffset = 0;
let playToken = 0;
let scrubbing = false;

function currentPosition() {
  if (!playing) return pausedOffset;
  return Math.max(0, Math.min(duration, startOffset + (ctx.currentTime - startCtxTime)));
}

function stopSources() {
  playToken += 1;
  for (const src of sources) {
    try { src.onended = null; } catch (_) { /* noop */ }
    try { src.stop(); } catch (_) { /* already stopped */ }
    try { src.disconnect(); } catch (_) { /* noop */ }
  }
  sources = [];
}

function startAt(offset, delay = 0) {
  if (!buffersByStem) return;
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  stopSources();
  const token = playToken;
  const song = SONGS[songIndex];
  const when = ctx.currentTime + 0.06 + delay;
  sources = channels.map((_, i) => {
    const src = ctx.createBufferSource();
    src.buffer = buffersByStem[channelStem(song, i)];
    src.connect(channelNodes[i].input);
    return src;
  });
  sources[0].onended = () => {
    if (token !== playToken || !playing) return;
    if (currentPosition() >= duration - 0.25) {
      playing = false;
      pausedOffset = 0;
      sources = [];
      updatePlayUI();
      updateTimeUI(0);
    }
  };
  for (const src of sources) src.start(when, offset);
  startCtxTime = when;
  startOffset = offset;
  playing = true;
  updatePlayUI();
}

function pausePlayback() {
  pausedOffset = currentPosition();
  stopSources();
  playing = false;
  updatePlayUI();
  updateTimeUI(pausedOffset);
}

function stopPlayback(resetPosition) {
  stopSources();
  playing = false;
  if (resetPosition) pausedOffset = 0;
  updatePlayUI();
  updateTimeUI(pausedOffset);
}

function updatePlayUI() {
  $('playIcon').toggleAttribute('hidden', playing);
  $('pauseIcon').toggleAttribute('hidden', !playing);
  $('playBtn').classList.toggle('playing', playing);
  $('playBtn').setAttribute('aria-label', playing ? '一時停止' : '再生');
}

function updateTimeUI(pos) {
  $('elapsed').textContent = fmtTime(pos);
  $('duration').textContent = fmtTime(duration);
  if (!scrubbing && duration > 0) {
    $('seekBar').value = String(Math.round((pos / duration) * 1000));
  }
}

function tick() {
  if (playing && !scrubbing) updateTimeUI(currentPosition());
  requestAnimationFrame(tick);
}

/* ---------- Sound-effect pads (synthesized, no samples) ---------- */
let noiseBuffer = null;
function getNoiseBuffer() {
  if (noiseBuffer) return noiseBuffer;
  const len = ctx.sampleRate * 2;
  noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = noiseBuffer.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return noiseBuffer;
}

let sirenNodes = null;
const SIREN_START_HZ = 600;
// Slide the finger up/down while holding: one octave per ~110px, kept in a musical range.
function sirenSlide(dy) {
  if (!sirenNodes) return;
  const f = Math.max(140, Math.min(2600, SIREN_START_HZ * Math.pow(2, dy / 110)));
  const t = ctx.currentTime;
  sirenNodes.osc.frequency.setTargetAtTime(f, t, 0.025);
  sirenNodes.osc2.frequency.setTargetAtTime(f, t, 0.025);
  sirenNodes.lp.frequency.setTargetAtTime(Math.min(9000, f * 4), t, 0.03);
}

function sirenStart() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  if (sirenNodes) return;
  const t = ctx.currentTime;
  // Classic dub siren: pitch climbs while the button is held, then falls on release.
  const osc = ctx.createOscillator();
  osc.type = 'sawtooth';
  const osc2 = ctx.createOscillator();
  osc2.type = 'square';
  osc2.detune.value = 7;
  osc.frequency.setValueAtTime(SIREN_START_HZ, t);
  osc2.frequency.setValueAtTime(SIREN_START_HZ, t);
  const lfo = ctx.createOscillator();
  lfo.frequency.value = 5.5;
  const lfoGain = ctx.createGain();
  lfoGain.gain.value = 14;
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);
  lfoGain.connect(osc2.frequency);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(Math.min(8000, SIREN_START_HZ * 4), t);
  lp.Q.value = 3;
  const mix = ctx.createGain();
  mix.gain.value = 0.5;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(0.15, t + 0.03);
  osc.connect(mix);
  osc2.connect(mix);
  mix.connect(lp);
  lp.connect(gain);
  gain.connect(fxBus);
  osc.start(t);
  osc2.start(t);
  lfo.start(t);
  sirenNodes = { osc, osc2, lfo, gain, lp };
}
function sirenStop() {
  if (!sirenNodes) return;
  const { osc, osc2, lfo, gain, lp } = sirenNodes;
  sirenNodes = null;
  const t = ctx.currentTime;
  for (const o of [osc, osc2]) {
    const f = Math.max(o.frequency.value, 120);
    o.frequency.cancelScheduledValues(t);
    o.frequency.setValueAtTime(f, t);
    o.frequency.exponentialRampToValueAtTime(110, t + 0.9);
  }
  lp.frequency.cancelScheduledValues(t);
  lp.frequency.setValueAtTime(lp.frequency.value, t);
  lp.frequency.exponentialRampToValueAtTime(400, t + 0.9);
  gain.gain.cancelScheduledValues(t);
  gain.gain.setValueAtTime(gain.gain.value, t);
  gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.9);
  osc.stop(t + 0.95);
  osc2.stop(t + 0.95);
  lfo.stop(t + 0.95);
}

// Same slide feel as the siren: one octave per ~110px.
function slideRatio(dy) {
  return Math.max(0.5, Math.min(4, Math.pow(2, dy / 110)));
}

// LASER: swoops down, then holds as one unbroken tone; falls away on release.
let laserNodes = null;
function laserStart() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  if (laserNodes) return;
  const t = ctx.currentTime;
  const car = ctx.createOscillator();
  car.type = 'sawtooth';
  car.frequency.setValueAtTime(3200, t);
  car.frequency.exponentialRampToValueAtTime(880, t + 0.25);
  // Modulator at twice the carrier: metallic, but steady (no audible beating).
  const mod = ctx.createOscillator();
  mod.type = 'sine';
  mod.frequency.setValueAtTime(6400, t);
  mod.frequency.exponentialRampToValueAtTime(1760, t + 0.25);
  const modGain = ctx.createGain();
  modGain.gain.setValueAtTime(1500, t);
  modGain.gain.exponentialRampToValueAtTime(500, t + 0.25);
  mod.connect(modGain);
  modGain.connect(car.frequency);
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 160;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.linearRampToValueAtTime(0.1, t + 0.01);
  car.connect(hp);
  hp.connect(gain);
  gain.connect(fxBus);
  car.start(t);
  mod.start(t);
  laserNodes = { car, mod, modGain, gain, t0: t, ratio: 1 };
}
function laserSlide(dy) {
  if (!laserNodes) return;
  const k = slideRatio(dy);
  if (Math.abs(k - laserNodes.ratio) < 0.005) return;
  laserNodes.ratio = k;
  const t = ctx.currentTime;
  for (const [param, base] of [[laserNodes.car.frequency, 880], [laserNodes.mod.frequency, 1760], [laserNodes.modGain.gain, 500]]) {
    param.cancelScheduledValues(t);
    param.setTargetAtTime(base * k, t, 0.025);
  }
}
function laserStop() {
  if (!laserNodes) return;
  const { car, mod, modGain, gain, t0, ratio } = laserNodes;
  laserNodes = null;
  const rel = Math.max(ctx.currentTime, t0 + 0.25);
  car.frequency.setTargetAtTime(140 * ratio, rel, 0.08);
  mod.frequency.setTargetAtTime(280 * ratio, rel, 0.08);
  modGain.gain.setTargetAtTime(60, rel, 0.08);
  gain.gain.setValueAtTime(0.1, rel);
  gain.gain.exponentialRampToValueAtTime(0.001, rel + 0.25);
  car.stop(rel + 0.27);
  mod.stop(rel + 0.27);
}

function throwStart() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  throwOn = true;
  throwAmt = 0;
  applyThrow();
}
// Feedback is capped at 0.88: the loop filter has a ~1.12 peak, so higher would run away.
function throwSlide(dy) {
  if (!throwOn) return;
  throwAmt = Math.max(0, Math.min(1, dy / 110));
  applyThrow();
}
function throwStop() {
  if (!throwOn) return;
  throwOn = false;
  throwAmt = 0;
  applyThrow();
}
function applyThrow() {
  ramp(delayFb.gain, throwOn ? 0.8 + throwAmt * 0.08 : 0.45);
  channels.forEach((_, i) => applyChannel(i));
  applyMaster();
}

// AIR HORN (reggae DJ style): sustains while held; a quick tap gives one blast.
let airNodes = null;
let airCurve = null;
function airStart() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  if (airNodes) return;
  const t = ctx.currentTime;
  if (!airCurve) {
    airCurve = new Float32Array(1024);
    for (let i = 0; i < airCurve.length; i++) airCurve[i] = Math.tanh(((i / 511.5) - 1) * 3);
  }
  const drive = ctx.createGain();
  drive.gain.value = 0.55;
  const shaper = ctx.createWaveShaper();
  shaper.curve = airCurve;
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 350;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 4200;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.linearRampToValueAtTime(0.085, t + 0.012);
  drive.connect(shaper);
  shaper.connect(hp);
  hp.connect(lp);
  lp.connect(gain);
  gain.connect(fxBus);
  // Three trumpets give the air-horn bite.
  const voices = [];
  for (const f of [466, 554, 698]) {
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(f * 0.94, t);
    o.frequency.exponentialRampToValueAtTime(f, t + 0.035);
    o.connect(drive);
    o.start(t);
    voices.push({ o, f });
  }
  airNodes = { voices, gain, t0: t, ratio: 1 };
}
function airSlide(dy) {
  if (!airNodes) return;
  const k = Math.max(0.6, Math.min(2.2, slideRatio(dy)));
  if (Math.abs(k - airNodes.ratio) < 0.005) return;
  airNodes.ratio = k;
  const t = ctx.currentTime;
  for (const { o, f } of airNodes.voices) {
    o.frequency.cancelScheduledValues(t);
    o.frequency.setTargetAtTime(f * k, t, 0.025);
  }
}
function airStop() {
  if (!airNodes) return;
  const { voices, gain, t0 } = airNodes;
  airNodes = null;
  const rel = Math.max(ctx.currentTime, t0 + 0.42);
  gain.gain.setValueAtTime(0.085, rel);
  gain.gain.exponentialRampToValueAtTime(0.001, rel + 0.06);
  voices.forEach(({ o }) => o.stop(rel + 0.08));
}

// SCRATCH: real turntable recordings (CC0, freesound.org 527374 and 683321), completely dry.
// Short press plays the quick scratch on release; holding plays the long one. Never repeats.
const SCRATCH_HOLD_MS = 250;
const scratchData = {};
const scratchBuffers = {};
for (const name of ['short', 'long']) {
  scratchData[name] = fetch('assets/scratch_' + name + '.mp3')
    .then((res) => (res.ok ? res.arrayBuffer() : null))
    .catch(() => null);
}
function playScratchSample(name) {
  if (!scratchBuffers[name]) {
    scratchBuffers[name] = scratchData[name].then((data) => data && new Promise((ok, ng) => ctx.decodeAudioData(data.slice(0), ok, ng)));
  }
  scratchBuffers[name].then((buffer) => {
    if (!buffer) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.4;
    src.connect(gain);
    gain.connect(masterGain);
    src.start();
  });
}
let scratchTimer = null;
function scratchStart() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  clearTimeout(scratchTimer);
  scratchTimer = setTimeout(() => { scratchTimer = null; playScratchSample('long'); }, SCRATCH_HOLD_MS);
}
function scratchStop() {
  if (!scratchTimer) return;
  clearTimeout(scratchTimer);
  scratchTimer = null;
  playScratchSample('short');
}

function playBoom() {
  ensureCtx();
  if (ctx.state === 'suspended') ctx.resume();
  const t = ctx.currentTime;
  // Noise burst through a closing lowpass.
  const noise = ctx.createBufferSource();
  noise.buffer = getNoiseBuffer();
  noise.loop = true;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(900, t);
  lp.frequency.exponentialRampToValueAtTime(60, t + 1.1);
  const noiseGain = ctx.createGain();
  noiseGain.gain.setValueAtTime(0.9, t);
  noiseGain.gain.exponentialRampToValueAtTime(0.001, t + 1.4);
  noise.connect(lp);
  lp.connect(noiseGain);
  noiseGain.connect(fxBus);
  const boomSend = ctx.createGain();
  boomSend.gain.value = 1.1;
  noiseGain.connect(boomSend);
  boomSend.connect(boomConvolver);
  noise.start(t);
  noise.stop(t + 1.5);
  // Sub drop underneath.
  const sub = ctx.createOscillator();
  sub.type = 'sine';
  sub.frequency.setValueAtTime(130, t);
  sub.frequency.exponentialRampToValueAtTime(28, t + 0.9);
  const subGain = ctx.createGain();
  subGain.gain.setValueAtTime(0.8, t);
  subGain.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
  sub.connect(subGain);
  subGain.connect(fxBus);
  const subSend = ctx.createGain();
  subSend.gain.value = 0.7;
  subGain.connect(subSend);
  subSend.connect(boomConvolver);
  sub.start(t);
  sub.stop(t + 1.2);
}

/* ---------- UI construction ---------- */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function buildChannels() {
  const wrap = $('channels');
  channels.forEach((ch, i) => {
    const pad = el('div', 'pad');
    pad.style.setProperty('--accent', ACCENTS[i % 3]);
    pad.tabIndex = 0;
    pad.setAttribute('role', 'button');
    pad.setAttribute('aria-label', ch.label + ' チャンネル。タップでON/OFF、上下スワイプでレベル');
    const fill = el('div', 'fill');
    const head = el('div', 'pad-head');
    const label = el('div', 'pad-label', ch.label);
    const value = el('div', 'pad-value');
    const soloBtn = el('button', 'solo-btn', 'SOLO');
    soloBtn.type = 'button';
    soloBtn.setAttribute('aria-label', ch.label + ' ソロ');
    head.append(label, value);
    const state = el('div', 'pad-state');
    const fxRow = el('div', 'pad-fx');
    fxRow.appendChild(soloBtn);
    pad.append(fill, head, state, fxRow);
    wrap.appendChild(pad);

    const render = () => {
      fill.style.height = Math.round(ch.level * 100) + '%';
      value.textContent = Math.round(ch.level * 100) + '%';
      pad.classList.toggle('off', !ch.on);
      pad.classList.toggle('solo', ch.solo);
      soloBtn.classList.toggle('on', ch.solo);
      soloBtn.setAttribute('aria-pressed', String(ch.solo));
      pad.setAttribute('aria-pressed', String(ch.on));
    };
    bindSwipe(pad, {
      ignoreSelector: '.fx-btn, .solo-btn',
      getNorm: () => ch.level,
      setNorm: (n) => { ch.level = n; if (n > 0) ch.on = true; render(); applyChannel(i); },
      onTap: () => { ch.on = !ch.on; render(); applyChannel(i); },
    });

    soloBtn.addEventListener('click', () => {
      ch.solo = !ch.solo;
      channels.forEach((_, j) => applyChannel(j));
      document.querySelectorAll('#channels .pad').forEach((p) => p.dispatchEvent(new CustomEvent('rerender')));
    });
    pad.addEventListener('rerender', render);

    const fxDefs = [
      { key: 'rev', label: 'REV',
        getNorm: () => ch.rev.amount,
        setNorm: (n) => { ch.rev.amount = n; ch.rev.on = n > 0; },
        valText: () => Math.round(ch.rev.amount * 100) + '%' },
      { key: 'dly', label: 'DLY',
        getNorm: () => ch.dly.amount,
        setNorm: (n) => { ch.dly.amount = n; ch.dly.on = n > 0; },
        valText: () => Math.round(ch.dly.amount * 100) + '%' },
      { key: 'bpf', label: 'BPF',
        getNorm: () => freqToNorm(ch.bpf.freq),
        setNorm: (n) => { ch.bpf.freq = normToFreq(n); ch.bpf.on = true; },
        valText: () => fmtFreq(ch.bpf.freq) },
    ];
    for (const def of fxDefs) {
      const btn = el('button', 'fx-btn');
      btn.type = 'button';
      btn.setAttribute('aria-label', ch.label + ' ' + def.label);
      const name = el('span', null, def.label);
      const val = el('span', 'fx-val');
      const fxFill = el('span', 'fx-fill');
      btn.append(name, val, fxFill);
      fxRow.appendChild(btn);
      const renderFx = () => {
        const stateObj = ch[def.key];
        btn.classList.toggle('on', stateObj.on);
        btn.setAttribute('aria-pressed', String(stateObj.on));
        val.textContent = def.valText();
        fxFill.style.width = Math.round(def.getNorm() * 100) + '%';
      };
      bindSwipe(btn, {
        getNorm: def.getNorm,
        setNorm: (n) => { def.setNorm(n); renderFx(); applyChannel(i); },
        onTap: () => { ch[def.key].on = !ch[def.key].on; renderFx(); applyChannel(i); },
      });
      renderFx();
    }
    render();
  });
}

function buildMaster() {
  const wrap = $('master');
  const defs = [
    { label: 'TIME', accent: ACCENTS[2],
      getNorm: () => msToNorm(master.time.ms),
      setNorm: (n) => { master.time.ms = normToMs(n); },
      onTap: tapTempo,
      isOn: () => true,
      valText: () => Math.round(60000 / master.time.ms) + 'BPM' },
    { label: 'MST', accent: ACCENTS[1],
      getNorm: () => master.mst.level,
      setNorm: (n) => { master.mst.level = n; if (n > 0) master.mst.on = true; },
      onTap: () => { master.mst.on = !master.mst.on; },
      isOn: () => master.mst.on,
      valText: () => Math.round(master.mst.level * 100) + '%' },
  ];
  for (const def of defs) {
    const pad = el('div', 'pad');
    pad.style.setProperty('--accent', def.accent);
    pad.tabIndex = 0;
    pad.setAttribute('role', 'button');
    pad.setAttribute('aria-label', 'マスター ' + def.label);
    const fill = el('div', 'fill');
    const head = el('div', 'pad-head');
    head.append(el('div', 'pad-label', def.label));
    const value = el('div', 'pad-value');
    head.appendChild(value);
    const state = el('div', 'pad-state');
    pad.append(fill, head, state);
    wrap.appendChild(pad);
    const render = () => {
      fill.style.height = Math.round(def.getNorm() * 100) + '%';
      value.textContent = def.valText();
      pad.classList.toggle('off', !def.isOn());
      pad.setAttribute('aria-pressed', String(def.isOn()));
    };
    def.render = render;
    bindSwipe(pad, {
      getNorm: def.getNorm,
      setNorm: (n) => { def.setNorm(n); render(); applyMaster(); },
      onTap: () => { def.onTap(); render(); applyMaster(); },
    });
    render();
  }
  buildMaster.defs = defs;
}

function resetAll() {
  channels.forEach((ch) => {
    ch.on = true;
    ch.solo = false;
    ch.level = 0.78;
    ch.rev = { on: false, amount: 0.55 };
    ch.dly = { on: false, amount: 0.55 };
    ch.bpf = { on: false, freq: 900 };
  });
  master.rev = { on: true, amount: 0.8 };
  master.dly = { on: true, amount: 0.75 };
  master.time = { ms: 375 };
  master.mst = { on: true, level: 0.85 };
  stopHeldFx();
  $('channels').replaceChildren();
  $('master').replaceChildren();
  buildChannels();
  buildMaster();
  channels.forEach((_, i) => applyChannel(i));
  applyMaster();
  showToast('すべて初期設定に戻しました');
}

let tapTimes = [];
function tapTempo() {
  const now = performance.now();
  tapTimes = tapTimes.filter((t) => now - t < 2200);
  tapTimes.push(now);
  if (tapTimes.length >= 2) {
    const intervals = [];
    for (let i = 1; i < tapTimes.length; i++) intervals.push(tapTimes[i] - tapTimes[i - 1]);
    const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    master.time.ms = Math.min(TIME_MAX, Math.max(TIME_MIN, Math.round(avg)));
  }
}

function stopHeldFx() {
  sirenStop();
  airStop();
  clearTimeout(scratchTimer);
  scratchTimer = null;
  laserStop();
  throwStop();
}

function buildFxPads() {
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopHeldFx(); });
  const wrap = $('fxPads');
  const defs = [
    { label: 'SIREN', accent: ACCENTS[2], hold: true, start: sirenStart, stop: sirenStop, slide: sirenSlide },
    { label: 'AIR HORN', accent: ACCENTS[0], hold: true, start: airStart, stop: airStop, slide: airSlide },
    { label: 'THROW', accent: ACCENTS[1], hold: true, start: throwStart, stop: throwStop, slide: throwSlide },
    { label: 'LASER', accent: ACCENTS[2], hold: true, start: laserStart, stop: laserStop, slide: laserSlide },
    { label: 'SCRATCH', accent: ACCENTS[0], hold: true, start: scratchStart, stop: scratchStop },
    { label: 'BOOM', accent: ACCENTS[2], action: playBoom },
  ];
  for (const def of defs) {
    const btn = el('button', 'fx-pad', def.label);
    btn.type = 'button';
    btn.style.setProperty('--accent', def.accent);
    btn.setAttribute('aria-label', '効果音 ' + def.label);
    if (def.hold) {
      let y0 = 0;
      let down = false;
      const start = (e) => {
        e.preventDefault();
        down = true;
        y0 = e.clientY;
        try { btn.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
        btn.classList.add('held');
        def.start();
      };
      if (def.slide) {
        btn.addEventListener('pointermove', (e) => { if (down) def.slide(y0 - e.clientY); });
      }
      const stop = () => { down = false; btn.classList.remove('held'); def.stop(); };
      btn.addEventListener('pointerdown', start);
      btn.addEventListener('pointerup', stop);
      btn.addEventListener('pointerleave', stop);
      btn.addEventListener('pointercancel', stop);
      btn.addEventListener('contextmenu', (e) => e.preventDefault());
    } else {
      btn.addEventListener('click', def.action);
    }
    wrap.appendChild(btn);
  }
}

/* ---------- Share & home-screen install ---------- */
let toastTimer = null;
function showToast(message, ms = 2600) {
  const toast = $('toast');
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, ms);
}

// One-time gentle tip: the mixer is easier to play in landscape.
function maybeShowLandscapeTip() {
  const portrait = window.matchMedia('(orientation: portrait)').matches;
  if (!portrait || window.innerWidth > 700) return;
  try {
    if (localStorage.getItem('bbdw_landscape_tip')) return;
    localStorage.setItem('bbdw_landscape_tip', '1');
  } catch (_) { /* private mode: show anyway */ }
  setTimeout(() => showToast('スマホを横向きにすると操作しやすいです', 5000), 1500);
}

async function shareApp() {
  const data = {
    title: 'Bluebird Amami Dubwise',
    text: '奄美のシマウタバンド Bluebird Amami の全14曲をダブミックスできるWebアプリ',
    url: window.location.href,
  };
  if (navigator.share) {
    try {
      await navigator.share(data);
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return; // user cancelled
    }
  }
  try {
    await navigator.clipboard.writeText(data.url);
    showToast('リンクをコピーしました');
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = data.url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
    showToast(ok ? 'リンクをコピーしました' : 'リンク: ' + data.url);
  }
}

let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  $('installNowBtn').hidden = false;
});

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;
}

function initShareAndInstall() {
  $('shareBtn').addEventListener('click', shareApp);
  const installBtn = $('installBtn');
  if (isStandalone()) {
    installBtn.hidden = true; // already launched from the home screen
  }
  const panel = $('installPanel');
  installBtn.addEventListener('click', () => {
    if (deferredInstallPrompt) $('installNowBtn').hidden = false;
    panel.hidden = false;
  });
  $('installCloseBtn').addEventListener('click', () => { panel.hidden = true; });
  panel.addEventListener('click', (e) => {
    if (e.target === panel) panel.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') panel.hidden = true;
  });
  $('installNowBtn').addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    try { await deferredInstallPrompt.userChoice; } catch (_) { /* noop */ }
    deferredInstallPrompt = null;
    $('installNowBtn').hidden = true;
    panel.hidden = true;
  });
}

/* ---------- Init ---------- */
function init() {
  const select = $('songSelect');
  SONGS.forEach((song, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = (i + 1) + '. ' + song.title;
    select.appendChild(opt);
  });
  select.addEventListener('change', () => loadSong(Number(select.value)));
  $('prevSong').addEventListener('click', () => loadSong(songIndex - 1));
  $('nextSong').addEventListener('click', () => loadSong(songIndex + 1));

  $('playBtn').addEventListener('click', () => {
    if (!buffersByStem) return;
    if (playing) pausePlayback();
    else startAt(pausedOffset >= duration - 0.05 ? 0 : pausedOffset);
  });
  $('stopBtn').addEventListener('click', () => stopPlayback(true));

  const seekBar = $('seekBar');
  seekBar.addEventListener('input', () => {
    scrubbing = true;
    $('elapsed').textContent = fmtTime((Number(seekBar.value) / 1000) * duration);
  });
  seekBar.addEventListener('change', () => {
    const target = (Number(seekBar.value) / 1000) * duration;
    scrubbing = false;
    if (!buffersByStem) return;
    if (playing) startAt(Math.min(target, duration - 0.05));
    else {
      pausedOffset = target;
      updateTimeUI(pausedOffset);
    }
  });

  $('resetBtn').addEventListener('click', resetAll);
  buildChannels();
  buildMaster();
  buildFxPads();
  initShareAndInstall();
  maybeShowLandscapeTip();
  updatePlayUI();
  requestAnimationFrame(tick);
  loadSong(0);

  initUpdateCheck();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then((reg) => { try { reg.update(); } catch (_) { /* noop */ } })
      .catch(() => { /* shell cache is optional */ });
  }
}

/* ---------- Forced update ---------- */
/* version.json on the server is compared with APP_VERSION on launch and
   whenever the app comes back to the foreground. Bump both together. */
const APP_VERSION = 20;

async function checkVersion() {
  try {
    const res = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return;
    const { version } = await res.json();
    if (version > APP_VERSION) $('updatePanel').hidden = false;
  } catch (_) { /* offline: keep using the current version */ }
}

async function applyUpdate() {
  const btn = $('updateBtn');
  btn.disabled = true;
  btn.textContent = '更新中…';
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('bluebird-dubwise-')).map((k) => caches.delete(k)));
    }
    const files = ['./', 'index.html', 'style.css', 'app.js', 'sw.js'];
    await Promise.all(files.map((f) => fetch(f, { cache: 'reload' })));
  } catch (_) { /* reload anyway */ }
  location.reload();
}

function initUpdateCheck() {
  $('updateBtn').addEventListener('click', applyUpdate);
  $('updateShareBtn').addEventListener('click', shareApp);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) checkVersion(); });
  checkVersion();
}

document.addEventListener('DOMContentLoaded', init);

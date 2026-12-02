import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadRubberBand, offlineStretch } from '../src/shared/rubberband-core.mjs';
import { PlayerCore } from '../src/shared/player-core.mjs';

const require = createRequire(import.meta.url);
const wasmPath = path.join(path.dirname(require.resolve('rubberband-wasm')), 'rubberband.wasm');

const SR = 48000;

function sine(freq, seconds, sr = SR) {
  const n = Math.round(seconds * sr);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / sr);
  return a;
}

/** Dominant frequency estimate via zero crossings on a steady segment. */
function estimateFreq(x, sr = SR) {
  const start = Math.floor(x.length * 0.3);
  const end = Math.floor(x.length * 0.7);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) if (x[i - 1] < 0 && x[i] >= 0) crossings++;
  return crossings / ((end - start) / sr);
}

function rms(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

const rb = await loadRubberBand(await readFile(wasmPath));

function renderAll(player, maxFrames) {
  const outL = [];
  const outR = [];
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  let total = 0;
  while (total < maxFrames) {
    const more = player.render(L, R, 128);
    outL.push(L.slice());
    outR.push(R.slice());
    total += 128;
    if (!more) break;
  }
  const join = (parts) => {
    const a = new Float32Array(parts.length * 128);
    parts.forEach((p, i) => a.set(p, i * 128));
    return a;
  };
  return { L: join(outL), R: join(outR) };
}

for (const quality of ['high', 'standard']) {
  test(`real-time player (${quality}): +12 semitones doubles the frequency, fast enough`, () => {
    const p = new PlayerCore(rb, SR);
    p.setQuality(quality, true);
    const src = sine(440, 10);
    p.setStems([{ id: 'mix', data: [src, src] }]);
    p.setPitch(12);
    p.play();
    const t0 = performance.now();
    const { L } = renderAll(p, SR * 12);
    const elapsed = (performance.now() - t0) / 1000;
    const speed = 10 / elapsed;
    console.log(`  ${quality}: ${speed.toFixed(1)}x real time, out ${(L.length / SR).toFixed(2)} s, f=${estimateFreq(L).toFixed(1)} Hz`);
    // Shared CI machines can be slower than real time: the app then falls back
    // to the standard engine by itself. The speed is only enforced locally.
    if (!process.env.CI) assert.ok(speed > 1.5, `too slow for real time: ${speed.toFixed(2)}x`);
    assert.ok(Math.abs(estimateFreq(L) - 880) < 15, `frequency ${estimateFreq(L)}`);
    assert.ok(Math.abs(L.length / SR - 10) < 0.3, `duration ${L.length / SR}`);
    p.destroy();
  });
}

test('real-time player: tempo 0.8 lengthens by 25% and keeps pitch', () => {
  const p = new PlayerCore(rb, SR);
  const src = sine(440, 6);
  p.setStems([{ id: 'mix', data: [src, src] }]);
  p.setTempo(0.8);
  p.play();
  const { L } = renderAll(p, SR * 12);
  assert.ok(Math.abs(L.length / SR - 7.5) < 0.3, `duration ${L.length / SR}`);
  assert.ok(Math.abs(estimateFreq(L) - 440) < 10, `frequency ${estimateFreq(L)}`);
  p.destroy();
});

test('real-time player: bypass is bit-exact, gains and seek work, position tracks', () => {
  const p = new PlayerCore(rb, SR);
  const a = sine(440, 2);
  const b = sine(660, 2);
  p.setStems([
    { id: 'voice', data: [a, a] },
    { id: 'music', data: [b, b] },
  ]);
  p.setGain('voice', 0);
  p.play();
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  p.render(L, R, 128); // fade-in (256 frames)
  p.render(L, R, 128);
  p.render(L, R, 128);
  // voice muted: output equals music only, bit-exact
  for (let i = 0; i < 128; i++) assert.ok(Math.abs(L[i] - b[256 + i]) < 1e-6);
  p.seek(SR);
  assert.equal(p.position, SR);
  p.setPitch(2); // switches to Rubber Band at the same position
  for (let k = 0; k < 100; k++) p.render(L, R, 128);
  const pos = p.position;
  assert.ok(Math.abs(pos - (SR + 100 * 128)) < 0.05 * SR, `position ${pos}`);
  assert.ok(rms(L) > 0.1, 'stretched output is audible');
  p.destroy();
});

test('real-time player: switching back to 0/100% returns to bypass at the right position', () => {
  const p = new PlayerCore(rb, SR);
  const a = sine(440, 4);
  p.setStems([{ id: 'mix', data: [a, a] }]);
  p.setTempo(1.25);
  p.play();
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  for (let k = 0; k < 375; k++) p.render(L, R, 128); // 1 s of output = 1.25 s of source
  p.setTempo(1);
  assert.equal(p.bypass, true);
  assert.ok(Math.abs(p.position - 1.25 * SR) < 0.05 * SR, `position ${p.position}`);
  p.destroy();
});

test('offline stretch: pitch and duration are correct', () => {
  const src = sine(440, 8);
  const t0 = performance.now();
  const out = offlineStretch(rb, [src, src], { sampleRate: SR, semitones: -5, tempo: 1.2 });
  const elapsed = (performance.now() - t0) / 1000;
  console.log(`  offline: ${(8 / elapsed).toFixed(1)}x real time`);
  const expectedF = 440 * Math.pow(2, -5 / 12);
  assert.ok(Math.abs(out[0].length / SR - 8 / 1.2) < 0.1, `duration ${out[0].length / SR}`);
  assert.ok(Math.abs(estimateFreq(out[0]) - expectedF) < 8, `frequency ${estimateFreq(out[0])} vs ${expectedF}`);
});

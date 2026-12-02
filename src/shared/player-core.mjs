// Real-time playback engine: mixes the stems, applies pitch/tempo with
// Rubber Band (real-time mode) and renders blocks of audio.
// Used by the AudioWorklet (karaoke-worklet.js) and by Node tests.

import { RBOption, Stretcher, semitonesToScale } from './rubberband-core.mjs';

const BLOCK = 4096;
const FADE_FRAMES = 256;

export class PlayerCore {
  /**
   * @param {object} rb loaded Rubber Band module (loadRubberBand)
   * @param {number} sampleRate
   */
  constructor(rb, sampleRate) {
    this.rb = rb;
    this.sampleRate = sampleRate;
    this.stems = []; // { id, data: [L, R], gain, prevGain }
    this.length = 0;
    this.pos = 0; // next source frame to read
    this.playing = false;
    this.semitones = 0;
    this.tempo = 1;
    this.quality = 'high'; // 'high' (R3 finer engine) | 'standard' (R2 faster engine)
    this.formant = true;
    this.stretcher = null;
    this.bypass = true;
    this.toDrop = 0;
    this.inputDone = false;
    this.fadeIn = 0;
    this.onEnded = () => {};
    this.mixL = new Float32Array(BLOCK);
    this.mixR = new Float32Array(BLOCK);
  }

  /** stems: [{ id, data: [Float32Array L, Float32Array R?], gain }] */
  setStems(stems) {
    this.stems = stems.map((s) => ({
      id: s.id,
      data: s.data.length > 1 ? s.data : [s.data[0], s.data[0]],
      gain: s.gain ?? 1,
      prevGain: s.gain ?? 1,
    }));
    this.length = this.stems.reduce((m, s) => Math.max(m, s.data[0].length), 0);
    this.pos = 0;
    this.playing = false;
    this._restart();
  }

  setGain(id, gain) {
    const s = this.stems.find((x) => x.id === id);
    if (s) s.gain = Math.max(0, Math.min(1, gain));
  }

  setPitch(semitones) {
    const wasBypass = this.bypass;
    this.semitones = semitones;
    if (this.stretcher) this.stretcher.setPitchScale(semitonesToScale(semitones));
    this._onParamsChanged(wasBypass);
  }

  setTempo(tempo) {
    const wasBypass = this.bypass;
    this.tempo = tempo;
    if (this.stretcher) this.stretcher.setTimeRatio(1 / tempo);
    this._onParamsChanged(wasBypass);
  }

  setQuality(quality, formant) {
    if (quality === this.quality && formant === this.formant) return;
    const here = this.position;
    this.quality = quality;
    this.formant = formant;
    this._destroyStretcher();
    this.pos = here;
    this._restart();
  }

  play() {
    if (this.pos >= this.length) this.seek(0);
    this.playing = true;
  }

  pause() {
    this.playing = false;
  }

  seek(frame) {
    this.pos = Math.max(0, Math.min(this.length, Math.round(frame)));
    this._restart();
  }

  /** Source frame currently heard (approximation good to a few ms). */
  get position() {
    if (this.bypass || !this.stretcher) return this.pos;
    return Math.max(0, Math.min(this.length, this.heard));
  }

  get wantsBypass() {
    return this.semitones === 0 && this.tempo === 1;
  }

  _onParamsChanged(wasBypass) {
    const nowBypass = this.wantsBypass;
    if (wasBypass === nowBypass) return;
    // Switch between direct playback and Rubber Band at the heard position.
    this.pos = Math.round(this.position);
    this._restart();
  }

  _ensureStretcher() {
    if (this.stretcher) return;
    let options = RBOption.ProcessRealTime | RBOption.PitchHighConsistency | RBOption.ChannelsTogether;
    if (this.quality === 'high') options |= RBOption.EngineFiner;
    if (this.formant) options |= RBOption.FormantPreserved;
    this.stretcher = new Stretcher(this.rb, {
      sampleRate: this.sampleRate,
      channels: 2,
      options,
      timeRatio: 1 / this.tempo,
      pitchScale: semitonesToScale(this.semitones),
      blockSize: BLOCK,
    });
  }

  _destroyStretcher() {
    if (this.stretcher) this.stretcher.destroy();
    this.stretcher = null;
  }

  /** Restarts rendering from this.pos (after seek, mode switch, new stems). */
  _restart() {
    this.bypass = this.wantsBypass;
    this.inputDone = false;
    this.toDrop = 0;
    this.heard = this.pos;
    this.fadeIn = FADE_FRAMES;
    for (const s of this.stems) s.prevGain = s.gain;
    if (this.bypass) return;
    this._ensureStretcher();
    const st = this.stretcher;
    st.reset();
    st.setTimeRatio(1 / this.tempo);
    st.setPitchScale(semitonesToScale(this.semitones));
    // Rubber Band 3: feed "preferred start pad" frames of silence, then drop
    // "start delay" output frames so that output is aligned with the input.
    let pad = st.preferredStartPad;
    const views = st.inputViews;
    while (pad > 0) {
      const n = Math.min(pad, BLOCK);
      views[0].fill(0, 0, n);
      views[1].fill(0, 0, n);
      st.process(n, false);
      pad -= n;
    }
    this.toDrop = st.startDelay;
  }

  /** Mixes `n` frames of the stems starting at this.pos into the given arrays. */
  _mix(outL, outR, n) {
    outL.fill(0, 0, n);
    outR.fill(0, 0, n);
    const start = this.pos;
    for (const s of this.stems) {
      const g0 = s.prevGain;
      const g1 = s.gain;
      if (g0 === 0 && g1 === 0) continue;
      const L = s.data[0];
      const R = s.data[1];
      const avail = Math.max(0, Math.min(n, L.length - start));
      const step = (g1 - g0) / n;
      for (let i = 0; i < avail; i++) {
        const g = g0 + step * i;
        outL[i] += L[start + i] * g;
        outR[i] += R[start + i] * g;
      }
      s.prevGain = g1;
    }
    this.pos += n;
  }

  /**
   * Renders `n` frames into outL/outR. Returns false when playback has ended.
   */
  render(outL, outR, n) {
    if (!this.playing || this.length === 0) {
      outL.fill(0);
      outR.fill(0);
      return true;
    }
    let written = 0;
    if (this.bypass) {
      const m = Math.min(n, this.length - this.pos);
      if (m > 0) {
        this._mix(this.mixL, this.mixR, m);
        outL.set(this.mixL.subarray(0, m));
        outR.set(this.mixR.subarray(0, m));
        written = m;
      }
    } else {
      written = this._renderStretched(outL, outR, n);
    }
    if (written < n) {
      outL.fill(0, written);
      outR.fill(0, written);
    }
    this._applyFadeIn(outL, outR, written);
    const ended = this.bypass ? this.pos >= this.length : this.inputDone && written < n;
    if (ended) {
      this.playing = false;
      this.pos = this.length;
      this.onEnded();
      return false;
    }
    return true;
  }

  _renderStretched(outL, outR, n) {
    const st = this.stretcher;
    let written = 0;
    for (let guard = 0; written < n && guard < 256; guard++) {
      const avail = st.available;
      if (avail > 0) {
        if (this.toDrop > 0) {
          this.toDrop -= st.retrieve(Math.min(avail, this.toDrop));
          continue;
        }
        const got = st.retrieve(Math.min(avail, n - written));
        const out = st.outputViews;
        outL.set(out[0].subarray(0, got), written);
        outR.set(out[1].subarray(0, got), written);
        written += got;
        this.heard += got * this.tempo;
        continue;
      }
      if (avail < 0 || this.inputDone) break; // everything has been played
      const req = st.samplesRequired;
      let m = Math.min(req > 0 ? req : 512, BLOCK);
      const remaining = this.length - this.pos;
      const final = m >= remaining;
      if (final) m = remaining;
      const views = st.inputViews;
      this._mix(views[0], views[1], m);
      st.process(m, final);
      if (final) this.inputDone = true;
    }
    return written;
  }

  _applyFadeIn(outL, outR, n) {
    if (this.fadeIn <= 0) return;
    const start = FADE_FRAMES - this.fadeIn;
    const m = Math.min(n, this.fadeIn);
    for (let i = 0; i < m; i++) {
      const g = (start + i) / FADE_FRAMES;
      outL[i] *= g;
      outR[i] *= g;
    }
    this.fadeIn -= m;
  }

  destroy() {
    this._destroyStretcher();
    this.stems = [];
  }
}

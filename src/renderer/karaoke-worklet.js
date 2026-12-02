// AudioWorklet: plays the chunks prepared by engine-worker.mjs.
// No DSP here except a short crossfade when the stream is interrupted
// (seek, pause, pitch/tempo change): the last 256 frames of the old stream
// fade out while the new stream (which starts with its own fade-in) begins.

const FADE = 256;

class KaraokeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.cur = null;
    this.off = 0;
    this.gen = 0;
    this.expecting = false; // a stream is supposed to be playing
    this.started = false; // first chunk of the current generation received
    this.fadeL = new Float32Array(FADE);
    this.fadeR = new Float32Array(FADE);
    this.fadePos = FADE; // FADE = no fade in progress
    this.worker = null;
    this.frames = 0;
    this.lastReport = 0;
    this.underruns = 0;
    this.lastUnderrunReport = -Infinity;
    this.port.onmessage = (e) => {
      if (e.data.type === 'connect') {
        this.worker = e.data.port;
        this.worker.onmessage = (ev) => this.onWorker(ev.data);
      }
    };
  }

  /** Copies the next FADE frames of the current stream into the fade buffer. */
  captureFade() {
    let n = 0;
    let chunk = this.cur;
    let off = this.off;
    let qi = 0;
    if (!chunk) {
      chunk = this.queue[0] || null;
      off = 0;
      qi = 1;
    }
    while (chunk && n < FADE) {
      const k = Math.min(FADE - n, chunk.L.length - off);
      this.fadeL.set(chunk.L.subarray(off, off + k), n);
      this.fadeR.set(chunk.R.subarray(off, off + k), n);
      n += k;
      chunk = this.queue[qi++] || null;
      off = 0;
    }
    if (n === 0) return;
    this.fadeL.fill(0, n);
    this.fadeR.fill(0, n);
    this.fadePos = 0;
  }

  onWorker(m) {
    if (m.type === 'flush') {
      // Keep a fade already in progress (a second flush must not jump back up).
      if (this.fadePos >= FADE && this.started) this.captureFade();
      this.gen = m.gen;
      this.queue = [];
      this.cur = null;
      this.off = 0;
      this.expecting = m.playing;
      this.started = false;
    } else if (m.type === 'chunk' && m.gen === this.gen) {
      this.queue.push(m);
      this.started = true;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    let i = 0;
    while (i < n) {
      if (!this.cur) {
        this.cur = this.queue.shift() || null;
        this.off = 0;
        if (!this.cur) break;
      }
      const c = this.cur;
      const k = Math.min(n - i, c.L.length - this.off);
      L.set(c.L.subarray(this.off, this.off + k), i);
      if (R !== L) R.set(c.R.subarray(this.off, this.off + k), i);
      i += k;
      this.off += k;
      if (this.off >= c.L.length) {
        if (this.worker) {
          this.worker.postMessage({ type: 'consumed', gen: c.gen, frames: c.L.length, heard: c.endPos });
          if (c.last) {
            this.expecting = false;
            this.worker.postMessage({ type: 'ended', gen: c.gen });
          }
        }
        this.cur = null;
      }
    }
    if (i < n) {
      L.fill(0, i);
      if (R !== L) R.fill(0, i);
      if (this.expecting && this.started) this.reportUnderrun();
    }
    // Crossfade: add the fading-out tail of the previous stream.
    if (this.fadePos < FADE) {
      const m = Math.min(n, FADE - this.fadePos);
      for (let j = 0; j < m; j++) {
        const g = 1 - (this.fadePos + j) / FADE;
        L[j] += this.fadeL[this.fadePos + j] * g;
        if (R !== L) R[j] += this.fadeR[this.fadePos + j] * g;
      }
      this.fadePos += m;
    }
    this.frames += n;
    this.reportPosition();
    return true;
  }

  reportUnderrun() {
    this.underruns++;
    // currentTime is a global of AudioWorkletGlobalScope
    if (currentTime - this.lastUnderrunReport > 1) {
      this.lastUnderrunReport = currentTime;
      this.port.postMessage({ type: 'underrun', count: this.underruns });
    }
  }

  reportPosition() {
    if (this.frames - this.lastReport < sampleRate / 30) return;
    this.lastReport = this.frames;
    const c = this.cur;
    if (!c) return;
    const pos = c.startPos + ((c.endPos - c.startPos) * this.off) / c.L.length;
    this.port.postMessage({ type: 'position', frame: pos, gen: c.gen });
  }
}

registerProcessor('karaoke-processor', KaraokeProcessor);

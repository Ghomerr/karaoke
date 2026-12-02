// Minimal wrapper around the Rubber Band Library compiled to WebAssembly
// (npm package "rubberband-wasm", GPL). Works in Node (export worker) and in
// an AudioWorkletGlobalScope (real-time playback): no DOM, no fetch, no Node API.

export const RBOption = {
  ProcessOffline: 0x00000000,
  ProcessRealTime: 0x00000001,
  TransientsMixed: 0x00000100,
  TransientsSmooth: 0x00000200,
  PhaseIndependent: 0x00002000,
  WindowShort: 0x00100000,
  SmoothingOn: 0x00800000,
  FormantPreserved: 0x01000000,
  PitchHighQuality: 0x02000000,
  PitchHighConsistency: 0x04000000,
  ChannelsTogether: 0x10000000,
  EngineFiner: 0x20000000,
};

/** Converts a number of semitones into a Rubber Band pitch scale. */
export function semitonesToScale(semitones) {
  return Math.pow(2, semitones / 12);
}

/**
 * Instantiates the Rubber Band wasm module.
 * @param {BufferSource|WebAssembly.Module} wasm bytes or compiled module
 */
export async function loadRubberBand(wasm) {
  let memory = null;
  const ENOSYS = 52;
  const unsupported = () => ENOSYS;
  const imports = {
    env: {
      emscripten_notify_memory_growth: () => {
        /* views are refreshed lazily (see view()) */
      },
    },
    wasi_snapshot_preview1: {
      proc_exit: unsupported,
      fd_read: unsupported,
      fd_seek: unsupported,
      fd_close: unsupported,
      environ_get: unsupported,
      environ_sizes_get: unsupported,
      clock_time_get: unsupported,
      // Rubber Band may print warnings to stderr; swallow them (count bytes).
      fd_write: (fd, iov, iovcnt, pnum) => {
        const u32 = new Uint32Array(memory.buffer);
        let num = 0;
        for (let i = 0; i < iovcnt; i++) num += u32[(iov >> 2) + i * 2 + 1];
        u32[pnum >> 2] = num;
        return 0;
      },
    },
  };
  const result =
    wasm instanceof WebAssembly.Module
      ? { instance: await WebAssembly.instantiate(wasm, imports) }
      : await WebAssembly.instantiate(wasm, imports);
  const ex = result.instance.exports;
  memory = ex.memory;
  ex._initialize();
  return { ex, memory };
}

/**
 * One Rubber Band stretcher instance with pre-allocated wasm buffers.
 * Data is exchanged through `inputViews` / `outputViews` (one Float32Array per
 * channel, `blockSize` long) to avoid allocations in the audio thread.
 */
export class Stretcher {
  constructor(rb, { sampleRate, channels = 2, options = 0, timeRatio = 1, pitchScale = 1, blockSize = 4096 }) {
    this.rb = rb;
    this.ex = rb.ex;
    this.channels = channels;
    this.blockSize = blockSize;
    this.state = this.ex.rb_new(sampleRate, channels, options, timeRatio, pitchScale);
    if (!this.state) throw new Error('rubberband_new a échoué');
    this.ex.rb_set_max_process_size(this.state, blockSize);
    this.inPtrs = [];
    this.outPtrs = [];
    for (let c = 0; c < channels; c++) {
      this.inPtrs.push(this.ex.wasm_malloc(blockSize * 4));
      this.outPtrs.push(this.ex.wasm_malloc(blockSize * 4));
    }
    this.inArray = this.ex.wasm_malloc(channels * 4);
    this.outArray = this.ex.wasm_malloc(channels * 4);
    const u32 = new Uint32Array(rb.memory.buffer);
    for (let c = 0; c < channels; c++) {
      u32[(this.inArray >> 2) + c] = this.inPtrs[c];
      u32[(this.outArray >> 2) + c] = this.outPtrs[c];
    }
    this._buffer = null;
    this._refreshViews();
  }

  _refreshViews() {
    const buf = this.rb.memory.buffer;
    if (buf === this._buffer) return;
    this._buffer = buf;
    this._in = this.inPtrs.map((p) => new Float32Array(buf, p, this.blockSize));
    this._out = this.outPtrs.map((p) => new Float32Array(buf, p, this.blockSize));
  }

  /** Per-channel input buffers to fill before calling process(). */
  get inputViews() {
    this._refreshViews();
    return this._in;
  }

  /** Per-channel output buffers filled by retrieve(). */
  get outputViews() {
    this._refreshViews();
    return this._out;
  }

  setTimeRatio(r) { this.ex.rb_set_time_ratio(this.state, r); }
  setPitchScale(s) { this.ex.rb_set_pitch_scale(this.state, s); }
  setExpectedInputDuration(n) { this.ex.rb_set_expected_input_duration(this.state, n); }
  reset() { this.ex.rb_reset(this.state); }
  get samplesRequired() { return this.ex.rb_get_samples_required(this.state); }
  get preferredStartPad() { return this.ex.rb_get_preferred_start_pad(this.state); }
  get startDelay() { return this.ex.rb_get_start_delay(this.state); }
  /** Number of output frames ready; -1 once everything has been retrieved after a final process(). */
  get available() { return this.ex.rb_available(this.state); }

  /** Processes the first `n` frames of inputViews. */
  process(n, final = false) {
    this.ex.rb_process(this.state, this.inArray, n, final ? 1 : 0);
  }

  /** Studies the first `n` frames of inputViews (offline mode only). */
  study(n, final = false) {
    this.ex.rb_study(this.state, this.inArray, n, final ? 1 : 0);
  }

  /** Retrieves up to `n` (<= blockSize) frames into outputViews; returns the count. */
  retrieve(n) {
    return this.ex.rb_retrieve(this.state, this.outArray, Math.min(n, this.blockSize));
  }

  destroy() {
    if (!this.state) return;
    this.ex.rb_delete(this.state);
    for (const p of [...this.inPtrs, ...this.outPtrs, this.inArray, this.outArray]) this.ex.wasm_free(p);
    this.state = 0;
  }
}

/**
 * High-quality offline stretch of a whole signal (used for export).
 * @param {object} rb loaded module (loadRubberBand)
 * @param {Float32Array[]} input per-channel samples
 * @param {object} opts { sampleRate, semitones, tempo, formant, onProgress(fraction) }
 * @returns {Float32Array[]} per-channel output
 */
export function offlineStretch(rb, input, { sampleRate, semitones = 0, tempo = 1, formant = true, onProgress = () => {} }) {
  const channels = input.length;
  const length = input[0].length;
  const blockSize = 4096;
  let options = RBOption.ProcessOffline | RBOption.EngineFiner | RBOption.ChannelsTogether;
  if (formant) options |= RBOption.FormantPreserved;
  const st = new Stretcher(rb, {
    sampleRate,
    channels,
    options,
    timeRatio: 1 / tempo,
    pitchScale: semitonesToScale(semitones),
    blockSize,
  });
  try {
    st.setExpectedInputDuration(length);
    // Study pass (offline mode looks at the whole signal first).
    for (let pos = 0; pos < length; pos += blockSize) {
      const n = Math.min(blockSize, length - pos);
      const views = st.inputViews;
      for (let c = 0; c < channels; c++) views[c].set(input[c].subarray(pos, pos + n));
      st.study(n, pos + n >= length);
      onProgress(0.15 * ((pos + n) / length));
    }
    const expected = Math.round(length / tempo);
    const out = [];
    for (let c = 0; c < channels; c++) out.push(new Float32Array(expected + blockSize * 4));
    let written = 0;
    const drain = () => {
      for (;;) {
        const avail = st.available;
        if (avail <= 0) return avail;
        const got = st.retrieve(avail);
        if (written + got > out[0].length) {
          // grow (should be rare: output length ~ length / tempo)
          for (let c = 0; c < channels; c++) {
            const bigger = new Float32Array((written + got) * 2);
            bigger.set(out[c].subarray(0, written));
            out[c] = bigger;
          }
        }
        const views = st.outputViews;
        for (let c = 0; c < channels; c++) out[c].set(views[c].subarray(0, got), written);
        written += got;
      }
    };
    for (let pos = 0; pos < length; ) {
      const n = Math.min(blockSize, st.samplesRequired || blockSize, length - pos);
      const views = st.inputViews;
      for (let c = 0; c < channels; c++) views[c].set(input[c].subarray(pos, pos + n));
      pos += n;
      st.process(n, pos >= length);
      drain();
      onProgress(0.15 + 0.85 * (pos / length));
    }
    // Flush remaining output (available() returns -1 once everything is out).
    for (let guard = 0; guard < 10000 && drain() !== -1; guard++) {
      if (st.available === 0) st.process(0, true);
    }
    onProgress(1);
    return out.map((ch) => ch.slice(0, written));
  } finally {
    st.destroy();
  }
}

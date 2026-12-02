// Main-thread side of the audio engine: AudioContext + AudioWorklet (output)
// + module worker (mixing, Rubber Band). Emits 'position', 'ended',
// 'underrun' and 'error' events.

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    this.ctx = null;
    this.node = null;
    this.worker = null;
    this.length = 0; // frames
    this.positionFrame = 0;
    this.playing = false;
    this._pending = new Map();
    this.gen = 0; // generation of the current stream (see engine-worker.mjs)
    this.transportGen = 0; // generation of the last play/pause/seek/load: "ended" older than this is stale
    this._loadId = 0;
  }

  _nextGen() {
    this.gen += 1;
    return this.gen;
  }

  _nextTransportGen() {
    this.transportGen = this._nextGen();
    return this.transportGen;
  }

  get sampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  get duration() {
    return this.length / this.sampleRate;
  }

  get position() {
    return this.positionFrame / this.sampleRate;
  }

  async init() {
    this.ctx = new AudioContext({ latencyHint: 'playback' });
    await this.ctx.audioWorklet.addModule('karaoke-worklet.js');
    this.node = new AudioWorkletNode(this.ctx, 'karaoke-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.node.connect(this.ctx.destination);
    this.node.port.onmessage = (e) => this._onWorklet(e.data);

    this.worker = new Worker('engine-worker.mjs', { type: 'module' });
    this.worker.onmessage = (e) => this._onWorker(e.data);
    this.worker.onerror = (e) => this._emit('error', { message: e.message || 'Erreur du moteur audio' });

    const channel = new MessageChannel();
    this.node.port.postMessage({ type: 'connect', port: channel.port1 }, [channel.port1]);
    const wasm = await (await fetch('../vendor/rubberband.wasm')).arrayBuffer();
    const ready = this._wait('ready');
    this.worker.postMessage({ type: 'init', wasm, sampleRate: this.ctx.sampleRate, port: channel.port2 }, [
      wasm,
      channel.port2,
    ]);
    await ready;
  }

  _emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _wait(type) {
    return new Promise((resolve) => this._pending.set(type, resolve));
  }

  _onWorker(m) {
    const key = m.id !== undefined ? `${m.type}:${m.id}` : m.type;
    const resolve = this._pending.get(key);
    if (resolve) {
      this._pending.delete(key);
      resolve(m);
    }
    if (m.type === 'ended' && m.gen >= this.transportGen) {
      this.playing = false;
      this.positionFrame = this.length;
      this._emit('ended');
    } else if (m.type === 'error') {
      this._emit('error', { message: m.message });
    }
  }

  _onWorklet(m) {
    if (m.type === 'position') {
      if (this.playing && m.gen === this.gen) {
        this.positionFrame = m.frame;
        this._emit('position', { seconds: this.position });
      }
    } else if (m.type === 'underrun') {
      if (this.playing) this._emit('underrun', { count: m.count });
    }
  }

  /** Decodes encoded audio (ArrayBuffer) into planar Float32Arrays. */
  async decode(arrayBuffer) {
    const buf = await this.ctx.decodeAudioData(arrayBuffer);
    const data = [];
    for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) data.push(buf.getChannelData(c).slice());
    return data;
  }

  /**
   * Loads decoded stems: [{ id, data: Float32Array[], gain }].
   * Ownership of the arrays is transferred to the worker.
   */
  async load(stems) {
    this.playing = false;
    const transfer = [];
    for (const s of stems) for (const ch of s.data) transfer.push(ch.buffer);
    const id = ++this._loadId;
    const loaded = this._wait(`loaded:${id}`);
    this.worker.postMessage({ type: 'load', id, gen: this._nextTransportGen(), stems }, transfer);
    const { length } = await loaded;
    if (id !== this._loadId) throw new Error('Chargement remplacé par un autre');
    this.length = length;
    this.positionFrame = 0;
    return this.duration;
  }

  unload() {
    this.playing = false;
    this.length = 0;
    this.positionFrame = 0;
    this.worker.postMessage({ type: 'unload', gen: this._nextTransportGen() });
  }

  async play() {
    if (!this.length) return;
    if (this.ctx.state !== 'running') await this.ctx.resume();
    const msg = { type: 'play', gen: this._nextTransportGen() };
    if (this.positionFrame >= this.length) {
      this.positionFrame = 0;
      msg.frame = 0;
    }
    this.playing = true;
    this.worker.postMessage(msg);
  }

  pause() {
    this.playing = false;
    this.worker.postMessage({ type: 'pause', gen: this._nextTransportGen() });
  }

  seek(seconds) {
    const frame = Math.max(0, Math.min(this.length, Math.round(seconds * this.sampleRate)));
    this.positionFrame = frame;
    this.worker.postMessage({ type: 'seek', frame, gen: this._nextTransportGen() });
    this._emit('position', { seconds: this.position });
  }

  setPitch(semitones) {
    this.worker.postMessage({ type: 'pitch', semitones, gen: this._nextGen() });
  }

  setTempo(tempo) {
    this.worker.postMessage({ type: 'tempo', tempo, gen: this._nextGen() });
  }

  setGain(id, gain) {
    this.worker.postMessage({ type: 'gain', id, gain });
  }

  setQuality(quality, formant) {
    this.worker.postMessage({ type: 'quality', quality, formant, gen: this._nextGen() });
  }
}

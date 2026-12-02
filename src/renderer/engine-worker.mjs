// Dedicated worker: runs the PlayerCore (stem mixing + Rubber Band real-time)
// ahead of time and streams small chunks of audio to the AudioWorklet, which
// only plays them. This keeps heavy DSP off the real-time audio thread.
//
// Every command that interrupts the stream carries a generation number chosen
// by the main thread ("gen"); chunks and position reports are tagged with it so
// stale messages can be ignored everywhere.

import { loadRubberBand } from '../shared/rubberband-core.mjs';
import { PlayerCore } from '../shared/player-core.mjs';

const CHUNK = 1024;
const AHEAD_SECONDS = 0.15;

let player = null;
let port = null; // MessagePort to the worklet
let gen = 0;
let inFlight = 0; // frames sent to the worklet and not yet played
let target = 0;
let heard = 0; // source frame currently heard (reported by the worklet)
let wantPlay = false; // what the user asked for (player.playing turns false at the end of the input)

function post(msg) {
  self.postMessage(msg);
}

function flush(newGen) {
  gen = newGen;
  inFlight = 0;
  port.postMessage({ type: 'flush', gen, playing: wantPlay });
}

/** Produces audio until enough is buffered in the worklet. */
function pump() {
  if (!player || !player.playing) return;
  try {
    while (player.playing && inFlight < target) {
      const L = new Float32Array(CHUNK);
      const R = new Float32Array(CHUNK);
      const startPos = player.position;
      const more = player.render(L, R, CHUNK);
      const endPos = more ? player.position : player.length;
      port.postMessage({ type: 'chunk', gen, L, R, startPos, endPos, last: !more }, [L.buffer, R.buffer]);
      inFlight += CHUNK;
      if (!more) break;
    }
  } catch (err) {
    post({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
}

function ended() {
  wantPlay = false;
  heard = player.length;
  player.pause();
  post({ type: 'ended', gen });
}

/** Restarts rendering exactly where the listener is (after any change). */
function restart(newGen) {
  player.seek(heard);
  if (wantPlay && heard >= player.length) {
    flush(newGen);
    ended();
    return;
  }
  if (wantPlay) player.play();
  else player.pause();
  flush(newGen);
  pump();
}

function onWorkletMessage(m) {
  if (m.gen !== gen) return;
  if (m.type === 'consumed') {
    inFlight = Math.max(0, inFlight - m.frames);
    heard = m.heard;
    pump();
  } else if (m.type === 'ended') {
    ended();
  }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'init': {
        const rb = await loadRubberBand(m.wasm);
        player = new PlayerCore(rb, m.sampleRate);
        target = Math.round(AHEAD_SECONDS * m.sampleRate);
        port = m.port;
        port.onmessage = (ev) => onWorkletMessage(ev.data);
        post({ type: 'ready' });
        break;
      }
      case 'load': {
        wantPlay = false;
        player.pause();
        player.setStems(m.stems);
        heard = 0;
        flush(m.gen);
        post({ type: 'loaded', id: m.id, length: player.length });
        break;
      }
      case 'unload': {
        wantPlay = false;
        player.pause();
        player.setStems([]);
        heard = 0;
        flush(m.gen);
        break;
      }
      case 'play': {
        if (typeof m.frame === 'number') heard = m.frame;
        if (heard >= player.length) heard = 0;
        wantPlay = true;
        restart(m.gen);
        break;
      }
      case 'pause': {
        wantPlay = false;
        restart(m.gen);
        break;
      }
      case 'seek': {
        heard = Math.max(0, Math.min(player.length, m.frame));
        restart(m.gen);
        break;
      }
      case 'pitch': {
        player.setPitch(m.semitones);
        restart(m.gen);
        break;
      }
      case 'tempo': {
        player.setTempo(m.tempo);
        restart(m.gen);
        break;
      }
      case 'quality': {
        player.setQuality(m.quality, m.formant);
        restart(m.gen);
        break;
      }
      case 'gain': {
        // Applied smoothly on the next rendered chunk (~150 ms), no restart.
        player.setGain(m.id, m.gain);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    post({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
};

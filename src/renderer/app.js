// Karaoké — UI logic.
import { AudioEngine } from './audio-engine.js';

const api = window.karaoke;
const $ = (id) => document.getElementById(id);

const STEM_INFO = {
  mix: { label: 'Morceau original', icon: '🎵' },
  vocals: { label: 'Voix', icon: '🎤' },
  instrumental: { label: 'Musique', icon: '🎶' },
  drums: { label: 'Batterie', icon: '🥁' },
  bass: { label: 'Basse', icon: '🎸' },
  other: { label: 'Autres', icon: '🎹' },
};
const MODE_ORDER = {
  karaoke: ['vocals', 'instrumental'],
  full: ['vocals', 'drums', 'bass', 'other'],
};

const PITCH_MIN = -12;
const PITCH_MAX = 12;
const TEMPO_MIN = 50;
const TEMPO_MAX = 150;
const TEMPO_STEP = 5;

const state = {
  file: null, // { path, title, artist }
  stems: [], // { id, path, volume, on }
  mode: null, // null (original) | 'karaoke' | 'full'
  quality: null, // quality of the loaded stems: 'fast' | 'best'
  semitones: 0,
  tempoPct: 100,
  settings: {},
  engine: null,
  loading: false,
  separating: false,
  exporting: false,
  installing: false,
  lastExport: null,
  loadToken: 0,
  underruns: [],
};

const audio = new AudioEngine();
let audioReady = false;

// ------------------------------------------------------------------ helpers

function announce(text) {
  const el = $('announcer');
  el.textContent = '';
  // Re-set on next frame so identical messages are announced again.
  requestAnimationFrame(() => (el.textContent = text));
}

let toastTimer = null;
function toast(text, kind = 'info', ms = 7000) {
  const el = $('toast');
  $('toast-text').textContent = text;
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.hidden = false;
  announce(text);
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function spokenTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return m ? `${m} min ${s} s` : `${s} s`;
}

function semitoneText(n) {
  if (n === 0) return 'tonalité d’origine';
  const abs = Math.abs(n);
  return `${n > 0 ? '+' : '−'}${abs} demi-ton${abs > 1 ? 's' : ''}`;
}

function setProgress(barId, fraction) {
  const bar = $(barId);
  const pct = Math.max(0, Math.min(100, Math.round((fraction || 0) * 100)));
  bar.setAttribute('aria-valuenow', String(pct));
  bar.querySelector('.progress-fill').style.width = `${pct}%`;
}

function setRangeFill(input) {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const pct = ((Number(input.value) - min) / (max - min)) * 100;
  input.style.setProperty('--pct', `${pct}%`);
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

// ------------------------------------------------------------------ rendering

function render() {
  const hasFile = !!state.file;
  $('drop-zone').hidden = hasFile;
  $('song').hidden = !hasFile;
  $('workspace').hidden = !hasFile;
  if (hasFile) {
    $('song-title').textContent = state.file.title;
    $('song').title = state.file.artist ? `${state.file.title} — ${state.file.artist}` : state.file.title;
    $('song-artist').textContent = state.file.artist;
  }
  const canPlay = hasFile && audioReady && !state.loading && audio.length > 0;
  for (const id of ['btn-play', 'btn-start', 'btn-back', 'btn-fwd', 'seek']) $(id).disabled = !canPlay;
  $('loading').hidden = !state.loading;
  renderPlayButton();
  renderPitch();
  renderTempo();
  renderStems();
  renderExport();
  renderDeviceChip();
}

function renderPlayButton() {
  const playing = audio.playing;
  $('play-icon').textContent = playing ? '⏸' : '▶';
  $('play-label').textContent = playing ? 'Pause' : 'Lecture';
  $('btn-play').setAttribute('aria-label', playing ? 'Pause' : 'Lecture');
}

function renderPitch() {
  const n = state.semitones;
  $('pitch-number').textContent = n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0';
  $('pitch-unit').textContent = Math.abs(n) > 1 ? 'demi-tons' : 'demi-ton';
  $('pitch-down').disabled = n <= PITCH_MIN || !state.file;
  $('pitch-up').disabled = n >= PITCH_MAX || !state.file;
  $('pitch-reset').disabled = n === 0;
  $('pitch-value').setAttribute('aria-label', semitoneText(n));
}

function renderTempo() {
  const t = state.tempoPct;
  $('tempo-number').textContent = String(t);
  $('tempo-down').disabled = t <= TEMPO_MIN || !state.file;
  $('tempo-up').disabled = t >= TEMPO_MAX || !state.file;
  $('tempo-reset').disabled = t === 100;
  $('tempo-value').setAttribute('aria-label', `tempo ${t} %`);
}

function shortGpuName(name) {
  return String(name || 'NVIDIA').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '');
}

function renderDeviceChip() {
  const chip = $('device-chip');
  const e = state.engine;
  if (!e) {
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  if (e.installed && (e.cudaOk || e.mpsOk) && !state.settings.forceCpu) {
    chip.textContent = `⚡ ${shortGpuName(e.deviceName)}`;
    chip.title = `Séparation accélérée par la carte graphique ${e.deviceName}`;
  } else if (e.installed) {
    chip.textContent = '🖥️ Séparation sur le processeur';
  } else if (e.detected && e.detected.gpu) {
    chip.textContent = `⚡ ${shortGpuName(e.detected.gpu.name)}`;
    chip.title = `Carte graphique détectée : ${e.detected.gpu.name}`;
  } else {
    chip.textContent = '🖥️ Pas de carte NVIDIA';
  }
}

/** "≈ 3 min" estimate for a separation of the current song. */
function estimateText(quality, mode) {
  const speed = state.engine && state.engine.speed;
  const dur = audio.duration;
  if (!speed || !dur) return '';
  const secs = dur * (speed[`${quality}-${mode}`] || 1) + 10;
  return secs < 60 ? '< 1 min' : `≈ ${Math.round(secs / 60)} min`;
}

function renderStems() {
  const e = state.engine;
  const installed = !!(e && e.installed);
  $('engine-missing').hidden = installed || state.installing;
  $('engine-progress').hidden = !state.installing;
  const separatedKinds = state.mode !== null;
  $('separate-actions').hidden = !installed || state.separating || separatedKinds || !state.file;
  $('separate-progress').hidden = !state.separating;
  $('stems-panel').hidden = !separatedKinds || state.separating;
  $('presets').hidden = !separatedKinds || state.separating;
  $('btn-sep-more').hidden = state.mode !== 'karaoke';
  $('btn-sep-best').hidden = state.quality !== 'fast';
  $('quality-badge').textContent = state.quality === 'best' ? '💎 Haute qualité' : '⚡ Rapide';
  $('quality-badge').hidden = !state.quality;
  if (state.quality === 'fast' && state.mode) {
    $('btn-sep-best-label').textContent = `Améliorer la qualité de la voix (${estimateText('best', state.mode)})`;
  }
  const chosen = state.settings.separationQuality === 'best' ? 'best' : 'fast';
  for (const r of document.querySelectorAll('input[name=sepq-now]')) r.checked = r.value === chosen;
  $('est-fast').textContent = estimateText('fast', 'karaoke');
  $('est-best').textContent = estimateText('best', 'karaoke');
  for (const id of ['btn-sep-karaoke', 'btn-sep-full', 'btn-sep-more', 'btn-sep-best']) $(id).disabled = state.loading || state.separating;

  const unsupportedEngine = !!(e && e.detected && e.detected.choice && e.detected.choice.backend === 'unsupported');
  $('btn-install').hidden = unsupportedEngine;
  if (e && !installed) {
    const d = e.detected;
    $('engine-gpu-note').textContent = unsupportedEngine
      ? `⚠️ ${d.choice.reason}`
      : d && d.choice && d.choice.backend !== 'cpu'
        ? `⚡ ${d.gpu.name} sera utilisée : une chanson se sépare en général en moins d’une minute.`
        : `🖥️ ${d && d.choice ? d.choice.reason : 'Pas de carte NVIDIA'} : la séparation se fera sur le processeur (plusieurs minutes par chanson).`;
  }

  // Presets state
  const on = (id) => state.stems.find((s) => s.id === id)?.on;
  const preset = !separatedKinds
    ? null
    : state.stems.every((s) => s.on)
      ? 'all'
      : !on('vocals') && state.stems.filter((s) => s.id !== 'vocals').every((s) => s.on)
        ? 'karaoke'
        : on('vocals') && state.stems.filter((s) => s.id !== 'vocals').every((s) => !s.on)
          ? 'vocals'
          : null;
  for (const b of document.querySelectorAll('[data-preset]')) {
    b.setAttribute('aria-pressed', String(b.dataset.preset === preset));
  }

  const list = $('stems-list');
  if (list.dataset.key !== stemsKey()) buildStemsList();
  for (const s of state.stems) {
    const li = list.querySelector(`[data-stem="${s.id}"]`);
    if (!li) continue;
    const btn = li.querySelector('.stem-toggle');
    btn.setAttribute('aria-pressed', String(s.on));
    btn.querySelector('.stem-state').textContent = s.on ? 'Activée' : 'Coupée';
    btn.querySelector('.stem-icon').textContent = s.on ? STEM_INFO[s.id].icon : '🔇';
    const range = li.querySelector('input[type=range]');
    range.value = String(Math.round(s.volume * 100));
    range.disabled = !s.on;
    setRangeFill(range);
    li.querySelector('output').textContent = `${Math.round(s.volume * 100)} %`;
  }
}

function stemsKey() {
  return state.stems.map((s) => s.id).join(',');
}

function buildStemsList() {
  const list = $('stems-list');
  list.textContent = '';
  list.dataset.key = stemsKey();
  if (state.mode === null) return;
  for (const s of state.stems) {
    const info = STEM_INFO[s.id];
    const li = document.createElement('li');
    li.className = 'stem';
    li.dataset.stem = s.id;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn stem-toggle';
    btn.innerHTML = `<span class="stem-icon" aria-hidden="true"></span>
      <span class="stem-text"><span class="stem-label"></span><span class="stem-state"></span></span>`;
    btn.querySelector('.stem-label').textContent = info.label;
    btn.addEventListener('click', () => toggleStem(s.id));

    const vol = document.createElement('label');
    vol.className = 'stem-volume';
    const volId = `vol-${s.id}`;
    vol.innerHTML = `<span>Volume</span><input type="range" min="0" max="100" step="5" id="${volId}" /><output for="${volId}"></output>`;
    const range = vol.querySelector('input');
    range.setAttribute('aria-label', `Volume ${info.label}`);
    range.addEventListener('input', () => setStemVolume(s.id, Number(range.value) / 100));

    li.append(btn, vol);
    list.append(li);
  }
}

function renderExport() {
  const format = document.querySelector('input[name=format]:checked').value;
  $('bitrate-group').hidden = format !== 'mp3';
  $('export-stems-wrap').hidden = state.mode === null;
  const perStem = state.mode !== null && $('export-stems').checked;
  $('btn-export-label').textContent = perStem
    ? `Exporter les pistes en ${format.toUpperCase()}`
    : `Exporter en ${format.toUpperCase()}`;
  $('btn-export').disabled = !state.file || state.loading || state.exporting;
  $('btn-open-export').disabled = !state.file || state.loading;
  $('btn-open-export').classList.toggle('busy', state.exporting);
  $('export-progress').hidden = !state.exporting;
  $('export-done').hidden = !state.lastExport || state.exporting;

  const parts = [];
  if (state.semitones) parts.push(semitoneText(state.semitones));
  if (state.tempoPct !== 100) parts.push(`tempo ${state.tempoPct} %`);
  const off = state.stems.filter((s) => !s.on).map((s) => STEM_INFO[s.id].label.toLowerCase());
  if (state.mode !== null && off.length) parts.push(`sans ${off.join(', ')}`);
  $('export-summary').textContent = parts.length
    ? `Le fichier sera enregistré avec : ${parts.join(' · ')}.`
    : 'Enregistre le résultat avec la tonalité, le tempo et les pistes choisis.';
}

// Position display (throttled with requestAnimationFrame)
let seeking = false;
let positionFrame = 0;
function renderPosition(seconds = audio.position) {
  if (positionFrame) return;
  positionFrame = requestAnimationFrame(() => {
    positionFrame = 0;
    const dur = audio.duration;
    $('time-current').textContent = formatTime(seconds);
    $('time-total').textContent = formatTime(dur);
    const seek = $('seek');
    if (!seeking) {
      seek.value = dur ? String(Math.round((seconds / dur) * 1000)) : '0';
      setRangeFill(seek);
    }
    seek.setAttribute('aria-valuetext', `${spokenTime(seconds)} sur ${spokenTime(dur)}`);
  });
}

// ------------------------------------------------------------------ loading songs

async function openFile(path) {
  if (!path) return;
  if (state.separating || state.exporting) {
    toast('Attends la fin de la séparation ou de l’export avant de changer de morceau.', 'info');
    return;
  }
  const info = await api.fileInfo(path);
  if (!info.ok) {
    toast(info.error, 'error');
    return;
  }
  if (state.separating || state.exporting) {
    toast('Attends la fin de la séparation ou de l’export avant de changer de morceau.', 'info');
    return;
  }
  const token = ++state.loadToken;
  if (audioReady) {
    audio.pause();
    audio.unload();
  }
  state.file = { path: info.path, title: info.title, artist: info.artist };
  state.stems = [];
  state.mode = null;
  state.quality = null;
  state.lastExport = null;
  state.loading = true;
  $('loading-text').textContent = 'Chargement du morceau…';
  render();
  renderPosition(0);
  announce(`Chargement de ${info.title}`);
  try {
    if (!audioReady) throw new Error('Le moteur audio n’a pas pu démarrer.');
    // A previous separation of this song is reused automatically.
    const cached = state.engine && state.engine.installed ? await api.cachedStems(info.path) : null;
    if (token !== state.loadToken) return;
    if (cached) {
      await loadStems(cached.stems, cached.mode, { voiceOff: false, token, quality: cached.quality });
      if (token !== state.loadToken) return;
      announce(`${info.title} chargé, avec ses pistes déjà séparées.`);
    } else {
      const buf = await api.readFile(info.path);
      if (token !== state.loadToken) return;
      const data = await audio.decode(buf);
      if (token !== state.loadToken) return;
      state.stems = [{ id: 'mix', path: info.path, volume: 1, on: true }];
      await audio.load([{ id: 'mix', data, gain: 1 }]);
      announce(`${info.title} chargé. Appuie sur Espace pour écouter.`);
    }
    applyAudioParams();
  } catch (err) {
    if (token !== state.loadToken) return;
    state.file = null;
    toast(`Impossible d’ouvrir ce fichier : ${errorText(err)}`, 'error');
  } finally {
    if (token === state.loadToken) {
      state.loading = false;
      render();
      renderPosition(0);
      if (state.file) $('btn-play').focus();
    }
  }
}

/**
 * Loads separated stems, keeping the playback position and play state.
 * stemsMap = { id: path }
 */
async function loadStems(stemsMap, mode, opts) {
  const token = opts.token ?? state.loadToken;
  const wasPlaying = audio.playing;
  const position = audio.position;
  try {
    await loadStemsInner(stemsMap, mode, opts.voiceOff, token, wasPlaying, position);
    if (token === state.loadToken && opts.quality) {
      state.quality = opts.quality;
      render();
    }
  } finally {
    if (token === state.loadToken && state.loading) {
      state.loading = false;
      render();
    }
  }
}

async function loadStemsInner(stemsMap, mode, voiceOff, token, wasPlaying, position) {
  if (wasPlaying) audio.pause();
  state.loading = true;
  $('loading-text').textContent = 'Chargement des pistes…';
  render();
  const ids = MODE_ORDER[mode].filter((id) => stemsMap[id]);
  const decoded = await Promise.all(
    ids.map(async (id) => ({ id, data: await audio.decode(await api.readFile(stemsMap[id])) })),
  );
  if (token !== state.loadToken) return;
  const previous = new Map(state.stems.map((s) => [s.id, s]));
  state.stems = ids.map((id) => {
    const prev = previous.get(id);
    const on = id === 'vocals' && voiceOff ? false : prev ? prev.on : true;
    return { id, path: stemsMap[id], volume: prev ? prev.volume : 1, on };
  });
  state.mode = mode;
  await audio.load(
    decoded.map((d) => {
      const s = state.stems.find((x) => x.id === d.id);
      return { id: d.id, data: d.data, gain: s.on ? s.volume : 0 };
    }),
  );
  applyAudioParams();
  if (position > 0) audio.seek(Math.min(position, audio.duration));
  state.loading = false;
  render();
  if (wasPlaying) await audio.play();
  renderPlayButton();
}

function applyAudioParams() {
  audio.setQuality(state.settings.quality || 'high', state.settings.formant !== false);
  audio.setPitch(state.semitones);
  audio.setTempo(state.tempoPct / 100);
}

// ------------------------------------------------------------------ playback

async function togglePlay() {
  if (!state.file || state.loading || !audio.length) return;
  if (audio.playing) {
    audio.pause();
    announce('Pause');
  } else {
    await audio.play();
    announce('Lecture');
  }
  renderPlayButton();
}

function skip(seconds) {
  if (!audio.length) return;
  audio.seek(Math.max(0, Math.min(audio.duration, audio.position + seconds)));
}

function changePitch(delta) {
  if (!state.file) return;
  const next = Math.max(PITCH_MIN, Math.min(PITCH_MAX, state.semitones + delta));
  if (next === state.semitones) return;
  state.semitones = next;
  audio.setPitch(next);
  renderPitch();
  renderExport();
  announce(`Tonalité : ${semitoneText(next)}`);
}

function resetPitch() {
  if (state.semitones === 0) return;
  state.semitones = 0;
  audio.setPitch(0);
  renderPitch();
  renderExport();
  announce('Tonalité d’origine');
}

function changeTempo(delta) {
  if (!state.file) return;
  const next = Math.max(TEMPO_MIN, Math.min(TEMPO_MAX, state.tempoPct + delta));
  if (next === state.tempoPct) return;
  state.tempoPct = next;
  audio.setTempo(next / 100);
  renderTempo();
  renderExport();
  announce(`Tempo ${next} %`);
}

function resetTempo() {
  if (state.tempoPct === 100) return;
  state.tempoPct = 100;
  audio.setTempo(1);
  renderTempo();
  renderExport();
  announce('Vitesse normale');
}

// ------------------------------------------------------------------ stems

function applyGain(s) {
  audio.setGain(s.id, s.on ? s.volume : 0);
}

function toggleStem(id) {
  const s = state.stems.find((x) => x.id === id);
  if (!s) return;
  s.on = !s.on;
  applyGain(s);
  renderStems();
  renderExport();
  announce(`${STEM_INFO[id].label} ${s.on ? 'activée' : 'coupée'}`);
}

function setStemVolume(id, volume) {
  const s = state.stems.find((x) => x.id === id);
  if (!s) return;
  s.volume = volume;
  applyGain(s);
  renderStems();
}

function applyPreset(preset) {
  for (const s of state.stems) {
    if (preset === 'all') s.on = true;
    else if (preset === 'karaoke') s.on = s.id !== 'vocals';
    else if (preset === 'vocals') s.on = s.id === 'vocals';
    applyGain(s);
  }
  renderStems();
  renderExport();
  announce(
    preset === 'karaoke' ? 'Mode karaoké : voix coupée' : preset === 'vocals' ? 'Voix seule' : 'Toutes les pistes activées',
  );
}

function toggleVoice() {
  if (state.mode === null) {
    toast('Sépare d’abord la voix avec le bouton « Enlever la voix ».', 'info');
    return;
  }
  toggleStem('vocals');
}

// ------------------------------------------------------------------ separation engine

async function refreshEngine() {
  try {
    state.engine = await api.engineStatus();
  } catch (err) {
    state.engine = null;
    console.error(err);
  }
  render();
}

async function startInstall() {
  openSetup({ withEngine: true });
}

/** Installs the separation engine (progress shown in the stems card and in the components screen). */
async function installEngineNow() {
  state.installing = true;
  setProgress('engine-progress-bar', 0);
  $('engine-progress-label').textContent = 'Préparation de l’installation…';
  $('engine-progress-log').textContent = '';
  render();
  $('btn-install-cancel').focus();
  announce('Installation du moteur de séparation commencée');
  const res = await api.installEngine();
  state.installing = false;
  if (res && res.error) {
    if (res.cancelled) toast('Installation annulée.', 'info');
    else toast(`L’installation a échoué : ${res.error}`, 'error', 0);
  } else {
    toast(
      res && (res.cudaOk || res.mpsOk) ? `Moteur installé : ${res.deviceName} sera utilisé pour accélérer.` : 'Moteur installé (mode processeur).',
      'info',
    );
    announce('Moteur de séparation installé');
  }
  await refreshEngine();
  focusAfterOperation();
}

/** Puts the keyboard focus on the most useful visible control after an operation. */
function focusAfterOperation() {
  const candidates = ['#stems-list .stem-toggle', '#btn-sep-karaoke', '#btn-install', '#btn-play', '#btn-open'];
  for (const sel of candidates) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null && !el.disabled) {
      el.focus();
      return;
    }
  }
}

// ------------------------------------------------------------------ components screen

const setup = { status: null, running: false, cancelRequested: false };

function formatBytes(bytes) {
  if (!bytes) return '';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1).replace('.', ',')} Go`;
  return `${Math.max(1, Math.round(bytes / 1e6))} Mo`;
}

async function refreshSetup() {
  setup.status = await api.setupStatus();
  renderSetup();
  return setup.status;
}

function renderSetup() {
  const st = setup.status;
  if (!st) return;
  const s = st.settings;
  $('setup-dir').textContent = s.dataDir;
  $('setup-settings-file').textContent = `Ce choix est mémorisé dans ${st.settingsFile}`;
  const ff = st.ffmpeg;
  $('ffmpeg-size').textContent = ff.size ? formatBytes(ff.size) : '';
  $('ffmpeg-state').textContent = ff.installed ? '✅ Installé' : ff.supported ? '⬇️ À télécharger' : '⚠️ Non disponible';
  $('comp-ffmpeg').classList.toggle('done', ff.installed);
  const e = st.engine;
  const sizes = e.detected && e.detected.sizes;
  const unsupported = !!(e.detected && e.detected.choice && e.detected.choice.backend === 'unsupported');
  $('engine-size').textContent = sizes ? `≈ ${formatBytes(sizes.download)}` : '';
  $('engine-state').textContent = e.installed
    ? '✅ Installé'
    : unsupported
      ? '⚠️ Non disponible'
      : state.installing
        ? '⏳ En cours'
        : 'Facultatif';
  $('comp-engine').classList.toggle('done', e.installed);
  $('setup-engine-wrap').hidden = e.installed || unsupported;
  if (unsupported) {
    $('setup-engine').checked = false;
    $('engine-progress').textContent = e.detected.choice.reason;
  }
  $('opt-cpu').closest('label').hidden = st.platform === 'darwin';
  if (sizes && e.detected.choice) {
    $('setup-engine-label').textContent =
      `Le télécharger aussi (≈ ${formatBytes(sizes.download)}, ≈ ${formatBytes(sizes.disk)} sur le disque — ${e.detected.choice.reason})`;
  }
  const needFfmpeg = !ff.installed && ff.supported;
  const wantEngine = !e.installed && $('setup-engine').checked;
  const total = (needFfmpeg ? ff.size || 0 : 0) + (wantEngine && sizes ? sizes.download : 0);
  $('setup-go').hidden = !needFfmpeg && !wantEngine;
  $('setup-go-label').textContent = total ? `Télécharger (≈ ${formatBytes(total)})` : 'Télécharger';
  $('setup-go').disabled = setup.running;
  $('setup-change').disabled = setup.running;
  $('setup-cancel').hidden = !setup.running;
  $('setup-later').textContent = !needFfmpeg && !wantEngine ? 'Fermer' : 'Plus tard';
}

/** Opens the components screen. */
async function openSetup({ withEngine = false } = {}) {
  const dlg = $('setup-dialog');
  if (withEngine) $('setup-engine').checked = true;
  await refreshSetup();
  if (!dlg.open) dlg.showModal();
  $(setup.status.ffmpeg.installed && !withEngine ? 'setup-later' : 'setup-go').focus();
}

async function runSetup() {
  if (setup.running) return;
  setup.running = true;
  setup.cancelRequested = false;
  renderSetup();
  try {
    const st = setup.status;
    if (!st.ffmpeg.installed) {
      $('ffmpeg-bar').hidden = false;
      $('ffmpeg-progress').textContent = 'Connexion…';
      announce('Téléchargement de FFmpeg');
      const res = await api.installFfmpeg();
      if (res.error) {
        $('ffmpeg-progress').textContent = res.cancelled ? 'Annulé.' : `Échec : ${res.error}`;
        if (!res.cancelled) toast(`Le téléchargement de FFmpeg a échoué : ${res.error}`, 'error', 0);
        return;
      }
      $('ffmpeg-progress').textContent = 'Installé.';
      announce('FFmpeg installé');
    }
    await refreshSetup();
    if (!setup.cancelRequested && !setup.status.engine.installed && $('setup-engine').checked) {
      $('engine-bar').hidden = false;
      await installEngineNow();
    }
  } finally {
    setup.running = false;
    await refreshSetup();
    await refreshEngine();
    const st = setup.status;
    if (st.ffmpeg.installed && (st.engine.installed || !$('setup-engine').checked)) {
      announce('Tous les composants demandés sont installés.');
      $('setup-later').focus();
    }
  }
}

async function runSeparation(mode, quality) {
  if (!state.file || state.separating) return;
  if (!quality) quality = state.settings.separationQuality === 'best' ? 'best' : 'fast';
  const token = state.loadToken;
  const file = state.file.path;
  state.separating = true;
  setProgress('separate-progress-bar', 0);
  $('separate-progress-label').textContent = 'Préparation…';
  $('separate-progress-detail').textContent = '';
  render();
  $('btn-sep-cancel').focus();
  announce(mode === 'karaoke' ? 'Séparation de la voix en cours' : 'Séparation des instruments en cours');
  const started = Date.now();
  let res;
  try {
    res = await api.separate(file, mode, quality);
  } finally {
    state.separating = false;
  }
  if (token !== state.loadToken) {
    render(); // another song was opened meanwhile
    return;
  }
  if (res.code === 'FFMPEG_MISSING') {
    render();
    openSetup();
    return;
  }
  if (res.error) {
    render();
    focusAfterOperation();
    if (res.cancelled) toast('Séparation annulée.', 'info');
    else toast(`La séparation a échoué : ${res.error}`, 'error', 0);
    return;
  }
  const prevMode = state.mode;
  try {
    await loadStems(res.stems, mode, { voiceOff: mode === 'karaoke' && state.mode === null, token, quality: res.quality });
  } catch (err) {
    if (token !== state.loadToken) return;
    toast(`Impossible de charger les pistes : ${errorText(err)}`, 'error');
    render();
    focusAfterOperation();
    return;
  }
  if (token !== state.loadToken) return;
  focusAfterOperation();
  refreshEngine();
  const secs = Math.round((Date.now() - started) / 1000);
  const msg =
    quality === 'best' && res.quality === 'best' && prevMode === mode && !res.cached
      ? 'Séparation haute qualité terminée.'
      : mode === 'karaoke'
        ? 'Voix séparée ! Elle est coupée : tu entends la version karaoké.'
        : 'Instruments séparés ! Active ou coupe chaque piste.';
  toast(res.cached ? msg : `${msg} (${secs} s)`, 'info');
  announce(msg);
}

// ------------------------------------------------------------------ export

async function startExport() {
  if (!state.file || state.exporting) return;
  const format = document.querySelector('input[name=format]:checked').value;
  const bitrate = Number(document.querySelector('input[name=bitrate]:checked').value);
  const perStem = state.mode !== null && $('export-stems').checked;
  const stems = state.stems.map((s) => ({ id: s.id, path: s.path, gain: s.on ? s.volume : 0 }));
  if (!stems.some((s) => s.gain > 0)) {
    toast('Toutes les pistes sont coupées : il n’y a rien à exporter.', 'error');
    return;
  }
  state.exporting = true;
  state.lastExport = null;
  setProgress('export-progress-bar', 0);
  $('export-progress-label').textContent = 'Préparation de l’export…';
  renderExport();
  $('btn-export-cancel').focus();
  const res = await api.exportAudio({
    sourcePath: state.file.path,
    title: state.file.title,
    artist: state.file.artist,
    stems,
    semitones: state.semitones,
    tempo: state.tempoPct / 100,
    format,
    bitrate,
    mode: perStem ? 'stems' : 'mix',
  });
  state.exporting = false;
  const dialogOpen = $('export-dialog').open;
  const focusExport = () => (dialogOpen && $('export-dialog').open ? $('btn-export') : $('btn-open-export')).focus();
  if (res.cancelled && !res.error) {
    renderExport();
    focusExport();
    return;
  }
  if (res.code === 'FFMPEG_MISSING') {
    renderExport();
    if ($('export-dialog').open) $('export-dialog').close();
    openSetup();
    return;
  }
  if (res.error) {
    renderExport();
    focusExport();
    toast(res.cancelled ? 'Export annulé.' : `L’export a échoué : ${res.error}`, res.cancelled ? 'info' : 'error', 0);
    return;
  }
  state.lastExport = res.outputs;
  const name = res.outputs.length === 1 ? res.outputs[0].split(/[\\/]/).pop() : `${res.outputs.length} fichiers`;
  $('export-done-text').textContent = `Enregistré : ${name}`;
  renderExport();
  if ($('export-dialog').open) {
    announce(`Export terminé : ${name}`);
    $('btn-export-show').focus();
  } else {
    toast(`Export terminé : ${name}`, 'info');
    $('btn-open-export').focus();
  }
}

// ------------------------------------------------------------------ settings

async function openSettings() {
  state.settings = await api.getSettings();
  const s = state.settings;
  for (const r of document.querySelectorAll('input[name=quality]')) r.checked = r.value === (s.quality || 'high');
  $('opt-formant').checked = s.formant !== false;
  for (const r of document.querySelectorAll('input[name=sepquality]')) r.checked = r.value === (s.separationQuality || 'fast');
  $('opt-cpu').checked = !!s.forceCpu;
  $('data-dir').textContent = s.dataDir;
  const e = state.engine;
  $('engine-info').textContent = !e
    ? ''
    : e.installed
      ? `Installé — PyTorch ${e.torch || '?'} — ${e.cudaOk || e.mpsOk ? `accélération ${e.deviceName}` : 'processeur'}.`
      : 'Pas encore installé.';
  $('btn-reinstall').hidden = !(e && e.installed);
  const info = await api.appInfo();
  $('about').textContent = `Karaoké ${info.version} — Electron ${info.electron}. Rubber Band (GPL), BS-RoFormer, Demucs, ffmpeg.`;
  $('settings-dialog').showModal();
}

async function saveSetting(partial) {
  state.settings = await api.setSettings(partial);
  if ('quality' in partial || 'formant' in partial) {
    audio.setQuality(state.settings.quality, state.settings.formant !== false);
  }
  render();
}

// ------------------------------------------------------------------ events

function wireEvents() {
  $('btn-open').addEventListener('click', async () => openFile(await api.openAudioDialog()));
  $('btn-change').addEventListener('click', async () => openFile(await api.openAudioDialog()));
  $('btn-play').addEventListener('click', togglePlay);
  $('btn-start').addEventListener('click', () => audio.seek(0));
  $('btn-back').addEventListener('click', () => skip(-10));
  $('btn-fwd').addEventListener('click', () => skip(10));

  const seek = $('seek');
  seek.addEventListener('input', () => {
    seeking = true;
    setRangeFill(seek);
    $('time-current').textContent = formatTime((Number(seek.value) / 1000) * audio.duration);
  });
  seek.addEventListener('change', () => {
    seeking = false;
    audio.seek((Number(seek.value) / 1000) * audio.duration);
  });

  $('pitch-down').addEventListener('click', () => changePitch(-1));
  $('pitch-up').addEventListener('click', () => changePitch(1));
  $('pitch-reset').addEventListener('click', resetPitch);
  $('tempo-down').addEventListener('click', () => changeTempo(-TEMPO_STEP));
  $('tempo-up').addEventListener('click', () => changeTempo(TEMPO_STEP));
  $('tempo-reset').addEventListener('click', resetTempo);

  $('btn-install').addEventListener('click', startInstall);
  $('btn-install-cancel').addEventListener('click', () => api.cancelEngine());
  $('btn-sep-karaoke').addEventListener('click', () => runSeparation('karaoke'));
  $('btn-sep-full').addEventListener('click', () => runSeparation('full'));
  $('btn-sep-more').addEventListener('click', () => runSeparation('full', state.quality || undefined));
  $('btn-sep-best').addEventListener('click', () => runSeparation(state.mode || 'karaoke', 'best'));
  for (const r of document.querySelectorAll('input[name=sepq-now]')) r.addEventListener('change', () => saveSetting({ separationQuality: r.value }));
  $('btn-sep-cancel').addEventListener('click', () => api.cancelSeparation());
  for (const b of document.querySelectorAll('[data-preset]')) b.addEventListener('click', () => applyPreset(b.dataset.preset));

  for (const r of document.querySelectorAll('input[name=format], input[name=bitrate]')) r.addEventListener('change', renderExport);
  $('export-stems').addEventListener('change', renderExport);
  $('btn-export').addEventListener('click', startExport);
  $('btn-open-export').addEventListener('click', () => {
    renderExport();
    $('export-dialog').showModal();
  });
  $('btn-shortcuts').addEventListener('click', () => $('shortcuts-dialog').showModal());
  $('btn-setup').addEventListener('click', () => openSetup());
  $('setup-go').addEventListener('click', runSetup);
  $('setup-cancel').addEventListener('click', () => {
    setup.cancelRequested = true;
    api.cancelSetup();
    api.cancelEngine();
  });
  $('setup-engine').addEventListener('change', renderSetup);
  $('setup-change').addEventListener('click', async () => {
    const res = await api.chooseDataDir();
    if (res.error) toast(res.error, 'error');
    state.settings = res;
    await refreshSetup();
    await refreshEngine();
  });
  $('setup-dialog').addEventListener('cancel', (e) => {
    if (setup.running) e.preventDefault(); // Escape does not hide a download in progress
  });
  $('btn-export-cancel').addEventListener('click', () => api.cancelExport());
  $('btn-export-show').addEventListener('click', () => state.lastExport && api.showItem(state.lastExport[0]));

  $('btn-settings').addEventListener('click', openSettings);
  for (const r of document.querySelectorAll('input[name=quality]')) r.addEventListener('change', () => saveSetting({ quality: r.value }));
  $('opt-formant').addEventListener('change', (e) => saveSetting({ formant: e.target.checked }));
  for (const r of document.querySelectorAll('input[name=sepquality]')) r.addEventListener('change', () => saveSetting({ separationQuality: r.value }));
  $('opt-cpu').addEventListener('change', (e) => saveSetting({ forceCpu: e.target.checked }));
  $('btn-data-dir').addEventListener('click', () => {
    $('settings-dialog').close();
    openSetup();
  });
  $('btn-reinstall').addEventListener('click', () => {
    $('settings-dialog').close();
    startInstall();
  });
  $('toast-close').addEventListener('click', () => ($('toast').hidden = true));

  // Progress events from the main process
  api.onEngineProgress((p) => {
    if (typeof p.fraction === 'number') {
      setProgress('engine-progress-bar', p.fraction);
      setProgress('engine-bar', p.fraction);
    }
    if (p.label) $('engine-progress').textContent = p.label;
    if (p.label) $('engine-progress-label').textContent = p.label;
    if (p.log) $('engine-progress-log').textContent = p.log.split(/\r?\n/).filter(Boolean).pop() || '';
  });
  api.onSeparationProgress((p) => {
    if (typeof p.fraction === 'number') setProgress('separate-progress-bar', p.fraction);
    if (p.label) $('separate-progress-label').textContent = p.label;
    if (p.device) {
      $('separate-progress-detail').textContent = p.device.cuda || p.device.mps ? `⚡ Calcul sur ${p.device.name}` : '🖥️ Calcul sur le processeur';
    }
  });
  api.onSetupProgress((p) => {
    if (p.component !== 'ffmpeg') return;
    const total = p.total || 0;
    setProgress('ffmpeg-bar', total ? p.received / total : 0);
    $('ffmpeg-progress').textContent = total
      ? `${formatBytes(p.received)} / ${formatBytes(total)} (${Math.round((p.received / total) * 100)} %)`
      : formatBytes(p.received);
  });
  api.onExportProgress((p) => {
    if (typeof p.fraction === 'number') setProgress('export-progress-bar', p.fraction);
    if (p.label) $('export-progress-label').textContent = p.label;
  });

  // Audio engine events
  audio.addEventListener('position', (e) => renderPosition(e.detail.seconds));
  audio.addEventListener('ended', () => {
    renderPlayButton();
    renderPosition(audio.duration);
    announce('Fin du morceau');
  });
  audio.addEventListener('error', (e) => toast(`Erreur audio : ${e.detail.message}`, 'error'));
  audio.addEventListener('underrun', onUnderrun);

  // Drag & drop anywhere in the window
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
    dragDepth++;
    $('drag-overlay').hidden = false;
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $('drag-overlay').hidden = true;
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('drag-overlay').hidden = true;
    const file = e.dataTransfer && e.dataTransfer.files[0];
    if (file) openFile(api.pathForFile(file));
  });

  document.addEventListener('keydown', onKeyDown);
}

function onKeyDown(e) {
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  const tag = t && t.tagName;
  const isRange = tag === 'INPUT' && t.type === 'range';
  const isRadio = tag === 'INPUT' && t.type === 'radio';
  const isText = (tag === 'INPUT' && !['range', 'checkbox', 'radio'].includes(t.type)) || tag === 'TEXTAREA';
  if (isText) return;
  // A control reached with the keyboard keeps its native keys (Space activates
  // it, arrows move inside radio groups / sliders). After a mouse click the
  // focused control does not match :focus-visible, so Space plays/pauses.
  const keyboardFocused =
    t && t !== document.body && t.matches && t.matches(':focus-visible') && t.matches('button, a, select, input, summary');
  const nativeArrows = isRange || isRadio;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    api.openAudioDialog().then(openFile);
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  switch (e.key) {
    case ' ':
      if (keyboardFocused) return;
      e.preventDefault();
      togglePlay();
      break;
    case 'ArrowUp':
      if (nativeArrows) return;
      e.preventDefault();
      changePitch(1);
      break;
    case 'ArrowDown':
      if (nativeArrows) return;
      e.preventDefault();
      changePitch(-1);
      break;
    case 'ArrowLeft':
      if (nativeArrows) return;
      e.preventDefault();
      skip(-5);
      break;
    case 'ArrowRight':
      if (nativeArrows) return;
      e.preventDefault();
      skip(5);
      break;
    case '+':
    case '=':
      e.preventDefault();
      changeTempo(TEMPO_STEP);
      break;
    case '-':
    case '_':
      e.preventDefault();
      changeTempo(-TEMPO_STEP);
      break;
    case 'v':
    case 'V':
      e.preventDefault();
      toggleVoice();
      break;
    case 'Home':
      if (isRange) return;
      e.preventDefault();
      if (audio.length) audio.seek(0);
      break;
    default:
  }
}

/** Falls back to the standard engine if the high quality one cannot keep up. */
async function onUnderrun() {
  const now = Date.now();
  state.underruns = state.underruns.filter((t) => now - t < 10000);
  state.underruns.push(now);
  if (state.underruns.length >= 3 && (state.settings.quality || 'high') === 'high' && (state.semitones || state.tempoPct !== 100)) {
    state.underruns = [];
    await saveSetting({ quality: 'standard' });
    toast('Le son se coupait : la qualité d’écoute passe en « Standard » (modifiable dans les Réglages). L’export reste en haute qualité.', 'info', 10000);
  }
}

// ------------------------------------------------------------------ start

async function start() {
  const params = new URLSearchParams(location.search);
  wireEvents();
  state.settings = await api.getSettings();
  render();
  let audioError = null;
  try {
    await audio.init();
    audioReady = true;
  } catch (err) {
    console.error(err);
    audioError = errorText(err);
    if (!params.has('smoke')) toast(`Le moteur audio n’a pas pu démarrer : ${audioError}`, 'error', 0);
  }
  if (params.has('smoke')) {
    api.smokeReport({ loaded: true, audioReady, audioError });
    return;
  }
  await refreshEngine();
  render();
  // First launch or missing FFmpeg: show what has to be downloaded.
  const st = await refreshSetup();
  if (!st.settings.dataDirConfirmed || (!st.ffmpeg.installed && st.ffmpeg.supported)) openSetup();
}

start();

// Hooks for automated UI tests only (index.html?test).
if (new URLSearchParams(location.search).has('test')) {
  window.__karaokeTest = { state, audio, openFile, runSeparation, startExport, applyPreset, changePitch, changeTempo, togglePlay };
}

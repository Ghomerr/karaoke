// Settings and data folder resolution.
// The settings file (karaoke-settings.json) is kept next to the application
// when possible, so that the app stays portable:
// - Windows portable (zip): next to Karaoke.exe;
// - Linux AppImage: next to the .AppImage file;
// - macOS: next to Karaoke.app;
// - development: at the project root.
// When that place is not writable (or is an installer-managed folder that an
// uninstall would wipe), the user's application data folder is used instead.
// The heavy components (FFmpeg, python engine, models, cache) live in
// `dataDir`, chosen by the user on first launch.

const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_NAME = 'karaoke-settings.json';

const DEFAULTS = {
  dataDir: null, // null = <baseDir>/karaoke-data
  dataDirConfirmed: false,
  quality: 'high', // 'high' | 'standard'
  formant: true,
  exportFormat: 'mp3',
  exportBitrate: 192,
  forceCpu: false,
  separationQuality: 'fast', // 'fast' | 'best'
  separationMode: 'karaoke', // 'karaoke' (voice + instrumental) | 'full' (voice, drums, bass, other)
};

class Settings {
  /**
   * @param {string} baseDir folder holding the settings file
   * @param {object} [opts] { defaultDataDir } default data folder (else <baseDir>/karaoke-data)
   */
  constructor(baseDir, opts = {}) {
    this.baseDir = baseDir;
    this._defaultDataDir = opts.defaultDataDir || null;
    this.file = path.join(baseDir, SETTINGS_NAME);
    this.values = { ...DEFAULTS };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') this.values = { ...DEFAULTS, ...raw };
    } catch {
      /* first run or unreadable file: defaults */
    }
  }

  get defaultDataDir() {
    return this._defaultDataDir || path.join(this.baseDir, 'karaoke-data');
  }

  get dataDir() {
    return this.values.dataDir || this.defaultDataDir;
  }

  get(key) {
    return this.values[key];
  }

  all() {
    return { ...this.values, dataDir: this.dataDir, defaultDataDir: this.defaultDataDir };
  }

  /** Updates known keys only; returns the new values. */
  update(partial) {
    for (const [k, v] of Object.entries(partial || {})) {
      if (k in DEFAULTS) this.values[k] = v;
    }
    this.save();
    return this.all();
  }

  save() {
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.values, null, 2), 'utf8');
    } catch (err) {
      console.error('Impossible d’enregistrer les réglages :', err.message);
    }
  }
}

/** Folder next to the application binary (see header). */
function appLocationDir({ platform = process.platform, execPath = process.execPath, env = process.env } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') return env.PORTABLE_EXECUTABLE_DIR || p.dirname(execPath);
  if (platform === 'linux') return env.APPIMAGE ? p.dirname(env.APPIMAGE) : p.dirname(execPath);
  if (platform === 'darwin') {
    // .../Karaoke.app/Contents/MacOS/Karaoke -> folder holding Karaoke.app
    const bundle = p.resolve(execPath, '..', '..', '..');
    return bundle.endsWith('.app') ? p.dirname(bundle) : p.dirname(execPath);
  }
  return p.dirname(execPath);
}

/** True if the folder belongs to an installer (its uninstaller would delete our files). */
function isInstallerManaged(dir) {
  try {
    return fs.readdirSync(dir).some((f) => /^Uninstall .*\.exe$/i.test(f));
  } catch {
    return false;
  }
}

/**
 * Where the settings live for this run.
 * @returns {{ baseDir: string, portable: boolean }} portable = next to the application
 */
function resolveLocation(app, opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  if (env.KARAOKE_BASE_DIR) return { baseDir: env.KARAOKE_BASE_DIR, portable: true };
  if (!app.isPackaged) return { baseDir: app.getAppPath(), portable: true };
  const fallback = { baseDir: path.join(app.getPath('appData'), 'Karaoke'), portable: false };
  const candidate = appLocationDir({ ...opts, env });
  if (fs.existsSync(path.join(candidate, SETTINGS_NAME))) return { baseDir: candidate, portable: true };
  // Settings already created in the fallback (e.g. first run from a disk image, then moved): keep them.
  if (fs.existsSync(path.join(fallback.baseDir, SETTINGS_NAME))) return fallback;
  if (platform === 'darwin') {
    // macOS: not inside a translocated copy, nor in the shared Applications folders.
    const home = opts.homedir || require('node:os').homedir();
    if (/AppTranslocation/.test(candidate)) return fallback;
    if (candidate === '/Applications' || candidate === path.posix.join(home, 'Applications')) return fallback;
  }
  if (isInstallerManaged(candidate)) return fallback;
  return isWritableDir(candidate, false) ? { baseDir: candidate, portable: true } : fallback;
}

/** Folder that holds the settings file for this run. */
function resolveBaseDir(app, opts = {}) {
  return resolveLocation(app, opts).baseDir;
}

/** Default data folder when the application is not portable (large, not roaming). */
function platformDataDir(app, platform = process.platform, env = process.env) {
  const os = require('node:os');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || app.getPath('appData'), 'Karaoke', 'data');
  if (platform === 'darwin') return path.join(app.getPath('appData'), 'Karaoke', 'data');
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'karaoke');
}

/** Returns true if `dir` can be created and written to. */
function isWritableDir(dir, create = true) {
  try {
    if (create) fs.mkdirSync(dir, { recursive: true });
    else if (!fs.existsSync(dir)) return false;
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

module.exports = { Settings, resolveBaseDir, resolveLocation, platformDataDir, appLocationDir, isInstallerManaged, isWritableDir, SETTINGS_NAME, DEFAULTS };

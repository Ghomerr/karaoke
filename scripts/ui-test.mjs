// End-to-end UI test: launches the real Electron app (audio muted), opens a
// song, plays it, changes pitch/tempo, optionally separates it, exports it.
// Usage: node scripts/ui-test.mjs <file.mp3> [--separate karaoke|full] [--keep-open]

import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, '.dev', 'ui-test');
fs.mkdirSync(outDir, { recursive: true });

const args = process.argv.slice(2);
const song = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--exe' && args[i - 1] !== '--separate');
const sepIdx = args.indexOf('--separate');
const separateMode = sepIdx >= 0 ? args[sepIdx + 1] : null;
if (!song) {
  console.error('Usage: node scripts/ui-test.mjs <file.mp3> [--separate karaoke|full]');
  process.exit(2);
}

const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? '  ✔' : '  ✖'} ${msg}`);
  if (!cond) failures.push(msg);
};
function withoutRunAsNode(env) {
  const e = { ...env };
  delete e.ELECTRON_RUN_AS_NODE; // set by some hosts (e.g. VS Code), breaks Electron
  return e;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --fresh: simulates a first launch (empty settings and data folder)
const freshDir = args.includes('--fresh') ? path.join(root, '.dev', `fresh-${Date.now()}`) : null;
if (freshDir) fs.mkdirSync(freshDir, { recursive: true });
// --exe <path>: test a packaged build (e.g. dist/win-unpacked/Karaoke.exe)
const exeIdx = args.indexOf('--exe');
const packagedExe = exeIdx >= 0 ? path.resolve(args[exeIdx + 1]) : null;
const app = await electron.launch({
  executablePath: packagedExe || require('electron'),
  args: packagedExe ? ['--mute-audio'] : [root, '--mute-audio'],
  cwd: root,
  env: {
    ...withoutRunAsNode(process.env),
    KARAOKE_TEST: '1',
    KARAOKE_EXPORT_DIR: path.join(outDir, 'exports'),
    // --fresh: first launch in an empty folder; packaged build: settings next to the exe (dist/)
    ...(freshDir ? { KARAOKE_BASE_DIR: freshDir } : packagedExe ? { KARAOKE_BASE_DIR: path.join(root, 'dist') } : {}),
  },
});
const page = await app.firstWindow();
const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(`${m.type()}: ${m.text()}`);
});
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

async function waitFor(fn, arg, timeout = 60000, label = 'condition') {
  const t0 = Date.now();
  for (;;) {
    if (await page.evaluate(fn, arg)) return true;
    if (Date.now() - t0 > timeout) throw new Error(`Timeout waiting for ${label}`);
    await sleep(200);
  }
}

try {
  await page.waitForLoadState('domcontentloaded');
  await waitFor(() => !!(window.__karaokeTest && window.__karaokeTest.audio.worker), null, 20000, 'audio init');
  await sleep(800);
  // ---- components screen (first launch or FFmpeg missing)
  await sleep(1500);
  if (await page.isVisible('#setup-dialog')) {
    await page.screenshot({ path: path.join(outDir, '0-setup.png') });
    const label = await page.textContent('#setup-go-label');
    check(/Mo/.test(label), `components screen shows the download size (${label.trim()})`);
    await page.click('#setup-go');
    await waitFor(() => /Installé/.test(document.getElementById('ffmpeg-state').textContent), null, 5 * 60 * 1000, 'FFmpeg download');
    check(true, 'FFmpeg downloaded and installed');
    await page.screenshot({ path: path.join(outDir, '0-setup-done.png') });
    await page.click('#setup-later');
    await sleep(300);
  }
  check(!(await page.isVisible('#setup-dialog')), 'components screen closed');
  await page.screenshot({ path: path.join(outDir, '1-empty.png') });
  check(await page.isVisible('#drop-zone'), 'drop zone visible at start');

  // ---- open the song
  await page.evaluate((p) => window.__karaokeTest.openFile(p), song);
  await waitFor(() => window.__karaokeTest.state.file && !window.__karaokeTest.state.loading, null, 60000, 'song load');
  const duration = await page.evaluate(() => window.__karaokeTest.audio.duration);
  check(duration > 10, `song loaded, duration ${duration.toFixed(1)} s`);
  const mode = await page.evaluate(() => window.__karaokeTest.state.mode);
  console.log(`    separation already cached: ${mode || 'no'}`);
  await page.screenshot({ path: path.join(outDir, '2-loaded.png'), fullPage: true });

  // ---- play, bypass
  await page.click('#btn-play');
  await sleep(2000);
  let pos = await page.evaluate(() => window.__karaokeTest.audio.position);
  check(pos > 1 && pos < 3.5, `playing (position ${pos.toFixed(2)} s after 2 s)`);
  check((await page.textContent('#play-label')) === 'Pause', 'play button shows "Pause"');

  // ---- pitch via keyboard, tempo via buttons
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.click('#tempo-down');
  await page.click('#tempo-down');
  await sleep(300);
  const p0 = await page.evaluate(() => window.__karaokeTest.audio.position);
  await sleep(3000);
  const p1 = await page.evaluate(() => window.__karaokeTest.audio.position);
  const rate = (p1 - p0) / 3;
  check(Math.abs(rate - 0.9) < 0.12, `tempo 90 % while +2 semitones: source advances ${rate.toFixed(2)} s per second`);
  check((await page.textContent('#pitch-number')) === '+2', 'pitch display +2');
  check((await page.textContent('#tempo-number')) === '90', 'tempo display 90');
  const underruns = await page.evaluate(() => window.__karaokeTest.state.underruns.length);
  check(underruns === 0, `no audio underrun in high quality (${underruns})`);

  // ---- seek
  await page.keyboard.press('ArrowRight');
  await sleep(500);
  const p2 = await page.evaluate(() => window.__karaokeTest.audio.position);
  check(p2 > p1 + 4, `→ skips forward (${p1.toFixed(1)} → ${p2.toFixed(1)})`);
  await page.screenshot({ path: path.join(outDir, '3-playing.png'), fullPage: true });

  // ---- separation
  if (separateMode) {
    const installed = await page.evaluate(() => window.__karaokeTest.state.engine && window.__karaokeTest.state.engine.installed);
    check(installed, 'separation engine installed');
    if (installed) {
      const t0 = Date.now();
      await page.evaluate((m) => window.__karaokeTest.runSeparation(m), separateMode);
      await waitFor(
        (m) => {
          const s = window.__karaokeTest.state;
          return !s.separating && !s.loading && (s.mode === m || s.mode === 'full');
        },
        separateMode,
        30 * 60 * 1000,
        'separation',
      );
      console.log(`    separation took ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      const stems = await page.evaluate(() => window.__karaokeTest.state.stems.map((s) => `${s.id}:${s.on}`));
      check(stems.length >= 2, `stems loaded: ${stems.join(', ')}`);
      await sleep(1500);
      const pa = await page.evaluate(() => window.__karaokeTest.audio.position);
      await sleep(1000);
      const pb = await page.evaluate(() => window.__karaokeTest.audio.position);
      check(pb > pa, 'still playing after stems were loaded');
      await page.keyboard.press('v');
      await sleep(200);
      const voiceOn = await page.evaluate(() => window.__karaokeTest.state.stems.find((s) => s.id === 'vocals').on);
      console.log(`    V toggles voice → on=${voiceOn}`);
      if (args.includes('--improve')) {
        const t1 = Date.now();
        await page.click('#btn-sep-best');
        await waitFor(() => { const s = window.__karaokeTest.state; return !s.separating && !s.loading && s.quality === 'best'; }, null, 30 * 60 * 1000, 'high quality separation');
        console.log(`    high quality separation took ${((Date.now() - t1) / 1000).toFixed(0)} s`);
        check(await page.isHidden('#btn-sep-best'), 'improve button hidden once in high quality');
        check((await page.textContent('#quality-badge')).includes('Haute'), 'quality badge says high quality');
      }
      await page.click('[data-preset="karaoke"]');
      await page.screenshot({ path: path.join(outDir, '4-stems.png'), fullPage: true });
    }
  }

  // ---- export (mix)
  await page.click('#btn-play'); // pause
  const tExport = Date.now();
  await page.click('#btn-open-export');
  await sleep(300);
  check(await page.isVisible('#export-dialog'), 'export dialog opens');
  await page.click('#btn-export');
  await waitFor(() => !window.__karaokeTest.state.exporting, null, 10 * 60 * 1000, 'export');
  const outputs = await page.evaluate(() => window.__karaokeTest.state.lastExport);
  check(Array.isArray(outputs) && outputs.length === 1 && fs.existsSync(outputs[0]), `export written: ${outputs && outputs[0]}`);
  console.log(`    export took ${((Date.now() - tExport) / 1000).toFixed(0)} s`);
  await page.screenshot({ path: path.join(outDir, '5-exported.png'), fullPage: true });
  await page.keyboard.press('Escape');
  await sleep(300);
  // The main view must fit in the window without scrolling.
  const overflow = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight }));
  check(overflow.sh <= overflow.ch, `no vertical scroll (content ${overflow.sh}px, window ${overflow.ch}px)`);

  // ---- smaller window: still no scroll
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 680));
  await sleep(600);
  const small = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight, mh: document.querySelector('main').scrollHeight, mc: document.querySelector('main').clientHeight }));
  check(small.sh <= small.ch && small.mh <= small.mc + 1, `no scroll at 1024x680 (main ${small.mh}/${small.mc}px)`);
  await page.screenshot({ path: path.join(outDir, '7-small.png') });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1180, 860));
  await sleep(300);

  // ---- settings dialog
  await page.click('#btn-settings');
  await sleep(500);
  await page.screenshot({ path: path.join(outDir, '6-settings.png') });
  check(await page.isVisible('#settings-dialog'), 'settings dialog opens');
  await page.keyboard.press('Escape');

  const errors = consoleErrors.filter((e) => !/Electron Security Warning/.test(e));
  check(errors.length === 0, `no console errors${errors.length ? `:\n      ${errors.join('\n      ')}` : ''}`);
} catch (err) {
  failures.push(err.message);
  console.error('  ✖', err.message);
  await page.screenshot({ path: path.join(outDir, 'error.png'), fullPage: true }).catch(() => {});
  if (consoleErrors.length) console.error(consoleErrors.join('\n'));
} finally {
  if (!args.includes('--keep-open')) await app.close();
}

console.log(failures.length ? `\nFAILED (${failures.length})` : '\nALL GOOD');
process.exit(failures.length ? 1 : 0);

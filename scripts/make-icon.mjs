// Renders build/icon.svg to build/icon.png (256x256) with Electron's Chromium.
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8');
const app = await electron.launch({ executablePath: require('electron'), args: [path.join(root, 'scripts', 'blank-main.cjs')], env });
const page = await app.firstWindow();
await page.setViewportSize({ width: 256, height: 256 });
await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
await page.locator('svg').screenshot({ path: path.join(root, 'build', 'icon.png'), omitBackground: true });
await app.close();
console.log('build/icon.png written');

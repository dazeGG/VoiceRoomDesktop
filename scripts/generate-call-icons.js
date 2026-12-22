'use strict';

// Renders the call-control icons (tray "in call" badge and the coloured
// taskbar toolbar tiles) into assets/call, and the per-theme app icons (window icon, Dock
// icon, tray badge) into assets/logo/themes. Run with `npm run icons:call`
// after changing the logo, the themes or the lucide version; the output is
// committed.

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const lucide = require('lucide');
const { CALL_ICON_SIZES } = require('../electron/window/call-surfaces');
const { APP_ICON_THEMES, DEFAULT_ACCENT, DEFAULT_APP_ICON_THEME } = require('../electron/app-icon');

const OUTPUT_DIR = path.join(__dirname, '..', 'assets', 'call');
const LOGO_DIR = path.join(__dirname, '..', 'assets', 'logo');
const LOGO_SVG_PATH = path.join(LOGO_DIR, 'icon.svg');
const THEME_LOGO_DIR = path.join(LOGO_DIR, 'themes');
const THEME_PNG_SIZE = 512;
const THEME_ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const BASE_SIZE = 16;
const SCALES = [1, 2];
const IN_CALL_DOT_COLOR = '#23a55a';
// Taskbar tiles match the call dock: soft green when on (green in every theme
// on purpose), soft red when off, solid red to leave. The colours are baked in
// so one set of images reads on a light and a dark taskbar.
// Windows gives a thumbnail button a 16px icon (at 100%) and nothing larger, so
// the glyph fills most of the tile, and every display scale gets its own exact
// size: a shrunken larger image turns to mush.
const TILE_SIZE = 16;
const TILE_RADIUS = 3.5;
const TILE_GLYPH_SIZE = 13;
const TILE_GLYPH_STROKE = 2.4;
const TILE_COLORS = {
  on: { background: '#313b24', glyph: '#c1f354' },
  off: { background: '#43201f', glyph: '#f66d67' },
  leave: { background: '#db4241', glyph: '#ffffff' }
};
const GLYPHS = [
  { name: 'mic', icon: 'Mic', tile: 'on' },
  { name: 'mic-off', icon: 'MicOff', tile: 'off' },
  { name: 'headphones', icon: 'Headphones', tile: 'on' },
  { name: 'headphone-off', icon: 'HeadphoneOff', tile: 'off' },
  { name: 'phone-off', icon: 'PhoneOff', tile: 'leave' }
];

function escapeAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function lucideChildren(iconName) {
  const node = lucide[iconName];
  if (!Array.isArray(node)) throw new Error(`Unknown lucide icon: ${iconName}`);
  return node.map(([tag, attrs]) => {
    const attributes = Object.entries(attrs).map(([key, value]) => `${key}="${escapeAttribute(value)}"`).join(' ');
    return `<${tag} ${attributes}/>`;
  }).join('');
}

// A rounded tile with the lucide glyph centred, as in the call dock buttons.
function tileSvg(iconName, { background, glyph }) {
  const offset = (TILE_SIZE - TILE_GLYPH_SIZE) / 2;
  const scale = TILE_GLYPH_SIZE / 24;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE_SIZE} ${TILE_SIZE}">`
    + `<rect width="${TILE_SIZE}" height="${TILE_SIZE}" rx="${TILE_RADIUS}" fill="${background}"/>`
    + `<g transform="translate(${offset} ${offset}) scale(${scale})" fill="none" stroke="${glyph}" stroke-width="${TILE_GLYPH_STROKE}" stroke-linecap="round" stroke-linejoin="round">${lucideChildren(iconName)}</g>`
    + '</svg>';
}

// An ICO file is a directory of images; Windows reads PNG payloads since Vista.
function packIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = header.length + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...images.map(({ png }) => png)]);
}

function outputName(base, scale) {
  return scale === 1 ? `${base}.png` : `${base}@${scale}x.png`;
}

async function renderPng(window, svg, size, { dot = false } = {}) {
  const dataUrl = await window.webContents.executeJavaScript(`(async () => {
    const svg = ${JSON.stringify(svg)};
    const size = ${size};
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, size, size);
    URL.revokeObjectURL(url);
    if (${dot}) {
      const radius = size * 0.24;
      const center = size - radius - size * 0.02;
      context.globalCompositeOperation = 'destination-out';
      context.beginPath();
      context.arc(center, center, radius + size * 0.08, 0, Math.PI * 2);
      context.fill();
      context.globalCompositeOperation = 'source-over';
      context.fillStyle = ${JSON.stringify(IN_CALL_DOT_COLOR)};
      context.beginPath();
      context.arc(center, center, radius, 0, Math.PI * 2);
      context.fill();
    }
    return canvas.toDataURL('image/png');
  })()`);
  return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
}

async function main() {
  await app.whenReady();
  const window = new BrowserWindow({
    height: 64,
    show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true, sandbox: true },
    width: 64
  });
  await window.loadURL('data:text/html,<!doctype html><title>icons</title>');

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const written = [];
  const write = (fileName, buffer) => {
    fs.writeFileSync(path.join(OUTPUT_DIR, fileName), buffer);
    written.push(fileName);
  };

  const logoSvg = fs.readFileSync(LOGO_SVG_PATH, 'utf8');
  for (const scale of SCALES) {
    write(outputName('tray-in-call', scale), await renderPng(window, logoSvg, BASE_SIZE * scale, { dot: true }));
  }

  fs.mkdirSync(THEME_LOGO_DIR, { recursive: true });
  for (const [themeId, { accent }] of Object.entries(APP_ICON_THEMES)) {
    // The default theme is the installed icon itself (icon.ico, icon.png).
    if (themeId === DEFAULT_APP_ICON_THEME) continue;
    const themedSvg = logoSvg.replaceAll(DEFAULT_ACCENT, accent);
    const writeTheme = (fileName, buffer) => {
      fs.writeFileSync(path.join(THEME_LOGO_DIR, fileName), buffer);
      written.push(path.join('themes', fileName));
    };
    writeTheme(`${themeId}.svg`, Buffer.from(themedSvg));
    writeTheme(`${themeId}.png`, await renderPng(window, themedSvg, THEME_PNG_SIZE));
    const images = [];
    for (const size of THEME_ICO_SIZES) images.push({ size, png: await renderPng(window, themedSvg, size) });
    writeTheme(`${themeId}.ico`, packIco(images));
    for (const scale of SCALES) {
      write(
        outputName(`tray-in-call-${themeId}`, scale),
        await renderPng(window, themedSvg, BASE_SIZE * scale, { dot: true })
      );
    }
  }

  for (const glyph of GLYPHS) {
    const svg = tileSvg(glyph.icon, TILE_COLORS[glyph.tile]);
    for (const size of CALL_ICON_SIZES) write(`${glyph.name}-${size}.png`, await renderPng(window, svg, size));
  }

  window.destroy();
  console.log(`Wrote ${written.length} icons to ${path.relative(process.cwd(), OUTPUT_DIR)} and ${path.relative(process.cwd(), THEME_LOGO_DIR)}`);
  app.quit();
}

main().catch((error) => {
  console.error(error);
  app.exit(1);
});

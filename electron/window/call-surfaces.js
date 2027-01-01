'use strict';

const path = require('node:path');
const { describeCallControls, describeCallTooltip } = require('../call-controls');

const CALL_ICONS_DIR = path.join(__dirname, '..', '..', 'assets', 'call');
const TRAY_IN_CALL_ICON_PATH = path.join(CALL_ICONS_DIR, 'tray-in-call.png');

// The tiles carry their own colours (green on, red off, solid red leave), so
// one set of images suits a light and a dark taskbar. Windows shows them at 16px
// times the display scale; Electron hands it one bitmap, so pick the exact size.
const CALL_ICON_SIZES = Object.freeze([16, 20, 24, 28, 32, 40, 48]);

function resolveCallIconPath(icon, { iconsDir = CALL_ICONS_DIR, scaleFactor = 1 } = {}) {
  const wanted = Math.round(16 * scaleFactor);
  const size = CALL_ICON_SIZES.find((candidate) => candidate >= wanted) ?? CALL_ICON_SIZES.at(-1);
  return path.join(iconsDir, `${icon}-${size}.png`);
}

function buildCallMenuItems(state, dispatch) {
  return describeCallControls(state).map(({ action, label, menuLabel }) => ({
    label: menuLabel || label,
    click: () => dispatch(action)
  }));
}

function buildThumbarButtons(state, { dispatch, loadIcon }) {
  return describeCallControls(state).map(({ action, icon, label }) => ({
    click: () => dispatch(action),
    // The tile is the button: no extra Windows button chrome around it.
    flags: ['nobackground'],
    icon: loadIcon(icon),
    tooltip: label
  }));
}

/**
 * Mirrors the web call state onto the OS: tray menu, tooltip and icon plus the
 * taskbar thumbnail toolbar on Windows, the Dock menu on macOS.
 */
function createCallSurfaces({
  app,
  Menu,
  nativeImage,
  platform = process.platform,
  windowLifecycle,
  dispatch,
  // The scale of the display the taskbar is on.
  getScaleFactor = () => 1,
  log = console
}) {
  const windowsWithShowListener = new WeakSet();
  const iconCache = new Map();
  let currentState = null;

  function loadIcon(icon) {
    const iconPath = resolveCallIconPath(icon, { scaleFactor: getScaleFactor() || 1 });
    if (!iconCache.has(iconPath)) iconCache.set(iconPath, nativeImage.createFromPath(iconPath));
    return iconCache.get(iconPath);
  }

  function applyThumbar(window) {
    if (!window || window.isDestroyed()) return;
    if (!windowsWithShowListener.has(window)) {
      windowsWithShowListener.add(window);
      // Hiding to the tray drops the taskbar button together with its toolbar.
      window.on('show', () => {
        if (currentState) applyThumbar(window);
      });
    }
    try {
      window.setThumbarButtons(buildThumbarButtons(currentState, { dispatch, loadIcon }));
    } catch (error) {
      log.warn?.('Failed to update taskbar call buttons:', error);
    }
  }

  function apply(state) {
    currentState = state;
    if (platform === 'win32' || platform === 'linux') {
      windowLifecycle.setCallMenu({
        inCall: state.active,
        items: buildCallMenuItems(state, dispatch),
        tooltip: describeCallTooltip(state)
      });
      if (platform === 'win32') applyThumbar(windowLifecycle.getMainWindow());
      return;
    }
    if (platform === 'darwin' && app.dock) {
      app.dock.setMenu(Menu.buildFromTemplate(buildCallMenuItems(state, dispatch)));
    }
  }

  return {
    apply,
    attachWindow: (window) => {
      if (platform === 'win32' && currentState) applyThumbar(window);
    }
  };
}

module.exports = {
  CALL_ICON_SIZES,
  CALL_ICONS_DIR,
  TRAY_IN_CALL_ICON_PATH,
  buildCallMenuItems,
  buildThumbarButtons,
  createCallSurfaces,
  resolveCallIconPath
};

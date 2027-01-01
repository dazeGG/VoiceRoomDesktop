'use strict';

const path = require('node:path');

const ASSETS_DIR = path.join(__dirname, '..', '..', 'assets');
const WINDOWS_TRAY_ICON_PATH = path.join(ASSETS_DIR, 'logo', 'icon.ico');
const WINDOWS_TRAY_IN_CALL_ICON_PATH = path.join(ASSETS_DIR, 'call', 'tray-in-call.png');

function resolveWindowsTrayIconPath({ inCall = false } = {}) {
  return inCall ? WINDOWS_TRAY_IN_CALL_ICON_PATH : WINDOWS_TRAY_ICON_PATH;
}

function resolveLinuxTrayIconPath({ inCall = false } = {}) {
  return inCall ? WINDOWS_TRAY_IN_CALL_ICON_PATH : path.join(ASSETS_DIR, 'logo', 'icon.png');
}

module.exports = {
  resolveLinuxTrayIconPath,
  WINDOWS_TRAY_IN_CALL_ICON_PATH,
  WINDOWS_TRAY_ICON_PATH,
  resolveWindowsTrayIconPath
};

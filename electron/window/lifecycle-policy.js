'use strict';

function shouldUseWindowsTray(platform = process.platform) {
  return platform === 'win32';
}

function shouldHideToTrayOnClose({ isExplicitQuit = false, platform = process.platform, trayEnabled = false } = {}) {
  return !isExplicitQuit && (shouldUseWindowsTray(platform) || (platform === 'linux' && trayEnabled));
}

function shouldQuitWhenAllWindowsClosed({
  isExplicitQuit = false,
  platform = process.platform,
  trayEnabled = false
} = {}) {
  if (platform === 'darwin') return false;
  if (trayEnabled && shouldHideToTrayOnClose({ isExplicitQuit, platform, trayEnabled })) return false;
  return true;
}

function isAltF4Input(input = {}) {
  const key = String(input.key || '').toLowerCase();
  return input.type === 'keyDown' && Boolean(input.alt) && key === 'f4';
}

module.exports = {
  isAltF4Input,
  shouldHideToTrayOnClose,
  shouldQuitWhenAllWindowsClosed,
  shouldUseWindowsTray
};

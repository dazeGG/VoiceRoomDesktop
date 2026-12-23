'use strict';

// The bridge and the setting date from when the app icon followed the theme. The
// hosted web app calls them by these names, so they stay.
const GET_CHANNEL = 'desktop-app-icon:get';
const SET_CHANNEL = 'desktop-app-icon:set-theme';
const SETTINGS_KEY = 'appIconTheme';

// The ids are the web app's colour themes (apps/web theme.store.ts).
const APP_THEMES = ['graphite-volt', 'graphite-ice', 'graphite-coral'];
const DEFAULT_APP_THEME = APP_THEMES[0];

function normalizeAppTheme(value) {
  return APP_THEMES.includes(value) ? value : null;
}

/**
 * Remembers the web app's colour theme for the shell's own pages and the in-game
 * overlay. The app icon is the same in every theme.
 *
 * The web app is the source of truth and reports its theme on every start and
 * change; the last reported theme is stored so the next launch already shows it
 * before the web app has loaded.
 */
function createAppThemeController({
  platform = process.platform,
  settingsStore,
  log = console,
  onChange = () => {}
}) {
  function isSupported() {
    return platform === 'win32' || platform === 'darwin';
  }

  function getTheme() {
    return normalizeAppTheme(settingsStore.read()[SETTINGS_KEY]) || DEFAULT_APP_THEME;
  }

  function getState() {
    return { supported: isSupported(), theme: getTheme() };
  }

  function setTheme(value) {
    const theme = normalizeAppTheme(value);
    if (!theme) return { ...getState(), reason: 'unknown-theme' };
    if (!isSupported()) return { ...getState(), reason: 'unsupported' };

    if (theme !== getTheme()) {
      try {
        settingsStore.patch({ [SETTINGS_KEY]: theme });
        onChange();
      } catch (error) {
        log.warn?.('Failed to change the app theme:', error);
      }
    }
    return { supported: true, theme };
  }

  function configureIpc({ ipcMain, isTrustedFrame }) {
    const assertTrustedSender = (event) => {
      if (!isTrustedFrame(event.senderFrame)) {
        throw new Error('The app theme is only available for the configured VoiceRoom URL.');
      }
    };

    ipcMain.handle(GET_CHANNEL, (event) => {
      assertTrustedSender(event);
      return getState();
    });

    ipcMain.handle(SET_CHANNEL, (event, theme) => {
      assertTrustedSender(event);
      return setTheme(theme);
    });
  }

  return { configureIpc, getState, getTheme, setTheme };
}

module.exports = {
  APP_THEMES,
  DEFAULT_APP_THEME,
  GET_CHANNEL,
  SET_CHANNEL,
  createAppThemeController,
  normalizeAppTheme
};

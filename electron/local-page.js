// @ts-check
'use strict';

const { getLocale } = require('./localization');

const DEFAULT_THEME = 'graphite-volt';

/** @type {() => string} */
let readTheme = () => DEFAULT_THEME;

/**
 * The web app's colour theme, as last reported to the app theme controller. The
 * shell's own pages open in it, also before the web app has loaded.
 * @param {() => string} reader
 */
function setThemeSource(reader) {
  readTheme = reader;
}

function getTheme() {
  try {
    return readTheme() || DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/**
 * Query every shell page (electron/ui/*.html) is opened with.
 * @param {Record<string, string>} [extra]
 */
function localPageQuery(extra = {}) {
  return { ...extra, locale: getLocale(), theme: getTheme() };
}

module.exports = { DEFAULT_THEME, getTheme, localPageQuery, setThemeSource };

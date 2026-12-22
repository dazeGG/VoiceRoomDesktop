// @ts-check
'use strict';

// Puts the web app's colour theme on the page. Loaded in <head>, before the body,
// so the first paint already has the right accent.
(function initializeTheme() {
  const THEMES = ['graphite-volt', 'graphite-ice', 'graphite-coral'];

  /** @param {unknown} theme */
  function set(theme) {
    const next = typeof theme === 'string' && THEMES.includes(theme) ? theme : THEMES[0];
    const { classList } = document.documentElement;
    for (const name of THEMES) classList.toggle(`theme--${name}`, name === next);
  }

  window.voiceRoomTheme = { set };
  set(new URLSearchParams(window.location.search).get('theme'));
})();

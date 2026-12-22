'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { getLocale, t } = require('../localization');
const { getTheme, localPageQuery } = require('../local-page');

const MAX_SPELLING_SUGGESTIONS = 5;
// Checked alongside the OS locale so mixed Russian/English chat is not flagged.
const PREFERRED_SPELLCHECK_LANGUAGES = Object.freeze(['ru', 'en-US']);

const MENU_PAGE_PATH = path.join(__dirname, '..', 'ui', 'context-menu.html');
const MENU_PRELOAD_PATH = path.join(__dirname, '..', 'ui', 'context-menu-preload.js');
const OPEN_CHANNEL = 'context-menu:open';
const SIZE_CHANNEL = 'context-menu:size';
const CHOOSE_CHANNEL = 'context-menu:choose';
const CLOSE_CHANNEL = 'context-menu:close';
// Room around the menu for its shadow; the view is this much larger than the menu.
const MENU_VIEW_INSET = Object.freeze({ bottom: 72, left: 48, right: 48, top: 32 });
const EDGE_GAP = 4;
const MAX_REPORTED_SIZE = 4096;
// A menu view idle this long is destroyed; the next right click rebuilds it.
const MENU_VIEW_IDLE_MS = 2 * 60_000;
const MENU_LOAD_TIMEOUT_MS = 4_000;
const MENU_SIZE_TIMEOUT_MS = 1_500;
// How long the emptied page gets to repaint before the view is hidden.
const MENU_HIDE_DELAY_MS = 120;
const CLOSING_WINDOW_EVENTS = Object.freeze([
  'blur', 'closed', 'enter-full-screen', 'hide', 'leave-full-screen', 'minimize', 'move', 'resize'
]);

function isWebLink(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

function shortcutFor(key, platform) {
  return platform === 'darwin' ? `⌘${key}` : `Ctrl+${key}`;
}

/**
 * The menu for a right click the page did not handle itself (its own menus call
 * preventDefault, so Electron never asks) as plain data: `items` is what the
 * menu page draws, `handlers` maps the id of every enabled item to its action
 * and never leaves the main process.
 */
function buildContextMenuModel(params = {}, actions, { platform = process.platform } = {}) {
  const editFlags = params.editFlags || {};
  const handlers = new Map();
  const groups = [];

  function item(id, label, { bold = false, enabled = true, icon, run, shortcut } = {}) {
    if (enabled && run) handlers.set(id, run);
    return { bold, enabled, icon, id, label, shortcut: shortcut ? shortcutFor(shortcut, platform) : '' };
  }

  if (params.isEditable && params.misspelledWord) {
    const suggestions = (params.dictionarySuggestions || []).slice(0, MAX_SPELLING_SUGGESTIONS);
    groups.push([
      ...(suggestions.length > 0
        ? suggestions.map((suggestion, index) => item(`suggestion-${index}`, suggestion, {
          bold: true,
          icon: 'spell-check',
          run: () => actions.replaceMisspelling(suggestion)
        }))
        : [item('no-suggestions', t('noSuggestions'), { enabled: false, icon: 'spell-check' })]),
      item('add-to-dictionary', t('addDictionary'), {
        icon: 'book-plus',
        run: () => actions.addWordToDictionary(params.misspelledWord)
      })
    ]);
  }

  if (isWebLink(params.linkURL)) {
    groups.push([item('copy-link', t('copyLink'), { icon: 'link', run: () => actions.writeText(params.linkURL) })]);
  }

  if (params.mediaType === 'image' && params.hasImageContents) {
    groups.push([item('copy-image', t('copyImage'), {
      icon: 'image',
      run: () => actions.copyImageAt(params.x, params.y)
    })]);
  }

  if (params.isEditable) {
    groups.push([
      item('cut', t('cut'), { enabled: editFlags.canCut === true, icon: 'scissors', run: actions.cut, shortcut: 'X' }),
      item('copy', t('copy'), { enabled: editFlags.canCopy === true, icon: 'copy', run: actions.copy, shortcut: 'C' }),
      item('paste', t('paste'), {
        enabled: editFlags.canPaste === true,
        icon: 'clipboard-paste',
        run: actions.paste,
        shortcut: 'V'
      })
    ], [
      item('select-all', t('selectAll'), {
        enabled: editFlags.canSelectAll === true,
        icon: 'text-select',
        run: actions.selectAll,
        shortcut: 'A'
      })
    ]);
  } else if (typeof params.selectionText === 'string' && params.selectionText.trim()) {
    groups.push([item('copy', t('copy'), { icon: 'copy', run: actions.copy, shortcut: 'C' })]);
  }

  const items = groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) => (index === 0 ? group : [{ type: 'separator' }, ...group]));
  return { handlers, items };
}

// The same menu for the native fallback, when the menu view cannot be shown.
function toNativeTemplate(model) {
  return model.items.map((entry) => {
    if (entry.type === 'separator') return { type: 'separator' };
    return { click: model.handlers.get(entry.id), enabled: entry.enabled, label: entry.label };
  });
}

function buildContextMenuTemplate(params, actions, options) {
  return toNativeTemplate(buildContextMenuModel(params, actions, options));
}

/**
 * Where the menu's top-left corner goes: at the click, flipped to the other
 * side of it when it would run past the content edge, then kept inside.
 */
function placeMenu(point, size, content, gap = EDGE_GAP) {
  const place = (position, length, available) => {
    const max = available - length - gap;
    const flipped = position > max ? position - length : position;
    return Math.round(Math.min(Math.max(flipped, gap), Math.max(gap, max)));
  };
  return { x: place(point.x, size.width, content.width), y: place(point.y, size.height, content.height) };
}

function resolveSpellCheckerLanguages(current = [], available = []) {
  const supported = new Set(available);
  return [...new Set([...current, ...PREFERRED_SPELLCHECK_LANGUAGES])].filter((language) => supported.has(language));
}

function configureSpellChecker(session, { log = console, platform = process.platform } = {}) {
  // macOS uses the system spellchecker, which picks languages itself.
  if (platform === 'darwin' || !session?.setSpellCheckerLanguages) return;
  try {
    const current = session.getSpellCheckerLanguages();
    const next = resolveSpellCheckerLanguages(current, session.availableSpellCheckerLanguages);
    if (next.length > 0 && next.join() !== current.join()) session.setSpellCheckerLanguages(next);
  } catch (error) {
    log.warn?.('Failed to configure spellchecker languages:', error);
  }
}

function isFinitePositive(value) {
  return Number.isFinite(value) && value > 0 && value <= MAX_REPORTED_SIZE;
}

/**
 * Right-click menu of one main window: the kit-styled menu page in a transparent
 * view above the window's other views, or the native menu when that view fails.
 * The page only gets data and answers with an item id; the actions stay here.
 */
function createContextMenuController(window, {
  Menu,
  WebContentsView,
  clipboard,
  idleMs = MENU_VIEW_IDLE_MS,
  loadTimeoutMs = MENU_LOAD_TIMEOUT_MS,
  log = console,
  pagePath = MENU_PAGE_PATH,
  platform = process.platform,
  preloadPath = MENU_PRELOAD_PATH,
  timers = { clearTimeout, setTimeout }
}) {
  const webContents = window.webContents;
  const pageUrl = pathToFileURL(pagePath).href;
  let view = null;
  let loaded = null;
  let current = null;
  let serial = 0;
  let idleTimer = null;
  let hideTimer = null;
  let sizeTimer = null;
  let windowListeners = [];

  function setTimer(callback, delay) {
    const timer = timers.setTimeout(callback, delay);
    timer?.unref?.();
    return timer;
  }

  function clearTimer(timer) {
    if (timer) timers.clearTimeout(timer);
  }

  function windowAlive() {
    return !window.isDestroyed();
  }

  function createActions() {
    return {
      addWordToDictionary: (word) => webContents.session.addWordToSpellCheckerDictionary(word),
      copy: () => webContents.copy(),
      copyImageAt: (x, y) => webContents.copyImageAt(x, y),
      cut: () => webContents.cut(),
      paste: () => webContents.paste(),
      replaceMisspelling: (word) => webContents.replaceMisspelling(word),
      selectAll: () => webContents.selectAll(),
      // Asynchronous since Electron 44; a failed copy only gets logged.
      writeText: (text) => {
        Promise.resolve(clipboard.writeText(text)).catch((error) => {
          log.warn?.('Failed to copy to the clipboard:', error);
        });
      }
    };
  }

  function popupNative(model) {
    if (!windowAlive()) return;
    try {
      Menu.buildFromTemplate(toNativeTemplate(model)).popup({ window });
    } catch (error) {
      log.warn?.('Failed to show the context menu:', error);
    }
  }

  function isMenuFrame(event) {
    if (!view || event.sender !== view.webContents) return false;
    const frame = event.senderFrame;
    return !frame || (frame.parent == null && String(frame.url || '').startsWith(pageUrl));
  }

  function sendToPage(payload) {
    if (view && !view.webContents.isDestroyed()) view.webContents.send(OPEN_CHANNEL, payload);
  }

  function armIdleTimer() {
    clearTimer(idleTimer);
    idleTimer = null;
    if (!view || current) return;
    idleTimer = setTimer(() => {
      idleTimer = null;
      destroyView();
    }, idleMs);
  }

  function destroyView() {
    clearTimer(hideTimer);
    hideTimer = null;
    clearTimer(idleTimer);
    idleTimer = null;
    const old = view;
    view = null;
    loaded = null;
    if (!old) return;
    try {
      if (windowAlive()) window.contentView.removeChildView(old);
      if (!old.webContents.isDestroyed()) old.webContents.close({ waitForBeforeUnload: false });
    } catch (error) {
      log.warn?.('Failed to remove the context menu view:', error);
    }
  }

  function hideView() {
    clearTimer(hideTimer);
    hideTimer = null;
    if (current || !view || view.webContents.isDestroyed()) return;
    view.setVisible(false);
  }

  function unbindWindow() {
    for (const [event, listener] of windowListeners) window.removeListener(event, listener);
    windowListeners = [];
  }

  function bindWindow() {
    unbindWindow();
    const close = () => closeMenu();
    windowListeners = CLOSING_WINDOW_EVENTS.map((event) => [event, close]);
    for (const [event, listener] of windowListeners) window.on(event, listener);
  }

  /**
   * Takes the menu down. The page is emptied while the view is still shown and
   * hidden only after that repaint: a hidden view paints nothing, so it would
   * otherwise flash the old menu the next time it is shown.
   */
  function closeMenu({ restoreFocus = false } = {}) {
    if (!current) return false;
    clearTimer(sizeTimer);
    sizeTimer = null;
    current = null;
    unbindWindow();
    if (view && !view.webContents.isDestroyed()) {
      serial += 1;
      sendToPage({ items: [], serial });
      clearTimer(hideTimer);
      hideTimer = setTimer(hideView, MENU_HIDE_DELAY_MS);
    }
    // Focus goes back to the page first: edit commands act on its focused field.
    if (restoreFocus && windowAlive() && !webContents.isDestroyed()) webContents.focus();
    armIdleTimer();
    return true;
  }

  function dropView(broken) {
    if (view !== broken) return;
    current = null;
    clearTimer(sizeTimer);
    sizeTimer = null;
    unbindWindow();
    destroyView();
  }

  function showAt(open, size) {
    if (!view || !windowAlive()) return;
    const [width, height] = window.getContentSize();
    const place = placeMenu(open.point, size, { height, width });
    view.setBounds({
      height: size.height + MENU_VIEW_INSET.top + MENU_VIEW_INSET.bottom,
      width: size.width + MENU_VIEW_INSET.left + MENU_VIEW_INSET.right,
      x: place.x - MENU_VIEW_INSET.left,
      y: place.y - MENU_VIEW_INSET.top
    });
    // Adding an existing child again moves it to the top, above the topbar view.
    window.contentView.addChildView(view);
    view.setVisible(true);
    view.webContents.focus();
    open.shown = true;
  }

  function bindView(instance) {
    const contents = instance.webContents;
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('render-process-gone', (_event, details) => {
      log.warn?.('Context menu renderer is gone:', details?.reason);
      dropView(instance);
    });

    contents.ipc.handle(SIZE_CHANNEL, (event, payload) => {
      if (!isMenuFrame(event)) return false;
      if (payload?.width === 0 && payload?.height === 0) {
        // The emptied page has repainted: safe to hide.
        if (!current) hideView();
        return true;
      }
      if (!current || current.shown || payload?.serial !== current.serial) return false;
      if (!isFinitePositive(payload.width) || !isFinitePositive(payload.height)) return false;
      clearTimer(sizeTimer);
      sizeTimer = null;
      showAt(current, { height: payload.height, width: payload.width });
      return true;
    });
    contents.ipc.handle(CHOOSE_CHANNEL, (event, payload) => {
      if (!isMenuFrame(event) || !current || payload?.serial !== current.serial) return false;
      const id = typeof payload.id === 'string' ? payload.id : '';
      // Only enabled items of the open menu have a handler.
      const run = current.handlers.get(id);
      if (!run) return false;
      closeMenu({ restoreFocus: true });
      setTimer(() => {
        if (!windowAlive() || webContents.isDestroyed()) return;
        try {
          run();
        } catch (error) {
          log.warn?.('Context menu action failed:', error);
        }
      }, 0);
      return true;
    });
    contents.ipc.handle(CLOSE_CHANNEL, (event, payload) => {
      if (!isMenuFrame(event) || !current || payload?.serial !== current.serial) return false;
      return closeMenu({ restoreFocus: true });
    });
  }

  function createView() {
    const instance = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        preload: preloadPath,
        sandbox: true,
        spellcheck: false
      }
    });
    view = instance;
    try {
      instance.setBackgroundColor('#00000000');
      instance.setVisible(false);
      window.contentView.addChildView(instance);
      bindView(instance);
    } catch (error) {
      dropView(instance);
      throw error;
    }

    const contents = instance.webContents;
    loaded = new Promise((resolve, reject) => {
      const timer = setTimer(() => reject(new Error('Context menu page load timed out')), loadTimeoutMs);
      const settle = (callback) => (...args) => {
        clearTimer(timer);
        callback(...args);
      };
      contents.once('did-finish-load', settle(resolve));
      contents.on('did-fail-load', settle((_event, code, description, _url, isMainFrame) => {
        if (isMainFrame !== false && code !== -3) reject(new Error(`Context menu page failed to load: ${description}`));
      }));
      Promise.resolve(contents.loadFile(pagePath, { query: localPageQuery() })).catch(settle(reject));
    });
    // A page that failed to load is not kept; a menu waiting for it falls back itself.
    loaded.catch(() => {
      if (!current) dropView(instance);
    });
    return instance;
  }

  function ensureView() {
    return view && !view.webContents.isDestroyed() ? view : createView();
  }

  function present(params) {
    const model = buildContextMenuModel(params, createActions(), { platform });
    if (model.items.length === 0 || !windowAlive()) return;

    let instance;
    try {
      instance = ensureView();
    } catch (error) {
      log.warn?.('Failed to create the context menu view:', error);
      popupNative(model);
      return;
    }

    clearTimer(idleTimer);
    idleTimer = null;
    clearTimer(hideTimer);
    hideTimer = null;
    clearTimer(sizeTimer);
    serial += 1;
    const open = { handlers: model.handlers, point: { x: params.x || 0, y: params.y || 0 }, serial, shown: false };
    current = open;
    bindWindow();

    const fail = (error) => {
      log.warn?.('Context menu view failed, using the native menu:', error?.message || error);
      if (current === open) current = null;
      clearTimer(sizeTimer);
      unbindWindow();
      dropView(instance);
      popupNative(model);
    };
    sizeTimer = setTimer(() => {
      if (current === open && !open.shown) fail(new Error('Context menu page did not report its size'));
    }, loadTimeoutMs + MENU_SIZE_TIMEOUT_MS);

    loaded.then(() => {
      if (current !== open || view !== instance) return;
      const [, contentHeight] = window.getContentSize();
      sendToPage({
        focusFirst: params.menuSourceType === 'keyboard',
        inset: MENU_VIEW_INSET,
        items: model.items.map((entry) => {
          if (entry.type === 'separator') return { type: 'separator' };
          const { bold, enabled, icon, id, label, shortcut } = entry;
          return { bold, enabled, icon, id, label, shortcut };
        }),
        lang: getLocale(),
        maxHeight: Math.max(120, contentHeight - 2 * EDGE_GAP),
        serial,
        theme: getTheme()
      });
    }).catch((error) => {
      if (current === open) fail(error);
      else dropView(instance);
    });
  }

  webContents.on('context-menu', (_event, params) => present(params));
  // A new page or a route change makes the menu stale.
  webContents.on('did-start-navigation', (details) => {
    if (details?.isMainFrame !== false) closeMenu();
  });
  webContents.on('did-navigate-in-page', () => closeMenu());
  webContents.on('render-process-gone', () => closeMenu());
  window.once('closed', () => {
    clearTimer(sizeTimer);
    clearTimer(hideTimer);
    clearTimer(idleTimer);
    current = null;
    view = null;
    loaded = null;
    windowListeners = [];
  });

  return { close: closeMenu, isOpen: () => current !== null };
}

function installContextMenu(window, {
  Menu,
  WebContentsView = require('electron').WebContentsView,
  clipboard,
  log = console,
  ...options
}) {
  return createContextMenuController(window, { Menu, WebContentsView, clipboard, log, ...options });
}

module.exports = {
  CHOOSE_CHANNEL,
  CLOSE_CHANNEL,
  MENU_VIEW_INSET,
  OPEN_CHANNEL,
  SIZE_CHANNEL,
  buildContextMenuModel,
  buildContextMenuTemplate,
  configureSpellChecker,
  installContextMenu,
  placeMenu,
  resolveSpellCheckerLanguages,
  toNativeTemplate
};

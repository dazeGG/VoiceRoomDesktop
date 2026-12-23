// @ts-check
'use strict';

// The right-click menu page. It only draws what the main process sends and
// answers with an item id; what an id does is decided in the main process.
(function initializeContextMenu() {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // lucide icons, inlined: [tag, attributes] per element.
  /** @type {Record<string, Array<[string, Record<string, string>]>>} */
  const ICONS = {
    'book-plus': [
      ['path', { d: 'M12 7v6' }],
      ['path', { d: 'M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20' }],
      ['path', { d: 'M9 10h6' }]
    ],
    'clipboard-paste': [
      ['path', { d: 'M11 14h10' }],
      ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v1.344' }],
      ['path', { d: 'm17 18 4-4-4-4' }],
      ['path', { d: 'M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 1.793-1.113' }],
      ['rect', { height: '4', rx: '1', width: '8', x: '8', y: '2' }]
    ],
    copy: [
      ['rect', { height: '14', rx: '2', ry: '2', width: '14', x: '8', y: '8' }],
      ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }]
    ],
    image: [
      ['rect', { height: '18', rx: '2', ry: '2', width: '18', x: '3', y: '3' }],
      ['circle', { cx: '9', cy: '9', r: '2' }],
      ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }]
    ],
    link: [
      ['path', { d: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' }],
      ['path', { d: 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' }]
    ],
    scissors: [
      ['circle', { cx: '6', cy: '6', r: '3' }],
      ['path', { d: 'M8.12 8.12 12 12' }],
      ['path', { d: 'M20 4 8.12 15.88' }],
      ['circle', { cx: '6', cy: '18', r: '3' }],
      ['path', { d: 'M14.8 14.8 20 20' }]
    ],
    'spell-check': [
      ['path', { d: 'm6 16 6-12 6 12' }],
      ['path', { d: 'M8 12h8' }],
      ['path', { d: 'm16 20 2 2 4-4' }]
    ],
    'text-select': [
      ['path', { d: 'M14 21h1' }],
      ['path', { d: 'M14 3h1' }],
      ['path', { d: 'M19 3a2 2 0 0 1 2 2' }],
      ['path', { d: 'M21 14v1' }],
      ['path', { d: 'M21 19a2 2 0 0 1-2 2' }],
      ['path', { d: 'M21 9v1' }],
      ['path', { d: 'M3 14v1' }],
      ['path', { d: 'M3 9v1' }],
      ['path', { d: 'M5 21a2 2 0 0 1-2-2' }],
      ['path', { d: 'M5 3a2 2 0 0 0-2 2' }],
      ['path', { d: 'M7 12h10' }],
      ['path', { d: 'M7 16h6' }],
      ['path', { d: 'M7 8h8' }],
      ['path', { d: 'M9 21h1' }],
      ['path', { d: 'M9 3h1' }]
    ]
  };

  const bridge = window.voiceRoomContextMenu;
  const menu = /** @type {HTMLElement} */ (document.getElementById('menu'));
  // The window must have been focused once before losing focus means "clicked away".
  let hadFocus = false;

  /** @param {string} name */
  function createIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const [tag, attributes] of ICONS[name] || []) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
      svg.append(node);
    }
    return svg;
  }

  /** @param {{ bold?: boolean, enabled?: boolean, icon?: string, id: string, label: string, shortcut?: string }} entry */
  function createItem(entry) {
    const item = document.createElement('div');
    item.className = 'ui-menu__item';
    if (entry.bold) item.classList.add('context-menu__item--bold');
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    item.dataset.id = entry.id;
    if (entry.enabled === false) item.setAttribute('aria-disabled', 'true');

    const icon = document.createElement('span');
    icon.className = 'ui-menu__icon';
    if (entry.icon) icon.append(createIcon(entry.icon));
    const text = document.createElement('span');
    text.className = 'ui-menu__text';
    text.textContent = entry.label;
    item.append(icon, text);
    if (entry.shortcut) {
      const shortcut = document.createElement('span');
      shortcut.className = 'ui-menu__shortcut';
      shortcut.textContent = entry.shortcut;
      item.append(shortcut);
    }
    return item;
  }

  function enabledItems() {
    return /** @type {HTMLElement[]} */ ([...menu.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')]);
  }

  /** @param {number} step */
  function moveFocus(step) {
    const items = enabledItems();
    if (items.length === 0) return;
    const index = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    const next = index === -1
      ? (step > 0 ? 0 : items.length - 1)
      : (index + step + items.length) % items.length;
    items[next].focus();
  }

  /** @param {HTMLElement} item */
  function choose(item) {
    if (item.getAttribute('aria-disabled') === 'true' || !item.dataset.id) return;
    bridge?.choose(item.dataset.id);
  }

  // Two frames after the page is emptied it has certainly been painted.
  function reportCleared() {
    requestAnimationFrame(() => requestAnimationFrame(() => bridge?.reportSize({ height: 0, width: 0 })));
  }

  /** @param {any} data */
  function render(data) {
    menu.replaceChildren();
    const items = Array.isArray(data?.items) ? data.items : [];
    if (items.length === 0) {
      menu.hidden = true;
      hadFocus = false;
      reportCleared();
      return;
    }

    if (typeof data.lang === 'string') document.documentElement.lang = data.lang;
    if (typeof data.theme === 'string') window.voiceRoomTheme.set(data.theme);
    const inset = data.inset || {};
    document.body.style.padding = `${inset.top || 0}px ${inset.right || 0}px ${inset.bottom || 0}px ${inset.left || 0}px`;
    menu.style.maxHeight = `${Number(data.maxHeight) || 480}px`;

    for (const entry of items) {
      if (entry.type === 'separator') {
        const separator = document.createElement('div');
        separator.className = 'ui-menu__separator';
        separator.setAttribute('role', 'separator');
        menu.append(separator);
      } else {
        menu.append(createItem(entry));
      }
    }
    menu.hidden = false;
    // Layout is forced here, so the size is final without waiting for a frame.
    const rect = menu.getBoundingClientRect();
    if (data.focusFirst) enabledItems()[0]?.focus();
    else menu.focus({ preventScroll: true });
    bridge?.reportSize({ height: Math.ceil(rect.height), width: Math.ceil(rect.width) });
  }

  menu.addEventListener('pointermove', (event) => {
    const item = /** @type {HTMLElement | null} */ (/** @type {Element} */ (event.target).closest('[role="menuitem"]'));
    if (item && item.getAttribute('aria-disabled') !== 'true' && document.activeElement !== item) item.focus();
  });
  menu.addEventListener('click', (event) => {
    const item = /** @type {HTMLElement | null} */ (/** @type {Element} */ (event.target).closest('[role="menuitem"]'));
    if (item) choose(item);
  });
  document.addEventListener('keydown', (event) => {
    switch (event.key) {
      case 'ArrowDown': moveFocus(1); break;
      case 'ArrowUp': moveFocus(-1); break;
      case 'Home': enabledItems()[0]?.focus(); break;
      case 'End': enabledItems().at(-1)?.focus(); break;
      case 'Enter':
      case ' ': {
        const item = document.activeElement;
        if (item instanceof HTMLElement && item.getAttribute('role') === 'menuitem') choose(item);
        break;
      }
      case 'Escape':
      case 'Tab':
        bridge?.close();
        break;
      default:
        return;
    }
    event.preventDefault();
  });
  // A press outside the menu (on its shadow) closes it, like clicking away from a native menu.
  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(/** @type {Node} */ (event.target))) bridge?.close();
  }, true);
  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (!menu.contains(/** @type {Node} */ (event.target))) bridge?.close();
  });
  window.addEventListener('focus', () => { hadFocus = true; });
  window.addEventListener('blur', () => {
    if (hadFocus) bridge?.close();
  });

  bridge?.onOpen(render);
})();

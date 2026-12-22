// @ts-check
'use strict';

// Draws the logo's cat mask into every <span data-cat-mark="scan"></span>:
//   scan     eyes look around, something is being checked
//   load     the mask fills up with the percentage
//   install  full mask, open eyes
//   error    warning crosses
//   lost     danger crosses, no connection
(function initializeCatMark() {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const HEAD = 'M20 38 L20 10 L41 29 L59 29 L80 10 L80 38 Q85 46 85 56 Q85 86 50 86 Q15 86 15 56 Q15 46 20 38 Z';
  // The visor hides 22 units of the mask, so the level skips over them.
  const BOTTOM = 86;
  const VISOR_TOP = 44;
  const BELOW_VISOR = 20;
  const FILLABLE = 54;
  let nextId = 0;

  /**
   * @param {string} name
   * @param {Record<string, string | number>} attributes
   */
  function shape(name, attributes) {
    const node = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    return node;
  }

  /** @param {number} percent */
  function levelTop(percent) {
    const filled = FILLABLE * Math.max(0, Math.min(100, percent)) / 100;
    return filled <= BELOW_VISOR ? BOTTOM - filled : VISOR_TOP - (filled - BELOW_VISOR);
  }

  function draw() {
    const id = `cat-mark-${nextId++}`;
    const svg = shape('svg', { class: 'cat-mark', viewBox: '8 4 84 86', 'aria-hidden': 'true' });
    const clip = shape('clipPath', { id });
    clip.append(shape('path', { d: HEAD }));
    const eyes = shape('g', { class: 'cat-mark__eyes' });
    eyes.append(shape('circle', { cx: 38, cy: 55, r: 6.5 }), shape('circle', { cx: 62, cy: 55, r: 6.5 }));
    svg.append(
      clip,
      shape('path', { class: 'cat-mark__head', d: HEAD }),
      shape('rect', { class: 'cat-mark__level', x: 0, y: BOTTOM, width: 100, height: 100, 'clip-path': `url(#${id})` }),
      shape('rect', { class: 'cat-mark__visor', x: 8, y: VISOR_TOP, width: 84, height: 22 }),
      eyes,
      shape('path', { class: 'cat-mark__crosses', d: 'M33 50l10 10M43 50l-10 10M57 50l10 10M67 50l-10 10' })
    );
    return svg;
  }

  /** @type {Window['voiceRoomMark']['set']} */
  function set(node, kind, percent = 0) {
    let svg = node.querySelector('.cat-mark');
    if (!svg) {
      svg = draw();
      node.replaceChildren(svg);
    }
    svg.setAttribute('data-kind', kind);
    // CSS `y`, not the attribute: only the property transitions.
    const level = /** @type {SVGRectElement} */ (svg.querySelector('.cat-mark__level'));
    level.style.setProperty('y', `${levelTop(kind === 'install' ? 100 : percent)}px`);
  }

  window.voiceRoomMark = { set };
  for (const node of document.querySelectorAll('[data-cat-mark]')) {
    set(node, /** @type {VoiceRoomMarkKind} */ (node.getAttribute('data-cat-mark')));
  }
})();

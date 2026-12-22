// @ts-check
'use strict';

const t = window.voiceRoomI18n.t;
const gate = window.voiceRoomUpdateGate;
/** @type {any} */
let lastState = null;
let busy = false;

/** @param {string} id */
function byId(id) {
  return /** @type {HTMLElement} */ (document.getElementById(id));
}

const elements = {
  mark: byId('updateMark'),
  percent: byId('updatePercent'),
  primary: /** @type {HTMLButtonElement} */ (byId('updatePrimary')),
  secondary: /** @type {HTMLButtonElement} */ (byId('updateSecondary')),
  text: byId('updateText'),
  title: byId('updateTitle'),
  versions: byId('updateVersions')
};

/** @param {unknown} value */
function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {unknown} bytes */
function toMegabytes(bytes) {
  return Math.round(/** @type {number} */ (bytes) / 1e6);
}

/**
 * @typedef {{ label: string, run: () => Promise<unknown> | undefined }} UpdateAction
 * @typedef {{
 *   actions: UpdateAction[],
 *   mark: VoiceRoomMarkKind,
 *   percent: number | null,
 *   text: string,
 *   title: string,
 *   versions: Array<string | { text: string, strong: boolean }>
 * }} UpdateView
 */

/**
 * What the window shows for a state of the gate. Anything the state lacks is
 * left out, never replaced with 0 or NaN.
 * @param {any} state
 * @returns {UpdateView}
 */
function describe(state) {
  const current = state?.currentVersion || '';
  const next = state?.nextVersion || '';
  const base = { actions: [], mark: /** @type {VoiceRoomMarkKind} */ ('scan'), percent: null, text: '', title: '', versions: [] };

  switch (state?.phase) {
    case 'downloading': {
      const progress = isNumber(state.progress) ? state.progress : null;
      const size = isNumber(state.transferred) && isNumber(state.total) && state.total > 0
        ? t('updDownloadSize', { done: toMegabytes(state.transferred), total: toMegabytes(state.total) })
        : '';
      return {
        ...base,
        mark: 'load',
        percent: progress,
        text: t('updDownloadText'),
        title: t('updDownloadTitle'),
        versions: [size && { text: size, strong: true }, current && next && `${current} → ${next}`].filter(Boolean)
      };
    }
    case 'installing':
      return { ...base, mark: 'install', text: t('updInstallText'), title: t('updInstallTitle'), versions: [next] };
    case 'update-error':
      if (!state.canProceed) {
        return { ...base, text: t('updErrorChecking'), title: t('updErrorTitle'), versions: [current] };
      }
      return {
        ...base,
        actions: [{ label: 'enterApp', run: () => gate?.proceed() }, { label: 'tryAgain', run: () => gate?.retry() }],
        mark: 'error',
        text: t('updErrorEnter'),
        title: t('updErrorTitle')
      };
    case 'site-unavailable':
      return {
        ...base,
        actions: [{ label: 'checkAgain', run: () => gate?.retry() }, { label: 'close', run: () => gate?.quit() }],
        mark: 'lost',
        text: t('updOfflineText'),
        title: t('connectionTitle')
      };
    default:
      return { ...base, text: t('updCheckText'), title: t('updCheckTitle'), versions: [current] };
  }
}

/**
 * @param {HTMLButtonElement} button
 * @param {UpdateAction | undefined} action
 */
function showAction(button, action) {
  const wasHidden = button.hidden;
  button.hidden = !action;
  if (!action) return false;
  button.textContent = t(action.label);
  button.onclick = () => {
    if (busy) return;
    busy = true;
    Promise.resolve(action.run())
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  };
  return wasHidden;
}

/** @param {HTMLElement} element @param {string} value */
function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

/** @param {any} state */
function renderState(state) {
  lastState = state;
  const view = describe(state);

  setText(elements.title, view.title);
  setText(elements.text, view.text);
  window.voiceRoomMark.set(elements.mark, view.mark, view.percent ?? 0);

  elements.percent.hidden = view.percent === null;
  if (view.percent !== null) {
    elements.percent.setAttribute('aria-valuenow', String(view.percent));
    setText(elements.percent, `${view.percent}%`);
  }

  const pieces = view.versions.filter(Boolean);
  elements.versions.hidden = pieces.length === 0;
  elements.versions.replaceChildren(...pieces.flatMap((piece, index) => {
    const node = document.createElement('span');
    if (typeof piece === 'string') node.textContent = piece;
    else {
      node.textContent = piece.text;
      node.className = 'update-size';
    }
    return index === 0 ? [node] : [' · ', node];
  }));

  const primaryAppeared = showAction(elements.primary, view.actions[0]);
  showAction(elements.secondary, view.actions[1]);
  if (primaryAppeared) elements.primary.focus();
}

if (gate?.onState) gate.onState(renderState);
renderState(lastState);
window.voiceRoomI18n.subscribe(() => renderState(lastState));

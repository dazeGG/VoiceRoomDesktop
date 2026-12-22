// @ts-check
'use strict';

// Shared by connection-lost.html and renderer-recovery.html.
const MIN_BUSY_MS = 600;

const reload = /** @type {HTMLButtonElement | null} */ (document.getElementById('recoveryReload'));
const logs = /** @type {HTMLButtonElement | null} */ (document.getElementById('recoveryLogs'));
const mark = document.getElementById('recoveryMark');

/** @param {number} ms */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The button as it looks while its action runs: a label and, on the connection
 * page, a mark that scans. A check can end within a few milliseconds, and the
 * change would then only flash, so it stays at least MIN_BUSY_MS.
 * @param {HTMLButtonElement} button
 */
async function runBusy(button, /** @type {() => Promise<unknown> | undefined} */ action) {
  const { busyLabel, busyMark, i18n } = button.dataset;
  const restoreMark = mark?.querySelector('.cat-mark')?.getAttribute('data-kind');
  const hadFocus = document.activeElement === button;
  const started = Date.now();

  button.disabled = true;
  if (busyLabel) {
    button.dataset.i18n = busyLabel;
    button.textContent = window.voiceRoomI18n.t(busyLabel);
    button.classList.replace('ui-button--primary', 'ui-button--ghost');
  }
  if (mark && busyMark) window.voiceRoomMark.set(mark, /** @type {VoiceRoomMarkKind} */ (busyMark));

  try {
    await Promise.resolve(action());
  } catch {
    // The screen stays; the button comes back for another try.
  }
  const remaining = MIN_BUSY_MS - (Date.now() - started);
  if (busyLabel && remaining > 0) await wait(remaining);

  button.disabled = false;
  if (busyLabel) {
    if (i18n) button.dataset.i18n = i18n;
    button.textContent = window.voiceRoomI18n.t(i18n || '');
    button.classList.replace('ui-button--ghost', 'ui-button--primary');
  }
  if (mark && busyMark && restoreMark) window.voiceRoomMark.set(mark, /** @type {VoiceRoomMarkKind} */ (restoreMark));
  if (hadFocus) button.focus();
}

reload?.addEventListener('click', () => {
  if (reload.disabled) return;
  runBusy(reload, () => window.voiceRoomRecovery?.reload?.());
});

logs?.addEventListener('click', () => {
  if (logs.disabled) return;
  runBusy(logs, () => window.voiceRoomRecovery?.openLogs?.());
});

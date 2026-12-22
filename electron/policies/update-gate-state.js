'use strict';

const { t } = require('../localization');

const SITE_CHECK_TIMEOUT_MS = 15_000;

function formatUpdateErrorMessage() {
  return t('updateError');
}

function formatCheckingSiteMessage() {
  return t('checkingSite');
}

function formatSiteUnavailableMessage() {
  return t('siteUnavailable');
}

function isSiteAvailabilityStatus(status) {
  return Number.isInteger(status) && status >= 200 && status < 400;
}

async function fetchWithTimeout(fetchImpl, url, { method, timeoutMs }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    return await fetchImpl(url, {
      method,
      redirect: 'follow',
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function checkSiteAvailability(appUrl, {
  fetchImpl = globalThis.fetch,
  timeoutMs = SITE_CHECK_TIMEOUT_MS
} = {}) {
  if (!appUrl || typeof fetchImpl !== 'function') return false;

  try {
    const headResponse = await fetchWithTimeout(fetchImpl, appUrl, { method: 'HEAD', timeoutMs });
    if (isSiteAvailabilityStatus(headResponse.status) && headResponse.status !== 405) return true;
  } catch {
    // Retry with GET below: some static hosts/proxies reject HEAD even when the
    // actual app shell is reachable. The final state still reports site
    // availability explicitly instead of hiding the updater failure.
  }

  try {
    const getResponse = await fetchWithTimeout(fetchImpl, appUrl, { method: 'GET', timeoutMs });
    return isSiteAvailabilityStatus(getResponse.status);
  } catch {
    // Network errors, DNS failures, TLS errors, and timeouts all mean the app
    // shell is not reachable enough to offer the explicit enter-app button.
    return false;
  }
}

function cleanVersion(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// A missing number stays null: the window leaves that piece out instead of showing 0.
function cleanBytes(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function createCheckingState({ currentVersion } = {}) {
  return {
    blocked: false,
    currentVersion: cleanVersion(currentVersion),
    message: t('checkingUpdate'),
    phase: 'checking',
    progress: null
  };
}

function createDownloadingState({ currentVersion, nextVersion, percent = 0, transferred, total } = {}) {
  // A size needs both numbers; one alone says nothing.
  const known = cleanBytes(total) > 0 && cleanBytes(transferred) !== null;
  return {
    blocked: false,
    currentVersion: cleanVersion(currentVersion),
    message: t('downloadingUpdate'),
    nextVersion: cleanVersion(nextVersion),
    phase: 'downloading',
    progress: Math.max(0, Math.min(100, Math.round(Number.isFinite(percent) ? percent : 0))),
    total: known ? cleanBytes(total) : null,
    transferred: known ? cleanBytes(transferred) : null
  };
}

function createInstallingState({ currentVersion, nextVersion } = {}) {
  return {
    blocked: false,
    currentVersion: cleanVersion(currentVersion),
    message: t('installingUpdate'),
    nextVersion: cleanVersion(nextVersion),
    phase: 'installing',
    progress: 100
  };
}

function createUpdateErrorState({ canProceed = true, currentVersion } = {}) {
  return {
    blocked: false,
    canProceed,
    currentVersion: cleanVersion(currentVersion),
    message: canProceed
      ? `${formatUpdateErrorMessage()} ${t('proceedWithoutUpdate')}`
      : `${formatUpdateErrorMessage()} ${t('checkingSite')}`,
    phase: 'update-error',
    progress: null
  };
}

function createSiteUnavailableState({ currentVersion } = {}) {
  return {
    blocked: true,
    canProceed: false,
    currentVersion: cleanVersion(currentVersion),
    message: formatSiteUnavailableMessage(),
    phase: 'site-unavailable',
    progress: null
  };
}

module.exports = {
  checkSiteAvailability,
  createCheckingState,
  createDownloadingState,
  createInstallingState,
  createSiteUnavailableState,
  createUpdateErrorState,
  isSiteAvailabilityStatus
};

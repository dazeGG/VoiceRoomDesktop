'use strict';

const { t } = require('../localization');

const { BrowserWindow, ipcMain } = require('electron');
const {
  createScreenProfileId,
  getScreenQualityMaxHeight,
  getScreenQualityMaxWidth,
  getWindowSourceHandle,
  normalizeApplyProfileRequest,
  normalizeDesktopCapturePickerSelection,
  normalizeScreenFpsId,
  normalizeScreenQualityId
} = require('../policies/desktop-capture');
const desktopCaptureState = require('./state');
const {
  cancelDesktopCapturePickerSession,
  clearPendingDesktopCaptureSource,
  getDesktopAudioCapabilities,
  getDesktopCapturePickerSessionForEvent,
  getDesktopCaptureSourceForSelection,
  getDesktopCaptureSources,
  getStreamAudioWindow,
  isDesktopCaptureWindowSourceGone,
  isNativeOnlyScreenCaptureEligible,
  openDesktopCapturePickerWindow,
  peekPendingDesktopCaptureSource,
  refreshDesktopCapturePickerSources,
  resolveDesktopCapturePickerSession,
  serializeDesktopSource,
  setPendingDesktopCaptureSource,
  setStreamAudioWindow,
  storeDesktopCaptureSourceSnapshot,
  takeGrantedDesktopCapture,
  usesPortalPicker
} = desktopCaptureState;
const {
  ensureMacMicrophoneAccess,
  getFrameScopeKey,
  isTrustedFrame,
  isTrustedOrAppLoadingFrame,
  openMacMicrophoneSettings,
  openMacScreenCaptureSettings
} = require('../security');
const {
  reconfigureNativeCaptureSession,
  startNativeCaptureSession,
  stopNativeCaptureSession
} = require('../native/capture');
const { startSafeSystemAudioCapture, stopSafeSystemAudioCapture } = require('../native/audio');
const log = require('../logger');

function configureDesktopCaptureIpc() {
  ipcMain.handle('desktop-capture:get-sources', async (event) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const frameKey = getFrameScopeKey(event.senderFrame);
    const sources = await getDesktopCaptureSources();
    if (frameKey) storeDesktopCaptureSourceSnapshot(frameKey, sources);

    return sources.map(serializeDesktopSource);
  });

  ipcMain.handle('desktop-capture:open-picker', async (event, options = {}) => {
    const frameKey = getFrameScopeKey(event.senderFrame);
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const parentWindow = BrowserWindow.fromWebContents(event.sender);
    const portal = usesPortalPicker();
    const sources = await getDesktopCaptureSources({ portal });
    if (!sources.length) {
      if (portal) return { cancelled: true, ok: false };
      throw new Error(t('noSources'));
    }

    // frameKey comes last: the page must not choose which snapshot the picker refreshes.
    const selection = await openDesktopCapturePickerWindow(parentWindow, sources, { ...options, frameKey, portal });
    if (selection.cancelled) {
      return {
        cancelled: true,
        ok: false
      };
    }

    const { source } = selection;
    const audioOptions = {
      allowEchoFallback: false,
      enabled: selection.streamAudioEnabled,
      mode: 'safe-system'
    };
    const audioCapture = setPendingDesktopCaptureSource(frameKey, source, audioOptions, {
      fpsId: selection.fpsId,
      qualityId: selection.qualityId
    });
    setStreamAudioWindow(frameKey, process.platform === 'win32' && selection.appAudioOnly ? getWindowSourceHandle(source.id) : 0);

    return {
      audioCapture,
      fpsId: selection.fpsId,
      maxHeight: getScreenQualityMaxHeight(selection.qualityId, selection.fpsId),
      maxWidth: getScreenQualityMaxWidth(selection.qualityId, selection.fpsId),
      ok: true,
      profileId: createScreenProfileId(selection.qualityId, selection.fpsId),
      qualityId: selection.qualityId,
      source: serializeDesktopSource(source),
      streamAudioEnabled: process.platform === 'linux' ? audioCapture.mode === 'safe-system' : selection.streamAudioEnabled
    };
  });

  ipcMain.handle('desktop-capture:select-source', async (event, sourceId, audioOptions = 'loopback', captureOptions = {}) => {
    const normalizedCaptureOptions = typeof captureOptions === 'object' && captureOptions !== null ? captureOptions : {};
    const frameKey = getFrameScopeKey(event.senderFrame);
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const source = await getDesktopCaptureSourceForSelection(frameKey, sourceId);
    if (!source) {
      throw new Error('Desktop capture source is no longer available.');
    }

    const qualityId = normalizeScreenQualityId(normalizedCaptureOptions.qualityId);
    const fpsId = normalizeScreenFpsId(normalizedCaptureOptions.fpsId);
    const audioCapture = setPendingDesktopCaptureSource(frameKey, source, audioOptions, normalizedCaptureOptions);
    setStreamAudioWindow(frameKey, 0);
    return {
      audioCapture,
      fpsId,
      maxHeight: getScreenQualityMaxHeight(qualityId, fpsId),
      maxWidth: getScreenQualityMaxWidth(qualityId, fpsId),
      ok: true,
      qualityId
    };
  });

  ipcMain.handle('desktop-audio:get-capabilities', (event) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop audio is only available for the configured VoiceRoom URL.');
    }

    return getDesktopAudioCapabilities();
  });

  ipcMain.handle('native-capture:prepare', (event) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const pending = peekPendingDesktopCaptureSource(event.senderFrame);
    if (!pending?.source) return { ok: false, reason: 'no-pending-source' };
    if (!isNativeOnlyScreenCaptureEligible(pending)) {
      return {
        ok: false,
        reason: pending.source.id?.startsWith('screen:') ? 'chromium-audio-required' : 'source-not-screen'
      };
    }

    try {
      return startNativeCaptureSession(event.sender, {
        fps: pending.fps,
        maxHeight: pending.maxHeight,
        maxWidth: pending.maxWidth,
        qualityId: pending.qualityId,
        sourceId: pending.source.id
      });
    } catch (error) {
      log.error('Native capture session failed to prepare:', error);
      return { ok: false, reason: 'start-failed' };
    }
  });

  ipcMain.handle('native-capture:commit-prepared', (event, sourceId = '') => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    clearPendingDesktopCaptureSource(String(sourceId || ''));
    return true;
  });

  ipcMain.handle('native-capture:start', (event) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const granted = takeGrantedDesktopCapture(event.senderFrame);
    if (!granted) return { ok: false, reason: 'no-granted-source' };

    try {
      return startNativeCaptureSession(event.sender, {
        fps: granted.fps,
        maxHeight: granted.maxHeight,
        maxWidth: granted.maxWidth,
        qualityId: granted.qualityId,
        sourceId: granted.sourceId
      });
    } catch (error) {
      log.error('Native capture session failed to start:', error);
      return { ok: false, reason: 'start-failed' };
    }
  });

  ipcMain.handle('native-capture:stop', (event, sessionId = '') => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    return stopNativeCaptureSession(String(sessionId || ''));
  });

  ipcMain.handle('desktop-capture:apply-profile', async (event, options = {}) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop capture is only available for the configured VoiceRoom URL.');
    }

    const { fps, fpsId, maxHeight, maxWidth, qualityId } = normalizeApplyProfileRequest(options);
    const result = await reconfigureNativeCaptureSession({ fps, maxHeight, maxWidth });

    if (!result.ok) {
      return {
        fpsId,
        maxHeight,
        maxWidth,
        ok: false,
        qualityId,
        reason: result.reason || 'reconfigure-failed'
      };
    }

    return {
      fpsId,
      maxHeight,
      maxWidth,
      ok: true,
      qualityId
    };
  });

  ipcMain.handle('desktop-audio:start-safe-system', (event, options = {}) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop audio is only available for the configured VoiceRoom URL.');
    }

    // The page never chooses the app window itself: only the shell's picker does.
    const source = options && typeof options === 'object' ? options : {};
    const session = startSafeSystemAudioCapture(event.sender, {
      ...source,
      targetWindow: getStreamAudioWindow(getFrameScopeKey(event.senderFrame))
    });
    return { sessionId: session.sessionId };
  });

  ipcMain.handle('desktop-audio:ensure-media-access', async (event) => {
    if (!isTrustedOrAppLoadingFrame(event.senderFrame)) {
      throw new Error('Desktop audio is only available for the configured VoiceRoom URL.');
    }

    return ensureMacMicrophoneAccess();
  });

  ipcMain.handle('desktop-audio:open-settings', (event, options = {}) => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop audio is only available for the configured VoiceRoom URL.');
    }

    if (process.platform === 'darwin') {
      if (options.target === 'microphone') {
        openMacMicrophoneSettings();
        return { ok: true, target: 'mac-microphone' };
      }

      openMacScreenCaptureSettings({ force: true });
      return { ok: true, target: 'mac-screen-capture' };
    }

    return { ok: false, target: '' };
  });

  ipcMain.handle('desktop-audio:stop', (event, sessionId = '') => {
    if (!isTrustedFrame(event.senderFrame)) {
      throw new Error('Desktop audio is only available for the configured VoiceRoom URL.');
    }

    return stopSafeSystemAudioCapture(sessionId);
  });
}

function serializePickerState(session) {
  return {
    // Only the Windows audio helper can capture a single app.
    appAudioSupported: process.platform === 'win32',
    streamAudioSupported: process.platform !== 'linux' || getDesktopAudioCapabilities().modes.safeSystem === true,
    portal: session.portal,
    defaultFpsId: session.defaultFpsId,
    defaultQualityId: session.defaultQualityId,
    defaultStreamAudioEnabled: session.defaultStreamAudioEnabled,
    sources: session.sources.map(serializeDesktopSource)
  };
}

function configureScreenPickerIpc() {
  ipcMain.handle('screen-picker:get-state', (event) => {
    return serializePickerState(getDesktopCapturePickerSessionForEvent(event));
  });

  ipcMain.handle('screen-picker:refresh', async (event) => {
    const session = getDesktopCapturePickerSessionForEvent(event);
    await refreshDesktopCapturePickerSources(session);
    return serializePickerState(session);
  });

  ipcMain.handle('screen-picker:select', async (event, selection = {}) => {
    const session = getDesktopCapturePickerSessionForEvent(event);
    const normalized = normalizeDesktopCapturePickerSelection(selection);
    // The window may have been closed while the picker was open. Say so and keep
    // the picker open instead of failing the share.
    if (!session.portal && await isDesktopCaptureWindowSourceGone(normalized.sourceId)) {
      return { ok: false, reason: 'source-gone' };
    }
    resolveDesktopCapturePickerSession(session, normalized);
    return { ok: true };
  });

  ipcMain.handle('screen-picker:cancel', (event) => {
    const session = getDesktopCapturePickerSessionForEvent(event);
    cancelDesktopCapturePickerSession(session);
    return { ok: true };
  });
}

module.exports = {
  configureDesktopCaptureIpc,
  configureScreenPickerIpc,
  clearChromiumCaptureOwners: desktopCaptureState.clearChromiumCaptureOwners,
  isDesktopCaptureBusy: desktopCaptureState.isDesktopCaptureBusy,
  recordGrantedDesktopCapture: desktopCaptureState.recordGrantedDesktopCapture,
  takePendingDesktopCaptureSource: desktopCaptureState.takePendingDesktopCaptureSource
};

'use strict';

const { validPlayout, VERSION } = require('./voice-frames');
const { exact, publicCode } = require('./voice-protocol');
const { OWNER_AUDIO, isPrivateCredential, isPrivateCommand } = require('./voice-private');
const { MAX_LEASE_MS, isOwnerStart, liveExpiry, validLease } = require('./voice-owner');
const { RAW_VIDEO_COMMANDS, validRawVideoPayload } = require('./voice-raw-video');

const PRIVATE_CUES = new Set(['peer-join', 'peer-leave', 'mic-mute', 'mic-unmute',
  'output-mute', 'output-unmute', 'stream-start', 'stream-stop', 'stream-viewer-join', 'stream-viewer-leave']);
const CHANNEL = 'desktop-native-voice:';
const MAX_COMMANDS = 16;
const OUTPUT_PROBE_IDLE_MS = 5000;
const START_REQUIRED = ['callId', 'url', 'token', 'tracks', 'outputDeviceId', 'muted'];
const START_KEYS = new Set([...START_REQUIRED, 'volumes', 'masterVolume']);
const TRACK_SID = /^TR_[a-zA-Z0-9_-]{1,125}$/;
const JWT = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
// Only these public fallback labels from the call engine may enter the disk log.
const FALLBACK_REASONS = new Set([
  'admission_expired', 'admission_refused', 'admission_revoked', 'admission_unreachable',
  'capability_failed', 'deafened_during_unmute', 'handoff_disconnected', 'handoff_failed',
  'handoff_stalled', 'helper_fault', 'helper_stopped', 'mute_failed', 'mute_refused',
  'preference_disabled', 'renewal_unreachable', 'start_failed', 'start_refused', 'stats_stalled',
  'track_volume_limit', 'transport_disconnected', 'unmute_failed', 'unmute_refused',
  'unsupported_output', 'unsupported_volume', 'update_failed', 'update_refused',
  'capture_failed', 'capture_interrupted', 'media_failed', 'output_lost', 'ownership_lost',
  'processing_failed', 'realtime_disconnected', 'renewal_failed', 'snapshot_failed'
]);

function resolveVoiceOrigins(trustedOrigin, configured = '') {
  const origins = new Set();
  if (trustedOrigin.startsWith('https://')) origins.add(trustedOrigin.replace(/^https:/, 'wss:'));
  const site = /^https:\/\/(?:app\.)?((?:dev\.)?voiceroom\.ru)$/.exec(trustedOrigin)?.[1];
  if (site) {
    origins.add(`wss://livekit.${site}`);
    origins.add(`wss://livekit-fallback.${site}`);
  }
  const override = new Set();
  for (const candidate of configured.split(',')) {
    const value = candidate.trim();
    try {
      const url = new URL(value);
      if (url.protocol === 'wss:' && (value === url.origin || value === `${url.origin}/`)) {
        override.add(url.origin);
      }
    } catch {
      // Ignore malformed override entries.
    }
  }
  return override.size ? override : origins;
}

const bounded = (value, max) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL.test(value);
const validCallId = (value) => bounded(value, 128) && value.trim() === value;
const validTracks = (value) => Array.isArray(value) && value.length <= 128
  && Array.from(value).every((track) => bounded(track, 128) && TRACK_SID.test(track))
  && new Set(value).size === value.length;
const validGain = (value) => Number.isFinite(value) && value >= 0 && value <= 2;
const validVolumes = (value) => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Object.keys(value).length <= 128
  && Object.entries(value).every(([sid, gain]) => TRACK_SID.test(sid) && validGain(gain));
const validOutput = (value) => value === null || bounded(value, 512);
const rejected = (code) => ({ ok: false, code });
const untrustedFrame = () => Object.assign(new Error('untrusted-frame'), { code: 'untrusted-frame' });

function validUrl(value, origins) {
  if (!bounded(value, 4096) || !value.startsWith('wss://') || /[\s\\#]/.test(value)) return false;
  try {
    const url = new URL(value);
    return origins.has(url.origin) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validStart(input, origins) {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    && START_REQUIRED.every((key) => Object.hasOwn(input, key))
    && Object.keys(input).every((key) => START_KEYS.has(key))
    && validCallId(input.callId) && validUrl(input.url, origins)
    && bounded(input.token, 16384) && JWT.test(input.token) && !isPrivateCredential(input.token)
    && validTracks(input.tracks) && validOutput(input.outputDeviceId) && typeof input.muted === 'boolean'
    && (!Object.hasOwn(input, 'volumes') || validVolumes(input.volumes))
    && (!Object.hasOwn(input, 'masterVolume') || validGain(input.masterVolume));
}

function validPrivateStart(input, origins) {
  if (!isPrivateCommand('private-join', input, origins) || !validUrl(input.url, origins)) return false;
  const credentials = new URL(input.url).searchParams.getAll('vr_gate_credential');
  return credentials.length === 1 && bounded(credentials[0], 4096) &&
    (!Object.hasOwn(input, 'outputDevice') || validOutput(input.outputDevice)) &&
    (!Object.hasOwn(input, 'volumes') || validVolumes(input.volumes)) &&
    (!Object.hasOwn(input, 'masterVolume') || validGain(input.masterVolume));
}

function validUpdate(input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    && Object.hasOwn(input, 'callId') && validCallId(input.callId)
    && Object.keys(input).every((key) => {
      switch (key) {
        case 'callId': return true;
        case 'tracks': return validTracks(input.tracks);
        case 'volumes': return validVolumes(input.volumes);
        case 'masterVolume': return validGain(input.masterVolume);
        case 'outputDeviceId': return validOutput(input.outputDeviceId);
        case 'muted': return typeof input.muted === 'boolean';
        default: return false;
      }
    });
}

function rendererEvent({ kind, payload }, exclusive) {
  switch (kind) {
    case 'owner-media': return { kind, ...payload };
    case 'media-ready': return { kind };
    case 'transport': return { kind, state: payload.state };
    case 'device': return {
      kind,
      outputDeviceId: payload.outputDevice,
      effectiveOutputDeviceId: payload.effectiveOutputDevice,
      defaultOutputDeviceId: payload.defaultOutputDevice,
      fallback: payload.fallback,
      muted: payload.muted
    };
    case 'stats': return {
      kind,
      jitterBufferDelaySeconds: payload.jitterBufferDelay,
      jitterBufferEmittedCount: payload.jitterBufferEmittedCount,
      concealedSamples: payload.concealedSamples,
      silentConcealedSamples: payload.silentConcealedSamples,
      concealmentEvents: payload.concealmentEvents,
      totalSamplesReceived: payload.totalSamplesReceived,
      ...(exclusive && Number.isSafeInteger(payload.packetsReceived) && { packetsReceived: payload.packetsReceived }),
      packetsLost: payload.packetsLost,
      ...(payload.recoveringTracks > 0 && { recoveringTracks: payload.recoveringTracks }),
      rttSeconds: payload.rtt,
      at: Date.now()
    };
  }
}

function observeVoiceHealth(health, { kind, payload }) {
  if (kind === 'transport') health.transport = payload.state;
  if (kind === 'device') {
    health.muted = payload.muted;
    health.requestedOutput = payload.outputDevice === null ? 'default' : 'explicit';
    health.output = payload.effectiveOutputDevice === null ? 'unavailable'
      : payload.fallback ? 'fallback' : 'available';
  }
  if (kind === 'stats') {
    health.statsAt = performance.now();
    health.renderSessions = payload.renderSessions;
    health.renderGeneration = payload.renderGeneration;
    health.renderPulls = payload.renderPulls;
    health.playoutRunning = payload.playoutRunning;
    health.receiveStreams = payload.receiveStreams;
    health.requestedTracks = payload.requestedTracks;
    health.desiredTracks = payload.desiredTracks;
    health.attachedTracks = payload.attachedTracks;
    if (Number.isSafeInteger(payload.packetsReceived) && payload.packetsReceived > (health.packets ?? 0)) {
      health.packetAt = health.statsAt;
    }
    health.packets = payload.packetsReceived;
    health.lastPullAt = Number.isSafeInteger(payload.lastRenderPullAgeMs)
      ? health.statsAt - payload.lastRenderPullAgeMs : undefined;
    if (payload.totalSamplesReceived > health.received || payload.jitterBufferEmittedCount > health.emitted) {
      health.progressAt = health.statsAt;
    }
    health.received = payload.totalSamplesReceived;
    health.emitted = payload.jitterBufferEmittedCount;
  }
}

function logVoiceEnd(log, health, reason) {
  const now = performance.now();
  const age = (time) => time === undefined ? null : Math.round(now - time);
  try {
    log?.info('Native voice session retiring', {
      reason, elapsedMs: age(health.startedAt), transport: health.transport ?? null,
      output: health.output ?? null, muted: health.muted, renderSessions: health.renderSessions ?? null,
      requestedOutput: health.requestedOutput ?? null, renderGeneration: health.renderGeneration ?? null,
      renderPulls: health.renderPulls ?? null, sinceRenderPullMs: age(health.lastPullAt),
      playoutRunning: health.playoutRunning ?? null, receiveStreams: health.receiveStreams ?? null,
      requestedTracks: health.requestedTracks ?? null, desiredTracks: health.desiredTracks ?? null,
      attachedTracks: health.attachedTracks ?? null,
      sincePacketProgressMs: age(health.packetAt),
      sinceStatsMs: age(health.statsAt), sinceMediaProgressMs: age(health.progressAt)
    });
  } catch {
    // A file transport failure must not interrupt helper retirement.
  }
}

function createVoiceQuitHandler(app, stop) {
  let shutdown;
  return (event) => {
    if (!shutdown) {
      const stopping = stop();
      if (!stopping) return false;
      shutdown = Promise.resolve(stopping).then((closed) => {
        shutdown = null;
        if (closed) app.quit();
        else app.exit(0);
      }, () => app.exit(0));
    }
    event.preventDefault();
    return true;
  };
}

function createNativeVoiceIpc({
  app, ipcMain, isTrustedFrame, trustedOrigin, mediaOrigins, startNativeVoice, stopNativeVoice,
  outputProbeIdleMs = OUTPUT_PROBE_IDLE_MS, log, enableOwnerV2 = false, enablePrivateV1 = false,
  enableRawVideo = false,
  pttCutoffMs = 350,
  privateMedia,
  probePrivateVoice = () => require('./voice').probePrivateVoice(),
  probeRawVideo = () => require('./voice').probeRawVideo(),
  attachPrivateAgreement = options => require('./voice-private-agreement').attachNativePrivateAgreement(options)
}) {
  const origins = resolveVoiceOrigins(trustedOrigin, mediaOrigins);
  // The packaged owner handshake is checked at build time. Keep a locally
  // replaced helper's actual capabilities for future renderer negotiations.
  let browserPlayoutVersion = 1;
  let privateProbe;
  let privateAvailable = false;
  let privatePlayoutAvailable = false;
  let rawVideoProbe;
  let primary = null;
  let generation = 0;
  let accepting = false;
  let quitting = false;
  let current = null;
  let using = null;
  let outputProbe = null;
  let outputProbeTimer;
  let draining;
  const retiring = new Map();
  const privateMediaCutoffs = new Set();
  let pending = 0;
  let tail = Promise.resolve();

  let pressSequence = 0;
  let heldPress;
  function globalPushToTalk(sender, phase) {
    if (!accepting || sender !== primary || !trusted(sender, sender?.mainFrame)) return;
    if (phase === 'pressed') {
      heldPress ??= { id: ++pressSequence, owner: current };
      return heldPress.id;
    }
    const press = heldPress;
    heldPress = undefined;
    if (!press) return;
    const owner = press.owner;
    if (owner && owner === current && owner.capturePress === press.id) {
      owner.capturePress = undefined;
      // Do not wait for renderer IPC or other commands before writing the physical key-up.
      void owner.session.request('owner-mic', { enabled: false, inputDevice: null }, { cutoffMs: pttCutoffMs })
        .catch(error => retire(owner, error?.code));
    }
    return press.id;
  }

  function isHeld(owner, pressId) {
    return heldPress?.id === pressId && heldPress?.owner === owner;
  }

  function allowCapture(owner, enabled, pressId) {
    if (enabled && pressId !== undefined && !isHeld(owner, pressId)) return false;
    if (enabled) owner.capturePress = pressId;
    return true;
  }

  function acknowledgeCapture(owner, enabled, request) {
    // Keep the hold latched until we know that a renderer-requested mute reached the device.
    if (!enabled && request === owner.micRequest) owner.capturePress = undefined;
  }
  const validPress = value => Number.isSafeInteger(value) && value > 0;

  function enqueue(run) {
    pending += 1;
    const result = tail.then(run).finally(() => { pending -= 1; });
    tail = result.catch(() => {});
    return result;
  }

  function trusted(sender, frame) {
    return Boolean(!quitting && primary && sender === primary && frame
      && !sender.isDestroyed() && !frame.detached && frame === sender.mainFrame
      && frame.origin === trustedOrigin && isTrustedFrame(frame));
  }

  function scope(event) {
    if (!accepting || !trusted(event.sender, event.senderFrame)) throw untrustedFrame();
    return { sender: event.sender, frame: event.senderFrame, generation };
  }

  function stillCurrent(owner) {
    return accepting && owner.generation === generation && trusted(owner.sender, owner.frame);
  }

  function emit(owner, payload) {
    if (!stillCurrent(owner)) return;
    try {
      owner.frame.send(`${CHANNEL}event`, { callId: owner.callId, ...payload });
    } catch {
      // Electron may dispose the frame between the scope check and delivery.
    }
  }

  function stopHelper() {
    clearTimeout(outputProbeTimer);
    outputProbe = null;
    if (draining) return draining;
    const stopped = stopNativeVoice();
    if (!stopped) {
      using = null;
      return undefined;
    }
    const owner = using;
    const job = Promise.resolve(stopped).then((closed) => {
      if (closed !== false && using === owner) using = null;
      if (closed === false && owner?.leaseId && owner.session) {
        const exited = owner.session.connection?.exited;
        if (exited) void exited.then(() => { if (using === owner) using = null; });
      }
      return closed;
    }).finally(() => {
      if (draining === job) draining = undefined;
    });
    draining = job;
    return job;
  }

  async function confirmPrivateMediaCutoff(owner) {
    if (!privateMediaCutoffs.has(owner)) return true;
    if (!(await owner.privateMedia.stopLocally())) return false;
    privateMediaCutoffs.delete(owner);
    if (retiring.get(owner.callId) === owner) retiring.delete(owner.callId);
    return true;
  }

  function retire(owner, code, reason = 'replaced') {
    if (!owner || current !== owner) return owner?.retirement;
    clearTimeout(owner.leaseTimer);
    current = null;
    owner.agreement?.stop();
    if (owner.privateMedia) privateMediaCutoffs.add(owner);
    const mediaStopped = confirmPrivateMediaCutoff(owner);
    const stopped = using === owner ? stopHelper() : draining;
    logVoiceEnd(log, owner.health, code ? publicCode(code) : reason);
    const job = Promise.allSettled([stopped, mediaStopped]).then(([helper, media]) => {
      const closed = helper.status === 'fulfilled' && helper.value !== false &&
        media.status === 'fulfilled' && media.value === true;
      if (closed && current?.callId !== owner.callId) {
        if (code) emit(owner, { kind: 'fault', code: publicCode(code) });
        emit(owner, { kind: 'stopped' });
      }
      return closed;
    }).finally(() => {
      if (!privateMediaCutoffs.has(owner) && retiring.get(owner.callId) === owner) retiring.delete(owner.callId);
    });
    owner.retirement = job;
    retiring.set(owner.callId, owner);
    return job;
  }

  function bindPrivateAgreement(owner, session, role) {
    const active = () => current === owner && stillCurrent(owner);
    const agreement = attachPrivateAgreement({
      callId: owner.privateCallId, peer: owner.peer, role, session, current: active,
      ...(privateMedia && { onMediaRevoked() {
        void owner.privateMedia?.stopLocally().then(closed => {
          if (!closed) return retire(owner, 'private-agreement');
        });
      } }),
      report(status) {
        if (active()) emit(owner, { kind: 'private-status', phase: status.phase, code: status.code, failure: status.failure });
      },
      async close() {
        if (await retire(owner, 'private-agreement') === false) throw new Error('stop-timeout');
      }
    });
    if (!active()) {
      agreement.stop();
      return;
    }
    owner.agreement = agreement;
    if (privateMedia && privatePlayoutAvailable && session.capabilities?.privatePlayoutVersion === 1 && owner.privateSeatToken) {
      const { createPrivateMediaSession } = require('./voice-private-media');
      const binding = { callId: owner.privateCallId, generation: owner.mediaGeneration,
        localPeer: owner.localPeer, peer: owner.peer, room: owner.room };
      owner.privateMedia = createPrivateMediaSession({ binding, agreement, origins,
        admission: privateMedia.admissionFor(owner.sender, binding, owner.privateSeatToken),
        createHost: options => {
          let open = true;
          let attempted = false;
          let ready = false;
          let pending = 0;
          let cuePending = false;
          let lastCue = -Infinity;
          const canPlay = () => open && active() && secured(owner);
          const host = privateMedia.createHost(owner.sender, { ...options, async pushPlayout(sequence, pcm) {
            if (!canPlay() || pending >= 4 || !validPlayout(sequence, pcm)) return false;
            attempted = true;
            pending++;
            try {
              await session.request('private-playout', { sequence, pcm });
              ready = canPlay();
              return ready;
            } catch (error) {
              if (canPlay()) void retire(owner, error?.code || 'output-not-rendering');
              return false;
            } finally {
              pending--;
              pcm.fill(0);
            }
          } });
          owner.playPrivateCue = async cue => {
            if (!canPlay() || !ready || !host.playCue) return { handled: attempted };
            const now = performance.now();
            if (cuePending || now - lastCue < 90) return { handled: true };
            lastCue = now;
            cuePending = true;
            try { await host.playCue(cue); }
            catch { if (canPlay()) void retire(owner, 'output-not-rendering'); }
            finally { cuePending = false; }
            return { handled: true };
          };
          let closing;
          return { ...host, close() {
            if (closing) return closing;
            open = false;
            // Earlier packets precede stop on the trusted pipe. No new host
            // opens before the old renderer and the native ring are closed.
            const silence = attempted && active() ? session.request('private-playout-stop') : undefined;
            const attempt = Promise.all([host.close(), silence]).then(([closed]) => {
              owner.playPrivateCue = undefined;
              return closed;
            });
            closing = attempt;
            const retryable = () => { if (closing === attempt) closing = undefined; };
            void attempt.then(closed => { if (closed !== true) retryable(); }, retryable);
            return attempt;
          } };
        },
        onLost: () => { void retire(owner, 'private-agreement'); }
      });
    }
  }

  function secured(owner) {
    return owner.agreement?.status().phase === 'secured';
  }

  function invalidate() {
    accepting = false;
    heldPress = undefined;
    generation += 1;
    if (current?.privateCallId) return retire(current, undefined, 'invalidated');
    if (current) {
      clearTimeout(current.leaseTimer);
      logVoiceEnd(log, current.health, 'invalidated');
    }
    current = null;
    return stopHelper();
  }

  function attachWindow(window) {
    const webContents = window.webContents;
    if (primary && primary !== webContents) void invalidate();
    primary = webContents;
    accepting = true;
    webContents.on('did-start-navigation', (details) => {
      if (primary === webContents && details.isMainFrame && !details.isSameDocument) void invalidate();
    });
    const resume = () => {
      if (primary === webContents && !quitting) accepting = true;
    };
    webContents.on('did-navigate', () => {
      if (primary !== webContents || quitting) return;
      // A commit fences the old document even if a provisional load was interrupted.
      void invalidate();
      resume();
    });
    webContents.on('did-stop-loading', resume);
    webContents.on('render-process-gone', () => {
      if (primary === webContents) void invalidate();
    });
    const close = () => {
      if (primary !== webContents) return;
      primary = null;
      void invalidate();
    };
    webContents.once('destroyed', close);
    window.once('closed', close);
  }

  function configure() {
    ipcMain.on(`${CHANNEL}expose`, (event) => {
      event.returnValue = trusted(event.sender, event.senderFrame);
    });
    ipcMain.handle(`${CHANNEL}get-capability`, (event, ...args) => {
      const caller = scope(event);
      if (args.length) throw new Error('bad-payload');
      const base = { available: true, protocol: VERSION, ...(enableOwnerV2 && {
        ownerVersion: 2, ownerAudio: browserPlayoutVersion === 1 ? { ...OWNER_AUDIO, browserPlayoutVersion } : OWNER_AUDIO
      }) };
      if (enableOwnerV2 && enableRawVideo) rawVideoProbe ??= Promise.resolve().then(probeRawVideo).catch(() => false);
      if (enablePrivateV1) {
        privateProbe ??= Promise.resolve().then(probePrivateVoice).then(result => {
          privatePlayoutAvailable = result?.privateVersion === 1 && result.privatePlayoutVersion === 1;
          privateAvailable = result === true || result?.privateVersion === 1;
          return privateAvailable;
        }, () => false);
      }
      if (!rawVideoProbe && !privateProbe) return base;
      return Promise.all([rawVideoProbe, privateProbe]).then(([raw, privateAudio]) => {
        if (!stillCurrent(caller)) throw untrustedFrame();
        return { ...base, ...(raw === true && { rawVideoVersion: 1 }), ...(privateAudio && {
          privateVersion: 1, ownerAudio: base.ownerAudio ?? OWNER_AUDIO,
          ...(privateMedia && privatePlayoutAvailable && { privateMediaVersion: 2 })
        }) };
      });
    });
    ipcMain.handle(`${CHANNEL}capture-cutoff`, async (event, ...extra) => {
      const caller = scope(event);
      if (extra.length) throw new Error('bad-payload');
      if (current?.leaseId) return false;
      // A stalled handshake can retire before main receives the session (and its exit promise).
      // Recheck the supervisor on the next cutoff query after a late process exit.
      if (using?.privateCallId && !using.session) await stopHelper();
      else if (using?.leaseId && draining) await draining;
      await Promise.all([...privateMediaCutoffs].map(confirmPrivateMediaCutoff));
      return stillCurrent(caller) && canBrowserCapture();
    });
    ipcMain.handle(`${CHANNEL}list-outputs`, (event, ...args) => {
      const owner = scope(event);
      if (args.length) throw new Error('bad-payload');
      if (pending >= MAX_COMMANDS) throw new Error('too-many-requests');
      return enqueue(async () => {
        if (await draining === false) throw new Error('stop-timeout');
        if (!stillCurrent(owner)) throw untrustedFrame();
        const active = current?.session;
        if (!active) clearTimeout(outputProbeTimer);
        try {
          const session = active ?? outputProbe ?? await startNativeVoice({ callScoped: true });
          if (!stillCurrent(owner)) throw untrustedFrame();
          if (!active && !outputProbe) {
            outputProbe = session;
            session.once('terminal', () => {
              if (outputProbe === session) void stopHelper();
            });
          }
          const { outputs } = await session.request('list-outputs');
          if (!stillCurrent(owner)) throw untrustedFrame();
          if (!active) {
            outputProbeTimer = setTimeout(() => { void stopHelper(); }, outputProbeIdleMs);
            outputProbeTimer.unref();
          }
          return outputs;
        } catch (error) {
          if (!active && outputProbe && stillCurrent(owner)) await stopHelper();
          throw new Error(publicCode(error?.code));
        }
      });
    });
    function start(mode, event, input, ...extra) {
      const privateCall = mode === 'private';
      const ownerV2 = mode === 'owner';
      const owner = scope(event);
      if ((ownerV2 && !enableOwnerV2) || (privateCall && !privateAvailable)) return rejected('disabled-by-env');
      let role, seatToken;
      if (privateCall) {
        if (!input || !['initiator', 'responder'].includes(input.role)) return rejected('bad-payload');
        ({ role, seatToken, ...input } = input);
        if (seatToken !== undefined && (!privateMedia || typeof seatToken !== 'string' ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(seatToken))) return rejected('bad-payload');
      }
      if (extra.length || !(privateCall ? validPrivateStart(input, origins) :
        ownerV2 ? isOwnerStart(input, origins, validStart) : validStart(input, origins))) {
        return rejected('bad-payload');
      }
      if (current?.leaseId || using?.leaseId || privateMediaCutoffs.size) return rejected('session-active');
      if (pending >= MAX_COMMANDS) return rejected('too-many-requests');
      owner.callId = privateCall ? input.generation : input.callId;
      owner.muted = input.muted;
      owner.micRequest = 0;
      owner.health = { startedAt: performance.now(), received: 0, emitted: 0, muted: input.muted };
      void retire(current);
      current = owner;
      if (privateCall) {
        owner.privateCallId = input.callId;
        owner.privateSeatToken = seatToken;
        owner.peer = input.peer;
        owner.localPeer = input.localPeer;
        owner.room = input.room;
        owner.leaseId = input.generation;
        owner.mediaGeneration = input.generation;
      }
      if (ownerV2) {
        owner.leaseId = input.leaseId;
        owner.mediaGeneration = input.generation;
        setDeadline(owner, input.expiresAt);
      }
      return enqueue(async () => {
        if (await draining === false) {
          if (current === owner) current = null;
          return rejected('stop-timeout');
        }
        if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
        if (using?.leaseId && using !== owner) {
          await retire(owner, 'session-active');
          return rejected('session-active');
        }
        clearTimeout(outputProbeTimer);
        if ((ownerV2 || privateCall) && outputProbe) {
          if (await stopHelper() === false) {
            await retire(owner, 'helper-unavailable');
            return rejected('stop-timeout');
          }
          if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
        }
        const probe = outputProbe;
        outputProbe = null;
        using = owner;
        try {
          const rawVideo = ownerV2 && await rawVideoProbe === true;
          if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
          const session = probe ?? await startNativeVoice({ callScoped: true, ...(ownerV2 && { ownerV2: true }),
            ...(rawVideo && { rawVideo: true }), ...(privateCall && { privateV1: true, privateOrigins: origins }) });
          if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
          owner.session = session;
          if (ownerV2) browserPlayoutVersion = session.capabilities?.browserPlayoutVersion;
          session.setRequestedMute(owner.muted);
          session.on('event', (frame) => {
            if (current !== owner) return;
            if (frame.kind === 'private-peer') {
              if (!privateCall || frame.payload.peer !== owner.peer) void retire(owner, 'bad-event');
              return;
            }
            if (frame.kind === 'owner-media' && (frame.payload.generation !== owner.mediaGeneration ||
                (privateCall && frame.payload.peers.some(p => p.identity !== owner.peer)))) {
              void retire(owner, 'bad-event');
              return;
            }
            observeVoiceHealth(owner.health, frame);
            emit(owner, rendererEvent(frame, ownerV2 || privateCall));
          });
          session.once('terminal', (code) => {
            if (current === owner) void retire(owner, code);
          });
          const { url, token, tracks, outputDeviceId, volumes, masterVolume } = input;
          const result = privateCall ? await session.request('private-join', input) : await session.request(ownerV2 ? 'owner-join' : 'join', {
            url, token, tracks, outputDevice: outputDeviceId, muted: owner.muted, volumes, masterVolume,
            ...(ownerV2 && { identity: input.identity, room: input.room, generation: input.generation })
          }, { muteRecorded: true });
          if ((ownerV2 || privateCall) && (result.identity !== (privateCall ? input.localPeer : input.identity) || result.room !== input.room || result.captureInitialized !== false)) {
            await retire(owner, 'owner-mismatch');
            return rejected('owner-mismatch');
          }
          if (privateCall && current === owner && stillCurrent(owner)) bindPrivateAgreement(owner, session, role);
          return current === owner && stillCurrent(owner)
            ? {
              ok: true,
              ...(rawVideo && session.capabilities?.rawVideoVersion === 1 && { rawVideoVersion: 1 }),
              ...(rawVideo && session.capabilities?.rawVideoDemandVersion === 1 && { rawVideoDemandVersion: 1 })
            }
            : rejected('session-stopped');
        } catch (error) {
          await retire(owner, error?.code);
          return rejected(publicCode(error?.code));
        }
      });
    }
    ipcMain.handle(`${CHANNEL}start`, (...args) => start('receive', ...args));
    ipcMain.handle(`${CHANNEL}owner-start`, (...args) => start('owner', ...args));
    ipcMain.handle(`${CHANNEL}private-start`, (...args) => start('private', ...args));
    function privateCommand(event, input, extra) {
      scope(event);
      if (!privateAvailable || extra.length || !exact(input, ['callId', 'generation', 'command', 'payload'])) throw new Error('bad-payload');
      const owner = current;
      if (!owner?.privateCallId || input.callId !== owner.privateCallId || input.generation !== owner.mediaGeneration ||
          !owner.session || !stillCurrent(owner)) throw new Error('stale-call');
      const { command, payload } = input;
      if (command === 'private-status' && exact(payload, []) && owner.agreement) return owner.agreement.status();
      if (command === 'private-media-cue' && exact(payload, ['cue', 'volume']) &&
          PRIVATE_CUES.has(payload.cue) && validGain(payload.volume)) {
        return owner.playPrivateCue?.(payload) ?? { handled: false };
      }
      if (owner.privateMedia && command === 'private-media-output' && exact(payload, ['screen','gain']) &&
          typeof payload.screen === 'boolean' && validGain(payload.gain)) {
        return owner.privateMedia.setOutput(payload).then(() => ({ ok: true }));
      }
      if (owner.privateMedia && command === 'private-media-open') {
        const { parseIntent } = require('../ui/private-media/profiles');
        const intent = parseIntent(payload);
        if (!intent) throw new Error('bad-payload');
        return owner.privateMedia.open(intent).catch(async error => {
          if (['cancelled', 'unsupported-profile'].includes(error?.message)) return { ok:false, code:error.message };
          if (!['private_media_pending', 'private_media_ineligible'].includes(error?.code)) {
            await retire(owner, 'private-agreement');
          }
          throw new Error('private-agreement');
        });
      }
      if (owner.privateMedia && command === 'private-media-stop' && exact(payload, [])) {
        return owner.privateMedia.stop().then(() => ({ ok: true })).catch(async () => {
          await retire(owner, 'private-agreement');
          throw new Error('private-agreement');
        });
      }
      const valid = (
        ['owner-arm', 'owner-snapshot', 'list-inputs'].includes(command) && exact(payload, [])
      ) || (command === 'owner-mic' && (exact(payload, ['enabled', 'inputDevice']) ||
          (exact(payload, ['enabled', 'inputDevice', 'pressId']) && validPress(payload.pressId))) &&
          typeof payload.enabled === 'boolean' && validOutput(payload.inputDevice))
        || (command === 'owner-processing' && exact(payload, ['gain', 'gateThreshold', 'noiseMode']) &&
          validGain(payload.gain) && Number.isFinite(payload.gateThreshold) && payload.gateThreshold >= 0 &&
          payload.gateThreshold <= 1 && ['browser', 'off', 'rnnoise'].includes(payload.noiseMode));
      if (!valid) throw new Error('bad-payload');
      if ((command === 'owner-arm' || (command === 'owner-mic' && payload.enabled)) && !secured(owner)) throw new Error('private-agreement');
      if (command === 'owner-mic' && !allowCapture(owner, payload.enabled, payload.pressId))
        return { enabled: false, pttReleased: true };
      const request = command === 'owner-mic' ? ++owner.micRequest : undefined;
      const helperPayload = command === 'owner-mic' ? { enabled: payload.enabled, inputDevice: payload.inputDevice } : payload;
      return owner.session.request(command, helperPayload).then(reply => {
        if (current !== owner || !stillCurrent(owner)) throw new Error('stale-call');
        if ((command === 'owner-snapshot' && (reply.generation !== owner.mediaGeneration || reply.peers.some(p => p.identity !== owner.peer))) ||
            (command === 'owner-mic' && reply.enabled !== payload.enabled)) {
          throw Object.assign(new Error('bad-response'), { code: 'bad-response' });
        }
        if (command === 'owner-mic' && payload.enabled && payload.pressId !== undefined && !isHeld(owner, payload.pressId)) {
          return { enabled: false, pttReleased: true };
        }
        if (command === 'owner-mic') acknowledgeCapture(owner, payload.enabled, request);
        return reply;
      }).catch(async error => {
        await retire(owner, publicCode(error?.code));
        throw new Error(publicCode(error?.code));
      });
    }
    ipcMain.handle(`${CHANNEL}private-command`, async (event, input, ...extra) => {
      try {
        return privateCommand(event, input, extra);
      } finally {
        const key = input?.command === 'private-key' && input.payload?.key;
        if ((key instanceof Uint8Array || Array.isArray(key)) && key.length === 32) key.fill(0);
      }
    });
    function setDeadline(owner, expiresAt) {
      clearTimeout(owner.leaseTimer);
      const ttl = Math.min(MAX_LEASE_MS, expiresAt - Date.now());
      owner.deadline = performance.now() + ttl;
      owner.leaseTimer = setTimeout(() => { void retire(owner, 'lease-expired'); }, Math.max(0, ttl));
      owner.leaseTimer.unref();
    }
    function activeOwner(event, input, fields) {
      scope(event);
      if (!enableOwnerV2) throw new Error('disabled-by-env');
      if (!exact(input, ['callId', 'leaseId', ...fields]) || !validCallId(input.callId) || !validLease(input.leaseId)) {
        throw new Error('bad-payload');
      }
      const owner = current;
      if (!owner || owner.privateCallId || owner.callId !== input.callId || owner.leaseId !== input.leaseId) throw new Error('stale-call');
      if (owner.deadline <= performance.now() || !owner.session) throw new Error('session-stopped');
      return owner;
    }
    ipcMain.handle(`${CHANNEL}owner-raw-video`, async (event, input, ...extra) => {
      const owner = activeOwner(event, input, ['generation', 'command', 'payload']);
      if (extra.length || !RAW_VIDEO_COMMANDS.includes(input.command) ||
          !validRawVideoPayload(input.command, input.payload)) throw new Error('bad-payload');
      if (!enableRawVideo || owner.session.capabilities?.rawVideoVersion !== 1) return rejected('video-hardware-unavailable');
      if (!owner.armed || input.generation !== owner.mediaGeneration || !stillCurrent(owner)) return rejected('session-stopped');
      try {
        const reply = await owner.session.request(input.command, input.payload);
        if (current !== owner || !stillCurrent(owner) || performance.now() >= owner.deadline) return rejected('session-stopped');
        return { ok: true, ...reply };
      } catch (error) {
        return rejected(publicCode(error?.code));
      }
    });
    ipcMain.handle(`${CHANNEL}owner-renew`, (event, input, ...extra) => {
      const owner = activeOwner(event, input, ['expiresAt']);
      if (extra.length || !liveExpiry(input.expiresAt)) return rejected('bad-payload');
      if (!owner.armed) return rejected('not-armed');
      setDeadline(owner, input.expiresAt);
      return { ok: true };
    });
    ipcMain.handle(`${CHANNEL}owner-playout`, async (event, input, ...extra) => {
      const owner = activeOwner(event, input, ['generation', 'sequence', 'pcm']);
      if (input.generation !== owner.mediaGeneration || !stillCurrent(owner)) return rejected('session-stopped');
      if (extra.length || !validPlayout(input.sequence, input.pcm)) return rejected('bad-payload');
      try {
        await owner.session.request('owner-playout', { sequence: input.sequence, pcm: input.pcm });
        return current === owner && stillCurrent(owner) && performance.now() < owner.deadline
          ? { ok: true } : rejected('session-stopped');
      } catch (error) {
        await retire(owner, error?.code);
        return rejected(publicCode(error?.code));
      }
    });
    ipcMain.handle(`${CHANNEL}owner-arm`, async (event, input, ...extra) => {
      const owner = activeOwner(event, input, ['expiresAt']);
      if (extra.length || !liveExpiry(input.expiresAt)) return rejected('bad-payload');
      if (owner.armed || owner.arming) return rejected('session-active');
      owner.arming = true;
      setDeadline(owner, input.expiresAt);
      try {
        await owner.session.request('owner-arm');
        if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
        owner.armed = true;
        return { ok: true };
      } catch (error) {
        await retire(owner, error?.code);
        return rejected(publicCode(error?.code));
      }
    });
    ipcMain.handle(`${CHANNEL}owner-mic`, async (event, input, ...extra) => {
      const tagged = input && Object.hasOwn(input, 'pressId');
      const owner = activeOwner(event, input, tagged ? ['enabled', 'inputDeviceId', 'pressId'] : ['enabled', 'inputDeviceId']);
      if (tagged && !validPress(input.pressId)) return rejected('bad-payload');
      if (extra.length || typeof input.enabled !== 'boolean' || !validOutput(input.inputDeviceId)) return rejected('bad-payload');
      if (!owner.armed) return input.enabled ? rejected('not-armed') : { ok: true };
      if (!allowCapture(owner, input.enabled, input.pressId)) return { ok: true, pttReleased: true };
      const request = ++owner.micRequest;
      try {
        // Write the cutoff directly to the helper. Output enumeration or renderer gain updates may be queued.
        const reply = await owner.session.request('owner-mic', { enabled: input.enabled, inputDevice: input.inputDeviceId });
        if (reply.enabled !== input.enabled) throw Object.assign(new Error('bad-response'), { code: 'bad-response' });
        acknowledgeCapture(owner, input.enabled, request);
        if (current !== owner || !stillCurrent(owner)) return rejected('session-stopped');
        if (input.enabled && tagged && !isHeld(owner, input.pressId)) return { ok: true, pttReleased: true };
        return request === owner.micRequest ? { ok: true } : rejected('session-stopped');
      } catch (error) {
        await retire(owner, error?.code);
        return rejected(publicCode(error?.code));
      }
    });
    ipcMain.handle(`${CHANNEL}owner-inputs`, async (event, input, ...extra) => {
      const owner = activeOwner(event, input, []);
      if (extra.length) throw new Error('bad-payload');
      const reply = await owner.session.request('list-inputs');
      if (current !== owner || !stillCurrent(owner)) throw new Error('stale-call');
      return reply.inputs;
    });
    ipcMain.handle(`${CHANNEL}owner-processing`, async (event, input, ...extra) => {
      const fields = ['gain', 'gateThreshold'];
      if (input && Object.hasOwn(input, 'noiseMode')) fields.push('noiseMode');
      const owner = activeOwner(event, input, fields);
      const valid = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
      const noiseMode = input.noiseMode ?? 'browser';
      if (extra.length || !valid(input.gain, 2) || !valid(input.gateThreshold, 1) ||
          !['browser', 'off', 'rnnoise'].includes(noiseMode)) return rejected('bad-payload');
      try {
        await owner.session.request('owner-processing', { gain: input.gain, gateThreshold: input.gateThreshold, noiseMode });
        return current === owner && stillCurrent(owner) ? { ok: true } : rejected('session-stopped');
      } catch (error) {
        await retire(owner, error?.code);
        return rejected(publicCode(error?.code));
      }
    });
    ipcMain.handle(`${CHANNEL}owner-snapshot`, async (event, input, ...extra) => {
      const owner = activeOwner(event, input, []);
      if (extra.length) throw new Error('bad-payload');
      const snapshot = await owner.session.request('owner-snapshot');
      if (current !== owner || !stillCurrent(owner) || snapshot.generation !== owner.mediaGeneration) throw new Error('stale-call');
      return snapshot;
    });
    ipcMain.handle(`${CHANNEL}update`, (event, input, ...extra) => {
      scope(event);
      if (extra.length || !validUpdate(input)) return rejected('bad-payload');
      const owner = current;
      if (owner?.callId !== input.callId) return rejected('stale-call');
      const needsAgreement = owner.privateCallId && (input.muted === false || input.tracks?.length > 0);
      if (needsAgreement && !secured(owner)) return rejected('private-agreement');
      if (pending >= MAX_COMMANDS) return rejected('too-many-requests');
      if (input.muted !== undefined) {
        owner.muted = input.muted;
        owner.session?.setRequestedMute(input.muted);
      }
      return enqueue(async () => {
        if (current !== owner || !stillCurrent(owner) || !owner.session) return rejected('session-stopped');
        if (needsAgreement && !secured(owner)) return rejected('private-agreement');
        const { callId, outputDeviceId, ...payload } = input;
        if (outputDeviceId !== undefined) payload.outputDevice = outputDeviceId;
        if (!Object.keys(payload).length) return { ok: true };
        try {
          await owner.session.request('update', payload, { muteRecorded: true });
          return current === owner && stillCurrent(owner) ? { ok: true } : rejected('session-stopped');
        } catch (error) {
          await retire(owner, error?.code);
          return rejected(publicCode(error?.code));
        }
      });
    });
    ipcMain.handle(`${CHANNEL}stop`, async (event, input, ...extra) => {
      const caller = scope(event);
      if (extra.length || !(exact(input, ['callId']) || exact(input, ['callId', 'reason'])) ||
          !validCallId(input.callId)) throw new Error('bad-payload');
      const previous = retiring.get(input.callId);
      const reason = FALLBACK_REASONS.has(input.reason) ? input.reason : 'renderer-stop';
      const stopped = current?.callId === input.callId ? retire(current, undefined, reason)
        : previous?.generation === caller.generation ? previous.retirement.then(async confirmed => {
          if (confirmed) return true;
          if (!(await confirmPrivateMediaCutoff(previous))) return false;
          return using !== previous || await stopHelper() !== false;
        })
        : using?.callId === input.callId && using.generation === caller.generation ? stopHelper() : undefined;
      if (await stopped === false) throw new Error('stop-timeout');
    });
  }

  function stopForQuit() {
    quitting = true;
    const stopped = invalidate();
    if (!privateMediaCutoffs.size) return stopped;
    const privateStops = [...privateMediaCutoffs].map(confirmPrivateMediaCutoff);
    return Promise.all([stopped, ...privateStops])
      .then(receipts => receipts.every(confirmed => confirmed !== false));
  }

  function canBrowserCapture() {
    return !current?.leaseId && !using?.leaseId && privateMediaCutoffs.size === 0;
  }
  return { configure, attachWindow, globalPushToTalk, stopForQuit, canBrowserCapture, handleQuit: createVoiceQuitHandler(app, stopForQuit) };
}

module.exports = { createNativeVoiceIpc, createVoiceQuitHandler };

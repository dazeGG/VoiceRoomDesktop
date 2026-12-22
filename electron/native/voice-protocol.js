'use strict';

const { PRIVATE_COMMANDS, isPrivateReply, isPrivateSnapshot } = require('./voice-private');
const { isOwnerMedia } = require('./voice-owner');
const { VIDEO_COMMANDS, VIDEO_ERRORS, isVideoReply } = require('./voice-mixed-video');
const { RAW_VIDEO_COMMANDS, RAW_VIDEO_ERRORS, isRawVideoReply } = require('./voice-raw-video');

const version = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const errors = {
  ...Object.fromEntries(VIDEO_COMMANDS.map(kind => [kind, VIDEO_ERRORS])),
  ...Object.fromEntries(RAW_VIDEO_COMMANDS.map(kind => [kind, RAW_VIDEO_ERRORS])),
  'owner-raw-video-demand': [...RAW_VIDEO_ERRORS, 'video-demand-unsupported'],
  'private-attribute': ['bad-payload', 'private-agreement', 'not-joined', 'device-probe-timeout'],
  'private-key': ['bad-payload', 'private-agreement', 'not-joined', 'device-probe-timeout'],
  'private-snapshot': ['bad-payload', 'not-joined'],
  'owner-join': ['bad-payload', 'already-joined', 'not-owner', 'owner-mismatch', 'device-probe-timeout', 'device-unavailable', 'device-switch-failed', 'output-not-rendering', 'join-timeout', 'join-failed'],
  'owner-arm': ['bad-payload', 'not-owner', 'not-joined', 'transport-unavailable', 'publish-failed', 'publish-timeout', 'device-probe-timeout', 'input-unavailable'],
  'list-inputs': ['bad-payload', 'device-probe-timeout', 'device-unavailable'],
  'owner-processing': ['bad-payload', 'not-owner', 'not-joined', 'processing-requires-rejoin'],
  'owner-playout': ['bad-payload', 'not-owner', 'not-joined', 'output-not-rendering', 'device-unavailable',
    'device-probe-timeout', 'transport-unavailable', 'too-many-requests'],
  'private-playout-stop': ['bad-payload', 'not-joined', 'output-not-rendering', 'device-probe-timeout'],
  'owner-mic': ['bad-payload', 'not-owner', 'not-armed', 'not-joined', 'transport-unavailable', 'input-unavailable', 'publish-failed', 'publish-timeout', 'device-probe-timeout'],
  'owner-snapshot': ['bad-payload', 'not-owner', 'not-joined', 'media-capacity'],
  join: ['device-probe-timeout', 'bad-payload', 'already-joined', 'device-unavailable', 'device-switch-failed', 'output-not-rendering', 'join-timeout', 'join-failed'],
  leave: ['device-probe-timeout', 'bad-payload', 'leave-timeout', 'leave-failed'],
  shutdown: ['device-probe-timeout', 'bad-payload', 'leave-timeout', 'leave-failed'],
  subscriptions: ['bad-payload', 'not-joined'],
  'output-mute': ['device-probe-timeout', 'bad-payload', 'not-joined', 'device-unavailable', 'output-not-rendering'],
  'output-device': ['device-probe-timeout', 'bad-payload', 'not-joined', 'device-unavailable', 'device-switch-failed', 'output-not-rendering'],
  'list-outputs': ['device-probe-timeout', 'bad-payload', 'device-unavailable'],
  update: ['device-probe-timeout', 'bad-payload', 'not-joined', 'device-unavailable', 'device-switch-failed', 'output-not-rendering'],
  ping: ['bad-payload']
};
errors['private-join'] = errors['owner-join'];
errors['private-playout'] = [...errors['owner-playout'], 'private-agreement'];
const publicCodes = new Set([
  ...Object.values(errors).flat(),
  'disabled-by-env', 'session-active', 'session-stopped', 'helper-unavailable', 'too-many-requests',
  'handshake-timeout', 'bad-frame', 'bad-handshake', 'bad-event', 'bad-response', 'version-mismatch',
  'helper-fault', 'helper-exited', 'heartbeat-lost', 'pipe-error', 'spawn-error', 'request-timeout',
  'restart-failed', 'untrusted-frame', 'owner-reconnect', 'lease-expired', 'subscription-lost'
]);

function publicCode(code) {
  return publicCodes.has(code) ? code : 'helper-unavailable';
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

const nonnegative = (value) => Number.isFinite(value) && value >= 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const nullable = (value, valid) => value === null || valid(value);
const text = (value) => typeof value === 'string';

function isHello(payload, owner = false, privateCall = false, rawVideo = false) {
  const keys = ['receive', 'capture', 'publish', 'outputSelection'];
  if (privateCall) {
    keys.push('privateVersion');
    if (payload?.capabilities?.privatePlayoutVersion === 1) keys.push('privatePlayoutVersion');
  }
  else if (owner) {
    keys.push('ownerVersion');
    if (payload?.capabilities?.browserPlayoutVersion === 1) keys.push('browserPlayoutVersion');
    if (rawVideo && payload?.capabilities?.rawVideoVersion === 1) {
      keys.push('rawVideoVersion');
      if (payload.capabilities.rawVideoDemandVersion === 1) keys.push('rawVideoDemandVersion');
    }
  }
  return exact(payload, ['helperVersion', 'capabilities'])
    && text(payload.helperVersion) && version.test(payload.helperVersion)
    && exact(payload.capabilities, keys) && (privateCall ? payload.capabilities.privateVersion === 1 : !owner || payload.capabilities.ownerVersion === 2)
    && payload.capabilities.receive === true && payload.capabilities.capture === (owner || privateCall)
    && payload.capabilities.publish === (owner || privateCall) && payload.capabilities.outputSelection === true;
}

function isReady(payload) {
  return exact(payload, ['captureInitialized']) && payload.captureInitialized === false;
}

function isOutput(device) {
  return exact(device, ['id', 'name', 'isDefault']) && text(device.id) && text(device.name)
    && typeof device.isDefault === 'boolean';
}

function isDevice(payload, owner = false) {
  return exact(payload, ['outputDevice', 'effectiveOutputDevice', 'defaultOutputDevice', 'fallback',
    'muted', 'captureEnabled', 'captureInitialized', 'outputs'])
    && nullable(payload.outputDevice, text) && nullable(payload.effectiveOutputDevice, text)
    && nullable(payload.defaultOutputDevice, text)
    && nullable(payload.fallback, (value) => value === 'selected-output-unavailable')
    && typeof payload.muted === 'boolean' && typeof payload.captureEnabled === 'boolean'
    && typeof payload.captureInitialized === 'boolean' && (owner || (!payload.captureEnabled && !payload.captureInitialized))
    && Array.isArray(payload.outputs) && payload.outputs.every(isOutput);
}

function isStats(payload, owner = false) {
  const fields = ['jitterBufferDelay', 'jitterBufferEmittedCount', 'concealedSamples',
    'silentConcealedSamples', 'concealmentEvents', 'totalSamplesReceived', 'packetsLost', 'rtt',
    'captureSessions', 'renderSessions'];
  const extended = [...fields, 'renderGeneration', 'renderPulls', 'lastRenderPullAgeMs'];
  const diagnostics = ['playoutRunning', 'receiveStreams', 'requestedTracks', 'desiredTracks', 'attachedTracks'];
  const hasDiagnostics = Object.hasOwn(payload, 'playoutRunning');
  if (hasDiagnostics && !(typeof payload.playoutRunning === 'boolean'
      && diagnostics.slice(1).every((key) => count(payload[key])))) return false;
  const render = hasDiagnostics ? [...extended, ...diagnostics] : extended;
  const known = Object.hasOwn(payload, 'recoveringTracks') ? [...render, 'recoveringTracks'] : render;
  if (Object.hasOwn(payload, 'recoveringTracks') && !(hasDiagnostics && count(payload.recoveringTracks))) return false;
  const hasRenderHealth = (exact(payload, known) ||
    (exact(payload, [...known, 'packetsReceived']) && count(payload.packetsReceived)))
    && count(payload.renderGeneration) && nullable(payload.renderPulls, count)
    && nullable(payload.lastRenderPullAgeMs, count);
  return (hasRenderHealth || exact(payload, fields))
    && nonnegative(payload.jitterBufferDelay) && count(payload.jitterBufferEmittedCount)
    && count(payload.concealedSamples) && count(payload.silentConcealedSamples)
    && count(payload.concealmentEvents) && count(payload.totalSamplesReceived)
    && Number.isSafeInteger(payload.packetsLost) && nullable(payload.rtt, nonnegative)
    && nullable(payload.captureSessions, owner ? count : (value) => value === 0) && nullable(payload.renderSessions, count);
}

function isEvent(kind, payload, owner = false, privateCall = false) {
  if (kind === 'private-peer') return privateCall && isPrivateSnapshot(payload);
  owner ||= privateCall;
  switch (kind) {
    case 'transport':
      return exact(payload, ['state']) && ['connected', 'reconnecting', 'disconnected'].includes(payload.state);
    case 'owner-media': return owner && isOwnerMedia(payload, exact);
    case 'device': return isDevice(payload, owner);
    case 'media-ready': return isReady(payload);
    case 'stats': return isStats(payload, owner);
    default: return false;
  }
}

function isReply(kind, payload, owner = false, privateCall = false) {
  if (!exact(payload, ['command', 'data'])) return false;
  if (kind === 'owner-playout') return owner && !privateCall && exact(payload.data, []);
  if (kind === 'private-playout' || kind === 'private-playout-stop') return privateCall && exact(payload.data, []);
  if (VIDEO_COMMANDS.includes(kind)) return owner && isVideoReply(kind, payload.data);
  if (RAW_VIDEO_COMMANDS.includes(kind)) return owner && !privateCall && isRawVideoReply(kind, payload.data);
  if (PRIVATE_COMMANDS.includes(kind)) return privateCall && isPrivateReply(kind, payload.data);
  if (privateCall && kind === 'owner-join') return false;
  owner ||= privateCall;
  if (kind === 'owner-join') return owner && exact(payload.data, ['identity', 'room', 'captureInitialized']) &&
    text(payload.data.identity) && text(payload.data.room) && payload.data.captureInitialized === false;
  if (kind === 'owner-snapshot') return owner && isOwnerMedia(payload.data, exact);
  if (kind === 'owner-arm') return owner && exact(payload.data, ['armed']) && payload.data.armed === true;
  if (kind === 'list-inputs') return owner && exact(payload.data, ['inputs']) && Array.isArray(payload.data.inputs)
    && payload.data.inputs.length <= 256 && payload.data.inputs.every(isOutput);
  if (kind === 'owner-processing') return owner && exact(payload.data, ['applied']) && payload.data.applied === true;
  if (kind === 'owner-mic') return owner && exact(payload.data, ['enabled']) && typeof payload.data.enabled === 'boolean';
  if (['join', 'output-mute', 'output-device', 'update'].includes(kind)) return isDevice(payload.data, owner);
  if (kind === 'list-outputs') {
    const { data } = payload;
    return exact(data, ['outputs']) && Array.isArray(data.outputs)
      && data.outputs.every(isOutput);
  }
  return exact(payload.data, []);
}

function isError(kind, payload, privateCall = false) {
  if (privateCall && ['owner-mic', 'owner-arm'].includes(kind) && exact(payload, ['command', 'code']) && payload.code === 'private-agreement') return true;
  return exact(payload, ['command', 'code']) && errors[kind]?.includes(payload.code);
}

module.exports = { exact, isHello, isReady, isEvent, isReply, isError, publicCode };

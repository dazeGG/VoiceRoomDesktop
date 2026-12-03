'use strict';

const { encode } = require('./voice-frames');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX16 = /^[a-f0-9]{32}$/;
const HEX32 = /^[a-f0-9]{64}$/;
const SEAT = /^c-[a-f0-9]{32}$/;
const PRIVATE_COMMANDS = ['private-join', 'private-key', 'private-attribute', 'private-snapshot'];
const OWNER_AUDIO = Object.freeze({ profile: 'webrtc-apm', maxGain: 2, noiseModes: Object.freeze(['browser', 'off', 'rnnoise']) });
const keys = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k));
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const index = n => Number.isInteger(n) && n >= 0 && n < 16;

function isPrivateCredential(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
    return matches(SEAT, claims.sub) || Object.keys(claims.attributes || {}).some(k => k.startsWith('vr.private.'));
  } catch {
    return false;
  }
}

function hasPrivateAudio(capabilities) {
  const audio = capabilities?.ownerAudio;
  const fields = ['privateVersion', 'ownerAudio'];
  if (capabilities?.privatePlayoutVersion === 1) fields.push('privatePlayoutVersion');
  return keys(capabilities, fields) && capabilities.privateVersion === 1 &&
    keys(audio, ['profile', 'maxGain', 'noiseModes']) && audio.profile === OWNER_AUDIO.profile &&
    audio.maxGain === OWNER_AUDIO.maxGain && Array.isArray(audio.noiseModes) &&
    audio.noiseModes.length === OWNER_AUDIO.noiseModes.length && OWNER_AUDIO.noiseModes.every(m => audio.noiseModes.includes(m));
}

function validState(raw, local = false) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 1024) return false;
  try {
    const s = JSON.parse(raw);
    const base = ['v', 'sid', 'red'];
    if (s.v !== 1 || !matches(HEX16, s.sid) || typeof s.red !== 'boolean' || (local && s.red)) return false;
    if (keys(s, base)) return true;
    if (!matches(HEX16, s.hs)) return false;
    if (keys(s, [...base, 'hs', 'hello'])) return matches(HEX32, s.hello);
    const commit = [...base, 'hs', 'to', 'index', 'commit'];
    return matches(HEX16, s.to) && index(s.index) && matches(HEX32, s.commit) &&
      (keys(s, commit) || (keys(s, [...commit, 'reveal']) && matches(HEX32, s.reveal)));
  } catch {
    return false;
  }
}

// The authenticated SFU verifies the signature. A regular call or main-room JWT cannot start
// this mode. The origin set is supplied by the main process. It never comes from the renderer.
function validJoin(p, origins) {
  const required = ['callId', 'generation', 'localPeer', 'peer', 'room', 'url', 'token', 'tracks', 'muted'];
  if (!p || !required.every(k => Object.hasOwn(p, k)) ||
      !Object.keys(p).every(k => [...required, 'outputDevice', 'volumes', 'masterVolume'].includes(k)) ||
      !matches(UUID, p.callId) || !matches(HEX16, p.generation) || !matches(SEAT, p.localPeer) || !matches(SEAT, p.peer) ||
      p.localPeer === p.peer || typeof p.room !== 'string' || !p.room.length || p.room.length > 255 ||
      !Array.isArray(p.tracks) || p.tracks.length || p.muted !== true || typeof p.url !== 'string' ||
      typeof p.token !== 'string' || p.token.length > 16384) return false;
  try {
    const url = new URL(p.url);
    if (!origins?.has(url.origin) || url.username || url.password || url.hash ||
        !(url.protocol === 'wss:' || (url.protocol === 'ws:' && url.hostname === '127.0.0.1'))) return false;
    const token = p.token.split('.');
    if (token.length !== 3 || !token.every(s => /^[a-zA-Z0-9_-]+$/.test(s))) return false;
    const header = JSON.parse(Buffer.from(token[0], 'base64url'));
    const { sub, exp, video, attributes } = JSON.parse(Buffer.from(token[1], 'base64url'));
    const grantKeys = ['room', 'roomJoin', 'canSubscribe', 'canUpdateOwnMetadata', 'canPublish', 'canPublishData'];
    if (video && Object.hasOwn(video, 'canPublishSources')) grantKeys.push('canPublishSources');
    if (header?.alg !== 'HS256' || !keys(video, grantKeys)) return false;
    return sub === p.localPeer && Number.isSafeInteger(exp) && exp > Date.now() / 1000 &&
      attributes?.['vr.private.call'] === p.callId && attributes['vr.private.peer'] === p.peer &&
      attributes['vr.private.generation'] === p.generation && video?.room === p.room &&
      video.roomJoin === true && video.canSubscribe === true && video.canUpdateOwnMetadata === true &&
      video.canPublishData === false && video.canPublish === false &&
      (!Object.hasOwn(video, 'canPublishSources') || (Array.isArray(video.canPublishSources) && video.canPublishSources.length === 0));
  } catch {
    return false;
  }
}

function isPrivateCommand(kind, payload, origins) {
  switch (kind) {
    case 'private-join': return validJoin(payload, origins);
    case 'private-snapshot': return keys(payload, []);
    case 'private-attribute': return keys(payload, ['state']) && validState(payload.state, true);
    case 'private-key': return keys(payload, ['state', 'index', 'key']) && validState(payload.state) &&
      index(payload.index) && payload.key instanceof Uint8Array && payload.key.length === 32;
    default: return false;
  }
}

function isPrivateSnapshot(p) {
  return keys(p, ['peer', 'state']) && matches(SEAT, p.peer) &&
    (p.state === null || p.state === '{"v":2}' || validState(p.state));
}

function isPrivateReply(kind, data) {
  if (kind === 'private-snapshot') return isPrivateSnapshot(data);
  if (kind === 'private-join') return keys(data, ['identity', 'room', 'captureInitialized']) &&
    matches(SEAT, data.identity) && typeof data.room === 'string' && data.room.length > 0 &&
    data.room.length <= 255 && data.captureInitialized === false;
  return (kind === 'private-key' || kind === 'private-attribute') && keys(data, []);
}

// Only the header is JSON. The 32 secret bytes follow it directly, never interned as a JS string.
function encodePrivateKey(frame) {
  const { state, index, key } = frame.payload;
  const header = encode({ ...frame, payload: { state, index } });
  const result = Buffer.alloc(header.length + 32);
  header.copy(result);
  result.set(key, header.length);
  return result;
}

// The packaged agreement runs the shared call state machine against the helper's stricter wire schema.
function parseCallKeyAgreementState(raw) {
  if (raw === '{"v":2}') return 'unsupported';
  return validState(raw) ? JSON.parse(raw) : undefined;
}

module.exports = { parseCallKeyAgreementState, CALL_KEY_RING_SIZE: 16, PRIVATE_COMMANDS, OWNER_AUDIO, hasPrivateAudio, isPrivateCredential, isPrivateCommand, isPrivateReply, isPrivateSnapshot, encodePrivateKey };

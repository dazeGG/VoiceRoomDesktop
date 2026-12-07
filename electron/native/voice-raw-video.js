'use strict';

const { encode } = require('./voice-frames');

const RAW_VIDEO_COMMANDS = ['owner-raw-video-add', 'owner-raw-video-frame', 'owner-raw-video-demand', 'owner-raw-video-remove'];
const RAW_VIDEO_ERRORS = ['bad-payload', 'not-owner', 'not-joined', 'too-many-requests', 'video-source-denied',
  'video-active', 'video-absent', 'publish-failed', 'transport-unavailable', 'video-hardware-unavailable',
  'video-encryption-unsupported'];
const PROFILES = [
  { source: 'camera', width: 960, height: 540, maxBitrate: 900000, maxFramerate: 24 },
  { source: 'screen', width: 1280, height: 720, maxBitrate: 5000000, maxFramerate: 30 },
  { source: 'screen', width: 1920, height: 1080, maxBitrate: 7000000, maxFramerate: 30 }
];
const sid = value => typeof value === 'string' && /^TR_[A-Za-z0-9_-]{1,125}$/.test(value);
const fields = (p, keys) => p && typeof p === 'object' && !Array.isArray(p) &&
  Object.keys(p).length === keys.length && keys.every(key => Object.hasOwn(p, key));

function validRawVideoPayload(kind, payload) {
  switch (kind) {
    case 'owner-raw-video-add':
      return PROFILES.some(profile => fields(payload, Object.keys(profile)) &&
        Object.entries(profile).every(([key, value]) => payload[key] === value));
    case 'owner-raw-video-demand':
    case 'owner-raw-video-remove':
      return fields(payload, ['sid']) && sid(payload.sid);
    case 'owner-raw-video-frame':
      return fields(payload, ['sid', 'sequence', 'timestampUs', 'width', 'height', 'bytes']) &&
        sid(payload.sid) && Number.isSafeInteger(payload.sequence) && payload.sequence > 0 &&
        Number.isSafeInteger(payload.timestampUs) && payload.timestampUs >= 0 &&
        PROFILES.some(profile => payload.width === profile.width && payload.height === profile.height) &&
        payload.bytes instanceof Uint8Array && payload.bytes.byteLength === payload.width * payload.height * 3 / 2;
    default:
      return false;
  }
}

function encodeRawVideoFrame(envelope) {
  const { bytes, ...metadata } = envelope.payload;
  const header = encode({ ...envelope, payload: { ...metadata, byteLength: bytes.byteLength } });
  return Buffer.concat([header, bytes]);
}

function isRawVideoReply(kind, data) {
  if (kind === 'owner-raw-video-add') return fields(data, ['sid']) && sid(data.sid);
  if (kind === 'owner-raw-video-demand') return fields(data, ['sid', 'needed']) && sid(data.sid) && typeof data.needed === 'boolean';
  if (kind === 'owner-raw-video-remove') return fields(data, ['removed']) && data.removed === true;
  return kind === 'owner-raw-video-frame' && fields(data, ['accepted']) && data.accepted === true;
}

module.exports = { RAW_VIDEO_COMMANDS, RAW_VIDEO_ERRORS, encodeRawVideoFrame, isRawVideoReply, validRawVideoPayload };

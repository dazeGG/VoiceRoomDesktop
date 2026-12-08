'use strict';

const { encode } = require('./voice-frames');

const MAX_VIDEO_BYTES = 1024 * 1024;
const VIDEO_COMMANDS = ['owner-video-add', 'owner-video-frame', 'owner-video-remove'];
const VIDEO_ERRORS = ['bad-payload', 'not-owner', 'not-joined', 'too-many-requests', 'video-source-denied',
  'video-active', 'video-absent', 'publish-failed', 'transport-unavailable'];

const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const sid = value => typeof value === 'string' && /^TR_[A-Za-z0-9_-]{1,125}$/.test(value);
const dimensions = p => integer(p.width, 1, 4096) && integer(p.height, 1, 4096) && p.width * p.height <= 4096 * 2160;
const fields = (p, keys) => p && typeof p === 'object' && !Array.isArray(p) &&
  Object.keys(p).length === keys.length && keys.every(k => Object.hasOwn(p, k));

function validVideoPayload(kind, p) {
  switch (kind) {
    case 'owner-video-add':
      return fields(p, ['source', 'codec', 'width', 'height', 'maxBitrate', 'maxFramerate']) &&
        ['camera', 'screen'].includes(p.source) && p.codec === 'vp8' && dimensions(p) &&
        integer(p.maxBitrate, 1, 12000000) && integer(p.maxFramerate, 1, 60);
    case 'owner-video-remove':
      return fields(p, ['sid']) && sid(p.sid);
    case 'owner-video-frame':
      return fields(p, ['sid', 'sequence', 'timestampUs', 'width', 'height', 'keyframe', 'bytes']) &&
        sid(p.sid) && integer(p.sequence, 1, Number.MAX_SAFE_INTEGER) &&
        integer(p.timestampUs, 0, Number.MAX_SAFE_INTEGER) && dimensions(p) && typeof p.keyframe === 'boolean' &&
        p.bytes instanceof Uint8Array && integer(p.bytes.byteLength, 1, MAX_VIDEO_BYTES);
    default: return false;
  }
}

// The regular 64 KiB control framing stays intact. Exactly one compressed access unit
// follows its header on the same inherited pipe, in a single non-interleavable write.
function encodeVideoFrame(envelope) {
  if (envelope.kind !== 'owner-video-frame' || !validVideoPayload(envelope.kind, envelope.payload)) {
    throw new Error('bad-payload');
  }
  const { bytes, ...metadata } = envelope.payload;
  const header = encode({ ...envelope, payload: { ...metadata, byteLength: bytes.byteLength } });
  return Buffer.concat([header, bytes]);
}

function isVideoReply(kind, data) {
  if (kind === 'owner-video-add') return fields(data, ['sid']) && sid(data.sid);
  if (kind === 'owner-video-remove') return fields(data, []);
  return kind === 'owner-video-frame' && fields(data, ['accepted', 'requestKeyframe', 'targetBitrate']) &&
    typeof data.accepted === 'boolean' && typeof data.requestKeyframe === 'boolean' &&
    (data.targetBitrate === null || integer(data.targetBitrate, 0, 12000000));
}

module.exports = { MAX_VIDEO_BYTES, VIDEO_COMMANDS, VIDEO_ERRORS, encodeVideoFrame, isVideoReply, validVideoPayload };

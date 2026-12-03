'use strict';

const LEASE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const GENERATION = /^[a-f0-9]{32}$/;
const PEER = /^[A-Za-z0-9_-]{8,80}(?:#owner\.[0-9a-f]{32})?$/;
const TRACK = /^TR_[A-Za-z0-9_-]{1,125}$/;
const SOURCES = new Set(['microphone', 'camera', 'screen_share', 'screen_share_audio', 'unknown']);
const OWNER_FIELDS = ['room', 'identity', 'leaseId', 'generation', 'expiresAt'];
const MAX_LEASE_MS = 60_000;

const validLease = (value) => typeof value === 'string' && LEASE.test(value);
const validGeneration = (value) => typeof value === 'string' && GENERATION.test(value);
const liveExpiry = (value) => Number.isSafeInteger(value) && value > Date.now();

function isOwnerStart(input, origins, validStart) {
  if (!input || typeof input !== 'object' || !OWNER_FIELDS.every((key) => Object.hasOwn(input, key))) return false;
  const { room, identity, leaseId, generation, expiresAt, ...start } = input;
  if (!validStart(start, origins) || !validLease(leaseId) || !validGeneration(generation) || !liveExpiry(expiresAt)
      || typeof room !== 'string' || !room.length || room.length > 255 || typeof identity !== 'string'
      || !PEER.test(identity) || !identity.endsWith('#owner.' + leaseId.replaceAll('-', ''))) return false;
  // The trusted SFU authenticates these signed claims. Check their local binding before launching a device process.
  try {
    const claims = JSON.parse(Buffer.from(start.token.split('.')[1], 'base64url').toString('utf8'));
    return claims.sub === identity && claims.attributes?.['vr.owner.lease'] === leaseId
      && claims.video?.room === room && claims.video.roomJoin === true && claims.video.canSubscribe === true
      && claims.video.canPublish === false && claims.video.canPublishData === false
      && Array.isArray(claims.video.canPublishSources) && claims.video.canPublishSources.length === 0
      && claims.video.canUpdateOwnMetadata === false && Number.isSafeInteger(claims.exp)
      && claims.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

function isOwnerMedia(payload, exact) {
  if (!exact(payload, ['generation', 'sequence', 'peers', 'localSpeaking', 'localLevel']) ||
      typeof payload.localSpeaking !== 'boolean' || !Number.isFinite(payload.localLevel) ||
      payload.localLevel < 0 || payload.localLevel > 1 || !validGeneration(payload.generation) ||
      !Number.isSafeInteger(payload.sequence) || payload.sequence < 1 ||
      !Array.isArray(payload.peers) || payload.peers.length > 128) return false;
  const identities = new Set();
  const sids = new Set();
  return payload.peers.every((peer) => {
    if (!exact(peer, ['identity', 'speaking', 'tracks']) || typeof peer.identity !== 'string' ||
        !PEER.test(peer.identity) || identities.has(peer.identity) || typeof peer.speaking !== 'boolean' ||
        !Array.isArray(peer.tracks)) return false;
    identities.add(peer.identity);
    return peer.tracks.every((track) => {
      if (!exact(track, ['sid', 'kind', 'source', 'muted', 'available', 'subscribed']) ||
          typeof track.sid !== 'string' || !TRACK.test(track.sid) || sids.has(track.sid) || sids.size >= 256 ||
          !['audio', 'video'].includes(track.kind) || !SOURCES.has(track.source) ||
          ![track.available, track.muted, track.subscribed].every((value) => typeof value === 'boolean')) return false;
      sids.add(track.sid);
      return true;
    });
  });
}

module.exports = { MAX_LEASE_MS, isOwnerStart, isOwnerMedia, validLease, liveExpiry };

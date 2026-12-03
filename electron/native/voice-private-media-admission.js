'use strict';

const COMPACT = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const compact = value => typeof value === 'string' && UUID.test(value) ? value.replaceAll('-', '') : '';

function createPrivateMediaAdmission({ fetch, origin, seatToken, binding }) {
  if (!UUID.test(seatToken) || !UUID.test(binding.callId) || !COMPACT.test(binding.generation) ||
      new URL(origin).protocol !== 'https:') throw new Error('private-media-admission');
  const endpoint = new URL('/api/call-rings/' + binding.callId + '/native-voice/media', origin).href;
  const proof = { seatToken, e2ee: 1, generation: binding.generation };
  let admitted;

  async function post(suffix, body, signal) {
    const deadline = AbortSignal.timeout(7000);
    const response = await fetch(endpoint + suffix, {
      method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ ...proof, ...body }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline
    });
    const value = await response.json();
    if (!response.ok || value?.ok !== true) {
      const expected = response.status === 409 &&
        ['private_media_pending', 'private_media_ineligible'].includes(value?.code) ? value.code : '';
      throw Object.assign(new Error('private-media-admission'), { code: expected });
    }
    return value;
  }

  function verifiedLease(value) {
    if (value.version !== 1 || compact(value.ownerLeaseId) !== binding.generation ||
        !compact(value.mediaLeaseId) || !Number.isSafeInteger(value.expiresAt)) {
      throw new Error('private-media-admission');
    }
    return value;
  }

  async function admit(request, signal) {
    const { sources, operationId } = request;
    const value = verifiedLease(await post('', { sources, operationId }, signal));
    if (value.localPeer !== binding.localPeer || value.remotePeer !== binding.peer ||
        value.identity !== binding.localPeer + '#media.' + compact(value.mediaLeaseId) ||
        !COMPACT.test(value.remoteGeneration)) throw new Error('private-media-admission');
    admitted = value;
    return { ...value, callId: binding.callId, generation: binding.generation,
      peer: binding.peer, remoteIdentity: null };
  }

  async function lease(suffix, signal) {
    if (!admitted) throw new Error('private-media-admission');
    const value = verifiedLease(await post(suffix, { mediaLeaseId: admitted.mediaLeaseId }, signal));
    if (value.mediaLeaseId !== admitted.mediaLeaseId) throw new Error('private-media-admission');
    return value;
  }

  return {
    admit,
    activate: (_request, signal) => lease('/activate', signal),
    renew: signal => lease('/renew', signal),
    async retire(request) {
      // Retry the same authenticated operation to recover its receipt after an
      // uncertain POST. A timed-out replay cannot authorize browser capture.
      if (!admitted) await admit(request);
      await lease('/retire');
      admitted = undefined;
    },
    async mapping(signal) {
      const { remote } = await post('/mapping', {}, signal);
      if (remote === null) return null;
      if (!admitted || !remote || compact(remote.mediaLeaseId) === '' ||
          remote.identity !== binding.peer + '#media.' + compact(remote.mediaLeaseId) ||
          remote.generation !== admitted.remoteGeneration || remote.remoteGeneration !== binding.generation ||
          !Number.isSafeInteger(remote.expiresAt) || remote.expiresAt <= Date.now()) {
        throw new Error('private-media-admission');
      }
      return remote;
    }
  };
}

module.exports = { createPrivateMediaAdmission };

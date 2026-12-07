'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const SOURCES = new Set(['camera', 'screen_share', 'screen_share_audio']);
const identityFor = (id, parent) => typeof id === 'string' &&
  id.startsWith(parent + '#media.') && /^[a-f0-9]{32}$/.test(id.slice(parent.length + 7));

function validRequest(sources) {
  return Array.isArray(sources) && sources.length <= SOURCES.size &&
    new Set(sources).size === sources.length && sources.every(source => SOURCES.has(source)) &&
    (!sources.includes('screen_share_audio') || sources.includes('screen_share'));
}

function sameSources(a, b) {
  return validRequest(a) && a.length === b.length && b.every(source => a.includes(source));
}

function validateGrant(grant, binding, sources, origins) {
  if (!grant || grant.callId !== binding.callId || grant.generation !== binding.generation ||
      grant.room !== binding.room || grant.localPeer !== binding.localPeer ||
      grant.peer !== binding.peer || !identityFor(grant.identity, binding.localPeer) ||
      (grant.remoteIdentity !== null && !identityFor(grant.remoteIdentity, binding.peer)) ||
      !sameSources(grant.sources, sources) || !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= Date.now() || grant.expiresAt - Date.now() > 120000 ||
      typeof grant.token !== 'string' || grant.token.length > 16384) throw new Error('private-media-admission');
  const url = new URL(grant.url);
  if (!origins.has(url.origin) || url.protocol !== 'wss:' || url.username || url.password || url.hash ||
      url.searchParams.getAll('vr_gate_credential').length !== 1 || !url.searchParams.get('vr_gate_credential')) {
    throw new Error('private-media-admission');
  }
}

// The injected admission client is main-owned and authenticated. A portal supplies
// source intent only. Revocation is synchronous at the host and fenced at the API.
function createPrivateMediaSession({ binding, agreement, admission, createHost, origins, onLost }) {
  let current;
  let stopping;
  const used = new Set();

  function detach() {
    const entry = current;
    if (!entry) return stopping;
    current = undefined;
    stopping = entry;
    entry.abort.abort();
    clearTimeout(entry.expiry);
    clearTimeout(entry.mapping);
    clearTimeout(entry.renewal);
    return entry;
  }

  function forget(entry) {
    if (stopping === entry && entry.localStopped && entry.remoteStopped) stopping = undefined;
  }

  function closeHost(entry) {
    if (!entry || entry.localStopped) return Promise.resolve(true);
    if (entry.localAttempt) return entry.localAttempt;
    let closed = true;
    try {
      if (entry.host) closed = entry.host.close();
    } catch {
      closed = false;
    }
    entry.localAttempt = Promise.resolve(closed).then(confirmed => {
      entry.localStopped = confirmed === true;
      return entry.localStopped;
    }, () => false).finally(() => {
      entry.localAttempt = undefined;
      forget(entry);
    });
    return entry.localAttempt;
  }

  function revokeLease(entry) {
    if (!entry || entry.remoteStopped) return Promise.resolve(true);
    if (entry.remoteAttempt) return entry.remoteAttempt;
    // Keep the original operation even when the admit response was lost.
    entry.remoteAttempt = Promise.resolve().then(() => entry.request && admission.retire(entry.request)).then(() => {
      entry.remoteStopped = true;
      return true;
    }, () => false).finally(() => {
      entry.remoteAttempt = undefined;
      forget(entry);
    });
    return entry.remoteAttempt;
  }

  function retryRevocation(entry) {
    if (!entry || entry.remoteStopped || entry.retryScheduled) return;
    entry.retryScheduled = true;
    void (async () => {
      for (const wait of [0, 1000, 3000]) {
        if (wait) await delay(wait, undefined, { ref: false });
        if (await revokeLease(entry)) break;
      }
    })().finally(() => { entry.retryScheduled = false; });
  }

  function stopLocally() {
    const entry = detach();
    // Browser capture depends on the local endpoint. The call's server-side
    // rotation independently requires the old media grant to be gone.
    const local = closeHost(entry);
    retryRevocation(entry);
    return local;
  }

  async function stop() {
    const entry = detach();
    const [local, remote] = await Promise.all([closeHost(entry), revokeLease(entry)]);
    if (!local || !remote) {
      retryRevocation(entry);
      throw new Error('private-media-cutoff');
    }
  }

  const lose = entry => {
    if (current !== entry) return;
    void stopLocally();
    onLost();
  };

  function assertCurrent(entry) {
    if (current !== entry || agreement.status().phase !== 'secured') throw new Error('private-agreement');
  }

  function deadline(entry, receipt) {
    const delay = receipt.expiresAt - Date.now();
    if (delay <= 0 || delay > 120000) throw new Error('private-media-admission');
    clearTimeout(entry.expiry);
    entry.expiry = setTimeout(() => lose(entry), delay);
    entry.expiry.unref();
  }

  async function refreshMapping(entry) {
    if (!admission.mapping) return;
    const remote = await admission.mapping(entry.abort.signal);
    assertCurrent(entry);
    if (remote && !validRequest(remote.sources)) throw new Error('private-media-admission');
    if (entry.remote && remote?.identity !== entry.remote.identity) {
      // Detach the old receive pipeline and retire its key before installing a fresh alias.
      await entry.host.setRemote(null);
      assertCurrent(entry);
      entry.remote = null;
    }
    if (entry.remote && !sameSources(remote.sources, entry.remote.sources)) throw new Error('private-media-admission');
    if (remote && !entry.remote) {
      await agreement.withChildKey(remote.identity, receipt => entry.host.install({ ...receipt, identity: remote.identity }));
      assertCurrent(entry);
    }
    await entry.host.setRemote(remote);
    assertCurrent(entry);
    entry.remote = remote;
    const delay = remote ? Math.min(1000, remote.expiresAt - Date.now()) : 1000;
    if (delay <= 0) throw new Error('private-media-admission');
    entry.mapping = setTimeout(() => { void refreshMapping(entry).catch(() => lose(entry)); }, delay);
    entry.mapping.unref();
  }

  function renew(entry) {
    if (!admission.renew) return;
    entry.renewal = setTimeout(async () => {
      try {
        const receipt = await admission.renew(entry.abort.signal);
        assertCurrent(entry);
        deadline(entry, receipt);
        renew(entry);
      } catch {
        lose(entry);
      }
    }, 20000);
    entry.renewal.unref();
  }

  let outputState = { screen: false, gain: 0 };
  async function setOutput(settings) {
    outputState = settings;
    const entry = current;
    if (entry?.opened && agreement.status().phase === 'secured') {
      await entry.host.setOutput(settings);
      assertCurrent(entry);
    }
  }

  async function open(intent) {
    const { sources, screenProfileId } = intent;
    if (!validRequest(sources)) throw new Error('private-media-sources');
    if (current) throw new Error('private-media-active');
    if (stopping) await stop();
    if (current || stopping) throw new Error('private-media-active');
    if (agreement.status().phase !== 'secured') throw new Error('private-agreement');
    const entry = { abort: new AbortController(), operationId: randomUUID() };
    current = entry;
    try {
      assertCurrent(entry);
      const request = { ...binding, operationId: entry.operationId, sources: [...sources] };
      entry.request = request;
      let grant;
      for (let attempt = 0; ; attempt++) {
        try {
          grant = await admission.admit(request, entry.abort.signal);
          break;
        } catch (error) {
          if (current !== entry || !['private_media_pending', 'private_media_ineligible'].includes(error?.code)) throw error;
          entry.request = undefined;
          if (error.code !== 'private_media_pending' || attempt >= 5) throw error;
          await delay(500, undefined, { signal: entry.abort.signal });
          assertCurrent(entry);
          entry.request = request;
        }
      }
      assertCurrent(entry);
      validateGrant(grant, binding, sources, origins);
      if (used.has(grant.identity)) throw new Error('private-media-admission');
      used.add(grant.identity);
      deadline(entry, grant);
      entry.host = createHost({ onLost: () => lose(entry) });
      const { identity, room } = await entry.host.open(grant, entry.abort.signal);
      assertCurrent(entry);
      if (identity !== grant.identity || room !== grant.room) throw new Error('private-media-admission');
      for (const id of [identity, grant.remoteIdentity].filter(Boolean)) {
        await agreement.withChildKey(id, receipt => entry.host.install({ ...receipt, identity: id }));
        assertCurrent(entry);
      }
      const activation = await admission.activate(request, entry.abort.signal);
      assertCurrent(entry);
      if (activation) deadline(entry, activation);
      await refreshMapping(entry);
      renew(entry);
      const enabled = await entry.host.enable(intent, entry.abort.signal);
      assertCurrent(entry);
      if (!enabled || !(sameSources(enabled.sources, sources) ||
          sameSources(enabled.sources, sources.filter(source => source !== 'screen_share_audio')))) {
        throw new Error('private-media-source');
      }
      entry.opened = true;
      await entry.host.setOutput(outputState);
      assertCurrent(entry);
      return { ok: true, sources: enabled.sources, ...(screenProfileId && { screenProfileId }) };
    } catch (error) {
      if (current === entry) await stop();
      throw error;
    }
  }

  return { open, stop, stopLocally, setOutput };
}

module.exports = { createPrivateMediaSession };

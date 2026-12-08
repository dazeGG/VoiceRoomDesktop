'use strict';

const MAX_RETIRED_ALIASES = 16;
const RETIRED_ALIAS_GRACE_MS = 5000;

function createPrivateMediaEndpoint({ sdk, worker, view, capture, lost, profiles = globalThis.PrivateMediaProfiles }) {
  class Keys extends sdk.BaseKeyProvider {
    constructor() {
      super({ sharedKey: false, keyringSize: 16, ratchetWindowSize: 0, failureTolerance: -1 });
    }
    async install(identity, index, input) {
      this.onSetEncryptionKey(await sdk.createKeyMaterialFromBuffer(input), identity, index);
    }
  }

  const keys = new Keys();
  const granted = new Set();
  const selected = new Map();
  const retiredRemoteAliases = new Map();
  const localTracks = new Set();
  let active = true;
  let localPeer;
  let outputSettings = { screen: false, gain: 0 };
  let remote, remoteExpiry;

  function discardRetiredFrameError(event) {
    const message = event.data;
    if (!active || message?.kind !== 'error' || !message.data) return;
    const { error, participantIdentity: identity, uuid } = message.data;
    if (uuid !== undefined || typeof identity !== 'string' || identity === localPeer || identity === remote?.identity ||
        selected.has(identity) || !(error instanceof Error) || !/^(InvalidKey|MissingKey): /.test(error.message)) return;
    if (retiredRemoteAliases.get(identity) > performance.now()) event.stopImmediatePropagation();
  }

  // Observe the pinned worker before LiveKit resolves the identity to a Participant.
  // The participant may already be gone when its last queued frame is rejected.
  worker.addEventListener('message', discardRetiredFrameError);
  const room = new sdk.Room({
    adaptiveStream: true, dynacast: true, stopLocalTrackOnUnpublish: true,
    encryption: { keyProvider: keys, worker }
  });

  function fail() {
    if (active) lost();
  }

  function exchange(kind, data, reply) {
    return new Promise((resolve, reject) => {
      const uuid = crypto.randomUUID();
      const timeout = setTimeout(() => finish(null), 3000);
      function finish(result) {
        clearTimeout(timeout);
        worker.removeEventListener('message', check);
        if (!result) reject(Error('private-media-cryptor'));
        else resolve(result);
      }
      function check({ data: envelope }) {
        if (envelope.data?.uuid === uuid) finish(envelope.kind === reply ? envelope.data : null);
      }
      worker.addEventListener('message', check);
      worker.postMessage({ kind, data: { ...data, uuid } });
    });
  }

  function transformed(endpoint, operation, identity, trackId) {
    if (endpoint?.transform instanceof RTCRtpScriptTransform) return true;
    // The pinned LiveKit SDK currently chooses encoded streams in Chromium.
    // Require its endpoint marker and the exact port transfer observed by our worker.
    return endpoint?.lk_e2ee === true && worker.attests?.(operation, identity, trackId) === true;
  }

  function allowed(publication, participant) {
    return active && remote && Date.now() < remote.expiresAt &&
      participant.identity === remote.identity && selected.has(remote.identity) &&
      publication.isEncrypted && publication.trackInfo?.encryption === 1 &&
      remote.sources.includes(publication.source) &&
      (publication.source === 'screen_share_audio' ? outputSettings.screen && outputSettings.gain > 0 &&
        publication.kind === sdk.Track.Kind.Audio :
        (publication.source === 'camera' || outputSettings.screen) && publication.kind === sdk.Track.Kind.Video);
  }

  function updateSubscriptions() {
    for (const participant of room.remoteParticipants.values()) {
      for (const pub of participant.trackPublications.values()) pub.setSubscribed(!!allowed(pub, participant));
    }
  }

  room.on(sdk.RoomEvent.TrackPublished, updateSubscriptions);
  room.on(sdk.RoomEvent.ParticipantConnected, updateSubscriptions);
  room.on(sdk.RoomEvent.TrackSubscribed, (track, pub, participant) => {
    if (!allowed(pub, participant)) { pub.setSubscribed(false); return; }
    if (!transformed(track.receiver, 'decode', participant.identity, track.mediaStreamID)) {
      pub.setSubscribed(false);
      fail();
      return;
    }
    view.attach(track);
  });
  room.on(sdk.RoomEvent.TrackUnsubscribed, track => view.detach(track));
  room.on(sdk.RoomEvent.Disconnected, fail);
  room.on(sdk.RoomEvent.Reconnecting, fail);
  room.on(sdk.RoomEvent.SignalReconnecting, fail);
  room.on(sdk.RoomEvent.EncryptionError, fail);

  return {
    async open({ url, token, identity, room: name, sources }) {
      if (!active || typeof RTCRtpScriptTransform !== 'function') throw Error('private-media-cryptor');
      for (const source of sources) granted.add(source);
      await room.setE2EEEnabled(true);
      await room.connect(url, token, { autoSubscribe: false });
      const permissions = room.localParticipant.permissions;
      if (!active || room.localParticipant.identity !== identity || room.name !== name ||
          !permissions?.canSubscribe || permissions.canPublish || permissions.canPublishData ||
          permissions.canUpdateMetadata || permissions.canPublishSources?.length) throw Error('private-media-room');
      // Treat the SFU's silence trailer as unauthenticated in the child too.
      worker.postMessage({ kind: 'setSifTrailer', data: { trailer: new Uint8Array() } });
      localPeer = identity;
      return { identity, room: name };
    },
    async install({ key, index, identity }) {
      if (!active || !localPeer || !(key instanceof Uint8Array) || key.length !== 32) throw Error('private-media-cryptor');
      retiredRemoteAliases.delete(identity);
      const material = Uint8Array.from(key);
      try {
        await keys.install(identity, index, material.buffer);
        // A loop inside the worker proves the pinned worker processed the
        // installed identity and index. No arbitrary payload enters this API.
        const payload = crypto.getRandomValues(new Uint8Array(16));
        const cipher = await exchange('encryptDataRequest', { participantIdentity: identity, payload }, 'encryptDataResponse');
        if (cipher.keyIndex !== index) throw Error('private-media-cryptor');
        const result = await exchange('decryptDataRequest', {
          participantIdentity: identity, payload: cipher.payload, iv: cipher.iv, keyIndex: index
        }, 'decryptDataResponse');
        if (!active || !payload.every((byte, i) => byte === result.payload[i])) throw Error('private-media-cryptor');
        selected.set(identity, index);
      } finally {
        material.fill(0);
        key.fill(0);
      }
    },
    async setRemote(mapping) {
      if (!active || (mapping && !selected.has(mapping.identity))) throw Error('private-media-cryptor');
      if (remote && remote.identity !== mapping?.identity) {
        const previous = remote.identity;
        const index = selected.get(previous);
        remote = null;
        selected.delete(previous);
        view.clear();
        updateSubscriptions();
        retiredRemoteAliases.set(previous, performance.now() + RETIRED_ALIAS_GRACE_MS);
        if (retiredRemoteAliases.size > MAX_RETIRED_ALIASES) {
          retiredRemoteAliases.delete(retiredRemoteAliases.keys().next().value);
        }
        const scratch = crypto.getRandomValues(new Uint8Array(32));
        try {
          await keys.install(previous, index, scratch.buffer);
          // The in-worker queue handles our barrier after replacing the retired slot.
          await exchange('encryptDataRequest', { participantIdentity: previous, payload: new Uint8Array(16) }, 'encryptDataResponse');
        } finally {
          scratch.fill(0);
        }
      }
      if (!active) throw Error('private-media-cryptor');
      remote = mapping;
      clearTimeout(remoteExpiry);
      if (mapping) {
        remoteExpiry = setTimeout(() => {
          remote = undefined;
          view.clear();
          updateSubscriptions();
          fail();
        }, Math.max(0, mapping.expiresAt - Date.now()));
      }
      updateSubscriptions();
    },
    setOutput(settings) {
      if (!active || typeof settings.screen !== 'boolean' || !Number.isFinite(settings.gain) ||
          settings.gain < 0 || settings.gain > 2) throw Error('private-media-source');
      outputSettings = settings;
      view.setGain(settings.screen ? settings.gain : 0);
      updateSubscriptions();
    },
    async enable(intent) {
      const { sources, screenProfileId } = intent;
      if (!active || !selected.has(localPeer) || sources.some(source => !granted.has(source))) {
        throw Error('private-media-cryptor');
      }
      const requested = new Set(sources);
      const until = performance.now() + 2000;
      const trackSource = { camera: 1, screen_share: 3, screen_share_audio: 4 };
      const expected = sources.map(source => trackSource[source]);
      const permissionAllows = () => {
        const permissions = room.localParticipant.permissions;
        const actual = permissions?.canPublishSources || [];
        return permissions?.canPublish === !!sources.length &&
          permissions.canSubscribe && !permissions.canPublishData && !permissions.canUpdateMetadata &&
          actual.length === expected.length && expected.every(source => actual.includes(source));
      };
      while (active && !permissionAllows() && performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (!active || !permissionAllows()) throw Error('private-media-admission');
      const tracks = [];
      for (const source of ['screen_share', 'camera']) {
        if (!requested.has(source)) continue;
        const captured = await capture(source, profiles.captureConstraints(source, screenProfileId), requested.has('screen_share_audio'));
        for (const [kind, track] of captured) {
          localTracks.add(track);
          tracks.push([kind, track]);
        }
      }
      const actual = new Set(tracks.map(([source]) => source));
      if (tracks.length !== actual.size || tracks.some(([source]) => !requested.has(source)) ||
          sources.some(source => source !== 'screen_share_audio' && !actual.has(source))) {
        throw Error('private-media-source');
      }
      for (const [source, raw] of tracks) {
        raw.enabled = false;
        localTracks.add(raw);
        if (!active || !requested.has(source) || raw.kind !== (source === 'screen_share_audio' ? 'audio' : 'video')) {
          raw.stop();
          throw Error('private-media-source');
        }
      }
      for (const [source, raw] of tracks) {
        raw.addEventListener('ended', fail, { once: true });
        if (source === 'screen_share' && !await profiles.applyScreenProfile(raw, screenProfileId)) {
          throw Error('unsupported-profile');
        }
        const options = profiles.publishOptions(sdk, source, raw, screenProfileId);
        const publication = await room.localParticipant.publishTrack(raw, options);
        const sender = publication.track?.sender;
        if (!active || !publication.isEncrypted || publication.trackInfo?.encryption !== 1) {
          raw.stop();
          throw Error('private-media-encryption');
        }
        if (!transformed(sender, 'encode', localPeer, publication.track?.mediaStreamID)) {
          raw.stop();
          throw Error('private-media-transform');
        }
      }
      for (const [source, raw] of tracks) {
        raw.enabled = true;
        if (source !== 'screen_share_audio') view.preview?.(raw);
      }
      return { sources: tracks.map(([source]) => source) };
    },
    close() {
      active = false;
      clearTimeout(remoteExpiry);
      for (const track of localTracks) track.stop();
      localTracks.clear();
      view.clear();
      selected.clear();
      retiredRemoteAliases.clear();
      worker.removeEventListener('message', discardRetiredFrameError);
      worker.terminate();
      void room.disconnect();
    }
  };
}

if (typeof module !== 'undefined') module.exports = { createPrivateMediaEndpoint };

'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createPrivateMediaEndpoint } = require('../electron/ui/private-media/endpoint');

test('private video remains disabled until its publication and sender have actual GCM plumbing', async t => {
  class Transform {}
  const previous = globalThis.RTCRtpScriptTransform;
  const previousSender = globalThis.RTCRtpSender;
  globalThis.RTCRtpSender = { getCapabilities: () => ({ codecs: [] }) };
  globalThis.RTCRtpScriptTransform = Transform;
  t.after(() => { globalThis.RTCRtpScriptTransform = previous; globalThis.RTCRtpSender = previousSender; });
  let encrypted = false, preview = 0, output, room;
  const raw = { kind:'video', enabled:true, stop() { this.stopped = true; }, addEventListener() {} };
  const makeSdk = () => ({
    VideoPreset: class {},
    BaseKeyProvider: class { onSetEncryptionKey() {} },
    createKeyMaterialFromBuffer: async () => ({}),
    RoomEvent: { TrackPublished:'TrackPublished', ParticipantConnected:'ParticipantConnected', TrackSubscribed:'TrackSubscribed',
      TrackUnsubscribed:'TrackUnsubscribed', Disconnected:'Disconnected', Reconnecting:'Reconnecting',
      SignalReconnecting:'SignalReconnecting', EncryptionError:'EncryptionError' },
    Room: class extends EventEmitter {
      async setE2EEEnabled(value) { assert.equal(value,true); }
      async connect(_url,_token,config) {
        assert.equal(config.autoSubscribe,false);
        room = this;
        this.name = 'call';
        this.localParticipant = { identity:'child', permissions:{canPublish:false,canSubscribe:true},
          publishTrack: async track => {
            assert.equal(track.enabled,false);
            return { isEncrypted:encrypted, trackInfo:{encryption:encrypted ? 1 : 0}, track:{ sender:{ transform:new Transform() } } };
          } };
      }
      async disconnect() {}
    }
  });
  const emitter = new EventEmitter();
  const worker = {
    addEventListener: (event, fn) => emitter.on(event, fn),
    removeEventListener: (event, fn) => emitter.off(event, fn),
    terminate() {},
    postMessage({kind,data}) {
      if (kind === 'encryptDataRequest') {
        output = data.payload;
        queueMicrotask(() => emitter.emit('message', {data:{kind:'encryptDataResponse',
          data:{ uuid:data.uuid, keyIndex:5, payload:new Uint8Array(32), iv:new Uint8Array(12) }}}));
      } else if (kind === 'decryptDataRequest') {
        queueMicrotask(() => emitter.emit('message', {data:{kind:'decryptDataResponse',
          data:{ uuid:data.uuid, payload:output }}}));
      }
    }
  };
  const instance = createPrivateMediaEndpoint({
    sdk:makeSdk(), worker, view:{ clear(){}, preview(){ preview++; } },
    profiles:{captureConstraints:()=>({}),publishOptions:()=>({})},
    capture: async () => [['camera',raw]], lost: assert.fail
  });
  t.after(() => instance.close());
  await instance.open({room:'call',identity:'child',sources:['camera']});
  room.localParticipant.permissions.canPublish = true;
  room.localParticipant.permissions.canPublishSources = [1];
  const material = new Uint8Array(32).fill(127);
  await instance.install({identity:'child',index:5,key:material});
  assert.ok(material.every(byte => byte === 0));
  await assert.rejects(instance.enable({sources:['camera']}), /private-media-encryption/);
  assert.equal(raw.enabled,false);
  assert.equal(raw.stopped,true);
  assert.equal(preview,0);
  encrypted = true;
  await instance.enable({sources:['camera']});
  assert.equal(raw.enabled,true);
  assert.equal(preview,1);
});
test('screen audio follows viewing demand and only bounded retired worker frame errors are ignored', async t => {
  class Transform {}
  const previous = globalThis.RTCRtpScriptTransform;
  globalThis.RTCRtpScriptTransform = Transform;
  t.after(() => { globalThis.RTCRtpScriptTransform = previous; });
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  let room, losses = 0;
  const changed = [], rendered = [], gains = [];
  const participant = { identity:'remote', trackPublications:new Map() };
  const pub = { source:'screen_share_audio', kind:'audio', isEncrypted:true, trackInfo:{encryption:1},
    setSubscribed(value) { changed.push(value); } };
  participant.trackPublications.set('safe',pub);
  const event = { TrackPublished:'published', ParticipantConnected:'joined', TrackSubscribed:'track',
    TrackUnsubscribed:'untrack', Disconnected:'disconnected', Reconnecting:'reconnecting',
    SignalReconnecting:'signal', EncryptionError:'crypto' };
  const workerBus = new EventTarget();
  const workerMessage = data => workerBus.dispatchEvent(new MessageEvent('message', { data }));
  const workerError = (reason, participantIdentity, uuid) => workerMessage({
    kind: 'error', data: { error: Error(reason + ': fixture frame'), participantIdentity, uuid }
  });
  let payload;
  const worker = {
    addEventListener:(name,fn)=>workerBus.addEventListener(name,fn),
    removeEventListener:(name,fn)=>workerBus.removeEventListener(name,fn),
    terminate() {},
    postMessage({kind,data}) {
      if (kind === 'encryptDataRequest') {
        payload = data.payload;
        queueMicrotask(() => workerMessage({kind:'encryptDataResponse',
          data:{uuid:data.uuid,keyIndex:1,payload:new Uint8Array(32),iv:new Uint8Array(12)}}));
      } else if (kind === 'decryptDataRequest') {
        queueMicrotask(() => workerMessage({kind:'decryptDataResponse', data:{uuid:data.uuid,payload}}));
      }
    }
  };
  const sdk = {
    BaseKeyProvider:class { onSetEncryptionKey() {} },
    createKeyMaterialFromBuffer:async()=>({}), Track:{ Kind:{Video:'video',Audio:'audio'} }, RoomEvent:event,
    Room:class extends EventEmitter {
      constructor() {
        super();
        room = this;
        this.remoteParticipants = new Map([['remote', participant]]);
        // LiveKit resolves the identity after the worker posts its frame error.
        workerBus.addEventListener('message', ({ data }) => {
          if (data.kind !== 'error') return;
          const identity = data.data.participantIdentity;
          const resolved = identity === this.localParticipant.identity
            ? this.localParticipant : this.remoteParticipants.get(identity);
          this.emit(event.EncryptionError, data.data.error, resolved);
        });
      }
      async setE2EEEnabled() {}
      async connect() {
        this.name = 'room';
        this.localParticipant = { identity:'local',permissions:{canPublish:false,canSubscribe:true} };
      }
      async disconnect() {}
    }
  };
  const endpoint = createPrivateMediaEndpoint({
    sdk, worker, view:{ clear(){ rendered.length = 0; }, attach(track) { rendered.push(track); }, setGain(gain) { gains.push(gain); } },
    capture:assert.fail, lost:() => { losses++; }
  });
  t.after(() => endpoint.close());
  await endpoint.open({room:'room',identity:'local',sources:[]});
  const mapping = {identity:'remote',expiresAt:Date.now()+60_000,sources:['screen_share','screen_share_audio']};
  await endpoint.install({identity:'remote',index:1,key:new Uint8Array(32).fill(5)});
  await endpoint.setRemote(mapping);
  assert.equal(changed.at(-1),false);
  endpoint.setOutput({screen:true,gain:0});
  assert.equal(changed.at(-1),false);
  assert.equal(gains.at(-1),0);
  endpoint.setOutput({screen:true,gain:.4});
  assert.equal(changed.at(-1),true);
  const track = {receiver:{ transform:new Transform() }};
  room.emit(event.TrackSubscribed,track,pub,participant);
  assert.equal(rendered.at(-1),track);
  endpoint.setOutput({screen:false,gain:1});
  assert.equal(gains.at(-1),0);
  assert.equal(changed.at(-1),false);
  endpoint.setOutput({screen:true,gain:.4});
  assert.equal(changed.at(-1),true);
  await endpoint.setRemote(null);
  assert.equal(changed.at(-1),false);
  assert.deepEqual(rendered, []);
  room.remoteParticipants.delete(participant.identity);
  room.emit(event.TrackSubscribed,track,pub,participant);
  assert.equal(changed.at(-1),false);
  assert.deepEqual(rendered, []);
  workerError('InvalidKey',participant.identity);
  workerError('MissingKey',participant.identity);
  assert.equal(losses, 0);
  workerError('InternalError',participant.identity);
  workerError('InvalidKey',participant.identity,'cryptor-operation');
  workerError('InvalidKey');
  workerError('InvalidKey','unrecognized');
  workerError('InvalidKey',room.localParticipant.identity);
  assert.equal(losses, 5);

  const replacement = { ...participant, identity: 'replacement' };
  room.remoteParticipants.set(replacement.identity, replacement);
  await endpoint.install({identity:replacement.identity,index:1,key:new Uint8Array(32).fill(5)});
  await endpoint.setRemote({...mapping,identity:replacement.identity});
  room.emit(event.TrackSubscribed,track,pub,replacement);
  workerError('MissingKey',participant.identity);
  assert.equal(losses, 5);
  assert.deepEqual(rendered, [track], 'a retired frame cannot clear the active replacement');
  await endpoint.setRemote(null);
  room.remoteParticipants.delete(replacement.identity);

  room.remoteParticipants.set(participant.identity, participant);
  await endpoint.install({identity:'remote',index:1,key:new Uint8Array(32).fill(5)});
  workerError('InvalidKey',participant.identity);
  assert.equal(losses, 6, 'a newly installed alias must no longer suppress errors');
  await endpoint.setRemote(mapping);
  workerError('InvalidKey',participant.identity);
  assert.equal(losses, 7);

  await endpoint.setRemote(null);
  now += 60_000;
  workerError('MissingKey',participant.identity);
  assert.equal(losses, 8, 'an expired retired alias must no longer suppress errors');

  for (let i = 0; i < 17; i++) {
    const identity = 'recent-' + i;
    await endpoint.install({identity,index:1,key:new Uint8Array(32).fill(5)});
    await endpoint.setRemote({...mapping,identity});
    await endpoint.setRemote(null);
  }
  workerError('InvalidKey','recent-16');
  assert.equal(losses, 8);
  workerError('InvalidKey','recent-0');
  assert.equal(losses, 9, 'the oldest alias must be evicted even within the grace period');
});

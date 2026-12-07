'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createPrivateMediaSession } = require('../electron/native/voice-private-media');

function fixture({ revoke, close, enable } = {}) {
  const localPeer = 'c-' + '1'.repeat(32), peer = 'c-' + '2'.repeat(32);
  const localAlias = suffix => localPeer + '#media.' + suffix.repeat(32);
  const peerAlias = peer + '#media.' + '3'.repeat(32);
  const binding = { callId:'call', generation:'generation', localPeer, peer, room:'sealed-room' };
  const events = [], losses = [], outputs = [];
  let identifier = 'a';
  let receipt;
  const admission = {
    async admit(request) {
      events.push('admit');
      return { ...binding, sources: request.sources, identity: localAlias(identifier), remoteIdentity: peerAlias,
        expiresAt:Date.now()+60_000, token:'fixture', url:'wss://sfu.invalid?vr_gate_credential=fixture' };
    },
    async activate() { events.push('activate'); },
    async retire(request) { events.push('retire'); await revoke?.(request); }
  };
  const session = createPrivateMediaSession({
    binding, admission, origins:new Set(['wss://sfu.invalid']),
    agreement:{ status:()=>({phase:'secured'}), withChildKey(id, install) {
      events.push('key:' + id);
      return install({ key:new Uint8Array(32), index:0 });
    }},
    onLost() { events.push('lost'); },
    createHost({onLost}) {
      losses.push(onLost);
      return {
        async open(grant) {
          events.push('connect');
          return receipt || { identity:grant.identity, room:grant.room };
        },
        async install() { events.push('install'); },
        async enable({sources}) { events.push('publish'); await enable?.(); return {sources}; },
        async setOutput(settings) { outputs.push(settings); },
        async close() { events.push('close'); return close ? close() : true; }
      };
    }
  });
  return { session, binding, events, losses, outputs, localAlias, peerAlias, switchAlias(){identifier='b';}, overrideReceipt(value){receipt=value;} };
}

test('screen output preferences survive opening and replacing the encrypted media host', async (t) => {
  const enabled = Promise.withResolvers();
  const enteredEnable = Promise.withResolvers();
  const f = fixture({ enable: () => { enteredEnable.resolve(); return enabled.promise; } });
  t.after(() => f.session.stop());
  await f.session.setOutput({ screen: true, gain: 0.3 });
  const opening = f.session.open({ sources: [] });
  await enteredEnable.promise;
  const latest = { screen: true, gain: 0.5 };
  await f.session.setOutput(latest);
  assert.deepEqual(f.outputs, []);
  enabled.resolve();
  await opening;
  assert.deepEqual(f.outputs, [latest]);
  const hidden = { screen: false, gain: 0 };
  await f.session.setOutput(hidden);
  await f.session.stop();
  f.switchAlias();
  await f.session.open({ sources: ['camera'] });
  assert.deepEqual(f.outputs, [latest, hidden, hidden]);
});

test('encrypted child installs both scoped keys before activation, never reuses identity and ignores its retired callbacks', async t => {
  const f = fixture();
  t.after(() => f.session.stop());
  await f.session.open({sources:['camera']});
  assert.deepEqual(f.events, ['admit','connect','key:'+f.localAlias('a'),'install','key:'+f.peerAlias,'install','activate','publish']);
  await f.session.stop();
  await assert.rejects(f.session.open({sources:['screen_share']}), /private-media-admission/);
  f.switchAlias();
  await f.session.open({sources:['screen_share']});
  const before = f.events.slice();
  f.losses[0]();
  assert.deepEqual(f.events, before);
});

test('wrong RTC receipt prevents key delivery and activation', async () => {
  const f = fixture();
  f.overrideReceipt({ identity:f.peerAlias, room:f.binding.room });
  await assert.rejects(f.session.open({sources:['camera']}), /private-media-admission/);
  assert.deepEqual(f.events, ['admit','connect','close','retire']);
});

test('confirmed local cutoff survives transient API failure and retries the original media operation', async () => {
  const operations = [];
  const firstRevocation = Promise.withResolvers();
  const f = fixture({ revoke(request) {
    operations.push(request.operationId);
    if (operations.length === 1) return firstRevocation.promise;
  } });
  await f.session.open({sources:['camera']});
  const localStop = f.session.stopLocally();
  const remoteStop = f.session.stop();
  assert.equal(await localStop, true);
  firstRevocation.reject(new Error('temporary admission timeout'));
  await assert.rejects(remoteStop, /private-media-cutoff/);
  await f.session.stop();
  assert.equal(operations.length, 2);
  assert.equal(operations[0], operations[1]);
  assert.equal(f.events.filter(event => event === 'close').length, 1);
  f.switchAlias();
  await f.session.open({sources:['camera']});
  await f.session.stop();
  assert.notEqual(operations[2], operations[0]);
});

test('successful remote retirement still requires a positive local host cutoff receipt', async () => {
  let closed = false;
  const f = fixture({ close: () => closed });
  await f.session.open({sources:['camera']});
  assert.equal(await f.session.stopLocally(), false);
  await assert.rejects(f.session.open({sources:[]}), /private-media-cutoff/);
  closed = true;
  assert.equal(await f.session.stopLocally(), true);
  assert.equal(f.events.filter(event => event === 'retire').length, 1);
});

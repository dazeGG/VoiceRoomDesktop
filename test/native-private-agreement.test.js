'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { attachNativePrivateAgreement } = require('../electron/native/voice-private-agreement');

test('private agreement with an absent SFU peer times out without activating a key', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const peer = 'c-' + 'b'.repeat(32);
  const session = new EventEmitter();
  let installs = 0, closed = 0;
  session.request = async command => {
    if (command === 'private-snapshot') return { peer, state: null };
    if (command === 'private-key') installs++;
    return {};
  };
  const agreement = attachNativePrivateAgreement({ callId: randomUUID(), role:'initiator', peer, session,
    current:()=>true, report() {}, close() { closed++; } });
  t.after(() => agreement.stop());
  assert.equal(agreement.status().phase, 'agreeing');
  t.mock.timers.tick(26_001);
  assert.deepEqual(agreement.status(), {phase:'failed',code:null,failure:'timeout'});
  assert.equal(installs, 0);
  assert.equal(closed, 1);
});

test('removing the secured peer clears the code synchronously, including restoration of its old state', async t => {
  const callId = randomUUID(), ids = ['c-' + 'a'.repeat(32), 'c-' + 'b'.repeat(32)];
  const sessions = [new EventEmitter(), new EventEmitter()], agreements = [], raw = [null,null], keyViews = [];
  let secured = 0;
  const complete = Promise.withResolvers();
  for (let i=0; i<2; i++) {
    const other = 1-i;
    sessions[i].request = async (command, input) => {
      if (command === 'private-snapshot') return {peer: ids[other], state: raw[other]};
      if (command === 'private-attribute') {
        raw[i] = input.state;
        sessions[other].emit('event',{kind:'private-peer',payload:{peer: ids[i], state: raw[i]}});
      } else if (command === 'private-key') {
        // Keep only the original view; the agreement must wipe it after the synchronous IPC copy.
        keyViews.push(input.key);
      }
      return {};
    };
    const agreement = attachNativePrivateAgreement({callId,role:i?'responder':'initiator',peer:ids[other],
      session:sessions[i],current:()=>true,close() {},report(s) {
        if (s.phase === 'secured' && ++secured===2) complete.resolve();
        if (s.phase === 'failed' && secured<2) complete.reject(Error('Fixture agreement failed'));
      }});
    agreements.push(agreement);
    t.after(()=>agreement.stop());
  }
  await complete.promise;
  assert.deepEqual(agreements[0].status().code, agreements[1].status().code);
  assert.ok(keyViews.length===2 && keyViews.every(bytes=>bytes.every(v=>v===0)));
  const peerEvent = state => sessions[0].emit('event',{kind:'private-peer',payload:{peer:ids[1],state}});
  peerEvent(null);
  assert.deepEqual(agreements[0].status(), {phase:'failed',code:null,failure:'tampered'});
  peerEvent(raw[1]);
  assert.equal(agreements[0].status().code, null);
  assert.equal(secured, 2);
});

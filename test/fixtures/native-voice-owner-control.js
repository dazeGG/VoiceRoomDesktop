'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { childProcess } = require('./native-voice-livekit');

// Drives one regular owner helper of a virtual-device build over its framed pipe.
function ownerControl(t, helper, dir, { echo = false, aecDisabled = false, renderDelay = false, outputs: extraOutputs = [], env = {} } = {}) {
  assert.ok(readFileSync(helper).includes('VR_VOICE_TEST_VIRTUAL_OUTPUTS'), 'requires a virtual-device build');
  const epoch = randomUUID();
  const endpoint = path.join(dir, 'endpoints.json');
  const outputs = [{ id: echo ? 'test-output:echo' : 'test-output:default', name: 'Test sink', isDefault: true }];
  if (renderDelay) outputs.push({ id: 'test-output:default', name: 'Unbuffered test sink', isDefault: false });
  outputs.push(...extraOutputs);
  writeFileSync(endpoint, JSON.stringify(outputs));
  const inputs = path.join(dir, 'inputs.json');
  writeFileSync(inputs, JSON.stringify([{ id: 'test-input:tone', name: 'Test source', isDefault: true },
    { id: 'test-input:noise', name: 'Test noise', isDefault: false },
    { id: 'test-input:echo', name: 'Simulated acoustic input', isDefault: false },
    { id: 'test-input:echo2', name: 'Second simulated acoustic input', isDefault: false }]));
  const trace = echo && process.env.VR_VOICE_TEST_ECHO_TIMING === '1';
  const child = childProcess(t, helper, [epoch, String(process.pid), '--owner-v2'], ['pipe', 'pipe', trace || renderDelay ? 'pipe' : 'ignore'], {
    ...process.env, ...(aecDisabled && { VR_VOICE_TEST_AEC_DISABLED: '1' }), VR_VOICE_TEST_ENDPOINTS: endpoint, VR_VOICE_TEST_INPUTS: inputs, VR_VOICE_TEST_VIRTUAL_OUTPUTS: '1',
    ...(renderDelay && { VR_VOICE_TEST_ECHO_RENDER_BUFFER: '1', VR_VOICE_TEST_OWNER_RENDER_DELAY: '1' }),
    ...env
  });
  const echoTiming = [];
  const forwardedDelay = [];
  if (trace || renderDelay) createInterface({ input: child.stderr }).on('line', line => {
    const data = /^voice-test echo-timing (.*)$/.exec(line)?.[1];
    if (data) echoTiming.push({ receivedAt: performance.now(), ...JSON.parse(data) });
    const forwarded = /^voice-test owner-render-delay (\d+)$/.exec(line)?.[1];
    if (forwarded !== undefined) forwardedDelay.push(Number(forwarded));
  });
  const frames = [];
  const pending = new Map();
  let buffer = Buffer.alloc(0), lastId = 0;
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
      const end = 4 + buffer.readUInt32LE();
      const frame = JSON.parse(buffer.subarray(4, end).toString('utf8'));
      const resolve = pending.get(frame.id);
      if (resolve) resolve(frame.payload);
      else frames.push(frame);
      buffer = buffer.subarray(end);
    }
  });
  async function waitFrame(match) {
    const end = Date.now() + 12000;
    for (;;) {
      const frame = frames.find(match);
      if (frame) return frame;
      assert.equal(child.exitCode, null, 'helper exited');
      assert.ok(Date.now() < end, 'helper response timeout');
      await delay(15);
    }
  }
  async function command(kind, payload, binary = Buffer.alloc(0)) {
    const id = ++lastId;
    const bytes = Buffer.from(JSON.stringify({ v: { major: 1, minor: 2 }, epoch, id, kind, payload }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(bytes.length);
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        pending.delete(id);
        reject(new Error('helper response timeout for ' + kind));
      }, 12000);
      pending.set(id, response => {
        clearTimeout(deadline);
        pending.delete(id);
        resolve(response);
      });
      child.stdin.write(Buffer.concat([prefix, bytes, binary]));
    });
  }
  const exit = once(child, 'exit');
  return { waitFrame, command, exit, frames, echoTiming, forwardedDelay };
}

module.exports = { ownerControl };

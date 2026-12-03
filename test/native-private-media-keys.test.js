'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const test = require('node:test');
const { createPrivateMediaKeys } = require('../electron/native/voice-private-media-keys');

const alias = (a, b) => 'c-' + a.repeat(32) + '#media.' + b.repeat(32);

test('both endpoints derive the same child key while call and child rotation isolate key material', async () => {
  const callId = randomUUID(), root = randomBytes(32);
  const a = createPrivateMediaKeys(callId, () => {});
  const b = createPrivateMediaKeys(callId, () => {});
  const unrelated = createPrivateMediaKeys(randomUUID(), () => {});
  for (const owner of [a, b, unrelated]) {
    owner.set(root, 3);
    root.fill(0, 0, 0);
  }
  const exportKey = ({ key, index }) => {
    assert.equal(index, 3);
    return Buffer.from(key);
  };
  const expected = await a.withChildKey(alias('1', 'a'), exportKey);
  const matching = await b.withChildKey(alias('1', 'a'), exportKey);
  const rotated = await b.withChildKey(alias('1', 'b'), exportKey);
  const other = await unrelated.withChildKey(alias('1', 'a'), exportKey);
  try {
    assert.deepEqual(expected, matching);
    assert.notDeepEqual(expected, root);
    assert.notDeepEqual(expected, rotated);
    assert.notDeepEqual(expected, other);
    await assert.rejects(a.withChildKey('c-' + '1'.repeat(32), exportKey), /private-agreement/);
  } finally {
    for (const key of [expected, matching, rotated, other, root]) key.fill(0);
    for (const owner of [a, b, unrelated]) owner.revoke();
  }
});

test('losing the voice transcript aborts outstanding child key delivery and erases its byte view', async () => {
  let revoked = 0;
  const keys = createPrivateMediaKeys(randomUUID(), () => { revoked++; });
  const root = randomBytes(32);
  keys.set(root, 2);
  root.fill(0);
  const delivery = Promise.withResolvers();
  let exported;
  const pending = keys.withChildKey(alias('1', 'a'), receipt => {
    exported = receipt;
    return delivery.promise;
  });
  assert.equal(exported.signal.aborted, false);
  assert.ok(exported.key.some(byte => byte !== 0));
  keys.revoke();
  assert.equal(exported.signal.aborted, true);
  assert.ok(exported.key.every(byte => byte === 0));
  delivery.resolve(true);
  await assert.rejects(pending, /private-agreement/);
  await assert.rejects(keys.withChildKey(alias('1', 'a'), assert.fail), /private-agreement/);
  assert.equal(revoked, 1);
});

'use strict';

const { hkdfSync } = require('node:crypto');

const CHILD_ID = /^c-[0-9a-f]{32}#media\.[0-9a-f]{32}$/;
const LABEL = 'voiceroom/e2ee/private-media/v1';

// Main owns the derivation root. A media view receives only its own transmit
// key and the receive key for the backend-authorized remote child identity.
function createPrivateMediaKeys(callId, onRevoked) {
  let active;
  const pending = new Set();

  function revoke() {
    active?.abort.abort();
    active?.root.fill(0);
    const hadActive = !!active;
    active = undefined;
    for (const key of pending) key.fill(0);
    pending.clear();
    if (hadActive) onRevoked();
  }

  return {
    set(root, index) {
      revoke();
      if (!(root instanceof Uint8Array) || root.length !== 32 ||
          !Number.isInteger(index) || index < 0 || index >= 16) throw new Error('private-agreement');
      active = { root: Buffer.from(root), index, abort: new AbortController() };
    },
    revoke,
    async withChildKey(identity, install) {
      const current = active;
      if (!current || !CHILD_ID.test(identity)) throw new Error('private-agreement');
      const key = Buffer.from(hkdfSync('sha256', current.root, callId, LABEL + '\0' + identity, 32));
      pending.add(key);
      try {
        const receipt = await install({ key, index: current.index, signal: current.abort.signal });
        if (active !== current) throw new Error('private-agreement');
        return receipt;
      } finally {
        key.fill(0);
        pending.delete(key);
      }
    }
  };
}

module.exports = { createPrivateMediaKeys };

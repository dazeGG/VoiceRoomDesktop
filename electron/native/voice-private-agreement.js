'use strict';

const { createPrivateMediaKeys } = require('./voice-private-media-keys');
const { startNativeCallAgreement } = require('./private-agreement.cjs');

function attachNativePrivateAgreement({ callId, peer, role, session, current, report, close, onMediaRevoked }) {
  let status = { phase: 'agreeing', code: null, failure: null };
  let detached = false;
  const media = onMediaRevoked && createPrivateMediaKeys(callId, onMediaRevoked);
  let candidate;
  function discardCandidate() {
    candidate?.key.fill(0);
    candidate = undefined;
  }
  function revokeMedia() {
    discardCandidate();
    media?.revoke();
  }

  function setStatus(next) {
    if (next.phase !== 'secured') revokeMedia();
    status = next;
    if (!detached && current()) report(next);
  }
  const agreement = startNativeCallAgreement({
    role, callId, peer, current: () => !detached && current(),
    port: {
      snapshot: () => session.request('private-snapshot'),
      publish: state => session.request('private-attribute', { state }),
      async install(input) {
        discardCandidate();
        const next = media && { key: Buffer.from(input.key), index: input.index };
        candidate = next;
        try {
          await session.request('private-key', input);
        } catch (error) {
          if (candidate === next) discardCandidate();
          throw error;
        }
      },
      onPeer(listener) {
        const receive = frame => { if (frame.kind === 'private-peer') listener(frame.payload); };
        session.on('event', receive);
        return () => session.off('event', receive);
      },
      // The owner's retire() drives physical stop. Cancel/failure does not wait on itself.
      close() {}
    },
    onAgreeing: () => setStatus({ phase: 'agreeing', code: null, failure: null }),
    onSecured(code) {
      try {
        if (media && candidate) media.set(candidate.key, candidate.index);
      } finally {
        discardCandidate();
      }
      setStatus({ phase: 'secured', code, failure: null });
    },
    onFailure: failure => {
      setStatus({ phase: 'failed', code: null, failure });
      if (!detached) void Promise.resolve(close()).catch(() => {});
    }
  });
  return {
    status: () => status,
    ...(media && { withChildKey(identity, install) {
      if (detached || !current() || status.phase !== 'secured') throw new Error('private-agreement');
      return media.withChildKey(identity, install);
    } }),
    stop() {
      detached = true;
      revokeMedia();
      status = { phase: 'agreeing', code: null, failure: null };
      void agreement.stop();
    }
  };
}

module.exports = { attachNativePrivateAgreement };

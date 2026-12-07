'use strict';

async function openPrivateMediaPlayout(channel, lost) {
  const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  let node;
  let closed = false, sequence = 0, lastAck = performance.now();
  const ready = Promise.withResolvers();
  let primed = false;
  const input = context.createGain();
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -3;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.08;
  input.connect(limiter);
  const watchdog = setInterval(() => {
    if (performance.now() - lastAck > (primed ? 1000 : 2000)) fail();
  }, 200);
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(watchdog);
    node?.disconnect();
    node?.port.close();
    void context.close();
  }
  function fail() {
    if (closed) return;
    close();
    if (primed) lost();
    else ready.reject(Error('private-media-playout'));
  }
  try {
    await Promise.all([context.resume(), context.audioWorklet.addModule('./desktop-audio-source.worklet.js')]);
    if (closed || context.sampleRate !== 48000) throw Error('private-media-playout');
    node = new AudioWorkletNode(context, 'voice-room-owner-playout', {
      channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2]
    });
    limiter.connect(node);
    node.connect(context.destination);
    node.onprocessorerror = fail;
    const port = node.port;
    port.onmessage = async ({ data }) => {
      if (closed) return;
      if (!(data.pcm instanceof Int16Array) || data.pcm.length !== 1920 ||
          typeof data.time !== 'number' || !Number.isFinite(data.time)) return fail();
      if (primed && context.currentTime - data.time > 0.12) return port.postMessage('accepted');
      try {
        if (!(await window.privateMedia.pushPlayout(channel, ++sequence, data.pcm))) return fail();
        if (closed) return;
        lastAck = performance.now();
        port.postMessage('accepted');
        primed = true;
        ready.resolve();
      } catch {
        fail();
      } finally {
        data.pcm.fill(0);
      }
    };
    await ready.promise;
    return { context, input, close };
  } catch (error) {
    close();
    throw error;
  }
}

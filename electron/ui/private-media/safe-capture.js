'use strict';

function makePrivateSafeCapture(lost) {
  let sessionId, format, destination, input, audio, settled = false;
  const ready = Promise.withResolvers();
  const consent = Promise.withResolvers();
  void ready.promise.catch(() => {});

  window.privateMedia.safeAudio(id => {
    sessionId = id;
    consent.resolve(id !== null);
  }, message => {
    if (message.sessionId !== sessionId) return;
    if (message.event.event === 'format') {
      const { channels, sampleRate } = message.event;
      if ((channels !== 1 && channels !== 2) ||
          !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
          (format && (format.channels !== channels || format.sampleRate !== sampleRate))) {
        if (settled) lost();
        else ready.reject(Error('private-media-source'));
      } else {
        format = { channels, sampleRate };
        ready.resolve(format);
      }
    } else if (['error','exit'].includes(message.event.event)) {
      if (settled) lost();
      else ready.reject(Error('private-media-source'));
    }
  }, ({ sessionId: received, chunk }) => {
    if (received !== sessionId || !input || !(chunk instanceof Uint8Array) || chunk.length > 262144 ||
        chunk.length % (format.channels * 4)) return;
    const bytes = Uint8Array.from(chunk);
    input.port.postMessage({ type:'samples', samples:new Float32Array(bytes.buffer) }, [bytes.buffer]);
  });

  return {
    async track() {
      const timer = setTimeout(() => {
        consent.reject(Error('private-media-source'));
        ready.reject(Error('private-media-source'));
      }, 4000);
      try {
        if (!(await consent.promise)) return null;
        const { channels, sampleRate } = await ready.promise;
        audio = new AudioContext({ sampleRate });
        await audio.audioWorklet.addModule('./desktop-audio-source.worklet.js');
        input = new AudioWorkletNode(audio, 'voice-room-desktop-audio-source', {
          numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount:[channels], processorOptions:{channels}
        });
        input.onprocessorerror = lost;
        destination = audio.createMediaStreamDestination();
        input.connect(destination);
        await audio.resume();
        const [track] = destination.stream.getAudioTracks();
        if (!track?.enabled) throw Error('private-media-source');
        track.enabled = false;
        track.contentHint = 'music';
        settled = true;
        return track;
      } finally {
        clearTimeout(timer);
      }
    },
    close() {
      input?.disconnect();
      input?.port.close();
      for (const track of destination?.stream.getTracks() || []) track.stop();
      if (audio) void audio.close();
    }
  };
}

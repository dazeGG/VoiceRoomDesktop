'use strict';

// Runs in a fresh headless Chromium page. No microphone, speaker or camera is opened.
async function connectObserver({ url, token, keys, inspectFrames, onlyPeer }) {
  const sdk = window.LivekitClient;
  const observations = { counts: [0, 0], serverSilence: 0, invalid: 0, rejectedSizes: {} };
  window.observations = observations;
  const options = {};
  if (inspectFrames) {
    // At this boundary SRTP has been removed. Authenticate every observed Opus
    // frame, including the first after publish/republish, without rendering it.
    const frameKeys = [];
    window.installKey = async (bytes, index) => {
      const material = await sdk.createKeyMaterialFromBuffer(Uint8Array.from(bytes).buffer);
      frameKeys[index] = await crypto.subtle.deriveKey({
        name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('LKFrameEncryptionKey'),
        info: new Uint8Array(128)
      }, material, { name: 'AES-GCM', length: 128 }, false, ['decrypt']);
    };
    await Promise.all(keys.map(window.installKey));
    const NativePC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePC {
      setConfiguration(config) {
        return super.setConfiguration({ ...config, encodedInsertableStreams: true });
      }
      constructor(config) {
        super({ ...config, encodedInsertableStreams: true });
        this.addEventListener('track', ({ track, receiver }) => {
          if (track.kind !== 'audio') return;
          const { readable } = receiver.createEncodedStreams();
          readable.pipeTo(new WritableStream({
            async write(frame) {
              const data = new Uint8Array(frame.data);
              // The SFU emits its fixed Opus silence at unpublish. Match both
              // the negotiated trailer and the SDK's exact silence payload.
              const trailer = window.testRoom.engine.latestJoinResponse?.sifTrailer;
              if (trailer?.length && data.length === 80 + trailer.length &&
                  trailer.every((v, i) => data[80 + i] === v) &&
                  data[0] === 0xf8 && data[1] === 0xff && data[2] === 0xfe &&
                  data.subarray(3, 80).every(v => v === 0)) {
                observations.serverSilence++;
                return;
              }
              const index = data.at(-1);
              try {
                if (data.length < 32 || data.at(-2) !== 12 || !frameKeys[index]) throw new Error();
                await crypto.subtle.decrypt({
                  name: 'AES-GCM', iv: data.subarray(-14, -2), additionalData: data.subarray(0, 1)
                }, frameKeys[index], data.subarray(1, -14));
                observations.counts[index]++;
              } catch {
                observations.invalid++;
                observations.rejectedSizes[data.length] = (observations.rejectedSizes[data.length] ?? 0) + 1;
              }
            }
          })).catch(() => {});
        });
      }
    };
  } else {
    class CallKeys extends sdk.BaseKeyProvider {
      constructor() {
        super({ sharedKey: true, ratchetWindowSize: 0, failureTolerance: -1 });
      }
      async install(bytes, index) {
        this.onSetEncryptionKey(await sdk.createKeyMaterialFromBuffer(Uint8Array.from(bytes).buffer), undefined, index);
      }
    }
    const provider = new CallKeys();
    window.installKey = (bytes, index) => provider.install(bytes, index);
    await provider.install(keys[0], 0);
    options.encryption = { keyProvider: provider, worker: new Worker('/worker.js') };
  }
  const room = new sdk.Room(options);
  window.testRoom = room;
  room.on(sdk.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (inspectFrames) return;
    if (!publication.isEncrypted) throw new Error('unexpected clear publication');
    const element = track.attach();
    element.muted = true;
    document.body.append(element);
    if (track.kind === 'video') {
      window.videoPixel = () => {
        if (element.readyState < 2) return null;
        const canvas = new OffscreenCanvas(1, 1);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(element, 0, 0, 1, 1);
        return { source: publication.source, id: participant.identity, rgb: [...ctx.getImageData(0, 0, 1, 1).data] };
      };
      void element.play();
      return;
    }
    const context = window.audioContext ??= new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
    const source = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    const analyser = context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    window.tone = () => {
      const spectrum = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(spectrum);
      let total = 0, signal = 0;
      for (let bin = 1; bin < spectrum.length; bin++) {
        const power = 10 ** (spectrum[bin] / 10);
        total += power;
        if (Math.abs(bin * context.sampleRate / analyser.fftSize - 400) < 40) signal += power;
      }
      return total > 1e-10 ? signal / total : 0;
    };
    void context.resume();
  });
  if (!inspectFrames) await room.setE2EEEnabled(true);
  if (onlyPeer) {
    const subscribe = () => {
      for (const pub of room.remoteParticipants.get(onlyPeer)?.trackPublications.values() || []) pub.setSubscribed(true);
    };
    room.on(sdk.RoomEvent.TrackPublished, subscribe);
    await room.connect(url, token, { autoSubscribe: false });
    subscribe();
  } else {
    await room.connect(url, token);
  }
}

module.exports = { connectObserver };

'use strict';

const media = document.querySelector('main');
const connectedAudio = new Map();
let remoteGain = 0;
const safeCapture = makePrivateSafeCapture(() => window.privateMedia.lost());
let playout;
function detachAudio(track) {
  const audio = connectedAudio.get(track);
  audio?.node.disconnect();
  audio?.gain.disconnect();
  connectedAudio.delete(track);
}
class PrivateFrameWorker extends Worker {
  #routes = new Map();

  postMessage(message, transfer) {
    if (message.kind === 'setSifTrailer') {
      super.postMessage({ kind: 'setSifTrailer', data: { trailer: new Uint8Array() } });
      return;
    }
    super.postMessage(message, transfer || []);
    const { kind, data } = message;
    if ((kind === 'encode' || kind === 'decode') && data?.readableStream && data.writableStream &&
        transfer?.includes(data.readableStream) && transfer.includes(data.writableStream)) {
      this.#routes.set(data.trackId, { kind, identity: data.participantIdentity });
    } else if (kind === 'updateCodec' && data?.operation === 'decode' && data.encrypted === true) {
      const known = this.#routes.get(data.previousTrackId ?? data.trackId);
      if (known?.kind === 'decode') {
        this.#routes.delete(data.previousTrackId ?? data.trackId);
        this.#routes.set(data.trackId, { kind: 'decode', identity: data.participantIdentity });
      }
    } else if (kind === 'removeTransform') {
      this.#routes.delete(data?.trackId);
    }
  }

  attests(kind, identity, trackId) {
    const route = this.#routes.get(trackId);
    return route?.kind === kind && route.identity === identity;
  }
}
const endpoint = createPrivateMediaEndpoint({
  sdk: window.LivekitClient,
  worker: new PrivateFrameWorker('./livekit-client.e2ee.worker.js'),
  view: {
    setGain(value) {
      remoteGain = value;
      for (const { gain } of connectedAudio.values()) gain.gain.value = value;
    },
    preview(track) {
      const element = document.createElement('video');
      element.autoplay = true;
      element.playsInline = true;
      element.muted = true;
      element.srcObject = new MediaStream([track]);
      element.dataset.local = 'true';
      media.append(element);
    },
    attach(track) {
      if (track.kind === 'audio') {
        if (!playout) throw Error('private-media-playout');
        const node = playout.context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
        const gain = playout.context.createGain();
        gain.gain.value = remoteGain;
        node.connect(gain);
        gain.connect(playout.input);
        connectedAudio.set(track, { node, gain });
        return;
      }
      const element = track.attach();
      element.autoplay = true;
      element.playsInline = true;
      element.muted = true;
      media.append(element);
    },
    detach(track) {
      detachAudio(track);
      for (const element of track.detach()) element.remove();
    },
    clear() {
      for (const track of connectedAudio.keys()) detachAudio(track);
      for (const child of Array.from(media.children)) {
        if (child.dataset.local !== 'true') child.remove();
      }
    }
  },
  async capture(source, resolution, withAudio) {
    let stream;
    try {
      stream = source === 'camera'
        ? await navigator.mediaDevices.getUserMedia({ audio: false, video: resolution })
        : await navigator.mediaDevices.getDisplayMedia({ audio: false, video: resolution });
    } catch (error) {
      if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') throw Error('cancelled');
      if (error?.name === 'OverconstrainedError') throw Error('unsupported-profile');
      throw error;
    }
    const [track] = stream.getVideoTracks();
    for (const item of stream.getTracks()) {
      if (item !== track) item.stop();
      else item.enabled = false;
    }
    if (!track) throw Error('private-media-source');
    try {
      const systemAudio = withAudio && source === 'screen_share' ? await safeCapture.track() : null;
      return systemAudio ? [[source, track], ['screen_share_audio', systemAudio]] : [[source, track]];
    } catch (error) {
      track.stop();
      throw error;
    }
  },
  lost: () => window.privateMedia.lost()
});

const consent = document.querySelector('button');
function enable(intent) {
  if (!intent.sources.length) return endpoint.enable(intent);
  consent.hidden = false;
  return new Promise((resolve, reject) => {
    consent.addEventListener('click', () => {
      consent.hidden = true;
      void endpoint.enable(intent).then(resolve, reject);
    }, { once: true });
  });
}

window.privateMedia.bind((command, value) => {
  switch (command) {
    case 'open': return endpoint.open(value).then(async receipt => {
      playout = await openPrivateMediaPlayout(value.playoutChannel, () => window.privateMedia.lost());
      void window.preloadPrivateMediaCues?.(playout.context);
      return receipt;
    });
    case 'install': return endpoint.install(value);
    case 'set-remote': return endpoint.setRemote(value);
    case 'enable': return enable(value);
    case 'output': return endpoint.setOutput(value);
    case 'cue':
      if (!playout || typeof window.playPrivateMediaCue !== 'function') throw Error('private-media-playout');
      return window.playPrivateMediaCue(playout.context, playout.input, value);
    default: throw Error('private-media-command');
  }
});
window.addEventListener('pagehide', () => { endpoint.close(); playout?.close(); safeCapture.close(); }, { once: true });

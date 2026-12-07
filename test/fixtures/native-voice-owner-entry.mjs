import { createPinia, setActivePinia } from 'pinia';
import { Room, RoomEvent, Track } from 'livekit-client';
import { installCallPorts } from '@voiceroom/call/engine/ports';
import { voiceAssetUrls } from '@voiceroom/call/voice-assets';
import { state } from '@voiceroom/call/engine/core/room-runtime.store';
import { joinRoom, leaveRoom } from '@voiceroom/call/engine/room/room';
import { beginPushToTalk, endPushToTalk } from '@voiceroom/call/engine/ui/controls';
import { toggleCamera } from '@voiceroom/call/engine/services/camera-service';
import { handleScreenButtonClick } from '@voiceroom/call/engine/services/screen-share-service';

const listeners = new Set();
const noop = () => {};
const peer = (id) => ({
  id,
  name: id,
  accountUserId: id,
  avatarAccent: null,
  avatarColorKey: '',
  avatarUrl: null,
  serverMuted: false,
});
const ipc =
  (name) =>
  (...args) =>
    window.fixtureIpc(name, ...args);
const bridge = {
  getCapability: ipc('get-capability'),
  listOutputs: ipc('list-outputs'),
  start: ipc('start'),
  update: ipc('update'),
  stop: ipc('stop'),
  stopWithReason: ipc('stop'),
  startOwner: ipc('owner-start'),
  armOwner: ipc('owner-arm'),
  renewOwner: ipc('owner-renew'),
  listOwnerInputs: ipc('owner-inputs'),
  setOwnerMic: ipc('owner-mic'),
  setOwnerProcessing: ipc('owner-processing'),
  readOwnerMedia: ipc('owner-snapshot'),
  pushOwnerPlayout: ipc('owner-playout'),
  awaitCaptureCutoff: ipc('capture-cutoff'),
  onEvent(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

let observer, ctx, oscillator;
let roomEvent;
let localCaptures = 0;
const taps = new Map();
const observedTracks = new Map();
const trackKey = (identity, source) =>
  source === Track.Source.Microphone ? identity : identity + ':' + source;
function tap(track, pub, member) {
  const key = trackKey(member.identity, pub.source);
  const sink = track.attach();
  const entry = { frames: 0, track, sink };
  observedTracks.set(key, entry);
  sink.muted = true;
  document.body.append(sink);
  void sink.play();
  if (track.kind === 'audio') measure(new MediaStream([track.mediaStreamTrack]), key);
  else {
    function countFrame() {
      if (observedTracks.get(key) !== entry) return;
      entry.frames++;
      sink.requestVideoFrameCallback(countFrame);
    }
    sink.requestVideoFrameCallback(countFrame);
  }
}
function untap(track, pub, member) {
  const key = trackKey(member.identity, pub.source);
  const entry = observedTracks.get(key);
  if (entry?.track !== track) return;
  entry.sink.remove();
  observedTracks.delete(key);
  taps.delete(key);
}
function syntheticDisplay() {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const drawing = canvas.getContext('2d');
  const stream = canvas.captureStream(15);
  const video = stream.getVideoTracks()[0];
  const sound = ctx.createOscillator();
  const output = ctx.createMediaStreamDestination();
  sound.frequency.value = 760;
  sound.connect(output);
  sound.start();
  stream.addTrack(output.stream.getAudioTracks()[0]);
  let frame = 0;
  const timer = setInterval(() => {
    if (video.readyState === 'ended') {
      clearInterval(timer);
      sound.stop();
      return;
    }
    drawing.fillStyle = frame++ % 2 ? '#307d41' : '#d07143';
    drawing.fillRect(0, 0, canvas.width, canvas.height);
  }, 66);
  return stream;
}
function measure(stream, identity) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0;
  ctx.createMediaStreamSource(stream).connect(analyser);
  taps.set(identity, analyser);
}

window.ownerEntry = {
  async observe({ url, token }) {
    ctx = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
    await ctx.resume();
    observer = new Room();
    observer.on(RoomEvent.TrackSubscribed, tap);
    observer.on(RoomEvent.TrackUnsubscribed, untap);
    await observer.connect(url, token);
    oscillator = ctx.createOscillator();
    oscillator.frequency.value = 620;
    const dest = ctx.createMediaStreamDestination();
    oscillator.connect(dest);
    oscillator.start();
    return (
      await observer.localParticipant.publishTrack(dest.stream.getAudioTracks()[0], {
        source: Track.Source.Microphone,
      })
    ).trackSid;
  },
  frames: (identity, source) => observedTracks.get(trackKey(identity, source))?.frames ?? 0,
  observed: (identity, source) => observedTracks.has(trackKey(identity, source)),
  tone(identity, hz) {
    const analyser = taps.get(identity);
    if (!analyser) return 0;
    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);
    let sum = 0,
      near = 0;
    bins.forEach((v, i) => {
      const power = 10 ** (v / 10);
      sum += power;
      if (Math.abs((i * ctx.sampleRate) / analyser.fftSize - hz) < 40) near += power;
    });
    return sum > 1e-8 ? near / sum : 0;
  },
  silent(identity) {
    const analyser = taps.get(identity);
    if (!analyser) return false;
    const pcm = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(pcm);
    return pcm.every((sample) => Math.abs(sample) < 0.001);
  },
  held: () => state.pushToTalkActive,
  async join({ roomId, generation, self, other }) {
    const pinia = setActivePinia(createPinia());
    ctx = new AudioContext({ sampleRate: 48000, sinkId: { type: 'none' } });
    await ctx.resume();
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints.audio) {
        localCaptures++;
        await window.fixtureMediaOpen();
      }
      return gum(constraints);
    };
    navigator.mediaDevices.getDisplayMedia = async () => syntheticDisplay();
    const room = {
      roomId,
      name: 'Fixture',
      avatarUrl: null,
      createdAt: 1,
      isStatic: true,
      peers: 2,
      relationship: 'owner',
    };
    installCallPorts(
      {
        assets: voiceAssetUrls(),
        mediaPolicy: { camera: true },
        identity: { current: () => ({ kind: 'account', profile: null }) },
        storage: {
          read: (k) => localStorage.getItem(k),
          write: (k, v) => localStorage.setItem(k, v),
          remove: (k) => localStorage.removeItem(k),
        },
        diagnostics: {
          logger: () => console,
          report: async () => true,
          buildVersion: () => 'fixture',
          reportJoinOutcome: noop,
        },
        feedback: { drop: noop, finished: noop },
        host: { suppressCuePlayback: () => true, setCallActive: noop, closeParticipantMenu: noop },
        platform: {
          forceRelay: () => false,
          traceLiveKit: () => false,
          desktop: { nativeVoice: bridge, nativeVoicePreference: 'on' },
          onVisibilityChange: () => noop,
          isVisible: () => true,
          policy: () => ({ desktopAllowed: true }),
        },
        transport: {
          roomStatus: async () => room,
          failure: (e) => {
            console.warn(e.message);
            return undefined;
          },
          requestLiveKitToken: () => window.fixtureLease('browser'),
          nativeOwner: {
            admit: (req) => window.fixtureLease('admit', req),
            status: (req) => window.fixtureLease('status', req),
            lease: (action, req) => window.fixtureLease(action, req),
            media: {
              admit: (req) => window.fixtureLease('media-admit', req),
              lease: (action, req) => window.fixtureLease('media-' + action, req),
            },
          },
          realtime: {
            setResyncFailureHandler: noop,
            ensureConnected: noop,
            isConnected: () => true,
            getConnectionEpoch: () => 1,
            onStateChange: () => noop,
            updatePeer: noop,
            requestMediaGrant: (req) => window.fixtureLease('budget', req),
            reportPoll: noop,
            leave: noop,
            subscribeRoom: (_id, h) => {
              roomEvent = h;
              return noop;
            },
            join: () =>
              queueMicrotask(() =>
                roomEvent({
                  type: 'room.snapshot',
                  payload: {
                    roomId,
                    room,
                    recentMessages: [],
                    voiceActiveSince: null,
                    mode: 'active',
                    peers: [peer(self), peer(other)],
                    nativeVoice: { version: 1, stage: 'receive', generation, ownerV2: true, mixedV1: true },
                    nativeVoiceOwners: { version: 2, revision: 1, mediaRevision: 0, owners: [] },
                  },
                }),
              ),
          },
        },
      },
      pinia,
    );
    localStorage.setItem('voice-room:notification-volume', '0');
    Object.assign(state, {
      // The native playout bridge requires 48 kHz regardless of the host's default sink.
      audioContext: ctx,
      roomId,
      peerId: self,
      sessionToken: 'c'.repeat(32),
      noiseMode: 'browser',
      gateThresholdDb: -100,
      microphoneVolume: 100,
      microphoneMode: 'push-to-talk',
      microphoneDeviceId: '',
      outputDeviceId: '',
      outputMuted: false,
    });
    await joinRoom();
    return state.joined;
  },
  event: (event) => {
    for (const fn of listeners) fn(event);
  },
  mapping: (payload) => roomEvent({ type: 'room.media_owners.updated', payload }),
  down: () => beginPushToTalk(),
  up: () => endPushToTalk({ immediate: true }),
  camera: () => toggleCamera(),
  screen: () => handleScreenButtonClick(),
  state: () => ({ localCaptures, browser: !!state.livekitRoom, joined: state.joined }),
  browserTone(other) {
    if (!ctx || !state.livekitRoom) return 0;
    if (!taps.has(other)) {
      // The playing element belongs to the call engine. An extra SDK subscription would
      // hide a failure to restore the normal browser playback path.
      const elements = [...(state.peers.get(other)?.audioElements?.values() ?? [])];
      const playing = elements.find((el) => !el.muted && !el.paused && el.volume > 0);
      if (!playing?.srcObject?.getAudioTracks()[0]) return 0;
      measure(playing.captureStream(), other);
    }
    return this.tone(other, 620);
  },
  close: () => leaveRoom(),
};

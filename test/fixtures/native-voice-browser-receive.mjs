import { createPinia, setActivePinia } from 'pinia';
import { Room, RoomEvent } from 'livekit-client';
import { installCallPorts } from '@voiceroom/call/engine/ports';
import { voiceAssetUrls } from '@voiceroom/call/voice-assets';
import { state } from '@voiceroom/call/engine/core/room-runtime.store';
import { handleLiveKitTrackSubscribed, handleLiveKitTrackUnsubscribed, syncLiveKitParticipants } from '@voiceroom/call/engine/services/livekit/remote-participants';
import { isNativeVoiceReceiving, nativeVoiceTelemetryForReport, resetNativeVoiceReceive, setNativeVoiceCapability } from '@voiceroom/call/engine/services/native-voice-receive';

let room;
let analyser;
let context;
let source;
let currentElement;
let missingAt;
const generation = 'a'.repeat(32);
const listeners = new Set();

window.receiveFixture = {
  async start({ url, token, admission, identity }) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const bridge = {
      getCapability: () => window.fixtureIpc('get-capability'),
      listOutputs: () => window.fixtureIpc('list-outputs'),
      start: (input) => window.fixtureIpc('start', input),
      update: (input) => window.fixtureIpc('update', input),
      stop: (input) => window.fixtureIpc('stop', input),
      stopWithReason: (input) => window.fixtureIpc('stop', input),
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    };
    installCallPorts({
      identity: { current: () => ({ kind: 'account', profile: null }) },
      storage: { read: () => null, write() {}, remove() {} },
      assets: voiceAssetUrls(),
      transport: { requestNativeVoiceAdmission: async () => ({ ...admission, generation }) },
      diagnostics: { logger: () => console },
      platform: { desktop: { nativeVoice: bridge, nativeVoicePreference: 'on' } }
    }, pinia);
    room = new Room();
    Object.assign(state, { livekitRoom: room, roomId: 'fixture', peerId: identity,
      sessionToken: 'local-synthetic', outputDeviceId: '', outputMuted: false, joined: true });
    room.on(RoomEvent.TrackSubscribed, handleLiveKitTrackSubscribed);
    room.on(RoomEvent.TrackUnsubscribed, handleLiveKitTrackUnsubscribed);
    await room.connect(url, token);
    syncLiveKitParticipants(room);
    context = new AudioContext();
    await context.resume();
  },
  activate() { setNativeVoiceCapability({ stage: 'receive', version: 1, generation }); },
  event(event) {
    if (event.kind === 'device' && event.effectiveOutputDeviceId === null && missingAt === undefined) {
      missingAt = performance.now();
    }
    for (const fn of listeners) fn(event);
  },
  nativeActive: isNativeVoiceReceiving,
  telemetry: nativeVoiceTelemetryForReport,
  sample() {
    const peer = state.peers.get('speaker');
    const elements = [...(peer?.audioElements?.values() ?? [])];
    const active = elements.find((element) => !element.paused && !element.muted && element.volume > 0);
    const track = active?.srcObject?.getAudioTracks()[0];
    if (!track || track.muted || !track.enabled || track.readyState !== 'live') return null;
    if (active !== currentElement) {
      source?.disconnect();
      analyser?.disconnect();
      currentElement = active;
      // Tap the playing element itself after the call service selects it.
      // No audio samples are persisted or sent to the harness.
      source = context.createMediaStreamSource(active.captureStream());
      analyser = context.createAnalyser();
      source.connect(analyser);
    }
    const pcm = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(pcm);
    if (!pcm.some((value) => Math.abs(value) > 0.001)) return null;
    return { level: true, delayMs: missingAt === undefined ? null : performance.now() - missingAt };
  },
  async close() {
    resetNativeVoiceReceive();
    await room?.disconnect();
    await context?.close();
  }
};

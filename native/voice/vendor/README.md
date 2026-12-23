# LiveKit remote playout gain patches

The Windows helper pins `livekit` 0.15.0 and uses local Cargo patches of
crates.io `libwebrtc` 0.5.2 and `webrtc-sys` 0.4.2. Both packages came from
[LiveKit Rust SDK commit 3e9c6ef](https://github.com/livekit/rust-sdks/tree/3e9c6ef26537d11623a56729ffb56f42cccfe2a0).
The copies contain the source, manifests and notices needed by the Windows
helper. They omit upstream tests, standalone WebRTC build tooling and
Linux-only hardware acceleration sources. See the [Apache license](LICENSE)
and [upstream notices](webrtc-sys/NOTICE.md).

## Experimental Windows H.264

The local `libwebrtc` stats binding preserves a missing outbound
`active` field as `None`. Raw camera capture uses explicitly inactive
sender encodings to pause IPC. Treating an omitted field as false would
also pause cameras when the native stats report is incomplete.

The `windows-mf-video` Cargo feature builds the Media Foundation encoder
and decoder from [LiveKit Rust SDK PR 1282](https://github.com/livekit/rust-sdks/pull/1282)
at commit `6f678123d7b4f195a88c6e6610ff879bb0d0ebab` against the same
WebRTC prebuilt as the voice helper. The local build script gates the
upstream sources and Windows GUID libraries on that feature. To stage a
development helper or build an experimental Windows package, set
`VOICE_ROOM_BUILD_MF_VIDEO=1` for the regular build command. For direct
Cargo builds, pass `--features windows-mf-video`. The driver supplies the
H.264 Media Foundation transform. Each target GPU needs a runtime check.

The `audio_track` bridge exposes `RtcAudioTrack::set_remote_volume` for
remote sources. The shim validates [0, 4] and adds a gain marker sink on
the owning runtime's signaling thread. The pinned receive channel invokes
the marker synchronously inside the mixer pull on the same thread. The
mixer adapter starts each pull at zero and permits only the gain supplied
by the source pulled in that frame. The sink stores no PCM. For boost,
the adapter limits each frame's gain using its peak before the signed
16-bit conversion. It delegates combining and multi-source limiting to
the stock mixer.
[Receive channel](https://github.com/webrtc-sdk/webrtc/blob/a6e4448/audio/channel_receive.cc)
[Frame combiner](https://github.com/webrtc-sdk/webrtc/blob/a6e4448/modules/audio_mixer/frame_combiner.cc)

`AdmProxy::PlayoutStarted` exposes whether WebRTC has playout started, for
the session-end diagnostics. Against the pinned SFU it was off when no receive
stream had existed and once the last one was removed. On does not show that a
stream still exists: the SDK drops an unsubscribed track before renegotiation
removes the stream.

The receive-only switch in `AdmProxy` prepares a new PlatformAudio device
with a silent transport. An active switch waits for the new device clock
before stopping the old one and forwarding the real transport. There is
one WebRTC transport reader at any time. The old route remains active if
the candidate fails. Recording stays disabled on this path.

The upstream WebRTC prebuilt owns the device pull, mixing and WASAPI
submission. The build wrapper verifies the [webrtc-a6e4448 Windows archive](https://github.com/livekit/rust-sdks/releases/tag/webrtc-a6e4448)
against SHA-256
`464c2aff2ff84f78e08c205a21cff82ef093a2532cf0bd800bb34347a0f0360c`.
The receive-test feature adds diagnostic peaks and virtual endpoints
solely for the Windows integration test.


## Windows owner capture

The owner-only process opens an independent input ADM after a muted microphone
publication is accepted. Its input callbacks and the native output reference go
through the same software WebRTC APM. Hardware AEC, AGC and NS remain disabled
in this mode. The gate and silence floor run after the APM. Input gain supports 0–200%. Boost runs through
the mono form of the shipped Electron compressor (6 ms lookahead, -3 dB
hard knee, 20:1 ratio, 3 ms attack and 80 ms release). The DSP regression
compares the output against the actual Electron OfflineAudioContext.

While that input device is closed (mute, released push-to-talk, a device
change), playout goes on but its mix is not given to APM as the reverse
stream: `AdmProxy` pulls it with `PullRenderData` until the next device
delivers. APM aligns the two streams by counting one capture block for each
reverse block. A reference that runs on alone lets echo pass for about three
seconds after the reopen, and a single missing or extra block at the hand-over
does the same, so `ReferenceGate` keeps that count. Feeding silent capture
blocks instead works for a short mute only: after a few seconds of far speech
with a silent microphone the canceller has to learn the echo path again.
Nothing is captured, processed or sent in place of the closed microphone.
Recovery is not certain. In the echo lab about one reopen in six still leaked
for a few seconds, against four in five without the gate: a newly opened device
can start a block away from the closed one, and no count can tell. Quick
push-to-talk presses during far speech recover worst, because the canceller has
no history of the audio whose echo arrives at each reopen.

The local SFU test sends native playout back to a virtual microphone after
50 ms, mixes in an independent near-end tone, and compares far/near power with
AEC enabled and bypassed. The receive-test build can also feed speech into that
microphone, record every APM block and run the same APM offline; see
[the echo measurement](../../../test/echo-lab/README.md). The regular mixed owner's browser audio enters
`ReceiveGainMixer` alongside native peer voices through `BrowserPlayoutSource`.
The shared device pull supplies the AEC reverse stream for both. The
[speech echo tests](../../../test/native-voice-echo.test.js) play a remote
microphone, Chromium-decoded screen audio and room cues through it at once.
Physical room acoustics and speaker
hardware require separate measurements.

The optional RNNoise mode uses the web client's existing Xiph v0.2 commit
`904a876dce1f9ab8860c0a5000ed151f9f6eef58` and the full `0b50c45` model.
`scripts/native-voice-rnnoise.js` verifies the source archive, model archive
and extracted compilation inputs. The Windows build uses the portable C
implementation, applies RNNoise to 480-sample mono frames at 48 kHz, and
distributes its upstream COPYING file beside VoiceRoomVoice.exe. The scalar
path's os_support.h matches the web repository's existing build adapter.
[Upstream source](https://github.com/xiph/rnnoise/tree/904a876dce1f9ab8860c0a5000ed151f9f6eef58)

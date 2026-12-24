# Windows native voice IPC v1.2

For an opt-in beta package, set these Windows build inputs to `1` in dev and production:

- `VOICE_ROOM_NATIVE_OWNER_V2` enables the native microphone path.
- `VOICE_ROOM_NATIVE_PRIVATE_V1` enables the encrypted native call path.
- `VOICE_ROOM_NATIVE_PRIVATE_MEDIA_V1` enables its encrypted Chromium media host.
- `VOICE_ROOM_EXPERIMENTAL_RAW_VIDEO` enables the experimental native video path.
- `VOICE_ROOM_BUILD_MF_VIDEO` compiles the helper with the Media Foundation video feature.

The Windows release workflow reads these from its repository variables. For a local
development package, export them when running `npm run build:win:dev` with
the development `VOICE_ROOM_URL`. The package records the four launch flags.
A process environment value takes precedence over its packaged setting. The server
and explicit user preference control whether the call uses native capture.

The receive bridge is available by default on Windows x64 in installed builds
and local checkouts. Set `VOICE_ROOM_NATIVE_VOICE=0` to disable it locally.
The server controls whether the beta is offered and admitted through
`NATIVE_VOICE_STAGE`, the allowlist, user opt-in, and cohort selection.
Electron loads the supervisor, looks up the executable, and starts the helper
only when a trusted renderer sends a valid `listOutputs()` or `start` request.
The packaged helper
resides under
`resources/app.asar.unpacked/native/bin/windows/VoiceRoomVoice.exe`. In
development the equivalent location is under the checkout root. Building
uses the exact Rust toolchain in `native/voice/rust-toolchain.toml` and MSVC
x64. Run `node scripts/build-native-voice.js` to prepare WebRTC and build.
The script checks SHA-256 before extracting a new or cached ZIP from the
pinned LiveKit release. Cargo uses that extracted directory.

## Renderer bridge

The sandboxed preload exposes `window.voiceRoomDesktopNativeVoice` in the
primary window's top-level document on the origin of the app URL the shell loads.
Electron verifies the window, frame and origin on every request. The bridge
reports platform and protocol capability without probing the executable,
starts an admitted receive session by call ID, lists render endpoints,
updates its tracks, output, mute and gains, stops it, and emits call-scoped
media, transport, device, stats, fault and stopped events. Both `start` and
`listOutputs()` report an unavailable helper. Before `start`, `listOutputs()`
enumerates WASAPI render endpoints without joining a room or opening a capture
device. The helper stays available for the next `start` for five seconds after
enumeration. Navigation, renderer exit, window close and app quit also stop it.

Both start and update accept `volumes?: Record<trackSid, number>` and
`masterVolume?: number`. Gains are linear in [0, 2]. The volume map
can contain up to 128 publication SIDs. Each absent SID and an omitted
initial master value use unity. A supplied map replaces the previous map.
An omitted field in an update keeps its value. A zero gain silences the
corresponding audio while network receive and statistics continue.

Bridge device events include the requested `outputDeviceId`, the
`effectiveOutputDeviceId`, the `defaultOutputDeviceId`, `muted`, and
`fallback`. The endpoint IDs are stable WASAPI MMDevice identifiers.
The fallback is `'selected-output-unavailable'` when the requested
explicit endpoint is missing and null otherwise. The effective ID is
null when no output can be routed. A renderer can use native receive
with these gain settings when `getCapability()` advertises 1.2.

Admission URLs must use WSS. The WSS counterpart of the configured HTTPS
app origin and the deployment's known LiveKit and fallback origins are allowed.
In a local checkout or packaged development build,
`VOICE_ROOM_NATIVE_VOICE_ORIGINS` can replace that media allowlist with a
comma-separated list of exact WSS origins. Include the default entries you
want to retain when adding a custom endpoint. An empty list or one without
valid entries uses the defaults. The override leaves renderer trust tied to
the app origin, and installed stable builds ignore it. The gate's query
credential is forwarded in the URL. Neither it nor the companion token
appears in IPC errors or diagnostics.

A full top-level navigation (including reload), renderer exit, window close
or app quit retires the session. A new start shuts down any previous helper
before joining. In-document routing and subframe navigation retain the
current session.

## Wire format

Stdin and stdout carry a four-byte unsigned little-endian byte length followed
by that many bytes of UTF-8 JSON. Valid lengths are 1 through 65,536. Every
frame has this envelope:

```json
{"v":{"major":1,"minor":2},"epoch":"a-per-process-uuid","id":1,"kind":"ping","payload":{}}
```

The parent supplies the opaque epoch and parent PID as startup arguments.
Each spawn gets a fresh epoch. The first frames are `hello` (helper version
and receive, capture, publish and output-selection capabilities) and `ready`
(control channel ready, capture uninitialized). Helper events use ID 0.
Requests use positive u32 IDs, unique among in-flight requests. Replies
reuse the request ID and carry `{command,data}` in a `response` frame or
`{command,code}` in an `error` frame. An unknown command has a null command
field. The initial handshake requires version 1.2.

| Request | Payload | Success data |
| --- | --- | --- |
| `ping` | `{}` | `{}` |
| `list-outputs` | `{}` | `{outputs:[{id,name,isDefault}]}` |
| `join` | `{url,token,tracks?,outputDevice?,muted?,volumes?,masterVolume?}` | Device state |
| `update` | `{tracks?,outputDevice?,muted?,volumes?,masterVolume?}` | Device state |
| `subscriptions` | `{tracks}` | `{}` |
| `output-mute` | `{muted}` | Device state |
| `output-device` | `{outputDevice}` | Device state |
| `leave` | `{}` | `{}` after the room closes |
| `shutdown` | `{}` | `{}` after the room closes, then exit |

`tracks` replaces the microphone publication SID allowlist (maximum 128).
It defaults to empty on join. The helper excludes the canonical participant
associated with its companion identity. A null `outputDevice` selects the
default communications endpoint. Omission keeps the current output on update
and selects the default on join. The helper can list active WASAPI render
endpoints without opening an audio stream. While joined the helper checks
the endpoint catalog once per second. A default change emits a device event
even when an explicit endpoint remains selected. A missing explicit
endpoint uses the communications default and returns to the requested
endpoint when it becomes active again.

LiveKit's PlatformAudio ADM pulls audio at the WASAPI endpoint's cadence.
The WebRTC mixer pulls each source in silence until the helper has installed
its gain. Track and master gain are multiplied. The helper limits boost
per frame to the available PCM headroom before the stock mixer combines
streams. Gain zero keeps playout and receive counters running. Deafen
closes platform playout and the SDK's synthetic playout keeps receiving.

A poll that cannot list output endpoints is not an unplug. The helper keeps
the open endpoint and the last list it read, routes deafen and device changes
from that list, and tries again a second later. A dead output is still caught
by the render-progress check below. A list that is read without the endpoint
is an unplug and takes effect at once.

The open microphone is polled the same way. While its list cannot be read, the
helper keeps recording from the same endpoint without reopening it, only as
long as the capture device reports recording and has delivered a buffer within
three seconds. The fifth failed poll in a row, or capture that stops
delivering, closes it and emits `input-unavailable`. A list without the chosen
microphone, or without a default one when the default is followed, closes it
at once.

The helper qualifies a replacement endpoint while the current output
continues rendering. It retries a still-listed failed selection at most
every five seconds while a fallback is healthy. If no usable route remains,
it reports `effectiveOutputDevice: null` and uses synthetic playout.
After 30 continuous seconds without a usable route while unmuted, the
helper emits the terminal `output-not-rendering` fault. Deafen clears this
timer. Re-enabling playback while all outputs are missing starts a fresh
30-second window. An endpoint that returns is restored automatically,
including while deafened. The `muted` field reflects the requested deafen state.

When an unmuted renderer using IPC 1.2 observes a missing effective output
for one continuous second, it requests browser voice restoration. Device
recovery before the deadline cancels this timer. During active native
playback the helper also monitors completed pulls on the current render
transport. A two-second gap since the last completed callback while a subscribed
track should render produces `output-not-rendering`. Reopening an endpoint
resets its pull counter while retaining the deadline until a replacement
actually completes a pull. Deafen suspends this check.

The pull check applies only while WebRTC plays. WebRTC stops playout when its
last receive stream is removed, which the helper does not treat as a device
fault: it keeps the endpoint. While Chromium pushes browser audio the helper
restarts playout instead, since that mix needs the device clock.

A requested microphone is missing when the helper has no track for it, or, for
an unmuted publisher, when WebRTC has stopped playout or has removed the receive
stream that was playing it. A publisher muted before the subscription, and one
that has not sent its first packet while others play, are not missing. The
helper unsubscribes and subscribes again 3 and 6 seconds after first noticing,
and emits the terminal `subscription-lost` fault at 9 seconds. A muted
publisher owes no audio: its track is retried but never faults, and leaves
`recoveringTracks` after 9 seconds. Unmuting starts the bound again. A
connection that is not `connected` resets this bound.

A receive stream that WebRTC holds but does not play, while the output is not
muted, is not a subscription problem: the output could not start. After two
seconds the helper emits `output-not-rendering`.

The optional preload method `stopWithReason({callId, reason})` attaches a
public fallback label to a regular stop. Older shells accept `stop({callId})`.
The main process logs one summary when it retires the session, including
the transport state, requested output category (default/explicit), effective
output state, last reported mute and render-session count, and the ages
of the last stats sample, observed RTP packet increase and media progress. New helpers include the
output generation, completed pulls and age of the last completed device
callback. The callback uses a monotonic clock and belongs only to its
installed render transport. A null
age means no such observation. The record omits call and device IDs.

The same record carries, from the last stats sample, `playoutRunning` (WebRTC has
playout started) and `receiveStreams` (audio `inbound-rtp` rows in WebRTC's
current report), then the SDK's view: `requestedTracks` (track SIDs the renderer
asked for), `desiredTracks` and `attachedTracks` (how many of those it wants and
holds a track for). An older helper leaves all five null. The sample can be a
second old, and the two views change at different moments:

- A receive stream has no `inbound-rtp` row until it has received media, so a
  publisher that was muted before the subscription reads as `receiveStreams` 0,
  `attachedTracks` 1, with playout running. The row stays through a later mute.
- After an unsubscribe the SDK counts drop at once, while the row and playout
  remain until renegotiation removes the stream (under a second on a local SFU).
- `playoutRunning` false with a stale `sinceRenderPullMs` means WebRTC itself
  stopped playout. True with a stale `sinceRenderPullMs` means pulls stopped
  while WebRTC still wanted playout.

| Event | Payload |
| --- | --- |
| `media-ready` | The room is connected and the receive path is configured. This may precede the first media packet. |
| `transport` | `{state}` with `connected`, `reconnecting` or `disconnected` |
| `device` | `{outputDevice,effectiveOutputDevice,defaultOutputDevice,fallback,muted,captureEnabled,captureInitialized,outputs:[{id,name,isDefault}]}` |
| `stats` | `recoveringTracks` (requested tracks still within that bound), inbound audio jitter-buffer delay (seconds), emitted count, concealed and silent-concealed samples, concealment events, total received samples, packets lost, selected ICE RTT (seconds), active capture/render process sessions, and the playout flag and track counts described above |
| `fault` | `{code}`, followed by exit |

The helper performs endpoint enumeration, session counts and ADM operations
on a single device worker. A stalled driver has a 1.2-second deadline.
A valid heartbeat is answered while that worker is busy. A missed device
deadline emits `device-probe-timeout` and terminates the helper process.

Stats are sampled at one-second intervals while joined. Counters accumulate
across inbound microphone streams for the helper session, including across
track removal and SDK resets. A helper restart starts a fresh counter series.
RTT is the maximum measured value across selected pairs or null when
unavailable. Session counts are null if WASAPI enumeration fails. The renderer
receives the same media counters with a shell timestamp and unit-suffixed
delay/RTT field names.

Bad frame lengths return `frame-size`. Truncation, malformed JSON or invalid
UTF-8 return `bad-frame`. Both close the pipe after a fault. A valid envelope
can return `version-mismatch`, `stale-epoch`, `bad-id`,
`unknown-command`, `bad-payload`, `already-joined`, `not-joined`,
`join-failed`, `join-timeout`, `leave-failed`, `leave-timeout`,
`device-unavailable`, `device-switch-failed` or `output-not-rendering`. The fault
event can also carry `subscription-lost`. SDK error details are
discarded. Credentials travel on stdin and should be scoped to subscribe-only
LiveKit access for the companion identity.

Electron times out the handshake and probes idle control with correlated
pings. On stop it sends shutdown, closes stdin and allows up to 500 ms
for the helper to exit before terminating it. The
shell confirms exit before resolving stop or delivering terminal fault and
stopped events. Duplicate stops share the same shutdown. If exit remains
unconfirmed at 800 ms, stop rejects. On application quit Electron exits
and the Windows watchdog terminates the helper on parent death.

A helper exit during a call is terminal. The shell emits a fault as soon as
the process closes and retires the call so the renderer can restore Chromium
playback. A new call can start a fresh process. Only helpers outside a call
are eligible for one supervisor restart, subject to a 30-second cooldown.

## Local integration smoke

In a Windows checkout with a LiveKit-compatible audio output and Docker
Desktop running:

```powershell
node scripts/build-native-voice.js
node scripts/build-native-voice.js --cargo build --release --locked --examples
npm run smoke:win-voice
```

The test reserves `trial.lock` in the sibling voice lab (or `VRLAB_LAB`),
binds loopback ports 17990–17992 and starts a temporary `vrlab-p3b-*`
LiveKit v1.13.11-vr.1 container. Keep the Windows capture endpoint configuration
fixed during the test. The observer subscribes to session creation on every
active capture endpoint before spawning the helper and checks its PID
through teardown. The synthetic publisher feeds a tone for checking
rising receive counters with no active render while muted, endpoint selection
and fallback reporting, and graceful shutdown with an active render session.
It samples the helper's WASAPI session peak at 100%, 50%, 0% and 150% for
each gain control and checks the combined 4x gain. A nine-second watchdog
stops the helper during the audible portion. The publisher and observer are test-only Cargo examples.
The smoke removes its container and releases its lock. The normal Node test
suite exercises the built helper and runs without Docker. The Windows CI
lifecycle step sets `VOICE_ROOM_REQUIRE_NATIVE_VOICE=1` to require it.

The Windows CI receive integration runs the real helper with a pinned local
LiveKit server. Build it with
`node scripts/build-native-voice.js --cargo build --release --locked --features receive-test --bins --examples`,
set `VR_VOICE_TEST_LIVEKIT` to the LiveKit v1.13.11-vr.1 Windows server executable
built using the pinned source and VoiceRoom patch in [Desktop CI](../.github/workflows/ci.yml),
and run `node --test test/native-voice-receive.test.js`. This feature is
excluded from packaged builds. It supplies virtual endpoint snapshots and
captures mixer diagnostics to verify source admission, gain, a driver timeout with a responsive heartbeat, stalled render
callbacks on a listed endpoint, recovery after deafen, missing-output expiry,
remote mute/Opus DTX, 1/5/24 remote microphones and graceful shutdown without requiring physical audio devices.

For an isolated hardware run, set `VR_VOICE_TEST_WASAPI_OUTPUT` to an active
non-default WASAPI render endpoint reserved for the test. The additional
subtest admits only this endpoint to the helper's catalog, plays a generated
tone, withdraws the endpoint, then restores it. A separate observer measures
the helper's Windows audio session peak before, during and after interruption.
The OS endpoint remains enabled throughout. The test only reads the audio
meter and does not record samples. A physical USB disconnect or a driver
reset is a separate hardware qualification scenario.

The DTX fixture includes its synthetic microphone in the initial room join.
It checks the sender's negotiated Opus `usedtx=1` parameter, outbound packet
counts and the matching inbound reduction during generated silence. Check the
negotiated codec parameters after requesting DTX through the pinned SDK.

To measure the complete software fallback, set `VR_VOICE_TEST_WEB` to the
sibling VoiceRoom checkout with web dependencies installed, keep the same
Rust fixture and pinned SFU, and run
`node --test test/native-voice-browser-receive.test.js`. It runs the call
service in Chromium, drives the shell IPC handlers and a real voice helper,
then withdraws its only virtual endpoint. It measures from the renderer's
first missing-output event to the first nonzero PCM captured from the active
Chromium playback element. Browser audio stays muted at the OS output.

## Regular V2 owner video transport

The Electron main process can send one video operation at a time to an admitted
`--owner-v2` helper. The application uses Chromium's publishers for the
current camera and screen profiles. Both profiles select simulcast.
H.264 and VP9 configurations can also require a VP8 backup encoder. The
verified passthrough route carries a single VP8 stream. The regular mixed
owner uses the separate browser playout interface below for audible browser media.

| Command | Main-process request | Helper reply |
| --- | --- | --- |
| `owner-video-add` | `source` (`camera` or `screen`), `codec` (`vp8`), `width`, `height`, `maxBitrate`, `maxFramerate` | Published `sid` |
| `owner-video-frame` | `sid`, `sequence`, `timestampUs`, `width`, `height`, `keyframe`, `bytes` | `accepted`, `requestKeyframe`, nullable `targetBitrate` in bits/s |
| `owner-video-remove` | Published `sid` | Empty object |

The SFU must explicitly grant the source to this specific participant.
The helper checks its current permission on add and on each frame. Admission
currently grants microphone only. Enabling a renderer path requires a matching
application media grant and a source-scoped SFU permission update for the same
owner generation. The private-call and receive-only helper modes reject video.

A frame uses the ordinary length-prefixed JSON control envelope, with
`byteLength` in the metadata followed immediately by that many raw bytes on
the inherited stdin pipe. The compressed access unit is limited to 1 MiB.
The sender increments `sequence` for every encoded output, including dropped
frames, and supplies increasing microsecond timestamps. After a gap or a resize
a decodable keyframe starts the new chain. Frame dimensions fit within the
published dimensions. The encoder should honor keyframe feedback and bitrate
targets up to the application's selected ceiling. Negotiation runs outside
the microphone command loop. When media is in flight an unacknowledged mute
requests process termination after 200 ms.

`test/native-voice-mixed-video.test.js` exercises the production supervisor and
helper against the pinned loopback SFU. Supply `VR_VOICE_TEST_WEB`,
`VR_VOICE_TEST_LIVEKIT` and `VR_VOICE_TEST_OWNER_HELPER` (a `receive-test`
build). The test uses a virtual audio input and canvas-generated video. SFU
administration in this fixture simulates an independent grant for each source.

### Experimental Windows H.264 publication

The regular owner can encode raw I420 camera and screen frames using the
driver's Media Foundation H.264 transform. WebRTC publishes simulcast
layers under the voice participant's existing connection. This uses a
different input API from the encoded VP8 commands above. See the
[vendor version and build flag](../native/voice/vendor/README.md#experimental-windows-h264).
The desktop process requires `VOICE_ROOM_EXPERIMENTAL_RAW_VIDEO=1` in
addition to the regular voice owner flags. The API requires
`NATIVE_VOICE_EXPERIMENTAL_RAW_VIDEO=1` and the existing mixed-owner
admission configuration. The helper probes the Windows hardware encoder
before the desktop advertises this mode.

An owner helper can additionally advertise `rawVideoDemandVersion: 1` in
its runtime hello. For a live raw camera, `owner-raw-video-demand {sid}`
returns `{sid, needed}`. Only explicit inactive flags for all three H.264
sender encodings allow the renderer to skip frame readback and IPC. It
keeps the original capture and publication alive, checking again in
100 ms while idle and every five seconds while sending. Missing evidence,
a mismatched SID or an unavailable query leaves frame delivery enabled.
Older helpers continue with the existing raw-frame path.

Run the same loopback test with `VR_VOICE_TEST_MF_VIDEO=1` and an owner
helper built with `--features receive-test,windows-mf-video` on a Windows
host with a hardware H.264 encoder. The receiver checks decoded H.264
pixels and the running microphone on the same identity. The test removes
the camera grant while the source is sending and checks that further frames
are rejected.

### Browser companion compatibility decision

The approved Stage 4 amendment keeps the existing Chromium video publishers
and adds a regular native microphone and a single native playout endpoint.
The following observations describe the pre-amendment client versions and
explain the interoperability gate for older clients.

- **Earlier web receiver.** The initial V2 roster mapped one SFU identity to each
  application peer. With an active native owner, a receiver probe supplied
  camera publications from a second reserved identity and from the original
  browser identity. Neither produced a camera subscription. The mapping also
  rejected two valid owner identities for the same peer. See
  [media-owners.ts](../../VoiceRoom/packages/call/src/engine/core/media-owners.ts)
  and [remote-participants.ts](../../VoiceRoom/packages/call/src/engine/services/livekit/remote-participants.ts).
  The earlier web implementation at commit `14deecf7` discards SFU-only
  identities before roster synchronization as well.
- **Mobile receiver.** A probe against the production controller and driver at
  mobile commit `2b5f742` supplied two remote SDK participants for one person.
  The resulting snapshot had two entries. Speaking and microphone state
  belonged to one entry and the camera render ID to the other. The probe used
  the existing mocked SDK and native boundaries. It did not qualify an
  installed mobile release. Mobile room join omits the V2 capability, which
  selects the existing legacy handoff. See
  [call-driver.ts](../../VoiceRoomMobile/src/voice/call-driver.ts),
  [call-controller.ts](../../VoiceRoomMobile/src/voice/call-controller.ts)
  and [voice-join.ts](../../VoiceRoom/apps/api/src/realtime/voice-join.ts).
- **Source grants.** The existing receive companion is hidden and has
  `canPublish: false`. Activation of the generation-bound native owner verifies
  that its only publishable source is microphone. The application's
  `room.media.grant` conveys budget approval for camera or screen. It does
  not issue a browser companion credential with those sources. The local SFU
  fixture explicitly added and revoked individual sources to test the transport.
  See [credential issuance](../../VoiceRoom/apps/api/src/domains/admission/livekit-credential-provider.ts)
  and [owner activation](../../VoiceRoom/apps/api/src/domains/admission/native-voice.service.ts).
- **Original echo reference.** Native capture and native playout use the helper's
  WebRTC audio transport. Independently audible browser playback and cues bypass that render
  callback. Windows safe-system capture excludes the application's process
  tree for sharing. That stream omits the very browser sounds that would be
  needed as an echo reference. The synthetic tone and decoded pixel checks
  establish concurrent transmission only. See [ADM transport](../native/voice/vendor/webrtc-sys/src/adm_proxy.cpp)
  and [process loopback selection](../native/audio/windows/SafeSystemAudioCapture.cpp).
- **Canonical passthrough.** The pinned passthrough encoder reports
  `supports_simulcast = false`. Camera and screen both request simulcast,
  even when VP8 is the selected primary codec. The H.264 and VP9 selections
  also request a VP8 backup. The internal single-stream fixture cannot
  represent those production tracks. See [passthrough encoder](../native/voice/vendor/webrtc-sys/src/passthrough_video_encoder.cpp),
  [camera publication](../../VoiceRoom/packages/call/src/engine/services/livekit/local-publications.ts)
  and [screen publication](../../VoiceRoom/packages/call/src/engine/media/profiles.ts).

Mixed-mode admission requires authenticated source-specific mappings and
grants, compatible receivers, and the qualified regular-owner playout route.
Unsupported configurations retain whole-call Chromium handoff.

### Regular owner browser playout

The trusted primary frame calls `pushOwnerPlayout({callId, leaseId, generation,
sequence, pcm})` when `ownerAudio.browserPlayoutVersion === 1`. Its helper must
also report `browserPlayoutVersion: 1` in the regular V2 hello. Receive-only
and private helpers have no such command. The wire message `owner-playout`
has a JSON payload containing only `sequence` and exactly 3840 following bytes
of interleaved little-endian 48 kHz stereo signed PCM (20 ms). Sequences
start at one and increase by one. The worklet probes with silence before
switching the room limiter from the browser destination to the native route.
It sends up to four packets concurrently and periodic silence during idle periods.

The helper feeds the post-volume, post-limiter browser samples into the same
WebRTC mixer that pulls subscribed remote microphone audio. The selected ADM
requests one mix for both speaker playout and the software AEC reverse stream.
The browser worklet's own hardware output is silent. The helper's ring holds
at most 100 ms, discards stale samples after 120 ms, and flushes on deafen or
requested device change. An unmuted route must show a completed pull from
the selected endpoint. A lost reference or stalled render triggers the owner
fault path. Browser restoration follows native capture cutoff.

On Windows, the split owner microphone reports the input device delay. The
WebRTC worker samples the selected output ADM's WASAPI render delay every
20 ms while owner capture and hardware playout are active. Capture reads a
single atomic receipt and adds fresh render delay before forwarding to APM,
capped at 500 ms. A stopped output or committed endpoint change clears the
receipt. A replacement must pull real audio before its delay is accepted.
Receipts older than 100 ms contribute zero.

The reverse stream is withheld from APM while the owner input is closed. The
mix still plays, and the reference resumes with the first block the next device
delivers. See [owner capture](../native/voice/vendor/README.md#windows-owner-capture)
for why.

The pinned `split owner capture receives only the current render device delay`
test runs the real helper and capture callback on virtual endpoints. It
expects 20 ms at the buffered output, zero after switching to the unbuffered
output, and 20 ms after restoring the buffered output. This verifies delay
propagation across device changes. Echo attenuation is evaluated separately.

`test/native-voice-echo.test.js` covers cancellation with a synthesized voice,
through the real helper, the pinned SFU and a Chromium far end and observer:

- With a remote microphone, remote screen audio and room cues at an echo as loud
  as the near voice, far-only echo falls by at least 40 dB, near speech alone
  loses at most 5% of its frames, and double talk loses at most ten points more
  than the same APM offline. These are judged on the helper's output. The
  observer's recording drifts with its jitter buffer.
- Over eight reopens of the microphone during far speech, at least five reach
  30 dB of echo reduction from half a second after the reopen. Not every reopen
  recovers: see [the measured limit](native-voice-performance.md#echo-after-the-microphone-reopens).
- The reference gate keeps the block count across a close and gives up on a
  stall longer than AEC3 holds.

Real speakers, rooms and device clocks are outside these tests.

### Private mixed playout

The private helper advertises `privatePlayoutVersion: 1` in its private
hello and its inert capability probe. The shell reports
`privateMediaVersion: 2` when the supporting helper and packaged view are
available. Earlier private-capable helpers retain voice-only mode.
Only the authenticated, isolated packaged media view can send the
fixed PCM blocks for `private-playout`. Its callback belongs to one active
private call generation and one hosted media operation. The helper also
requires the active encrypted agreement and starts the stream with a silent
probe on the qualified output. The same 20 ms samples, four-packet window,
sequence checks and native ring limits apply. The private command is distinct
from the regular owner command and its bytes are cleared when no longer
needed. `private-playout-stop` clears the native ring and resets the stream
before a replacement view can open.

The portal may send a fixed call cue identifier and the notification volume.
The packaged graph renders the cue alongside decrypted remote screen audio
and sends their limited mix to the helper. Native master gain and deafen
apply on the same endpoint used by encrypted peer microphones. The protected
view supplies the samples, and the portal receives no decoded media or keys.
Outgoing system-audio capture continues to require the protected display
picker's separate audio consent and app-tree exclusion.

Browser fallback waits for both the native helper and packaged view cutoff.
Private mixed media remains controlled by its existing opt-in.

The Windows archive includes the private media page, its sandboxed preload, the
LiveKit JS 2.25.0 client, E2EE worker and license, and generated call profiles
and playout worklet. These assets load from the installed application.
The interop job compares them to the matching web SDK and call engine with
`node scripts/stage-private-media-sdk.js --check` and
`node scripts/stage-private-media-profiles.js --check`.
`scripts/verify-native-voice-package.js` verifies the archive contents, the
unpacked production helper and its licenses, then starts and stops all three
helper modes. The encrypted camera fixture accepts an absolute
`VR_PRIVATE_TEST_ASAR` to exercise the sandboxed media window from that archive.

The encrypted receiver fixture in `test/native-voice-private.test.js`
measures native peer and injected browser PCM echo at the authenticated
Chromium peer. Run the test named `private helper and browser derive` with
the pinned SFU, sibling web workspace and a `receive-test` helper. Set
`VR_PRIVATE_TEST_PLAYOUT_AEC_REPORT` to a temporary file. The first run uses
`VR_PRIVATE_TEST_PLAYOUT_AEC=bypass` and `VR_VOICE_TEST_AEC_DISABLED=1`.
The second uses `VR_PRIVATE_TEST_PLAYOUT_AEC=enabled` and clears
`VR_VOICE_TEST_AEC_DISABLED`. Both runs use the same DSP mode and stimulus.
The virtual microphone receives independent near-end audio and a nominal
50 ms delayed copy of the actual selected output. The fixture checks the
private PCM attenuation against the paired bypass measurement.

### Windows process-tree exclusion qualification

Use the opt-in two-tone fixture on a dedicated, audio-isolated Windows x64
host with an explicitly assigned render endpoint. The fixture refuses to
start without both the host name and the full Windows endpoint ID. That ID
controls where the synthetic tones render. Process loopback itself spans
output endpoints, so assigning one device on a shared workstation does not
isolate capture. The Windows application loopback sample documents this
scope and requires build 20348 or later.
[Microsoft application loopback sample](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

From the Desktop root in an x64 Visual Studio Developer PowerShell, build or
select the Windows release `SafeSystemAudioCapture.exe`. Build the separate
test-only renderer into a scratch directory. Substitute the host's actual
endpoint ID and the absolute path to the release helper.

```powershell
node scripts/build-native-audio.js --win
$toneDir = Join-Path $env:TEMP 'vr-safe-system-qualification'
New-Item -ItemType Directory -Force -Path $toneDir | Out-Null
cl.exe /nologo /EHsc /std:c++17 /O2 "/Fo$toneDir\safe-system-tone.obj" "/Fe$toneDir\safe-system-tone.exe" test\fixtures\windows-safe-system-tone.cpp ole32.lib uuid.lib mmdevapi.lib
$env:VR_SAFE_AUDIO_TWO_TONE = '1'
$env:VR_SAFE_AUDIO_ISOLATED_HOST = [System.Net.Dns]::GetHostName()
$env:VR_SAFE_AUDIO_ENDPOINT_ID = '{0.0.0.00000000}.{replace-with-the-assigned-endpoint-guid}'
$env:VR_SAFE_AUDIO_CAPTURE_EXE = (Resolve-Path native\bin\windows\SafeSystemAudioCapture.exe).Path
$env:VR_SAFE_AUDIO_TONE_EXE = Join-Path $toneDir 'safe-system-tone.exe'
node test/fixtures/windows-safe-system-audio.cjs
```

The 500 Hz application renderer is a child of the excluded root. The
1,300 Hz external renderer is launched by the coordinator as that root's
sibling. Each renderer checks its parent against the Windows process table,
and the coordinator checks the returned IDs. Two simultaneous include-tree
captures independently verify that both stimuli actually render. The
third capture uses the production `--target-pid` exclusion against that
root. The external median amplitude must reach 0.02 and at least 35% of its
include-tree median. The maximum measured application tone must stay at
or below 3% of its include-tree median.

The fixture keeps only paired frequency measurements, reports the helper
SHA-256 and attenuation, and stops its own processes. The renderer watches
its parent's exit and has an independent 18-second lifetime limit. Raw PCM
is never written or printed. Run the synthetic controls without device
access with `node --test test/windows-safe-system-audio.test.js`. Those
controls do not qualify Windows capture on the selected device.

# Speech echo measurement

Opt-in and Windows only. It compares the native owner's echo cancellation with
the same bundled WebRTC AudioProcessing run offline with ideal alignment.
Nothing here runs in `npm test` except the metric tests.

Build the helper and the reference with
`node scripts/build-native-voice.js --cargo build --release --locked --features receive-test,windows-mf-video --bins --examples`.
Set `VR_VOICE_TEST_LIVEKIT`, `VR_VOICE_TEST_WEB` and `VR_VOICE_TEST_OWNER_HELPER`
as for the voice tests, then:

The committed tests in `test/native-voice-echo.test.js` use the same setup with
a synthesized voice (`voice.js`), so they need no installed Windows voice.

```sh
node test/echo-lab/stimulus.js <stimulus>          # Windows OneCore David, Zira, Mark
node test/echo-lab/matrix.js main <matrix.json>    # or conditions, capture, gaps, steady
VR_ECHO_LAB_STIMULUS=<stimulus> VR_ECHO_LAB_MATRIX=<matrix.json> VR_ECHO_LAB_OUT=<runs> \
  node test/echo-lab/run.js                        # about 55 s per run
node test/echo-lab/analyze.js <stimulus> <runs>    # metrics.json beside each run
node test/echo-lab/summary.js <runs>               # median and range per condition
node test/echo-lab/recovery.js <stimulus> <runs>   # reduction after each reopen
node test/echo-lab/words.js <stimulus> <runs> <words.json> _1
node test/echo-lab/clips.js <scenes.json> <out>    # blind listening clips and key.md
node test/echo-lab/experiment.js <stimulus> <run>  # one change around closed capture
```

A run keeps every APM block: what was played, what the virtual microphone
captured and what APM returned. `<runs>` holds about 30 MB per run. Do not
commit audio.

The offline reference must get the played signal in stereo. Unequal channels
switch AEC3 to stereo processing, which changes double-talk behaviour.

What it cannot show: real speakers, rooms, microphones and their clock drift,
nonlinear echo, Windows audio enhancements and hardware timing. The echo is a
scaled, delayed copy of the played mono signal.

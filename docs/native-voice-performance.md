# Windows native voice performance

On the existing LiveKit server, moving the Windows voice-only call to a single Rust client reduced median client CPU by 21.5% and private memory by 37.35 MiB in paired synthetic trials. Keeping Rust voice active while Chromium also handled camera and screen sharing increased client CPU by 25.0% and private memory by 62.94 MiB. The mixed result exceeds the plan's 5% CPU and 10% memory regression budgets for a default rollout. Both comparisons used five blocks of four trials each.

Publishing all four sources from a single Rust client with NVIDIA hardware H.264 reduced client CPU by 18.4% but increased private memory by 54.6% in the separate mono-screen-audio benchmark. Median screen bitrate rose from 55.59 to 207.75 kbit/s at the same received resolution and frame rate. The measured client had no on-screen video surface. The five-block run includes six audio-probe warnings. See the [matched settings and qualification results](#five-paired-mono-blocks-3-december-2026).

Neither workload showed a consistent reduction in server CPU across blocks. The traffic counters cover the controlled media streams on loopback. Estimating deployed bandwidth savings still requires equal-quality speech measurements under representative network conditions.

The benchmark starts an isolated Electron client, a separate tone publisher and a private LiveKit v1.13.11 server on loopback ports 19782–19785. A is the Chromium client. B defaults to the Rust receive companion alongside a Chromium signaling connection. Set `VR_BENCH_UNIFIED=1` for the single Rust owner. The publisher sends a generated 400 Hz sine wave with DTX off. Chromium output is disabled and Rust renders to the receive-test virtual endpoint. Each trial starts a fresh client with a disposable profile.

## Run a paired comparison

Use the Windows x64 MSVC toolchain and the repository's pinned helper build. Set `VR_VOICE_TEST_LIVEKIT` to the server binary used by the receive integration. The benchmark checks its version directly. The browser bundle defaults to the sibling VoiceRoom installation at `../VoiceRoom/node_modules/livekit-client/dist/livekit-client.umd.js`. Set `VR_BENCH_BUNDLE` for another checkout.

```powershell
node scripts/build-native-voice.js --cargo build --release --locked --features receive-test --bins --examples
$releaseDir = Resolve-Path native/voice/target/x86_64-pc-windows-msvc/release
$env:VR_BENCH_HELPER = Join-Path $releaseDir voiceroom-voice.exe
$env:VR_BENCH_SENDER = Join-Path $releaseDir examples/smoke_sender.exe
node scripts/bench/compare-native-receive.js .omx/receive-five-blocks 5 15
```

The last argument gives the measurement duration per listener in seconds. Five blocks launch twenty independent listeners. A trial requires connected media, decoded samples and a functioning render path before a three-second warmup. The fixture checks media progress again at the end. Use longer windows for server media-byte rates because the SFU exports those counters in batches. The output directory must be new.

For regular bidirectional voice, use the same Windows environment and a helper compiled with the test-only synthetic input device. Set `VR_VOICE_TEST_WEB` to the sibling web checkout with the installed Playwright Chromium runtime, the SDK and the call engine's silence-floor worklet.

```powershell
$env:VR_BENCH_UNIFIED = '1'
$env:VR_BENCH_DUPLEX = '1'
node scripts/bench/compare-native-receive.js .omx/duplex-five-blocks 5 30
```

In the duplex profile each client receives the independent publisher and sends a 48 kHz mono 400 Hz square wave. Chromium reads a looping WAV through its fake microphone, applies its browser AEC, AGC and suppression, then runs the call engine's silence-floor worklet and unity gain. The Rust client selects `test-input:tone`, browser processing mode, unity gain and a zero gate threshold. Both configure a 64 kbit/s microphone target and request DTX. A separate muted Chromium peer subscribes only to the client microphone. It checks that the same track's jitter-buffer output and decoded audio energy grew across the measurement. The server, peer and tone generator are outside the measured client job.

## Read the measurements

- Each JSONL row contains elapsed milliseconds, cumulative CPU milliseconds, active and lifetime process counts, and summed private committed bytes. The external sampler creates the client inside a Windows job before any client code runs. Windows job accounting includes descendants that exit between samples. The sampler, load driver, publisher and SFU run outside the job. [Windows job accounting](https://learn.microsoft.com/en-us/windows/win32/api/winnt/ns-winnt-jobobject_basic_accounting_information)
- `privateBytes` sums each live member's `PROCESS_MEMORY_COUNTERS_EX.PrivateUsage`. A denied process read or a membership change yields `null`. The report shows the number of missing samples. The Electron desktop load API continues to expose its existing Chromium process counters. [Windows private bytes](https://learn.microsoft.com/en-us/windows/win32/memory/memory-performance-information)
- `result.json` contains per-trial median and p95 CPU and private bytes, plus the paired differences. CPU percentage uses **one logical core** as 100%. For each four-run block, compare the mean of the two A trial medians with the mean of the two B trial medians. `medianDelta` is the median of those within-block differences. A CPU delta is expressed in percentage points of one core. A memory delta is expressed in bytes.
- Each trial's `server.start` and `server.end` come directly from the isolated SFU. Compute `100 * ΔcpuMs / ΔelapsedMs` for SFU CPU, `rssBytes` for physical working set, and `8 * Δbytes / ΔelapsedMs` for decimal kbit/s by direction. These are LiveKit media byte counters. Full wire costs, including TURN and transport headers, require capture at the network interface.
- `comparison.json` summarizes paired differences in client and server resources, media bitrate and packet rate. Each row includes the range across the measured blocks. Regenerate it with `node scripts/bench/report-native-receive.js .omx/receive-five-blocks`.
- Per-trial `.media.json` records aggregate media-counter growth. The browser arm verifies signal energy and jitter-buffer output. The native arm verifies received samples and completed render pulls. `fixture.json` records the SDK bundle and executable hashes, Electron version and SFU version. Resource JSONL contains only aggregate counters.

All profiles use a minimal Electron UI. The duplex profile exercises microphone publication and remote decoding. The release workload also includes physical endpoints, the complete call UI, mouth-to-ear latency, mixed media, stressed networks and representative hardware.

## LiveKit Rust 0.15.0 upgrade, 22 December 2026

The Windows helper now uses LiveKit Rust 0.15.0 and WebRTC a6e4448. The
[vendored changes](../native/voice/vendor/README.md) still handle device
switches, per-speaker gain and owner capture. Keep native voice opt-in.

The duplex fixture ran two four-trial blocks per build with ten seconds per
trial on Windows, Electron 44.7.1, a Core i7-10700K and a loopback
LiveKit 1.13.11-vr.1. Both synthetic microphones decoded in both directions.
The sender stayed fixed. The browser control also moved between runs and
other tests ran concurrently. Treat these short runs as a smoke check only.

| Rust SDK | Client CPU, % of one core | Browser control, % | Client private MiB | Browser control MiB |
|---|---:|---:|---:|---:|
| 0.12.0 | 9.09 | 11.43 | 167.3 | 214.0 |
| 0.15.0 | 9.87 | 12.99 | 161.4 | 196.7 |

The mixed echo test of that time, since replaced by
[the speech echo tests](../test/native-voice-echo.test.js), required more than
6 dB of normalized attenuation in each band. The older synthesized join cue uses a 760 Hz measurement
band. The recorded cue uses its first note at 330 Hz to avoid the 400 Hz
near-end tone. Results from different cues are not directly comparable.

| Web revision | Rust SDK | Remote microphone | Screen | Join cue |
|---|---|---:|---:|---:|
| 147caabe (CI), focused | 0.15.0 | 38.5 dB | 33.5 dB | 25.8 dB |
| 2e85b2ac, focused | 0.12.0 | 36.6 dB | 33.9 dB | 3.4 dB |
| 2e85b2ac, focused | 0.15.0 | 35.3 dB | 34.4 dB | 4.1 dB |
| 2e85b2ac, concurrent benchmark | 0.15.0 | 0.9 dB | 10.2 dB | 1.0 dB |

The recorded cue missed the threshold on both builds. A previous run also
showed [variable mixed echo attenuation](#ordinary-mixed-echo-qualification).
The virtual sink cannot establish physical speaker performance or explain
field reports of Windows device timeouts.

## Exploratory receive-companion baseline

The five 15-second ABBA blocks in `.omx/bench-receive-abba` completed all 20 receive-only trials with zero missing memory samples. The browser and companion block medians were 3.89% and 5.41% of one core, and 186.15 and 199.63 MiB of private memory. The median paired differences were +1.54 percentage points and +13.96 MiB. The CPU differences ranged from −1.51 to +2.34 points. The companion consumed more private memory in every block. The B arm of this baseline kept its Chromium signaling connection.

## Single-owner regular voice, 3 December 2026

The single Rust owner used less client CPU and private memory in **all five duplex blocks** on the shared Windows 11 Pro development host (i7-10700K, 16 logical processors, 32 GB RAM, RTX 4070). The run used Electron 44.7.1, livekit-client 2.25.0, LiveKit Server 1.13.11 and virtual endpoints. All 20 trials completed. The 620 job samples cover 605.6 measured client-seconds with zero missing memory readings. Each client job ended with zero active processes.

| Metric | Chromium | Unified Rust | Median paired difference | Paired range |
|---|---:|---:|---:|---:|
| Client median CPU, % of one core | 12.30 | 9.65 | −2.65 pp | −3.06 to −1.90 |
| Client p95 CPU, % of one core | 22.36 | 16.26 | −6.11 pp | −8.65 to −0.76 |
| Client median private memory, MiB | 200.53 | 162.21 | −37.35 | −38.78 to −36.26 |
| Client p95 private memory, MiB | 228.90 | 162.62 | −66.97 | −69.54 to −54.05 |
| SFU average CPU, % of one core | 2.33 | 2.67 | +0.29 pp | −1.36 to +0.75 |
| SFU end-of-window RSS, MiB | 116.73 | 117.07 | +0.35 | −0.01 to +1.99 |
| SFU incoming media, kbit/s | 252.28 | 202.17 | −47.21 | −57.82 to −41.32 |
| SFU outgoing media, kbit/s | 247.99 | 196.98 | −51.45 | −62.22 to −44.07 |
| SFU incoming packets/s | 100.02 | 95.44 | −4.03 | −7.06 to −0.43 |
| SFU outgoing packets/s | 101.19 | 95.84 | −5.10 | −9.60 to −2.96 |

Arm columns are medians of the five block averages. The paired column takes the median difference within blocks. Median paired reductions were 21.5% for client CPU and 18.6% for client private memory. Server CPU moved in both directions. The server and observer lived across trials. SFU RSS therefore includes allocation retained from earlier calls.

The observer decoded at least 1,447,680 microphone samples per trial and measured positive energy growth from the same track. Every client decoded the independent publisher. Chromium and Rust reported median concealed-sample counts of 32,940 and 36,060 per trial respectively. Their receive-progress counters have different definitions (jitter-buffer output in Chromium and total samples received in Rust). The regular tones, virtual endpoints and endpoint snapshots establish media flow. They leave speech quality, sustained audibility and capture-to-playback delay unmeasured. Traffic includes both senders and their subscribers at the SFU. The lower totals reflect this signal and these encoders under the common configured bitrate cap. Full wire cost and TURN overhead require a network capture.

Raw measurements, executable and source hashes, host details and validation counts are retained in `.omx/bench-duplex-abba01` (`result.json`, `comparison.json`, `fixture.json`, `input-manifest.json` and `validation.json`). The frozen JavaScript, worklet, SDK bundle and binaries are in `.omx/bench-frozen-v2`. The two working trees had uncommitted changes when inputs were captured. Use the hashes to identify the tested inputs. Pilot and incomplete runs are excluded.

### Single-owner receive-only control

A second series ran **after duplex finished**, using the same frozen inputs and five 15-second ABBA blocks. Both arms kept their microphone closed. The 20 client jobs ended with zero active processes and all 320 memory readings were present. The evidence is in `.omx/bench-owner-rx-abba02`.

| Metric | Chromium | Unified Rust | Median paired difference | Paired range |
|---|---:|---:|---:|---:|
| Client median CPU, % of one core | 6.20 | 5.33 | −0.80 pp | −1.67 to +0.03 |
| Client p95 CPU, % of one core | 13.15 | 10.86 | −3.18 pp | −3.85 to +2.28 |
| Client median private memory, MiB | 185.91 | 155.80 | −30.30 | −30.82 to −27.36 |
| Client p95 private memory, MiB | 218.34 | 155.93 | −63.02 | −63.64 to −60.88 |
| SFU average CPU, % of one core | 1.19 | 1.45 | +0.31 pp | −0.36 to +0.41 |
| SFU end-of-window RSS, MiB | 109.08 | 108.03 | +0.18 | −1.04 to +1.38 |
| SFU incoming media, kbit/s | 118.18 | 104.92 | −13.40 | −13.51 to −12.50 |
| SFU outgoing media, kbit/s | 115.07 | 102.29 | −12.77 | −26.96 to −12.39 |

Memory was lower in all five receive-only blocks. CPU differences crossed zero. The same external sender remained connected across this entire control, yet its measured SFU ingress differed by 13.40 kbit/s between arms. Short observation windows and batched SFU counter updates limit the precision of the traffic comparison. Attribute the reported rates to these measurement windows. Comparing either series to the older receive-companion run also introduces differences in helper build and background load.

## Steady receive soak

Run the following sequentially on an isolated Windows lab host with the same environment variables. Each run starts a fresh private SFU and plays a synthetic tone throughout.

```powershell
$env:VR_BENCH_DUPLEX = '0'
node scripts/bench/compare-native-receive.js .omx/receive-browser-8h --soak browser
node scripts/bench/compare-native-receive.js .omx/receive-beta-8h --soak native
```

`soak.json` reports the elapsed time, the median private bytes in the second and final hours, missing readings, maximum gap between observed receive/render progress, and whether the client tree fully exited. A steady receive soak passes after at least eight measured hours with complete comparison windows, at most 10% median private-memory growth, progress gaps of at most 3.5 seconds and zero observed publication or capture. A missing native capture observation fails the run. The job-level log survives a failed trial. Append a duration in seconds to smoke-test the fixture; the evaluator marks short trials ineligible. Run this narrow regression profile separately from the mixed-media, churn, capture and handover release soaks.

The Stage 6 qualification needs a dedicated deployment with the admission and ownership services, the full application, an independent audio endpoint, and the specified hardware classes. The loopback driver grants publishing directly through the test SFU. It bypasses the application's PTT and ownership transitions. The release voice-only profile must exercise talking and silence, repeated participant joins and departures, and verified mute/PTT generations. The release matrix requires at least 100 ownership transitions and 100 mute/PTT transitions across its two eight-hour profiles.

## Other workloads

`node scripts/bench/native-voice-performance.js config.json new-output-directory` runs the same Windows job sampler against other controlled client fixtures. The JSON config has integer `blocks`, `sampleMs`, `warmupMs`, `durationMs`, `readyTimeoutMs` and two variants, `a` and `b`, each with an absolute `exe` and optional `args`, `cwd` and `env`. Launch only the client inside the job. Host external peers, game load and SFU separately. The fixture writes the file named by `VOICEROOM_TRIAL_READY` when its intended media route is active. The driver creates `.start` and `.done` beside that marker at the measurement boundaries. The fixture exits normally after teardown. `VOICEROOM_TRIAL_TEMP` is a private per-run working directory removed after the process tree exits.

The existing voice-under-load lab in the sibling VoiceRoom workspace provides separate network impairment, TURN and publisher-churn workloads. Run them with the same pinned client/server pair and sound-processing settings, and record the workload, device and build revisions alongside each run.

## Ordinary mixed-media comparison

The mixed profile runs Chromium voice and video in one SFU participant in arm A. Arm B uses a Rust microphone and voice receiver plus a Chromium participant for camera, screen video and stereo screen audio. A second Chromium process outside the measured job publishes and subscribes independently. The driver starts both tested participants as read-only and grants the exact source sets through the local SFU. It reads back the permissions, participant inventory, codec and advertised layers at both measurement boundaries.

```powershell
$env:VR_VOICE_TEST_WEB = (Resolve-Path ../VoiceRoom).Path
$env:VR_BENCH_HELPER = 'C:/path/to/frozen-receive-test.exe'
$env:VR_BENCH_UNIFIED = '1'
$env:VR_BENCH_DUPLEX = '1'
$env:VR_BENCH_MIXED = '1'
node scripts/bench/compare-native-receive.js .omx/mixed-five-blocks 5 30
```

The mixed profile uses the call engine's camera and screen publishing code, its standard voice and screen playback routing, and the browser playout worklet. It attaches rendered video in both directions and checks positive decoder and audio signal progress. It publishes the 960×540 camera and `balanced-30` 1280×720 screen profiles. Viewers request the 320×180 camera and 960×540 screen layers. Every decoded codec and resolution must match in both arms for that direction at both boundaries. Simulcast and dynacast remain enabled. The isolated loopback SFU disables subscriber congestion control to keep the workload comparable. This setting differs from production and limits the SFU traffic and CPU conclusions to the controlled run. [LiveKit 1.13.11 configuration](https://raw.githubusercontent.com/livekit/livekit/v1.13.11/config-sample.yaml)

During each measurement, the fixture samples client media every 250 ms and observer media every 500 ms. Each source must continue delivering compositor frames or decoded audio energy, with no observed progress gap above 3.5 seconds and no change of track, codec or decoded dimensions. Both paths record the longest sampled gaps.

In the Rust arm, the screen signal travels through the production browser mixer and signed 16-bit stereo PCM worklet to the native receive mixer and AEC reference. The fixture checks ongoing acceptance of non-silent blocks while the mic is publishing. The node IPC handler connects directly to the production helper protocol. The driver provides synthetic camera and screen canvases, tone signals and virtual devices. It exercises the desktop client process tree and media pipeline with a fixture UI. The ordinary room admission service, permission prompts, actual desktop screen capture, room layout, physical echo and network impairments remain outside this benchmark.

`comparison.json` reports compositor frame rates and screen-audio jitter-buffer residence. It also reports the mean WebRTC video capture-to-composition estimate when the runtime supplies frame timestamps. If available, its screen A/V offset uses the audio estimate minus the video estimate from the receiver's `estimatedPlayoutTimestamp` stats. Physical panel, speaker and lip-sync delays require dedicated instrumentation. Missing timestamp coverage appears under `unavailable`. Both window boundaries retain their raw media counters and slot identifiers. [WebRTC statistics specification](https://www.w3.org/TR/webrtc-stats/)

### Routing pilot

The four 4-second pilot windows in `.omx/bench-mixed-pilot06` reached the same H.264 camera and screen layers in both directions. The independent Chromium peer decoded 192,960–203,520 microphone samples per window, and the camera and screen compositor counters advanced in both directions. The two Rust windows forwarded 208 and 198 non-silent browser-mixer blocks through the helper. The runtime supplied no capture-to-composition or relative screen A/V timestamps in these four windows. Two earlier pilots demonstrated media flow with a higher camera target and were excluded when the independent peer decoded unequal camera layers. This pilot exercised routing on the shared development host. Its short timing windows are unsuitable for comparing CPU or SFU traffic.

### Quiet mixed comparison, 3 December 2026

The Rust voice owner with a Chromium media child used more client CPU and private memory in all five blocks. Twenty 30-second trials yielded 603.507 measured client-seconds and 620 Windows job samples. All private-memory samples were present and all client jobs exited. The run used the same Windows 11 i7-10700K host as the voice-only comparison, Electron 44.7.1, Chromium 149.0.7827.55 for the independent endpoint, LiveKit Server 1.13.11 and livekit-client 2.25.0. The package checks, emulator and other media fixtures were idle during these blocks.

| Metric | Chromium | Rust voice + Chromium media | Median paired difference | Paired range |
|---|---:|---:|---:|---:|
| Client median CPU, % of one logical core | 35.67 | 44.23 | +8.90 pp | +8.11 to +12.57 |
| Client p95 CPU, % of one logical core | 70.13 | 78.59 | +8.50 pp | +2.10 to +12.58 |
| Client median private memory, MiB | 371.33 | 431.62 | +62.94 | +57.03 to +67.83 |
| Client p95 private memory, MiB | 379.80 | 440.48 | +63.35 | +57.79 to +68.55 |
| SFU average CPU, % of one logical core | 6.01 | 6.19 | +0.36 pp | −0.57 to +0.78 |
| SFU end-of-window RSS, MiB | 132.52 | 133.19 | +1.07 | −0.81 to +7.19 |
| SFU incoming media, kbit/s | 1,134.93 | 1,101.23 | −36.69 | −67.02 to +42.81 |
| SFU outgoing media, kbit/s | 1,069.88 | 1,073.93 | +6.52 | +4.05 to +13.02 |
| SFU incoming packets/s | 304.88 | 304.36 | −3.13 | −9.64 to +7.92 |
| SFU outgoing packets/s | 298.09 | 301.82 | +4.01 | +2.25 to +4.33 |

Arm columns show the medians of the five block averages. The paired column shows the median within-block delta. The median relative increases in client CPU and private memory were 25.0% and 17.4%. SFU CPU and incoming traffic moved in both directions across blocks. SFU outgoing media increased 0.6% by median paired comparison. Traffic consists of isolated SFU media counters from these windows.

Both arms rendered the same 320×180 H.264 camera and 960×540 H.264 screen layers in both directions. The SFU advertised the same source names and camera and screen publish profiles, with three camera layers, two screen layers and VP8 backup. The microphone used RED and decoded as Opus. The screen audio was advertised as stereo Opus. The independent receiver presented about 20.9 camera and 28.1 screen frames per second in either arm. The measured clients presented 21.6/29.6 frames per second for camera/screen in Chromium and 22.2/30.2 in the Rust arm.

The independent receiver decoded at least 1,441,920 microphone samples in each window. Each Rust window delivered at least 1,502 non-silent worklet blocks to the native mixer and advanced at least 3,000 native output pulls. The longest observed gaps for an individual source were 1.081 s at the measured client and 0.664 s at the independent receiver. Both were below the 3.5 s cutoff. The screen-audio jitter buffer was 25.54 ms in Chromium and 30.00 ms in the Rust arm at the measured client. At the independent receiver it was 34.99 and 30.00 ms respectively. The runtime supplied capture-to-composition and screen A/V offset timestamps in zero of the 20 windows.

The raw measurements and manifest are retained under `.omx/bench-mixed-abba01` in `result.json`, `comparison.json`, `fixture.json`, per-trial job and media logs, and the frozen renderer bundle. The `inputs/` directory holds the verified receive-test helper and the two worklets used by this run.

### Echo after the microphone reopens

The helper withholds the echo reference from APM while the owner input is
closed. Before that change the canceller let echo through for about three
seconds after a reopen during far speech. Measured with the echo lab on virtual
devices, a 50 ms echo as loud as the near voice, medians of five runs, far-only
reduction from 0.5 to 1.5 s after the reopen:

| Scenario | Before | After |
|---|---:|---:|
| 0.5 s mute during far speech | −9 dB | 72 dB |
| 1 s mute in a pause, then far speech | −9 dB | 69 dB |
| 13.5 s mute over far speech | −5 dB | 65 dB |
| Input device change | −7 dB | 71 dB |
| Deafen and undeafen around a mute | −7 dB | 73 dB |

Recovery is not certain. In two stress rounds of repeated 0.4 to 0.95 s mutes,
10 of 80 and 10 of 40 reopens stayed under 30 dB, against 25 of 32 without the
change. A newly opened device can start a block away from the closed one, and
APM aligns by block count. Six push-to-talk presses during far speech remain the
weakest case: over the series the median reduction went from −4.8 to 2.6 dB and
the share of echo blocks left with less than 10 dB from 32% to 9%, with the
worst run about unchanged.

These figures say nothing about physical speakers, rooms, device clocks or the
time a real microphone takes to open.

### Ordinary mixed echo qualification

The measurements below are from the tone fixture that the speech echo tests
replaced.

The separate virtual-echo CI fixture uses the real production join cue and the combined native and browser reverse signal. It requires more than 6 dB of attenuation relative to near-end voice for each input band with the near-end voice preserved. The 50 ms mock speaker-to-microphone return produced variable attenuation across independent runs with the same FIFO test helper (SHA-256 `1aca89233a5c709ff18df5af16fb608c35c4649e619b18c4abe5d10256f86bcc`).

| Run | Native remote mic | Browser screen audio | Local join cue | Outcome |
|---|---:|---:|---:|---|
| Full CI sequence | 31.17 dB | 36.62 dB | 1.24 dB | Cue below gate |
| Focused repeat 1 | — | — | — | PCM bridge reconnect failed before the AEC window |
| Focused repeat 2 | 14.44 dB | 23.21 dB | 15.18 dB | Passed |
| Focused repeat 3 | 4.19 dB | 8.02 dB | 1.16 dB | Remote mic and cue below gate |
| Full CI sequence with protected app archive | 38.7 dB | 39.1 dB | 24.3 dB | Passed |

Ordinary mixed-call AEC remains unqualified. The separate single-reference native remote-mic test passed with 37.7 dB of attenuation in the full sequence. Raw output is retained in `.omx/pinned-helper-ci01`. The process-tree comparison above measures workload cost. Echo attenuation comes from this separate signal fixture.

The diagnostic-only receive-test helper (SHA-256 `405a6ac770d0447ac1f263f6c8fc6106b5337edf6334957f6e6b936c7eac32a1`) timestamped the actual virtual render blocks and their subsequent capture. Each bypass and AEC window recorded 250 rendered, captured and paired 10 ms blocks. Across all six measured windows, the block ages ranged from 50.365 to 60.717 ms. All windows had zero underflows, unprimed captures and buffer re-primes. Pre-APM echo RMS ranged from 4,944 to 5,010 int16 units and total capture RMS ranged from 5,121 to 5,184 units.

| Diagnostic repeat | Mean virtual delay, bypass / AEC | Native remote mic | Browser screen audio | Local join cue |
|---|---:|---:|---:|---:|
| 1 | 58.98 / 54.82 ms | 1.2 dB | 5.6 dB | 7.4 dB |
| 2 | 56.84 / 51.87 ms | 1.0 dB | 8.3 dB | −1.1 dB |
| 3 | 58.96 / 52.02 ms | 17.8 dB | 12.4 dB | 2.3 dB |

All three runs fell below the unchanged attenuation gate with continuous virtual echo delivery. `echo-timing-summary.json` and the three `mixed-aec-timing-*.tap` logs retain the trace. The production cause remains undetermined.

The split-ADM delay fix was also checked with an opt-in two-block virtual render-device buffer, independently of the acoustic FIFO. The current receive-test helper (SHA-256 `99c6cf93c8ee28c182e65119d0bab2c0309a10f8a6aed9b27e6e101609e10738`) forwarded a 20 ms endpoint delay in both bypass and AEC. The measured device buffer averaged 19.997 and 19.998 ms. The subsequent acoustic block ages ranged from 50.098 to 59.530 ms. Both unbuffered repetitions reported zero device buffering. Every phase recorded 250 rendered, captured and paired blocks with zero underflows, unprimed captures and re-primes.

| Split-ADM run | Native remote mic | Browser screen audio | Local join cue | Outcome |
|---|---:|---:|---:|---|
| 20 ms device buffer | 3.8 dB | 9.3 dB | 13.2 dB | Remote mic below gate |
| Unbuffered repeat 1 | 36.8 dB | 36.2 dB | 23.3 dB | Passed |
| Unbuffered repeat 2 | 1.3 dB | 7.0 dB | 13.5 dB | Remote mic below gate |

The device-delay receipt and media continuity passed in the buffered case. Ordinary mixed AEC remains unqualified across repetitions. `split-aec-timing-summary.json` and the three `split-mixed-aec-*.tap` logs preserve the results.

## Single-owner hardware H.264 mixed-media experiment

This profile compares Chromium and the experimental Rust media path in a two-participant loopback call. Both arms put the measured client in the same Windows job and start the same minimal Electron window. Arm A connects from Chromium. Arm B connects from the Rust helper inside that job. Each arm uses one LiveKit participant for microphone, camera, screen video and stereo screen audio. A separate Chromium peer outside the job publishes and subscribes in both directions. The isolated LiveKit 1.13.11 SFU runs outside the job with subscriber congestion control disabled.

Both arms publish a 960×540 H.264 camera at a target of 24 fps and a 1280×720 H.264 screen at a target of 30 fps. The camera advertises 320×180 and 640×360 lower layers. The screen advertises a 960×540 lower layer. Both request the lowest video layer, enable dynacast and use one H.264 codec per video publication. Synthetic camera and screen frames use the same moving tile and rectangle patterns. Chromium draws them into canvas and Rust produces I420 buffers directly. The microphones send a 950 Hz tone. Screen audio carries 1640 Hz and 1750 Hz in separate channels. Frame generation, conversion and encoder behavior can affect CPU and compressed picture quality.

The measured client consumes decoded video without an on-screen video surface and receives audio without a physical output device. The independent Chromium peer presents both received videos and provides a separate reference for decode, frame presentation and audio channel data. The result covers the synthetic client process tree and media transport. It leaves out production call layout and compositor costs, physical capture and playout, acoustic processing and echo, and deployment conditions.

Build the hardware-enabled `mixed_media_bench.exe` from `native/voice` with `receive-test,windows-mf-video` and run the benchmark on an idle Windows host.

```powershell
$env:VR_VOICE_TEST_LIVEKIT = 'C:/path/to/livekit-server.exe'
$env:VR_BENCH_NATIVE_MIXED = 'C:/path/to/mixed_media_bench.exe'
$env:VR_VOICE_TEST_WEB = (Resolve-Path ../VoiceRoom).Path
node scripts/bench/compare-single-owner-mixed.js .omx/single-owner-mixed-five-blocks 5 30
```

The driver checks the SFU version and reads back both participant inventories, the publishing permissions and the layer advertisements. `qualification.json` records actual decoded dimensions, codec and FPS in each direction, bidirectional microphone and screen audio, active outbound layers and native encoder evidence. `comparison.json` includes the CPU and private-memory statistics from the Windows job and the media-match result. `gpu.json` records NVIDIA encoder sessions with process IDs. The CLI buffers its output, so the report counts distinct sessions observed for the measured process. GPU utilization, decode load, power and simultaneous session counts remain unmeasured.

### Stereo routing pilot

Four 4-second pilot windows exercised the stereo screen-audio profile. Both clients and the independent Chromium peer received the expected 320×180 camera and 960×540 screen layers. The independent Chromium peer presented both received H.264 videos. The Rust client decoded distinct stereo from Chromium. Rust's outbound screen audio reached Chromium as mono. The SFU advertised stereo for Chromium's screen track and mono for Rust's. The peer also decoded the camera at 21.67 fps from Chromium and 24.08 fps from Rust in this short run. The controller used automatic canvas capture with an independent timer in the pilot. The follow-up uses an explicit canvas capture request per generated frame. Pilot media and resource counters are retained in `.omx/single-owner-mixed-pilot01`. Differences in audio channels and camera frame rate failed the media-match gates.

For matched mono screen audio, set `VR_BENCH_MONO_SCREEN=1` for the whole run. Both senders use the same sum of the two screen-audio tones at half amplitude each. The native helper must support the `stereoScreenAudio` configuration field. Both profiles use 48 kHz audio, a 64 kbit/s Opus microphone ceiling and a 192 kbit/s Opus screen-audio ceiling.

The mono pilot in `.omx/single-owner-mixed-pilot02` passed all media gates in four 4-second windows. Both arms used a single peer connection, and both received the two requested H.264 layers. At the measured client, Chromium and Rust decoded camera at 23.89 and 24.06 fps and screen at 29.89 and 30.04 fps. The independent Chromium peer received advancing Opus audio for both sources from both clients. These short windows qualified the fixture for longer resource measurements.

### Five paired mono blocks, 3 December 2026

Twenty 30-second trials completed on the Windows 11 Pro i7-10700K host with an RTX 4070, NVIDIA driver 617.42, Electron 44.7.1, livekit-client 2.25.0 and the pinned LiveKit Server 1.13.11. The run logged 620 job samples across 604.043 client-seconds. All jobs finished with zero active descendants and returned a private-memory measurement at every sample. Native builds and the other media tests were idle during these windows. The host retained background desktop workloads.

| Metric | Chromium | Native H.264 | Median paired change | Paired range |
|---|---:|---:|---:|---:|
| Client median CPU, % of one logical core | 36.49 | 29.78 | −6.73 pp | −14.69 to −5.04 |
| Client p95 CPU, % of one logical core | 47.32 | 44.98 | −2.67 pp | −14.02 to −0.99 |
| Client median private memory, MiB | 365.88 | 565.23 | +201.65 | +188.82 to +209.94 |
| Client p95 private memory, MiB | 373.27 | 565.83 | +196.54 | +182.75 to +202.98 |
| SFU average CPU, % of one logical core | 6.97 | 6.62 | −0.35 pp | −1.78 to +0.84 |
| SFU end-of-window RSS, MiB | 132.69 | 132.64 | +0.39 | −0.04 to +2.86 |
| SFU incoming media, kbit/s | 1,186.28 | 1,370.39 | +205.94 | +90.11 to +319.51 |
| SFU outgoing media, kbit/s | 1,105.71 | 1,238.60 | +132.89 | +112.02 to +164.69 |

Arm values are the medians of the five block averages. Paired values come from differences within the blocks. Rust used less CPU and more private memory in every block. The median relative changes were −18.4% CPU and +54.6% private memory. Server CPU moved in both directions. The resource figures cover Windows process CPU and private commit. System-wide GPU load and graphics memory require separate instrumentation.

Both peers advertised the same H.264 layer inventory and both clients used one peer connection. Across all 20 windows, the active outbound layers were 320×180 camera and 960×540 screen. Both ends decoded the same dimensions, with median decoded FPS of about 24 and 30 in both arms. The independent Chromium peer presented camera at 23.84/23.96 fps and screen at 29.98/28.96 fps from Chromium/Rust. Each source advanced with sampled gaps below 0.55 s. Both receivers decoded over 1.44 million samples of Opus microphone and screen audio per window. Every native run advanced both outbound PCM sources, reported Media Foundation H.264 encoding through NVIDIA, reported DXVA video decoding and had H.264 encode sessions associated with its PID. Chromium exposed no explicit encoder implementation and the NVIDIA sampler observed no H.264 encoder session associated with the measured Chromium process trees.

Both arms requested mono screen audio and the SFU advertised mono in every trial. The native sink read one channel. The measured Chromium clients detected no independent channels. In six windows, a probe on the independent Chromium peer flagged one differing pair of analyser reads out of 60. The two analysers read audio buffers separately. The original qualification report retains those six warnings and marks the full media gate as failed. All other gates passed. Blocks 2 and 5 passed every gate in all eight windows. Their two CPU differences were −5.04 and −6.16 pp, and their memory differences were +188.82 and +194.81 MiB. The resource table covers all five measured blocks.

A follow-up AudioWorklet evaluates both channels from the same render quantum. The mono diagnostic under `.omx/single-owner-mixed-mono-probe02` passed all four windows with signal in both directions and zero distinct channel blocks. The stereo control under `.omx/single-owner-mixed-stereo-probe02` registered distinct channels for Chromium's screen publications and for Chromium-to-Rust screen audio. It again observed zero distinct channel blocks for Rust-to-Chromium screen audio. The diagnostic supports a probe artifact in the long mono run. The long run retains its original qualification and resource measurements.

A separate full-duration confirmation block used the synchronous channel probe and the frozen native executable. All four 30-second trials passed all media gates, and all memory samples were collected. Chromium and Rust averaged 36.15% and 25.54% of one logical core and 363.70 and 570.26 MiB of private memory respectively. The original five-block estimates above exclude this repeat. [Confirmation and measurements](../.omx/single-owner-mixed-mono-abba-confirm/comparison.json)

Median active camera bitrate was 148.65 kbit/s in Chromium and 147.80 kbit/s in Rust. Median screen bitrate was 55.59 and 207.75 kbit/s respectively. These are client RTP byte rates for this synthetic scene. The differences in encoder behavior and source conversion leave visual fidelity and bandwidth parity unverified. The mix also lacks stereo screen audio, physical capture and playout, and production video composition.

The original job logs, SFU boundaries, frozen renderer and input hashes are under `.omx/single-owner-mixed-abba01`. Start with `comparison.json` for the resource figures and `qualification.json` for the media gates. The archived driver, Electron job fixture and sampler source in `inputs/` match their hashes in the original manifest. The frozen native executable is under `.omx/single-owner-mixed-inputs`.

### Where to optimize the existing clients

For a single camera, the follow-up fixture fed matching synthetic camera captures through real Electron publishing paths. The Rust arm used the production raw-frame adapter, IPC framing and helper. Chromium published using LiveKit JS OpenH264. With a full-size subscriber both delivered approximately 20 fps at 960×540. In the clean short-stage pair, the Chromium and Rust publisher trees respectively used 228 and 486 MiB of private commit. Restoring a full-size picture after resubscription took 72 and 815 ms. These measurements include different synthetic microphone implementations and local fixture admission. The earlier fully mixed benchmark generated frames inside Rust and bypassed capture IPC. A separate screen-only publisher measurement is still needed. [Publisher comparison and limits](../.omx/one-camera-entry/REPORT.md)

The NVIDIA driver reported three open H.264 sessions for the Rust camera, one per simulcast resolution. Five-second stage samples initially reported positive average FPS for all three even when no viewer subscribed to video. The SFU waits before lowering the requested quality. In a follow-up that allowed 42 seconds to settle before each five-second idle or thumbnail sample, all three sessions remained allocated, but zero reported positive FPS with no viewer or after unsubscribe and only the 320×180 session did for the thumbnail. Native private commit was 486 MiB with no viewer and 467 MiB after unsubscribe. This baseline copies raw camera frames through Electron while the publication is open, including periods with zero remote demand. The live-session count alone cannot attribute the private commit to NVIDIA or establish how many frames were encoded. [Longer-settle fixture](../.omx/one-camera-entry/run-xPrB9k/settle.json) · [SFU initial quality timer](https://github.com/livekit/livekit/blob/v1.13.11/pkg/rtc/dynacast/dynacastqualityvideo.go#L184-L239) · [Pinned WebRTC adapter](https://github.com/webrtc-sdk/webrtc/blob/a545de4/media/engine/simulcast_encoder_adapter.cc#L445-L487)

Removing the idle camera publication entirely cut publisher-tree private commit by 65–73 MiB in two within-call comparisons. The same microphone stayed published. In both runs the driver reported three idle sessions 10–15 seconds after removal and six sessions after republishing, three of them active. The first full-size frame arrived 798–802 ms after the restart command. This experiment used a retained synthetic capture. These results rule out using the current remove/add sequence as a reliable way to return encoder capacity during short idle periods. [Release experiment](../.omx/idle-camera-release/REPORT.md)

The experimental owner exposes the camera sender's per-layer activity. When all three layers explicitly report inactive, the renderer keeps the publication and skips camera readback and IPC. Two paired runs reversed the order on an RTX 4070 with a synthetic camera and microphone on LiveKit 1.13.11. The first implementation checked activity once per second while sending and every 100 ms while paused. Across the four settled five-second idle windows, the baseline copied 116–117 frames per window and sent 160–162 MB of local frame payload. The updated path copied and sent zero. Publisher-tree private commit fell by 39–68 MiB and CPU fell by 0.03–0.17 logical cores. Helper commit varied by less than 2 MiB in those windows. The first full-size frame after resubscribing took 668 → 760 ms in one pair and 883 → 809 ms in the other, on the same publication. Both modes delivered about 20 decoded fps while subscribed and continuous Opus throughout. The measurements cover the local publisher processes. [Both pairs](../.omx/idle-camera-demand/paired-results.jsonl)

With one viewer continuously receiving the 960×540 camera, a separate ABBA block sampled each arm for 20 seconds after a 12-second warmup. Checking every second used 0.44 and 0.47 logical cores against controls of 0.37 and 0.43 respectively. The current renderer checks every five seconds while sending and still checks every 100 ms while paused. In a second block with the opposite order, the two differences from their adjacent controls were +0.033 and +0.008 cores. The viewer decoded 19.4–20.0 fps across that block. The longer interval delays recognition of newly idle layers by up to one polling interval. These short blocks showed a small active CPU cost on this host. Longer runs on other devices would be needed to estimate its typical size. [One-second interval](../.omx/idle-camera-demand/run-Pjqgr7/summary.jsonl) · [Five-second interval](../.omx/idle-camera-demand/run-rEULuC/summary.jsonl) The final five-stage run with that interval again transferred zero idle frames. Full-size video returned 933 ms after resubscribing. The earlier thumbnail-to-full layer change took 2.34 seconds in this run. Opus advanced throughout. [Final five-stage run](../.omx/idle-camera-demand/run-wSQYB4/summary.jsonl)

The regular call engine uses manual subscriptions with Dynacast. The focused camera requests the high layer. A screen on stage requests high, a preview requests low, and an unopened screen has no subscription. Minimizing the window stops incoming video forwarding while voice continues. In the updated client, when all registered tiles for a camera have been outside the viewport for 300 ms, the receiver pauses forwarding on the existing subscription. A visible tile re-enables it. Focused cameras, mobile/PiP presentations and unknown visibility retain demand. The application regression covers pause and resume through the normal subscription service. Room-wide bandwidth and CPU savings depend on the layout and number of viewers. [LiveKit subscription controls](https://docs.livekit.io/transport/media/subscribe/)

On loopback LiveKit 1.13.11, production subscription and presentation handlers received real Chromium viewport observations. After the camera scrolled out of view, it disabled forwarding at 302 ms. After allowing 900 ms for packets in flight, inbound video stayed at 23,530 bytes and 33 decoded frames for 1.4 seconds while Opus advanced by 67,680 decoded samples. Scrolling back re-enabled the same publication, SSRC and track; the first frame reached composition after 54 ms. The fixture attached its own video element and wired SDK events directly. [RTP counters and timing](../.omx/offscreen-live-rx/result.json)

On Windows the desktop capture helper can convert the captured GPU texture to NV12, read it back through a staging texture, and deliver it to Chromium. The experimental Rust publisher then copies the browser frame to a CPU buffer, sends packed I420 through Electron main and stdin, and feeds the Media Foundation encoder NV12. One traversal of a full 1080p30 NV12 stream carries 93.3 MB/s locally. The earlier mixed benchmark generated I420 inside Rust and bypassed the Electron input path. Its private-commit and network deltas cannot be attributed to this bridge. [Windows capture](../native/capture/windows/ScreenCursorCapture.cpp) · [Raw frame IPC](../electron/native/voice-raw-video.js) · [Media Foundation encoder](../native/voice/vendor/webrtc-sys/src/mf/h264_encoder_impl.cpp)

The gated product path supports one local native video publication and renders incoming video in Chromium. The resource benchmark instead opens two native encoders and receives two video tracks in the native process. The two workloads require separate process-level measurements before using the benchmark delta as a product forecast. The Windows codec implementation in this checkout incorporates work from [LiveKit Rust SDK PR 1282](https://github.com/livekit/rust-sdks/pull/1282).

For capture optimization, compare the ordinary user entry and its final displayed output on the same continually moving window. Record capture-to-presentation latency, frame gaps, game frame time and private commit alongside RTP bytes. GPU-resident NV12 is a candidate when readback dominates. The pinned Electron exposes shared texture import on Windows and Chromium has a D3D11 encoder input path. An experiment still needs evidence of the selected encoder, texture lifetime, cursor, preview and working fallback. [Electron shared textures](https://www.electronjs.org/docs/latest/api/shared-texture) · [Chromium Media Foundation encoder](https://chromium.googlesource.com/chromium/src/+/main/media/gpu/windows/media_foundation_video_encode_accelerator_win.cc)

For codec tuning, send the same pixel sequence and compare the receiver's image with the source alongside bitrate, keyframe cadence and frame delivery. Use both scrolling text and motion. The existing browser prefers VP9 for detail and H.264 for motion when available, with VP8 compatibility. The native experiment selected H.264. Discord documents driver-specific improvements from tracing keyframe requests and rate changes, including cases where reducing bandwidth pressure initially hurt FPS. [Discord encoder investigation](https://discord.com/blog/from-blocky-to-brilliant-improving-video-quality-on-discord-go-live-on-amd-gpus)

In an isolated NVIDIA driver experiment, a finite group of 300 frames configured before setting the media type changed the actual IDR interval from 60 to 300. For 300 identical-input frames per scene at 960×540 / 30 fps, elementary H.264 fell from 369.23 to 78.62 kbit/s on synthetic text with a moving caret and rose from 189.26 to 229.31 kbit/s on moving tiles. The original and candidate emitted five and one IDRs respectively in each measured interval. The requested 1,500 kbit/s target stayed fixed. The alternate peak-constrained VBR setting read back as CBR on this driver and produced bit-identical output. These results argue against applying either change as a general encoder setting. [Encoder byte and keyframe logs](../.omx/h264-rate-audit)

Eight follow-up loopback runs on LiveKit 1.13.11 exercised both GOP settings and both scenes with the same NVIDIA encoder, a Go RTP publisher and a Chromium viewer. A late viewer presented its first frame 115–326 ms after starting to connect. Each trial dropped packets for twelve consecutive frames before the SFU. After the browser explicitly requested a keyframe (PLI), the first recovered image appeared in 70–91 ms, or 482–495 ms from the start of the loss. Pixel IDs and RTP timestamps confirmed both keyframe anchors in all eight runs. Automatic loss recovery and capture-to-display latency from a real desktop were outside this fixture. [Recovery results](../.omx/text-sfu-recovery/qualification.md)

The same byte-identical input exposed a quality difference. On moving tiles, Electron OpenH264 delivered 60.95 kbit/s of elementary H.264 at 56.76 dB luma PSNR. The original NVIDIA MF path delivered 189.26 kbit/s at 69.14 dB. On text the corresponding numbers were 12.52 kbit/s at 42.62 dB and 369.23 kbit/s at 53.02 dB. With the 300-frame GOP the NVIDIA results were 65.48 dB on tiles and 53.18 dB on text. Forcing an 80 kbit/s target in the original encoder reduced text PSNR to 22.70 dB. PSNR here measures luma error over the 300 aligned offline-decoded frames. The live Chromium receiver decoded the text at 30 fps and the tiles at 26.70 fps during the measured windows. The standalone driver experiment covers elementary video, while the original loopback call supplies the native RTP comparison. [Moving tiles](../.omx/h264-rate-audit/quality-tiles.txt) · [Text and caret](../.omx/h264-rate-audit/quality-text.txt) · [Chromium RTP](../.omx/h264-rate-audit/browser-rtp.txt)

**Memory attribution.** On the same frozen binaries, 32 short runs covered eight workloads in paired order. Private commit for Chromium / Rust plus Electron was 213.04 / 186.32 MiB for incoming audio, 257.78 / 313.40 MiB for four incoming tracks, 316.55 / 473.20 MiB for four outgoing tracks, and 372.10 / 561.51 MiB for duplex. Adding the entire send workload to an active receiver widened the gap by 133.79 MiB. This includes the fixture sources, audio, WebRTC and encoder resources. The measurements do not identify individual allocations. Each workload used fresh processes and four-second sampling windows. [Workload and process breakdown](../.omx/memory-private-commit/REPORT.md)

**Renderer frame copy.** For NV12 input, the raw publisher now writes luma to its final destination during `VideoFrame.copyTo`, compacts U in place and retains one V plane as scratch. At 1080p the two live application buffers total 3,628,800 bytes, down from 6,220,800 bytes (2.47 MiB saved). At 720p the saving is 1.10 MiB. Real Electron 44.7.1 `VideoFrame` inputs with a nonzero crop and padded rows produced byte-exact I420 output in both implementations at 540p, 720p and 1080p. Two 1080p timing runs gave median time per frame of 1.83 → 1.61 ms and 2.40 → 2.01 ms. The revised path was faster in all ten 1080p paired blocks. The tests used synthetic CPU-backed frames on a shared host with separate development work. Capture, IPC, encoder time and full-call commit are outside this microbenchmark. [First run](../.omx/frame-copy-comparison/pilot.json) · [Repeat](../.omx/frame-copy-comparison/results.json)

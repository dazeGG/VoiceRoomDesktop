# Windows native voice performance

On the existing LiveKit server, moving the Windows voice-only call to a single Rust client reduced median client CPU by 21.5% and private memory by 37.35 MiB in paired synthetic trials. Keeping Rust voice active while Chromium also handled camera and screen sharing increased client CPU by 25.0% and private memory by 62.94 MiB. The mixed result exceeds the plan's 5% CPU and 10% memory regression budgets for a default rollout. Both comparisons used five blocks of four trials each.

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

### Ordinary mixed echo qualification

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

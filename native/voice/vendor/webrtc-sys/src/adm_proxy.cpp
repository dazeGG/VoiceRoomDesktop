/*
 * Copyright 2026 LiveKit, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include "livekit/adm_proxy.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>

#include "rtc_base/event.h"
#if defined(WEBRTC_WIN)
#include "rnnoise.h"
#endif

#if defined(VOICEROOM_RECEIVE_TEST)
#include <cstdio>
#include <cstdlib>
#include "livekit/voice_test.h"
#endif

#include "api/audio/audio_device.h"
#include "api/audio/create_audio_device_module.h"
#include "api/make_ref_counted.h"
#include "rtc_base/checks.h"
#include "rtc_base/logging.h"

#if defined(__ANDROID__)
#include <jni.h>
#include "sdk/android/native_api/audio_device_module/audio_device_android.h"
#include "sdk/android/native_api/base/init.h"
#endif

namespace livekit_ffi {

namespace {
int64_t SteadyMilliseconds() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

// AudioProcessing::set_stream_delay_ms accepts a combined delay up to 500 ms.
constexpr uint32_t kMaxApmDelayMs = 500;
constexpr int64_t kRenderDelayMaxAgeMs = 100;
constexpr uint64_t kRenderDelayMask = 0xffff;
constexpr int kRenderDelayTimestampShift = 16;

#if defined(VOICEROOM_RECEIVE_TEST)
bool IsVoiceTestOutput(const std::string& guid) {
  return std::getenv("VR_VOICE_TEST_ENDPOINTS") && guid.rfind("test-output:", 0) == 0;
}

void TraceReceiveOutput(const char* action, const std::string& guid) {
  if (std::getenv("VR_VOICE_TEST_ENDPOINTS")) {
    std::fprintf(stderr, "voice-test route %s %s\n", action, guid.c_str());
  }
}
#else
constexpr bool IsVoiceTestOutput(const std::string&) { return false; }
void TraceReceiveOutput(const char*, const std::string&) {}
#endif

}  // namespace

// A candidate runs on its real device clock with silent buffers until the
// previous pull has stopped. There is one active WebRTC transport reader.
class AdmProxy::ReceiveTransport : public webrtc::AudioTransport {
 public:
#if defined(VOICEROOM_RECEIVE_TEST)
  bool stall_virtual_output = false;
#endif
  // Set on the playout transports of an owner process only.
  ReferenceGate* reference_gate = nullptr;
  webrtc::Event first_pull;
  std::atomic<uint64_t> completed_pulls{0};
  std::atomic<int64_t> last_completed_ms{0};

  void Set(webrtc::AudioTransport* transport) {
    transport_.store(transport, std::memory_order_release);
  }

  int32_t NeedMorePlayData(size_t frames, size_t bytes_per_frame, size_t channels,
                           uint32_t rate, void* samples, size_t& samples_out,
                           int64_t* elapsed, int64_t* ntp) override {
    if (auto* transport = transport_.load(std::memory_order_acquire)) {
#if defined(VOICEROOM_RECEIVE_TEST)
      // Emulate a virtual output whose driver stops pulling real audio after
      // qualification. Its endpoint remains listed and the publisher stays live.
      if (stall_virtual_output && completed_pulls.load(std::memory_order_relaxed) >= 200) {
        std::memset(samples, 0, frames * bytes_per_frame);
        samples_out = frames * channels;
        *elapsed = *ntp = -1;
        return 0;
      }
#endif
      int32_t result = 0;
      if (!reference_gate || reference_gate->Feed()) {
        result = transport->NeedMorePlayData(
            frames, bytes_per_frame, channels, rate, samples, samples_out, elapsed, ntp);
      } else {
        // The same mix, without APM's reverse stream.
        transport->PullRenderData(static_cast<int>(bytes_per_frame / channels * 8), rate,
                                  channels, frames, samples, elapsed, ntp);
        samples_out = frames * channels;
#if defined(VOICEROOM_RECEIVE_TEST)
        const int16_t unused[kVoiceTestFrame] = {};
        VoiceTestDump('g', 0, 0, unused);
#endif
      }
      if (result == 0 && samples_out > 0) {
        last_completed_ms.store(SteadyMilliseconds(), std::memory_order_relaxed);
        completed_pulls.fetch_add(1, std::memory_order_release);
      }
      return result;
    }
    first_pull.Set();
    std::memset(samples, 0, frames * bytes_per_frame);
    samples_out = frames * channels;
    *elapsed = *ntp = -1;
    return 0;
  }

  int32_t RecordedDataIsAvailable(const void*, size_t, size_t, size_t, uint32_t,
                                  uint32_t, int32_t, uint32_t, bool,
                                  uint32_t&) override {
    return -1;
  }

  void PullRenderData(int bits, int rate, size_t channels, size_t frames,
                      void* data, int64_t* elapsed, int64_t* ntp) override {
    size_t samples_out = 0;
    NeedMorePlayData(frames, channels * bits / 8, channels, rate, data,
                     samples_out, elapsed, ntp);
  }

 private:
  std::atomic<webrtc::AudioTransport*> transport_{nullptr};
};


// Device recording is explicitly owned by one granted microphone. Track
// progress at the input boundary: silence and DTX still deliver callbacks.
class AdmProxy::OwnerCaptureTransport : public ReceiveTransport {
 public:
  OwnerCaptureTransport(webrtc::AudioTransport* transport,
                        const std::atomic<uint64_t>& render_delay_receipt,
                        ReferenceGate& gate)
      : target_(transport), render_delay_receipt_(render_delay_receipt),
        gate_(gate), last_input_ms_(SteadyMilliseconds()) {}
#if defined(VOICEROOM_RECEIVE_TEST)
  std::atomic<int> last_forwarded_delay_ms{-1};
  // A virtual microphone that records but never delivers a callback.
  bool dead_virtual_input = false;
#endif
  bool Healthy() const {
    return SteadyMilliseconds() - last_input_ms_.load(std::memory_order_relaxed) < 3000;
  }
  int32_t RecordedDataIsAvailable(const void* data, size_t frames, size_t width,
                                  size_t channels, uint32_t rate, uint32_t delay,
                                  int32_t drift, uint32_t level, bool key,
                                  uint32_t& new_level) override {
    return RecordedDataIsAvailable(data, frames, width, channels, rate, delay,
                                   drift, level, key, new_level, std::nullopt);
  }
  int32_t RecordedDataIsAvailable(
      const void* data, size_t frames, size_t width, size_t channels,
      uint32_t rate, uint32_t delay, int32_t drift, uint32_t level, bool key,
      uint32_t& new_level, std::optional<int64_t> capture_time_ns) override {
#if defined(VOICEROOM_RECEIVE_TEST)
    if (dead_virtual_input) return 0;
#endif
    if (frames > 0 && !gate_.Deliver()) {
      last_input_ms_.store(SteadyMilliseconds(), std::memory_order_relaxed);
#if defined(VOICEROOM_RECEIVE_TEST)
      const int16_t unused[kVoiceTestFrame] = {};
      VoiceTestDump('x', 0, 0, unused);
#endif
      return 0;
    }
    const uint64_t receipt = render_delay_receipt_.load(std::memory_order_acquire);
    const int64_t now_ms = SteadyMilliseconds();
    const auto age_ms = now_ms - static_cast<int64_t>(receipt >> kRenderDelayTimestampShift);
    const uint32_t render_delay = receipt && age_ms >= 0 && age_ms <= kRenderDelayMaxAgeMs
        ? static_cast<uint32_t>(receipt & kRenderDelayMask) : 0;
    const uint32_t total_delay = std::min(delay, kMaxApmDelayMs - render_delay) + render_delay;
    const int32_t result = target_->RecordedDataIsAvailable(
        data, frames, width, channels, rate, total_delay, drift, level, key,
        new_level, capture_time_ns);
    if (result == 0 && frames > 0) last_input_ms_.store(now_ms, std::memory_order_relaxed);
#if defined(VOICEROOM_RECEIVE_TEST)
    if (result == 0 && frames > 0) {
      last_forwarded_delay_ms.store(static_cast<int>(total_delay), std::memory_order_relaxed);
    }
#endif
    return result;
  }

 private:
  // RegisterAudioCallback stops and destroys the capture ADM before a transport
  // replacement, so its pointer is stable for the lifetime of these callbacks.
  webrtc::AudioTransport* const target_;
  const std::atomic<uint64_t>& render_delay_receipt_;
  ReferenceGate& gate_;
  std::atomic<int64_t> last_input_ms_;
};

AdmProxy::AdmProxy(const webrtc::Environment& env, webrtc::Thread* worker_thread)
    : env_(env),
      worker_thread_(worker_thread) {
  RTC_DCHECK(worker_thread_);
  // The proxy must be constructed on the worker thread so the synthetic ADM
  // created below binds to it.
  RTC_DCHECK_RUN_ON(worker_thread_);

  // Create the synthetic ADM for synthetic mode. SyntheticAudioDevice pumps
  // the WebRTC audio pipeline without platform audio, allowing FFI callbacks
  // to receive decoded remote audio.
  synthetic_adm_ = webrtc::make_ref_counted<SyntheticAudioDevice>(env_);
  if (synthetic_adm_->Init() != 0) {
    RTC_LOG(LS_ERROR) << "AdmProxy: Failed to initialize synthetic ADM";
  }

  // The Platform ADM is created lazily in EnsurePlatformAdmCreated() on the
  // first AcquirePlatformAdm() call. Applications that never use PlatformAudio
  // never construct the platform ADM at all, so factory creation has no audio
  // side effects beyond the synthetic ADM. On Android laziness is also a hard
  // requirement: CreateAndroidAudioDeviceModule needs JNI (the application
  // context) which may not be initialized when this constructor runs.
  // State that WebRTC or the application configures before the first acquire
  // (audio transport, device selection, channel config) is cached below and
  // replayed onto the fresh ADM.
}

AdmProxy::~AdmProxy() {
  RTC_LOG(LS_VERBOSE) << "AdmProxy::~AdmProxy()";

  // The last reference may be dropped on any thread. Tear down on the worker
  // so the sub ADMs are terminated and destroyed on their owning thread.
  RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    StopOwnerRenderDelaySampling();
    if (owner_input_) {
      owner_input_->StopRecording();
      owner_input_->Terminate();
      owner_input_ = nullptr;
    }
    if (synthetic_adm_) {
      synthetic_adm_->Terminate();
      synthetic_adm_ = nullptr;
    }
    if (platform_adm_) {
      platform_adm_->Terminate();
      platform_adm_ = nullptr;
    }
  });
}

// =============================================================================
// Helper Methods (worker thread only)
// =============================================================================

bool AdmProxy::IsPlatformPlayoutActive() const {
  // Platform playout is active when: ref_count > 0 AND playout explicitly enabled.
  // Otherwise, synthetic mode handles playout via the internal pumping task.
  return platform_adm_ && platform_adm_ref_count_ > 0 && playout_enabled_;
}

webrtc::AudioDeviceModule* AdmProxy::RecordingAdm() const {
  // Recording only available through platform ADM when enabled.
  // Synthetic mode doesn't support recording (no microphone).
  if (platform_adm_ && platform_adm_ref_count_ > 0 && recording_enabled_) {
    return platform_adm_.get();
  }
  return nullptr;
}

// =============================================================================
// Platform ADM Lifecycle Management
// =============================================================================

bool AdmProxy::EnsurePlatformAdmCreated() {
  if (platform_adm_) {
    return true;  // Already created
  }

  // This runs on the worker thread (see the RTC_RUN_ON annotation), so the
  // fresh ADM binds its sequence checker to the worker thread, exactly as an
  // eagerly constructed one would.
#if defined(__ANDROID__)
  // Use CreateAndroidAudioDeviceModule which properly uses GetAppContext()
  // to get the application context set via ContextUtils.initialize().
  platform_adm_ = webrtc::CreateAndroidAudioDeviceModule(
      env_, webrtc::AudioDeviceModule::kPlatformDefaultAudio);

  if (!platform_adm_) {
    RTC_LOG(LS_ERROR) << "AdmProxy: CreateAndroidAudioDeviceModule returned nullptr. "
                      << "Ensure ContextUtils.initialize() was called.";
    return false;
  }
#else
#if defined(VOICEROOM_RECEIVE_TEST)
  if (std::getenv("VR_VOICE_TEST_VIRTUAL_OUTPUTS")) {
    platform_adm_ = webrtc::make_ref_counted<SyntheticAudioDevice>(env_);
  } else
#endif
  platform_adm_ = webrtc::CreateAudioDeviceModule(
      env_, webrtc::AudioDeviceModule::kPlatformDefaultAudio);

  if (!platform_adm_) {
    RTC_LOG(LS_ERROR) << "AdmProxy: CreateAudioDeviceModule returned nullptr";
    return false;
  }
#endif

  int32_t init_result = platform_adm_->Init();
  if (init_result != 0) {
    RTC_LOG(LS_ERROR) << "AdmProxy: Platform ADM Init() failed with error=" << init_result;
    platform_adm_ = nullptr;
    return false;
  }

  // WebRTC registered its audio transport before the ADM existed,
  // pass it along so recorded audio actually reaches the pipeline
  if (audio_transport_) {
    platform_adm_->RegisterAudioCallback(audio_transport_);
  }

  // Re-apply any device selection made before the ADM existed
  if (selected_playout_device_.has_value()) {
    if (auto* index = std::get_if<uint16_t>(&*selected_playout_device_)) {
      platform_adm_->SetPlayoutDevice(*index);
    } else {
      platform_adm_->SetPlayoutDevice(
          std::get<WindowsDeviceType>(*selected_playout_device_));
    }
  }
  if (selected_recording_device_.has_value()) {
    if (auto* index = std::get_if<uint16_t>(&*selected_recording_device_)) {
      platform_adm_->SetRecordingDevice(*index);
    } else {
      platform_adm_->SetRecordingDevice(
          std::get<WindowsDeviceType>(*selected_recording_device_));
    }
  }

  // Re-register an observer set before the ADM existed
  if (audio_observer_) {
    platform_adm_->SetObserver(audio_observer_);
  }

  // Re-apply the channel configuration the voice engine requested at factory
  // init, before the ADM existed
  if (selected_stereo_playout_.has_value()) {
    platform_adm_->SetStereoPlayout(*selected_stereo_playout_);
  }
  if (selected_stereo_recording_.has_value()) {
    platform_adm_->SetStereoRecording(*selected_stereo_recording_);
  }

  return true;
}

bool AdmProxy::AcquirePlatformAdm() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);

    // Lazily create the Platform ADM on first acquire. Apps that never use
    // PlatformAudio never construct it.
    if (!EnsurePlatformAdmCreated()) {
      RTC_LOG(LS_ERROR) << "AdmProxy::AcquirePlatformAdm() - Failed to create Platform ADM";
      return false;
    }

    int old_ref_count = platform_adm_ref_count_;
    platform_adm_ref_count_++;

    // If this is the first acquisition and playout/recording is enabled,
    // we may need to switch from synthetic mode to platform ADM
    if (old_ref_count == 0) {
      SwitchPlayoutMode();
      SwitchRecordingAdm();
    }

    return true;
  });
}

void AdmProxy::ReleasePlatformAdm() {
  RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);

    if (platform_adm_ref_count_ <= 0) {
      RTC_LOG(LS_WARNING) << "AdmProxy::ReleasePlatformAdm() called with ref_count="
                          << platform_adm_ref_count_;
      return;
    }

    platform_adm_ref_count_--;

    // If ref_count reaches 0, switch back from platform ADM to synthetic mode
    // Note: We do NOT terminate the Platform ADM - it stays alive until destructor.
    // This avoids iOS KVO race conditions from re-creating the ADM.
    if (platform_adm_ref_count_ == 0) {
      SwitchPlayoutMode();
      SwitchRecordingAdm();
    }
  });
}

int AdmProxy::platform_adm_ref_count() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    return platform_adm_ref_count_;
  });
}

bool AdmProxy::is_platform_adm_active() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    return platform_adm_ != nullptr && platform_adm_ref_count_ > 0;
  });
}

// =============================================================================
// Recording/Playout Control
// =============================================================================

void AdmProxy::set_recording_enabled(bool enabled) {
  RunOnWorker([this, enabled] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (recording_enabled_ == enabled) {
      return;
    }
    recording_enabled_ = enabled;
    if (enabled) StopOwnerRenderDelaySampling();
    SwitchRecordingAdm();
    if (!enabled) StartOwnerRenderDelaySampling();
  });
}

bool AdmProxy::recording_enabled() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    return recording_enabled_;
  });
}

void AdmProxy::set_playout_enabled(bool enabled) {
  RunOnWorker([this, enabled] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (playout_enabled_ == enabled) {
      return;
    }
    playout_enabled_ = enabled;
    SwitchPlayoutMode();
    if (!enabled) TraceReceiveOutput("stopped", "");
  });
}

uint64_t AdmProxy::ReceiveOutputPulls(int64_t& last_pull_age_ms) const {
  return RunOnWorker([&]() -> uint64_t {
    RTC_DCHECK_RUN_ON(worker_thread_);
    last_pull_age_ms = -1;
    if (!receive_transport_ || !IsPlatformPlayoutActive()) return 0;
    const auto count = receive_transport_->completed_pulls.load(std::memory_order_acquire);
    if (count > 0) {
      const auto last = receive_transport_->last_completed_ms.load(std::memory_order_relaxed);
      last_pull_age_ms = SteadyMilliseconds() - last;
    }
    return count;
  });
}

bool AdmProxy::OwnerInputHealthy() const {
  return RunOnWorker([&] {
    return owner_input_ && owner_input_->Recording() && input_transport_ && input_transport_->Healthy();
  });
}

bool AdmProxy::SetOwnerInput(bool enabled, const std::string& guid) {
#if defined(WEBRTC_WIN)
  return RunOnWorker([&] {
    StopOwnerRenderDelaySampling();
    if (owner_input_) {
      const bool stopped = owner_input_->StopRecording() == 0;
      // Stays closed until a device delivers, through a slow or failed open.
      if (stopped) reference_gate->Close();
      TraceReceiveOutput("input-closed", "");
      const bool terminated = owner_input_->Terminate() == 0;
      owner_input_ = nullptr;
      if (!stopped || !terminated) return false;
    }
    std::shared_ptr<DenoiseState> denoiser;
    std::atomic_store(&owner_processing->denoiser, denoiser);
    if (!enabled) return true;
    if (owner_processing->noise_mode.load() == 2) {
      denoiser.reset(rnnoise_create(nullptr), rnnoise_destroy);
      if (!denoiser) return false;
    }
    if (!platform_adm_ref_count_ || recording_enabled_ || !audio_transport_) return false;
    webrtc::scoped_refptr<webrtc::AudioDeviceModule> candidate;
    bool use_fixture = false;
#if defined(VOICEROOM_RECEIVE_TEST)
    if (std::getenv("VR_VOICE_TEST_VIRTUAL_OUTPUTS")) {
      // An isolated test must never open hardware, even for an unknown GUID.
      if (guid != "test-input:tone" && guid != "test-input:noise" && guid != "test-input:echo" &&
          guid != "test-input:echo2" && guid != "test-input:dead") {
        return false;
      }
      use_fixture = true;
      auto fixture = webrtc::make_ref_counted<SyntheticAudioDevice>(env_);
      if (guid == "test-input:noise") fixture->UseTestNoise();
      if (guid == "test-input:echo" || guid == "test-input:echo2") fixture->UseTestEchoInput();
      candidate = std::move(fixture);
    }
#endif
    if (!candidate) candidate = webrtc::CreateAudioDeviceModule(
        env_, webrtc::AudioDeviceModule::kPlatformDefaultAudio);
    if (!candidate || candidate->Init() != 0) return false;
#if defined(VOICEROOM_RECEIVE_TEST)
    // Opening a real microphone blocks this thread while playout goes on.
    if (const char* open_ms = std::getenv("VR_VOICE_TEST_INPUT_OPEN_MS"); use_fixture && open_ms) {
      webrtc::Thread::SleepMs(std::atoi(open_ms));
    }
#endif

    bool selected = use_fixture;
    if (!selected && guid.empty()) {
      selected = candidate->SetRecordingDevice(
          webrtc::AudioDeviceModule::kDefaultCommunicationDevice) == 0;
    } else if (!selected) {
      const int16_t count = candidate->RecordingDevices();
      for (int16_t i = 0; i < count; ++i) {
        char name[webrtc::kAdmMaxDeviceNameSize] = {};
        char id[webrtc::kAdmMaxGuidSize] = {};
        if (candidate->RecordingDeviceName(i, name, id) == 0 && guid == id) {
          selected = candidate->SetRecordingDevice(i) == 0;
          break;
        }
      }
    }
    std::atomic_store(&owner_processing->denoiser, std::move(denoiser));
    owner_processing->input_generation.fetch_add(1, std::memory_order_release);
    auto capture = std::make_unique<OwnerCaptureTransport>(
        audio_transport_, owner_render_delay_receipt_, *reference_gate);
#if defined(VOICEROOM_RECEIVE_TEST)
    capture->dead_virtual_input = use_fixture && guid == "test-input:dead";
#endif
    if (!selected || candidate->RegisterAudioCallback(capture.get()) != 0 ||
        candidate->InitRecording() != 0 || candidate->StartRecording() != 0 ||
        !candidate->Recording()) {
      candidate->StopRecording();
      candidate->Terminate();
      return false;
    }
    TraceReceiveOutput("input-opened", guid);
    input_transport_ = std::move(capture);
    owner_input_ = std::move(candidate);
    StartOwnerRenderDelaySampling();
    return true;
  });
#else
  return !enabled;
#endif
}

bool AdmProxy::SwitchReceiveOutput(const std::string& guid) {
#if defined(WEBRTC_WIN)
  return RunOnWorker([&] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (!platform_adm_ || platform_adm_ref_count_ == 0 || recording_enabled_ ||
        recording_) {
      return false;
    }

    auto transport = std::make_unique<ReceiveTransport>();
    if (owner_processing->software_dsp) transport->reference_gate = reference_gate.get();
    const bool virtual_output = IsVoiceTestOutput(guid);
#if defined(VOICEROOM_RECEIVE_TEST)
    transport->stall_virtual_output = virtual_output && guid == "test-output:stalled";
#endif
    webrtc::scoped_refptr<webrtc::AudioDeviceModule> candidate;
    if (virtual_output) {
      auto fixture = webrtc::make_ref_counted<SyntheticAudioDevice>(env_);
#if defined(VOICEROOM_RECEIVE_TEST)
      if (guid == "test-output:echo") fixture->UseTestEchoOutput();
      if (guid == "test-output:no-reinit") fixture->UseTestReinitFailure();
#endif
      candidate = std::move(fixture);
    } else {
      candidate = webrtc::CreateAudioDeviceModule(
          env_, webrtc::AudioDeviceModule::kPlatformDefaultAudio);
    }
    if (!candidate || candidate->Init() != 0) return false;

    // Match the GUID on the candidate itself. Its enumeration can differ from
    // the old ADM after a device change.
    const int16_t count = candidate->PlayoutDevices();
    int16_t index = 0;
    for (; index < count; ++index) {
      char name[webrtc::kAdmMaxDeviceNameSize] = {};
      char id[webrtc::kAdmMaxGuidSize] = {};
      if (candidate->PlayoutDeviceName(index, name, id) == 0 && guid == id) break;
    }

    if ((!virtual_output && (count <= 0 || index == count ||
                             candidate->SetPlayoutDevice(index) != 0)) ||
        candidate->RegisterAudioCallback(transport.get()) != 0) {
      candidate->Terminate();
      return false;
    }
    if (selected_stereo_playout_) {
      candidate->SetStereoPlayout(*selected_stereo_playout_);
    }
    if (candidate->InitPlayout() != 0 ||
        (playing_ && (candidate->StartPlayout() != 0 || !candidate->Playing() ||
                     !transport->first_pull.Wait(webrtc::TimeDelta::Millis(250)))) ||
        (virtual_output && guid == "test-output:failed")) {
      TraceReceiveOutput("failed", guid);
      candidate->StopPlayout();
      candidate->Terminate();
      return false;
    }

    // From this point the candidate is ready. The old ADM still owns the
    // transport until its render thread has stopped.
    StopOwnerRenderDelaySampling();
    platform_adm_->StopPlayout();
    synthetic_adm_->StopPlayout();
    platform_adm_->Terminate();
    platform_adm_ = std::move(candidate);
    receive_transport_ = std::move(transport);
    receive_transport_->Set(audio_transport_);
    selected_playout_device_ = static_cast<uint16_t>(index);
    playout_enabled_ = true;
    StartOwnerRenderDelaySampling();
    TraceReceiveOutput("opened", guid);
    return true;
  });
#else
  return false;
#endif
}

bool AdmProxy::playout_enabled() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    return playout_enabled_;
  });
}

// =============================================================================
// Mode Switching Helpers (worker thread only)
// =============================================================================

void AdmProxy::SwitchPlayoutMode() {
  StopOwnerRenderDelaySampling();
  if (!playing_) return;

  if (IsPlatformPlayoutActive()) {
    // Switch to platform mode - stop synthetic, start platform ADM
    if (synthetic_adm_) {
      synthetic_adm_->StopPlayout();
    }
    if (platform_adm_) {
      platform_adm_->InitPlayout();
      platform_adm_->StartPlayout();
    }
  } else {
    // Switch to synthetic mode - stop platform ADM, start synthetic ADM
    if (platform_adm_) {
      platform_adm_->StopPlayout();
    }
    if (synthetic_adm_) {
      synthetic_adm_->StartPlayout();
    }
  }
  StartOwnerRenderDelaySampling();
}

void AdmProxy::StopOwnerRenderDelaySampling() {
#if defined(WEBRTC_WIN)
  owner_render_delay_receipt_.store(0, std::memory_order_release);
  if (owner_render_delay_task_.Running()) owner_render_delay_task_.Stop();
#endif
}

void AdmProxy::StartOwnerRenderDelaySampling() {
#if defined(WEBRTC_WIN)
  if (!owner_input_ || recording_enabled_ || !playing_ || !IsPlatformPlayoutActive()) return;
  if (owner_render_delay_task_.Running()) return;
  owner_render_first_pull_ = receive_transport_
      ? receive_transport_->completed_pulls.load(std::memory_order_acquire) : 0;
  owner_render_delay_task_ = webrtc::RepeatingTaskHandle::Start(worker_thread_, [this] {
    SampleOwnerRenderDelay();
    return webrtc::TimeDelta::Millis(20);
  });
#endif
}

#if defined(WEBRTC_WIN)
void AdmProxy::SampleOwnerRenderDelay() {
#if defined(VOICEROOM_RECEIVE_TEST)
  if (std::getenv("VR_VOICE_TEST_VIRTUAL_OUTPUTS") &&
      std::getenv("VR_VOICE_TEST_OWNER_RENDER_DELAY")) {
    const int forwarded = input_transport_->last_forwarded_delay_ms.load(std::memory_order_relaxed);
    if (forwarded >= 0 && forwarded != owner_render_reported_delay_ms_) {
      owner_render_reported_delay_ms_ = forwarded;
      std::fprintf(stderr, "voice-test owner-render-delay %d\n", forwarded);
    }
  }
#endif
  const auto now_ms = SteadyMilliseconds();
  const auto pulled_at_ms = receive_transport_
      ? receive_transport_->last_completed_ms.load(std::memory_order_relaxed) : now_ms;
  // A candidate's readiness pull is silent. Wait for a pull from the active
  // transport and expire the receipt if Windows stops pulling real audio.
  if (!platform_adm_->Playing() ||
      (receive_transport_ &&
       (receive_transport_->completed_pulls.load(std::memory_order_acquire) <= owner_render_first_pull_ ||
        now_ms - pulled_at_ms > kRenderDelayMaxAgeMs))) {
    owner_render_delay_receipt_.store(0, std::memory_order_release);
    return;
  }
  uint16_t render_delay_ms = 0;
  // Windows may expose a wrapped signed estimate through this uint16_t API.
  if (platform_adm_->PlayoutDelay(&render_delay_ms) != 0 ||
      render_delay_ms > kMaxApmDelayMs) {
    owner_render_delay_receipt_.store(0, std::memory_order_release);
    return;
  }
  // Timestamp the completed pull (or query start for a directly attached ADM),
  // so slow queries cannot publish stale data as fresh.
  const auto receipt =
      (static_cast<uint64_t>(pulled_at_ms) << kRenderDelayTimestampShift) | render_delay_ms;
  owner_render_delay_receipt_.store(receipt, std::memory_order_release);
}
#endif

void AdmProxy::SwitchRecordingAdm() {
  if (!recording_) return;

  // Stop platform ADM recording (only one that supports recording)
  if (platform_adm_) platform_adm_->StopRecording();

  // Start if new ADM supports recording
  auto* adm = RecordingAdm();
  if (adm) {
    adm->InitRecording();
    adm->StartRecording();
  } else {
    recording_ = false;
  }
}

// =============================================================================
// AudioDeviceModule Interface Implementation
// =============================================================================

int32_t AdmProxy::ActiveAudioLayer(AudioLayer* audioLayer) const {
  return RunOnWorker([this, audioLayer] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->ActiveAudioLayer(audioLayer);
    }
    *audioLayer = AudioLayer::kDummyAudio;
    return 0;
  });
}

int32_t AdmProxy::RegisterAudioCallback(webrtc::AudioTransport* transport) {
  return RunOnWorker([this, transport] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (owner_input_ && transport != audio_transport_) {
      StopOwnerRenderDelaySampling();
      owner_input_->StopRecording();
      reference_gate->Close();
      owner_input_->Terminate();
      owner_input_ = nullptr;
    }
    audio_transport_ = transport;

    // Register with both ADMs so they're ready when we switch modes
    if (synthetic_adm_) {
      // Deafened playout gives APM its reference through this device.
      if (owner_processing->software_dsp) {
        if (!synthetic_transport_) {
          synthetic_transport_ = std::make_unique<ReceiveTransport>();
          synthetic_transport_->reference_gate = reference_gate.get();
        }
        synthetic_transport_->Set(transport);
        synthetic_adm_->RegisterAudioCallback(synthetic_transport_.get());
      } else {
        synthetic_adm_->RegisterAudioCallback(transport);
      }
    }
    if (receive_transport_) {
      receive_transport_->Set(transport);
    } else if (platform_adm_) {
      platform_adm_->RegisterAudioCallback(transport);
    }
    return 0;
  });
}

int32_t AdmProxy::Init() {
  // Init is a no-op - the sub ADMs are initialized at creation time
  return 0;
}

int32_t AdmProxy::Terminate() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    StopOwnerRenderDelaySampling();
    int32_t result = 0;
    if (synthetic_adm_) {
      result = synthetic_adm_->Terminate();
    }
    if (platform_adm_) {
      int32_t platform_result = platform_adm_->Terminate();
      if (result == 0) result = platform_result;
    }
    return result;
  });
}

bool AdmProxy::Initialized() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    // We're initialized if at least one ADM is initialized
    bool synthetic_init = synthetic_adm_ && synthetic_adm_->Initialized();
    bool platform_init = platform_adm_ && platform_adm_->Initialized();
    return synthetic_init || platform_init;
  });
}

int16_t AdmProxy::PlayoutDevices() {
  // In synthetic mode, there are no platform devices
  return WithPlatformAdm<int16_t>(0, [](webrtc::AudioDeviceModule& adm) {
    return adm.PlayoutDevices();
  });
}

int16_t AdmProxy::RecordingDevices() {
  // In synthetic mode, there are no platform devices
  return WithPlatformAdm<int16_t>(0, [](webrtc::AudioDeviceModule& adm) {
    return adm.RecordingDevices();
  });
}

int32_t AdmProxy::PlayoutDeviceName(uint16_t index,
                                    char name[webrtc::kAdmMaxDeviceNameSize],
                                    char guid[webrtc::kAdmMaxGuidSize]) {
  return WithPlatformAdm<int32_t>(-1, [&](webrtc::AudioDeviceModule& adm) {
    return adm.PlayoutDeviceName(index, name, guid);
  });
}

int32_t AdmProxy::RecordingDeviceName(uint16_t index,
                                      char name[webrtc::kAdmMaxDeviceNameSize],
                                      char guid[webrtc::kAdmMaxGuidSize]) {
  return WithPlatformAdm<int32_t>(-1, [&](webrtc::AudioDeviceModule& adm) {
    return adm.RecordingDeviceName(index, name, guid);
  });
}

int32_t AdmProxy::SetPlayoutDevice(uint16_t index) {
  return RunOnWorker([this, index] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    selected_playout_device_ = DeviceSelection(index);
    if (platform_adm_) {
      const int32_t result = platform_adm_->SetPlayoutDevice(index);
      if (result == 0) {
        StopOwnerRenderDelaySampling();
        StartOwnerRenderDelaySampling();
      }
      return result;
    }
    return 0;
  });
}

int32_t AdmProxy::SetPlayoutDevice(WindowsDeviceType device) {
  return RunOnWorker([this, device] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    selected_playout_device_ = DeviceSelection(device);
    if (platform_adm_) {
      const int32_t result = platform_adm_->SetPlayoutDevice(device);
      if (result == 0) {
        StopOwnerRenderDelaySampling();
        StartOwnerRenderDelaySampling();
      }
      return result;
    }
    return 0;
  });
}

int32_t AdmProxy::SetRecordingDevice(uint16_t index) {
  return RunOnWorker([this, index] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    selected_recording_device_ = DeviceSelection(index);
    if (platform_adm_) {
      return platform_adm_->SetRecordingDevice(index);
    }
    return 0;
  });
}

int32_t AdmProxy::SetRecordingDevice(WindowsDeviceType device) {
  return RunOnWorker([this, device] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    selected_recording_device_ = DeviceSelection(device);
    if (platform_adm_) {
      return platform_adm_->SetRecordingDevice(device);
    }
    return 0;
  });
}

int32_t AdmProxy::PlayoutIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->PlayoutIsAvailable(available);
    }
    *available = true;  // Synthetic playout is always available
    return 0;
  });
}

int32_t AdmProxy::InitPlayout() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (IsPlatformPlayoutActive()) {
      return platform_adm_->InitPlayout();
    }
    // Synthetic mode
    if (synthetic_adm_) {
      return synthetic_adm_->InitPlayout();
    }
    return -1;
  });
}

bool AdmProxy::PlayoutIsInitialized() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (IsPlatformPlayoutActive()) {
      return platform_adm_->PlayoutIsInitialized();
    }
    // Synthetic mode
    return synthetic_adm_ && synthetic_adm_->PlayoutIsInitialized();
  });
}

int32_t AdmProxy::RecordingIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->RecordingIsAvailable(available);
    }
    *available = false;  // Recording not available in synthetic mode
    return 0;
  });
}

int32_t AdmProxy::InitRecording() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    auto* adm = RecordingAdm();
    if (!adm) {
      // Recording not available (no platform ADM or recording disabled)
      // Return success to avoid breaking WebRTC's initialization flow
      return 0;
    }
    return adm->InitRecording();
  });
}

bool AdmProxy::RecordingIsInitialized() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    auto* adm = RecordingAdm();
    if (adm) {
      return adm->RecordingIsInitialized();
    }
    return false;  // Recording not available
  });
}

int32_t AdmProxy::StartPlayout() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    playing_ = true;

    if (IsPlatformPlayoutActive()) {
      const int32_t result = platform_adm_->StartPlayout();
      if (result == 0) StartOwnerRenderDelaySampling();
      return result;
    }
    // Synthetic mode
    if (synthetic_adm_) {
      return synthetic_adm_->StartPlayout();
    }
    return -1;
  });
}

int32_t AdmProxy::StopPlayout() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    playing_ = false;
    StopOwnerRenderDelaySampling();

    // Stop both ADMs
    if (synthetic_adm_) {
      synthetic_adm_->StopPlayout();
    }
    if (platform_adm_) {
      platform_adm_->StopPlayout();
    }
    return 0;
  });
}

bool AdmProxy::PlayoutStarted() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    return playing_;
  });
}

bool AdmProxy::Playing() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (IsPlatformPlayoutActive()) {
      return platform_adm_->Playing();
    }
    return synthetic_adm_ && synthetic_adm_->Playing();
  });
}

int32_t AdmProxy::StartRecording() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    auto* adm = RecordingAdm();
    if (!adm) {
      // Recording not available - return success to avoid breaking WebRTC
      return 0;
    }
    recording_ = true;
    return adm->StartRecording();
  });
}

int32_t AdmProxy::StopRecording() {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    recording_ = false;

    auto* adm = RecordingAdm();
    if (adm) {
      return adm->StopRecording();
    }
    return 0;
  });
}

bool AdmProxy::Recording() const {
  return RunOnWorker([this] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    auto* adm = RecordingAdm();
    if (adm) {
      return adm->Recording();
    }
    return false;
  });
}

int32_t AdmProxy::InitSpeaker() {
  return WithPlatformAdm<int32_t>(0, [](webrtc::AudioDeviceModule& adm) {
    return adm.InitSpeaker();
  });
}

bool AdmProxy::SpeakerIsInitialized() const {
  return WithPlatformAdm<bool>(true, [](webrtc::AudioDeviceModule& adm) {
    return adm.SpeakerIsInitialized();
  });
}

int32_t AdmProxy::InitMicrophone() {
  return WithPlatformAdm<int32_t>(0, [](webrtc::AudioDeviceModule& adm) {
    return adm.InitMicrophone();
  });
}

bool AdmProxy::MicrophoneIsInitialized() const {
  return WithPlatformAdm<bool>(false, [](webrtc::AudioDeviceModule& adm) {
    return adm.MicrophoneIsInitialized();
  });
}

int32_t AdmProxy::SpeakerVolumeIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->SpeakerVolumeIsAvailable(available);
    }
    *available = false;
    return 0;
  });
}

int32_t AdmProxy::SetSpeakerVolume(uint32_t volume) {
  return WithPlatformAdm<int32_t>(-1, [volume](webrtc::AudioDeviceModule& adm) {
    return adm.SetSpeakerVolume(volume);
  });
}

int32_t AdmProxy::SpeakerVolume(uint32_t* volume) const {
  return WithPlatformAdm<int32_t>(-1, [volume](webrtc::AudioDeviceModule& adm) {
    return adm.SpeakerVolume(volume);
  });
}

int32_t AdmProxy::MaxSpeakerVolume(uint32_t* maxVolume) const {
  return WithPlatformAdm<int32_t>(-1, [maxVolume](webrtc::AudioDeviceModule& adm) {
    return adm.MaxSpeakerVolume(maxVolume);
  });
}

int32_t AdmProxy::MinSpeakerVolume(uint32_t* minVolume) const {
  return WithPlatformAdm<int32_t>(-1, [minVolume](webrtc::AudioDeviceModule& adm) {
    return adm.MinSpeakerVolume(minVolume);
  });
}

int32_t AdmProxy::MicrophoneVolumeIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->MicrophoneVolumeIsAvailable(available);
    }
    *available = false;
    return 0;
  });
}

int32_t AdmProxy::SetMicrophoneVolume(uint32_t volume) {
  return WithPlatformAdm<int32_t>(-1, [volume](webrtc::AudioDeviceModule& adm) {
    return adm.SetMicrophoneVolume(volume);
  });
}

int32_t AdmProxy::MicrophoneVolume(uint32_t* volume) const {
  return WithPlatformAdm<int32_t>(-1, [volume](webrtc::AudioDeviceModule& adm) {
    return adm.MicrophoneVolume(volume);
  });
}

int32_t AdmProxy::MaxMicrophoneVolume(uint32_t* maxVolume) const {
  return WithPlatformAdm<int32_t>(-1, [maxVolume](webrtc::AudioDeviceModule& adm) {
    return adm.MaxMicrophoneVolume(maxVolume);
  });
}

int32_t AdmProxy::MinMicrophoneVolume(uint32_t* minVolume) const {
  return WithPlatformAdm<int32_t>(-1, [minVolume](webrtc::AudioDeviceModule& adm) {
    return adm.MinMicrophoneVolume(minVolume);
  });
}

int32_t AdmProxy::SpeakerMuteIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->SpeakerMuteIsAvailable(available);
    }
    *available = false;
    return 0;
  });
}

int32_t AdmProxy::SetSpeakerMute(bool enable) {
  return WithPlatformAdm<int32_t>(-1, [enable](webrtc::AudioDeviceModule& adm) {
    return adm.SetSpeakerMute(enable);
  });
}

int32_t AdmProxy::SpeakerMute(bool* enabled) const {
  return WithPlatformAdm<int32_t>(-1, [enabled](webrtc::AudioDeviceModule& adm) {
    return adm.SpeakerMute(enabled);
  });
}

int32_t AdmProxy::MicrophoneMuteIsAvailable(bool* available) {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->MicrophoneMuteIsAvailable(available);
    }
    *available = false;
    return 0;
  });
}

int32_t AdmProxy::SetMicrophoneMute(bool enable) {
  return WithPlatformAdm<int32_t>(-1, [enable](webrtc::AudioDeviceModule& adm) {
    return adm.SetMicrophoneMute(enable);
  });
}

int32_t AdmProxy::MicrophoneMute(bool* enabled) const {
  return WithPlatformAdm<int32_t>(-1, [enabled](webrtc::AudioDeviceModule& adm) {
    return adm.MicrophoneMute(enabled);
  });
}

int32_t AdmProxy::StereoPlayoutIsAvailable(bool* available) const {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->StereoPlayoutIsAvailable(available);
    }
    *available = true;
    return 0;
  });
}

int32_t AdmProxy::SetStereoPlayout(bool enable) {
  return RunOnWorker([this, enable] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    // Stored so a selection made before the Platform ADM exists can be
    // re-applied once it is created
    selected_stereo_playout_ = enable;
    if (platform_adm_) {
      return platform_adm_->SetStereoPlayout(enable);
    }
    return 0;
  });
}

int32_t AdmProxy::StereoPlayout(bool* enabled) const {
  return RunOnWorker([this, enabled] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->StereoPlayout(enabled);
    }
    // Report a pending pre-acquire configuration, or the default
    *enabled = selected_stereo_playout_.value_or(true);
    return 0;
  });
}

int32_t AdmProxy::StereoRecordingIsAvailable(bool* available) const {
  return RunOnWorker([this, available] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->StereoRecordingIsAvailable(available);
    }
    *available = false;
    return 0;
  });
}

int32_t AdmProxy::SetStereoRecording(bool enable) {
  return RunOnWorker([this, enable] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    // Stored so a selection made before the Platform ADM exists can be
    // re-applied once it is created
    selected_stereo_recording_ = enable;
    if (platform_adm_) {
      return platform_adm_->SetStereoRecording(enable);
    }
    return 0;
  });
}

int32_t AdmProxy::StereoRecording(bool* enabled) const {
  return RunOnWorker([this, enabled] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (platform_adm_) {
      return platform_adm_->StereoRecording(enabled);
    }
    // Report a pending pre-acquire configuration, or the default
    *enabled = selected_stereo_recording_.value_or(false);
    return 0;
  });
}

int32_t AdmProxy::PlayoutDelay(uint16_t* delayMS) const {
  return RunOnWorker([this, delayMS] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    if (IsPlatformPlayoutActive()) {
      return platform_adm_->PlayoutDelay(delayMS);
    }
    if (synthetic_adm_) {
      return synthetic_adm_->PlayoutDelay(delayMS);
    }
    *delayMS = 0;
    return 0;
  });
}

bool AdmProxy::BuiltInAECIsAvailable() const {
  if (owner_processing->software_dsp) return false;
  return WithPlatformAdm<bool>(false, [](webrtc::AudioDeviceModule& adm) {
    return adm.BuiltInAECIsAvailable();
  });
}

bool AdmProxy::BuiltInAGCIsAvailable() const {
  if (owner_processing->software_dsp) return false;
  return WithPlatformAdm<bool>(false, [](webrtc::AudioDeviceModule& adm) {
    return adm.BuiltInAGCIsAvailable();
  });
}

bool AdmProxy::BuiltInNSIsAvailable() const {
  if (owner_processing->software_dsp) return false;
  return WithPlatformAdm<bool>(false, [](webrtc::AudioDeviceModule& adm) {
    return adm.BuiltInNSIsAvailable();
  });
}

int32_t AdmProxy::EnableBuiltInAEC(bool enable) {
  if (owner_processing->software_dsp) return enable ? -1 : 0;
  return WithPlatformAdm<int32_t>(-1, [enable](webrtc::AudioDeviceModule& adm) {
    return adm.EnableBuiltInAEC(enable);
  });
}

int32_t AdmProxy::EnableBuiltInAGC(bool enable) {
  if (owner_processing->software_dsp) return enable ? -1 : 0;
  return WithPlatformAdm<int32_t>(-1, [enable](webrtc::AudioDeviceModule& adm) {
    return adm.EnableBuiltInAGC(enable);
  });
}

int32_t AdmProxy::EnableBuiltInNS(bool enable) {
  if (owner_processing->software_dsp) return enable ? -1 : 0;
  return WithPlatformAdm<int32_t>(-1, [enable](webrtc::AudioDeviceModule& adm) {
    return adm.EnableBuiltInNS(enable);
  });
}

#if defined(WEBRTC_IOS)
int AdmProxy::GetPlayoutAudioParameters(webrtc::AudioParameters* params) const {
  return WithPlatformAdm<int>(-1, [params](webrtc::AudioDeviceModule& adm) {
    return adm.GetPlayoutAudioParameters(params);
  });
}

int AdmProxy::GetRecordAudioParameters(webrtc::AudioParameters* params) const {
  return WithPlatformAdm<int>(-1, [params](webrtc::AudioDeviceModule& adm) {
    return adm.GetRecordAudioParameters(params);
  });
}
#endif

int32_t AdmProxy::SetObserver(webrtc::AudioDeviceObserver* observer) {
  return RunOnWorker([this, observer] {
    RTC_DCHECK_RUN_ON(worker_thread_);
    // Stored (including nullptr to clear) so a registration made before the
    // Platform ADM exists is re-applied once it is created
    audio_observer_ = observer;
    if (platform_adm_) {
      return platform_adm_->SetObserver(observer);
    }
    return 0;
  });
}

}  // namespace livekit_ffi

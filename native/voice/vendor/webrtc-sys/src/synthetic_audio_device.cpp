/*
 * Copyright 2025 LiveKit, Inc.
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

#include "livekit/synthetic_audio_device.h"
#if defined(VOICEROOM_RECEIVE_TEST)
#include <algorithm>
#include <array>
#include <chrono>
#include <cstring>
#include <cstdio>
#include <cstdlib>
#include <mutex>
#include <vector>
#include "livekit/voice_test.h"
#endif

const int kSampleRate = 48000;
const int kChannels = 2;
const int kBytesPerSample = kChannels * sizeof(int16_t);
const int kSamplesPer10Ms = kSampleRate / 100;

namespace livekit_ffi {
#if defined(VOICEROOM_RECEIVE_TEST)
namespace {
// Delayed replica of PCM pulled by the explicitly selected synthetic sink.
// The actual RTC render path supplies its echo reference independently.
struct TestEchoPath {
  using Clock = std::chrono::steady_clock;
  static constexpr unsigned kRing = 64;
  static constexpr uint32_t kNone = 0xffffffff;
  // Measurement stimulus: VR_VOICE_TEST_ECHO_STIMULUS is raw 48 kHz mono
  // near-end speech. Its clock starts at the first audible played block after
  // the microphone opens, so both ends share one schedule.
  struct Stimulus {
    std::vector<int16_t> speech;
    float echo_gain = 0.5f;
    unsigned blocks = 6;  // Default 50 ms nominal echo delay.
    uint32_t jump_at = kNone;
    unsigned jump_blocks = 6;
    static unsigned Blocks(const char* ms) {
      return std::clamp<unsigned>(std::atoi(ms) / 10 + 1, 1, kRing - 8);
    }
    Stimulus() {
      const char* path = std::getenv("VR_VOICE_TEST_ECHO_STIMULUS");
      if (!path) return;
      if (FILE* file = std::fopen(path, "rb")) {
        int16_t block[kSamplesPer10Ms];
        while (std::fread(block, sizeof(int16_t), kSamplesPer10Ms, file) == kSamplesPer10Ms)
          speech.insert(speech.end(), block, block + kSamplesPer10Ms);
        std::fclose(file);
      }
      if (const char* gain = std::getenv("VR_VOICE_TEST_ECHO_GAIN"))
        echo_gain = static_cast<float>(std::atof(gain));
      if (const char* delay = std::getenv("VR_VOICE_TEST_ECHO_DELAY_MS")) blocks = Blocks(delay);
      // "<10 ms block of the near-end clock>:<new delay in ms>"
      if (const char* jump = std::getenv("VR_VOICE_TEST_ECHO_DELAY_JUMP")) {
        if (const char* colon = std::strchr(jump, ':')) {
          jump_at = static_cast<uint32_t>(std::atoi(jump));
          jump_blocks = Blocks(colon + 1);
        }
      }
    }
  };
  const Stimulus stimulus;
  uint32_t position = 0;  // Blocks of the near-end clock.
  bool started = false;
  bool reopened = false;
  bool starved = false;
  struct Observation {
    unsigned captures = 0;
    unsigned paired = 0;
    unsigned underflows = 0;
    unsigned priming = 0;
    unsigned reprimes = 0;
    unsigned min_delay_us = 0;
    unsigned max_delay_us = 0;
    uint64_t delay_sum_us = 0;
    uint64_t device_buffer_sum_us = 0;
    uint64_t echo_energy = 0;
    uint64_t input_energy = 0;
    // At most 35, 45, 55, 65 and 75 ms, then the remaining delays.
    std::array<unsigned, 6> delay_buckets{};
  };
  std::mutex mutex;
  std::array<std::array<int16_t, kSamplesPer10Ms>, kRing> ring{};
  std::array<uint32_t, kRing> ring_index{};
  const bool trace = std::getenv("VR_VOICE_TEST_ECHO_TIMING") != nullptr;
  std::array<Clock::time_point, kRing> rendered_at{};
  std::array<unsigned, kRing> device_buffer_us{};
  Observation observed;
  unsigned last_reported_render = 0;
  unsigned next = 0;
  unsigned cursor = 0;
  bool primed = false;
  void reset_capture() {
    std::lock_guard<std::mutex> lock(mutex);
    primed = false;
    reopened = true;
    if (trace) {
      observed = {};
      last_reported_render = next;
    }
  }
  void render(const int16_t* stereo, unsigned device_delay_us = 0) {
    std::lock_guard<std::mutex> lock(mutex);
    const auto index = next++ % ring.size();
    auto& frame = ring[index];
    if (trace) {
      rendered_at[index] = Clock::now();
      device_buffer_us[index] = device_delay_us;
    }
    for (size_t i = 0; i < frame.size(); ++i)
      frame[i] = (static_cast<int>(stereo[i*2]) + stereo[i*2+1]) / 2;
    ring_index[index] = next - 1;
    // The echo is mono; APM gets both channels, so keep how they differ.
    int16_t side[kSamplesPer10Ms];
    bool stereo_differs = false;
    for (size_t i = 0; i < frame.size(); ++i) {
      side[i] = static_cast<int16_t>(stereo[i * 2] - frame[i]);
      stereo_differs = stereo_differs || stereo[i * 2] != stereo[i * 2 + 1];
    }
    if (stereo_differs) VoiceTestDump('d', next - 1, 0, side);
    VoiceTestDump('r', next - 1, 0, frame.data());
  }
  void capture(int16_t* mixed) {
    std::lock_guard<std::mutex> lock(mutex);
    // Keep sample order and a nominal 50 ms delay. Indexing off the most
    // recent pull on every capture repeats/skips a full block whenever the
    // Windows task queues wake up in a different order.
    const bool measuring = !stimulus.speech.empty();
    const unsigned kEchoBlocks =
        measuring && started && position >= stimulus.jump_at ? stimulus.jump_blocks : stimulus.blocks;
    if (measuring && started && position == stimulus.jump_at && next >= kEchoBlocks)
      cursor = next - kEchoBlocks;
    const bool overrun = primed && next - cursor >= ring.size();
    if ((!primed || overrun) && next >= kEchoBlocks) {
      // The near end keeps talking while its microphone is closed: after a
      // reopen its clock has moved as far as playout has.
      if (reopened && started) position += next - kEchoBlocks - cursor;
      reopened = false;
      cursor = next - kEchoBlocks;
      primed = true;
    }
    const auto index = cursor % ring.size();
    // A measured echo path that ran dry, as when the output switches away,
    // builds its delay up again instead of continuing without one.
    if (measuring && primed && cursor == next) starved = true;
    if (starved && next - cursor >= kEchoBlocks) starved = false;
    const auto* echo = primed && !starved && cursor != next ? &ring[index] : nullptr;
    if (echo) ++cursor;
    if (measuring) {
      if (!started && echo) {
        started = std::any_of(echo->begin(), echo->end(),
                              [](int16_t v) { return v > 300 || v < -300; });
      }
      const size_t offset = static_cast<size_t>(position) * kSamplesPer10Ms;
      const bool speaking = started && offset + kSamplesPer10Ms <= stimulus.speech.size();
      for (int i = 0; i < kSamplesPer10Ms; ++i) {
        const float sample = (speaking ? stimulus.speech[offset + i] : 0) +
            (echo ? stimulus.echo_gain * (*echo)[i] : 0.f);
        mixed[i] = static_cast<int16_t>(std::clamp(sample, -32768.f, 32767.f));
      }
      VoiceTestDump('c', echo ? ring_index[(cursor - 1) % ring.size()] : kNone,
                    started ? position : kNone, mixed);
      if (started) ++position;
      return;
    }
    if (trace) {
      ++observed.captures;
      if (overrun) ++observed.reprimes;
      if (!primed) ++observed.priming;
      else if (!echo) ++observed.underflows;
      else {
        const auto us = std::chrono::duration_cast<std::chrono::microseconds>(
            Clock::now() - rendered_at[index]).count();
        const auto lag = static_cast<unsigned>(us);
        if (observed.paired == 0 || lag < observed.min_delay_us) observed.min_delay_us = lag;
        if (lag > observed.max_delay_us) observed.max_delay_us = lag;
        ++observed.paired;
        observed.delay_sum_us += lag;
        observed.device_buffer_sum_us += device_buffer_us[index];
        const unsigned bucket = lag <= 35000 ? 0 : lag <= 45000 ? 1 :
            lag <= 55000 ? 2 : lag <= 65000 ? 3 : lag <= 75000 ? 4 : 5;
        ++observed.delay_buckets[bucket];
      }
    }
    for (size_t i = 0; i < kSamplesPer10Ms; ++i) {
      const int sample = echo ? (*echo)[i] / 2 : 0;
      mixed[i] = static_cast<int16_t>(mixed[i] / 3 + sample);
      if (trace) {
        observed.echo_energy += sample * sample;
        observed.input_energy += mixed[i] * mixed[i];
      }
    }
    if (trace && observed.captures == 50) report();
    VoiceTestDump('c', echo ? ring_index[(cursor - 1) % ring.size()] : kNone, kNone, mixed);
  }
  void report() {
    const auto& d = observed.delay_buckets;
    std::fprintf(stderr,
        "voice-test echo-timing {\"rendered\":%u,\"captured\":%u,\"paired\":%u,"
        "\"underflows\":%u,\"priming\":%u,\"reprimes\":%u,\"minDelayUs\":%u,"
        "\"maxDelayUs\":%u,\"meanDelayUs\":%llu,\"meanDeviceBufferUs\":%llu,"
        "\"delayBuckets\":[%u,%u,%u,%u,%u,%u],"
        "\"echoEnergy\":%llu,\"inputEnergy\":%llu}\n",
        next - last_reported_render, observed.captures, observed.paired,
        observed.underflows, observed.priming, observed.reprimes,
        observed.min_delay_us, observed.max_delay_us,
        static_cast<unsigned long long>(observed.paired ? observed.delay_sum_us / observed.paired : 0),
        static_cast<unsigned long long>(observed.paired ? observed.device_buffer_sum_us / observed.paired : 0),
        d[0], d[1], d[2], d[3], d[4], d[5],
        static_cast<unsigned long long>(observed.echo_energy),
        static_cast<unsigned long long>(observed.input_energy));
    observed = {};
    last_reported_render = next;
  }
};
TestEchoPath echo_path;
}  // namespace
#endif

SyntheticAudioDevice::SyntheticAudioDevice(const webrtc::Environment& env)
    : env_(env),
      data_(kSamplesPer10Ms * kChannels) {}

#if defined(VOICEROOM_RECEIVE_TEST)
void SyntheticAudioDevice::UseTestEchoOutput() {
  test_echo_output_ = true;
  const char* setting = std::getenv("VR_VOICE_TEST_ECHO_RENDER_BUFFER");
  if (setting && std::strcmp(setting, "1") == 0) {
    test_echo_render_buffer_.resize(data_.size() * kTestRenderBufferFrames);
  }
}

void SyntheticAudioDevice::RenderTestEchoOutput() {
  if (test_echo_render_buffer_.empty()) {
    echo_path.render(data_.data());
    return;
  }
  // The fake endpoint plays a block two pulls after it requests PCM. Only
  // the played block enters the independent 50 ms acoustic echo path.
  const size_t slot = test_echo_render_count_ % kTestRenderBufferFrames;
  auto* buffered = test_echo_render_buffer_.data() + slot * data_.size();
  const auto pulled_at = std::chrono::steady_clock::now();
  if (test_echo_render_count_ >= kTestRenderBufferFrames) {
    const auto buffered_for = std::chrono::duration_cast<std::chrono::microseconds>(
        pulled_at - test_echo_pulled_at_[slot]).count();
    echo_path.render(buffered, static_cast<unsigned>(buffered_for));
  }
  std::memcpy(buffered, data_.data(), data_.size() * sizeof(int16_t));
  test_echo_pulled_at_[slot] = pulled_at;
  ++test_echo_render_count_;
}
#endif

SyntheticAudioDevice::~SyntheticAudioDevice() {
  Terminate();
}

int32_t SyntheticAudioDevice::ActiveAudioLayer(AudioLayer* audioLayer) const {
  *audioLayer = AudioLayer::kDummyAudio;
  return 0;
}

int32_t SyntheticAudioDevice::RegisterAudioCallback(webrtc::AudioTransport* transport) {
  webrtc::MutexLock lock(&mutex_);
  audio_transport_ = transport;
  return 0;
}

int32_t SyntheticAudioDevice::Init() {
  webrtc::MutexLock lock(&mutex_);
  if (initialized_)
    return 0;

  audio_queue_ =
      env_.task_queue_factory().CreateTaskQueue(
          "SyntheticAudioDevice", webrtc::TaskQueueFactory::Priority::NORMAL);

  audio_task_ =
      webrtc::RepeatingTaskHandle::Start(audio_queue_.get(), [this]() {
        webrtc::MutexLock lock(&mutex_);

#if defined(VOICEROOM_RECEIVE_TEST)
        if (recording_ && audio_transport_) {
          // Four full periods of a 400 Hz square wave in each 10 ms frame.
          int16_t tone[kSamplesPer10Ms];
          for (int i = 0; i < kSamplesPer10Ms; ++i) {
            if (test_noise_) {
              noise_state_ ^= noise_state_ << 13;
              noise_state_ ^= noise_state_ >> 17;
              noise_state_ ^= noise_state_ << 5;
              tone[i] = static_cast<int16_t>((noise_state_ >> 19) - 4096);
            } else tone[i] = i % 120 < 60 ? 4000 : -4000;
          }
          if (test_echo_input_) echo_path.capture(tone);
          uint32_t level = 0;
          audio_transport_->RecordedDataIsAvailable(
              tone, kSamplesPer10Ms, sizeof(int16_t), 1, kSampleRate,
              0, 0, 0, false, level);
          if (test_echo_input_) VoiceTestApmSample(test_capture_blocks_++);
        }
#endif
        if (playing_) {
          int64_t elapsed_time_ms = -1;
          int64_t ntp_time_ms = -1;
          size_t n_samples_out = 0;
          void* data = data_.data();

          // Request the AudioData, otherwise WebRTC will ignore the packets.
          // 10ms of audio data.
          audio_transport_->NeedMorePlayData(
              kSamplesPer10Ms, kBytesPerSample, kChannels, kSampleRate, data,
              n_samples_out, &elapsed_time_ms, &ntp_time_ms);
#if defined(VOICEROOM_RECEIVE_TEST)
          if (test_echo_output_) RenderTestEchoOutput();
#endif
        }

        return webrtc::TimeDelta::Millis(10);
      });

  initialized_ = true;
  return 0;
}

int32_t SyntheticAudioDevice::Terminate() {
  {
    webrtc::MutexLock lock(&mutex_);
    if (!initialized_)
      return 0;

    initialized_ = false;
  }
  audio_queue_ = nullptr;
  return 0;
}

bool SyntheticAudioDevice::Initialized() const {
  webrtc::MutexLock lock(&mutex_);
  return initialized_;
}

int16_t SyntheticAudioDevice::PlayoutDevices() {
  return 0;
}

int16_t SyntheticAudioDevice::RecordingDevices() {
  return 0;
}

int32_t SyntheticAudioDevice::PlayoutDeviceName(uint16_t index,
                                       char name[webrtc::kAdmMaxDeviceNameSize],
                                       char guid[webrtc::kAdmMaxGuidSize]) {
  return 0;
}

int32_t SyntheticAudioDevice::RecordingDeviceName(
    uint16_t index,
    char name[webrtc::kAdmMaxDeviceNameSize],
    char guid[webrtc::kAdmMaxGuidSize]) {
  return 0;
}

int32_t SyntheticAudioDevice::SetPlayoutDevice(uint16_t index) {
  return 0;
}

int32_t SyntheticAudioDevice::SetPlayoutDevice(WindowsDeviceType device) {
  return 0;
}

int32_t SyntheticAudioDevice::SetRecordingDevice(uint16_t index) {
  return 0;
}

int32_t SyntheticAudioDevice::SetRecordingDevice(WindowsDeviceType device) {
  return 0;
}

int32_t SyntheticAudioDevice::PlayoutIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::InitPlayout() {
#if defined(VOICEROOM_RECEIVE_TEST)
  if (test_fail_reinit_ && test_playout_inits_++ > 0) return -1;
#endif
  return 0;
}

bool SyntheticAudioDevice::PlayoutIsInitialized() const {
  return false;
}

int32_t SyntheticAudioDevice::RecordingIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::InitRecording() {
  return 0;
}

bool SyntheticAudioDevice::RecordingIsInitialized() const {
  return false;
}

int32_t SyntheticAudioDevice::StartPlayout() {
  webrtc::MutexLock lock(&mutex_);
#if defined(VOICEROOM_RECEIVE_TEST)
  if (!playing_) test_echo_render_count_ = 0;
#endif
  playing_ = true;
  return 0;
}

int32_t SyntheticAudioDevice::StopPlayout() {
  webrtc::MutexLock lock(&mutex_);
  playing_ = false;
  return 0;
}

bool SyntheticAudioDevice::Playing() const {
  webrtc::MutexLock lock(&mutex_);
  return playing_;
}

int32_t SyntheticAudioDevice::StartRecording() {
#if defined(VOICEROOM_RECEIVE_TEST)
  webrtc::MutexLock lock(&mutex_);
  if (test_echo_input_) echo_path.reset_capture();
  recording_ = true;
#endif
  return 0;
}

int32_t SyntheticAudioDevice::StopRecording() {
#if defined(VOICEROOM_RECEIVE_TEST)
  webrtc::MutexLock lock(&mutex_);
  recording_ = false;
#endif
  return 0;
}

bool SyntheticAudioDevice::Recording() const {
#if defined(VOICEROOM_RECEIVE_TEST)
  webrtc::MutexLock lock(&mutex_);
  return recording_;
#else
  return false;
#endif
}

int32_t SyntheticAudioDevice::InitSpeaker() {
  return 0;
}

bool SyntheticAudioDevice::SpeakerIsInitialized() const {
  return false;
}

int32_t SyntheticAudioDevice::InitMicrophone() {
  return 0;
}

bool SyntheticAudioDevice::MicrophoneIsInitialized() const {
  return false;
}

int32_t SyntheticAudioDevice::SpeakerVolumeIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::SetSpeakerVolume(uint32_t volume) {
  return 0;
}

int32_t SyntheticAudioDevice::SpeakerVolume(uint32_t* volume) const {
  return 0;
}

int32_t SyntheticAudioDevice::MaxSpeakerVolume(uint32_t* maxVolume) const {
  return 0;
}

int32_t SyntheticAudioDevice::MinSpeakerVolume(uint32_t* minVolume) const {
  return 0;
}

int32_t SyntheticAudioDevice::MicrophoneVolumeIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::SetMicrophoneVolume(uint32_t volume) {
  return 0;
}

int32_t SyntheticAudioDevice::MicrophoneVolume(uint32_t* volume) const {
  return 0;
}

int32_t SyntheticAudioDevice::MaxMicrophoneVolume(uint32_t* maxVolume) const {
  return 0;
}

int32_t SyntheticAudioDevice::MinMicrophoneVolume(uint32_t* minVolume) const {
  return 0;
}

int32_t SyntheticAudioDevice::SpeakerMuteIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::SetSpeakerMute(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::SpeakerMute(bool* enabled) const {
  return 0;
}

int32_t SyntheticAudioDevice::MicrophoneMuteIsAvailable(bool* available) {
  return 0;
}

int32_t SyntheticAudioDevice::SetMicrophoneMute(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::MicrophoneMute(bool* enabled) const {
  return 0;
}

int32_t SyntheticAudioDevice::StereoPlayoutIsAvailable(bool* available) const {
  *available = true;
  return 0;
}

int32_t SyntheticAudioDevice::SetStereoPlayout(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::StereoPlayout(bool* enabled) const {
  return 0;
}

int32_t SyntheticAudioDevice::StereoRecordingIsAvailable(bool* available) const {
  return 0;
}

int32_t SyntheticAudioDevice::SetStereoRecording(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::StereoRecording(bool* enabled) const {
  *enabled = true;
  return 0;
}

int32_t SyntheticAudioDevice::PlayoutDelay(uint16_t* delayMS) const {
  if (!delayMS) return -1;
  *delayMS = 0;
#if defined(VOICEROOM_RECEIVE_TEST)
  if (!test_echo_render_buffer_.empty()) *delayMS = kTestRenderBufferFrames * 10;
#endif
  return 0;
}

bool SyntheticAudioDevice::BuiltInAECIsAvailable() const {
  return false;
}

bool SyntheticAudioDevice::BuiltInAGCIsAvailable() const {
  return false;
}

bool SyntheticAudioDevice::BuiltInNSIsAvailable() const {
  return false;
}

int32_t SyntheticAudioDevice::EnableBuiltInAEC(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::EnableBuiltInAGC(bool enable) {
  return 0;
}

int32_t SyntheticAudioDevice::EnableBuiltInNS(bool enable) {
  return 0;
}

#if defined(WEBRTC_IOS)
int SyntheticAudioDevice::GetPlayoutAudioParameters(
    webrtc::AudioParameters* params) const {
  return 0;
}

int SyntheticAudioDevice::GetRecordAudioParameters(
    webrtc::AudioParameters* params) const {
  return 0;
}
#endif  // WEBRTC_IOS

int32_t SyntheticAudioDevice::SetObserver(webrtc::AudioDeviceObserver* observer) {
  return 0;
}

}  // namespace livekit_ffi

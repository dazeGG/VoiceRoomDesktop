#pragma once

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string_view>

#include "api/audio/audio_frame.h"

namespace livekit_ffi {
// Test-only, before output gain. A decoder can generate concealment samples even
// without authentic payload; measure the known synthetic signal independently.
inline void TracePrivateTestTone(const webrtc::AudioFrame& frame) {
  static const int frequency = [] {
    const char* value = std::getenv("VR_VOICE_TEST_PRIVATE_TONE_HZ");
    const std::string_view hz = value ? value : "";
    return hz == "400" ? 400 : hz == "620" ? 620 : 0;
  }();
  const size_t count = frame.samples_per_channel();
  if (!frequency || !count || !frame.num_channels() || frame.sample_rate_hz() <= 0) return;

  // Goertzel power on one channel of a 10 ms frame, normalized by total power.
  const double coefficient = 2 * std::cos(2 * 3.141592653589793 * frequency / frame.sample_rate_hz());
  const auto samples = frame.data_view();
  double last = 0, previous = 0, energy = 0;
  for (size_t i = 0; i < count; ++i) {
    const double sample = samples[i * frame.num_channels()];
    const double next = sample + coefficient * last - previous;
    energy += sample * sample;
    previous = last;
    last = next;
  }
  const double power = last * last + previous * previous - coefficient * last * previous;
  if (energy > count * 100.0 * 100.0 && 2 * power > 0.6 * count * energy) {
    std::fputs("voice-test private tone\n", stderr);
  }
}
}  // namespace livekit_ffi

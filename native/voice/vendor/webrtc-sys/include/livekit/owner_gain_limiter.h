#pragma once

// Mono, fixed-parameter adaptation of Blink DynamicsCompressor, Chromium
// 152.0.7977.149. See vendor/Chromium-Compressor-LICENSE.txt.
#include <algorithm>
#include <array>
#include <cmath>

namespace livekit_ffi {
class OwnerGainLimiter {
 public:
  void Reset(int sample_rate) {
    rate_ = sample_rate;
    delay_.fill(0);
    read_ = 0;
    write_ = static_cast<unsigned>(.006f * sample_rate);
    phase_ = 0;
    detector_ = 0;
    gain_ = 1;
    max_attack_ = -1;
  }

  float Process(float input) {
    if (phase_ == 0) UpdateEnvelope();
    phase_ = (phase_ + 1) & 31;
    const float magnitude = std::abs(input);
    // Fixed hard knee at -3 dB and a 20:1 ratio.
    const float attenuation = magnitude > threshold_
        ? std::pow(threshold_ / magnitude, .95f) : 1.f;
    float slew = 1;
    if (attenuation > detector_) {
      const float loss_db = std::max(2.f, -20.f * std::log10(attenuation));
      slew = std::pow(10.f, loss_db / (.0025f * rate_ * 20.f)) - 1.f;
    }
    detector_ = std::min(1.f, detector_ + (attenuation - detector_) * slew);
    gain_ = envelope_ < 1.f ? gain_ + (desired_ - gain_) * envelope_
                            : std::min(1.f, gain_ * envelope_);
    const float output = delay_[read_] * makeup_ * std::sin(kHalfPi * gain_);
    delay_[write_] = input;
    read_ = (read_ + 1) & 1023;
    write_ = (write_ + 1) & 1023;
    return output;
  }

 private:
  void UpdateEnvelope() {
    desired_ = std::asin(std::clamp(detector_, 0.f, 1.f)) / kHalfPi;
    const bool release = desired_ > gain_;
    float diff = desired_ > 0 ? 20.f * std::log10(gain_ / desired_) : (release ? -1.f : 1.f);
    if (!std::isfinite(diff)) diff = release ? -1.f : 1.f;
    if (release) {
      max_attack_ = -1;
      const float x = .25f * (std::clamp(diff, -12.f, 0.f) + 12.f);
      // Blink's adaptive release polynomial evaluated at release 80 ms.
      const float fraction = .09f + x * (.00598875f + x * (.050409513f +
          x * (.012655417f + x * .0009463194f)));
      envelope_ = std::pow(10.f, 5.f / (20.f * .08f * rate_ * fraction));
    } else {
      max_attack_ = std::max(max_attack_, diff);
      envelope_ = 1.f - std::pow(.25f / std::max(.5f, max_attack_), 1.f / (.003f * rate_));
    }
  }

  static constexpr float kHalfPi = 1.57079632679f;
  static constexpr float threshold_ = .707945784f;
  const float makeup_ = std::pow(threshold_, -.95f * .6f);
  std::array<float, 1024> delay_{};
  unsigned read_ = 0, write_ = 0, phase_ = 0;
  int rate_ = 48000;
  float detector_ = 0, gain_ = 1, desired_ = 0, max_attack_ = -1, envelope_ = 0;
};
}  // namespace livekit_ffi

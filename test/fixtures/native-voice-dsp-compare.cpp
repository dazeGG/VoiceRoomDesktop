#include "livekit/owner_gain_limiter.h"
#include "rnnoise.h"
#include <array>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <fcntl.h>
#include <io.h>

int main(int argc, char** argv) {
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  std::array<float, 480> data;
  if (argc != 3) return 1;
  const bool noise = std::strcmp(argv[1], "rnnoise") == 0;
  DenoiseState* state = noise ? rnnoise_create(nullptr) : nullptr;
  if (noise && !state) return 2;
  livekit_ffi::OwnerGainLimiter limiter;
  limiter.Reset(std::atoi(argv[2]));
  size_t count;
  while ((count = fread(data.data(), sizeof(float), data.size(), stdin)) != 0) {
    if (noise) {
      if (count != 480) return 3;
      rnnoise_process_frame(state, data.data(), data.data());
    } else {
      for (size_t i = 0; i < count; ++i) data[i] = limiter.Process(data[i]);
    }
    if (fwrite(data.data(), sizeof(float), count, stdout) != count) return 4;
  }
  if (state) rnnoise_destroy(state);
  return 0;
}

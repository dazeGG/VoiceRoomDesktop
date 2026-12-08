// Test-only, explicitly routed WASAPI stimulus. Never selects a default device.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <tlhelp32.h>
#include <wrl/client.h>
#include <cmath>
#include <cstdio>
#include <cwchar>
#include <string>

using Microsoft::WRL::ComPtr;

static DWORD ParentProcessId() {
  const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return 0;
  PROCESSENTRY32W entry = {};
  entry.dwSize = sizeof(entry);
  DWORD parent = 0;
  for (BOOL found = Process32FirstW(snapshot, &entry); found; found = Process32NextW(snapshot, &entry)) {
    if (entry.th32ProcessID == GetCurrentProcessId()) {
      parent = entry.th32ParentProcessID;
      break;
    }
  }
  CloseHandle(snapshot);
  return parent;
}

static int Fail(const char* operation, HRESULT result) {
  std::fprintf(stderr, "%s failed (0x%08lx)\n", operation, static_cast<unsigned long>(result));
  return 1;
}

static int Render(const wchar_t* endpoint, DWORD parentId, HANDLE parent, double frequency) {
  ComPtr<IMMDeviceEnumerator> enumerator;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                                IID_PPV_ARGS(enumerator.GetAddressOf()));
  if (FAILED(hr)) return Fail("Create audio endpoint enumerator", hr);
  ComPtr<IMMDevice> device;
  hr = enumerator->GetDevice(endpoint, device.GetAddressOf());
  if (FAILED(hr)) return Fail("Open assigned endpoint", hr);
  ComPtr<IAudioClient> client;
  hr = device->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
                       reinterpret_cast<void**>(client.GetAddressOf()));
  if (FAILED(hr)) return Fail("Activate assigned render endpoint", hr);

  constexpr UINT32 sampleRate = 48000;
  WAVEFORMATEX format = {WAVE_FORMAT_IEEE_FLOAT, 2, sampleRate, sampleRate * 8, 8, 32, 0};
  hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                          AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                          1000000, 0, &format, nullptr);
  if (FAILED(hr)) return Fail("Initialize assigned render stream", hr);
  UINT32 capacity = 0;
  hr = client->GetBufferSize(&capacity);
  if (FAILED(hr)) return Fail("Read render buffer size", hr);
  ComPtr<IAudioRenderClient> renderer;
  hr = client->GetService(IID_PPV_ARGS(renderer.GetAddressOf()));
  if (FAILED(hr)) return Fail("Get render stream", hr);

  constexpr double tau = 6.283185307179586;
  const double advance = tau * frequency / sampleRate;
  double phase = 0;
  const auto fill = [&](UINT32 frames) -> HRESULT {
    if (!frames) return S_OK;
    BYTE* bytes = nullptr;
    HRESULT result = renderer->GetBuffer(frames, &bytes);
    if (FAILED(result)) return result;
    float* samples = reinterpret_cast<float*>(bytes);
    for (UINT32 i = 0; i < frames; ++i) {
      const auto sample = static_cast<float>(0.12 * std::sin(phase));
      samples[2 * i] = sample;
      samples[2 * i + 1] = sample;
      phase += advance;
      if (phase >= tau) phase -= tau;
    }
    return renderer->ReleaseBuffer(frames, 0);
  };
  hr = fill(capacity);
  if (FAILED(hr)) return Fail("Prime tone buffer", hr);
  hr = client->Start();
  if (FAILED(hr)) return Fail("Start tone", hr);
  const ULONGLONG until = GetTickCount64() + 18000;
  bool announced = false;
  while (GetTickCount64() < until && WaitForSingleObject(parent, 5) == WAIT_TIMEOUT) {
    UINT32 filled = 0;
    hr = client->GetCurrentPadding(&filled);
    if (FAILED(hr)) break;
    hr = fill(capacity - filled);
    if (FAILED(hr)) break;
    if (!announced && filled < capacity) {
      std::printf("{\"event\":\"tone-ready\",\"pid\":%lu,\"parentPid\":%lu}\n",
                  GetCurrentProcessId(), parentId);
      std::fflush(stdout);
      announced = true;
    }
  }
  client->Stop();
  return FAILED(hr) ? Fail("Advance tone stream", hr) : (announced ? 0 : 1);
}

int wmain(int argc, wchar_t** argv) {
  if (argc != 4 || !argv[1][0]) return 2;
  const bool application = wcscmp(argv[2], L"500") == 0;
  if (!application && wcscmp(argv[2], L"1300") != 0) return 2;
  const DWORD actualParent = ParentProcessId();
  if (!actualParent || std::to_wstring(actualParent) != argv[3]) return 2;
  const HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, actualParent);
  if (!parent) return 2;
  const HRESULT initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(initialized)) {
    CloseHandle(parent);
    return Fail("Initialize COM", initialized);
  }
  const int result = Render(argv[1], actualParent, parent, application ? 500 : 1300);
  CoUninitialize();
  CloseHandle(parent);
  return result;
}

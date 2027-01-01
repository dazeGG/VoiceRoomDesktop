
#include <pipewire/pipewire.h>
#include <spa/node/io.h>

#include <algorithm>
#include <atomic>
#include <array>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <utility>
#include <vector>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <fcntl.h>
#include <poll.h>
#include <sys/prctl.h>
#include <unistd.h>

namespace {

using Clock = std::chrono::steady_clock;
constexpr size_t FrameBytes = 2 * sizeof(float);
constexpr size_t SilenceFrames = 480;
constexpr size_t MaxQuantumFrames = 65536;

void event(const char* type, const char* message) {
  std::fprintf(stderr, "{\"event\":\"%s\",\"message\":\"%s\"}\n", type, message);
}

int number(const char* value) {
  if (!value) return -1;
  int result = -1;
  const char* end = value + std::strlen(value);
  auto parsed = std::from_chars(value, end, result);
  return parsed.ec == std::errc{} && parsed.ptr == end && result >= 0 ? result : -1;
}

bool outsideTree(int pid, int excluded) {
  // comm may contain spaces and closing parentheses. The last ')' ends comm.
  for (int depth = 0; pid > 0 && depth < 256; ++depth) {
    if (pid == excluded) return false;
    std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
    std::string line((std::istreambuf_iterator<char>(stat)), std::istreambuf_iterator<char>());
    const auto end = line.rfind(')');
    if (end == std::string::npos) return false;
    std::istringstream fields(line.substr(end + 1));
    char state;
    int parent;
    if (!(fields >> state >> parent) || state == 'Z' || state == 'X') return false;
    if (pid == 1) return parent == 0;
    if (parent <= 0 || parent == pid) return false;
    pid = parent;
  }
  return false;
}

using Props = std::map<std::string, std::string>;

Props copyProps(const spa_dict* dict) {
  Props props;
  if (dict) {
    const spa_dict_item* item;
    spa_dict_for_each(item, dict) props.emplace(item->key, item->value);
  }
  return props;
}

const char* prop(const Props& props, const char* key) {
  const auto found = props.find(key);
  return found == props.end() ? "" : found->second.c_str();
}

bool is(const Props& props, const char* key, const char* value) {
  return std::strcmp(prop(props, key), value) == 0;
}

bool filter(const Props& props) {
  if (*prop(props, "node.link-group") || *prop(props, "filter.smart")
      || is(props, "node.virtual", "true") || is(props, "stream.capture.sink", "true")) {
    return true;
  }
  for (const char* key : {"node.name", "node.description", "application.name",
                         "application.id", "application.process.binary", "factory.name", "media.name"}) {
    std::string value = prop(props, key);
    for (char& ch : value) {
      if (ch >= 'A' && ch <= 'Z') ch += 'a' - 'A';
    }
    for (const char* pattern : {"easyeffects", "pulseeffects", "loopback", "combine-sink",
                                "combine-stream", "echo-cancel", "echo_cancel", "filter-chain",
                                "filter_chain", "remap-sink", "virtual-sink"}) {
      if (value.find(pattern) != std::string::npos) return true;
    }
  }
  return false;
}

struct Capture;
struct Object {
  Capture* capture = nullptr;
  pw_proxy* proxy = nullptr;
  spa_hook listener{};
  Props global;
  Props info;
  bool seen = false;
  bool client = false;
  bool input = false;
};

struct Capture {
  int excluded = -1;
  int sync = 0;
  int status = 0;
  bool ready = false;
  std::atomic<bool> settled{false};
  uint32_t rate = 0;
  uint64_t phase = 0;
  std::array<float, 2> previous{};
  bool warned = false;
  pw_main_loop* main = nullptr;
  pw_core* core = nullptr;
  pw_filter* stream = nullptr;
  pw_registry* registry = nullptr;
  spa_hook coreListener{};
  spa_hook streamListener{};
  spa_hook registryListener{};
  std::map<uint32_t, Object> objects;
  std::map<uint32_t, Props> ports;
  std::map<uint32_t, Props> graph;
  struct Input {
    std::string name;
    void* port;
    unsigned channels;
    pw_proxy* link = nullptr;
  };
  std::mutex sampleMutex;
  bool outputFailed = false;
  std::map<uint32_t, Input> inputs;
  uint64_t inputSerial = 0;
  std::vector<std::array<float, 2>> mixed;
  Clock::time_point lastAudio = Clock::now();
  Clock::time_point lastAncestry = Clock::now();
  std::array<unsigned char, FrameBytes> tail{};
  size_t tailSize = 0;

  void stop() { pw_main_loop_quit(main); }

  void fail(const char* message) {
    event("error", message);
    status = 1;
    stop();
  }

  void settle() {
    settled = false;
    sync = pw_core_sync(core, PW_ID_CORE, sync);
    if (sync < 0) fail("PipeWire graph synchronization failed.");
  }

  // Write whole frames in bounded nonblocking chunks. If stdout takes a partial
  // frame, finish that frame before dropping any newer audio.
  ssize_t writeBytes(const void* data, size_t size) {
    ssize_t n;
    do { n = write(STDOUT_FILENO, data, size); } while (n < 0 && errno == EINTR);
    if (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK) outputFailed = true;
    return n;
  }

  void writeFrames(const void* data, size_t size) {
    if (tailSize) {
      const ssize_t sent = writeBytes(tail.data(), tailSize);
      if (sent <= 0) return;
      tailSize -= static_cast<size_t>(sent);
      if (tailSize) {
        std::memmove(tail.data(), tail.data() + sent, tailSize);
        return;
      }
    }
    const auto* bytes = static_cast<const unsigned char*>(data);
    while (size) {
      const auto count = std::min<size_t>(size, 4096);
      const ssize_t sent = writeBytes(bytes, count);
      if (sent <= 0) return;
      if (static_cast<size_t>(sent) < count) {
        tailSize = (FrameBytes - static_cast<size_t>(sent) % FrameBytes) % FrameBytes;
        std::memcpy(tail.data(), bytes + sent, tailSize);
        return;
      }
      bytes += count;
      size -= count;
    }
  }

  int owner(const Object& node) const {
    int id = number(prop(node.info, "client.id"));
    if (id < 0) id = number(prop(node.global, "client.id"));
    const auto found = objects.find(id);
    if (found == objects.end() || !found->second.client || !found->second.seen) return -1;
    const auto& client = found->second.info;
    if (filter(client)) return -1;
    const int peer = number(prop(client, "pipewire.sec.pid"));
    if (peer <= 0) return -1;
    if (is(client, "client.api", "pipewire-pulse") || is(node.info, "client.api", "pipewire-pulse")) {
      if (!is(client, "pulse.server.type", "unix")) return -1;
      const int clientOwner = number(prop(client, "application.process.id"));
      const int streamOwner = number(prop(node.info, "application.process.id"));
      // The Pulse server's peer PID does not identify its client. Reject
      // absent or conflicting client identities, and server-side modules.
      if (clientOwner > 0 && streamOwner > 0 && clientOwner != streamOwner) return -1;
      const int app = clientOwner > 0 ? clientOwner : streamOwner;
      if (app <= 0 || app == peer || !outsideTree(peer, excluded)) return -1;
      return app;
    }
    return peer;
  }

  // A process that hears a playback mix could replay it with VoiceRoom inside.
  // Recording a microphone is harmless: games with voice chat do it all the time.
  bool hearsPlayback(uint32_t id, const Object& node) const {
    if (!node.input) return false;
    if (!is(node.info, "media.class", "Stream/Input/Audio")) return true;
    for (const auto& entry : graph) {
      const auto& link = entry.second;
      if (number(prop(link, "link.input.node")) != static_cast<int>(id)) continue;
      const auto output = ports.find(number(prop(link, "link.output.port")));
      if (output != ports.end() && is(output->second, "port.monitor", "true")) return true;
      const int source = number(prop(link, "link.output.node"));
      const auto found = source < 0 ? objects.end() : objects.find(static_cast<uint32_t>(source));
      if (found == objects.end() || !found->second.seen) return true;
      if (std::strncmp(prop(found->second.info, "media.class"), "Audio/Source", 12) != 0
          && !is(found->second.info, "media.class", "Audio/Duplex")) return true;
    }
    return false;
  }

  void reconcile(bool allowNew = true) {
    const uint32_t capture = pw_filter_get_node_id(stream);
    if (capture == SPA_ID_INVALID) return;
    std::set<int> unsafe;
    std::map<uint32_t, int> playback;
    for (const auto& [id, object] : objects) {
      if (!object.seen || object.client) continue;
      const int pid = owner(object);
      if (pid <= 0) continue;
      if (hearsPlayback(id, object) || filter(object.info)
          || is(object.info, "media.class", "Audio/Sink")
          || is(object.info, "media.class", "Audio/Source")) unsafe.insert(pid);
      if (is(object.info, "media.class", "Stream/Output/Audio")) playback.emplace(id, pid);
    }
    std::map<uint32_t, bool> permitted;
    for (const auto& [id, pid] : playback) {
      permitted.emplace(id, !unsafe.count(pid) && outsideTree(pid, excluded));
    }
    std::map<uint32_t, unsigned> desired;
    std::map<std::string, uint32_t> capturePorts;
    for (const auto& [id, port] : ports) {
      const auto nodeId = number(prop(port, "node.id"));
      if (nodeId == static_cast<int>(capture) && is(port, "port.direction", "in")) {
        capturePorts.emplace(prop(port, "port.name"), id);
        continue;
      }
      const auto node = permitted.find(nodeId);
      if (node == permitted.end() || !node->second || !is(port, "port.direction", "out")
          || is(port, "port.monitor", "true") || is(port, "port.control", "true")) continue;
      const std::string channel = prop(port, "audio.channel");
      unsigned channels = 0;
      // Preserve stereo, fold side/rear toward their side, and duplicate
      // mono/center. Omit LFE and unlabelled auxiliary ports.
      if (channel == "FL" || channel == "SL" || channel == "RL" || channel == "FLC"
          || channel == "MONO" || channel == "FC" || channel == "RC") channels |= 1;
      if (channel == "FR" || channel == "SR" || channel == "RR" || channel == "FRC"
          || channel == "MONO" || channel == "FC" || channel == "RC") channels |= 2;
      if (channels) desired.emplace(id, channels);
    }

    const std::lock_guard lock(sampleMutex);
    for (auto it = inputs.begin(); it != inputs.end();) {
      if (desired.count(it->first)) {
        ++it;
      } else {
        if (it->second.link) pw_proxy_destroy(it->second.link);
        pw_filter_remove_port(it->second.port);
        it = inputs.erase(it);
      }
    }
    if (!allowNew) return;
    for (const auto& [source, channels] : desired) {
      auto input = inputs.find(source);
      if (input == inputs.end()) {
        auto name = "capture_" + std::to_string(++inputSerial);
        auto* port = pw_filter_add_port(stream, PW_DIRECTION_INPUT, PW_FILTER_PORT_FLAG_MAP_BUFFERS, 0,
          pw_properties_new("format.dsp", "32 bit float mono audio", "port.name", name.c_str(), nullptr),
          nullptr, 0);
        if (port) inputs.emplace(source, Input{std::move(name), port, channels});
        continue;
      }
      input->second.channels = channels;
      if (input->second.link) continue;
      const auto target = capturePorts.find(input->second.name);
      if (target == capturePorts.end()) continue;
      const auto output = std::to_string(source);
      const auto port = std::to_string(target->second);
      pw_properties* props = pw_properties_new(
        "link.output.node", prop(ports.at(source), "node.id"), "link.output.port", output.c_str(),
        "link.input.node", prop(ports.at(target->second), "node.id"), "link.input.port", port.c_str(),
        "link.passive", "true", nullptr);
      if (!props) continue;
      input->second.link = static_cast<pw_proxy*>(pw_core_create_object(core, "link-factory",
        PW_TYPE_INTERFACE_Link, PW_VERSION_LINK, &props->dict, 0));
      pw_properties_free(props);
    }
  }
};

void onClient(void* data, const pw_client_info* info) {
  auto& object = *static_cast<Object*>(data);
  if (!info->props || !(info->change_mask & PW_CLIENT_CHANGE_MASK_PROPS)) return;
  auto props = copyProps(info->props);
  if (object.seen && props == object.info) return;
  object.info = std::move(props);
  object.seen = true;
  object.capture->settle();
}

void onNode(void* data, const pw_node_info* info) {
  auto& object = *static_cast<Object*>(data);
  // The protocol marshals an empty dictionary for a state-only event.
  // Keep the identity and media class learned from the last props event.
  const bool propsChanged = (info->change_mask & PW_NODE_CHANGE_MASK_PROPS) && info->props;
  auto props = propsChanged ? copyProps(info->props) : object.info;
  const bool input = info->n_input_ports != 0;
  if (object.seen && props == object.info && object.input == input) return;
  object.info = std::move(props);
  object.seen = true;
  object.input = input;
  object.capture->settle();
}

const auto clientEvents = [] {
  pw_client_events events{};
  events.version = PW_VERSION_CLIENT_EVENTS;
  events.info = onClient;
  return events;
}();

const auto nodeEvents = [] {
  pw_node_events events{};
  events.version = PW_VERSION_NODE_EVENTS;
  events.info = onNode;
  return events;
}();

void onGlobal(void* data, uint32_t id, uint32_t, const char* type, uint32_t version, const spa_dict* props) {
  auto& capture = *static_cast<Capture*>(data);
  const bool client = std::strcmp(type, PW_TYPE_INTERFACE_Client) == 0;
  if (client || std::strcmp(type, PW_TYPE_INTERFACE_Node) == 0) {
    auto& object = capture.objects[id];
    object.capture = &capture;
    object.global = copyProps(props);
    object.client = client;
    const auto supported = client ? PW_VERSION_CLIENT : PW_VERSION_NODE;
    object.proxy = static_cast<pw_proxy*>(pw_registry_bind(capture.registry, id, type,
      std::min(version, static_cast<uint32_t>(supported)), 0));
    if (object.proxy) {
      if (client) {
        pw_client_add_listener(reinterpret_cast<pw_client*>(object.proxy), &object.listener, &clientEvents, &object);
      } else {
        pw_node_add_listener(reinterpret_cast<pw_node*>(object.proxy), &object.listener, &nodeEvents, &object);
      }
    }
  } else if (std::strcmp(type, PW_TYPE_INTERFACE_Port) == 0) {
    capture.ports[id] = copyProps(props);
  } else if (std::strcmp(type, PW_TYPE_INTERFACE_Link) == 0) {
    capture.graph[id] = copyProps(props);
  } else {
    return;
  }
  capture.settle();
}

void onRemove(void* data, uint32_t id) {
  auto& capture = *static_cast<Capture*>(data);
  const auto object = capture.objects.find(id);
  if (object != capture.objects.end()) {
    if (object->second.proxy) pw_proxy_destroy(object->second.proxy);
    capture.objects.erase(object);
  } else if (!capture.ports.erase(id) && !capture.graph.erase(id)) {
    return;
  }
  // Drop stale links even while the next registry round trip is pending.
  if (capture.ready) capture.reconcile(false);
  capture.settle();
}

void onDone(void* data, uint32_t id, int seq) {
  auto& capture = *static_cast<Capture*>(data);
  if (id != PW_ID_CORE || seq != capture.sync) return;
  capture.settled = true;
  if (!capture.ready) {
    capture.ready = true;
    std::fputs("{\"event\":\"format\",\"sampleRate\":48000,\"channels\":2,"
               "\"sampleFormat\":\"f32le\",\"interleaved\":true}\n", stderr);
  }
  capture.reconcile();
}

void onError(void* data, uint32_t id, int, int result, const char*) {
  auto& capture = *static_cast<Capture*>(data);
  if (id == PW_ID_CORE || result == -EPIPE) {
    capture.fail("PipeWire is unavailable or disconnected.");
  } else if (!capture.warned) {
    capture.warned = true;
    event("warning", "PipeWire rejected a graph object or capture link.");
  }
}

void onState(void* data, pw_filter_state, pw_filter_state state, const char*) {
  auto& capture = *static_cast<Capture*>(data);
  if (state == PW_FILTER_STATE_ERROR) capture.fail("PipeWire could not start the capture filter.");
  if (state == PW_FILTER_STATE_PAUSED) capture.settle();
}

void onProcess(void* data, spa_io_position* position) {
  auto& capture = *static_cast<Capture*>(data);
  if (!position || position->clock.rate.num != 1 || !position->clock.rate.denom
      || position->clock.duration > MaxQuantumFrames) return;
  // PipeWire 0.3.48 does not reliably deliver fresh DSP buffers through
  // the deferred main-loop callback. Process in the graph callback and
  // skip a quantum rather than blocking on a topology change.
  const std::unique_lock lock(capture.sampleMutex, std::try_to_lock);
  if (!lock.owns_lock()) return;
  const auto frames = static_cast<uint32_t>(position->clock.duration);
  // Each playback port has its own tap. Mix explicitly instead of relying
  // on multiple links feeding a single application DSP input in PipeWire.
  const bool captureAudio = capture.settled && frames != 0;
  if (captureAudio) capture.mixed.assign(frames, {});
  bool haveSamples = false;
  for (const auto& entry : capture.inputs) {
    const auto& input = entry.second;
    auto* buffer = pw_filter_dequeue_buffer(input.port);
    if (!buffer) continue;
    if (captureAudio && input.link && buffer->buffer->n_datas == 1) {
      const auto& audio = buffer->buffer->datas[0];
      if (audio.data && audio.chunk && !(audio.chunk->flags & SPA_CHUNK_FLAG_CORRUPTED)
          && audio.chunk->offset <= audio.maxsize && audio.chunk->offset % sizeof(float) == 0) {
        const auto size = std::min(audio.chunk->size, audio.maxsize - audio.chunk->offset);
        const auto count = std::min<size_t>(frames, size / sizeof(float));
        const auto* samples = static_cast<const float*>(audio.data) + audio.chunk->offset / sizeof(float);
        haveSamples |= count > 0;
        for (size_t i = 0; i < count; ++i) {
          if (input.channels & 1) capture.mixed[i][0] += samples[i];
          if (input.channels & 2) capture.mixed[i][1] += samples[i];
        }
      }
    }
    pw_filter_queue_buffer(input.port, buffer);
  }
  if (!haveSamples) {
    capture.rate = 0;
    return;
  }

  // DSP buffers run at the graph rate. Keep a phase accumulator and one
  // frame across callbacks to deliver continuous PCM at 48 kHz without
  // changing the rate of the user's playback graph.
  const auto rate = position->clock.rate.denom;
  if (rate != capture.rate) {
    capture.rate = rate;
    capture.phase = 0;
    capture.previous = capture.mixed.front();
  }
  std::array<float, 1024> interleaved;
  size_t used = 0;
  for (uint32_t i = 0; i < frames; ++i) {
    const auto& current = capture.mixed[i];
    capture.phase += 48000;
    while (capture.phase >= rate) {
      capture.phase -= rate;
      const float fraction = 1.0f - static_cast<float>(capture.phase) / 48000.0f;
      for (size_t channel = 0; channel < current.size(); ++channel) {
        interleaved[used++] = capture.previous[channel]
          + (current[channel] - capture.previous[channel]) * fraction;
      }
      if (used == interleaved.size()) {
        capture.writeFrames(interleaved.data(), used * sizeof(float));
        used = 0;
      }
    }
    capture.previous = current;
  }
  if (used) capture.writeFrames(interleaved.data(), used * sizeof(float));
  capture.lastAudio = Clock::now();
}

void onTimer(void* data, uint64_t) {
  auto& capture = *static_cast<Capture*>(data);
  pollfd output{STDOUT_FILENO, 0, 0};
  if (poll(&output, 1, 0) > 0 && (output.revents & (POLLERR | POLLHUP | POLLNVAL))) {
    capture.stop();
    return;
  }
  if (!capture.ready) return;
  const auto now = Clock::now();
  if (now - capture.lastAncestry >= std::chrono::milliseconds(250)) {
    capture.lastAncestry = now;
    capture.reconcile(capture.settled);
  }
  const std::lock_guard lock(capture.sampleMutex);
  if (capture.outputFailed) {
    capture.stop();
    return;
  }
  if (!capture.settled || capture.inputs.empty() || now - capture.lastAudio >= std::chrono::milliseconds(100)) {
    const std::array<float, SilenceFrames * 2> silence{};
    capture.writeFrames(silence.data(), sizeof(silence));
  }
}

int run(Capture& capture) {
  capture.main = pw_main_loop_new(nullptr);
  if (!capture.main) {
    event("error", "Unable to initialize PipeWire.");
    return 1;
  }
  auto* loop = pw_main_loop_get_loop(capture.main);
  auto* context = pw_context_new(loop, nullptr, 0);
  if (context) capture.core = pw_context_connect(context, nullptr, 0);
  const pw_core_events coreEvents = [] {
    pw_core_events events{};
    events.version = PW_VERSION_CORE_EVENTS;
    events.done = onDone;
    events.error = onError;
    return events;
  }();
  const pw_registry_events registryEvents{PW_VERSION_REGISTRY_EVENTS, onGlobal, onRemove};
  const pw_filter_events streamEvents = [] {
    pw_filter_events events{};
    events.version = PW_VERSION_FILTER_EVENTS;
    events.state_changed = onState;
    events.process = onProcess;
    return events;
  }();
  if (capture.core) {
    pw_core_add_listener(capture.core, &capture.coreListener, &coreEvents, &capture);
    capture.registry = pw_core_get_registry(capture.core, PW_VERSION_REGISTRY, 0);
    if (capture.registry) pw_registry_add_listener(capture.registry, &capture.registryListener, &registryEvents, &capture);
    capture.stream = pw_filter_new(capture.core, "VoiceRoom safe system audio", pw_properties_new(
      "media.type", "Audio", "media.category", "Capture", "media.role", "Screen",
      "node.autoconnect", "false", "node.dont-reconnect", "true", "node.want-driver", "true",
      "node.rate", "1/48000", nullptr));
  }
  if (!capture.registry || !capture.stream) {
    capture.fail("Unable to connect to the PipeWire audio server.");
  } else {
    // The filter owns its DSP ports directly. Link setup does not require
    // a session manager to configure a stream adapter.
    pw_filter_add_listener(capture.stream, &capture.streamListener, &streamEvents, &capture);
    capture.mixed.reserve(MaxQuantumFrames);
    if (pw_filter_connect(capture.stream, PW_FILTER_FLAG_RT_PROCESS, nullptr, 0) < 0) {
      capture.fail("Unable to connect the PipeWire capture stream.");
    } else {
      auto* timer = pw_loop_add_timer(loop, onTimer, &capture);
      timespec interval{0, 10'000'000};
      if (!timer || pw_loop_update_timer(loop, timer, &interval, &interval, false) < 0) {
        capture.fail("Unable to initialize the audio output timer.");
      } else {
        capture.settle();
        if (!capture.status && pw_main_loop_run(capture.main) < 0) capture.status = 1;
      }
      if (timer) pw_loop_destroy_source(loop, timer);
    }
  }
  if (capture.stream) pw_filter_set_active(capture.stream, false);
  {
    const std::lock_guard lock(capture.sampleMutex);
    capture.settled = false;
    for (auto& entry : capture.inputs) {
      if (entry.second.link) pw_proxy_destroy(entry.second.link);
      entry.second.link = nullptr;
    }
  }
  for (auto& entry : capture.objects) {
    if (entry.second.proxy) pw_proxy_destroy(entry.second.proxy);
  }
  if (capture.registry) pw_proxy_destroy(reinterpret_cast<pw_proxy*>(capture.registry));
  if (capture.stream) pw_filter_destroy(capture.stream);
  if (capture.core) pw_core_disconnect(capture.core);
  if (context) pw_context_destroy(context);
  pw_main_loop_destroy(capture.main);
  return capture.status;
}

}  // namespace

int main(int argc, char** argv) {
  Capture capture;
  if (argc != 4 || std::strcmp(argv[1], "--safe-system") != 0 || std::strcmp(argv[2], "--exclude-pid") != 0
      || (capture.excluded = number(argv[3])) <= 0) {
    event("error", "Expected --safe-system --exclude-pid <pid>.");
    return 1;
  }
  const pid_t parent = getppid();
  if (parent == 1 || prctl(PR_SET_PDEATHSIG, SIGTERM) < 0 || getppid() != parent) return 1;
  std::signal(SIGPIPE, SIG_IGN);
  const int flags = fcntl(STDOUT_FILENO, F_GETFL);
  if (flags < 0 || fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) < 0) return 1;
  pw_init(nullptr, nullptr);
  const int result = run(capture);
  pw_deinit();
  return result;
}

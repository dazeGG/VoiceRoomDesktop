
#include "Hotkeys.h"

#include <X11/Xlib.h>
#include <X11/extensions/XInput2.h>
#include <array>
#include <cerrno>
#include <dlfcn.h>
#include <linux/input-event-codes.h>
#include <map>
#include <poll.h>
#include <unistd.h>

namespace {

struct Library {
  void* handle;
  explicit Library(const char* name) : handle(dlopen(name, RTLD_NOW | RTLD_LOCAL)) {}
  ~Library() { if (handle) dlclose(handle); }
  template<class Function> Function get(const char* name) {
    return handle ? reinterpret_cast<Function>(dlsym(handle, name)) : nullptr;
  }
};

constexpr int XkbOffset = 8;
constexpr std::array<std::pair<int, unsigned>, 8> modifiers{{
  {KEY_LEFTCTRL, Ctrl}, {KEY_RIGHTCTRL, Ctrl}, {KEY_LEFTALT, Alt}, {KEY_RIGHTALT, Alt},
  {KEY_LEFTSHIFT, Shift}, {KEY_RIGHTSHIFT, Shift}, {KEY_LEFTMETA, Meta}, {KEY_RIGHTMETA, Meta}
}};

}  // namespace

void runX11(std::vector<Binding>& bindings) {
  Library x11("libX11.so.6");
  Library xi("libXi.so.6");
  const auto open = x11.get<decltype(&XOpenDisplay)>("XOpenDisplay");
  const auto close = x11.get<decltype(&XCloseDisplay)>("XCloseDisplay");
  const auto extension = x11.get<decltype(&XQueryExtension)>("XQueryExtension");
  const auto queryKeymap = x11.get<decltype(&XQueryKeymap)>("XQueryKeymap");
  const auto sync = x11.get<decltype(&XSync)>("XSync");
  const auto pending = x11.get<decltype(&XPending)>("XPending");
  const auto next = x11.get<decltype(&XNextEvent)>("XNextEvent");
  const auto getCookie = x11.get<decltype(&XGetEventData)>("XGetEventData");
  const auto freeCookie = x11.get<decltype(&XFreeEventData)>("XFreeEventData");
  const auto version = xi.get<decltype(&XIQueryVersion)>("XIQueryVersion");
  const auto select = xi.get<decltype(&XISelectEvents)>("XISelectEvents");
  if (!open || !close || !extension || !queryKeymap || !sync || !pending || !next
      || !getCookie || !freeCookie || !version || !select) {
    fail(bindings, "xinput2-unavailable");
    return;
  }
  Display* display = open(nullptr);
  if (!display) {
    fail(bindings, "x11-display-unavailable");
    return;
  }
  int opcode, firstEvent, firstError;
  int major = 2, minor = 1;
  unsigned char bits[XIMaskLen(XI_RawKeyRelease)]{};
  XISetMask(bits, XI_RawKeyPress);
  XISetMask(bits, XI_RawKeyRelease);
  XIEventMask mask{XIAllMasterDevices, static_cast<int>(sizeof(bits)), bits};
  if (!extension(display, "XInputExtension", &opcode, &firstEvent, &firstError)
      || version(display, &major, &minor) != Success || major < 2 || (major == 2 && minor < 1)
      || select(display, DefaultRootWindow(display), &mask, 1) != Success) {
    fail(bindings, "xinput2-unavailable");
    close(display);
    return;
  }
  sync(display, False);
  char initial[32]{};
  queryKeymap(display, initial);
  std::map<int, bool> down;
  for (const auto& entry : modifiers) down.emplace(entry.first, false);
  for (const auto& binding : bindings) {
    if (!binding.failure) down.emplace(binding.key, false);
  }
  for (auto& [key, pressed] : down) {
    const int code = key + XkbOffset;
    if (code < 256) pressed = (static_cast<unsigned char>(initial[code / 8]) & (1u << (code % 8))) != 0;
  }
  ready(bindings);
  pollfd fds[]{{STDIN_FILENO, POLLIN, 0}, {ConnectionNumber(display), POLLIN, 0}};
  for (;;) {
    while (pending(display)) {
      XEvent event;
      next(display, &event);
      auto& cookie = event.xcookie;
      if (event.type != GenericEvent || cookie.extension != opcode
          || (cookie.evtype != XI_RawKeyPress && cookie.evtype != XI_RawKeyRelease)
          || !getCookie(display, &cookie)) continue;
      const auto* raw = static_cast<XIRawEvent*>(cookie.data);
      const int key = raw->detail - XkbOffset;
      const bool pressed = cookie.evtype == XI_RawKeyPress;
      const bool repeat = (raw->flags & XIKeyRepeat) != 0;
      freeCookie(display, &cookie);

      const auto found = down.find(key);
      if (found == down.end() || repeat || found->second == pressed) continue;
      found->second = pressed;
      unsigned current = 0;
      for (const auto& [modifier, bit] : modifiers) {
        if (down.at(modifier)) current |= bit;
      }
      for (auto& binding : bindings) {
        if (binding.failure || binding.key != key) continue;
        if (!pressed || binding.mods == current) setActive(binding, pressed);
      }
    }
    const int result = poll(fds, 2, -1);
    if (result < 0 && errno == EINTR) continue;
    if (result < 0 || (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL))) break;
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) break;
    if (fds[0].revents & POLLIN) {
      char ignored[256];
      if (read(STDIN_FILENO, ignored, sizeof(ignored)) <= 0) break;
    }
  }
  release(bindings);
  close(display);
}

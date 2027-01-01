
#include "Hotkeys.h"

#include <algorithm>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <linux/input-event-codes.h>
#include <map>
#include <set>
#include <utility>

namespace {

using Key = std::pair<int, std::string>;

Key lookup(const std::string& code) {
  static const std::map<std::string, Key> keys{
    {"Escape", {KEY_ESC, "Escape"}}, {"Backspace", {KEY_BACKSPACE, "BackSpace"}},
    {"Tab", {KEY_TAB, "Tab"}}, {"Enter", {KEY_ENTER, "Return"}}, {"Space", {KEY_SPACE, "space"}},
    {"Minus", {KEY_MINUS, "minus"}}, {"Equal", {KEY_EQUAL, "equal"}},
    {"BracketLeft", {KEY_LEFTBRACE, "bracketleft"}}, {"BracketRight", {KEY_RIGHTBRACE, "bracketright"}},
    {"Semicolon", {KEY_SEMICOLON, "semicolon"}}, {"Quote", {KEY_APOSTROPHE, "apostrophe"}},
    {"Backquote", {KEY_GRAVE, "grave"}}, {"Backslash", {KEY_BACKSLASH, "backslash"}},
    {"Comma", {KEY_COMMA, "comma"}}, {"Period", {KEY_DOT, "period"}}, {"Slash", {KEY_SLASH, "slash"}},
    {"IntlBackslash", {KEY_102ND, "less"}}, {"IntlRo", {KEY_RO, "underscore"}}, {"IntlYen", {KEY_YEN, "yen"}},
    {"Home", {KEY_HOME, "Home"}}, {"End", {KEY_END, "End"}}, {"Insert", {KEY_INSERT, "Insert"}},
    {"Delete", {KEY_DELETE, "Delete"}}, {"PageUp", {KEY_PAGEUP, "Page_Up"}},
    {"PageDown", {KEY_PAGEDOWN, "Page_Down"}}, {"ArrowUp", {KEY_UP, "Up"}},
    {"ArrowDown", {KEY_DOWN, "Down"}}, {"ArrowLeft", {KEY_LEFT, "Left"}},
    {"ArrowRight", {KEY_RIGHT, "Right"}}, {"Pause", {KEY_PAUSE, "Pause"}},
    {"PrintScreen", {KEY_SYSRQ, "Print"}}, {"CapsLock", {KEY_CAPSLOCK, "Caps_Lock"}},
    {"ScrollLock", {KEY_SCROLLLOCK, "Scroll_Lock"}}, {"NumLock", {KEY_NUMLOCK, "Num_Lock"}},
    {"ContextMenu", {KEY_COMPOSE, "Menu"}},
    {"NumpadAdd", {KEY_KPPLUS, "KP_Add"}}, {"NumpadSubtract", {KEY_KPMINUS, "KP_Subtract"}},
    {"NumpadMultiply", {KEY_KPASTERISK, "KP_Multiply"}}, {"NumpadDivide", {KEY_KPSLASH, "KP_Divide"}},
    {"NumpadDecimal", {KEY_KPDOT, "KP_Decimal"}}, {"NumpadEnter", {KEY_KPENTER, "KP_Enter"}},
    {"NumpadEqual", {KEY_KPEQUAL, "KP_Equal"}}, {"NumpadComma", {KEY_KPCOMMA, "KP_Separator"}},
    {"AudioVolumeMute", {KEY_MUTE, "XF86AudioMute"}}, {"AudioVolumeDown", {KEY_VOLUMEDOWN, "XF86AudioLowerVolume"}},
    {"AudioVolumeUp", {KEY_VOLUMEUP, "XF86AudioRaiseVolume"}},
    {"MediaPlayPause", {KEY_PLAYPAUSE, "XF86AudioPlay"}}, {"MediaStop", {KEY_STOPCD, "XF86AudioStop"}},
    {"MediaTrackNext", {KEY_NEXTSONG, "XF86AudioNext"}}, {"MediaTrackPrevious", {KEY_PREVIOUSSONG, "XF86AudioPrev"}},
    {"BrowserBack", {KEY_BACK, "XF86Back"}}, {"BrowserForward", {KEY_FORWARD, "XF86Forward"}},
    {"BrowserRefresh", {KEY_REFRESH, "XF86Refresh"}}, {"BrowserStop", {KEY_STOP, "XF86Stop"}},
    {"BrowserSearch", {KEY_SEARCH, "XF86Search"}}, {"BrowserFavorites", {KEY_BOOKMARKS, "XF86Favorites"}},
    {"BrowserHome", {KEY_HOMEPAGE, "XF86HomePage"}}
  };
  if (code.size() == 4 && code.compare(0, 3, "Key") == 0 && code[3] >= 'A' && code[3] <= 'Z') {
    constexpr int letters[] = {KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I,
      KEY_J, KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T, KEY_U,
      KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z};
    return {letters[code[3] - 'A'], std::string(1, static_cast<char>(code[3] - 'A' + 'a'))};
  }
  if (code.size() == 6 && code.compare(0, 5, "Digit") == 0 && code[5] >= '0' && code[5] <= '9') {
    constexpr int digits[] = {KEY_0, KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9};
    return {digits[code[5] - '0'], code.substr(5)};
  }
  if (code.size() == 7 && code.compare(0, 6, "Numpad") == 0 && code[6] >= '0' && code[6] <= '9') {
    constexpr int digits[] = {KEY_KP0, KEY_KP1, KEY_KP2, KEY_KP3, KEY_KP4, KEY_KP5, KEY_KP6, KEY_KP7, KEY_KP8, KEY_KP9};
    return {digits[code[6] - '0'], "KP_" + code.substr(6)};
  }
  if (code.size() >= 2 && code.size() <= 3 && code[0] == 'F' && code[1] >= '1' && code[1] <= '9'
      && (code.size() == 2 || (code[2] >= '0' && code[2] <= '9'))) {
    const int n = std::atoi(code.c_str() + 1);
    constexpr int functionKeys[] = {KEY_F1, KEY_F2, KEY_F3, KEY_F4, KEY_F5, KEY_F6, KEY_F7, KEY_F8,
      KEY_F9, KEY_F10, KEY_F11, KEY_F12, KEY_F13, KEY_F14, KEY_F15, KEY_F16, KEY_F17, KEY_F18,
      KEY_F19, KEY_F20, KEY_F21, KEY_F22, KEY_F23, KEY_F24};
    if (n <= 24) return {functionKeys[n - 1], code};
  }
  const auto found = keys.find(code);
  return found == keys.end() ? Key{} : found->second;
}

const char* description(const std::string& action) {
  if (action == "mic-mute") return "Включить или выключить микрофон";
  if (action == "output-mute") return "Включить или выключить звук";
  if (action == "push-to-talk") return "Нажми и говори";
  return nullptr;
}

bool parseModifiers(const std::string& value, Binding& binding) {
  if (value == "-") return true;
  if (value.empty()) return false;
  for (const char modifier : value) {
    unsigned bit;
    switch (modifier) {
      case 'C': bit = Ctrl; break;
      case 'A': bit = Alt; break;
      case 'S': bit = Shift; break;
      case 'M': bit = Meta; break;
      default: return false;
    }
    if (binding.mods & bit) return false;
    binding.mods |= bit;
  }
  if (binding.mods & Ctrl) binding.trigger += "CTRL+";
  if (binding.mods & Alt) binding.trigger += "ALT+";
  if (binding.mods & Shift) binding.trigger += "SHIFT+";
  if (binding.mods & Meta) binding.trigger += "LOGO+";
  return true;
}

}  // namespace

void ready(const std::vector<Binding>& bindings) {
  std::fputs("{\"event\":\"ready\",\"registered\":[", stdout);
  const char* separator = "";
  for (const auto& binding : bindings) {
    if (binding.failure) continue;
    std::printf("%s\"%s\"", separator, binding.action.c_str());
    separator = ",";
  }
  std::fputs("],\"failed\":[", stdout);
  separator = "";
  for (const auto& binding : bindings) {
    if (!binding.failure) continue;
    std::printf("%s{\"action\":\"%s\",\"reason\":\"%s\"}", separator, binding.action.c_str(), binding.failure);
    separator = ",";
  }
  std::puts("]}");
  std::fflush(stdout);
}

void setActive(Binding& binding, bool pressed) {
  if (binding.active == pressed) return;
  binding.active = pressed;
  std::printf("{\"event\":\"hotkey\",\"action\":\"%s\",\"phase\":\"%s\"}\n",
              binding.action.c_str(), pressed ? "pressed" : "released");
  std::fflush(stdout);
}

void release(std::vector<Binding>& bindings) {
  for (auto& binding : bindings) setActive(binding, false);
}

void fail(std::vector<Binding>& bindings, const char* reason) {
  for (auto& binding : bindings) {
    if (!binding.failure) binding.failure = reason;
  }
  ready(bindings);
}

int main(int argc, char** argv) {
  std::vector<Binding> bindings;
  std::set<std::pair<int, unsigned>> chords;
  std::string appId = "ru.dazinho.voiceroom";
  bool rebind = false;
  for (int i = 1; i + 1 < argc; i += 2) {
    const std::string option = argv[i];
    const std::string value = argv[i + 1];
    if (option == "--app-id") {
      appId = value;
      continue;
    }
    if (option == "--rebind") {
      rebind = value == "true";
      continue;
    }
    if (option != "--binding") continue;
    const auto first = value.find('|');
    const auto second = first == std::string::npos ? first : value.find('|', first + 1);
    Binding binding;
    binding.action = value.substr(0, first);
    binding.description = description(binding.action);
    if (!binding.description || std::any_of(bindings.begin(), bindings.end(), [&](const Binding& existing) {
      return existing.action == binding.action;
    })) continue;
    if (second == std::string::npos) {
      binding.failure = "unsupported-key";
    } else {
      auto [key, symbol] = lookup(value.substr(first + 1, second - first - 1));
      binding.key = key;
      if (!key || !parseModifiers(value.substr(second + 1), binding)) {
        binding.failure = "unsupported-key";
      } else if (!chords.emplace(key, binding.mods).second) {
        binding.failure = "duplicate-binding";
      } else {
        binding.trigger += symbol;
      }
    }
    bindings.push_back(binding);
  }

  if (std::none_of(bindings.begin(), bindings.end(), [](const Binding& binding) { return !binding.failure; })) {
    ready(bindings);
    return 0;
  }
  // With the parent gone, either the next stdout write or stdin EOF exits the helper.
  std::signal(SIGPIPE, SIG_DFL);
  const char* type = std::getenv("XDG_SESSION_TYPE");
  const char* waylandDisplay = std::getenv("WAYLAND_DISPLAY");
  if ((type && std::string(type) == "wayland") || ((!type || std::string(type) != "x11") && waylandDisplay && *waylandDisplay)) {
    runPortal(bindings, appId, rebind);
  } else {
    runX11(bindings);
  }
  release(bindings);
  return 0;
}


#pragma once

#include <string>
#include <vector>

enum Modifier { Ctrl = 1, Alt = 2, Shift = 4, Meta = 8 };

struct Binding {
  std::string action;
  int key = 0;
  unsigned mods = 0;
  std::string trigger;
  const char* description = "";
  const char* failure = nullptr;
  bool active = false;
};

void ready(const std::vector<Binding>& bindings);
void setActive(Binding& binding, bool pressed);
void release(std::vector<Binding>& bindings);
void fail(std::vector<Binding>& bindings, const char* reason);
void runX11(std::vector<Binding>& bindings);
void runPortal(std::vector<Binding>& bindings, const std::string& appId, bool rebind);

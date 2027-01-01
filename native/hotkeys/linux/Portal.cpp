
#include "Hotkeys.h"

#include <gio/gio.h>
#include <glib-unix.h>
#include <unistd.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <set>

namespace {

constexpr char Desktop[] = "org.freedesktop.portal.Desktop";
constexpr char DesktopPath[] = "/org/freedesktop/portal/desktop";
constexpr char Shortcuts[] = "org.freedesktop.portal.GlobalShortcuts";
constexpr char Request[] = "org.freedesktop.portal.Request";
constexpr char Session[] = "org.freedesktop.portal.Session";
constexpr char Registry[] = "org.freedesktop.host.portal.Registry";
constexpr int CallTimeoutMs = 2000;
using Variant = std::unique_ptr<GVariant, decltype(&g_variant_unref)>;

GVariant* options(const char* token, bool createSession = false) {
  GVariantBuilder builder;
  g_variant_builder_init(&builder, G_VARIANT_TYPE_VARDICT);
  g_variant_builder_add(&builder, "{sv}", "handle_token", g_variant_new_string(token));
  if (createSession) {
    g_variant_builder_add(&builder, "{sv}", "session_handle_token", g_variant_new_string("voiceroom"));
  }
  return g_variant_builder_end(&builder);
}

struct Portal {
  std::vector<Binding>& bindings;
  GMainLoop* loop = g_main_loop_new(nullptr, FALSE);
  GDBusConnection* bus = nullptr;
  guint responseSignal = 0;
  guint shortcutsSignal = 0;
  guint closedSignal = 0;
  guint busWatch = 0;
  guint stdinWatch = 0;
  std::string session;
  std::string request;
  Variant response{nullptr, g_variant_unref};
  guint32 responseCode = 2;
  bool stopping = false;
  bool registered = false;

  explicit Portal(std::vector<Binding>& requested) : bindings(requested) {}

  ~Portal() {
    if (stdinWatch) g_source_remove(stdinWatch);
    if (bus) {
      if (busWatch) g_bus_unwatch_name(busWatch);
      for (guint signal : {responseSignal, shortcutsSignal, closedSignal}) {
        if (signal) g_dbus_connection_signal_unsubscribe(bus, signal);
      }
      if (!request.empty()) call(request.c_str(), Request, "Close", nullptr, nullptr);
      if (!session.empty()) call(session.c_str(), Session, "Close", nullptr, nullptr);
      g_object_unref(bus);
    }
    g_main_loop_unref(loop);
  }

  Variant call(const char* path, const char* interface, const char* method, GVariant* args,
               const GVariantType* type, GError** error = nullptr) const {
    return Variant(g_dbus_connection_call_sync(bus, Desktop, path, interface, method, args, type,
                                              G_DBUS_CALL_FLAGS_NONE, CallTimeoutMs, nullptr, error),
                   g_variant_unref);
  }

  void stop() {
    stopping = true;
    g_main_loop_quit(loop);
  }

  static gboolean onStdin(gint fd, GIOCondition condition, gpointer data) {
    auto& portal = *static_cast<Portal*>(data);
    char ignored[256];
    if ((condition & (G_IO_HUP | G_IO_ERR | G_IO_NVAL)) || read(fd, ignored, sizeof(ignored)) <= 0) {
      portal.stdinWatch = 0;
      portal.stop();
      return G_SOURCE_REMOVE;
    }
    return G_SOURCE_CONTINUE;
  }

  static void onResponse(GDBusConnection*, const gchar*, const gchar* path, const gchar*,
                         const gchar*, GVariant* parameters, gpointer data) {
    auto& portal = *static_cast<Portal*>(data);
    if (portal.request != path || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(ua{sv})"))) return;
    GVariant* results = nullptr;
    g_variant_get(parameters, "(u@a{sv})", &portal.responseCode, &results);
    portal.response.reset(results);
    portal.request.clear();
    g_main_loop_quit(portal.loop);
  }

  static void onShortcut(GDBusConnection*, const gchar*, const gchar*, const gchar*,
                         const gchar* signal, GVariant* parameters, gpointer data) {
    auto& portal = *static_cast<Portal*>(data);
    if (!portal.registered || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(osta{sv})"))) return;
    const bool pressed = std::strcmp(signal, "Activated") == 0;
    if (!pressed && std::strcmp(signal, "Deactivated") != 0) return;
    const gchar* handle = nullptr;
    const gchar* action = nullptr;
    g_variant_get_child(parameters, 0, "&o", &handle);
    if (portal.session != handle) return;
    g_variant_get_child(parameters, 1, "&s", &action);
    for (auto& binding : portal.bindings) {
      if (!binding.failure && binding.action == action) setActive(binding, pressed);
    }
  }

  static void onClosed(GDBusConnection*, const gchar*, const gchar* path, const gchar*,
                       const gchar*, GVariant*, gpointer data) {
    auto& portal = *static_cast<Portal*>(data);
    if (portal.session == path) {
      portal.session.clear();
      portal.stop();
    }
  }

  static void onVanished(GDBusConnection*, const gchar*, gpointer data) {
    static_cast<Portal*>(data)->stop();
  }

  bool makeRequest(const char* method, GVariant* args) {
    response.reset();
    responseCode = 2;
    auto reply = call(DesktopPath, Shortcuts, method, args, G_VARIANT_TYPE("(o)"));
    if (!reply) return false;
    const gchar* path = nullptr;
    g_variant_get(reply.get(), "(&o)", &path);
    request = path;
    // The signal subscription already exists. Its callback is dispatched on
    // this main context after the synchronous method returns the request path.
    g_main_loop_run(loop);
    return !stopping && response && responseCode == 0;
  }

  std::set<std::string> actions() const {
    std::set<std::string> ids;
    if (!response) return ids;
    Variant shortcuts(g_variant_lookup_value(response.get(), "shortcuts", G_VARIANT_TYPE("a(sa{sv})")),
                      g_variant_unref);
    if (!shortcuts) return ids;
    GVariantIter iter;
    g_variant_iter_init(&iter, shortcuts.get());
    const gchar* action;
    GVariant* props;
    while (g_variant_iter_next(&iter, "(&s@a{sv})", &action, &props)) {
      ids.emplace(action);
      g_variant_unref(props);
    }
    return ids;
  }

  const char* start(const std::string& appId) {
    bus = g_bus_get_sync(G_BUS_TYPE_SESSION, nullptr, nullptr);
    if (!bus) return "portal-unavailable";
    GError* error = nullptr;
    const auto registration = call(DesktopPath, Registry, "Register",
      g_variant_new("(s@a{sv})", appId.c_str(), g_variant_new_array(G_VARIANT_TYPE("{sv}"), nullptr, 0)),
      G_VARIANT_TYPE_UNIT, &error);
    if (!registration) {
      const bool absent = g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_METHOD)
        || g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_UNKNOWN_INTERFACE);
      const bool noService = g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_SERVICE_UNKNOWN)
        || g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_NAME_HAS_NO_OWNER);
      g_clear_error(&error);
      if (!absent) return noService ? "portal-unavailable" : "portal-app-id-registration-failed";
    }

    stdinWatch = g_unix_fd_add(STDIN_FILENO, static_cast<GIOCondition>(G_IO_IN | G_IO_HUP | G_IO_ERR | G_IO_NVAL),
                               onStdin, this);
    responseSignal = g_dbus_connection_signal_subscribe(bus, Desktop, Request, "Response", nullptr, nullptr,
                                                       G_DBUS_SIGNAL_FLAGS_NONE, onResponse, this, nullptr);
    busWatch = g_bus_watch_name_on_connection(bus, Desktop, G_BUS_NAME_WATCHER_FLAGS_NONE,
                                             nullptr, onVanished, this, nullptr);
    if (!makeRequest("CreateSession", g_variant_new("(@a{sv})", options("create", true)))) {
      return "portal-global-shortcuts-unavailable";
    }
    Variant handle(g_variant_lookup_value(response.get(), "session_handle", nullptr), g_variant_unref);
    if (!handle || (!g_variant_is_of_type(handle.get(), G_VARIANT_TYPE_STRING)
        && !g_variant_is_of_type(handle.get(), G_VARIANT_TYPE_OBJECT_PATH))) return "portal-session-failed";
    session = g_variant_get_string(handle.get(), nullptr);
    if (!g_variant_is_object_path(session.c_str())) {
      session.clear();
      return "portal-session-failed";
    }
    shortcutsSignal = g_dbus_connection_signal_subscribe(bus, Desktop, Shortcuts, nullptr, DesktopPath, nullptr,
                                                        G_DBUS_SIGNAL_FLAGS_NONE, onShortcut, this, nullptr);
    closedSignal = g_dbus_connection_signal_subscribe(bus, Desktop, Session, "Closed", session.c_str(), nullptr,
                                                     G_DBUS_SIGNAL_FLAGS_NONE, onClosed, this, nullptr);
    return nullptr;
  }

  const char* configure(bool rebind) {
    std::set<std::string> requested;
    for (const auto& binding : bindings) {
      if (!binding.failure) requested.insert(binding.action);
    }
    std::set<std::string> existing;
    if (makeRequest("ListShortcuts", g_variant_new("(o@a{sv})", session.c_str(), options("list")))) {
      existing = actions();
    }
    if (stopping) return "portal-session-closed";

    // Compositors own the assigned trigger. ListShortcuts reports display
    // labels, so use action IDs to reuse desktop-approved shortcuts.
    if (rebind || !std::includes(existing.begin(), existing.end(), requested.begin(), requested.end())) {
      GVariantBuilder keys;
      g_variant_builder_init(&keys, G_VARIANT_TYPE("a(sa{sv})"));
      for (const auto& binding : bindings) {
        if (binding.failure) continue;
        GVariantBuilder props;
        g_variant_builder_init(&props, G_VARIANT_TYPE_VARDICT);
        g_variant_builder_add(&props, "{sv}", "description", g_variant_new_string(binding.description));
        g_variant_builder_add(&props, "{sv}", "preferred_trigger", g_variant_new_string(binding.trigger.c_str()));
        g_variant_builder_add(&keys, "(s@a{sv})", binding.action.c_str(), g_variant_builder_end(&props));
      }
      if (!makeRequest("BindShortcuts", g_variant_new("(o@a(sa{sv})s@a{sv})", session.c_str(),
                         g_variant_builder_end(&keys), "", options("bind")))) {
        return responseCode == 1 ? "portal-shortcuts-denied" : "portal-shortcuts-registration-failed";
      }
      existing = actions();
    }
    for (auto& binding : bindings) {
      if (!binding.failure && !existing.count(binding.action)) binding.failure = "portal-shortcut-unassigned";
    }
    return nullptr;
  }
};

}  // namespace

void runPortal(std::vector<Binding>& bindings, const std::string& appId, bool rebind) {
  Portal portal(bindings);
  const char* reason = portal.start(appId);
  if (!reason) reason = portal.configure(rebind);
  if (portal.stopping) return;
  if (reason) {
    fail(bindings, reason);
    return;
  }
  ready(bindings);
  portal.registered = true;
  if (std::any_of(bindings.begin(), bindings.end(), [](const Binding& binding) { return !binding.failure; })) {
    g_main_loop_run(portal.loop);
  }
  release(bindings);
}

use livekit::{
    rtc_engine::lk_runtime::LkRuntime,
    webrtc::peer_connection_factory::native::PeerConnectionFactoryExt, PlatformAudio,
};
use serde::Serialize;
use serde_json::{json, Value};
#[cfg(windows)]
use std::ffi::{c_char, c_void, CStr};
use std::time::{Duration, Instant};

#[cfg(windows)]
extern "C" {
    fn voice_active_audio_sessions(capture: bool) -> i32;
    fn voice_render_endpoint_sessions(id: *const u16) -> i32;
    fn voice_list_endpoints(
        capture: bool,
        context: *mut c_void,
        append: extern "C" fn(*mut c_void, *const c_char, *const c_char, bool),
    ) -> bool;
}

const OUTPUT_NOT_RENDERING: &str = "output-not-rendering";
const SELECTED_OUTPUT_UNAVAILABLE: &str = "selected-output-unavailable";

#[derive(Serialize)]
#[cfg_attr(feature = "receive-test", derive(serde::Deserialize))]
#[serde(rename_all = "camelCase")]
struct Endpoint {
    id: String,
    name: String,
    is_default: bool,
}

fn endpoints(capture: bool) -> Result<Vec<Endpoint>, &'static str> {
    #[cfg(feature = "receive-test")]
    if capture && std::env::var_os("VR_VOICE_TEST_VIRTUAL_OUTPUTS").is_some() {
        let path = std::env::var_os("VR_VOICE_TEST_INPUTS").ok_or("device-unavailable")?;
        let snapshot = std::fs::read(path).map_err(|_| "device-unavailable")?;
        return serde_json::from_slice(&snapshot).map_err(|_| "device-unavailable");
    }
    #[cfg(feature = "receive-test")]
    if let Some(path) = std::env::var_os("VR_VOICE_TEST_ENDPOINTS") {
        // This deliberately stalled fixture exercises a driver call that never
        // returns before the supervisor retires the helper.
        if std::path::Path::new(&path).with_extension("hang").exists() {
            let _ = std::fs::write(std::path::Path::new(&path).with_extension("blocked"), []);
            std::thread::sleep(Duration::from_secs(30));
        }
        let snapshot = std::fs::read(path).map_err(|_| "device-unavailable")?;
        return serde_json::from_slice(&snapshot).map_err(|_| "device-unavailable");
    }
    #[cfg(windows)]
    {
        extern "C" fn append(
            context: *mut c_void,
            id: *const c_char,
            name: *const c_char,
            is_default: bool,
        ) {
            // The enumerator calls synchronously and owns both strings until this returns.
            let outputs = unsafe { &mut *context.cast::<Vec<Endpoint>>() };
            let read = |value| {
                unsafe { CStr::from_ptr(value) }
                    .to_string_lossy()
                    .into_owned()
            };
            outputs.push(Endpoint {
                id: read(id),
                name: read(name),
                is_default,
            });
        }

        let mut outputs = Vec::<Endpoint>::new();
        if unsafe { voice_list_endpoints(capture, (&raw mut outputs).cast(), append) } {
            return Ok(outputs);
        }
    }
    Err("device-unavailable")
}

pub fn list_outputs() -> Result<Value, &'static str> {
    Ok(json!({ "outputs": endpoints(false)? }))
}

pub fn list_inputs() -> Result<Value, &'static str> {
    Ok(json!({ "inputs": endpoints(true)? }))
}

pub fn input_endpoint(selected: Option<&str>) -> Result<String, &'static str> {
    find_input(selected)?.ok_or("input-unavailable")
}

// `None` means the list was read and holds no such microphone; an error means
// it could not be read.
pub fn find_input(selected: Option<&str>) -> Result<Option<String>, &'static str> {
    Ok(endpoints(true)
        .map_err(|_| "input-unavailable")?
        .into_iter()
        .find(|endpoint| {
            selected.map_or(endpoint.is_default, |id| {
                endpoint.id.eq_ignore_ascii_case(id)
            })
        })
        .map(|endpoint| endpoint.id))
}

pub fn active_sessions(capture: bool) -> Option<i32> {
    #[cfg(windows)]
    {
        let count = unsafe { voice_active_audio_sessions(capture) };
        (count >= 0).then_some(count)
    }
    #[cfg(not(windows))]
    {
        let _ = capture;
        None
    }
}

// Leave a working fallback undisturbed between retries of a listed but unusable endpoint.
const RESTORE_RETRY: Duration = Duration::from_secs(5);
const OUTPUT_RECOVERY: Duration = Duration::from_secs(30);

fn missing_output_since(
    previous: Option<Instant>,
    muted: bool,
    route: &Route,
    now: Instant,
) -> Option<Instant> {
    (!muted && route.effective.is_none()).then(|| previous.unwrap_or(now))
}

#[derive(Default, PartialEq, Eq)]
struct Route {
    default: Option<String>,
    effective: Option<String>,
    fallback: Option<&'static str>,
}

impl Route {
    fn activate(
        selected: Option<&str>,
        outputs: &[Endpoint],
        skip_explicit: bool,
        mut open: impl FnMut(&str) -> bool,
    ) -> Self {
        let default = outputs.iter().find(|endpoint| endpoint.is_default);
        let explicit = selected.and_then(|id| {
            outputs
                .iter()
                .find(|endpoint| endpoint.id.eq_ignore_ascii_case(id))
        });
        let available = explicit.filter(|_| !skip_explicit);
        let effective = available.filter(|endpoint| open(&endpoint.id)).or_else(|| {
            default.filter(|endpoint| {
                explicit.is_none_or(|requested| requested.id != endpoint.id) && open(&endpoint.id)
            })
        });
        let fallback = selected.is_some()
            && effective.is_none_or(|endpoint| {
                !selected
                    .unwrap_or_default()
                    .eq_ignore_ascii_case(&endpoint.id)
            });
        Self {
            effective: effective.map(|endpoint| endpoint.id.clone()),
            default: default.map(|endpoint| endpoint.id.clone()),
            fallback: fallback.then_some(SELECTED_OUTPUT_UNAVAILABLE),
        }
    }
}

fn render_sessions(id: &str) -> i32 {
    #[cfg(windows)]
    {
        let wide: Vec<_> = id.encode_utf16().chain([0]).collect();
        // MMDevice reads the null-terminated endpoint ID synchronously.
        unsafe { voice_render_endpoint_sessions(wide.as_ptr()) }
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        -1
    }
}

fn set_playout(enabled: bool) {
    // Synthetic playout keeps RTP and stats running while muted.
    LkRuntime::instance()
        .pc_factory()
        .set_adm_playout_enabled(enabled);
}

fn healthy(id: &str, expect_render: bool) -> bool {
    #[cfg(feature = "receive-test")]
    if id.starts_with("test-output:") && std::env::var_os("VR_VOICE_TEST_ENDPOINTS").is_some() {
        // Like a WASAPI endpoint, a virtual one has no render session while
        // WebRTC playout is stopped.
        return !expect_render || playout_started();
    }
    let sessions = render_sessions(id);
    sessions >= i32::from(expect_render)
}

fn playout_started() -> bool {
    LkRuntime::instance().pc_factory().playout_started()
}

// Whether the open endpoint owes completed pulls. WebRTC stops playout when its
// last receive stream is removed, and pulls stop with it, which says nothing
// about the device. The browser mix needs the clock regardless, so it starts
// playout again and keeps expecting pulls whether or not that worked.
fn pulls_due(browser: bool, playing: bool, restart: impl FnOnce()) -> bool {
    if !playing && browser {
        restart();
    }
    playing || browser
}

#[derive(Default)]
struct RenderProgress {
    pulls: u64,
    generation: u64,
    last_progress: Option<Instant>,
    restarting: bool,
}

impl RenderProgress {
    fn observe(&mut self, pulls: u64, age: Duration, now: Instant) {
        if pulls > self.pulls {
            self.restarting = false;
            self.last_progress = Some(now.checked_sub(age).unwrap_or(now));
        } else if self.last_progress.is_none() {
            self.last_progress = Some(now);
        }
        self.pulls = pulls;
    }

    fn reopened(&mut self) {
        // Each installed ReceiveTransport starts at zero. Opening one does not
        // prove a completed pull or extend the ongoing recovery deadline.
        self.generation += 1;
        self.pulls = 0;
    }

    // A restarted playout gets the whole deadline to deliver its first pull,
    // once: restarting again without a pull does not extend it.
    fn restarted(&mut self, now: Instant) {
        if !self.restarting {
            self.restarting = true;
            self.last_progress = Some(now);
        }
    }

    fn disarm(&mut self) {
        self.last_progress = None;
    }

    fn stalled(&self, now: Instant) -> bool {
        self.last_progress
            .is_some_and(|at| now.duration_since(at) >= Duration::from_secs(2))
    }
}

pub struct Output {
    browser_playout: bool,
    progress: RenderProgress,
    platform: PlatformAudio,
    selected: Option<String>,
    route: Route,
    outputs: Vec<Endpoint>,
    muted: bool,
    retry_explicit_after: Option<Instant>,
    missing_since: Option<Instant>,
    platform_id: Option<String>,
}

impl Output {
    pub fn new(device: Option<String>) -> Result<Self, &'static str> {
        let platform = PlatformAudio::new().map_err(|_| "device-unavailable")?;
        // PlatformAudio enables recording on acquisition. Turn it off before
        // creating a room or peer connection.
        LkRuntime::instance()
            .pc_factory()
            .set_adm_recording_enabled(false);
        set_playout(false);
        let mut output = Self {
            browser_playout: false,
            progress: RenderProgress::default(),
            platform,
            selected: device,
            route: Route::default(),
            outputs: Vec::new(),
            muted: true,
            retry_explicit_after: None,
            missing_since: None,
            platform_id: None,
        };
        output.refresh(false);
        Ok(output)
    }

    pub fn set_device(&mut self, selected: Option<String>, expect_render: bool) {
        self.selected = selected;
        self.retry_explicit_after = None;
        self.refresh(expect_render);
    }

    pub fn poll_device(&mut self, expect_render: bool) -> Result<bool, &'static str> {
        let changed = self.refresh(expect_render);
        if self.browser_playout && !self.muted && self.platform_id.is_none() {
            return Err(OUTPUT_NOT_RENDERING);
        }
        if self.platform_id.is_some() && self.progress.stalled(Instant::now()) {
            return Err(OUTPUT_NOT_RENDERING);
        }
        if self
            .missing_since
            .is_some_and(|since| since.elapsed() >= OUTPUT_RECOVERY)
        {
            return Err(OUTPUT_NOT_RENDERING);
        }
        Ok(changed)
    }

    fn refresh(&mut self, expect_render: bool) -> bool {
        let now = Instant::now();
        let mut expect_render = expect_render && !self.muted;
        let mut restarted = false;
        if expect_render && self.platform_id.is_some() {
            expect_render = pulls_due(self.browser_playout, playout_started(), || {
                let runtime = LkRuntime::instance();
                let factory = runtime.pc_factory();
                factory.init_playout();
                factory.start_playout();
                restarted = true;
            });
        }
        if expect_render && self.platform_id.is_some() {
            // Read the active transport before a health probe can replace it.
            let mut age_ms = -1;
            let pulls = LkRuntime::instance()
                .pc_factory()
                .receive_output_pulls(&mut age_ms);
            self.progress.observe(
                pulls,
                Duration::from_millis(age_ms.max(0) as u64),
                Instant::now(),
            );
            if restarted {
                self.progress.restarted(Instant::now());
            }
        } else {
            self.progress.disarm();
        }
        // A failed enumeration says nothing about any device. Route from the
        // last list that was read and leave the open endpoint unprobed until
        // the next poll; render progress still catches one that has died.
        let scan = endpoints(false);
        let scanned = scan.is_ok();
        let outputs = scan.unwrap_or_else(|_| std::mem::take(&mut self.outputs));
        let listed = |id: &str| {
            outputs
                .iter()
                .any(|endpoint| endpoint.id.eq_ignore_ascii_case(id))
        };
        let current = self
            .platform_id
            .as_deref()
            .filter(|id| !scanned || listed(id) && healthy(id, expect_render));
        let skip_explicit = (self.muted || current.is_some())
            && self.retry_explicit_after.is_some_and(|retry| now < retry);
        let selected = self.selected.as_deref();
        let mut route = Route::activate(selected, &outputs, skip_explicit, |id| {
            if self.muted || current == Some(id) {
                return true;
            }
            let opened = LkRuntime::instance().pc_factory().switch_receive_output(id);
            if opened {
                self.progress.reopened();
            }
            opened
        });
        // A communications-default change may be reported before the new device
        // is usable. Keep the currently working endpoint during that transition.
        if let (None, Some(current)) = (&route.effective, current) {
            route.effective = Some(current.to_owned());
            route.fallback = selected
                .filter(|id| !id.eq_ignore_ascii_case(current))
                .map(|_| SELECTED_OUTPUT_UNAVAILABLE);
        }
        self.retry_explicit_after = if route.fallback.is_some() && selected.is_some_and(listed) {
            if skip_explicit {
                self.retry_explicit_after
            } else {
                Some(now + RESTORE_RETRY)
            }
        } else {
            None
        };

        self.platform_id = if self.muted {
            None
        } else {
            route.effective.clone()
        };
        if route.effective.is_none() {
            set_playout(false);
        }
        self.missing_since = missing_output_since(self.missing_since, self.muted, &route, now);
        let changed = self.route != route;
        self.route = route;
        self.outputs = outputs;
        changed
    }

    pub fn mute(&mut self) {
        self.missing_since = None;
        self.progress.disarm();
        set_playout(false);
        self.muted = true;
        self.platform_id = None;
    }

    pub fn unmute(&mut self, expect_render: bool) {
        self.muted = false;
        self.retry_explicit_after = None;
        self.refresh(expect_render);
    }

    pub fn health(&self) -> Value {
        let mut last_pull_age_ms = -1;
        let capture_sessions = active_sessions(true);
        let render_sessions = active_sessions(false);
        let pulls = self.platform_id.as_ref().map(|_| {
            LkRuntime::instance()
                .pc_factory()
                .receive_output_pulls(&mut last_pull_age_ms)
        });
        json!({
            "playoutRunning": playout_started(),
            "captureSessions": capture_sessions,
            "renderSessions": render_sessions,
            "renderGeneration": self.progress.generation,
            "renderPulls": pulls,
            "lastRenderPullAgeMs": u64::try_from(last_pull_age_ms).ok()
        })
    }

    // A companion can be the only audible source. No remote microphone is
    // required to start the ADM clock. Qualify an actual completed platform
    // pull before allowing Chromium to relinquish its speaker.
    pub fn qualify_browser_playout(&mut self) -> Result<(), &'static str> {
        self.browser_playout = true;
        if self.muted {
            return Ok(());
        }
        let runtime = LkRuntime::instance();
        let factory = runtime.pc_factory();
        let mut age = -1;
        let initial = factory.receive_output_pulls(&mut age);
        if self.platform_id.is_none() {
            return Err(OUTPUT_NOT_RENDERING);
        }
        if initial > 0 && (0..=50).contains(&age) {
            return Ok(());
        }
        if !factory.playout_is_initialized() && !factory.init_playout() || !factory.start_playout()
        {
            return Err(OUTPUT_NOT_RENDERING);
        }
        let deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < deadline {
            if factory.receive_output_pulls(&mut age) > initial {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Err(OUTPUT_NOT_RENDERING)
    }

    pub fn end_browser_playout(&mut self) {
        self.browser_playout = false;
    }

    pub fn state(&self) -> Value {
        json!({
            "outputDevice": self.selected,
            "effectiveOutputDevice": self.route.effective,
            "defaultOutputDevice": self.route.default,
            "fallback": self.route.fallback,
            "muted": self.muted,
            "captureEnabled": LkRuntime::instance().pc_factory().adm_recording_enabled(),
            "captureInitialized": self.platform.is_recording_initialized(),
            "outputs": self.outputs
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_output_while_deafened_does_not_consume_recovery_time() {
        let start = Instant::now();
        let route = Route::default();
        let before_deafen = missing_output_since(None, false, &route, start);
        let muted = missing_output_since(before_deafen, true, &route, start);
        let unmute = start + OUTPUT_RECOVERY + Duration::from_secs(5);
        assert!(missing_output_since(muted, true, &route, unmute).is_none());
        assert_eq!(
            missing_output_since(muted, false, &route, unmute),
            Some(unmute)
        );
    }

    #[test]
    fn repeated_successful_reopens_without_playout_expire() {
        let start = Instant::now();
        let mut progress = RenderProgress::default();
        progress.observe(15, Duration::ZERO, start);
        for second in 1..=2 {
            progress.reopened();
            let now = start + Duration::from_secs(second);
            progress.observe(0, Duration::ZERO, now);
            assert_eq!(progress.stalled(now), second == 2);
        }
    }

    #[test]
    fn the_browser_mix_expects_pulls_even_when_playout_did_not_restart() {
        let mut restarts = 0;
        // `playing` was read before a restart that may not bring playout up.
        assert!(pulls_due(true, false, || restarts += 1));
        assert_eq!(restarts, 1);
        assert!(pulls_due(true, true, || restarts += 1));
        assert!(pulls_due(false, true, || restarts += 1));
        assert!(!pulls_due(false, false, || restarts += 1));
        assert_eq!(restarts, 1);
    }

    #[test]
    fn a_restart_gets_one_deadline_to_deliver_a_pull() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut progress = RenderProgress::default();
        progress.observe(10, Duration::ZERO, start);
        progress.restarted(at(5));
        assert!(!progress.stalled(at(6)));
        // A device that stays dead is not excused by restarting it again.
        progress.restarted(at(6));
        assert!(progress.stalled(at(7)));
        progress.observe(11, Duration::ZERO, at(8));
        progress.restarted(at(12));
        assert!(!progress.stalled(at(13)));
    }

    #[test]
    fn a_completed_pull_keeps_its_callback_time_across_slow_observation() {
        let start = Instant::now();
        let mut progress = RenderProgress::default();
        progress.observe(1, Duration::from_secs(2), start + Duration::from_secs(2));
        assert!(progress.stalled(start + Duration::from_secs(2)));
    }

    #[test]
    fn new_generation_completed_pulls_extend_playout_deadline() {
        let start = Instant::now();
        let mut progress = RenderProgress::default();
        progress.observe(100, Duration::ZERO, start);
        for second in 1..=5 {
            progress.reopened();
            let now = start + Duration::from_secs(second);
            // Equal counts in separate generations each represent new pulls.
            progress.observe(1, Duration::ZERO, now);
            assert!(!progress.stalled(now));
        }
        progress.observe(1, Duration::ZERO, start + Duration::from_secs(7));
        assert!(progress.stalled(start + Duration::from_secs(7)));
    }

    fn endpoint(id: &str, is_default: bool) -> Endpoint {
        Endpoint {
            id: id.into(),
            name: id.into(),
            is_default,
        }
    }

    #[test]
    fn default_changes_leave_an_available_explicit_route_in_place() {
        let first = [endpoint("A", true), endpoint("B", false)];
        let changed = [endpoint("A", false), endpoint("B", true)];
        assert_eq!(
            Route::activate(None, &first, false, |_| true)
                .effective
                .as_deref(),
            Some("A")
        );
        assert_eq!(
            Route::activate(None, &changed, false, |_| true)
                .effective
                .as_deref(),
            Some("B")
        );
        let explicit = Route::activate(Some("a"), &changed, false, |_| true);
        assert_eq!(explicit.effective.as_deref(), Some("A"));
        assert_eq!(explicit.default.as_deref(), Some("B"));
        assert_eq!(explicit.fallback, None);
    }

    #[test]
    fn a_failed_open_uses_default_even_with_a_stale_catalog() {
        let both = [endpoint("A", false), endpoint("B", true)];
        let mut attempts = Vec::new();
        let fallback = Route::activate(Some("A"), &both, false, |id| {
            attempts.push(id.to_owned());
            id == "B"
        });
        assert_eq!(attempts, ["A", "B"]);
        assert_eq!(fallback.effective.as_deref(), Some("B"));
        assert_eq!(fallback.fallback, Some(SELECTED_OUTPUT_UNAVAILABLE));
        let held = Route::activate(Some("A"), &both, true, |id| {
            assert_eq!(id, "B");
            true
        });
        assert!(held == fallback);
    }

    #[test]
    fn an_unplugged_endpoint_falls_back_until_restored() {
        let alternative = [endpoint("B", true)];
        assert_eq!(
            Route::activate(Some("A"), &alternative, false, |_| true)
                .effective
                .as_deref(),
            Some("B"),
        );
        let unavailable = Route::activate(Some("A"), &alternative, false, |_| false);
        assert_eq!(unavailable.effective, None);
        assert_eq!(unavailable.default.as_deref(), Some("B"));
        let both = [endpoint("A", false), endpoint("B", true)];
        let restored = Route::activate(Some("A"), &both, false, |_| true);
        assert_eq!(restored.effective.as_deref(), Some("A"));
        assert_eq!(restored.fallback, None);
    }
}

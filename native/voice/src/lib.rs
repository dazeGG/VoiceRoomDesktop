pub mod media_publish;

#[cfg(windows)]
extern "C" {
    fn voice_smoke_watch_capture() -> bool;
}

/// Run the capture-session observer used by the Windows integration fixture.
#[cfg(windows)]
pub fn watch_capture_sessions() -> bool {
    unsafe { voice_smoke_watch_capture() }
}

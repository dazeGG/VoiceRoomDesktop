//! Reports capture-session creation for the Windows integration smoke.
fn main() {
    #[cfg(windows)]
    if voiceroom_voice::watch_capture_sessions() {
        return;
    }
    eprintln!("capture observer failed");
    std::process::exit(1);
}

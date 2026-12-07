use crate::{decode, Reply, Session};
use livekit::prelude::ConnectionState;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

// 20 ms of signed little-endian 48 kHz stereo. The mixer drains it in two
// 10 ms pulls on the selected output clock, alongside subscribed microphones.
pub const BYTES: usize = 960 * 2 * 2;
const MAX_SILENCE: Duration = Duration::from_millis(1500);

extern "C" {
    fn voice_enable_browser_playout();
    fn voice_start_browser_playout() -> bool;
    fn voice_stop_browser_playout();
    fn voice_mute_browser_playout(muted: bool);
    fn voice_push_browser_playout(bytes: *const u8);
    fn voice_set_browser_playout_gain(gain: f64);
}

pub fn enable() {
    unsafe { voice_enable_browser_playout() }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Packet {
    sequence: u64,
}

#[derive(Default)]
struct State {
    attached: bool,
    last: Option<Instant>,
    sequence: u64,
    muted: bool,
}

#[derive(Default)]
pub struct Playout(Mutex<State>);

impl Playout {
    pub fn running(&self) -> bool {
        self.0.lock().unwrap().last.is_some()
    }

    pub fn stale(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .last
            .is_some_and(|at| at.elapsed() > MAX_SILENCE)
    }

    pub fn first(&self, session: Option<&mut Session>, payload: Value, bytes: &[u8]) -> Reply {
        let session = session
            .filter(|s| {
                s.owner.is_some() && s.room.connection_state() == ConnectionState::Connected
            })
            .ok_or("not-owner")?;
        if decode::<Packet>(payload.clone())?.sequence != 1 || bytes.len() != BYTES {
            return Err("bad-payload");
        }
        let private_output = if let Some(call) = &session.private {
            if !call.activated(&session.room) {
                return Err("private-agreement");
            }
            if bytes.iter().any(|byte| *byte != 0) {
                return Err("bad-payload");
            }
            Some(call.output_requested)
        } else {
            None
        };
        let open_private_output =
            private_output == Some(true) && session.device_state["muted"] == true;
        let device = session.device.with_output(move |output| {
            if open_private_output {
                output.unmute(true);
            }
            output.qualify_browser_playout()?;
            Ok(output.state())
        })?;
        session.device_state = device;
        let mut state = self.0.lock().unwrap();
        if !unsafe { voice_start_browser_playout() } {
            return Err("output-not-rendering");
        }
        state.muted = session.device_state["muted"] == true;
        self.set_gain(if private_output.is_some() {
            session.master_volume
        } else {
            1.0
        });
        unsafe { voice_mute_browser_playout(state.muted) };
        state.attached = true;
        drop(state);
        self.push(payload, bytes)
    }

    // Called before the device changes and again when the new endpoint is ready.
    // Packets accepted during the switch must never be audible on either side.
    pub fn mute(&self, muted: bool) {
        let mut state = self.0.lock().unwrap();
        if !state.attached || state.muted == muted {
            return;
        }
        unsafe { voice_mute_browser_playout(muted) };
        state.muted = muted;
    }

    pub fn set_gain(&self, gain: f64) {
        unsafe { voice_set_browser_playout_gain(gain) }
    }

    pub fn push(&self, payload: Value, bytes: &[u8]) -> Reply {
        let Packet { sequence } = decode(payload)?;
        let mut state = self.0.lock().unwrap();
        if !state.attached {
            return Err("not-owner");
        }
        if bytes.len() != BYTES || sequence != state.sequence + 1 || sequence >= 1u64 << 53 {
            return Err("bad-payload");
        }
        if state.last.is_some_and(|at| at.elapsed() > MAX_SILENCE) {
            return Err("output-not-rendering");
        }
        if !state.muted {
            // Synchronous copy into the preallocated mixer ring.
            unsafe { voice_push_browser_playout(bytes.as_ptr()) };
        }
        state.sequence = sequence;
        state.last = Some(Instant::now());
        Ok(json!({}))
    }

    pub fn stop(&self) {
        let mut state = self.0.lock().unwrap();
        unsafe { voice_stop_browser_playout() };
        *state = State::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_packets_before_touching_the_mixer_and_expires_an_idle_route() {
        let route = Playout::default();
        let pcm = vec![0; BYTES];
        assert_eq!(route.push(json!({"sequence":1}), &pcm), Err("not-owner"));
        // Model a qualified deafened session without opening audio devices.
        *route.0.lock().unwrap() = State {
            attached: true,
            muted: true,
            ..State::default()
        };
        assert_eq!(
            route.push(json!({"sequence":1}), &pcm[..100]),
            Err("bad-payload")
        );
        assert_eq!(route.push(json!({"sequence":2}), &pcm), Err("bad-payload"));
        assert!(route.push(json!({"sequence":1}), &pcm).is_ok());
        assert_eq!(route.push(json!({"sequence":1}), &pcm), Err("bad-payload"));
        assert_eq!(
            route.push(json!({"sequence":2,"gain":1}), &pcm),
            Err("bad-payload")
        );
        assert!(route.push(json!({"sequence":2}), &pcm).is_ok());
        route.0.lock().unwrap().last = Some(Instant::now() - MAX_SILENCE - Duration::from_secs(1));
        assert!(route.stale());
        assert_eq!(
            route.push(json!({"sequence":3}), &pcm),
            Err("output-not-rendering")
        );
    }

    #[test]
    fn reads_exactly_one_fixed_size_packet_exclusively_in_regular_mode() {
        use crate::{mixed_video, protocol};
        let frame = protocol::Frame {
            v: protocol::VERSION,
            epoch: "epoch".into(),
            id: 1,
            kind: "owner-playout".into(),
            payload: json!({"sequence":1}),
        };
        let mut wire = vec![];
        protocol::write(&mut wire, &frame).unwrap();
        wire.extend_from_slice(&[42; BYTES]);
        assert_eq!(
            mixed_video::read(&mut &wire[..], false, false, false).err(),
            Some("bad-frame")
        );
        assert_eq!(
            mixed_video::read(&mut &wire[..wire.len() - 1], true, false, false).err(),
            Some("bad-frame")
        );
        protocol::write(
            &mut wire,
            &protocol::Frame {
                kind: "ping".into(),
                payload: json!({}),
                ..frame
            },
        )
        .unwrap();
        let mut stream = &wire[..];
        assert_eq!(
            mixed_video::read(&mut stream, true, false, false)
                .unwrap()
                .unwrap()
                .1,
            [42; BYTES]
        );
        assert_eq!(protocol::read(&mut stream).unwrap().unwrap().kind, "ping");
        assert!(stream.is_empty());
    }
}

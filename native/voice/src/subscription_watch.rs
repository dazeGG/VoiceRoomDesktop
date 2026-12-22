//! A requested microphone can stay wanted while WebRTC holds nothing to play it
//! from: the server withdrew it, or the subscription never completed. That is
//! not a device fault. Ask for the track again, and give up within a bound.
//! WebRTC holding a receive stream it does not play out is the opposite case:
//! the output failed to start, and subscribing again cannot help.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

// One subscription attempt. Longer than a healthy subscribe or republish.
const ATTEMPT: Duration = Duration::from_secs(3);
// Two recovery attempts follow the first one.
const LIMIT: Duration = Duration::from_secs(9);
// The same time the helper allows a device to stop pulling.
const PLAYOUT_START: Duration = Duration::from_secs(2);

/// What the helper sees of one microphone it wants to hear.
pub struct Wanted {
    pub sid: String,
    pub attached: bool,
    /// The publisher's own mute. A muted publisher may never open a stream.
    pub muted: bool,
    /// The stats report holds a receive stream for this track.
    pub stream: bool,
}

#[derive(Default)]
struct Track {
    /// A stream row appears with the first packet and then stays through mute
    /// and silence, so only its removal says anything.
    heard: bool,
    since: Option<Instant>,
    attempts: u32,
    held: bool,
    muted: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct Verdict {
    /// WebRTC has held a receive stream without playing for too long.
    pub playout_failed: bool,
    /// Tracks without audio that are still within their recovery bound.
    pub recovering: usize,
    /// Whether the set of held subscriptions changed.
    pub changed: bool,
    pub lost: bool,
}

/// WebRTC's own side of one observation.
pub struct Playout {
    /// False once WebRTC holds no receive stream, or could not start one.
    pub running: bool,
    /// Audio receive streams in the stats report.
    pub streams: u64,
    /// The client asked for silence, so nothing has to play.
    pub muted: bool,
}

#[derive(Default)]
pub struct SubscriptionWatch {
    tracks: HashMap<String, Track>,
    stopped_since: Option<Instant>,
}

impl SubscriptionWatch {
    /// Whether this subscription is withdrawn until the next observation.
    pub fn holds(&self, sid: &str) -> bool {
        self.tracks.get(sid).is_some_and(|track| track.held)
    }

    /// Forget everything, for a connection that cannot be judged.
    pub fn reset(&mut self) -> bool {
        let held = self.tracks.values().any(|track| track.held);
        *self = Self::default();
        held
    }

    pub fn observe(&mut self, wanted: &[Wanted], playout: Playout, now: Instant) -> Verdict {
        let mut verdict = Verdict::default();
        // A stream that exists is not missing, whether or not it plays.
        let playing = playout.running || playout.streams > 0;
        if playout.running || playout.streams == 0 || playout.muted {
            self.stopped_since = None;
        } else {
            let since = *self.stopped_since.get_or_insert(now);
            verdict.playout_failed = now.saturating_duration_since(since) >= PLAYOUT_START;
        }
        self.tracks
            .retain(|sid, _| wanted.iter().any(|track| &track.sid == sid));
        for seen in wanted {
            let track = self.tracks.entry(seen.sid.clone()).or_default();
            track.heard |= seen.stream;
            // Audio is due again, so it gets the whole bound again.
            if track.muted && !seen.muted {
                track.since = None;
                track.attempts = 0;
            }
            track.muted = seen.muted;
            let missing = track.held
                || !seen.attached
                || (!seen.muted && (!playing || (track.heard && !seen.stream)));
            if !missing {
                track.since = None;
                track.attempts = 0;
                continue;
            }
            let elapsed = now.saturating_duration_since(*track.since.get_or_insert(now));
            if track.held {
                // Subscribe again one observation after withdrawing: the server
                // can coalesce both into no change at all.
                track.held = false;
                verdict.changed = true;
            } else if elapsed >= LIMIT {
                // A muted publisher owes no audio: stop trying, and neither
                // fail the call nor excuse its watchdogs any longer.
                verdict.lost |= !seen.muted;
                continue;
            } else if elapsed >= ATTEMPT * (track.attempts + 1) {
                track.attempts += 1;
                track.held = true;
                verdict.changed = true;
            }
            verdict.recovering += 1;
        }
        verdict
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wanted(attached: bool, muted: bool, stream: bool) -> [Wanted; 1] {
        [Wanted {
            sid: "TR_a".into(),
            attached,
            muted,
            stream,
        }]
    }

    fn playout(running: bool) -> Playout {
        Playout {
            running,
            streams: 0,
            muted: false,
        }
    }

    fn at(start: Instant, seconds: u64) -> Instant {
        start + Duration::from_secs(seconds)
    }

    #[test]
    fn a_publisher_muted_before_subscription_is_never_recovered() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        for second in 0..60 {
            let verdict =
                watch.observe(&wanted(true, true, false), playout(true), at(start, second));
            assert_eq!(verdict, Verdict::default());
        }
    }

    #[test]
    fn a_quiet_publisher_that_never_sent_is_left_alone_while_others_play() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        for second in 0..60 {
            let verdict = watch.observe(
                &wanted(true, false, false),
                playout(true),
                at(start, second),
            );
            assert_eq!(verdict, Verdict::default());
        }
    }

    #[test]
    fn a_removed_stream_is_requested_twice_and_then_given_up() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        watch.observe(&wanted(true, false, true), playout(true), start);
        let (mut held, mut lost_at) = (Vec::new(), None);
        for second in 1..20 {
            // While held the helper has detached the track.
            let attached = !watch.holds("TR_a");
            let verdict = watch.observe(
                &wanted(attached, false, false),
                playout(true),
                at(start, second),
            );
            if watch.holds("TR_a") {
                held.push(second);
            }
            if verdict.lost {
                lost_at = Some(second);
                break;
            }
            assert_eq!(verdict.recovering, 1);
        }
        assert_eq!(held, [4, 7]);
        assert_eq!(lost_at, Some(10));
    }

    #[test]
    fn an_unattached_muted_track_is_retried_but_never_given_up() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        let (mut held, mut recovering) = (0, Vec::new());
        for second in 0..60 {
            let verdict = watch.observe(
                &wanted(false, true, false),
                playout(false),
                at(start, second),
            );
            assert!(!verdict.lost);
            held += usize::from(watch.holds("TR_a"));
            if verdict.recovering > 0 {
                recovering.push(second);
            }
        }
        assert_eq!(held, 2);
        assert_eq!(recovering, (0..9).collect::<Vec<_>>());
    }

    #[test]
    fn unmuting_a_still_missing_track_starts_the_whole_bound_again() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        for second in 0..30 {
            watch.observe(
                &wanted(false, true, false),
                playout(false),
                at(start, second),
            );
        }
        let lost = (30..60).find(|second| {
            watch
                .observe(
                    &wanted(false, false, false),
                    playout(false),
                    at(start, *second),
                )
                .lost
        });
        assert_eq!(lost, Some(39));
    }

    #[test]
    fn a_held_stream_that_never_plays_is_an_output_failure_not_a_lost_subscription() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        let stopped = |muted| Playout {
            running: false,
            streams: 1,
            muted,
        };
        for second in 0..20 {
            let verdict = watch.observe(
                &wanted(true, false, true),
                stopped(false),
                at(start, second),
            );
            assert_eq!(verdict.playout_failed, second >= 2);
            assert!(!verdict.lost);
            assert_eq!(verdict.recovering, 0);
            assert!(!watch.holds("TR_a"));
        }
        for second in 20..40 {
            let verdict =
                watch.observe(&wanted(true, false, true), stopped(true), at(start, second));
            assert!(!verdict.playout_failed);
        }
    }

    #[test]
    fn a_returning_stream_restarts_the_bound() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        for second in 0..4 {
            watch.observe(
                &wanted(true, false, false),
                playout(false),
                at(start, second),
            );
        }
        assert!(watch.holds("TR_a"));
        watch.observe(&wanted(false, false, false), playout(false), at(start, 4));
        assert_eq!(
            watch.observe(&wanted(true, false, true), playout(true), at(start, 5)),
            Verdict::default()
        );
        for second in 6..14 {
            assert!(
                !watch
                    .observe(
                        &wanted(true, false, false),
                        playout(false),
                        at(start, second)
                    )
                    .lost
            );
        }
    }

    #[test]
    fn a_track_that_is_no_longer_wanted_is_forgotten() {
        let (mut watch, start) = (SubscriptionWatch::default(), Instant::now());
        for second in 0..4 {
            watch.observe(
                &wanted(false, false, false),
                playout(false),
                at(start, second),
            );
        }
        assert!(watch.holds("TR_a"));
        assert_eq!(
            watch.observe(&[], playout(false), at(start, 4)),
            Verdict::default()
        );
        assert!(!watch.holds("TR_a"));
    }
}

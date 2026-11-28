//! Replay after a restart. FSEvents keeps an on-disk log of events with ids that survive a restart. The agent saves the last id it
//! handled per volume; at the next start it asks the stream to continue from it. The saved id counts only when the volume is the same
//! (its UUID did not change) and the log still reaches back to the time the id was saved.

use fd_store::SavedId;

/// What the agent saved for one volume.
pub type Saved = SavedId;

/// What the system says about a volume now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeNow {
    /// the volume UUID (`None` when the system gives none)
    pub uuid: Option<String>,
    /// the newest event id the system has handed out
    pub current_id: u64,
    /// the last event id of this volume before the time the saved id was written (0 = the log does not reach back that far)
    pub id_before_saved: u64,
}

/// Where a stream starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// the first run on this volume: only new events
    Fresh,
    /// replay what happened after this id: no gap
    Replay(u64),
    /// the saved id cannot be used: events may be missing, the volume's subtree is not current, and the stream starts at now
    Reset(&'static str),
}

pub fn decide(saved: Option<&Saved>, now: &VolumeNow) -> Decision {
    let Some(s) = saved else {
        return Decision::Fresh;
    };
    match &now.uuid {
        None => return Decision::Reset("the volume has no UUID now"),
        Some(u) if *u != s.uuid => return Decision::Reset("the volume UUID changed"),
        Some(_) => {}
    }
    if now.current_id < s.event_id {
        return Decision::Reset(
            "the saved event id is newer than the system's: the volume was restored or the ids wrapped",
        );
    }
    if now.id_before_saved == 0 {
        return Decision::Reset("the event log no longer reaches back to the saved id");
    }
    Decision::Replay(s.event_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(uuid: &str, id: u64) -> Saved {
        Saved {
            volume: "/".into(),
            uuid: uuid.into(),
            event_id: id,
            at: 0,
        }
    }

    fn now(uuid: Option<&str>, current: u64, before: u64) -> VolumeNow {
        VolumeNow {
            uuid: uuid.map(str::to_owned),
            current_id: current,
            id_before_saved: before,
        }
    }

    #[test]
    fn the_first_run_starts_at_now_and_a_good_id_is_replayed() {
        assert_eq!(decide(None, &now(Some("A"), 10, 5)), Decision::Fresh);
        assert_eq!(
            decide(Some(&saved("A", 7)), &now(Some("A"), 10, 5)),
            Decision::Replay(7)
        );
        assert_eq!(
            decide(Some(&saved("A", 10)), &now(Some("A"), 10, 5)),
            Decision::Replay(10)
        );
    }

    #[test]
    fn a_changed_uuid_a_wrapped_id_or_a_short_log_resets_the_volume() {
        assert!(
            matches!(decide(Some(&saved("A", 7)), &now(Some("B"), 10, 5)), Decision::Reset(r) if r.contains("UUID"))
        );
        assert!(matches!(
            decide(Some(&saved("A", 7)), &now(None, 10, 5)),
            Decision::Reset(_)
        ));
        assert!(
            matches!(decide(Some(&saved("A", 70)), &now(Some("A"), 10, 5)), Decision::Reset(r) if r.contains("wrapped"))
        );
        assert!(
            matches!(decide(Some(&saved("A", 7)), &now(Some("A"), 10, 0)), Decision::Reset(r) if r.contains("log"))
        );
    }
}

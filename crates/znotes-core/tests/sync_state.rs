//! Integration tests for the N30 client sync state machine and offline outbox.
//!
//! The suite exercises the contract a supervisor relies on:
//!
//! * every legal transition, and rejection (with the state left untouched) of
//!   illegal ones;
//! * reconnect backoff and the `last_synced_at` stamp;
//! * queue coalescing, ordered replay, and failure isolation;
//! * persistence across a simulated process restart, including recovery of an
//!   outbox whose state and queue were saved together;
//! * error recovery: a failed flush keeps its entries, schedules a retry and
//!   then drains cleanly once the transport recovers.

use std::path::{Path, PathBuf};

use tempfile::tempdir;
use znotes_core::sync_state::{
    backoff_delay, FlushReport, PendingOp, SyncEvent, SyncOutbox, SyncPhase, SyncQueue,
    SyncState, SyncStoreError, SyncTransport,
};
use znotes_core::transport::{connection_attempt_event, parse_server_url, Scheme};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/// A transport that records deliveries and can be told which documents fail.
#[derive(Default)]
struct FakeTransport {
    fail_docs: Vec<String>,
    sent: Vec<(String, Vec<u8>)>,
}

impl FakeTransport {
    fn failing(docs: &[&str]) -> Self {
        Self {
            fail_docs: docs.iter().map(|doc| (*doc).to_string()).collect(),
            sent: Vec::new(),
        }
    }

    fn delivered(&self) -> Vec<(String, Vec<u8>)> {
        self.sent.clone()
    }
}

impl SyncTransport for FakeTransport {
    fn send(&mut self, doc_id: &str, payload: &[u8]) -> Result<(), String> {
        if self.fail_docs.iter().any(|doc| doc == doc_id) {
            return Err(format!("{doc_id} is unreachable"));
        }
        self.sent.push((doc_id.to_string(), payload.to_vec()));
        Ok(())
    }
}

fn outbox_path(dir: &Path) -> PathBuf {
    dir.join(".znotes").join("sync").join("outbox.toml")
}

fn connected_outbox(dir: &Path) -> SyncOutbox {
    let mut outbox = SyncOutbox::open(outbox_path(dir)).unwrap();
    outbox.apply(SyncEvent::Connect, 0).unwrap();
    outbox.mark_connected(0).unwrap();
    outbox
}

fn payloads(report: &FlushReport) -> (usize, usize, usize, usize) {
    (
        report.sent_ops,
        report.sent_segments,
        report.failed_ops,
        report.remaining_ops,
    )
}

/* -------------------------------------------------------------------------- */
/* State machine                                                               */
/* -------------------------------------------------------------------------- */

#[test]
fn all_five_phases_are_reachable_through_legal_transitions() {
    let mut state = SyncState::new();
    assert_eq!(state.phase(), SyncPhase::Offline);

    // connecting
    state.apply(SyncEvent::Connect, 10).unwrap();
    assert_eq!(state.phase(), SyncPhase::Connecting);

    // idle (connected, no work)
    state.apply(SyncEvent::Connected, 11).unwrap();
    assert_eq!(state.phase(), SyncPhase::Idle);

    // syncing (work appears)
    state.apply(SyncEvent::WorkQueued, 12).unwrap();
    assert_eq!(state.phase(), SyncPhase::Syncing);
    assert_eq!(state.pending_ops(), 1);

    // idle again after a clean flush
    state
        .apply(
            SyncEvent::FlushFinished {
                sent: 1,
                failed: 0,
                remaining: 0,
                last_error: None,
            },
            20,
        )
        .unwrap();
    assert_eq!(state.phase(), SyncPhase::Idle);
    assert_eq!(state.last_synced_at(), Some(20));

    // error on a failed flush
    state.apply(SyncEvent::WorkQueued, 30).unwrap();
    state
        .apply(
            SyncEvent::FlushFinished {
                sent: 0,
                failed: 1,
                remaining: 1,
                last_error: Some("offline".into()),
            },
            31,
        )
        .unwrap();
    assert_eq!(state.phase(), SyncPhase::Error);
    assert_eq!(state.last_error(), Some("offline"));
    assert_eq!(state.pending_ops(), 1);
    assert!(state.retry_due(32)); // backoff(1) = 1s

    // offline again
    state.apply(SyncEvent::Disconnected, 40).unwrap();
    assert_eq!(state.phase(), SyncPhase::Offline);
    assert_eq!(state.last_error(), None);
}

#[test]
fn illegal_transitions_are_rejected_and_leave_state_untouched() {
    struct Case {
        phase: SyncPhase,
        state: SyncState,
        event: SyncEvent,
    }

    fn state_in(phase: SyncPhase) -> SyncState {
        let mut state = SyncState::new();
        match phase {
            SyncPhase::Offline => {}
            SyncPhase::Connecting => {
                state.apply(SyncEvent::Connect, 0).unwrap();
            }
            SyncPhase::Idle => {
                state.apply(SyncEvent::Connect, 0).unwrap();
                state.apply(SyncEvent::Connected, 0).unwrap();
            }
            SyncPhase::Syncing => {
                state.apply(SyncEvent::Connect, 0).unwrap();
                state.apply(SyncEvent::WorkQueued, 0).unwrap();
                state.apply(SyncEvent::Connected, 0).unwrap();
            }
            SyncPhase::Error => {
                state.apply(SyncEvent::Connect, 0).unwrap();
                state.apply(SyncEvent::Failed("nope".into()), 0).unwrap();
            }
        }
        state
    }

    let cases = [
        Case {
            phase: SyncPhase::Offline,
            state: state_in(SyncPhase::Offline),
            event: SyncEvent::Connected,
        },
        Case {
            phase: SyncPhase::Offline,
            state: state_in(SyncPhase::Offline),
            event: SyncEvent::Retry,
        },
        Case {
            phase: SyncPhase::Offline,
            state: state_in(SyncPhase::Offline),
            event: SyncEvent::Failed("x".into()),
        },
        Case {
            phase: SyncPhase::Idle,
            state: state_in(SyncPhase::Idle),
            event: SyncEvent::FlushFinished {
                sent: 0,
                failed: 0,
                remaining: 0,
                last_error: None,
            },
        },
        Case {
            phase: SyncPhase::Idle,
            state: state_in(SyncPhase::Idle),
            event: SyncEvent::Retry,
        },
        Case {
            phase: SyncPhase::Connecting,
            state: state_in(SyncPhase::Connecting),
            event: SyncEvent::FlushStarted,
        },
        Case {
            phase: SyncPhase::Syncing,
            state: state_in(SyncPhase::Syncing),
            event: SyncEvent::DismissError,
        },
        Case {
            phase: SyncPhase::Error,
            state: state_in(SyncPhase::Error),
            event: SyncEvent::Connected,
        },
    ];

    for case in cases {
        let mut state = case.state;
        let before = state.clone();
        let error = state.apply(case.event.clone(), 1).unwrap_err();
        assert_eq!(error.from, case.phase);
        assert_eq!(error.event, case.event.name());
        assert_eq!(state, before, "rejected event must not mutate state");
    }
}

#[test]
fn duplicate_connect_is_an_idempotent_no_op() {
    let mut state = SyncState::new();
    state.apply(SyncEvent::Connect, 0).unwrap();
    let transition = state.apply(SyncEvent::Connect, 0).unwrap();
    assert_eq!(transition.from, SyncPhase::Connecting);
    assert_eq!(transition.to, SyncPhase::Connecting);
    assert!(!transition.changed);
}

#[test]
fn connection_loss_schedules_exponential_backoff() {
    let mut state = SyncState::new();
    state.apply(SyncEvent::Connect, 100).unwrap();
    state
        .apply(SyncEvent::ConnectionLost { message: None }, 100)
        .unwrap();
    assert_eq!(state.phase(), SyncPhase::Offline);
    assert_eq!(state.consecutive_failures(), 1);
    assert_eq!(state.retry_at(), Some(101));
    assert!(!state.retry_due(100));
    assert!(state.retry_due(101));

    // Reconnect and fail again: the backoff doubles.
    state.apply(SyncEvent::Connect, 102).unwrap();
    state
        .apply(SyncEvent::ConnectionLost { message: None }, 102)
        .unwrap();
    assert_eq!(state.consecutive_failures(), 2);
    assert_eq!(state.retry_at(), Some(104));
}

/* -------------------------------------------------------------------------- */
/* Queue                                                                       */
/* -------------------------------------------------------------------------- */

#[test]
fn consecutive_edits_to_one_document_coalesce_into_one_entry() {
    let mut queue = SyncQueue::new();
    let first = queue.enqueue("note-a", b"a1".to_vec(), 10);
    let second = queue.enqueue("note-a", b"a2".to_vec(), 11);
    let third = queue.enqueue("note-a", b"a3".to_vec(), 12);

    assert_eq!(first, second);
    assert_eq!(second, third);
    assert_eq!(queue.len(), 1);
    assert_eq!(queue.segment_count(), 3);
    assert_eq!(
        queue.ops()[0].segments().to_vec(),
        vec![b"a1".to_vec(), b"a2".to_vec(), b"a3".to_vec()]
    );
    assert_eq!(queue.ops()[0].queued_at(), 10);
}

#[test]
fn different_documents_get_their_own_entries_in_order() {
    let mut queue = SyncQueue::new();
    queue.enqueue("note-a", b"a1".to_vec(), 10);
    queue.enqueue("note-b", b"b1".to_vec(), 11);
    queue.enqueue("note-a", b"a2".to_vec(), 12);

    let docs: Vec<&str> = queue.ops().iter().map(PendingOp::doc_id).collect();
    assert_eq!(docs, vec!["note-a", "note-b", "note-a"]);
    assert_eq!(queue.segment_count(), 3);
}

#[test]
fn an_attempted_entry_is_never_coalesced() {
    let mut queue = SyncQueue::new();
    queue.enqueue("note-a", b"a1".to_vec(), 0);
    let mut transport = FakeTransport::failing(&["note-a"]);
    queue.flush_with(&mut transport);
    assert_eq!(queue.ops()[0].attempts(), 1);

    queue.enqueue("note-a", b"a2".to_vec(), 1);
    assert_eq!(queue.len(), 2);
    assert_eq!(queue.ops()[0].attempts(), 1);
    assert_eq!(queue.ops()[1].attempts(), 0);
}

#[test]
fn one_failing_entry_does_not_block_later_entries() {
    let mut queue = SyncQueue::new();
    queue.enqueue("note-a", b"a1".to_vec(), 0);
    queue.enqueue("note-b", b"b1".to_vec(), 0);
    queue.enqueue("note-c", b"c1".to_vec(), 0);

    let mut transport = FakeTransport::failing(&["note-a"]);
    let report = queue.flush_with(&mut transport);

    assert_eq!(payloads(&report), (2, 2, 1, 1));
    assert_eq!(transport.delivered(), vec![
        ("note-b".to_string(), b"b1".to_vec()),
        ("note-c".to_string(), b"c1".to_vec()),
    ]);
    assert_eq!(queue.len(), 1);
    assert_eq!(queue.ops()[0].doc_id(), "note-a");
    assert_eq!(queue.ops()[0].attempts(), 1);
    assert_eq!(queue.ops()[0].last_error(), Some("note-a is unreachable"));

    // Once the transport recovers, the retained entry drains normally.
    let mut healthy = FakeTransport::default();
    let report = queue.flush_with(&mut healthy);
    assert_eq!(payloads(&report), (1, 1, 0, 0));
    assert!(queue.is_empty());
}

#[test]
fn partial_segment_delivery_keeps_the_whole_entry_queued() {
    #[derive(Default)]
    struct FailSecondSegment {
        calls: usize,
    }

    impl SyncTransport for FailSecondSegment {
        fn send(&mut self, _doc_id: &str, _payload: &[u8]) -> Result<(), String> {
            self.calls += 1;
            if self.calls == 2 {
                Err("second segment rejected".into())
            } else {
                Ok(())
            }
        }
    }

    let mut queue = SyncQueue::new();
    queue.enqueue("note-a", b"one".to_vec(), 0);
    queue.enqueue("note-a", b"two".to_vec(), 0);
    let report = queue.flush_with(&mut FailSecondSegment::default());

    assert_eq!(report.sent_ops, 0);
    assert_eq!(report.sent_segments, 1);
    assert_eq!(report.failed_ops, 1);
    assert_eq!(queue.len(), 1);
    assert_eq!(queue.segment_count(), 2);
}

/* -------------------------------------------------------------------------- */
/* Persistence and restart                                                     */
/* -------------------------------------------------------------------------- */

#[test]
fn queue_and_state_survive_a_restart() {
    let dir = tempdir().unwrap();
    let path = outbox_path(dir.path());

    let mut outbox = connected_outbox(dir.path());
    outbox.enqueue("note-a", b"a1".to_vec(), 100).unwrap();
    outbox.enqueue("note-a", b"a2".to_vec(), 101).unwrap();
    outbox.enqueue("note-b", b"b1".to_vec(), 102).unwrap();
    let seqs: Vec<u64> = outbox.queue().ops().iter().map(PendingOp::seq).collect();
    assert_eq!(outbox.state().pending_ops(), 2);
    assert_eq!(outbox.state().pending_segments(), 3);
    drop(outbox);

    // A fresh process reopens the same file.
    let reopened = SyncOutbox::open(&path).unwrap();
    assert_eq!(reopened.state().phase(), SyncPhase::Syncing);
    assert_eq!(reopened.state().pending_ops(), 2);
    assert_eq!(reopened.state().pending_segments(), 3);
    let restored: Vec<u64> = reopened
        .queue()
        .ops()
        .iter()
        .map(PendingOp::seq)
        .collect();
    assert_eq!(restored, seqs);
    assert_eq!(
        reopened.queue().ops()[0].segments().to_vec(),
        vec![b"a1".to_vec(), b"a2".to_vec()]
    );
}

#[test]
fn a_flushed_queue_stays_empty_after_restart() {
    let dir = tempdir().unwrap();
    let path = outbox_path(dir.path());

    let mut outbox = connected_outbox(dir.path());
    outbox.enqueue("note-a", b"a1".to_vec(), 0).unwrap();
    outbox.enqueue("note-b", b"b1".to_vec(), 0).unwrap();

    let mut transport = FakeTransport::default();
    let report = outbox.flush(&mut transport, 5).unwrap();
    assert_eq!(payloads(&report), (2, 2, 0, 0));
    assert_eq!(outbox.state().phase(), SyncPhase::Idle);
    assert_eq!(outbox.state().last_synced_at(), Some(5));
    drop(outbox);

    let reopened = SyncOutbox::open(&path).unwrap();
    assert!(reopened.queue().is_empty());
    assert_eq!(reopened.state().pending_ops(), 0);
    assert_eq!(reopened.state().last_synced_at(), Some(5));
}

#[test]
fn entries_survive_until_successfully_delivered() {
    let dir = tempdir().unwrap();
    let mut outbox = connected_outbox(dir.path());
    outbox.enqueue("note-a", b"a1".to_vec(), 0).unwrap();
    outbox.enqueue("note-b", b"b1".to_vec(), 0).unwrap();

    let mut down = FakeTransport::failing(&["note-b"]);
    let report = outbox.flush(&mut down, 1).unwrap();
    assert_eq!(payloads(&report), (1, 1, 1, 1));
    drop(outbox);

    // Restart while one entry is still pending and in the error phase.
    let mut reopened = SyncOutbox::open(outbox_path(dir.path())).unwrap();
    assert_eq!(reopened.state().phase(), SyncPhase::Error);
    assert_eq!(reopened.queue().len(), 1);
    assert_eq!(reopened.queue().ops()[0].attempts(), 1);

    // Manual retry: error -> connecting -> connected -> syncing -> idle.
    reopened.retry(10).unwrap();
    assert_eq!(reopened.state().phase(), SyncPhase::Connecting);
    reopened.mark_connected(11).unwrap();
    assert_eq!(reopened.state().phase(), SyncPhase::Syncing);

    let mut healthy = FakeTransport::default();
    let report = reopened.flush(&mut healthy, 12).unwrap();
    assert_eq!(payloads(&report), (1, 1, 0, 0));
    assert_eq!(reopened.state().phase(), SyncPhase::Idle);
    assert_eq!(reopened.state().last_synced_at(), Some(12));
}

#[test]
fn reconnect_replays_entries_in_enqueue_order() {
    let dir = tempdir().unwrap();
    let path = outbox_path(dir.path());

    // Offline edits: no Connect at all, only the queue.
    let mut offline = SyncOutbox::open(&path).unwrap();
    offline.enqueue("note-a", b"a1".to_vec(), 0).unwrap();
    offline.enqueue("note-b", b"b1".to_vec(), 0).unwrap();
    offline.enqueue("note-a", b"a2".to_vec(), 0).unwrap();
    offline.enqueue("note-c", b"c1".to_vec(), 0).unwrap();
    assert_eq!(offline.state().phase(), SyncPhase::Offline);
    assert_eq!(offline.state().pending_ops(), 4);
    drop(offline);

    let mut outbox = SyncOutbox::open(&path).unwrap();
    outbox.apply(SyncEvent::Connect, 1).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Connecting);
    outbox.mark_connected(2).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Syncing);

    let mut transport = FakeTransport::default();
    let report = outbox.flush(&mut transport, 3).unwrap();
    assert_eq!(payloads(&report), (4, 4, 0, 0));
    assert_eq!(
        transport.delivered(),
        vec![
            ("note-a".to_string(), b"a1".to_vec()),
            ("note-b".to_string(), b"b1".to_vec()),
            ("note-a".to_string(), b"a2".to_vec()),
            ("note-c".to_string(), b"c1".to_vec()),
        ]
    );
}

#[test]
fn corrupt_outbox_is_reported_instead_of_discarded() {
    let dir = tempdir().unwrap();
    let path = outbox_path(dir.path());
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, b"this is not toml = [").unwrap();

    match SyncOutbox::open(&path) {
        Err(SyncStoreError::Corrupt(_)) => {}
        other => panic!("expected a corrupt-outbox error, got {other:?}"),
    }
    // The original file is left for the user / a recovery tool.
    assert_eq!(std::fs::read(&path).unwrap(), b"this is not toml = [");
}

#[test]
fn a_newer_outbox_version_is_refused() {
    let dir = tempdir().unwrap();
    let path = outbox_path(dir.path());
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let file = SyncOutbox::open(&path).unwrap();
    file.save().unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    let bumped = text.replacen("version = 1", "version = 99", 1);
    std::fs::write(&path, bumped).unwrap();

    match SyncOutbox::open(&path) {
        Err(SyncStoreError::Version { found: 99, supported: 1 }) => {}
        other => panic!("expected a version error, got {other:?}"),
    }
}

/* -------------------------------------------------------------------------- */
/* Error recovery                                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn failed_flush_keeps_work_records_error_and_recovers() {
    let dir = tempdir().unwrap();
    let mut outbox = connected_outbox(dir.path());
    outbox.enqueue("note-a", b"a1".to_vec(), 100).unwrap();
    outbox.enqueue("note-b", b"b1".to_vec(), 100).unwrap();

    let mut down = FakeTransport::failing(&["note-a", "note-b"]);
    let report = outbox.flush(&mut down, 101).unwrap();
    assert_eq!(payloads(&report), (0, 0, 2, 2));

    let state = outbox.state();
    assert_eq!(state.phase(), SyncPhase::Error);
    assert_eq!(state.pending_ops(), 2);
    assert_eq!(state.consecutive_failures(), 1);
    assert_eq!(state.retry_at(), Some(101 + backoff_delay(1)));
    assert!(state.last_error().is_some());
    assert!(!state.retry_due(101));
    assert!(state.retry_due(102));

    // Manual retry as the UI's "click to retry" would do.
    outbox.retry(102).unwrap();
    outbox.mark_connected(103).unwrap();
    let mut healthy = FakeTransport::default();
    let report = outbox.flush(&mut healthy, 104).unwrap();
    assert_eq!(payloads(&report), (2, 2, 0, 0));

    let state = outbox.state();
    assert_eq!(state.phase(), SyncPhase::Idle);
    assert_eq!(state.pending_ops(), 0);
    assert_eq!(state.last_synced_at(), Some(104));
    assert_eq!(state.last_error(), None);
    assert_eq!(state.consecutive_failures(), 0);
}

#[test]
fn disconnect_is_idempotent_and_never_schedules_a_retry() {
    let dir = tempdir().unwrap();
    let mut outbox = connected_outbox(dir.path());
    outbox.enqueue("note-a", b"a1".to_vec(), 0).unwrap();

    outbox.disconnect(1).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Offline);
    assert_eq!(outbox.state().retry_at(), None);
    assert!(!outbox.state().retry_due(10_000));

    // A second disconnect is a harmless no-op.
    outbox.disconnect(2).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Offline);
    assert_eq!(outbox.state().pending_ops(), 1);
}

#[test]
fn flush_requires_a_connected_phase() {
    let dir = tempdir().unwrap();
    let mut outbox = SyncOutbox::open(outbox_path(dir.path())).unwrap();
    outbox.enqueue("note-a", b"a1".to_vec(), 0).unwrap();

    match outbox.flush(&mut FakeTransport::default(), 1) {
        Err(SyncStoreError::State(error)) => {
            assert_eq!(error.from, SyncPhase::Offline);
            assert_eq!(error.event, "flush_started");
        }
        other => panic!("expected an illegal-transition error, got {other:?}"),
    }
    assert_eq!(outbox.queue().len(), 1);
}

/* -------------------------------------------------------------------------- */
/* N83: transport wiring (connect → deliver, reconnect replay, backoff growth) */
/* -------------------------------------------------------------------------- */

#[test]
fn local_edits_enqueue_then_reach_the_server_after_connect() {
    let dir = tempdir().unwrap();
    let mut outbox = SyncOutbox::open(outbox_path(dir.path())).unwrap();

    // Offline edits accumulate in the durable outbox.
    outbox.enqueue("note-1", b"v1".to_vec(), 10).unwrap();
    outbox.enqueue("note-1", b"v2".to_vec(), 11).unwrap();
    outbox.enqueue("note-2", b"n".to_vec(), 12).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Offline);
    assert_eq!(outbox.state().pending_ops(), 2);
    assert_eq!(outbox.state().pending_segments(), 3);

    // Connect and flush: the fake transport stands in for the server and records
    // exactly what it received, in order.
    outbox.apply(SyncEvent::Connect, 20).unwrap();
    outbox.mark_connected(21).unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Syncing);

    let mut server = FakeTransport::default();
    let report = outbox.flush(&mut server, 22).unwrap();
    assert_eq!(payloads(&report), (2, 3, 0, 0));
    assert_eq!(
        server.delivered(),
        vec![
            ("note-1".to_string(), b"v1".to_vec()),
            ("note-1".to_string(), b"v2".to_vec()),
            ("note-2".to_string(), b"n".to_vec()),
        ]
    );
    assert_eq!(outbox.state().phase(), SyncPhase::Idle);
    assert_eq!(outbox.state().last_synced_at(), Some(22));
}

#[test]
fn offline_edits_survive_a_lost_connection_and_replay_once_on_reconnect() {
    let dir = tempdir().unwrap();
    let mut outbox = SyncOutbox::open(outbox_path(dir.path())).unwrap();
    outbox.enqueue("note-1", b"edit".to_vec(), 0).unwrap();
    outbox.apply(SyncEvent::Connect, 1).unwrap();
    outbox.mark_connected(2).unwrap();

    // The connection drops mid-flush: the entry is retained, nothing delivered.
    let mut down = FakeTransport::failing(&["note-1"]);
    let report = outbox.flush(&mut down, 3).unwrap();
    assert_eq!(payloads(&report), (0, 0, 1, 1));
    assert_eq!(outbox.state().phase(), SyncPhase::Error);

    // Retry, then reconnect through the same attempt→event mapping the
    // supervisor uses (success → Connected).
    outbox.retry(4).unwrap();
    let connected: Result<(), String> = Ok(());
    outbox
        .apply(connection_attempt_event(&connected), 5)
        .unwrap();
    assert_eq!(outbox.state().phase(), SyncPhase::Syncing);

    // The reconnect replays the pending edit exactly once — no duplicate.
    let mut server = FakeTransport::default();
    let report = outbox.flush(&mut server, 6).unwrap();
    assert_eq!(payloads(&report), (1, 1, 0, 0));
    assert_eq!(
        server.delivered(),
        vec![("note-1".to_string(), b"edit".to_vec())]
    );
    assert_eq!(outbox.state().phase(), SyncPhase::Idle);
}

#[test]
fn repeated_failed_attempts_grow_the_backoff_instead_of_resetting_it() {
    // This pins the N83 fix: a failed connection attempt must map to
    // ConnectionLost (never Connected), so consecutive failures accumulate and
    // the delay grows 1 → 2 → 4 → 8 s instead of being reset to 1 s each cycle.
    let mut state = SyncState::new();
    let mut now = 100_i64;
    let failed: Result<(), String> = Err("server down".into());

    for expected_failures in 1..=4 {
        state.apply(SyncEvent::Connect, now).unwrap();
        state.apply(connection_attempt_event(&failed), now).unwrap();
        assert_eq!(state.phase(), SyncPhase::Offline);
        assert_eq!(state.consecutive_failures(), expected_failures);
        let retry_at = state.retry_at().expect("a retry is scheduled after a failure");
        assert_eq!(retry_at, now + backoff_delay(expected_failures));
        assert!(
            retry_at > now,
            "the backoff delay must be positive after a failure"
        );
        now = retry_at; // advance to the scheduled retry
    }
    assert_eq!(state.consecutive_failures(), 4);
    assert_eq!(backoff_delay(4), 8);
}

#[test]
fn ipv6_and_default_port_server_urls_parse() {
    let v6 = parse_server_url("ws://[::1]:8080/sync").unwrap();
    assert_eq!(v6.host, "::1");
    assert_eq!(v6.port, 8080);
    assert_eq!(v6.scheme, Scheme::Ws);

    let wss_default = parse_server_url("wss://sync.example.com").unwrap();
    assert_eq!(wss_default.port, 443);
    assert_eq!(wss_default.scheme, Scheme::Wss);

    assert!(parse_server_url("http://example.com").is_err());
}

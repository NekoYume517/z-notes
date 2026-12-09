//! Integration tests for the Z-Notes CRDT sync core.
//!
//! Covers document registry basics, incremental updates, state-vector based
//! catch-up, two-way offline merge convergence, out-of-order updates, the
//! offline queue, the wire protocol codec, and a randomized (proptest)
//! convergence check. At least six hand-written cases plus one proptest live
//! here.

use proptest::prelude::*;
use znotes_sync::protocol::{
    decode, decode_frame, encode, encode_frame, Ack, Hello, ProtocolError, Subscribe, SyncMessage,
    UpdateMessage, PROTOCOL_VERSION,
};
use znotes_sync::{DocRegistry, OfflineQueue};

/// Build a fresh peer registry that hosts a single empty document.
fn peer(doc_id: &str, client_id: u64) -> DocRegistry {
    let mut reg = DocRegistry::new();
    reg.create_with_client_id(doc_id, client_id);
    reg
}

// 1. Registry basics: create / get / contains / len and distinct replica ids.
#[test]
fn registry_create_and_lookup() {
    let mut reg = DocRegistry::new();
    assert!(reg.is_empty());
    assert!(!reg.contains("note"));
    assert!(reg.get("note").is_none());

    let a_id = reg.create_with_client_id("note", 7).client_id().get();
    let b_id = reg.create("other").client_id().get();

    assert_eq!(a_id, 7);
    assert!(reg.contains("note"));
    assert!(reg.contains("other"));
    assert_eq!(reg.len(), 2);
    assert_ne!(a_id, b_id, "replicas must have distinct ids");

    // `create` is idempotent: re-creating returns the same replica.
    let before = reg.get("note").unwrap().client_id().get();
    reg.create("note");
    assert_eq!(reg.get("note").unwrap().client_id().get(), before);
}

// 2. A local edit yields an incremental update that a peer can apply to reach
//    the same content.
#[test]
fn incremental_update_applies_to_peer() {
    let a = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    let b = peer("d", 2);

    let update = a.append_text("d", "hello").unwrap();
    assert!(b.text("d").unwrap().is_empty());
    b.apply_update("d", &update).unwrap();

    assert_eq!(a.text("d").unwrap(), "hello");
    assert_eq!(b.text("d").unwrap(), "hello");
}

// 3. State vector export round-trips, and a full update bootstraps a brand-new
//    replica through `missing_update` against an empty state vector.
#[test]
fn state_vector_roundtrip_and_catch_up() {
    let a = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    a.append_text("d", "alpha").unwrap();
    a.append_text("d", "beta").unwrap();

    let sv_bytes = a.state_vector("d").unwrap();
    assert!(!sv_bytes.is_empty());

    // A fresh peer with no history asks for everything it is missing.
    let fresh = peer("d", 2);
    let diff = a.missing_update("d", &fresh.state_vector("d").unwrap()).unwrap();
    fresh.apply_update("d", &diff).unwrap();

    assert_eq!(a.text("d").unwrap(), fresh.text("d").unwrap());
    assert_eq!(a.text("d").unwrap(), "alphabeta");
}

// 4. Two parties edit offline from a shared base, then exchange only what the
//    other lacks; both converge and neither edit is lost.
#[test]
fn two_way_offline_edits_converge() {
    let a = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    let b = peer("d", 2);

    // Shared base authored by A.
    let base = a.append_text("d", "BASE:").unwrap();
    b.apply_update("d", &base).unwrap();
    assert_eq!(b.text("d").unwrap(), "BASE:");

    // Offline: each side appends independently.
    a.append_text("d", "AAA").unwrap();
    b.append_text("d", "BBB").unwrap();
    assert_eq!(a.text("d").unwrap(), "BASE:AAA");
    assert_eq!(b.text("d").unwrap(), "BASE:BBB");

    // Snapshot state vectors, then compute the diff each side is missing.
    let sv_a = a.state_vector("d").unwrap();
    let sv_b = b.state_vector("d").unwrap();
    let b_to_a = b.missing_update("d", &sv_a).unwrap();
    let a_to_b = a.missing_update("d", &sv_b).unwrap();

    a.apply_update("d", &b_to_a).unwrap();
    b.apply_update("d", &a_to_b).unwrap();

    let ta = a.text("d").unwrap();
    let tb = b.text("d").unwrap();
    assert_eq!(ta, tb, "peers must converge to identical content");
    assert!(ta.contains("AAA"), "A's offline edit survived: {ta}");
    assert!(tb.contains("BBB"), "B's offline edit survived: {tb}");
    assert!(ta.starts_with("BASE:"));
}

// 5. Updates applied out of order are stashed by yrs and still integrated once
//    their predecessors arrive — the target converges with the source.
#[test]
fn out_of_order_updates_converge() {
    let src = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    let u1 = src.append_text("d", "one").unwrap();
    let u2 = src.append_text("d", "two").unwrap();
    let u3 = src.append_text("d", "three").unwrap();

    let dst = peer("d", 2);
    // Apply in reverse order: u3 and u2 depend on blocks they cannot see yet.
    dst.apply_update("d", &u3).unwrap();
    dst.apply_update("d", &u2).unwrap();
    assert_ne!(dst.text("d").unwrap(), src.text("d").unwrap());
    // Arriving first block unblocks the pending ones.
    dst.apply_update("d", &u1).unwrap();

    assert_eq!(dst.text("d").unwrap(), src.text("d").unwrap());
    assert_eq!(dst.text("d").unwrap(), "onetwothree");
}

// 6. Offline queue: staged edits drain in FIFO order and replay onto a peer to
//    converge; batching removes only what was taken.
#[test]
fn offline_queue_drains_and_replays() {
    let src = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    let dst = peer("d", 2);

    let mut q = OfflineQueue::new();
    q.record_edit(&src, "d", 0, "a").unwrap();
    q.record_edit(&src, "d", 1, "b").unwrap();
    q.record_edit(&src, "d", 2, "c").unwrap();
    assert_eq!(q.len(), 3);
    assert!(!q.is_empty());

    // Upload first two, then the rest.
    let first_batch = q.drain_batch(2);
    assert_eq!(first_batch.len(), 2);
    assert_eq!(q.len(), 1);
    for item in &first_batch {
        assert_eq!(item.doc_id, "d");
        dst.apply_update(&item.doc_id, &item.update).unwrap();
    }

    let rest = q.drain();
    assert_eq!(rest.len(), 1);
    assert!(q.is_empty());
    for item in &rest {
        dst.apply_update(&item.doc_id, &item.update).unwrap();
    }

    assert_eq!(src.text("d").unwrap(), "abc");
    assert_eq!(dst.text("d").unwrap(), src.text("d").unwrap());
}

// 7. Offline queue flush applies directly into a registry and empties itself.
#[test]
fn offline_queue_flush_into_registry() {
    let src = {
        let mut r = DocRegistry::new();
        r.create_with_client_id("d", 1);
        r
    };
    let dst = peer("d", 2);

    let mut q = OfflineQueue::new();
    q.record_edit(&src, "d", 0, "x").unwrap();
    q.record_edit(&src, "d", 1, "y").unwrap();

    q.flush_into(&dst).unwrap();
    assert!(q.is_empty());
    assert_eq!(dst.text("d").unwrap(), "xy");
    assert_eq!(dst.text("d").unwrap(), src.text("d").unwrap());
}

// 8. Protocol: every message variant round-trips through postcard byte-for-byte.
#[test]
fn protocol_roundtrip_all_variants() {
    let messages = vec![
        SyncMessage::Hello(Hello::new("note-1", 42, vec![1, 2, 3])),
        SyncMessage::Subscribe(Subscribe::new("note-1")),
        SyncMessage::Update(UpdateMessage::new("note-1", vec![9, 8, 7, 6])),
        SyncMessage::Ack(Ack::new("note-1", vec![5, 5, 5])),
        SyncMessage::Ping { nonce: u64::MAX },
        SyncMessage::Pong { nonce: 0 },
    ];

    for msg in messages {
        let bytes = encode(&msg).unwrap();
        let back = decode(&bytes).unwrap();
        assert_eq!(msg, back, "roundtrip mismatch for {msg:?}");
    }

    // Hello carries the current protocol version and reports compatibility.
    let hello = Hello::new("doc", 1, vec![]);
    assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
    assert!(hello.is_compatible());
}

// 9. Framing: length-prefixed frames decode back, leave trailing bytes, and
//    reject truncated buffers.
#[test]
fn protocol_framing() {
    let msg = SyncMessage::Update(UpdateMessage::new("d", vec![0xde, 0xad, 0xbe, 0xef]));
    let frame = encode_frame(&msg).unwrap();

    // Two frames concatenated: the first decode stops before the second.
    let mut joined = frame.clone();
    joined.extend_from_slice(&frame);
    let (first, consumed) = decode_frame(&joined).unwrap();
    assert_eq!(first, msg);
    assert_eq!(consumed, frame.len());

    let (second, consumed2) = decode_frame(&joined[consumed..]).unwrap();
    assert_eq!(second, msg);
    assert_eq!(consumed2, frame.len());

    // Truncated header and truncated body both report `Incomplete`.
    assert!(matches!(decode_frame(&[0, 1]), Err(ProtocolError::Incomplete)));
    assert!(matches!(
        decode_frame(&frame[..frame.len() - 1]),
        Err(ProtocolError::Incomplete)
    ));
}

// 10. Protocol: decoding non-message garbage is an error, not a panic.
#[test]
fn protocol_rejects_garbage() {
    // A lone enum tag with no payload cannot form a valid message.
    let result = decode(&[0xff, 0xff, 0xff, 0xff]);
    assert!(result.is_err(), "garbage must not decode to a message");

    // An empty buffer cannot even hold the enum discriminant.
    assert!(decode(&[]).is_err());
}

// 11. Randomized convergence: arbitrary concurrent appends by two peers always
//     converge and preserve every edit (no lost updates).
fn edits_strategy() -> impl Strategy<Value = Vec<String>> {
    prop::collection::vec(prop::string::string_regex("[a-z]{0,5}").unwrap(), 0..6)
}

proptest! {
    #[test]
    fn random_concurrent_edits_converge(
        a_edits in edits_strategy(),
        b_edits in edits_strategy(),
    ) {
        let a = {
            let mut r = DocRegistry::new();
            r.create_with_client_id("d", 1);
            r
        };
        let b = peer("d", 2);

        // Shared base so both replicas start from the same history.
        let base = a.append_text("d", "seed:").unwrap();
        b.apply_update("d", &base).unwrap();

        // Concurrent offline edits.
        for e in &a_edits {
            a.append_text("d", e).unwrap();
        }
        for e in &b_edits {
            b.append_text("d", e).unwrap();
        }

        // Bidirectional sync using state vectors.
        let sv_a = a.state_vector("d").unwrap();
        let sv_b = b.state_vector("d").unwrap();
        let b_to_a = b.missing_update("d", &sv_a).unwrap();
        let a_to_b = a.missing_update("d", &sv_b).unwrap();
        a.apply_update("d", &b_to_a).unwrap();
        b.apply_update("d", &a_to_b).unwrap();

        let ta = a.text("d").unwrap();
        let tb = b.text("d").unwrap();
        prop_assert_eq!(&ta, &tb, "convergence failed");

        for e in a_edits.iter().chain(b_edits.iter()) {
            prop_assert!(ta.contains(e.as_str()), "lost edit {:?} in {:?}", e, ta);
        }
    }
}

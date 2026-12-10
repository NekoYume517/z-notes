//! Integration + property tests for the end-to-end encryption kernel.
//!
//! Covers: arbitrary-plaintext round-trips, tamper detection on *every* byte of
//! an envelope, cross-key isolation, nonce uniqueness, session-key derivation,
//! associated-data context binding (cross-document / replay rejection),
//! transcript-bound key confirmation and device trust anchoring, X25519
//! master-key wrapping (wrong-device, key-substitution and tamper rejection),
//! parse-level size/version rejection, and fingerprinting. The proptests use
//! `proptest` like the rest of the crate.

use proptest::prelude::*;
use znotes_sync::{
    decrypt, derive_session_key, device_fingerprint, doc_context, encrypt, exchange_transcript,
    unwrap_master_key, verify_key_confirmation, wrap_master_key, Algorithm, CryptoError,
    DeviceKeyPair, Envelope, MasterKey, WrappedMasterKey, MAX_ENVELOPE_LEN,
};

/// A deterministic master key for the hand-written cases.
fn master(seed: u8) -> MasterKey {
    MasterKey::from_bytes([seed; 32])
}

/// A fixed content context for tests that do not care about document identity.
const CTX: &[u8] = b"znotes/doc/test-doc";

// 1. Property: any plaintext round-trips through encrypt/decrypt unchanged.
proptest! {
    #[test]
    fn arbitrary_plaintext_round_trips(plaintext in prop::collection::vec(any::<u8>(), 0..4096)) {
        let keys = master(7).derive().unwrap();
        let envelope = encrypt(keys.encryption_key(), CTX, &plaintext).unwrap();
        let recovered = decrypt(keys.encryption_key(), CTX, &envelope).unwrap();
        prop_assert_eq!(recovered, plaintext);
    }
}

// 2. Deterministic: flipping ANY single byte of the serialized envelope makes
//    decryption fail (never returns empty/partial plaintext).
#[test]
fn tampering_any_ciphertext_byte_fails() {
    let keys = master(1).derive().unwrap();
    let env = encrypt(keys.encryption_key(), CTX, b"attack at dawn").unwrap();
    let bytes = env.to_bytes();
    assert!(bytes.len() > 30);

    for index in 0..bytes.len() {
        let mut tampered = bytes.clone();
        tampered[index] ^= 0x01;
        // Either parsing or decryption must reject; it must never yield Ok.
        let outcome = Envelope::from_bytes(&tampered)
            .and_then(|parsed| decrypt(keys.encryption_key(), CTX, &parsed));
        assert!(
            outcome.is_err(),
            "tampering byte {index} was accepted: {outcome:?}"
        );
    }
}

// 3. Property: a randomly chosen byte flip likewise always fails, and never
//    silently yields the original-adjacent plaintext.
proptest! {
    #[test]
    fn random_single_byte_flip_always_fails(
        plaintext in prop::collection::vec(any::<u8>(), 1..512),
        bit in 0u8..8,
    ) {
        let keys = master(2).derive().unwrap();
        let env = encrypt(keys.encryption_key(), CTX, &plaintext).unwrap();
        let mut bytes = env.to_bytes();
        let index = (plaintext.len() * 31 + 7) % bytes.len();
        bytes[index] ^= 1 << bit;

        let result = Envelope::from_bytes(&bytes)
            .and_then(|parsed| decrypt(keys.encryption_key(), CTX, &parsed));
        prop_assert!(result.is_err(), "tampered envelope decrypted");
    }
}

// 4. Different keys never decrypt each other's ciphertext.
#[test]
fn different_keys_cannot_decrypt() {
    let keys_a = master(10).derive().unwrap();
    let keys_b = master(11).derive().unwrap();
    let env = encrypt(keys_a.encryption_key(), CTX, b"secret note").unwrap();

    let err = decrypt(keys_b.encryption_key(), CTX, &env).unwrap_err();
    assert!(matches!(err, CryptoError::Decrypt), "got {err:?}");

    // Sanity: the right key still works, proving the failure was the key.
    assert_eq!(
        decrypt(keys_a.encryption_key(), CTX, &env).unwrap(),
        b"secret note"
    );
}

// 5. Nonces are never reused: the same plaintext under the same key produces a
//    different nonce and different ciphertext each time.
#[test]
fn nonce_is_unique_per_encryption() {
    let keys = master(3).derive().unwrap();
    let plaintext = b"same plaintext, twice";

    let first = encrypt(keys.encryption_key(), CTX, plaintext).unwrap();
    let second = encrypt(keys.encryption_key(), CTX, plaintext).unwrap();

    assert_ne!(first.nonce, second.nonce, "nonces must differ");
    assert_ne!(first.ciphertext, second.ciphertext, "ciphertexts must differ");

    // Both still decrypt to the same plaintext.
    assert_eq!(decrypt(keys.encryption_key(), CTX, &first).unwrap(), plaintext);
    assert_eq!(decrypt(keys.encryption_key(), CTX, &second).unwrap(), plaintext);
}

// 6. Session keys: deterministic per context, distinct across contexts and
//    masters, and usable as AEAD keys in their own right.
#[test]
fn session_keys_are_deterministic_and_context_bound() {
    let master_key = master(20);

    let a1 = derive_session_key(&master_key, b"doc-1/epoch-1").unwrap();
    let a2 = derive_session_key(&master_key, b"doc-1/epoch-1").unwrap();
    let b = derive_session_key(&master_key, b"doc-2/epoch-1").unwrap();
    let other = derive_session_key(&master(21), b"doc-1/epoch-1").unwrap();

    assert_eq!(a1.expose(), a2.expose(), "same context must match");
    assert_ne!(a1.expose(), b.expose(), "different context must differ");
    assert_ne!(a1.expose(), other.expose(), "different master must differ");
    // And the session key is independent of the content-encryption key.
    assert_ne!(a1.expose(), master(20).derive().unwrap().encryption_key().expose());

    // It works as a real AEAD key.
    let env = encrypt(&a1, b"znotes/session/test", b"collab message").unwrap();
    assert_eq!(decrypt(&a1, b"znotes/session/test", &env).unwrap(), b"collab message");
}

// 7. P0-1: an envelope is bound to the context it was encrypted under. A blob
//    moved to another document (different context) fails authentication; the
//    right context still decrypts.
#[test]
fn ciphertext_is_bound_to_its_context() {
    let keys = master(12).derive().unwrap();
    let doc_a = doc_context("note-a");
    let doc_b = doc_context("note-b");
    assert_ne!(doc_a, doc_b);

    let env = encrypt(keys.encryption_key(), &doc_a, b"balance = 100").unwrap();

    // Decrypting the very same ciphertext under document B must fail.
    let err = decrypt(keys.encryption_key(), &doc_b, &env).unwrap_err();
    assert!(matches!(err, CryptoError::Decrypt), "got {err:?}");

    // Under document A it still works, proving the failure was the context.
    assert_eq!(
        decrypt(keys.encryption_key(), &doc_a, &env).unwrap(),
        b"balance = 100"
    );

    // An empty context and a doc context are also distinct bindings.
    assert!(decrypt(keys.encryption_key(), b"", &env).is_err());
}

// 8. Key confirmation: transcript-bound. Equal transcripts under the same master
//    agree; a different transcript or a different master does not. Reusing a tag
//    for another transcript fails verification.
#[test]
fn exchange_confirmation_is_transcript_bound() {
    let m = master(30);
    let eph = [0x11; 32];
    let recv = [0x22; 32];
    let sender = [0x33; 32];
    let recv_dev_a = [0x44; 32];
    let recv_dev_b = [0x55; 32];

    let t1 = exchange_transcript(&eph, &recv, &sender, &recv_dev_a);
    let t2 = exchange_transcript(&eph, &recv, &sender, &recv_dev_b);

    let c1 = m.exchange_confirmation(&t1).unwrap();
    let c1_again = m.exchange_confirmation(&t1).unwrap();
    let c2 = m.exchange_confirmation(&t2).unwrap();
    let c_other_master = master(31).exchange_confirmation(&t1).unwrap();

    assert_eq!(c1, c1_again, "same transcript + master must match");
    assert_ne!(c1, c2, "different transcript must differ");
    assert_ne!(c1, c_other_master, "different master must differ");

    // verify_key_confirmation: match ok, mismatch -> KeyConfirmation.
    assert!(verify_key_confirmation(&c1, &c1_again).is_ok());
    assert!(matches!(
        verify_key_confirmation(&c1, &c2),
        Err(CryptoError::KeyConfirmation)
    ));
}

// 9. Envelope header validation: a wrong version or algorithm is rejected
//    explicitly, not treated as data.
#[test]
fn envelope_rejects_unsupported_header() {
    let keys = master(4).derive().unwrap();
    let mut env = encrypt(keys.encryption_key(), CTX, b"payload").unwrap();

    env.version = 99;
    assert!(matches!(
        decrypt(keys.encryption_key(), CTX, &env),
        Err(CryptoError::UnsupportedVersion(99))
    ));

    env.version = znotes_sync::ENVELOPE_VERSION;
    env.algorithm = Algorithm::X25519XChaCha20Poly1305; // wrong kind for content
    assert!(matches!(
        decrypt(keys.encryption_key(), CTX, &env),
        Err(CryptoError::UnsupportedAlgorithm(_))
    ));
}

// 10. Envelope byte round-trip and malformed-buffer rejection.
#[test]
fn envelope_bytes_round_trip_and_truncation() {
    let keys = master(5).derive().unwrap();
    let env = encrypt(keys.encryption_key(), CTX, b"round trip").unwrap();

    let bytes = env.to_bytes();
    let parsed = Envelope::from_bytes(&bytes).unwrap();
    assert_eq!(parsed, env);
    assert_eq!(decrypt(keys.encryption_key(), CTX, &parsed).unwrap(), b"round trip");

    // Truncating below the minimum header is malformed outright.
    assert!(matches!(
        Envelope::from_bytes(&bytes[..10]),
        Err(CryptoError::Malformed(_))
    ));
    assert!(matches!(
        Envelope::from_bytes(&[]),
        Err(CryptoError::Malformed(_))
    ));

    // Dropping one ciphertext byte keeps the header parseable, but the payload
    // must fail authentication rather than decrypt to something short.
    let shortened = &bytes[..bytes.len() - 1];
    match Envelope::from_bytes(shortened) {
        Err(_) => {}
        Ok(parsed) => assert!(
            decrypt(keys.encryption_key(), CTX, &parsed).is_err(),
            "truncated ciphertext authenticated"
        ),
    }
}

// 11. Key wrapping: a new device recovers the exact master key; a different
//     device cannot; tampering is rejected; the byte form round-trips.
#[test]
fn master_key_wrapping_round_trip_and_rejection() {
    let master_key = master(40);
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let wrapped =
        wrap_master_key(&master_key, &sender.public_bytes(), &device.public_bytes()).unwrap();

    // Right device recovers the same master (compare via the secret, and via a
    // confirmation recomputed by the recovered key).
    let recovered = unwrap_master_key(&device, &wrapped).unwrap();
    assert_eq!(recovered.expose(), master_key.expose());
    assert_eq!(
        recovered.exchange_confirmation(b"check").unwrap(),
        master_key.exchange_confirmation(b"check").unwrap()
    );

    // A different device cannot open it.
    let stranger = DeviceKeyPair::generate().unwrap();
    assert!(matches!(
        unwrap_master_key(&stranger, &wrapped),
        Err(CryptoError::Decrypt)
    ));

    // Byte form round-trips.
    let bytes = wrapped.to_bytes();
    assert_eq!(WrappedMasterKey::from_bytes(&bytes).unwrap(), wrapped);

    // Tampering any byte of the wrapped envelope is rejected.
    for index in 0..bytes.len() {
        let mut tampered = bytes.clone();
        tampered[index] ^= 0x80;
        let outcome = WrappedMasterKey::from_bytes(&tampered)
            .and_then(|parsed| unwrap_master_key(&device, &parsed));
        assert!(
            outcome.is_err(),
            "tampering wrapped byte {index} was accepted"
        );
    }
}

// 12. P0-2 (a): tampering the recipient public key makes unwrap fail, both
//     because it is AEAD associated data and part of the wrap salt.
#[test]
fn unwrap_rejects_tampered_recipient_public() {
    let master_key = master(50);
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let wrapped =
        wrap_master_key(&master_key, &sender.public_bytes(), &device.public_bytes()).unwrap();

    // Substitute a different recipient public key: the blob is no longer for us.
    let mut tampered = wrapped.clone();
    tampered.recipient_public[0] ^= 0xff;
    assert!(matches!(
        unwrap_master_key(&device, &tampered),
        Err(CryptoError::Decrypt)
    ));

    // Substitute the sender device key: authenticated header → decryption fails.
    let mut tampered_sender = wrapped.clone();
    tampered_sender.sender_device_pub[0] ^= 0xff;
    assert!(matches!(
        unwrap_master_key(&device, &tampered_sender),
        Err(CryptoError::Decrypt)
    ));
}

// 13. P0-2 (b): a mismatched confirmation tag is rejected with a clear error.
#[test]
fn unwrap_rejects_bad_confirmation() {
    let master_key = master(51);
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let mut wrapped =
        wrap_master_key(&master_key, &sender.public_bytes(), &device.public_bytes()).unwrap();

    wrapped.confirmation[0] ^= 0x01;
    assert!(matches!(
        unwrap_master_key(&device, &wrapped),
        Err(CryptoError::KeyConfirmation)
    ));
}

// 14. P0-2 (c): a confirmation produced for one exchange cannot be reused for a
//     different one (different transcript), even with the same master key.
#[test]
fn confirmation_cannot_be_replayed_across_exchanges() {
    let master_key = master(52);
    let sender = DeviceKeyPair::generate().unwrap();
    let device_a = DeviceKeyPair::generate().unwrap();
    let device_b = DeviceKeyPair::generate().unwrap();

    let wrap_a =
        wrap_master_key(&master_key, &sender.public_bytes(), &device_a.public_bytes()).unwrap();
    let wrap_b =
        wrap_master_key(&master_key, &sender.public_bytes(), &device_b.public_bytes()).unwrap();
    assert_ne!(
        wrap_a.confirmation, wrap_b.confirmation,
        "distinct exchanges must carry distinct confirmations"
    );

    // Graft A's confirmation onto B: B's transcript differs, so it must not pass.
    let mut grafted = wrap_b.clone();
    grafted.confirmation = wrap_a.confirmation;
    assert!(matches!(
        unwrap_master_key(&device_b, &grafted),
        Err(CryptoError::KeyConfirmation)
    ));
}

// 15. A persisted device key round-trips: rebuilding from its (zeroizing) secret
//     bytes can still unwrap a key addressed to its public key.
#[test]
fn device_key_persists_across_reload() {
    let master_key = master(41);
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let public = device.public_bytes();
    let wrapped = wrap_master_key(&master_key, &sender.public_bytes(), &public).unwrap();

    let reloaded = DeviceKeyPair::from_secret_bytes(*device.secret_bytes());
    assert_eq!(reloaded.public_bytes(), public);
    let recovered = unwrap_master_key(&reloaded, &wrapped).unwrap();
    assert_eq!(recovered.expose(), master_key.expose());
}

// 16. Device fingerprints: stable for the same key, distinct across keys, and a
//     short colon-separated 8-byte SHA-256 prefix.
#[test]
fn device_fingerprint_is_stable_short_and_distinct() {
    let a = DeviceKeyPair::generate().unwrap();
    let b = DeviceKeyPair::generate().unwrap();

    let fa = device_fingerprint(&a.public_bytes());
    assert_eq!(fa, device_fingerprint(&a.public_bytes()), "must be stable");
    assert_eq!(fa, a.fingerprint());
    assert_ne!(fa, device_fingerprint(&b.public_bytes()), "distinct keys differ");

    // 8 bytes rendered as 16 hex digits + 7 separators = 23 chars.
    assert_eq!(fa.len(), 23, "unexpected fingerprint format: {fa}");
    assert_eq!(fa.matches(':').count(), 7);
    assert!(fa.chars().all(|c| c == ':' || c.is_ascii_hexdigit()));
}

// 17. A wrapped-key envelope cannot be misread as a content envelope (and vice
//     versa): the algorithm tag and length guard the boundary.
#[test]
fn wrapped_and_content_envelopes_do_not_cross_over() {
    let master_key = master(42);
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let wrapped =
        wrap_master_key(&master_key, &sender.public_bytes(), &device.public_bytes()).unwrap();

    // Content parser rejects the wrap algorithm id.
    let content_err = Envelope::from_bytes(&wrapped.to_bytes());
    assert!(matches!(
        content_err,
        Err(CryptoError::UnsupportedAlgorithm(_))
    ));

    // Wrap parser rejects a content envelope (too short to be a wrap envelope,
    // and tagged with the wrong algorithm if the length ever lines up).
    let keys = master(42).derive().unwrap();
    let content = encrypt(keys.encryption_key(), CTX, b"hi").unwrap();
    let wrap_err = WrappedMasterKey::from_bytes(&content.to_bytes());
    assert!(
        wrap_err.is_err(),
        "content envelope was accepted as a wrapped key"
    );
}

// 18. Empty plaintext is a legitimate payload (produces just the AEAD tag) and
//     still authenticates.
#[test]
fn empty_plaintext_round_trips() {
    let keys = master(6).derive().unwrap();
    let env = encrypt(keys.encryption_key(), CTX, b"").unwrap();
    assert_eq!(env.ciphertext.len(), znotes_sync::TAG_LEN);
    assert_eq!(decrypt(keys.encryption_key(), CTX, &env).unwrap(), Vec::<u8>::new());
}

// 19. P1: parsers reject oversized buffers before doing anything else.
#[test]
fn parsers_reject_oversized_buffers() {
    let oversized = vec![0u8; MAX_ENVELOPE_LEN + 1];
    assert!(matches!(
        Envelope::from_bytes(&oversized),
        Err(CryptoError::TooLarge(n)) if n == MAX_ENVELOPE_LEN + 1
    ));
    assert!(matches!(
        WrappedMasterKey::from_bytes(&oversized),
        Err(CryptoError::TooLarge(n)) if n == MAX_ENVELOPE_LEN + 1
    ));
}

// 20. P1: unknown versions are rejected at parse time, not deferred to decrypt.
#[test]
fn parsers_reject_unknown_versions() {
    let keys = master(8).derive().unwrap();
    let env_bytes = encrypt(keys.encryption_key(), CTX, b"payload").unwrap().to_bytes();

    // Flip the content-envelope version byte to something unsupported.
    let mut bad = env_bytes.clone();
    bad[0] = 99;
    assert!(matches!(
        Envelope::from_bytes(&bad),
        Err(CryptoError::UnsupportedVersion(99))
    ));

    // And the wrapped-key parser likewise.
    let sender = DeviceKeyPair::generate().unwrap();
    let device = DeviceKeyPair::generate().unwrap();
    let wrap_bytes =
        wrap_master_key(&master(9), &sender.public_bytes(), &device.public_bytes())
            .unwrap()
            .to_bytes();
    let mut bad_wrap = wrap_bytes.clone();
    bad_wrap[0] = 99;
    assert!(matches!(
        WrappedMasterKey::from_bytes(&bad_wrap),
        Err(CryptoError::UnsupportedWrappedVersion(99))
    ));
}

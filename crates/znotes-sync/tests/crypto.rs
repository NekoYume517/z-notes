//! Integration + property tests for the end-to-end encryption kernel.
//!
//! Covers: arbitrary-plaintext round-trips, tamper detection on *every* byte of
//! an envelope, cross-key isolation, nonce uniqueness, session-key derivation,
//! key confirmation, and X25519 master-key wrapping (including wrong-device and
//! tamper rejection). The proptests use `proptest` like the rest of the crate.

use proptest::prelude::*;
use znotes_sync::{
    decrypt, derive_session_key, encrypt, unwrap_master_key, wrap_master_key, Algorithm,
    CryptoError, DeviceKeyPair, Envelope, MasterKey, WrappedMasterKey,
};

/// A deterministic master key for the hand-written cases.
fn master(seed: u8) -> MasterKey {
    MasterKey::from_bytes([seed; 32])
}

// 1. Property: any plaintext round-trips through encrypt/decrypt unchanged.
proptest! {
    #[test]
    fn arbitrary_plaintext_round_trips(plaintext in prop::collection::vec(any::<u8>(), 0..4096)) {
        let keys = master(7).derive().unwrap();
        let envelope = encrypt(keys.encryption_key(), &plaintext).unwrap();
        let recovered = decrypt(keys.encryption_key(), &envelope).unwrap();
        prop_assert_eq!(recovered, plaintext);
    }
}

// 2. Deterministic: flipping ANY single byte of the serialized envelope makes
//    decryption fail (never returns empty/partial plaintext).
#[test]
fn tampering_any_ciphertext_byte_fails() {
    let keys = master(1).derive().unwrap();
    let env = encrypt(keys.encryption_key(), b"attack at dawn").unwrap();
    let bytes = env.to_bytes();
    assert!(bytes.len() > 30);

    for index in 0..bytes.len() {
        let mut tampered = bytes.clone();
        tampered[index] ^= 0x01;
        // Either parsing or decryption must reject; it must never yield Ok.
        let outcome = Envelope::from_bytes(&tampered)
            .and_then(|parsed| decrypt(keys.encryption_key(), &parsed));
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
        let env = encrypt(keys.encryption_key(), &plaintext).unwrap();
        let mut bytes = env.to_bytes();
        let index = (plaintext.len() * 31 + 7) % bytes.len();
        bytes[index] ^= 1 << bit;

        let result = Envelope::from_bytes(&bytes)
            .and_then(|parsed| decrypt(keys.encryption_key(), &parsed));
        prop_assert!(result.is_err(), "tampered envelope decrypted");
    }
}

// 4. Different keys never decrypt each other's ciphertext.
#[test]
fn different_keys_cannot_decrypt() {
    let keys_a = master(10).derive().unwrap();
    let keys_b = master(11).derive().unwrap();
    let env = encrypt(keys_a.encryption_key(), b"secret note").unwrap();

    let err = decrypt(keys_b.encryption_key(), &env).unwrap_err();
    assert!(matches!(err, CryptoError::Decrypt), "got {err:?}");

    // Sanity: the right key still works, proving the failure was the key.
    assert_eq!(decrypt(keys_a.encryption_key(), &env).unwrap(), b"secret note");
}

// 5. Nonces are never reused: the same plaintext under the same key produces a
//    different nonce and different ciphertext each time.
#[test]
fn nonce_is_unique_per_encryption() {
    let keys = master(3).derive().unwrap();
    let plaintext = b"same plaintext, twice";

    let first = encrypt(keys.encryption_key(), plaintext).unwrap();
    let second = encrypt(keys.encryption_key(), plaintext).unwrap();

    assert_ne!(first.nonce, second.nonce, "nonces must differ");
    assert_ne!(first.ciphertext, second.ciphertext, "ciphertexts must differ");

    // Both still decrypt to the same plaintext.
    assert_eq!(decrypt(keys.encryption_key(), &first).unwrap(), plaintext);
    assert_eq!(decrypt(keys.encryption_key(), &second).unwrap(), plaintext);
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
    let env = encrypt(&a1, b"collab message").unwrap();
    assert_eq!(decrypt(&a1, &env).unwrap(), b"collab message");
}

// 7. Key confirmation: equal for the same master, different for different ones,
//    and stable across calls.
#[test]
fn key_confirmation_matches_and_distinguishes() {
    let c1 = master(30).key_confirmation().unwrap();
    let c2 = master(30).key_confirmation().unwrap();
    let c3 = master(31).key_confirmation().unwrap();

    assert_eq!(c1, c2);
    assert_ne!(c1, c3);
    // Matches the value reached through the derived key set.
    assert_eq!(c1, master(30).derive().unwrap().key_confirmation().unwrap());
}

// 8. Envelope header validation: a wrong version or algorithm is rejected
//    explicitly, not treated as data.
#[test]
fn envelope_rejects_unsupported_header() {
    let keys = master(4).derive().unwrap();
    let mut env = encrypt(keys.encryption_key(), b"payload").unwrap();

    env.version = 99;
    assert!(matches!(
        decrypt(keys.encryption_key(), &env),
        Err(CryptoError::UnsupportedVersion(99))
    ));

    env.version = znotes_sync::ENVELOPE_VERSION;
    env.algorithm = Algorithm::X25519XChaCha20Poly1305; // wrong kind for content
    assert!(matches!(
        decrypt(keys.encryption_key(), &env),
        Err(CryptoError::UnsupportedAlgorithm(_))
    ));
}

// 9. Envelope byte round-trip and malformed-buffer rejection.
#[test]
fn envelope_bytes_round_trip_and_truncation() {
    let keys = master(5).derive().unwrap();
    let env = encrypt(keys.encryption_key(), b"round trip").unwrap();

    let bytes = env.to_bytes();
    let parsed = Envelope::from_bytes(&bytes).unwrap();
    assert_eq!(parsed, env);
    assert_eq!(decrypt(keys.encryption_key(), &parsed).unwrap(), b"round trip");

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
            decrypt(keys.encryption_key(), &parsed).is_err(),
            "truncated ciphertext authenticated"
        ),
    }
}

// 10. Key wrapping: a new device recovers the exact master key; a different
//     device cannot; tampering is rejected; the byte form round-trips.
#[test]
fn master_key_wrapping_round_trip_and_rejection() {
    let master_key = master(40);
    let device = DeviceKeyPair::generate().unwrap();
    let wrapped = wrap_master_key(&master_key, &device.public_bytes()).unwrap();

    // Right device recovers the same master (compare via key confirmation so we
    // never print the secret).
    let recovered = unwrap_master_key(&device, &wrapped).unwrap();
    assert_eq!(
        recovered.key_confirmation().unwrap(),
        master_key.key_confirmation().unwrap()
    );
    assert_eq!(recovered.expose(), master_key.expose());

    // A different device cannot open it.
    let stranger = DeviceKeyPair::generate().unwrap();
    assert!(matches!(
        unwrap_master_key(&stranger, &wrapped),
        Err(CryptoError::Decrypt)
    ));

    // Tampering any byte of the wrapped envelope is rejected.
    let bytes = wrapped.to_bytes();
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

// 11. A persisted device key round-trips: rebuilding from its secret bytes can
//     still unwrap a key addressed to its public key.
#[test]
fn device_key_persists_across_reload() {
    let master_key = master(41);
    let device = DeviceKeyPair::generate().unwrap();
    let public = device.public_bytes();
    let wrapped = wrap_master_key(&master_key, &public).unwrap();

    let reloaded = DeviceKeyPair::from_secret_bytes(device.secret_bytes());
    assert_eq!(reloaded.public_bytes(), public);
    let recovered = unwrap_master_key(&reloaded, &wrapped).unwrap();
    assert_eq!(recovered.expose(), master_key.expose());
}

// 12. A wrapped-key envelope cannot be misread as a content envelope (and vice
//     versa): the algorithm tag guards the boundary.
#[test]
fn wrapped_and_content_envelopes_do_not_cross_over() {
    let master_key = master(42);
    let device = DeviceKeyPair::generate().unwrap();
    let wrapped = wrap_master_key(&master_key, &device.public_bytes()).unwrap();

    // Content parser rejects the wrap algorithm id.
    let content_err = Envelope::from_bytes(&wrapped.to_bytes());
    assert!(matches!(
        content_err,
        Err(CryptoError::UnsupportedAlgorithm(_))
    ));

    // Wrap parser rejects a content envelope (too short to be a wrap envelope,
    // and tagged with the wrong algorithm if the length ever lines up).
    let keys = master(42).derive().unwrap();
    let content = encrypt(keys.encryption_key(), b"hi").unwrap();
    let wrap_err = WrappedMasterKey::from_bytes(&content.to_bytes());
    assert!(
        wrap_err.is_err(),
        "content envelope was accepted as a wrapped key"
    );
}

// 13. Empty plaintext is a legitimate payload (produces just the AEAD tag) and
//     still authenticates.
#[test]
fn empty_plaintext_round_trips() {
    let keys = master(6).derive().unwrap();
    let env = encrypt(keys.encryption_key(), b"").unwrap();
    assert_eq!(env.ciphertext.len(), znotes_sync::TAG_LEN);
    assert_eq!(decrypt(keys.encryption_key(), &env).unwrap(), Vec::<u8>::new());
}

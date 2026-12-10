//! End-to-end encryption kernel for Z-Notes sync and cloud archives.
//!
//! The server is treated as **honest-but-curious and storage-only**: it relays
//! and persists opaque ciphertext, and is never handed a key. Everything below
//! runs on the client; the only artefact that leaves the device is an
//! [`Envelope`] of already-encrypted bytes.
//!
//! # Threat model
//!
//! **What the server can see / store:**
//! * the document id, share rows, timestamps and every byte of the stored blob:
//!   the envelope [`version`](Envelope::version), the [`algorithm`](Envelope::algorithm)
//!   id, the [`nonce`](Envelope::nonce) and the [`ciphertext`](Envelope::ciphertext)
//!   (whose length leaks the plaintext length, padded only if a caller chooses
//!   to);
//! * connection timing, message sizes and fan-out traffic patterns.
//!
//! **What the server cannot see or do:**
//! * the plaintext note contents, the master key, any device private key or any
//!   derived key — none of them are ever serialised into an envelope;
//! * forge or silently alter data: [`decrypt`] rejects *any* tampering of the
//!   nonce, ciphertext or authenticated header, returning [`CryptoError::Decrypt`]
//!   instead of empty or partial plaintext;
//! * derive the key from the ciphertext (AEAD confidentiality under XChaCha20).
//!
//! # Key hierarchy
//!
//! ```text
//! user passphrase ──Argon2id (docs/ARCHITECTURE.md §9)──► MasterKey (32B, client only)
//!   MasterKey ──HKDF-SHA256(info="…/encryption")──► EncryptionKey (32B AEAD key)
//!            └──HKDF-SHA256(info="…/mac")────────► MacKey (32B, key confirmation)
//!   MasterKey ──HKDF-SHA256(info="…/session/<ctx>")─► SessionKey (per collaboration context)
//!   MasterKey ──X25519 ECDH + HKDF-SHA256 + XChaCha20-Poly1305──► WrappedMasterKey
//! ```
//!
//! The passphrase → master-key step (Argon2id) lives above this module so that
//! an already-unlocked 32-byte master key can be handed in directly. Key
//! derivation is always HKDF-SHA256 with distinct `info` labels — never a
//! bespoke construction.
//!
//! A new device joins by generating a [`DeviceKeyPair`], sharing only its
//! public key, and receiving a [`WrappedMasterKey`]: an ECIES-style envelope
//! (ephemeral X25519 key agreement, HKDF, then XChaCha20-Poly1305) that only
//! that device's private key can open. The server never sees the master key in
//! this exchange either.
//!
//! # Choosing an algorithm
//!
//! Content encryption is **XChaCha20-Poly1305** (RFC 8439 construction with a
//! 192-bit nonce). The wide nonce makes random nonces safe without a counter or
//! per-key state: two encryptions of the same plaintext under the same key draw
//! independent 24-byte nonces with negligible collision probability, so a
//! retried upload is never a nonce reuse. It is a pure-Rust, constant-time AEAD
//! from RustCrypto with no hardware requirement, which suits the desktop/server
//! targets better than AES-GCM (which needs AES-NI for both speed and
//! side-channel resistance). AES-256-GCM could be added later behind the same
//! [`Algorithm`] tag without breaking stored envelopes.
//!
//! # Server-side storage contract
//!
//! For every encrypted document the server persists exactly the fields of an
//! [`Envelope`]: `version` (1 byte), `algorithm` (1 byte), `nonce` (24 bytes)
//! and `ciphertext` (variable). [`Envelope::to_bytes`] / [`Envelope::from_bytes`]
//! give the canonical flat binary form for a BLOB column; [`Envelope`] also
//! derives `serde` if a backend prefers structured storage. The server must not
//! interpret, deduplicate by plaintext, or validate anything beyond size limits.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

/// Length of a master or derived symmetric key, in bytes (256-bit).
pub const KEY_LEN: usize = 32;
/// Alias spelling out that the master secret is 32 bytes.
pub const MASTER_KEY_LEN: usize = KEY_LEN;
/// Length of an XChaCha20-Poly1305 nonce, in bytes (192-bit).
pub const NONCE_LEN: usize = 24;
/// Length of the Poly1305 authentication tag appended to every ciphertext.
pub const TAG_LEN: usize = 16;
/// Current content-envelope format version.
pub const ENVELOPE_VERSION: u8 = 1;
/// Current wrapped-master-key format version.
pub const WRAPPED_KEY_VERSION: u8 = 1;

// HKDF domain-separation labels. Distinct `info` strings keep every derived key
// independent even though they share one master secret.
const MASTER_SALT: &[u8] = b"znotes/v1/master-salt";
const ENC_INFO: &[u8] = b"znotes/v1/key/encryption";
const MAC_INFO: &[u8] = b"znotes/v1/key/mac";
const SESSION_SALT: &[u8] = b"znotes/v1/session-salt";
const SESSION_INFO_PREFIX: &[u8] = b"znotes/v1/session/";
const WRAP_INFO: &[u8] = b"znotes/v1/master-key-wrap";
const CONFIRM_INFO: &[u8] = b"znotes/v1/key-confirmation";

type HmacSha256 = Hmac<Sha256>;

/// Cryptographic algorithm identifiers carried in an envelope header.
///
/// The numeric `id()` is what is serialised; the variants are the closed set a
/// build understands. Unknown ids are rejected rather than guessed at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum Algorithm {
    /// Content / session payload: XChaCha20-Poly1305 AEAD.
    XChaCha20Poly1305 = 1,
    /// Wrapped master key: ephemeral X25519 ECDH + HKDF-SHA256 + XChaCha20-Poly1305.
    X25519XChaCha20Poly1305 = 2,
}

impl Algorithm {
    /// The on-the-wire numeric identifier.
    pub fn id(self) -> u8 {
        self as u8
    }

    /// Map a stored id back to a variant, rejecting anything unknown.
    pub fn from_id(id: u8) -> Option<Self> {
        match id {
            1 => Some(Algorithm::XChaCha20Poly1305),
            2 => Some(Algorithm::X25519XChaCha20Poly1305),
            _ => None,
        }
    }
}

/// Errors produced by the encryption kernel.
///
/// Every failure mode is explicit: in particular a failed authentication is
/// always [`CryptoError::Decrypt`], never an empty or partial plaintext.
#[derive(Debug, Error)]
pub enum CryptoError {
    /// The operating-system randomness source failed.
    #[error("randomness source failed: {0}")]
    Random(String),
    /// AEAD authentication failed: the ciphertext was tampered with, the nonce
    /// or header was altered, or the key is simply wrong.
    #[error("ciphertext failed authentication (corrupt data or wrong key)")]
    Decrypt,
    /// The content-envelope version is not one this build understands.
    #[error("unsupported envelope version: {0}")]
    UnsupportedVersion(u8),
    /// The wrapped-key envelope version is not one this build understands.
    #[error("unsupported wrapped-key version: {0}")]
    UnsupportedWrappedVersion(u8),
    /// The algorithm id is not one this build understands (or not valid for the
    /// envelope kind it appeared in).
    #[error("unsupported algorithm id: {0}")]
    UnsupportedAlgorithm(u8),
    /// A byte buffer could not be parsed as the expected envelope shape.
    #[error("malformed envelope: {0}")]
    Malformed(&'static str),
    /// Key derivation (HKDF/HMAC) failed, e.g. an impossible output length.
    #[error("key derivation failed: {0}")]
    Kdf(String),
    /// ECDH produced the all-zero shared secret (a small-order public key).
    #[error("key agreement produced an invalid (all-zero) shared secret")]
    InvalidSharedSecret,
}

/// Fill `buf` from the OS CSPRNG.
fn fill_random(buf: &mut [u8]) -> Result<(), CryptoError> {
    getrandom::fill(buf).map_err(|e| CryptoError::Random(e.to_string()))
}

/// HKDF-SHA256 extract-then-expand into exactly 32 bytes.
fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = [0u8; KEY_LEN];
    hk.expand(info, &mut okm)
        .map_err(|e| CryptoError::Kdf(e.to_string()))?;
    Ok(okm)
}

/// A 32-byte master secret. Lives only on the client and is zeroized on drop.
///
/// Created from an unlocked passphrase (Argon2id output) via
/// [`MasterKey::from_bytes`] or freshly via [`MasterKey::generate`]. All
/// encryption keys, session keys and key confirmations are derived from it.
pub struct MasterKey([u8; MASTER_KEY_LEN]);

impl MasterKey {
    /// Generate a fresh random master key from the OS CSPRNG.
    pub fn generate() -> Result<Self, CryptoError> {
        let mut bytes = [0u8; MASTER_KEY_LEN];
        fill_random(&mut bytes)?;
        Ok(MasterKey(bytes))
    }

    /// Wrap an already-derived 32-byte secret (e.g. Argon2id output).
    pub fn from_bytes(bytes: [u8; MASTER_KEY_LEN]) -> Self {
        MasterKey(bytes)
    }

    /// Borrow the raw key bytes. Callers must not persist or transmit these.
    pub fn expose(&self) -> &[u8; MASTER_KEY_LEN] {
        &self.0
    }

    /// Derive the encryption and MAC sub-keys for content protection.
    pub fn derive(&self) -> Result<KeySet, CryptoError> {
        let encryption = hkdf32(&self.0, MASTER_SALT, ENC_INFO)?;
        let mac = hkdf32(&self.0, MASTER_SALT, MAC_INFO)?;
        Ok(KeySet {
            encryption: EncryptionKey(encryption),
            mac: MacKey(mac),
        })
    }

    /// Derive an independent per-context session key for collaboration.
    ///
    /// `context` should uniquely identify the scope the key is for (e.g. a
    /// document id plus an epoch). Different contexts yield unrelated keys;
    /// the same context always yields the same key for the same master.
    pub fn derive_session_key(&self, context: &[u8]) -> Result<SessionKey, CryptoError> {
        let mut info = Vec::with_capacity(SESSION_INFO_PREFIX.len() + context.len());
        info.extend_from_slice(SESSION_INFO_PREFIX);
        info.extend_from_slice(context);
        Ok(EncryptionKey(hkdf32(&self.0, SESSION_SALT, &info)?))
    }

    /// A short public commitment that proves knowledge of the master key
    /// without revealing it (used to confirm a device really joined a vault).
    pub fn key_confirmation(&self) -> Result<[u8; KEY_LEN], CryptoError> {
        self.derive()?.mac.confirm()
    }
}

impl Clone for MasterKey {
    fn clone(&self) -> Self {
        MasterKey(self.0)
    }
}

impl Drop for MasterKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for MasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MasterKey(<redacted>)")
    }
}

/// A derived symmetric key used as the AEAD key for content and session
/// envelopes. Zeroized on drop.
#[derive(Clone)]
pub struct EncryptionKey([u8; KEY_LEN]);

impl EncryptionKey {
    /// Build a key from raw 32-byte material.
    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        EncryptionKey(bytes)
    }

    /// Borrow the raw key bytes.
    pub fn expose(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
}

impl Drop for EncryptionKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EncryptionKey(<redacted>)")
    }
}

/// A per-context session key (AEAD key) for collaboration messages.
pub type SessionKey = EncryptionKey;

/// A derived MAC key, used for key confirmation. Zeroized on drop.
#[derive(Clone)]
pub struct MacKey([u8; KEY_LEN]);

impl MacKey {
    /// HMAC-SHA256 of the fixed key-confirmation label under this key.
    fn confirm(&self) -> Result<[u8; KEY_LEN], CryptoError> {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.0)
            .map_err(|e| CryptoError::Kdf(e.to_string()))?;
        mac.update(CONFIRM_INFO);
        let tag = mac.finalize().into_bytes();
        let mut out = [0u8; KEY_LEN];
        out.copy_from_slice(&tag);
        Ok(out)
    }
}

impl Drop for MacKey {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for MacKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MacKey(<redacted>)")
    }
}

/// The pair of sub-keys derived from a [`MasterKey`]: one for AEAD content and
/// one for key confirmation.
pub struct KeySet {
    encryption: EncryptionKey,
    mac: MacKey,
}

impl KeySet {
    /// The content encryption key.
    pub fn encryption_key(&self) -> &EncryptionKey {
        &self.encryption
    }

    /// The MAC key (key confirmation).
    pub fn mac_key(&self) -> &MacKey {
        &self.mac
    }

    /// Key-confirmation tag for this key set.
    pub fn key_confirmation(&self) -> Result<[u8; KEY_LEN], CryptoError> {
        self.mac.confirm()
    }

    /// Convenience: encrypt a payload with the derived encryption key.
    pub fn encrypt(&self, plaintext: &[u8]) -> Result<Envelope, CryptoError> {
        encrypt(&self.encryption, plaintext)
    }

    /// Convenience: decrypt a payload with the derived encryption key.
    pub fn decrypt(&self, envelope: &Envelope) -> Result<Vec<u8>, CryptoError> {
        decrypt(&self.encryption, envelope)
    }
}

impl fmt::Debug for KeySet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("KeySet(<redacted>)")
    }
}

/// A self-describing ciphertext for content or session payloads.
///
/// This is the unit the server stores and relays. It carries its own format
/// version, algorithm id, nonce and ciphertext so a future algorithm change is
/// a header tag rather than a migration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Envelope {
    /// Envelope format version ([`ENVELOPE_VERSION`]).
    pub version: u8,
    /// AEAD algorithm used to produce `ciphertext`.
    pub algorithm: Algorithm,
    /// Random 192-bit nonce; unique per encryption.
    pub nonce: [u8; NONCE_LEN],
    /// Authenticated ciphertext including the trailing Poly1305 tag.
    pub ciphertext: Vec<u8>,
}

impl Envelope {
    /// Flatten to the canonical server-side byte form:
    /// `version(1) || algorithm(1) || nonce(24) || ciphertext…`.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(2 + NONCE_LEN + self.ciphertext.len());
        out.push(self.version);
        out.push(self.algorithm.id());
        out.extend_from_slice(&self.nonce);
        out.extend_from_slice(&self.ciphertext);
        out
    }

    /// Parse the canonical byte form produced by [`Envelope::to_bytes`].
    ///
    /// Rejects truncated buffers and unknown algorithm ids. The version is
    /// carried through as-is and validated by [`decrypt`].
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CryptoError> {
        if bytes.len() < 2 + NONCE_LEN + TAG_LEN {
            return Err(CryptoError::Malformed("content envelope too short"));
        }
        let version = bytes[0];
        let algorithm = Algorithm::from_id(bytes[1])
            .ok_or(CryptoError::UnsupportedAlgorithm(bytes[1]))?;
        if algorithm != Algorithm::XChaCha20Poly1305 {
            return Err(CryptoError::UnsupportedAlgorithm(bytes[1]));
        }
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&bytes[2..2 + NONCE_LEN]);
        let ciphertext = bytes[2 + NONCE_LEN..].to_vec();
        Ok(Envelope {
            version,
            algorithm,
            nonce,
            ciphertext,
        })
    }
}

/// Encrypt `plaintext` under `key` with XChaCha20-Poly1305 and a fresh random
/// nonce. The same plaintext encrypted twice yields different envelopes.
pub fn encrypt(key: &EncryptionKey, plaintext: &[u8]) -> Result<Envelope, CryptoError> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key.expose()));
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce)?;
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), plaintext)
        .map_err(|_| CryptoError::Decrypt)?;
    Ok(Envelope {
        version: ENVELOPE_VERSION,
        algorithm: Algorithm::XChaCha20Poly1305,
        nonce,
        ciphertext,
    })
}

/// Decrypt and authenticate `envelope` under `key`.
///
/// Fails with [`CryptoError::Decrypt`] on any tampering — it never returns an
/// empty or partial plaintext. An unsupported version or algorithm id is
/// rejected before any crypto is attempted.
pub fn decrypt(key: &EncryptionKey, envelope: &Envelope) -> Result<Vec<u8>, CryptoError> {
    if envelope.version != ENVELOPE_VERSION {
        return Err(CryptoError::UnsupportedVersion(envelope.version));
    }
    if envelope.algorithm != Algorithm::XChaCha20Poly1305 {
        return Err(CryptoError::UnsupportedAlgorithm(envelope.algorithm.id()));
    }
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key.expose()));
    cipher
        .decrypt(
            XNonce::from_slice(&envelope.nonce),
            envelope.ciphertext.as_slice(),
        )
        .map_err(|_| CryptoError::Decrypt)
}

/// Derive a per-context session key from a master key (free-function form of
/// [`MasterKey::derive_session_key`]).
pub fn derive_session_key(
    master: &MasterKey,
    context: &[u8],
) -> Result<SessionKey, CryptoError> {
    master.derive_session_key(context)
}

/// An X25519 device key pair. New devices generate one to receive the master
/// key without it ever touching the server.
pub struct DeviceKeyPair {
    secret: StaticSecret,
}

impl DeviceKeyPair {
    /// Generate a fresh device key pair from the OS CSPRNG.
    pub fn generate() -> Result<Self, CryptoError> {
        let mut bytes = [0u8; KEY_LEN];
        fill_random(&mut bytes)?;
        let secret = StaticSecret::from(bytes);
        bytes.zeroize();
        Ok(DeviceKeyPair { secret })
    }

    /// Reconstruct a key pair from its persisted private-key bytes.
    pub fn from_secret_bytes(bytes: [u8; KEY_LEN]) -> Self {
        DeviceKeyPair {
            secret: StaticSecret::from(bytes),
        }
    }

    /// The private-key bytes, for persisting the device identity locally. Never
    /// share these; they stay on the device.
    pub fn secret_bytes(&self) -> [u8; KEY_LEN] {
        self.secret.to_bytes()
    }

    /// The public key to publish to other devices / the vault owner.
    pub fn public_bytes(&self) -> [u8; KEY_LEN] {
        PublicKey::from(&self.secret).to_bytes()
    }
}

impl fmt::Debug for DeviceKeyPair {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DeviceKeyPair(<redacted>)")
    }
}

/// The master key encrypted to one device's public key.
///
/// Produced by [`wrap_master_key`], opened only by the matching
/// [`DeviceKeyPair`] via [`unwrap_master_key`]. It is an ECIES-style envelope:
/// an ephemeral X25519 public key travels alongside a nonce and an AEAD
/// ciphertext of the 32-byte master key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrappedMasterKey {
    /// Envelope format version ([`WRAPPED_KEY_VERSION`]).
    pub version: u8,
    /// Algorithm id ([`Algorithm::X25519XChaCha20Poly1305`]).
    pub algorithm: Algorithm,
    /// Ephemeral X25519 public key of the wrapping party.
    pub ephemeral_public: [u8; KEY_LEN],
    /// Random 192-bit nonce for the AEAD step.
    pub nonce: [u8; NONCE_LEN],
    /// AEAD ciphertext of the 32-byte master key (incl. Poly1305 tag).
    pub ciphertext: Vec<u8>,
}

impl WrappedMasterKey {
    /// Flatten to canonical bytes:
    /// `version(1) || algorithm(1) || ephemeral_public(32) || nonce(24) || ciphertext…`.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(2 + KEY_LEN + NONCE_LEN + self.ciphertext.len());
        out.push(self.version);
        out.push(self.algorithm.id());
        out.extend_from_slice(&self.ephemeral_public);
        out.extend_from_slice(&self.nonce);
        out.extend_from_slice(&self.ciphertext);
        out
    }

    /// Parse bytes produced by [`WrappedMasterKey::to_bytes`].
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CryptoError> {
        if bytes.len() < 2 + KEY_LEN + NONCE_LEN + TAG_LEN {
            return Err(CryptoError::Malformed("wrapped-key envelope too short"));
        }
        let version = bytes[0];
        let algorithm = Algorithm::from_id(bytes[1])
            .ok_or(CryptoError::UnsupportedAlgorithm(bytes[1]))?;
        if algorithm != Algorithm::X25519XChaCha20Poly1305 {
            return Err(CryptoError::UnsupportedAlgorithm(bytes[1]));
        }
        let mut ephemeral_public = [0u8; KEY_LEN];
        ephemeral_public.copy_from_slice(&bytes[2..2 + KEY_LEN]);
        let nonce_start = 2 + KEY_LEN;
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&bytes[nonce_start..nonce_start + NONCE_LEN]);
        let ciphertext = bytes[nonce_start + NONCE_LEN..].to_vec();
        Ok(WrappedMasterKey {
            version,
            algorithm,
            ephemeral_public,
            nonce,
            ciphertext,
        })
    }
}

/// Encrypt `master` to `recipient_public` so only that device can recover it.
///
/// The wrapping key is derived from an ephemeral X25519 ECDH shared secret with
/// HKDF-SHA256, salted with *both* public keys to bind the ciphertext to this
/// recipient and this ephemeral. Nothing long-lived is exposed.
pub fn wrap_master_key(
    master: &MasterKey,
    recipient_public: &[u8; KEY_LEN],
) -> Result<WrappedMasterKey, CryptoError> {
    let mut ephemeral_bytes = [0u8; KEY_LEN];
    fill_random(&mut ephemeral_bytes)?;
    let ephemeral_secret = StaticSecret::from(ephemeral_bytes);
    ephemeral_bytes.zeroize();
    let ephemeral_public = PublicKey::from(&ephemeral_secret).to_bytes();

    let recipient = PublicKey::from(*recipient_public);
    let shared = ephemeral_secret.diffie_hellman(&recipient);
    let shared_bytes = shared.as_bytes();
    if shared_bytes.iter().all(|b| *b == 0) {
        return Err(CryptoError::InvalidSharedSecret);
    }

    let mut salt = Vec::with_capacity(2 * KEY_LEN);
    salt.extend_from_slice(&ephemeral_public);
    salt.extend_from_slice(recipient_public);

    let mut wrap_key = hkdf32(shared_bytes, &salt, WRAP_INFO)?;
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&wrap_key));
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce)?;
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), master.expose().as_slice())
        .map_err(|_| CryptoError::Decrypt)?;
    wrap_key.zeroize();

    Ok(WrappedMasterKey {
        version: WRAPPED_KEY_VERSION,
        algorithm: Algorithm::X25519XChaCha20Poly1305,
        ephemeral_public,
        nonce,
        ciphertext,
    })
}

/// Recover the master key from a [`WrappedMasterKey`] addressed to `device`.
///
/// Fails with [`CryptoError::Decrypt`] if the envelope was produced for a
/// different device or has been tampered with.
pub fn unwrap_master_key(
    device: &DeviceKeyPair,
    wrapped: &WrappedMasterKey,
) -> Result<MasterKey, CryptoError> {
    if wrapped.version != WRAPPED_KEY_VERSION {
        return Err(CryptoError::UnsupportedWrappedVersion(wrapped.version));
    }
    if wrapped.algorithm != Algorithm::X25519XChaCha20Poly1305 {
        return Err(CryptoError::UnsupportedAlgorithm(wrapped.algorithm.id()));
    }

    let ephemeral_public = PublicKey::from(wrapped.ephemeral_public);
    let shared = device.secret.diffie_hellman(&ephemeral_public);
    let shared_bytes = shared.as_bytes();
    if shared_bytes.iter().all(|b| *b == 0) {
        return Err(CryptoError::InvalidSharedSecret);
    }

    let mut salt = Vec::with_capacity(2 * KEY_LEN);
    salt.extend_from_slice(&wrapped.ephemeral_public);
    salt.extend_from_slice(&device.public_bytes());

    let mut wrap_key = hkdf32(shared_bytes, &salt, WRAP_INFO)?;
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&wrap_key));
    let plaintext = cipher
        .decrypt(
            XNonce::from_slice(&wrapped.nonce),
            wrapped.ciphertext.as_slice(),
        )
        .map_err(|_| CryptoError::Decrypt)?;
    wrap_key.zeroize();

    let array: [u8; MASTER_KEY_LEN] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::Malformed("wrapped key is not 32 bytes"))?;
    Ok(MasterKey::from_bytes(array))
}

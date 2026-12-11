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
//! * derive the key from the ciphertext (AEAD confidentiality under XChaCha20);
//! * **relocate or replay a ciphertext across documents**: the AEAD tag
//!   authenticates `version ‖ algorithm ‖ caller-context` as associated data
//!   ([`content_aad`]), and the caller supplies the context it *expects* (at
//!   least a purpose tag plus the [`document_id`](doc_context)). A blob moved
//!   from document A to document B, or an old version replayed under a new one,
//!   fails authentication instead of decrypting to the wrong note.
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
//! # Onboarding a new device (trust anchor)
//!
//! A new device joins by generating a [`DeviceKeyPair`], sharing only its
//! public key, and receiving a [`WrappedMasterKey`]: an ECIES-style envelope
//! (ephemeral X25519 key agreement, HKDF, then XChaCha20-Poly1305) that only
//! that device's private key can open. The server never sees the master key in
//! this exchange either.
//!
//! Because a malicious server could try to substitute a device public key and
//! man-in-the-middle the hand-off, the exchange is anchored in two ways:
//!
//! * **Transcript-bound key confirmation.** The AEAD additionally authenticates
//!   the full header (`ephemeral ‖ recipient ‖ sender-device`) as associated
//!   data, and the wrap carries a `confirmation` tag — an HMAC under the derived
//!   [`MacKey`] over the exchange transcript
//!   `ephemeral_public ‖ recipient_public ‖ sender_device_pub ‖ recipient_device_pub`
//!   ([`exchange_transcript`]). [`unwrap_master_key`] recomputes it with the
//!   *recipient's own* device key and rejects any mismatch with
//!   [`CryptoError::KeyConfirmation`]. A tag from one exchange never validates
//!   another (different transcript ⇒ different MAC), so it cannot be replayed.
//! * **Out-of-band fingerprint.** [`device_fingerprint`] returns a short
//!   SHA-256-derived fingerprint of a device public key for a human to compare
//!   on both devices. [`verify_key_confirmation`] lets a caller compare an
//!   independently-obtained reference tag against what the wrapper produced.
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
//!
//! # Format versions
//!
//! [`ENVELOPE_VERSION`] and [`WRAPPED_KEY_VERSION`] are both `2`: v2 introduced
//! associated-data context binding for content and the transcript-bound key
//! confirmation plus recipient/sender binding for wrapped keys. Parsers reject
//! any other version up front ([`CryptoError::UnsupportedVersion`] /
//! [`CryptoError::UnsupportedWrappedVersion`]) rather than deferring the check
//! to decryption, and refuse buffers above [`MAX_ENVELOPE_LEN`].

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

/// Length of a master or derived symmetric key, in bytes (256-bit).
pub const KEY_LEN: usize = 32;
/// Alias spelling out that the master secret is 32 bytes.
pub const MASTER_KEY_LEN: usize = KEY_LEN;
/// Length of an XChaCha20-Poly1305 nonce, in bytes (192-bit).
pub const NONCE_LEN: usize = 24;
/// Length of the Poly1305 authentication tag appended to every ciphertext.
pub const TAG_LEN: usize = 16;
/// Current content-envelope format version (v2: AAD context binding).
pub const ENVELOPE_VERSION: u8 = 2;
/// Current wrapped-master-key format version (v2: transcript-bound confirmation
/// and recipient/sender binding).
pub const WRAPPED_KEY_VERSION: u8 = 2;
/// Upper bound on a serialised envelope (content or wrapped), 8 MiB. Buffers
/// larger than this are rejected at parse time so a hostile relay cannot force
/// unbounded allocation.
pub const MAX_ENVELOPE_LEN: usize = 8 * 1024 * 1024;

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
    /// AEAD authentication failed: the ciphertext was tampered with, the nonce,
    /// header or associated context was altered, or the key is simply wrong.
    #[error("ciphertext failed authentication (corrupt data or wrong key/context)")]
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
    /// A serialised envelope exceeded [`MAX_ENVELOPE_LEN`].
    #[error("envelope exceeds maximum size: {0} bytes")]
    TooLarge(usize),
    /// The key-confirmation tag did not match: the exchange transcript, sender
    /// or recipient identity, or the master key is not the one expected. This is
    /// the trust-anchor failure a substituted device key produces.
    #[error("key confirmation mismatch (exchange transcript or device identity differs)")]
    KeyConfirmation,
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

/// Constant-time equality for fixed-size tags, so a confirmation comparison
/// never leaks how many leading bytes matched.
fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Build the canonical associated data for a content envelope:
/// `version ‖ algorithm ‖ caller-context`.
///
/// This is what binds a ciphertext to a particular format/algorithm and to the
/// semantic scope (e.g. a document id) the caller authenticated it under. The
/// header is a fixed two-byte prefix, so there is no ambiguity between it and
/// the variable-length context.
fn content_aad(version: u8, algorithm: Algorithm, context: &[u8]) -> Vec<u8> {
    let mut aad = Vec::with_capacity(2 + context.len());
    aad.push(version);
    aad.push(algorithm.id());
    aad.extend_from_slice(context);
    aad
}

/// Build the canonical associated data for a wrapped-key envelope, binding every
/// header field: `version ‖ algorithm ‖ ephemeral ‖ recipient ‖ sender-device`.
fn wrap_aad(
    version: u8,
    algorithm: Algorithm,
    ephemeral_public: &[u8; KEY_LEN],
    recipient_public: &[u8; KEY_LEN],
    sender_device_pub: &[u8; KEY_LEN],
) -> Vec<u8> {
    let mut aad = Vec::with_capacity(2 + 3 * KEY_LEN);
    aad.push(version);
    aad.push(algorithm.id());
    aad.extend_from_slice(ephemeral_public);
    aad.extend_from_slice(recipient_public);
    aad.extend_from_slice(sender_device_pub);
    aad
}

/// Domain-separated content context for a document: `znotes/doc/<id>`.
///
/// Pass the result to [`encrypt`] / [`decrypt`] (or via [`KeySet::encrypt`]) so
/// the ciphertext is bound to that document. Attempting to decrypt it under a
/// different document's context fails authentication.
pub fn doc_context(document_id: &str) -> Vec<u8> {
    let mut context = Vec::with_capacity(11 + document_id.len());
    context.extend_from_slice(b"znotes/doc/");
    context.extend_from_slice(document_id.as_bytes());
    context
}

/// Domain-separated content context for a user's whole-vault snapshot:
/// `znotes/vault/<user_id>`.
///
/// The archive upload path passes this to [`encrypt`] / [`decrypt`] so a stored
/// snapshot is bound to the account that produced it: lifting the envelope to
/// another account's archive (or decrypting it under a document context) fails
/// authentication instead of yielding a readable vault.
pub fn vault_context(user_id: &str) -> Vec<u8> {
    let mut context = Vec::with_capacity(13 + user_id.len());
    context.extend_from_slice(b"znotes/vault/");
    context.extend_from_slice(user_id.as_bytes());
    context
}

/// Encrypt a whole-vault snapshot under `key`, bound to `user_id`.
///
/// This is the client-side half of the encrypted archive flow: only the
/// returned [`Envelope`] leaves the device. The server never sees `key` or the
/// plaintext.
pub fn encrypt_vault(
    key: &EncryptionKey,
    user_id: &str,
    plaintext: &[u8],
) -> Result<Envelope, CryptoError> {
    encrypt(key, &vault_context(user_id), plaintext)
}

/// Decrypt and authenticate a whole-vault snapshot restored from the server.
///
/// Fails with [`CryptoError::Decrypt`] if the envelope was tampered with or was
/// produced for a different account's vault context.
pub fn decrypt_vault(
    key: &EncryptionKey,
    user_id: &str,
    envelope: &Envelope,
) -> Result<Vec<u8>, CryptoError> {
    decrypt(key, &vault_context(user_id), envelope)
}

/// Assemble the onboarding exchange transcript that the key-confirmation tag
/// covers: `ephemeral_public ‖ recipient_public ‖ sender_device_pub ‖
/// recipient_device_pub`.
///
/// Both parties compute this over the same values; a substituted device key (or
/// a tag lifted from another exchange) yields a different transcript and thus a
/// different MAC.
pub fn exchange_transcript(
    ephemeral_public: &[u8; KEY_LEN],
    recipient_public: &[u8; KEY_LEN],
    sender_device_pub: &[u8; KEY_LEN],
    recipient_device_pub: &[u8; KEY_LEN],
) -> Vec<u8> {
    let mut transcript = Vec::with_capacity(4 * KEY_LEN);
    transcript.extend_from_slice(ephemeral_public);
    transcript.extend_from_slice(recipient_public);
    transcript.extend_from_slice(sender_device_pub);
    transcript.extend_from_slice(recipient_device_pub);
    transcript
}

/// A short, human-comparable device fingerprint: the first 8 bytes of
/// SHA-256(public key) as lowercase hex, colon-separated (e.g.
/// `ab:cd:ef:01:23:45:67:89`).
///
/// Use it for out-of-band verification ("does this match the code on my other
/// device?") to anchor the trust of a device public key against a MITM that
/// swaps it in transit.
pub fn device_fingerprint(public: &[u8; KEY_LEN]) -> String {
    let digest = Sha256::digest(public);
    let mut out = String::with_capacity(23);
    for (i, byte) in digest[..8].iter().enumerate() {
        if i > 0 {
            out.push(':');
        }
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Compare an independently-obtained confirmation tag (`expected`) with one a
/// wrapper produced (`actual`) in constant time.
///
/// Returns [`CryptoError::KeyConfirmation`] on any difference — the same error
/// [`unwrap_master_key`] uses when its recomputed tag disagrees.
pub fn verify_key_confirmation(
    expected: &[u8; KEY_LEN],
    actual: &[u8; KEY_LEN],
) -> Result<(), CryptoError> {
    if ct_eq(expected, actual) {
        Ok(())
    } else {
        Err(CryptoError::KeyConfirmation)
    }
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

    /// The key-confirmation tag over an arbitrary exchange `transcript`, proving
    /// knowledge of this master key while binding it to that transcript.
    pub fn exchange_confirmation(&self, transcript: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
        self.derive()?.mac.tag(transcript)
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

/// A derived MAC key, used for transcript-bound key confirmation. Zeroized on
/// drop.
#[derive(Clone)]
pub struct MacKey([u8; KEY_LEN]);

impl MacKey {
    /// HMAC-SHA256 over `CONFIRM_INFO ‖ transcript` under this key. The
    /// transcript binds the tag to one specific exchange, so it cannot be
    /// replayed for another.
    pub fn tag(&self, transcript: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(&self.0)
            .map_err(|e| CryptoError::Kdf(e.to_string()))?;
        mac.update(CONFIRM_INFO);
        mac.update(transcript);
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

    /// Key-confirmation tag over `transcript` for this key set.
    pub fn key_confirmation(&self, transcript: &[u8]) -> Result<[u8; KEY_LEN], CryptoError> {
        self.mac.tag(transcript)
    }

    /// Convenience: encrypt a payload with the derived encryption key, bound to
    /// `context` (see [`doc_context`]).
    pub fn encrypt(&self, context: &[u8], plaintext: &[u8]) -> Result<Envelope, CryptoError> {
        encrypt(&self.encryption, context, plaintext)
    }

    /// Convenience: decrypt a payload with the derived encryption key under the
    /// same `context` it was encrypted for.
    pub fn decrypt(&self, context: &[u8], envelope: &Envelope) -> Result<Vec<u8>, CryptoError> {
        decrypt(&self.encryption, context, envelope)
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
    /// Rejects oversized buffers, truncated buffers, unknown versions and
    /// unknown/wrong algorithm ids up front — decryption is never attempted on
    /// a header this build does not understand.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CryptoError> {
        if bytes.len() > MAX_ENVELOPE_LEN {
            return Err(CryptoError::TooLarge(bytes.len()));
        }
        if bytes.len() < 2 + NONCE_LEN + TAG_LEN {
            return Err(CryptoError::Malformed("content envelope too short"));
        }
        let version = bytes[0];
        if version != ENVELOPE_VERSION {
            return Err(CryptoError::UnsupportedVersion(version));
        }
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
/// nonce, authenticating `context` (its purpose + document id; see
/// [`doc_context`]) as associated data.
///
/// The same plaintext encrypted twice yields different envelopes. A ciphertext
/// produced under one context cannot be decrypted under another.
pub fn encrypt(
    key: &EncryptionKey,
    context: &[u8],
    plaintext: &[u8],
) -> Result<Envelope, CryptoError> {
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key.expose()));
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce)?;
    let aad = content_aad(ENVELOPE_VERSION, Algorithm::XChaCha20Poly1305, context);
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::Decrypt)?;
    Ok(Envelope {
        version: ENVELOPE_VERSION,
        algorithm: Algorithm::XChaCha20Poly1305,
        nonce,
        ciphertext,
    })
}

/// Decrypt and authenticate `envelope` under `key`, requiring `context` to match
/// the one it was encrypted under.
///
/// Fails with [`CryptoError::Decrypt`] on any tampering — including a different
/// `context` (e.g. another document's id), which is exactly what stops a relay
/// from moving a blob to a different document or replaying an old version. It
/// never returns an empty or partial plaintext. An unsupported version or
/// algorithm id is rejected before any crypto is attempted.
pub fn decrypt(
    key: &EncryptionKey,
    context: &[u8],
    envelope: &Envelope,
) -> Result<Vec<u8>, CryptoError> {
    if envelope.version != ENVELOPE_VERSION {
        return Err(CryptoError::UnsupportedVersion(envelope.version));
    }
    if envelope.algorithm != Algorithm::XChaCha20Poly1305 {
        return Err(CryptoError::UnsupportedAlgorithm(envelope.algorithm.id()));
    }
    let aad = content_aad(envelope.version, envelope.algorithm, context);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(key.expose()));
    cipher
        .decrypt(
            XNonce::from_slice(&envelope.nonce),
            Payload {
                msg: envelope.ciphertext.as_slice(),
                aad: &aad,
            },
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

    /// The private-key bytes, for persisting the device identity locally, held
    /// in a [`Zeroizing`] buffer so the copy is wiped when it goes out of scope.
    ///
    /// **Caller responsibility:** these bytes are the device's long-term secret.
    /// Keep them on this device only, store them encrypted at rest, and never
    /// transmit or log them. Prefer not to copy them out of the `Zeroizing`
    /// wrapper.
    pub fn secret_bytes(&self) -> Zeroizing<[u8; KEY_LEN]> {
        Zeroizing::new(self.secret.to_bytes())
    }

    /// The public key to publish to other devices / the vault owner.
    pub fn public_bytes(&self) -> [u8; KEY_LEN] {
        PublicKey::from(&self.secret).to_bytes()
    }

    /// The short, human-comparable fingerprint of this device's public key (see
    /// [`device_fingerprint`]).
    pub fn fingerprint(&self) -> String {
        device_fingerprint(&self.public_bytes())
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
/// ciphertext of the 32-byte master key, plus the recipient/sender device keys
/// and a transcript-bound `confirmation` tag that anchor the hand-off against a
/// substituted key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrappedMasterKey {
    /// Envelope format version ([`WRAPPED_KEY_VERSION`]).
    pub version: u8,
    /// Algorithm id ([`Algorithm::X25519XChaCha20Poly1305`]).
    pub algorithm: Algorithm,
    /// Ephemeral X25519 public key of the wrapping party.
    pub ephemeral_public: [u8; KEY_LEN],
    /// Public key the master key was encrypted to (the recipient device key). It
    /// is authenticated both as AEAD associated data and via the wrap salt, so
    /// tampering it makes the envelope undecryptable.
    pub recipient_public: [u8; KEY_LEN],
    /// Public key of the wrapping (sender) device, bound into the transcript.
    pub sender_device_pub: [u8; KEY_LEN],
    /// Random 192-bit nonce for the AEAD step.
    pub nonce: [u8; NONCE_LEN],
    /// Transcript-bound key-confirmation tag (HMAC under the derived MacKey).
    pub confirmation: [u8; KEY_LEN],
    /// AEAD ciphertext of the 32-byte master key (incl. Poly1305 tag).
    pub ciphertext: Vec<u8>,
}

impl WrappedMasterKey {
    /// Flatten to canonical bytes:
    /// `version(1) || algorithm(1) || ephemeral(32) || recipient(32) ||
    ///  sender_device(32) || nonce(24) || confirmation(32) || ciphertext…`.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(2 + 4 * KEY_LEN + NONCE_LEN + self.ciphertext.len());
        out.push(self.version);
        out.push(self.algorithm.id());
        out.extend_from_slice(&self.ephemeral_public);
        out.extend_from_slice(&self.recipient_public);
        out.extend_from_slice(&self.sender_device_pub);
        out.extend_from_slice(&self.nonce);
        out.extend_from_slice(&self.confirmation);
        out.extend_from_slice(&self.ciphertext);
        out
    }

    /// Parse bytes produced by [`WrappedMasterKey::to_bytes`]. Rejects oversized
    /// buffers, truncation, unknown versions and unknown/wrong algorithm ids up
    /// front.
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, CryptoError> {
        const FIXED: usize = 2 + 4 * KEY_LEN + NONCE_LEN + TAG_LEN;
        if bytes.len() > MAX_ENVELOPE_LEN {
            return Err(CryptoError::TooLarge(bytes.len()));
        }
        if bytes.len() < FIXED {
            return Err(CryptoError::Malformed("wrapped-key envelope too short"));
        }
        let version = bytes[0];
        if version != WRAPPED_KEY_VERSION {
            return Err(CryptoError::UnsupportedWrappedVersion(version));
        }
        let algorithm = Algorithm::from_id(bytes[1])
            .ok_or(CryptoError::UnsupportedAlgorithm(bytes[1]))?;
        if algorithm != Algorithm::X25519XChaCha20Poly1305 {
            return Err(CryptoError::UnsupportedAlgorithm(bytes[1]));
        }
        let mut offset = 2;
        let mut ephemeral_public = [0u8; KEY_LEN];
        ephemeral_public.copy_from_slice(&bytes[offset..offset + KEY_LEN]);
        offset += KEY_LEN;
        let mut recipient_public = [0u8; KEY_LEN];
        recipient_public.copy_from_slice(&bytes[offset..offset + KEY_LEN]);
        offset += KEY_LEN;
        let mut sender_device_pub = [0u8; KEY_LEN];
        sender_device_pub.copy_from_slice(&bytes[offset..offset + KEY_LEN]);
        offset += KEY_LEN;
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&bytes[offset..offset + NONCE_LEN]);
        offset += NONCE_LEN;
        let mut confirmation = [0u8; KEY_LEN];
        confirmation.copy_from_slice(&bytes[offset..offset + KEY_LEN]);
        offset += KEY_LEN;
        let ciphertext = bytes[offset..].to_vec();
        Ok(WrappedMasterKey {
            version,
            algorithm,
            ephemeral_public,
            recipient_public,
            sender_device_pub,
            nonce,
            confirmation,
            ciphertext,
        })
    }
}

/// Encrypt `master` to `recipient_public` so only that device can recover it,
/// binding the hand-off to both device identities.
///
/// `sender_device_public` is the wrapping device's own public key; it and the
/// recipient key are woven into both the AEAD associated data and the
/// transcript-bound [`confirmation`](WrappedMasterKey::confirmation) tag, so a
/// server that swaps a device key cannot pass the later confirmation check. The
/// wrapping key is derived from an ephemeral X25519 ECDH shared secret with
/// HKDF-SHA256, salted with *both* the ephemeral and recipient public keys.
/// Nothing long-lived is exposed.
pub fn wrap_master_key(
    master: &MasterKey,
    sender_device_public: &[u8; KEY_LEN],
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

    // `Zeroizing` wipes the wrapping key on drop, including on any early return.
    let wrap_key = Zeroizing::new(hkdf32(shared_bytes, &salt, WRAP_INFO)?);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(wrap_key.as_slice()));
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce)?;
    let aad = wrap_aad(
        WRAPPED_KEY_VERSION,
        Algorithm::X25519XChaCha20Poly1305,
        &ephemeral_public,
        recipient_public,
        sender_device_public,
    );
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: master.expose().as_slice(),
                aad: &aad,
            },
        )
        .map_err(|_| CryptoError::Decrypt)?;

    let transcript = exchange_transcript(
        &ephemeral_public,
        recipient_public,
        sender_device_public,
        recipient_public,
    );
    let confirmation = master.exchange_confirmation(&transcript)?;

    Ok(WrappedMasterKey {
        version: WRAPPED_KEY_VERSION,
        algorithm: Algorithm::X25519XChaCha20Poly1305,
        ephemeral_public,
        recipient_public: *recipient_public,
        sender_device_pub: *sender_device_public,
        nonce,
        confirmation,
        ciphertext,
    })
}

/// Recover the master key from a [`WrappedMasterKey`] addressed to `device`.
///
/// Fails with [`CryptoError::Decrypt`] if the envelope was produced for a
/// different device's public key or has been tampered with (the recipient key is
/// both AEAD associated data and part of the wrap salt), and with
/// [`CryptoError::KeyConfirmation`] if the transcript-bound confirmation does
/// not match the key recovered under this device's real public key — the
/// trust-anchor check that catches a substituted device key.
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
    salt.extend_from_slice(&wrapped.recipient_public);

    let wrap_key = Zeroizing::new(hkdf32(shared_bytes, &salt, WRAP_INFO)?);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(wrap_key.as_slice()));
    let aad = wrap_aad(
        wrapped.version,
        wrapped.algorithm,
        &wrapped.ephemeral_public,
        &wrapped.recipient_public,
        &wrapped.sender_device_pub,
    );
    // The decrypted master-key bytes are wiped from this temporary when dropped.
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&wrapped.nonce),
                Payload {
                    msg: wrapped.ciphertext.as_slice(),
                    aad: &aad,
                },
            )
            .map_err(|_| CryptoError::Decrypt)?,
    );

    let mut array: [u8; MASTER_KEY_LEN] = plaintext
        .as_slice()
        .try_into()
        .map_err(|_| CryptoError::Malformed("wrapped key is not 32 bytes"))?;
    let master = MasterKey::from_bytes(array);
    array.zeroize();

    // Trust anchor: recompute the transcript with *this* device's real public
    // key and refuse anything the wrapper did not confirm for it.
    let transcript = exchange_transcript(
        &wrapped.ephemeral_public,
        &wrapped.recipient_public,
        &wrapped.sender_device_pub,
        &device.public_bytes(),
    );
    let expected = master.exchange_confirmation(&transcript)?;
    verify_key_confirmation(&expected, &wrapped.confirmation)?;

    Ok(master)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> EncryptionKey {
        MasterKey::from_bytes([7u8; KEY_LEN]).derive().unwrap().encryption_key().clone()
    }

    #[test]
    fn vault_snapshot_roundtrips_under_its_owner_context() {
        let key = key();
        let plaintext = b"vault snapshot: note alpha\nnote beta";
        let envelope = encrypt_vault(&key, "user-alice", plaintext).unwrap();
        assert_ne!(&envelope.ciphertext[..], plaintext.as_slice());
        assert!(!envelope
            .to_bytes()
            .windows(plaintext.len())
            .any(|w| w == plaintext));
        assert_eq!(decrypt_vault(&key, "user-alice", &envelope).unwrap(), plaintext);
        // Bound to the account: another user's context must not decrypt it.
        assert!(matches!(
            decrypt_vault(&key, "user-bob", &envelope),
            Err(CryptoError::Decrypt)
        ));
    }

    #[test]
    fn wrapped_key_opens_only_on_the_target_device() {
        let master = MasterKey::from_bytes([9u8; KEY_LEN]);
        let sender = DeviceKeyPair::generate().unwrap();
        let recipient = DeviceKeyPair::generate().unwrap();
        let other = DeviceKeyPair::generate().unwrap();
        let wrapped =
            wrap_master_key(&master, &sender.public_bytes(), &recipient.public_bytes()).unwrap();
        let opened = unwrap_master_key(&recipient, &wrapped).unwrap();
        assert_eq!(opened.expose(), master.expose());
        assert!(matches!(
            unwrap_master_key(&other, &wrapped),
            Err(CryptoError::Decrypt)
        ));
    }
}

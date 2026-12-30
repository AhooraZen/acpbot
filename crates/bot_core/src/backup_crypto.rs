use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use pbkdf2::pbkdf2_hmac;
use rand_core::{OsRng, RngCore};
use scrypt::{scrypt, Params as ScryptParams};
use sha2::Sha256;
use std::io::{Read, Write};
use std::path::Path;

const ABKP_MAGIC: &[u8; 4] = b"ABKP";
const ABKP_VER_GCM: u8 = 0x02;
const SALT_LEN: usize = 16;
const IV_LEN: usize = 12;
const TAG_LEN: usize = 16;
const HEADER_LEN: usize = 4 + 1 + SALT_LEN + IV_LEN;
const OPENSSL_MAGIC: &[u8; 8] = b"Salted__";

fn derive_scrypt_key(key: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let params = ScryptParams::new(14, 8, 1, 32).map_err(|e| e.to_string())?;
    let mut out = [0u8; 32];
    scrypt(key.trim().as_bytes(), salt, &params, &mut out).map_err(|e| e.to_string())?;
    Ok(out)
}

pub fn resolve_backup_key() -> Result<String, String> {
    let raw = std::env::var("BACKUP_ENCRYPTION_KEY").unwrap_or_default();
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Err(
            "BACKUP_ENCRYPTION_KEY environment variable is required for backup crypto.".into(),
        );
    }
    Ok(trimmed)
}

pub fn encrypt_backup(plaintext: &[u8], key: &str) -> Result<Vec<u8>, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("BACKUP_ENCRYPTION_KEY must be a non-empty string.".into());
    }
    let mut salt = [0u8; SALT_LEN];
    let mut iv = [0u8; IV_LEN];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut iv);

    let derived = derive_scrypt_key(trimmed, &salt)?;
    let mut header = Vec::with_capacity(HEADER_LEN);
    header.extend_from_slice(ABKP_MAGIC);
    header.push(ABKP_VER_GCM);
    header.extend_from_slice(&salt);
    header.extend_from_slice(&iv);

    let cipher = Aes256Gcm::new_from_slice(&derived).map_err(|e| e.to_string())?;
    let ct_and_tag = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: plaintext,
                aad: &header,
            },
        )
        .map_err(|e| format!("GCM encrypt failed: {e}"))?;
    let split = ct_and_tag.len().saturating_sub(TAG_LEN);
    let (ciphertext, tag) = ct_and_tag.split_at(split);

    let mut out = Vec::with_capacity(HEADER_LEN + TAG_LEN + ciphertext.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(tag);
    out.extend_from_slice(ciphertext);
    Ok(out)
}

fn decrypt_legacy_cbc(ciphertext: &[u8], salt: &[u8], key: &str) -> Result<Vec<u8>, String> {
    let mut key_iv = [0u8; 48];
    pbkdf2_hmac::<Sha256>(key.as_bytes(), salt, 100_000, &mut key_iv);
    let dec = cbc::Decryptor::<aes::Aes256>::new_from_slices(&key_iv[..32], &key_iv[32..48])
        .map_err(|e| e.to_string())?;
    let mut buf = ciphertext.to_vec();
    let pt = dec
        .decrypt_padded_mut::<Pkcs7>(&mut buf)
        .map_err(|_| "Legacy OpenSSL CBC decryption failed".to_string())?;
    Ok(pt.to_vec())
}

pub fn decrypt_backup(
    payload: &[u8],
    key: &str,
    allow_legacy_cbc: bool,
) -> Result<Vec<u8>, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("BACKUP_ENCRYPTION_KEY must be a non-empty string.".into());
    }
    if payload.len() >= HEADER_LEN + TAG_LEN
        && &payload[..4] == ABKP_MAGIC
        && payload[4] == ABKP_VER_GCM
    {
        let header = &payload[..HEADER_LEN];
        let salt = &payload[5..5 + SALT_LEN];
        let iv = &payload[5 + SALT_LEN..HEADER_LEN];
        let tag = &payload[HEADER_LEN..HEADER_LEN + TAG_LEN];
        let ciphertext = &payload[HEADER_LEN + TAG_LEN..];

        let derived = derive_scrypt_key(trimmed, salt)?;
        let cipher = Aes256Gcm::new_from_slice(&derived).map_err(|e| e.to_string())?;
        let mut combined = Vec::with_capacity(ciphertext.len() + TAG_LEN);
        combined.extend_from_slice(ciphertext);
        combined.extend_from_slice(tag);
        return cipher
            .decrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: &combined,
                    aad: header,
                },
            )
            .map_err(|_| "GCM authentication failed (wrong key or tampered archive).".into());
    }

    if payload.len() >= OPENSSL_MAGIC.len() + 8 + 16 && payload.starts_with(OPENSSL_MAGIC) {
        if !allow_legacy_cbc {
            return Err("Legacy unauthenticated OpenSSL CBC backup decryption is disabled.".into());
        }
        eprintln!("⛨ [BACKUP CRYPTO] Decrypting legacy OpenSSL PBKDF2 AES-256-CBC backup; re-encrypt with ABKP v2.");
        let salt = &payload[8..16];
        let ciphertext = &payload[16..];
        return decrypt_legacy_cbc(ciphertext, salt, key).or_else(|e| {
            if trimmed != key {
                decrypt_legacy_cbc(ciphertext, salt, trimmed)
            } else {
                Err(e)
            }
        });
    }

    Err("Unsupported or corrupted backup archive header.".into())
}

pub fn run_backup_cli(encrypt: bool, input: &str, output: &str) -> Result<(), String> {
    let raw_key = std::env::var("BACKUP_ENCRYPTION_KEY").unwrap_or_default();
    if raw_key.trim().is_empty() {
        return Err("BACKUP_ENCRYPTION_KEY environment variable is required.".into());
    }
    let mut in_buf = Vec::new();
    if input == "-" {
        std::io::stdin()
            .read_to_end(&mut in_buf)
            .map_err(|e| e.to_string())?;
    } else {
        in_buf = std::fs::read(input).map_err(|e| e.to_string())?;
    }

    let allow_legacy = std::env::var("ALLOW_LEGACY_CBC_BACKUP").ok().as_deref() != Some("false");
    let out_buf = if encrypt {
        encrypt_backup(&in_buf, &raw_key)?
    } else {
        decrypt_backup(&in_buf, &raw_key, allow_legacy)?
    };

    if output == "-" {
        let mut stdout = std::io::stdout().lock();
        stdout.write_all(&out_buf).map_err(|e| e.to_string())?;
        stdout.flush().map_err(|e| e.to_string())?;
    } else {
        std::fs::write(output, &out_buf).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(Path::new(output), std::fs::Permissions::from_mode(0o600));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_abkp_v2_and_rejects_tamper() {
        let pt = b"sqlite-backup-payload-test-data-0123456789";
        let enc = encrypt_backup(pt, "strong-key-123").unwrap();
        assert_eq!(&enc[..4], ABKP_MAGIC);
        assert_eq!(enc[4], ABKP_VER_GCM);
        assert_eq!(decrypt_backup(&enc, "strong-key-123", true).unwrap(), pt);
        assert!(decrypt_backup(&enc, "wrong-key", true).is_err());
        let mut tampered = enc.clone();
        tampered[40] ^= 0x01;
        assert!(decrypt_backup(&tampered, "strong-key-123", true).is_err());
    }
}

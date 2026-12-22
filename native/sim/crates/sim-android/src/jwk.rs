use crate::error::AndroidSimError;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::ecdsa::signature::{Signer, Verifier};
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub const MAX_JWK_FILE_BYTES: u64 = 64 * 1024;
pub const ANDROID_STUDIO_ISSUER: &str = "android-studio";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicP256Jwk {
    pub kty: String,
    pub crv: String,
    pub x: String,
    pub y: String,
    pub kid: String,
    #[serde(rename = "use")]
    pub key_use: String,
    pub alg: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Es256Header {
    alg: String,
    kid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    typ: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Es256Claims {
    iss: String,
    aud: Vec<String>,
    iat: u64,
    exp: u64,
    jti: String,
}

pub struct EphemeralEs256Signer {
    signing_key: SigningKey,
    public_jwk: PublicP256Jwk,
    jwk_path: Option<PathBuf>,
}

impl EphemeralEs256Signer {
    pub fn generate() -> Result<Self, AndroidSimError> {
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::fill(seed.as_mut())
            .map_err(|e| AndroidSimError::Jwk(format!("entropy failed: {e}")))?;
        let signing_key = SigningKey::from_slice(seed.as_ref())
            .map_err(|e| AndroidSimError::Jwk(format!("key init failed: {e}")))?;
        Ok(Self::from_signing_key(signing_key))
    }

    fn from_signing_key(signing_key: SigningKey) -> Self {
        let verify_key = VerifyingKey::from(&signing_key);
        let point = verify_key.to_encoded_point(false);
        let x = URL_SAFE_NO_PAD.encode(point.x().map_or(&[][..], |v| &v[..]));
        let y = URL_SAFE_NO_PAD.encode(point.y().map_or(&[][..], |v| &v[..]));
        let thumb_input = format!(r#"{{"crv":"P-256","kty":"EC","x":"{x}","y":"{y}"}}"#);
        let kid = URL_SAFE_NO_PAD.encode(Sha256::digest(thumb_input.as_bytes()));
        let public_jwk = PublicP256Jwk {
            kty: "EC".into(),
            crv: "P-256".into(),
            x,
            y,
            kid,
            key_use: "sig".into(),
            alg: "ES256".into(),
        };
        Self {
            signing_key,
            public_jwk,
            jwk_path: None,
        }
    }

    pub fn public_jwk(&self) -> &PublicP256Jwk {
        &self.public_jwk
    }

    pub fn write_public_jwk_file(&mut self, jwks_dir: &Path) -> Result<PathBuf, AndroidSimError> {
        fs::create_dir_all(jwks_dir)?;
        let mut suffix_bytes = [0u8; 16];
        getrandom::fill(&mut suffix_bytes)
            .map_err(|e| AndroidSimError::Jwk(format!("entropy failed: {e}")))?;
        let mut suffix = String::with_capacity(32);
        for byte in suffix_bytes {
            suffix.push_str(&format!("{byte:02x}"));
        }
        let pid = std::process::id();
        let path = jwks_dir.join(format!("hudson-{pid}-{suffix}.jwk"));
        let json = serde_json::to_string_pretty(&self.public_jwk)
            .map_err(|e| AndroidSimError::Jwk(format!("serialize jwk: {e}")))?;
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&path)?;
        file.write_all(json.as_bytes())?;
        file.sync_all()?;
        self.jwk_path = Some(path.clone());
        Ok(path)
    }

    pub fn sign_grpc_token(
        &self,
        method_path: &str,
        now_secs: u64,
        ttl_secs: u64,
    ) -> Result<String, AndroidSimError> {
        // invariant(06-simulators §5.2): ES256 JWK leaves header.typ = None and binds aud = [method_path]
        let header = Es256Header {
            alg: "ES256".into(),
            kid: self.public_jwk.kid.clone(),
            typ: None,
        };
        let mut jti_bytes = [0u8; 16];
        getrandom::fill(&mut jti_bytes)
            .map_err(|e| AndroidSimError::Jwk(format!("entropy failed: {e}")))?;
        let jti = URL_SAFE_NO_PAD.encode(jti_bytes);
        let claims = Es256Claims {
            iss: ANDROID_STUDIO_ISSUER.into(),
            aud: vec![method_path.into()],
            iat: now_secs,
            exp: now_secs.saturating_add(ttl_secs),
            jti,
        };
        let h_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&header)
                .map_err(|e| AndroidSimError::Jwk(format!("encode header: {e}")))?,
        );
        let c_b64 = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&claims)
                .map_err(|e| AndroidSimError::Jwk(format!("encode claims: {e}")))?,
        );
        let signing_input = format!("{h_b64}.{c_b64}");
        let signature: Signature = self.signing_key.sign(signing_input.as_bytes());
        let s_b64 = URL_SAFE_NO_PAD.encode(signature.to_bytes());
        Ok(format!("{signing_input}.{s_b64}"))
    }

    pub fn verify_grpc_token(&self, token: &str, expected_method_path: &str, now_secs: u64) -> bool {
        let mut parts = token.split('.');
        let (Some(h_b64), Some(c_b64), Some(s_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return false;
        };
        let Ok(h_bytes) = URL_SAFE_NO_PAD.decode(h_b64) else {
            return false;
        };
        let Ok(c_bytes) = URL_SAFE_NO_PAD.decode(c_b64) else {
            return false;
        };
        let Ok(s_bytes) = URL_SAFE_NO_PAD.decode(s_b64) else {
            return false;
        };
        let Ok(header) = serde_json::from_slice::<Es256Header>(&h_bytes) else {
            return false;
        };
        if header.alg != "ES256" || header.kid != self.public_jwk.kid || header.typ.is_some() {
            return false;
        }
        let Ok(claims) = serde_json::from_slice::<Es256Claims>(&c_bytes) else {
            return false;
        };
        if claims.iss != ANDROID_STUDIO_ISSUER
            || !claims.aud.iter().any(|a| a == expected_method_path)
            || claims.exp < now_secs
        {
            return false;
        }
        let Ok(sig) = Signature::from_slice(&s_bytes) else {
            return false;
        };
        let verify_key = VerifyingKey::from(&self.signing_key);
        let signing_input = format!("{h_b64}.{c_b64}");
        verify_key.verify(signing_input.as_bytes(), &sig).is_ok()
    }
}

impl Drop for EphemeralEs256Signer {
    fn drop(&mut self) {
        if let Some(path) = self.jwk_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn validate_seven_key_jwk_json(raw: &str) -> Result<PublicP256Jwk, AndroidSimError> {
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|e| AndroidSimError::Jwk(format!("invalid json: {e}")))?;
    let obj = value
        .as_object()
        .ok_or_else(|| AndroidSimError::Jwk("jwk must be a json object".into()))?;
    let expected: BTreeSet<&str> = ["kty", "crv", "x", "y", "kid", "use", "alg"]
        .into_iter()
        .collect();
    let actual: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
    if actual != expected {
        return Err(AndroidSimError::Jwk("jwk must have exact 7-key schema".into()));
    }
    let parsed: PublicP256Jwk =
        serde_json::from_value(value).map_err(|e| AndroidSimError::Jwk(format!("jwk shape: {e}")))?;
    if parsed.kty != "EC" || parsed.crv != "P-256" || parsed.alg != "ES256" || parsed.key_use != "sig" {
        return Err(AndroidSimError::Jwk("unexpected EC P-256 ES256 fields".into()));
    }
    Ok(parsed)
}

pub fn sweep_stale_jwk_files(jwks_dir: &Path, is_pid_alive: impl Fn(u32) -> bool) -> usize {
    let Ok(entries) = fs::read_dir(jwks_dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(rest) = name.strip_prefix("hudson-").and_then(|s| s.strip_suffix(".jwk")) else {
            continue;
        };
        let Some((pid_str, hex_part)) = rest.split_once('-') else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if hex_part.len() != 32 || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        if is_pid_alive(pid) {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !meta.file_type().is_file() || meta.len() > MAX_JWK_FILE_BYTES {
                continue;
            }
            if let Ok(raw) = read_regular_nofollow(&path, MAX_JWK_FILE_BYTES)
                && validate_seven_key_jwk_json(&raw).is_ok()
                && fs::remove_file(&path).is_ok()
            {
                removed += 1;
            }
        }
    }
    removed
}

fn read_regular_nofollow(path: &Path, max_bytes: u64) -> Result<String, AndroidSimError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(path)?;
    let meta = file.metadata()?;
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(AndroidSimError::Jwk("jwk file failed safety check".into()));
    }
    let mut buf = String::new();
    file.take(max_bytes).read_to_string(&mut buf)?;
    Ok(buf)
}

#[cfg(unix)]
pub fn os_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
pub fn os_pid_alive(_pid: u32) -> bool {
    false
}

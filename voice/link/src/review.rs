//! Review codes: a long-lived, reusable, revocable pairing code (for App Review on a demo Mac).
//!
//! The normal pairing code works once and for a few minutes (`ao-link pair`). A reviewer cannot
//! use that: nobody is at the Mac to open a window when the review happens. A review code is the
//! same `agentoperator://pair?...` payload (so the phone's scan and paste field take it as is),
//! but:
//!   - it exists only after the owner runs `ao-link review create` (never automatically);
//!   - it lasts a set number of days (default 30, at most 90) and pairs more than one device
//!     (at most MAX_DEVICES_PER_CODE at a time);
//!   - a device paired with it carries the code's id and expiry in devices.json: it stops
//!     working when the code expires, and `ao-link review revoke <id>` turns the code off and
//!     removes every device it paired in one step;
//!   - its requests reach the bridge marked `X-AO-Link-Scope: review` (guard.rs), and the
//!     bridge refuses access management to them (voice/bridge/app/reviewscope.py);
//!   - every use, refusal and revoke is logged with time and device in review-uses.jsonl;
//!   - a revoked or expired code is refused in words ("this review code was turned off").
//!
//! Kept on disk: sha256 of the secret only (review.json, 0600). The secret is shown once, to the
//! command that created it, and is never logged.

use std::{fs, io::Write, os::unix::fs::OpenOptionsExt};

use serde::{Deserialize, Serialize};

use crate::{ct_eq, new_pairing_secret, read_json, sha256_hex, write_json, Device, Devices, MacPaths, Result};

pub const DEFAULT_REVIEW_DAYS: u64 = 30;
pub const MAX_REVIEW_DAYS: u64 = 90;
pub const MAX_DEVICES_PER_CODE: usize = 10;
/// Header the sidecar adds to every request of a review device (the device cannot set it: the
/// guard drops every X-AO-Link-* header a device sends).
pub const SCOPE_HEADER: &str = "X-AO-Link-Scope";
const LOG_MAX: u64 = 2 << 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewCode {
    /// Public handle (8 hex chars), used by list and revoke. Not the secret.
    pub id: String,
    pub label: String,
    pub secret_sha256: String,
    pub created: u64,
    pub expires: u64,
    #[serde(default)]
    pub revoked: Option<u64>,
    #[serde(default)]
    pub uses: u32,
    #[serde(default)]
    pub last_used: Option<u64>,
}

impl ReviewCode {
    pub fn state(&self, t: u64) -> &'static str {
        if self.revoked.is_some() {
            "revoked"
        } else if self.expires <= t {
            "expired"
        } else {
            "live"
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ReviewCodes {
    #[serde(default)]
    pub codes: Vec<ReviewCode>,
}

impl ReviewCodes {
    pub fn load(paths: &MacPaths) -> Result<Self> {
        Ok(read_json(&paths.review())?.unwrap_or_default())
    }
    pub fn save(&self, paths: &MacPaths) -> Result<()> {
        write_json(&paths.review(), self)
    }
}

/// Should the sidecar take pair connections for review codes? True while any code is on file,
/// so a revoked or expired one gets a plain refusal instead of a dropped connection.
pub fn any_codes(paths: &MacPaths) -> bool {
    matches!(ReviewCodes::load(paths), Ok(c) if !c.codes.is_empty())
}

/// Append one line to review-uses.jsonl (0600). Never holds a secret.
pub fn log_use(paths: &MacPaths, code: &str, device: &str, name: &str, result: &str, t: u64) {
    let p = paths.review_log();
    if fs::metadata(&p).map(|m| m.len() > LOG_MAX).unwrap_or(false) {
        let _ = fs::rename(&p, paths.dir.join("review-uses.1.jsonl"));
    }
    let line = serde_json::json!({"t": t, "code": code, "device": device, "name": name, "result": result});
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&p) {
        let _ = writeln!(f, "{line}");
    }
    let dev = if device.len() > 10 { &device[..10] } else { device };
    if device.is_empty() {
        crate::log(format!("review code {code}: {result}"));
    } else {
        crate::log(format!("review code {code}: {result} ({name} {dev})"));
    }
}

pub struct Created {
    pub code: ReviewCode,
    /// Shown once to the creating command, then dropped.
    pub secret: String,
}

fn new_id(taken: &[ReviewCode]) -> Result<String> {
    for _ in 0..16 {
        let mut b = [0u8; 4];
        getrandom::fill(&mut b).map_err(|e| format!("random: {e}"))?;
        let id = data_encoding::HEXLOWER.encode(&b);
        if !taken.iter().any(|c| c.id == id) {
            return Ok(id);
        }
    }
    Err("could not pick a code id".into())
}

/// The owner's deliberate act: make a new review code lasting `days` (1 to 90).
pub fn create(paths: &MacPaths, label: &str, days: u64, t: u64) -> Result<Created> {
    let days = days.clamp(1, MAX_REVIEW_DAYS);
    let mut all = ReviewCodes::load(paths)?;
    let label: String = label.chars().filter(|c| c.is_alphanumeric() || " .'()-_".contains(*c)).take(40).collect();
    let label = if label.trim().is_empty() { "review".to_string() } else { label.trim().to_string() };
    let secret = new_pairing_secret()?;
    let code = ReviewCode {
        id: new_id(&all.codes)?,
        label,
        secret_sha256: sha256_hex(&secret),
        created: t,
        expires: t + days * 86_400,
        revoked: None,
        uses: 0,
        last_used: None,
    };
    all.codes.push(code.clone());
    all.save(paths)?;
    log_use(paths, &code.id, "", "", &format!("created, {days} days"), t);
    Ok(Created { code, secret })
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// The secret is not a review code: try the normal pairing window.
    NoMatch,
    /// A review code matched but may not pair: the words the phone shows.
    Refused(&'static str),
    /// Paired with this code id.
    Paired(String),
}

/// A device offers `secret`: pair it if that is a live review code. `name` is already cleaned.
pub fn try_pair(paths: &MacPaths, device: &str, name: &str, secret: &str, t: u64) -> Outcome {
    let Ok(mut all) = ReviewCodes::load(paths) else {
        return Outcome::NoMatch;
    };
    let h = sha256_hex(secret);
    let Some(i) = all.codes.iter().position(|c| ct_eq(h.as_bytes(), c.secret_sha256.as_bytes())) else {
        return Outcome::NoMatch;
    };
    let id = all.codes[i].id.clone();
    match all.codes[i].state(t) {
        "revoked" => {
            log_use(paths, &id, device, name, "refused: revoked", t);
            return Outcome::Refused("this review code was turned off");
        }
        "expired" => {
            log_use(paths, &id, device, name, "refused: expired", t);
            return Outcome::Refused("this review code has expired");
        }
        _ => {}
    }
    let dp = paths.devices();
    let mut devs = match Devices::load(&dp) {
        Ok(d) => d,
        Err(_) => return Outcome::Refused("could not save"),
    };
    let others = devs.devices.iter().filter(|d| d.review.as_deref() == Some(&id) && d.id != device).count();
    if others >= MAX_DEVICES_PER_CODE {
        log_use(paths, &id, device, name, "refused: too many devices", t);
        return Outcome::Refused("this review code is in use on too many devices");
    }
    let expires = all.codes[i].expires;
    devs.devices.retain(|d| d.id != device);
    devs.devices.push(Device {
        id: device.to_string(),
        name: name.to_string(),
        paired_at: t,
        review: Some(id.clone()),
        until: Some(expires),
    });
    if devs.save(&dp).is_err() {
        return Outcome::Refused("could not save");
    }
    all.codes[i].uses += 1;
    all.codes[i].last_used = Some(t);
    let _ = all.save(paths);
    log_use(paths, &id, device, name, "paired", t);
    Outcome::Paired(id)
}

/// Turn a code off (by id or exact label) and remove every device it paired. Returns the code
/// and the removed devices.
pub fn revoke(paths: &MacPaths, which: &str, t: u64) -> Result<(ReviewCode, Vec<Device>)> {
    let w = which.trim();
    let mut all = ReviewCodes::load(paths)?;
    let hits: Vec<usize> = (0..all.codes.len()).filter(|&i| all.codes[i].id == w || all.codes[i].label == w).collect();
    let i = match hits.as_slice() {
        [i] => *i,
        [] => return Err(format!("no review code matches {w:?}").into()),
        _ => return Err(format!("{w:?} names more than one review code; use its id").into()),
    };
    if all.codes[i].revoked.is_none() {
        all.codes[i].revoked = Some(t);
    }
    all.save(paths)?;
    let code = all.codes[i].clone();
    let dp = paths.devices();
    let mut devs = Devices::load(&dp)?;
    let (gone, keep): (Vec<_>, Vec<_>) = devs.devices.drain(..).partition(|d| d.review.as_deref() == Some(&code.id));
    devs.devices = keep;
    devs.save(&dp)?;
    log_use(paths, &code.id, "", "", &format!("revoked, {} device(s) removed", gone.len()), t);
    Ok((code, gone))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn home(tag: &str) -> MacPaths {
        let dir = std::env::temp_dir().join(format!("aolink-review-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        crate::ensure_private_dir(&dir).unwrap();
        MacPaths { dir }
    }

    fn all_text(p: &MacPaths) -> String {
        let mut s = String::new();
        for e in fs::read_dir(&p.dir).unwrap() {
            s.push_str(&fs::read_to_string(e.unwrap().path()).unwrap_or_default());
        }
        s
    }

    fn log_lines(p: &MacPaths) -> Vec<serde_json::Value> {
        fs::read_to_string(p.review_log())
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    const T: u64 = 1_800_000_000;

    #[test]
    fn create_keeps_only_a_hash_and_defaults_to_30_days() {
        let p = home("create");
        let c = create(&p, "App Review", DEFAULT_REVIEW_DAYS, T).unwrap();
        assert_eq!(c.code.expires, T + 30 * 86_400);
        assert_eq!(c.code.id.len(), 8);
        assert_eq!(fs::metadata(p.review()).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(!all_text(&p).contains(&c.secret), "the secret is never on disk");
        assert!(any_codes(&p));
        assert_eq!(create(&p, "x", 1000, T).unwrap().code.expires, T + MAX_REVIEW_DAYS * 86_400);
        fs::remove_dir_all(&p.dir).unwrap();
    }

    #[test]
    fn reuse_pairs_several_devices_until_expiry() {
        let p = home("reuse");
        let c = create(&p, "review", 30, T).unwrap();
        assert_eq!(try_pair(&p, "aa", "iPhone", &c.secret, T + 10), Outcome::Paired(c.code.id.clone()));
        assert_eq!(try_pair(&p, "bb", "iPad", &c.secret, T + 20), Outcome::Paired(c.code.id.clone()));
        // The same device again just re-pairs (no duplicate).
        assert_eq!(try_pair(&p, "aa", "iPhone", &c.secret, T + 30), Outcome::Paired(c.code.id.clone()));
        let devs = Devices::load(&p.devices()).unwrap().devices;
        assert_eq!(devs.len(), 2);
        assert!(devs.iter().all(|d| d.until == Some(c.code.expires) && d.review.as_deref() == Some(c.code.id.as_str())));
        assert!(devs.iter().all(|d| d.active(T + 100)));
        let codes = ReviewCodes::load(&p).unwrap().codes;
        assert_eq!(codes[0].uses, 3);
        assert_eq!(try_pair(&p, "cc", "x", "WRONGSECRET", T), Outcome::NoMatch);
        fs::remove_dir_all(&p.dir).unwrap();
    }

    #[test]
    fn expired_code_is_refused_and_its_devices_stop() {
        let p = home("expiry");
        let c = create(&p, "review", 1, T).unwrap();
        assert!(matches!(try_pair(&p, "aa", "iPhone", &c.secret, T + 5), Outcome::Paired(_)));
        let later = T + 86_400;
        assert_eq!(try_pair(&p, "bb", "iPad", &c.secret, later), Outcome::Refused("this review code has expired"));
        let devs = Devices::load(&p.devices()).unwrap().devices;
        assert_eq!(devs.len(), 1);
        assert!(!devs[0].active(later), "a review device stops when its code expires");
        assert!(Device::default().active(later), "a normal device has no end");
        fs::remove_dir_all(&p.dir).unwrap();
    }

    #[test]
    fn revoke_turns_off_the_code_and_removes_its_devices() {
        let p = home("revoke");
        let c = create(&p, "review", 30, T).unwrap();
        let mut devs = Devices::default();
        devs.devices.push(Device { id: "owner".into(), name: "owner phone".into(), paired_at: 1, ..Default::default() });
        devs.save(&p.devices()).unwrap();
        assert!(matches!(try_pair(&p, "aa", "iPhone", &c.secret, T + 5), Outcome::Paired(_)));
        let (code, gone) = revoke(&p, &c.code.id, T + 50).unwrap();
        assert_eq!(code.revoked, Some(T + 50));
        assert_eq!(gone.len(), 1);
        let left = Devices::load(&p.devices()).unwrap().devices;
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "owner", "the owner's own devices stay");
        assert_eq!(try_pair(&p, "aa", "iPhone", &c.secret, T + 60), Outcome::Refused("this review code was turned off"));
        assert!(revoke(&p, "nope", T).is_err());
        fs::remove_dir_all(&p.dir).unwrap();
    }

    #[test]
    fn every_use_is_logged_with_time_and_device_and_never_the_secret() {
        let p = home("log");
        let c = create(&p, "review", 1, T).unwrap();
        try_pair(&p, "aa11", "iPhone", &c.secret, T + 5);
        revoke(&p, &c.code.id, T + 6).unwrap();
        try_pair(&p, "bb22", "iPad", &c.secret, T + 7);
        let lines = log_lines(&p);
        let results: Vec<&str> = lines.iter().map(|l| l["result"].as_str().unwrap()).collect();
        assert_eq!(results, ["created, 1 days", "paired", "revoked, 1 device(s) removed", "refused: revoked"]);
        assert_eq!(lines[1]["t"], T + 5);
        assert_eq!(lines[1]["device"], "aa11");
        assert_eq!(lines[3]["device"], "bb22");
        assert_eq!(fs::metadata(p.review_log()).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(!all_text(&p).contains(&c.secret));
        fs::remove_dir_all(&p.dir).unwrap();
    }

    #[test]
    fn a_code_pairs_at_most_ten_devices() {
        let p = home("cap");
        let c = create(&p, "review", 30, T).unwrap();
        for i in 0..MAX_DEVICES_PER_CODE {
            assert!(matches!(try_pair(&p, &format!("d{i}"), "x", &c.secret, T), Outcome::Paired(_)));
        }
        assert!(matches!(try_pair(&p, "extra", "x", &c.secret, T), Outcome::Refused(_)));
        fs::remove_dir_all(&p.dir).unwrap();
    }
}

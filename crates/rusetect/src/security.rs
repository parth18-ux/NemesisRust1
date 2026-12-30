//! Security for the review desk and the verdicts (port of service/security.py).
//!
//! * Analyst identity comes from an API key (header X-Analyst-Key), so the four eyes rule is enforced on
//!   authenticated people. Roles: analyst, supervisor, viewer. Keys from RUSETECT_ANALYST_KEYS
//!   (JSON {"key": {"analyst": "...", "role": "..."}}); without it the server runs in DEMO mode with published keys.
//! * Every review action carries a fresh nonce (header X-Nonce); a nonce seen in the last 10 minutes is rejected.
//! * A small per client rate limit protects the write endpoints.
//! * Verdicts and evidence packs are signed with Ed25519 (RUSETECT_SIGNING_KEY = base64 32 byte seed; otherwise an
//!   ephemeral key per process). Anyone can verify with GET /api/v2/keys/public.
use crate::pyfmt::{dumps, time_time, CANON_STYLE};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ed25519_dalek::{Signature, Signer as _, SigningKey, Verifier, VerifyingKey};
use indexmap::IndexMap;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::LazyLock;

pub const DEMO_KEYS: [(&str, &str, &str); 4] = [
    ("demo-analyst-1", "analyst.asha", "analyst"),
    ("demo-analyst-2", "analyst.ravi", "analyst"),
    ("demo-supervisor", "supervisor.meera", "supervisor"),
    ("demo-viewer", "viewer.ops", "viewer"),
];

#[derive(Debug, Clone)]
pub struct Analyst {
    pub analyst: String,
    pub role: String,
}

pub struct Keys {
    pub keys: IndexMap<String, Analyst>,
    pub demo_mode: bool,
}

/// RUSETECT_ANALYST_KEYS: a JSON object {key: {"analyst": name, "role": role}} with at least one key, every key at least
/// 16 characters and every entry naming an analyst and a known role. Checked at start-up (check_config), so a bad value
/// stops the server instead of failing every request later.
pub fn parse_keys(raw: &str) -> Result<IndexMap<String, Analyst>, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| format!("not JSON: {e}"))?;
    let m = v.as_object().ok_or("not a JSON object")?;
    if m.is_empty() {
        return Err("no keys".into());
    }
    // errors name the entry by position, never by any part of the key: they go to the log
    m.iter().enumerate().map(|(i, (k, a))| {
        let n = i + 1;
        let analyst = a["analyst"].as_str().filter(|s| !s.trim().is_empty()).ok_or(format!("entry {n}: no analyst"))?;
        let role = a["role"].as_str().filter(|r| ROLES.contains(r)).ok_or(format!("entry {n}: role must be one of {ROLES:?}"))?;
        if k.chars().count() < 16 {
            return Err(format!("entry {n}: key shorter than 16 characters"));
        }
        Ok((k.clone(), Analyst { analyst: analyst.into(), role: role.into() }))
    }).collect()
}

/// viewer: read alerts and evidence; channel: a bank system calling the scoring and customer routes; analyst and
/// supervisor: review decisions (supervisor also runs demo reset and next, in demo mode only)
pub const ROLES: [&str; 4] = ["viewer", "channel", "analyst", "supervisor"];

pub fn load_keys() -> Keys {
    if let Ok(raw) = std::env::var("RUSETECT_ANALYST_KEYS") {
        let keys = parse_keys(&raw).expect("RUSETECT_ANALYST_KEYS is checked by check_config at start-up");
        return Keys { keys, demo_mode: false };
    }
    Keys { keys: DEMO_KEYS.iter().map(|(k, a, r)| (k.to_string(), Analyst { analyst: a.to_string(), role: r.to_string() })).collect(), demo_mode: true }
}

pub static KEYS: LazyLock<Keys> = LazyLock::new(load_keys);

pub fn analyst_for(key: Option<&str>) -> Option<Analyst> {
    lookup(&KEYS.keys, key).cloned()
}

/// Find the analyst for a presented key in constant time: every configured key is compared with `ct_eq` and the loop
/// never exits early, so response time does not reveal how many leading bytes of a guess were right. (`ct_eq` on
/// slices of different lengths returns false at once, so only the length is not hidden; keys are 16+ characters.)
pub fn lookup<'a>(keys: &'a IndexMap<String, Analyst>, key: Option<&str>) -> Option<&'a Analyst> {
    use subtle::ConstantTimeEq;
    let key = key.unwrap_or("").as_bytes();
    let mut found = None;
    for (k, a) in keys {
        if bool::from(k.as_bytes().ct_eq(key)) {
            found = Some(a);
        }
    }
    found
}

/// API routes open without a key outside demo mode: liveness, the public signing key and signature checks, and model
/// documentation. Everything else under /api names accounts, changes state or costs CPU.
/// `/v2/events/payment` is the ingest webhook: an HMAC signature over the body (RUSETECT_WEBHOOK_SECRET) is its key.
pub const PUBLIC_API: [&str; 8] = ["", "/", "/health", "/v2/keys/public", "/v2/verify", "/v2/model-card", "/v2/demo/analysts", "/v2/events/payment"];

/// POST routes that take a review decision or publish to the shared ledger: analyst or supervisor only.
const REVIEW_ROUTES: [&str; 5] = ["/v2/alerts/*/review", "/v2/consortium/publish", "/v2/alerts/*/triage", "/v2/investigations",
                                  "/v2/investigations/*/actions"];

/// `path` against a pattern whose `*` segments stand for one path parameter (an alert id).
pub fn route_is(path: &str, pattern: &str) -> bool {
    let (mut a, mut b) = (path.split('/'), pattern.split('/'));
    loop {
        match (a.next(), b.next()) {
            (None, None) => return true,
            (Some(x), Some(y)) if y == "*" || x == y => {}
            _ => return false,
        }
    }
}

/// Access rule for one API request (`path` without the /api prefix). Demo mode is open, as the public demo needs.
/// Otherwise a known key is required and the role sets the reach: any role reads (GET) except AI reports, which need
/// an analyst or supervisor; a write needs channel or above, a review, publish or AI report an analyst or supervisor,
/// and wiping state (demo reset, demo replay) or reading and changing the AI route configuration a supervisor.
/// A write route not named here falls to the channel rule, so a new route is never open to a viewer (as for
/// /v2/sanctions/screen and /v2/payee/check).
pub fn gate(keys: &Keys, method: &str, path: &str, key: Option<&str>) -> Result<(), (u16, &'static str)> {
    if keys.demo_mode || PUBLIC_API.contains(&path) {
        return Ok(());
    }
    let who = lookup(&keys.keys, key).ok_or((401, "missing or unknown X-Analyst-Key"))?;
    let role = who.role.as_str();
    if path == "/v2/ai/config" {
        return if role == "supervisor" { Ok(()) } else { Err((403, "the AI configuration needs a supervisor key")) };
    }
    if path == "/v2/ai/copilot" || path == "/v2/ai/intel/query" {
        return Ok(()); // a read by any role: its tools (the query's plan steps) are GETs that pass this gate again with the caller's key
    }
    if (path == "/v2/ai/runs" || path.starts_with("/v2/ai/runs/")) && !matches!(method, "GET" | "HEAD" | "OPTIONS") {
        // creating, advancing or deciding on an agentic run; its reads pass this gate again with the caller's key
        return if allowed(role, "hold") { Ok(()) } else { Err((403, "AI runs need an analyst or supervisor key")) };
    }
    if path == "/v2/ai/reports" || path.starts_with("/v2/ai/reports/") {
        // drafting, reading, editing, or requesting or deciding approval of an AI report (it quotes upload extractions,
        // which only an analyst or supervisor may read); its reads pass this gate again with the caller's key
        return if allowed(role, "hold") { Ok(()) } else { Err((403, "AI reports need an analyst or supervisor key")) };
    }
    if path.starts_with("/v2/evidence/") || path.starts_with("/v2/ai/evidence/") {
        // uploaded evidence: metadata is a read for any role; uploads, content and extraction need an analyst or
        // supervisor; deleting needs a supervisor
        let meta_read = matches!(method, "GET" | "HEAD" | "OPTIONS") && !path.ends_with("/content");
        return match method {
            _ if meta_read => Ok(()),
            "DELETE" if role == "supervisor" => Ok(()),
            "DELETE" => Err((403, "deleting an upload needs a supervisor key")),
            _ if allowed(role, "hold") => Ok(()),
            _ => Err((403, "evidence uploads and their content need an analyst or supervisor key")),
        };
    }
    if path.starts_with("/v2/demo/") {
        return if role == "supervisor" { Ok(()) } else { Err((403, "demo reset and replay need a supervisor key")) };
    }
    if matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return Ok(());
    }
    if REVIEW_ROUTES.iter().any(|p| route_is(path, p)) {
        return if allowed(role, "hold") { Ok(()) } else { Err((403, "review and publish need an analyst or supervisor key")) };
    }
    if role == "viewer" {
        return Err((403, "a viewer key is read only"));
    }
    Ok(())
}

pub fn allowed(role: &str, action: &str) -> bool {
    match role {
        "analyst" | "supervisor" => matches!(action, "release" | "verify" | "hold" | "approve_block"),
        _ => false,
    }
}

/// How long a used nonce is remembered (seconds), here and in Redis.
pub const NONCE_TTL_S: u64 = 600;
/// Nonces one process remembers at once.
pub const MAX_NONCES: usize = if cfg!(test) { 3 } else { 100_000 };

/// A nonce that can be used: 8 to 128 characters.
pub fn nonce_ok(nonce: &str) -> bool {
    (8..=128).contains(&nonce.chars().count())
}

pub struct NonceCache {
    ttl: f64,
    seen: HashMap<String, f64>,
    pruned: f64,
}

impl Default for NonceCache {
    fn default() -> Self {
        Self::new(NONCE_TTL_S as f64)
    }
}

impl NonceCache {
    pub fn new(ttl_s: f64) -> Self {
        NonceCache { ttl: ttl_s, seen: HashMap::new(), pruned: 0.0 }
    }

    /// True if the nonce is fresh (and records it); false if missing, too short, reused, or the cache is [`full`](Self::full).
    pub fn use_nonce(&mut self, nonce: Option<&str>) -> bool {
        let now = time_time();
        if (now - self.pruned).abs() > self.ttl / 10.0 {
            let ttl = self.ttl;
            self.seen.retain(|_, t| now - *t < ttl);
            self.pruned = now;
        }
        let Some(n) = nonce.filter(|n| nonce_ok(n)) else { return false };
        if self.full() || self.seen.get(n).is_some_and(|t| now - t < self.ttl) {
            return false;
        }
        self.seen.insert(n.to_string(), now);
        true
    }

    /// No further nonce can be remembered now. An old one is not forgotten to make room: it could be used again.
    pub fn full(&self) -> bool {
        self.seen.len() >= MAX_NONCES
    }
}

/// Clients one process counts apart at once.
const MAX_CLIENTS: usize = if cfg!(test) { 3 } else { 50_000 };

pub struct RateLimiter {
    pub limit: usize,
    per: f64,
    hits: HashMap<String, VecDeque<f64>>,
    pruned: f64,
}

impl RateLimiter {
    pub fn new(limit: usize, per_s: f64) -> Self {
        RateLimiter { limit, per: per_s, hits: HashMap::new(), pruned: 0.0 }
    }

    /// Count a request that costs `cost`. A client with room left always gets one through, however much it costs.
    pub fn allow(&mut self, client: &str, cost: usize) -> bool {
        let now = time_time();
        if (now - self.pruned).abs() > self.per {
            let per = self.per;
            self.hits.retain(|_, q| q.back().is_some_and(|t| *t > now - per));
            self.pruned = now;
        }
        // the clients that do not fit share one count until the next prune
        let client = if self.hits.len() < MAX_CLIENTS || self.hits.contains_key(client) { client } else { "" };
        let q = self.hits.entry(client.to_string()).or_default();
        while q.front().map(|t| *t <= now - self.per).unwrap_or(false) {
            q.pop_front();
        }
        if q.len() >= self.limit {
            return false;
        }
        q.extend(std::iter::repeat_n(now, cost));
        true
    }
}

/// `json.dumps(obj, sort_keys=True, separators=(",", ":"))` bytes
pub fn canon(obj: &Value) -> Vec<u8> {
    dumps(obj, CANON_STYLE).into_bytes()
}

pub(crate) fn generate_signing_key() -> SigningKey {
    SigningKey::from_bytes(&rand::Rng::gen(&mut rand::rngs::OsRng))
}

/// RUSETECT_SIGNING_KEY: a 32 byte seed in base64. Checked at start-up (check_config); the error never holds the value.
pub fn parse_seed(raw: &str) -> Result<[u8; 32], &'static str> {
    B64.decode(raw.trim()).ok().and_then(|b| b.try_into().ok()).ok_or("not 32 bytes of base64")
}

/// Public keys (base64, comma separated) this server signed with before its last key changes: what they signed still
/// verifies. Checked at start-up like the seed. They stay in the environment, not in the store, where anyone who can write could add one.
pub const PREVIOUS_KEYS: &str = "RUSETECT_SIGNING_PUBLIC_KEYS_PREVIOUS";

pub fn parse_public_keys(raw: &str) -> Result<Vec<String>, &'static str> {
    raw.split(',').map(str::trim).filter(|k| !k.is_empty())
        .map(|k| parse_seed(k).ok().and_then(|b| VerifyingKey::from_bytes(&b).ok()).map(|_| k.to_string()).ok_or("not a list of Ed25519 public keys in base64"))
        .collect()
}

#[derive(Clone)]
pub struct Signer {
    key: SigningKey,
    /// public keys of earlier signing keys ([`PREVIOUS_KEYS`])
    pub previous: Vec<String>,
    pub ephemeral: bool,
    pub public_b64: String,
    pub key_id: String,
}

impl Default for Signer {
    fn default() -> Self {
        Self::from_env()
    }
}

impl Signer {
    pub fn from_env() -> Self {
        match std::env::var("RUSETECT_SIGNING_KEY") {
            Ok(seed) if !seed.is_empty() => {
                let seed = parse_seed(&seed).expect("RUSETECT_SIGNING_KEY is checked by check_config at start-up");
                let previous = parse_public_keys(&std::env::var(PREVIOUS_KEYS).unwrap_or_default()).expect("checked by check_config at start-up");
                Signer { previous, ..Self::from_key(SigningKey::from_bytes(&seed), false) }
            }
            _ => Self::from_key(generate_signing_key(), true),
        }
    }

    pub fn from_key(key: SigningKey, ephemeral: bool) -> Self {
        let pubk = key.verifying_key().to_bytes();
        Signer { public_b64: B64.encode(pubk), key_id: hex::encode(Sha256::digest(pubk))[..16].to_string(), key, previous: vec![], ephemeral }
    }

    /// Signed by this server's key or one it used before.
    pub fn check(&self, obj: &Value, signature_b64: &str) -> bool {
        self.previous.iter().chain([&self.public_b64]).any(|k| Self::verify(obj, signature_b64, k))
    }

    pub fn sign(&self, obj: &Value) -> Value {
        let c = canon(obj);
        let digest = hex::encode(Sha256::digest(&c));
        let sig = self.key.sign(&c);
        json!({"alg": "Ed25519", "key_id": self.key_id, "sha256": digest, "signature": B64.encode(sig.to_bytes())})
    }

    pub fn verify(obj: &Value, signature_b64: &str, public_b64: &str) -> bool {
        let Ok(pk) = B64.decode(public_b64) else { return false };
        let Ok(pk): Result<[u8; 32], _> = pk.try_into() else { return false };
        let Ok(vk) = VerifyingKey::from_bytes(&pk) else { return false };
        let Ok(sig) = B64.decode(signature_b64) else { return false };
        let Ok(sig) = Signature::from_slice(&sig) else { return false };
        vk.verify(&canon(obj), &sig).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_lookup_is_exact() {
        let a = |n: &str| Analyst { analyst: n.into(), role: "analyst".into() };
        let keys: IndexMap<String, Analyst> = [("key-aaaaaaaaaaaaaaaa", a("x")), ("key-bbbbbbbbbbbbbbbb", a("y"))].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        assert_eq!(lookup(&keys, Some("key-bbbbbbbbbbbbbbbb")).unwrap().analyst, "y");
        for wrong in [None, Some(""), Some("key-aaaaaaaaaaaaaaa"), Some("key-aaaaaaaaaaaaaaaaa"), Some("key-aaaaaaaaaaaaaaab"), Some("KEY-aaaaaaaaaaaaaaaa")] {
            assert!(lookup(&keys, wrong).is_none(), "{wrong:?} must not match");
        }
    }

    #[test]
    fn production_gate_and_key_validation() {
        let k = |r: &str| Analyst { analyst: "a".into(), role: r.into() };
        let keys = Keys { keys: ["viewer", "channel", "analyst", "supervisor"].iter().map(|r| (format!("k-{r}"), k(r))).collect(), demo_mode: false };
        assert!(gate(&keys, "GET", "/health", None).is_ok());
        assert_eq!(gate(&keys, "POST", "/v2/payment", None), Err((401, "missing or unknown X-Analyst-Key")));
        assert_eq!(gate(&keys, "GET", "/v2/campaigns", Some("nope")).unwrap_err().0, 401);
        assert!(gate(&keys, "GET", "/v2/alerts/A1/evidence", Some("k-viewer")).is_ok(), "a viewer reads");
        assert!(gate(&keys, "POST", "/v2/ai/copilot", Some("k-viewer")).is_ok(), "the copilot is a read");
        assert_eq!(gate(&keys, "POST", "/v2/ai/copilot", None).unwrap_err().0, 401);
        assert!(gate(&keys, "POST", "/v2/ai/intel/query", Some("k-viewer")).is_ok(), "the intel query is a read");
        assert_eq!(gate(&keys, "POST", "/v2/ai/intel/query", None).unwrap_err().0, 401);
        for p in ["/v2/ai/runs", "/v2/ai/runs/r1/advance", "/v2/ai/runs/r1/checkpoints/c1/approve"] {
            assert_eq!(gate(&keys, "POST", p, Some("k-viewer")).unwrap_err().0, 403, "{p}");
            assert_eq!(gate(&keys, "POST", p, Some("k-channel")).unwrap_err().0, 403, "{p}");
            assert!(gate(&keys, "POST", p, Some("k-analyst")).is_ok() && gate(&keys, "POST", p, Some("k-supervisor")).is_ok(), "{p}");
        }
        assert!(gate(&keys, "GET", "/v2/ai/runs/r1", Some("k-viewer")).is_ok(), "reading a run is a read");
        for (m, p) in [("POST", "/v2/ai/reports"), ("PUT", "/v2/ai/reports/r1"), ("POST", "/v2/ai/reports/r1/approve"), ("POST", "/v2/ai/reports/r1/request_approval")] {
            assert_eq!(gate(&keys, m, p, Some("k-viewer")).unwrap_err().0, 403, "{p}");
            assert_eq!(gate(&keys, m, p, Some("k-channel")).unwrap_err().0, 403, "{p}");
            assert!(gate(&keys, m, p, Some("k-analyst")).is_ok() && gate(&keys, m, p, Some("k-supervisor")).is_ok(), "{p}");
        }
        for p in ["/v2/ai/reports/r1", "/v2/ai/reports/r1/export"] {
            assert_eq!(gate(&keys, "GET", p, Some("k-viewer")).unwrap_err().0, 403, "a report quotes extractions: {p}");
            assert_eq!(gate(&keys, "GET", p, Some("k-channel")).unwrap_err().0, 403, "{p}");
            assert!(gate(&keys, "GET", p, Some("k-analyst")).is_ok(), "{p}");
        }
        assert_eq!(gate(&keys, "POST", "/v2/payment", Some("k-viewer")).unwrap_err().0, 403, "a viewer never writes");
        assert_eq!(gate(&keys, "POST", "/v2/alerts/A1/customer", Some("k-viewer")).unwrap_err().0, 403);
        assert!(gate(&keys, "POST", "/v2/payment", Some("k-channel")).is_ok());
        assert!(gate(&keys, "POST", "/v2/alerts/A1/customer", Some("k-channel")).is_ok());
        assert!(gate(&keys, "POST", "/v2/sanctions/screen", Some("k-channel")).is_ok(), "screening is a channel route");
        assert_eq!(gate(&keys, "POST", "/v2/sanctions/screen", Some("k-viewer")).unwrap_err().0, 403);
        assert!(gate(&keys, "POST", "/v2/payee/check", Some("k-channel")).is_ok(), "payee check is a channel route");
        assert_eq!(gate(&keys, "POST", "/v2/payee/check", Some("k-viewer")).unwrap_err().0, 403);
        assert_eq!(gate(&keys, "POST", "/v2/alerts/A1/review", Some("k-channel")).unwrap_err().0, 403, "a channel never reviews");
        assert_eq!(gate(&keys, "POST", "/v2/consortium/publish", Some("k-channel")).unwrap_err().0, 403);
        assert!(gate(&keys, "POST", "/v2/alerts/A1/review", Some("k-analyst")).is_ok());
        assert!(gate(&keys, "POST", "/v2/payment", Some("k-analyst")).is_ok());
        assert!(gate(&keys, "POST", "/v2/consortium/publish", Some("k-supervisor")).is_ok());
        assert!(gate(&keys, "POST", "/v2/verify", None).is_ok(), "signature checks stay public");
        // the website's read endpoints name accounts: a key of any role; case work is for analysts and supervisors
        for path in ["/v2/dashboard", "/v2/transactions", "/v2/transactions/evt-1", "/v2/graph", "/v2/investigations", "/v2/investigations/INV-00001"] {
            assert_eq!(gate(&keys, "GET", path, None).unwrap_err().0, 401, "{path}");
            assert!(gate(&keys, "GET", path, Some("k-viewer")).is_ok(), "{path}");
        }
        for path in ["/v2/alerts/A1/triage", "/v2/investigations", "/v2/investigations/INV-00001/actions"] {
            assert_eq!(gate(&keys, "POST", path, None).unwrap_err().0, 401, "{path}");
            for k in ["k-viewer", "k-channel"] {
                assert_eq!(gate(&keys, "POST", path, Some(k)).unwrap_err().0, 403, "{path} {k}");
            }
            assert!(gate(&keys, "POST", path, Some("k-analyst")).is_ok() && gate(&keys, "POST", path, Some("k-supervisor")).is_ok(), "{path}");
        }
        assert_eq!(gate(&keys, "POST", "/v2/demo/reset", Some("k-analyst")).unwrap_err().0, 403, "only a supervisor wipes state");
        assert!(gate(&keys, "POST", "/v2/demo/reset", Some("k-supervisor")).is_ok());
        for m in ["GET", "PUT"] {
            for k in ["k-viewer", "k-channel", "k-analyst"] {
                assert_eq!(gate(&keys, m, "/v2/ai/config", Some(k)).unwrap_err().0, 403, "AI config is for a supervisor: {m} {k}");
            }
            assert!(gate(&keys, m, "/v2/ai/config", Some("k-supervisor")).is_ok());
        }
        assert!(gate(&Keys { keys: IndexMap::new(), demo_mode: true }, "POST", "/v2/demo/reset", None).is_ok(), "the public demo stays open");
        assert!(parse_keys(r#"{"0123456789abcdef": {"analyst": "asha", "role": "analyst"}}"#).is_ok());
        for bad in ["", "[]", "{}", r#"{"short": {"analyst": "a", "role": "analyst"}}"#, r#"{"0123456789abcdef": {"analyst": "a", "role": "root"}}"#] {
            assert!(parse_keys(bad).is_err(), "{bad:?} must be refused at start-up");
        }
        // a bad entry is reported by position: no part of the key reaches the log, and a multi-byte key cannot panic
        let e = parse_keys(r#"{"€€€secretpart": {"analyst": "a", "role": "root"}}"#).unwrap_err();
        assert!(e.starts_with("entry 1:") && !e.contains('€') && !e.contains("secret"), "{e}");
    }

    #[test]
    fn signer_round_trip_and_tamper() {
        let s = Signer::from_key(generate_signing_key(), true);
        let sig = s.sign(&json!({"a": 1}));
        let sv = sig["signature"].as_str().unwrap();
        assert!(Signer::verify(&json!({"a": 1}), sv, &s.public_b64));
        assert!(!Signer::verify(&json!({"a": 2}), sv, &s.public_b64));
        let next = Signer::from_key(generate_signing_key(), false);
        assert!(!next.check(&json!({"a": 1}), sv), "a new key does not verify what the old one signed");
        let next = Signer { previous: parse_public_keys(&format!("{} , ", s.public_b64)).unwrap(), ..next };
        assert!(next.check(&json!({"a": 1}), sv) && !next.check(&json!({"a": 2}), sv), "the old public key does");
        assert!(next.check(&json!({"a": 2}), next.sign(&json!({"a": 2}))["signature"].as_str().unwrap()));
    }

    #[test]
    fn nonce_rate_limit_roles() {
        let mut n = NonceCache::default();
        assert!(n.use_nonce(Some("abcdefgh1")) && !n.use_nonce(Some("abcdefgh1")) && !n.use_nonce(Some("short")));
        let mut r = RateLimiter::new(2, 60.0);
        assert!(r.allow("x", 1) && r.allow("x", 1) && !r.allow("x", 1));
        assert!(allowed("analyst", "approve_block") && !allowed("viewer", "hold"));
    }

    #[test]
    fn a_costly_request_passes_once_and_uses_up_the_window() {
        let mut r = RateLimiter::new(3, 60.0);
        assert!(r.allow("x", 1) && r.allow("x", 100) && !r.allow("x", 1) && r.allow("y", 1));
    }

    #[test]
    fn the_nonce_cache_and_the_rate_limiter_are_bounded() {
        let mut n = NonceCache::new(0.2);
        assert!((0..MAX_NONCES).all(|i| n.use_nonce(Some(&format!("nonce-000{i}")))));
        assert!(n.full() && !n.use_nonce(Some("nonce-more")), "refused, no old nonce forgotten");
        assert_eq!(n.seen.len(), MAX_NONCES);
        std::thread::sleep(std::time::Duration::from_millis(250));
        assert!(n.use_nonce(Some("nonce-more")) && n.seen.len() == 1, "the old ones expired");

        let mut r = RateLimiter::new(1, 0.2);
        assert!((0..MAX_CLIENTS).all(|i| r.allow(&i.to_string(), 1)));
        assert!(r.allow("a", 1) && !r.allow("b", 1) && !r.allow("0", 1), "the clients that do not fit share one count");
        assert_eq!(r.hits.len(), MAX_CLIENTS + 1);
        std::thread::sleep(std::time::Duration::from_millis(250));
        assert!(r.allow("b", 1) && r.hits.len() == 1);
    }
}

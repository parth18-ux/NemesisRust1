//! Live ingest: an outside system pushes a payment event to a signed webhook, and the same request scores it, decides
//! the action (allow / verify / hold / block), opens a review alert when a person must look, appends a ledger entry and
//! commits the result. A payment whose rail or currency the models never saw is stored unscored (shadow_review): no
//! decision, no alert, no account state (inputs::unscored). No background worker is needed, so it runs as a serverless function (Vercel). See docs/live.md.
//!
//! Signature (Stripe style): X-RuseTect-Timestamp is epoch seconds; X-RuseTect-Signature is `v1=<hex>`, the
//! HMAC-SHA256 of `{timestamp}.{raw body}` under RUSETECT_WEBHOOK_SECRET (several comma separated `v1=` values are
//! accepted; during a rotation RUSETECT_WEBHOOK_SECRET_PREVIOUS is accepted too). Requests more than 5 minutes off the
//! server clock are refused.
//!
//! Store: with REDIS_URL or KV_URL (the rediss:// URL Vercel's Upstash Redis integration sets) the decision, the alert,
//! the ledger entry, the live feed and the per-account state (scale::redis_state, shared with the streaming workers) are
//! written to Redis, so they survive cold starts and are shared by every function instance. Without one everything is
//! kept in this process's memory and /api/health says `"durable": false`.
//!
//! Idempotency: the event_id is claimed before scoring; a repeated event_id returns the stored result unchanged (header
//! `Idempotent-Replayed: true`) and is not scored or written again. In Redis the claim is `pending:<seq>`, a token unique
//! to this request; the commit is applied only while ev:{id} still holds that token, and a failed request deletes only
//! its own claim, so a request that outlived its claim (CLAIM_TTL_S) cannot overwrite or delete a retry's claim or result.
//! A commit that did not land takes its alert and desk-chain entries back out of the desk (Attempt::unwind), so the
//! retry leaves one alert and one decision; when the outcome is unknown, the entries are voided by the next attempt that
//! finds the event uncommitted. The retry is scored from the features stored with the payment's first account write
//! (seen:{eid}) and the pair-window score saved by its first scoring (pair-score:{eid}).
//! A success means the decision and its feed, ledger and alert records are all written: a record the commit could not
//! write stays listed in repair:{id}, the answer is a 503, and every replay completes the list before answering.
//!
//! Concurrency (Redis mode): scoring and Redis I/O run outside the state mutex, on a small connection pool
//! (RUSETECT_LIVE_POOL, default 2 x logical CPUs). Payments that share a payer or a payee are scored one at a time
//! (account stripes for both, taken in ascending order, held across the account-state read, write and pair window); the
//! state mutex is held only for the in-process part (drift, account-takeover check, desk alert and chain); a decision that is not
//! `allow` holds `ledger_order` from before that lock through the commit, so live:ledger receives the desk's hash chain in
//! order. Lock order: ledger_order, then state; alert_io, then state. Per event: four Redis round trips (claim and seq,
//! account-state read, account-state write with pair window, commit), and one for the audit log when the event is chained
//! (audit.rs). Memory mode stays one locked call.
use crate::inputs::{unscored, AssessIn};
use crate::scale::{redis_state::RedisState, worker::{abstain, score_one}};
use crate::{assess, check_auth_request, header, parse_obj, payment_of, require_reader, AppRef, AppState, ApiError, PyJson, RATE_WINDOW_S};
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use hmac::{Hmac, Mac};
use indexmap::IndexMap;
use rusetect::context_rules::{entity_hash, RULESET_VERSION};
use rusetect::engine::{decision_rank, CascadeConfig, DECISIONS, NOT_SCORED};
use rusetect::pyfmt::{jf, py_round, utc_now_z};
use rusetect::review::{entry_id, evidence_pack, hash_obj, linked_alerts, EntryId, ReviewDesk};
use rusetect::security::NONCE_TTL_S;
use rusetect::{paths, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};
use std::time::{Duration, Instant};

/// Largest clock difference accepted between the sender's timestamp and the server (seconds).
pub const TOLERANCE_S: i64 = 300;
/// Live decisions kept for the console feed.
const FEED: usize = 200;
/// Event ids remembered for idempotency in memory mode. When full, a new event id is refused (503) rather than an old
/// one forgotten: a forgotten id would be scored again on a re-send, writing its payment into account history twice.
/// RUSETECT_MAX_EVENTS overrides the default.
pub static MEM_EVENTS: std::sync::LazyLock<usize> =
    std::sync::LazyLock::new(|| std::env::var("RUSETECT_MAX_EVENTS").ok().and_then(|v| v.parse().ok()).unwrap_or(100_000));
/// How long Redis keeps an event's result for idempotency, and how long an unfinished claim blocks a retry.
const EVENT_TTL_S: u64 = 7 * 86_400;
pub const CLAIM_TTL_S: u64 = 60;
/// Entries kept in `live:ledger` (oldest trimmed first).
pub const LEDGER_MAX: usize = 100_000;
/// The action of each decision, by decision_rank.
pub const ACTIONS: [&str; 4] = ["allow", "verify", "hold", "block"];
/// The action of an event the payment model did not score (inputs::unscored): RuseTect gives no decision.
pub const SHADOW_REVIEW: &str = "shadow_review";
/// Every action a stored event can have.
pub const EVENT_ACTIONS: [&str; 5] = [ACTIONS[0], ACTIONS[1], ACTIONS[2], ACTIONS[3], SHADOW_REVIEW];
const STRIPES: usize = 64;
/// Claim the event id and take its sequence number in one round trip; the claim is `pending:<seq>`, unique to this
/// request. A known id returns what is stored (a result, or another request's `pending:` claim).
const CLAIM_AND_SEQ: &str = "local v = redis.call('GET', KEYS[1]) if v then return {0, v} end \
    local n = tostring(redis.call('INCR', KEYS[2])) redis.call('SET', KEYS[1], 'pending:' .. n, 'EX', ARGV[1]) return {1, n}";
/// Delete a claim only while it is still ours (a retry may hold the key by now).
const RELEASE: &str = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
/// Key types the side records need (none: not created yet); a key of another type is refused before anything is written.
const CHECK_TYPES: &str = "if bad_type(KEYS[2], 'list') or bad_type(KEYS[3], 'list') or bad_type(KEYS[4], 'hash') \
    or bad_type(KEYS[5], 'hash') or not alert_index_ok(KEYS[6], KEYS[7], KEYS[8]) \
    or bad_type(KEYS[9], 'list') then return {2, false} end ";
/// Keep a bounded history of unique write markers so readers can detect a restored or divergent Redis history.
const MARK_ALERT: &str = r#"
local function bad_type(k, want)
    local t = redis.call('TYPE', k)['ok']
    return t ~= 'none' and t ~= want
end
local function alert_index_ok(revisions, count, history)
    if bad_type(revisions, 'zset') or bad_type(count, 'string') or bad_type(history, 'list') then return false end
    local n = redis.call('GET', count)
    -- INCR needs a canonical integer, and sorted-set scores need an exact representation.
    return not n or n == '0' or (n:match('^[1-9]%d*$') and tonumber(n) < 9007199254740991)
end
local function mark_alert(revisions, count, history, id, marker)
    redis.call('ZADD', revisions, redis.call('INCR', count), id)
    redis.call('LPUSH', history, marker)
    redis.call('LTRIM', history, 0, 4095)
end
"#;
/// Apply the side records listed in repair:{id} (KEYS[5]), each removed from it once written; returns how many are
/// still missing. Shared by COMMIT and REPAIR, so a retry completes exactly the records a commit could not write.
/// The feed record of an unscored event also goes to its own list (KEYS[9]), so other payments cannot push it out.
const APPLY: &str = "local function apply(feed_last, ledger_first, fail, marker) local left = 0 \
    for _, f in ipairs({'feed', 'ledger', 'alert'}) do local v = redis.call('HGET', KEYS[5], f) if v then local r \
    if f == fail then r = {err = 'injected fault'} \
    elseif f == 'feed' then r = redis.pcall('LPUSH', KEYS[2], v) redis.pcall('LTRIM', KEYS[2], 0, feed_last) \
    if cjson.decode(v).action == 'shadow_review' then redis.pcall('LPUSH', KEYS[9], v) redis.pcall('LTRIM', KEYS[9], 0, feed_last) end \
    elseif f == 'ledger' then r = redis.pcall('RPUSH', KEYS[3], v) redis.pcall('LTRIM', KEYS[3], ledger_first, -1) \
    else local aid = redis.call('HGET', KEYS[5], 'alert_id') \
    mark_alert(KEYS[6], KEYS[7], KEYS[8], aid, marker) r = redis.pcall('HSET', KEYS[4], aid, v) end \
    if type(r) == 'table' and r.err then left = left + 1 else redis.call('HDEL', KEYS[5], f) end end end \
    if left == 0 then redis.call('DEL', KEYS[5]) end return left end ";
/// Commit only while ev:{id} holds our claim. A side-record key of the wrong type: {2}, nothing written. Otherwise the
/// side records (feed, ledger, alert) are listed in repair:{id} first, then the result is stored, then each record is
/// written and struck off the list: {1, records still missing}. A result is never stored without its repair list, so
/// a missing record is completed by the next replay (REPAIR). Not ours: {0, what ev:{id} holds} (a result, another
/// request's claim, or nil when the claim expired), having written nothing.
/// KEYS ev feed ledger alerts repair alerts_rev alerts_n alerts_history shadow.
/// ARGV token record event_ttl feed_last ledger_entry ledger_first alert_id alert fault marker.
const COMMIT: &str = "local v = redis.call('GET', KEYS[1]) if v ~= ARGV[1] then return {0, v} end ";
/// Replay of a stored result: complete its missing side records ({2} on a key of the wrong type, else {1, still
/// missing}). KEYS as COMMIT; ARGV feed_last ledger_first marker.
const REPAIR: &str = "if redis.call('EXISTS', KEYS[5]) == 0 then return {1, '0'} end ";

/// Write a live alert and mark it changed: `live:alerts_rev` holds each alert id scored by the `live:alerts_n` count of
/// its last write, so a reader can fetch only the alerts written since it last looked (Durable::rows). Every write to
/// `live:alerts` goes through APPLY or this. Compare-and-set: the write lands only while the stored alert is still `prev`
/// (the value the caller acted on, '' when absent); otherwise -1 and nothing is written (another instance acted first).
/// Idempotent: a stored value already equal to `alert` answers 0 (a retry after a lost reply; its action ids make it unique).
/// KEYS alerts alerts_rev alerts_n alerts_history; ARGV alert_id alert marker prev.
fn save_alert_script() -> &'static str {
    static S: OnceLock<String> = OnceLock::new();
    S.get_or_init(|| format!("{MARK_ALERT}if bad_type(KEYS[1], 'hash') or not alert_index_ok(KEYS[2], KEYS[3], KEYS[4]) then \
        return redis.error_reply('invalid alert index metadata') end \
        local cur = redis.call('HGET', KEYS[1], ARGV[1]) or '' \
        if cur == ARGV[2] then return 0 end \
        if cur ~= ARGV[4] then return -1 end \
        mark_alert(KEYS[2], KEYS[3], KEYS[4], ARGV[1], ARGV[3]) \
        return redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])"))
}

/// Read a consistent delta, or a full snapshot if the cached revision is not in this history.
/// KEYS alerts alerts_rev alerts_n alerts_history; ARGV cached revision, cached marker, initial marker.
const LIST_ALERTS: &str = r#"
local revision = redis.call('GET', KEYS[3]) or '0'
local n = tonumber(revision)
local tip = redis.call('LINDEX', KEYS[4], 0)
if not tip then
    tip = ARGV[3]
    redis.call('LPUSH', KEYS[4], tip)
end
local seen = tonumber(ARGV[1])
local count = redis.call('HLEN', KEYS[1])
if not seen or seen > n or redis.call('LINDEX', KEYS[4], n - seen) ~= ARGV[2] then
    return {1, revision, tip, count, redis.call('HGETALL', KEYS[1])}
end
local out = {}
for _, id in ipairs(redis.call('ZRANGEBYSCORE', KEYS[2], '(' .. ARGV[1], '+inf')) do
    out[#out + 1] = id
    out[#out + 1] = redis.call('HGET', KEYS[1], id) or false
end
return {0, revision, tip, count, out}
"#;

fn alert_marker() -> String {
    format!("{:032x}", rand::random::<u128>())
}

fn commit_script() -> &'static str {
    static S: OnceLock<String> = OnceLock::new();
    S.get_or_init(|| format!("{COMMIT}{MARK_ALERT}{CHECK_TYPES}{APPLY}\
        redis.call('HSET', KEYS[5], 'feed', ARGV[2], 'ledger', ARGV[5]) \
        if ARGV[7] ~= '' then redis.call('HSET', KEYS[5], 'alert', ARGV[8], 'alert_id', ARGV[7]) end \
        redis.call('EXPIRE', KEYS[5], ARGV[3]) redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) \
        return {{1, tostring(apply(ARGV[4], ARGV[6], ARGV[9], ARGV[10]))}}"))
}

fn repair_script() -> &'static str {
    static S: OnceLock<String> = OnceLock::new();
    S.get_or_init(|| format!("{REPAIR}{MARK_ALERT}{CHECK_TYPES}{APPLY}return {{1, tostring(apply(ARGV[1], ARGV[2], '', ARGV[3]))}}"))
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Check the webhook signature over the raw body against any of `secrets` (current, then previous). `now` is epoch seconds.
pub fn verify_signature(secrets: &[&[u8]], ts: Option<&str>, sig: Option<&str>, body: &[u8], now: i64) -> Result<(), ApiError> {
    let ts = ts.ok_or_else(|| ApiError::new(401, "missing X-RuseTect-Timestamp"))?;
    let t: i64 = ts.trim().parse().map_err(|_| ApiError::new(401, "X-RuseTect-Timestamp must be epoch seconds"))?;
    if now.abs_diff(t) > TOLERANCE_S as u64 {
        return Err(ApiError::new(401, "X-RuseTect-Timestamp is more than 5 minutes from the server clock"));
    }
    let sig = sig.ok_or_else(|| ApiError::new(401, "missing X-RuseTect-Signature"))?;
    let sigs: Vec<Vec<u8>> = sig.split(',').filter_map(|p| p.trim().strip_prefix("v1=")).filter_map(|h| hex::decode(h).ok()).collect();
    let good = secrets.iter().any(|secret| {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes any key length");
        mac.update(ts.as_bytes());
        mac.update(b".");
        mac.update(body);
        // verify_slice compares in constant time
        sigs.iter().any(|b| mac.clone().verify_slice(b).is_ok())
    });
    if good { Ok(()) } else { Err(ApiError::new(401, "bad signature")) }
}

/// The longest a connection to the store may take to open, and one command on it to answer.
pub(crate) const STORE_LIMIT: Duration = Duration::from_secs(5);
/// The same for the check of an X-Nonce: an action that cannot be checked in this time is refused.
const NONCE_LIMIT: Duration = Duration::from_secs(1);
/// The longest a request waits to be counted in the store, and how long the store is not asked after one that waited in vain.
const COUNT_LIMIT: Duration = Duration::from_millis(250);
const COUNT_REST: Duration = Duration::from_secs(5);
/// The longest a decision waits for the test write of [`takes_writes`], and how long a failed one stands.
const PROBE_LIMIT: Duration = Duration::from_secs(1);
const PROBE_REST: Duration = Duration::from_secs(1);
/// Add ARGV[1] to the count KEYS[1], which ends ARGV[2] seconds after its first request.
const COUNT: &str = "local n = redis.call('INCRBY', KEYS[1], ARGV[1]) \
    if n == tonumber(ARGV[1]) then redis.call('EXPIRE', KEYS[1], ARGV[2]) end return n";

pub struct Durable {
    client: redis::Client,
    px: String,
    /// idle connections; a connection goes back only after a command on it succeeded
    idle: Mutex<Vec<RedisState>>,
    /// webhook requests doing Redis work at once (RUSETECT_LIVE_POOL, default 2 x logical CPUs); also the pool's size
    slots: Arc<tokio::sync::Semaphore>,
    size: usize,
    /// result of the last command in this instance: 0 none yet, 1 reachable, 2 unreachable
    reachable: AtomicU8,
    /// stateless engine for the Redis scoring path (account state lives in Redis), built on first use as Scorer::new does
    eng: OnceLock<Arc<Engine>>,
    /// payments sharing a payer or a payee are scored one at a time: read, write and pair window see each other's effects
    stripes: [Mutex<()>; STRIPES],
    /// held from before the state lock through the commit for decisions the desk chains, so live:ledger keeps chain order
    ledger_order: Mutex<()>,
    /// live alerts: an analyst action (write) holds it from its HGET through its HSET, a read (read) from its HGET until
    /// the copy is in the desk, so a read never puts a copy older than an action into the desk
    alert_io: RwLock<()>,
    /// failure injection for tests (`fail_next_commit`): 0 none, 1 commit not sent, 2 commit applied and its reply lost,
    /// 3 commit not sent and the outcome check fails too (outcome unknown), 5/6/7 the feed/ledger/alert write fails
    /// after the result is stored
    fault: AtomicU8,
    /// Enable indexed reads after all alert writers use revision markers.
    indexed_alerts: bool,
    /// This instance's copy of the list rows of `live:alerts`.
    listing: Mutex<Listing>,
    /// The stored audit log (audit.rs).
    pub(crate) audit: crate::audit::Store,
    /// requests being counted at once (`shared_count`), so a burst does not open a connection for each
    counting: tokio::sync::Semaphore,
    /// no request is counted here before this time: the last one waited in vain
    count_rest: Mutex<Option<Instant>>,
    /// when the last test write ended and whether it succeeded; held during the write, so that requests share one
    probe: tokio::sync::Mutex<Option<(Instant, bool)>>,
}

/// Thin rows of every live alert at the cached revision and its write marker.
#[derive(Default)]
struct Listing {
    cursor: Option<(u64, String)>,
    rows: BTreeMap<String, Arc<Value>>,
    /// account -> ids of the alerts that name it as payer or payee
    by_account: HashMap<String, BTreeSet<String>>,
}

fn accounts(row: &Value) -> impl Iterator<Item = &str> {
    ["from_account", "to_account"].into_iter().filter_map(|k| row["payment"][k].as_str())
}

impl Listing {
    /// Set (or, with None, take out) the row of alert `id`.
    fn set(&mut self, id: String, row: Option<Value>) {
        if let Some(old) = self.rows.remove(&id) {
            for acct in accounts(&old) {
                if let Some(ids) = self.by_account.get_mut(acct) {
                    ids.remove(&id);
                    if ids.is_empty() {
                        self.by_account.remove(acct);
                    }
                }
            }
        }
        if let Some(row) = row {
            for acct in accounts(&row) {
                self.by_account.entry(acct.to_string()).or_default().insert(id.clone());
            }
            self.rows.insert(id, Arc::new(row));
        }
    }

    /// The ids of the other alerts that share an account with alert `a`, in order.
    fn linked(&self, a: &Value) -> Vec<Value> {
        let ids: BTreeSet<&String> = accounts(a).filter_map(|acct| self.by_account.get(acct)).flatten().collect();
        ids.into_iter().filter(|id| a["alert_id"] != id.as_str()).map(|id| json!(id)).collect()
    }
}

impl Durable {
    fn new(client: redis::Client, px: &str, indexed_alerts: bool) -> Self {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
        let size = std::env::var("RUSETECT_LIVE_POOL").ok().and_then(|v| v.trim().parse().ok()).filter(|&n: &usize| n > 0).unwrap_or(2 * cores);
        Durable { client, px: px.into(), idle: Mutex::new(vec![]), slots: Arc::new(tokio::sync::Semaphore::new(size)), size,
                  reachable: AtomicU8::new(0), eng: OnceLock::new(), stripes: std::array::from_fn(|_| Mutex::new(())),
                  ledger_order: Mutex::new(()), alert_io: RwLock::new(()), fault: AtomicU8::new(0),
                  indexed_alerts, listing: Mutex::new(Listing::default()), audit: Default::default(),
                  counting: tokio::sync::Semaphore::new(size), count_rest: Mutex::new(None), probe: Default::default() }
    }

    /// Test hook: make the next commit fail as `fault` describes (see the field).
    #[doc(hidden)]
    pub fn fail_next_commit(&self, fault: u8) {
        self.fault.store(fault, Ordering::Relaxed);
    }

    fn key(&self, k: &str) -> String {
        format!("{}live:{k}", self.px)
    }

    fn engine(&self) -> redis::RedisResult<Arc<Engine>> {
        if let Some(e) = self.eng.get() {
            return Ok(e.clone());
        }
        let e = Engine::new(&paths::models_dir(), true)
            .map_err(|e| redis::RedisError::from((redis::ErrorKind::ClientError, "scoring engine unavailable", format!("{e:#}"))))?;
        Ok(self.eng.get_or_init(|| Arc::new(e)).clone())
    }

    /// Load the scoring engine in the background, so that the first event does not wait for it.
    pub(crate) fn preload(self: &Arc<Self>) {
        let d = self.clone();
        std::thread::spawn(move || d.engine().map(|_| ()));
    }

    /// A new connection, ready within `limit`. The redis crate logs in before a timeout can be set, so a store that
    /// accepts and never answers would hold it for ever: it opens the connection without credentials (then it sends
    /// nothing, and TLS starts with the first command), and the login is done here.
    fn connect(&self, limit: Duration) -> redis::RedisResult<RedisState> {
        let start = Instant::now();
        // only the configuration: the first request to be counted must not wait for the models
        let cfg = CascadeConfig::load(&paths::models_dir())
            .map_err(|e| redis::RedisError::from((redis::ErrorKind::ClientError, "scoring configuration unavailable", format!("{e:#}"))))?;
        let redis::ConnectionInfo { addr, redis: login } = self.client.get_connection_info().clone();
        let mut con = redis::Client::open(redis::ConnectionInfo { addr, redis: Default::default() })?.get_connection_with_timeout(limit)?;
        set_timeout(&con, limit.saturating_sub(start.elapsed()))?;
        if let Some(password) = &login.password {
            let auth = |c: &mut redis::Connection, user: &Option<String>| redis::cmd("AUTH").arg(user).arg(password).query::<()>(c);
            match auth(&mut con, &login.username) {
                // a Redis before version 6 knows no user names
                Err(e) if login.username.is_some() && e.to_string().contains("wrong number of arguments") => auth(&mut con, &None)?,
                r => r?,
            }
        }
        if login.db != 0 {
            redis::cmd("SELECT").arg(login.db).query::<()>(&mut con)?;
        }
        Ok(RedisState::new(con, cfg, &self.px))
    }

    fn call<T>(&self, limit: Duration, con: &mut Option<RedisState>, f: &mut impl FnMut(&mut RedisState) -> redis::RedisResult<T>) -> redis::RedisResult<T> {
        let start = Instant::now();
        if con.is_none() {
            *con = Some(self.connect(limit)?);
        }
        let st = con.as_mut().unwrap();
        set_timeout(&st.con, limit.saturating_sub(start.elapsed()))?;
        f(st)
    }

    /// Run `f` on a pooled connection. A warm function instance outlives idle sockets, so when `retry` is set and a pooled
    /// connection turns out dropped, reconnect once and run `f` again (no PING per request: the free plan counts every
    /// command). A connection goes back to the pool only after success; one with an I/O error (a timeout included: its
    /// late reply would desync it) is dropped.
    fn run<T>(&self, retry: bool, f: impl FnMut(&mut RedisState) -> redis::RedisResult<T>) -> redis::RedisResult<T> {
        self.run_within(STORE_LIMIT, retry, f)
    }

    /// `run` with another limit than [`STORE_LIMIT`] for the connection and for each command.
    fn run_within<T>(&self, limit: Duration, retry: bool, mut f: impl FnMut(&mut RedisState) -> redis::RedisResult<T>) -> redis::RedisResult<T> {
        let mut con = lock(&self.idle).pop();
        let kept = con.is_some();
        let mut r = self.call(limit, &mut con, &mut f);
        if let Err(e) = &r {
            if e.is_io_error() || e.is_connection_dropped() {
                con = None;
                if retry && kept && !e.is_timeout() {
                    r = self.call(limit, &mut con, &mut f);
                }
            }
        }
        let down = r.as_ref().err().is_some_and(|e| e.is_io_error() || e.is_connection_dropped() || e.is_connection_refusal());
        // too slow for a shorter limit is not down
        if limit == STORE_LIMIT || !r.as_ref().err().is_some_and(|e| e.is_timeout()) {
            self.reachable.store(if down { 2 } else { 1 }, Ordering::Relaxed);
        }
        if let (Ok(_), Some(c)) = (&r, con) {
            let mut idle = lock(&self.idle);
            if idle.len() < self.size {
                idle.push(c);
            }
        }
        r
    }

    /// One command on the pool, outside the scoring path (the AI gateway's config and token counters, ai_ops.rs).
    pub(crate) fn with_con<T>(&self, mut f: impl FnMut(&mut redis::Connection) -> redis::RedisResult<T>) -> redis::RedisResult<T> {
        self.run(true, |st| f(&mut st.con))
    }

    /// Take `nonce` for `who` for every instance: false when it was taken before. The key is a hash of both.
    pub(crate) fn claim_nonce(&self, who: &str, nonce: &str) -> redis::RedisResult<bool> {
        let key = self.prefixed(&format!("nonce:{}", hash_obj(&json!([who, nonce]))));
        let set: Option<String> = self.run_within(NONCE_LIMIT, true, |st| {
            redis::cmd("SET").arg(&key).arg(1).arg("NX").arg("EX").arg(NONCE_TTL_S).query(&mut st.con)
        })?;
        Ok(set.is_some())
    }

    /// The last command in this instance could not reach the store.
    pub(crate) fn down(&self) -> bool {
        self.reachable.load(Ordering::Relaxed) == 2
    }

    /// `k` under this store's key prefix (RUSETECT_REDIS_PREFIX).
    pub(crate) fn prefixed(&self, k: &str) -> String {
        format!("{}{k}", self.px)
    }

    /// Delete our unfinished claim so the sender's retry is processed (account writes are deduped by seen:{eid}); a
    /// claim that expired and was taken by a retry, or a result stored since, is left alone.
    fn release(&self, key: &str, token: &str) {
        let _ = self.run(true, |st| redis::cmd("EVAL").arg(RELEASE).arg(1).arg(key).arg(token).query::<i64>(&mut st.con));
    }

    /// Lock the payer's and the payee's stripes, in ascending order (once when they are the same stripe).
    fn account_stripes(&self, d: &rusetect::payment::Payment) -> (MutexGuard<'_, ()>, Option<MutexGuard<'_, ()>>) {
        let stripe = |bank: &String, acct: &String| {
            let mut h = DefaultHasher::new();
            (bank, acct).hash(&mut h);
            (h.finish() % STRIPES as u64) as usize
        };
        let (a, b) = (stripe(&d.from_bank, &d.from_account), stripe(&d.to_bank, &d.to_account));
        let first = lock(&self.stripes[a.min(b)]);
        (first, (a != b).then(|| lock(&self.stripes[a.max(b)])))
    }

    /// Claim ev:{id} (`key`) and take a sequence number: Ok((seq, token)), or Err(what ev:{id} already holds).
    fn claim(&self, key: &str) -> redis::RedisResult<Result<(u64, String), Option<String>>> {
        let seq_key = self.key("seq");
        let c = |st: &mut RedisState| redis::cmd("EVAL").arg(CLAIM_AND_SEQ).arg(2).arg(key).arg(&seq_key).arg(CLAIM_TTL_S).query(&mut st.con);
        let (claimed, v): (i64, Option<String>) = self.run(true, c)?;
        if claimed == 0 {
            return Ok(Err(v));
        }
        let seq: u64 = v.and_then(|n| n.parse().ok()).unwrap_or(0);
        Ok(Ok((seq, format!("pending:{seq}"))))
    }

    /// KEYS of COMMIT and REPAIR for the event whose ev: key is `key`.
    fn side_keys(&self, key: &str) -> [String; 9] {
        let id = key.rsplit_once("live:ev:").map(|x| x.1).unwrap_or(key);
        [key.to_string(), self.key("feed"), self.key("ledger"), self.key("alerts"), self.key(&format!("repair:{id}")), self.key("alerts_rev"),
         self.key("alerts_n"), self.key("alerts_history"), self.key("shadow")]
    }

    /// The COMMIT script: (1, side records still missing) when the result was stored, (2, _) when a side-record key has
    /// the wrong type (nothing written), else (0, what ev:{id} holds). No retry: a commit whose reply was lost may have
    /// been applied.
    fn commit(&self, key: &str, token: &str, rec: &Value, entry: &Value, alert: Option<&Value>) -> redis::RedisResult<(i64, Option<String>)> {
        let (aid, abody) = alert.map(|a| (a["alert_id"].as_str().unwrap_or("").to_string(), a.to_string())).unwrap_or_default();
        let fault = self.fault.load(Ordering::Relaxed);
        let side_fault = match fault { 5 => "feed", 6 => "ledger", 7 => "alert", _ => "" };
        if !side_fault.is_empty() {
            self.fault.store(0, Ordering::Relaxed);
        }
        let mut c = redis::cmd("EVAL");
        let keys = self.side_keys(key);
        c.arg(commit_script()).arg(keys.len()).arg(&keys[..]).arg(token).arg(rec.to_string()).arg(EVENT_TTL_S).arg(FEED - 1)
            .arg(entry.to_string()).arg(-(LEDGER_MAX as i64)).arg(&aid).arg(&abody).arg(side_fault).arg(alert_marker());
        let injected = || Err(redis::RedisError::from((redis::ErrorKind::IoError, "injected fault")));
        if fault == 1 || fault == 3 {
            self.fault.store(if fault == 3 { 4 } else { 0 }, Ordering::Relaxed);
            return injected();
        }
        let r = self.run(false, |st| c.query(&mut st.con));
        if fault == 2 && r.is_ok() {
            self.fault.store(0, Ordering::Relaxed);
            return injected();
        }
        r
    }

    /// After a commit error: what ev:{id} holds now.
    fn outcome(&self, key: &str) -> redis::RedisResult<Option<String>> {
        if self.fault.swap(0, Ordering::Relaxed) == 4 {
            return Err(redis::RedisError::from((redis::ErrorKind::IoError, "injected fault")));
        }
        self.run(true, |st| redis::cmd("GET").arg(key).query(&mut st.con))
    }

    /// Before a stored result is answered: complete the side records its commit could not write. Ok when none is missing.
    fn repair(&self, key: &str) -> Result<(), ApiError> {
        let mut c = redis::cmd("EVAL");
        let keys = self.side_keys(key);
        c.arg(repair_script()).arg(keys.len()).arg(&keys[..]).arg(FEED - 1).arg(-(LEDGER_MAX as i64)).arg(alert_marker());
        let (code, left): (i64, Option<String>) = self.run(true, |st| c.query(&mut st.con)).map_err(store_err)?;
        if code == 1 && left.as_deref() == Some("0") {
            return Ok(());
        }
        Err(incomplete())
    }

    fn get_alert(&self, id: &str) -> Result<Option<Value>, ApiError> {
        Ok(self.get_alert_raw(id)?.and_then(|v| serde_json::from_str(&v).ok()))
    }

    fn get_alert_raw(&self, id: &str) -> Result<Option<String>, ApiError> {
        let k = self.key("alerts");
        self.run(true, |st| redis::cmd("HGET").arg(&k).arg(id).query(&mut st.con)).map_err(store_err)
    }

    /// Load a full snapshot on first use or after a history discontinuity; otherwise fetch a consistent delta.
    fn rows(&self) -> Result<MutexGuard<'_, Listing>, ApiError> {
        let mut ix = lock(&self.listing);
        let keys = [self.key("alerts"), self.key("alerts_rev"), self.key("alerts_n"), self.key("alerts_history")];
        let (seen, marker) = ix.cursor.as_ref().map(|(n, m)| (n.to_string(), m.clone())).unwrap_or_default();
        let initial = alert_marker();
        type ReadRows = (u8, u64, String, usize, Vec<(String, Option<String>)>);
        for (seen, marker) in [(seen.as_str(), marker.as_str()), ("", "")] {
            let (reset, rev, tip, count, changed): ReadRows = self.run(true, |st| {
                redis::cmd("EVAL").arg(LIST_ALERTS).arg(keys.len()).arg(&keys[..]).arg(seen).arg(marker).arg(&initial)
                    .query(&mut st.con)
            }).map_err(store_err)?;
            if reset != 0 {
                *ix = Listing::default();
            }
            for (id, v) in changed {
                let row = v.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).map(|a| list_row(&a));
                ix.set(id, row);
            }
            if reset != 0 || ix.rows.len() == count {
                ix.cursor = Some((rev, tip));
                break;
            }
            // Administrative HDEL has no revision marker. Rebuild rather than keep a stale row.
            ix.cursor = None;
        }
        Ok(ix)
    }

    /// Latest live decisions, newest first: of the `list` "feed" (every action) or "shadow" (unscored events only).
    fn feed(&self, list: &str, n: usize) -> Result<Vec<Value>, ApiError> {
        let key = self.key(list);
        let rows: Vec<String> = self.run(true, |st| redis::cmd("LRANGE").arg(&key).arg(0).arg(n as i64 - 1).query(&mut st.con)).map_err(store_err)?;
        Ok(rows.iter().filter_map(|r| serde_json::from_str(r).ok()).collect())
    }
}

fn set_timeout(con: &redis::Connection, t: Duration) -> redis::RedisResult<()> {
    let t = Some(t.max(Duration::from_millis(1))); // zero is refused
    con.set_read_timeout(t)?;
    con.set_write_timeout(t)
}

/// Count a request that costs `cost` for `client`: the client's count in its current window over every instance, this
/// request included. None when the store did not answer in COUNT_LIMIT, or was not asked because it did not lately.
pub(crate) async fn shared_count(d: &Arc<Durable>, client: &str, cost: usize) -> Option<usize> {
    {
        let (mut rest, now) = (lock(&d.count_rest), Instant::now());
        match *rest {
            Some(until) if now < until => return None,
            // this request asks again; the others do not wait with it
            Some(_) => *rest = Some(now + COUNT_REST),
            None => {}
        }
    }
    let (d2, key) = (d.clone(), d.prefixed(&format!("rate:{}", entity_hash("client", client))));
    let n = tokio::time::timeout(COUNT_LIMIT, async {
        let _slot = d.counting.acquire().await.ok()?;
        tokio::task::spawn_blocking(move || d2.run_within(COUNT_LIMIT, true, |st| {
            redis::cmd("EVAL").arg(COUNT).arg(1).arg(&key).arg(cost).arg(RATE_WINDOW_S).query(&mut st.con)
        }).ok()).await.ok()?
    }).await.ok().flatten();
    *lock(&d.count_rest) = n.is_none().then(|| Instant::now() + COUNT_REST);
    n
}

/// Does the store take a write now? One small write: a store that is down, hangs, is full or is a read-only replica does
/// not. Requests that come together share one write, and for PROBE_REST after a failed one all are refused at once.
pub(crate) async fn takes_writes(d: &Arc<Durable>) -> bool {
    let came = Instant::now();
    let mut last = d.probe.lock().await;
    if let Some((at, ok)) = *last {
        if at >= came || (!ok && at.elapsed() < PROBE_REST) {
            return ok;
        }
    }
    let (d2, key) = (d.clone(), d.prefixed("probe"));
    let write = tokio::task::spawn_blocking(move || d2.run_within(PROBE_LIMIT, true, |st| {
        redis::cmd("SET").arg(&key).arg(1).arg("EX").arg(RATE_WINDOW_S).query::<()>(&mut st.con)
    }));
    let ok = matches!(tokio::time::timeout(PROBE_LIMIT, write).await, Ok(Ok(Ok(()))));
    *last = Some((Instant::now(), ok));
    ok
}

#[derive(Default)]
pub struct Live {
    pub redis: Option<Arc<Durable>>,
    /// why the store is in memory although something looked configured
    pub note: Option<String>,
    events: IndexMap<String, Value>,
    feed: VecDeque<Value>,
    seq: u64,
    /// memory mode: overrides MEM_EVENTS (tests)
    pub max_events: Option<usize>,
    /// Redis mode: attempts whose commit outcome was unknown (store unreachable), by event id; their desk-chain entries
    /// still in the log are voided if a later attempt finds the event uncommitted (`settle_unknown`)
    unsettled: IndexMap<String, Attempt>,
    /// Redis mode: analyst actions whose write-back outcome was unknown (store error), by alert id: (the ids of the
    /// actions the write-back added, its desk-chain entries); settled when this instance next reads the stored alert
    unsettled_actions: IndexMap<String, (Vec<Value>, Vec<EntryId>)>,
    /// Tests: runs once in `act_on_alert` after the action and before the Redis compare-and-set, without the state lock,
    /// so a test can make another write land first and lose the race deterministically.
    /// Public in production builds: `cfg(test)` would hide it from the integration tests (a separate crate); it is always None there.
    #[doc(hidden)]
    pub before_cas: Option<Box<dyn FnOnce() + Send>>,
}

/// RUSETECT_REDIS_PREFIX, which namespaces an environment's keys in Redis and in the R2 bucket of evidence uploads.
pub(crate) fn key_prefix() -> String {
    std::env::var("RUSETECT_REDIS_PREFIX").ok().filter(|v| !v.trim().is_empty()).unwrap_or_else(|| "rusetect:".into())
}

impl Live {
    /// REDIS_URL, else KV_URL (both rediss:// with Upstash); RUSETECT_REDIS_PREFIX namespaces the keys.
    pub fn from_env() -> Self {
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        match var("REDIS_URL").or_else(|| var("KV_URL")) {
            Some(url) => Live::redis_with_alert_index(&url, &key_prefix(),
                var("RUSETECT_ALERT_INDEX").as_deref() == Some("1")).unwrap_or_else(|e| {
                eprintln!("live store: {e}; keeping decisions in memory");
                Live { note: Some(format!("Redis URL rejected ({e}); in memory")), ..Default::default() }
            }),
            None if var("UPSTASH_REDIS_REST_URL").or_else(|| var("KV_REST_API_URL")).is_some() => Live {
                note: Some("only Upstash REST variables are set; connect the database so REDIS_URL or KV_URL (rediss://) is set".into()),
                ..Default::default()
            },
            None => Live::default(),
        }
    }

    pub fn redis(url: &str, prefix: &str) -> redis::RedisResult<Self> {
        Self::redis_with_alert_index(url, prefix, false)
    }

    /// Enable indexed reads only when every writer to this namespace records changes.
    pub fn redis_with_alert_index(url: &str, prefix: &str, indexed_alerts: bool) -> redis::RedisResult<Self> {
        Ok(Live { redis: Some(Arc::new(Durable::new(redis::Client::open(url)?, prefix, indexed_alerts))), ..Default::default() })
    }

    /// A Redis store is configured.
    pub fn configured(&self) -> bool {
        self.redis.is_some()
    }

    /// Configured and its last command in this instance did not fail to connect (unknown before the first one).
    pub fn durable(&self) -> bool {
        self.redis.as_ref().is_some_and(|d| !d.down())
    }

    pub fn store_json(&self) -> Value {
        json!({"kind": if self.configured() { "redis" } else { "memory" }, "configured": self.configured(),
               "reachable": self.redis.as_ref().and_then(|d| match d.reachable.load(Ordering::Relaxed) { 0 => None, r => Some(r == 1) }),
               "note": self.note})
    }
}

/// A stored decision whose feed, ledger or alert record is not written yet: a 503 (with Retry-After), so the sender
/// retries and the replay completes the records.
fn incomplete() -> ApiError {
    ApiError::new(503, "durable store: the decision is stored but its feed, ledger or alert record is not written yet; retry")
}

pub(crate) fn store_err(e: redis::RedisError) -> ApiError {
    ApiError::new(503, format!("durable store unavailable: {e}"))
}

/// A parsed payment event: the /v2/assess body plus event_id and an optional account-takeover check request.
pub struct Event {
    pub id: String,
    pub a: AssessIn,
    pub auth: Option<Value>,
}

/// Stable numeric id for the Redis account-state dedupe key (seen:{eid}).
fn eid_of(id: &str) -> i64 {
    let h = Sha256::digest(id.as_bytes());
    i64::from_be_bytes(h[..8].try_into().unwrap()) & i64::MAX
}

/// The void reason for the desk-chain entries of an ingest whose commit did not land.
const INGEST_NOT_COMMITTED: &str = "ingest_not_committed";

/// Attempts with an unknown commit outcome remembered per instance (oldest dropped first).
const MAX_UNSETTLED: usize = 10_000;

/// The ids of the desk-chain entries in `log[mark..]`.
fn chain_ids(log: &[Value], mark: usize) -> Vec<EntryId> {
    log.get(mark..).unwrap_or_default().iter().filter_map(entry_id).collect()
}

/// The entries of `added` still in the desk's log or its store (a demo reset meanwhile may have dropped them), as
/// (voided_seqs, voids).
fn still_logged(desk: &ReviewDesk, added: &[EntryId]) -> (Vec<Value>, Vec<Value>) {
    added.iter().filter_map(|id| desk.standing(id)).map(|(_, seq, hash)| (json!(seq), json!(hash))).unzip()
}

/// What `decide` added to this instance's desk for one attempt: its alert and its desk-chain entries.
struct Attempt {
    seq: u64,
    alert_id: Option<String>,
    added: Vec<EntryId>,
}

impl Attempt {
    /// The void entry for this attempt's desk-chain entries still in the log: it names them by seq and hash, so the
    /// chain stays append-only and no seq is reused. None if no entry is left to void.
    fn void(&self, desk: &ReviewDesk, ev_id: &str) -> Option<Value> {
        let (seqs, voids) = still_logged(desk, &self.added);
        (!voids.is_empty()).then(|| json!({"type": "alert_action_void", "event_id": ev_id, "event_seq": self.seq,
            "alert_id": self.alert_id, "voided_seqs": seqs, "voids": voids, "reason": INGEST_NOT_COMMITTED}))
    }

    /// The commit did not land: take this attempt's alert out of the desk, so a retry leaves one alert and one decision.
    /// The audit log is never truncated: a void entry names its chain entries.
    fn unwind(&self, desk: &mut ReviewDesk, ev_id: &str) {
        if let Some(a) = &self.alert_id {
            desk.alerts.remove(a);
        }
        if let Some(v) = self.void(desk, ev_id) {
            desk.append(v);
        }
    }

    /// The commit outcome is unknown (the store was unreachable): the desk's copy of the alert goes (live alerts are read
    /// from Redis, where it is if the commit landed); the chain entries stay, since live:ledger may hold them, and are
    /// voided only if a later attempt finds the event uncommitted.
    fn unknown(self, s: &mut AppState, ev_id: &str) {
        if let Some(a) = &self.alert_id {
            s.desk.alerts.remove(a);
        }
        if !self.added.is_empty() {
            s.live.unsettled.insert(ev_id.to_string(), self);
            if s.live.unsettled.len() > MAX_UNSETTLED {
                s.live.unsettled.shift_remove_index(0);
            }
        }
    }
}

/// Called holding a fresh claim on ev:{id}, so no result is stored: an earlier attempt here whose outcome was unknown did
/// not commit, and its chain entries are voided before this attempt decides.
fn settle_unknown(s: &mut AppState, ev_id: &str) {
    if let Some(v) = s.live.unsettled.shift_remove(ev_id).and_then(|a| a.void(&s.desk, ev_id)) {
        s.desk.append(v);
    }
}

pub(crate) fn action_of(decision: &str) -> &'static str {
    if decision == NOT_SCORED { SHADOW_REVIEW } else { ACTIONS[decision_rank(decision)] }
}

/// Memory mode: score, decide, act and commit one event in one locked call. Returns (stored result, replayed).
fn ingest(s: &mut AppState, ev: &Event) -> Result<(Value, bool), ApiError> {
    let t0 = Instant::now();
    let d = payment_of(&ev.a.payment)?;
    s.need_engine()?;
    // 1. idempotency: a known event id returns what was stored
    if let Some(r) = s.live.events.get(&ev.id) {
        return Ok((r.clone(), true));
    }
    if s.live.events.len() >= s.live.max_events.unwrap_or(*MEM_EVENTS) {
        return Err(ApiError::new(503, "memory-mode idempotency store is full; nothing was committed. Use Redis (REDIS_URL) or raise RUSETECT_MAX_EVENTS and restart"));
    }
    s.live.seq += 1;
    let seq = s.live.seq;
    let abstained = unscored(&d).map(|why| abstain(None, why));
    let (mut rec, _, _) = decide(s, ev, &d, seq, abstained.as_ref())?;
    rec["latency_ms"] = jf(py_round(t0.elapsed().as_secs_f64() * 1000.0, 2));
    // 5. commit
    s.live.events.insert(ev.id.clone(), rec.clone());
    s.live.feed.push_front(rec.clone());
    s.live.feed.truncate(FEED);
    Ok((rec, false))
}

/// Redis mode: the same steps in three phases, the state mutex held only for the second (module docs). `ready` is the
/// engine check made under the state lock. Returns (stored result, replayed).
fn ingest_redis(app: &crate::Shared, du: &Durable, ev: &Event, ready: Result<(), ApiError>) -> Result<(Value, bool), ApiError> {
    let t0 = Instant::now();
    let d = payment_of(&ev.a.payment)?;
    ready?;
    let eng = du.engine().map_err(store_err)?;
    // 1. idempotency: a known event id returns what was stored; a new one is claimed (and numbered) before any work
    let key = du.key(&format!("ev:{}", ev.id));
    let (seq, token) = match du.claim(&key).map_err(store_err)? {
        Ok(x) => x,
        Err(v) => return replay(du, &key, v),
    };
    // P1, no state lock: 2. score on the bank-scale path, account state and pair window in Redis (one at a time per
    // payer and per payee)
    let mut p = d.clone();
    p.eid = Some(eid_of(&ev.id));
    let scored = {
        let _accounts = du.account_stripes(&d);
        du.run(true, |st| score_one(&eng, st, &p))
    };
    let r = match scored {
        Ok(r) => r,
        Err(e) => {
            du.release(&key, &token);
            return Err(store_err(e));
        }
    };
    // P2, state lock: 3-4 (the account-takeover check only raises, so an allow without its request stays unchained)
    let chained = decision_rank(r["final_decision"].as_str().unwrap_or("Approve")) > 0 || ev.auth.is_some();
    // (held to the end, so live:ledger receives the chained entries in desk order)
    let _order = chained.then(|| lock(&du.ledger_order));
    let (res, att) = {
        let mut s = lock(&app.state);
        settle_unknown(&mut s, &ev.id);
        let mark = s.desk.log.len();
        let res = decide(&mut s, ev, &d, seq, Some(&r));
        let att = Attempt { seq, alert_id: res.as_ref().ok().and_then(|x| x.0["alert_id"].as_str().map(String::from)), added: chain_ids(&s.desk.log, mark) };
        (res, att)
    };
    let unwind = || att.unwind(&mut lock(&app.state).desk, &ev.id);
    let (mut rec, alert, entry) = match res {
        Ok(x) => x,
        Err(e) => {
            unwind();
            du.release(&key, &token);
            return Err(e);
        }
    };
    rec["latency_ms"] = jf(py_round(t0.elapsed().as_secs_f64() * 1000.0, 2));
    // P3, no state lock: 5. commit, only while ev:{id} still holds our claim
    match du.commit(&key, &token, &rec, &entry, alert.as_ref()) {
        Ok((1, left)) if left.as_deref() == Some("0") => Ok((rec, false)),
        // the decision is stored (the desk keeps it) but a side record is not: the replay completes it
        Ok((1, left)) => {
            eprintln!("live commit {}: result stored, {} feed/ledger/alert record(s) left for the replay", ev.id, left.unwrap_or_default());
            Err(incomplete())
        }
        // a side-record key of the wrong type: nothing was written, so the retry is processed afresh
        Ok((2, _)) => {
            unwind();
            du.release(&key, &token);
            Err(ApiError::new(503, "durable store: a feed, ledger or alert key has the wrong type; nothing was committed, retry"))
        }
        // our claim expired while we worked: what ev:{id} holds now wins, and nothing of ours was written
        Ok((_, v)) => {
            unwind();
            replay(du, &key, v)
        }
        Err(e) => {
            // look before releasing the claim: our stored result means the commit was applied (a reply timeout)
            match du.outcome(&key) {
                Ok(Some(v)) if !v.starts_with("pending") => {
                    let r: Value = serde_json::from_str(&v).unwrap_or(rec);
                    let ours = r["seq"].as_u64() == Some(seq);
                    if !ours {
                        unwind();
                    }
                    du.repair(&key)?;
                    return Ok((r, !ours));
                }
                Ok(_) => {
                    unwind();
                    du.release(&key, &token);
                }
                // unknown: the claim expires after CLAIM_TTL_S, and a late commit needs the claim, so no double commit
                Err(_) => att.unknown(&mut lock(&app.state), &ev.id),
            }
            Err(store_err(e))
        }
    }
}

/// `stored`, with a stored result's missing side records completed first (else a 503).
fn replay(du: &Durable, key: &str, v: Option<String>) -> Result<(Value, bool), ApiError> {
    if v.as_deref().is_some_and(|v| !v.starts_with("pending")) {
        du.repair(key)?;
    }
    stored(v)
}

/// What ev:{id} holds when it is not ours: a stored result is replayed, another request's claim is a 409 (with
/// Retry-After), and nothing at all (our claim expired, no retry took it) is a 503: nothing was committed.
fn stored(v: Option<String>) -> Result<(Value, bool), ApiError> {
    match v {
        Some(v) if v.starts_with("pending") => Err(ApiError::new(409, "this event_id is still being processed; retry in a minute")),
        Some(v) => serde_json::from_str(&v).map(|r| (r, true)).map_err(|_| ApiError::new(409, "this event_id is still being processed; retry in a minute")),
        None => Err(ApiError::new(503, "durable store: the claim on this event_id expired before the commit; nothing was committed, retry")),
    }
}

/// 2-4: score with the engine, apply the account-takeover check, open the alert, append the ledger entry. Returns (record, alert, entry).
/// `scored` is the bank-scale result in Redis mode (scored before the state lock); in memory mode None, or the abstention
/// of a payment the model must not score. An abstention only the account-takeover check can raise; not raised, it opens no alert.
fn decide(s: &mut AppState, ev: &Event, d: &rusetect::payment::Payment, seq: u64, scored: Option<&Value>) -> Result<(Value, Option<Value>, Value), ApiError> {
    let inputs = ev.a.dump_without_message();
    // 2. score: in memory the full /v2/assess path (cascade, hardening, pair window, lures, context, session, alert);
    // with Redis the bank-scale path, whose account state and pair window live in Redis and are shared by every instance
    // (it returns no reasons, so SHAP and temporal-motif reasons are memory-mode only: the motif pass reads other
    // accounts' windows, which would cost extra Redis round trips per payment)
    let (mut assessed, mut alert_id, reasons) = match scored {
        None => {
            let out = assess(s, &ev.a, d)?.1;
            (json!({"final_decision": out["final_decision"], "payment_decision": out["payment_decision"], "risk": out["payment"]["risk"],
                    "context_band": out["context_band"], "context": {"ruleset": out["context"]["ruleset"]}}),
             out["alert_id"].as_str().map(String::from), out["payment"]["reasons"].clone())
        }
        Some(r) if r["unscored"].is_string() => {
            (json!({"final_decision": r["final_decision"], "payment_decision": r["payment_decision"], "risk": null, "context_band": null,
                    "context": {"ruleset": null}, "unscored": r["unscored"]}), None, json!([]))
        }
        Some(r) => {
            if let Some(m) = s.drift.as_mut() {
                m.observe(r["risk"].as_f64(), r["payment_decision"].as_str().unwrap_or(""), None); // no features on this path
            }
            (json!({"final_decision": r["final_decision"], "payment_decision": r["payment_decision"], "risk": r["risk"],
                    "context_band": r["context_band"], "context": {"ruleset": RULESET_VERSION}}), None, json!([]))
        }
    };
    // 3. account-takeover check when the event carries one: challenge asks for verification, block blocks
    let mut account_takeover = Value::Null;
    if let (Some(req), Some(a)) = (ev.auth.as_ref(), s.auth.as_mut()) {
        let r = a.authenticate(req, format!("ev-{}", ev.id));
        let rank = match r["decision"].as_str() { Some("block") => 3, Some("challenge") => 1, _ => 0 };
        let cur = decision_rank(assessed["final_decision"].as_str().unwrap_or("Approve"));
        if rank > cur {
            assessed["final_decision"] = json!(DECISIONS[rank]);
            if cur == 0 {
                assessed["raised_by_account_takeover"] = json!(true); // nothing else raised it: the STR draft must not name the score
            }
            if let Some(aid) = &alert_id {
                s.desk.set_field(aid, "shown_decision", json!(if rank == 3 { "Hold + recommend block" } else { DECISIONS[rank] }));
            }
        }
        account_takeover = json!({"decision": r["decision"], "decision_id": r["decision_id"], "risk_score": r["risk_score"], "raised": rank > cur});
    }
    // 4. act: a person looks at anything above allow (the desk opens the alert); every decision gets a ledger entry
    if alert_id.is_none() {
        alert_id = s.desk.open_alert_as(format!("L{seq:06}"), &inputs, &assessed).and_then(|a| a["alert_id"].as_str().map(String::from));
    }
    let final_decision = assessed["final_decision"].as_str().unwrap_or("Approve").to_string();
    let action = action_of(&final_decision);
    let payment: serde_json::Map<String, Value> = ["timestamp", "from_bank", "from_account", "to_bank", "to_account", "amount_paid", "payment_currency", "payment_format"]
        .iter().map(|k| (k.to_string(), inputs.get(*k).cloned().unwrap_or(Value::Null))).collect();
    let mut event = json!({"type": "live_decision", "event_id": ev.id, "event_seq": seq, "action": action, "final_decision": final_decision,
                       "alert_id": alert_id, "inputs_hash": hash_obj(&Value::Object(payment.clone()))});
    if assessed["unscored"].is_string() {
        event["unscored"] = assessed["unscored"].clone();
    }
    let entry = if s.live.configured() && (action == "allow" || action == SHADOW_REVIEW) {
        // with Redis, allow decisions and unscored events go to live:ledger only (seq null): this instance's chain would otherwise grow
        // with every payment
        let mut e = event;
        e["at"] = json!(utc_now_z());
        e["seq"] = Value::Null;
        e["hash"] = json!(hash_obj(&e));
        e
    } else {
        s.desk.append(event)
    };
    if let Some(aid) = &alert_id {
        s.desk.set_field(aid, "event_id", json!(ev.id));
    }
    let alert = alert_id.as_ref().and_then(|a| s.desk.alerts.get(a)).cloned();
    let durable = s.live.configured();
    let rec = json!({"event_id": ev.id, "seq": seq, "source": "live", "received_at": utc_now_z(), "action": action,
                     "final_decision": final_decision, "payment_decision": assessed["payment_decision"], "risk": assessed["risk"],
                     "unscored": assessed["unscored"], "context_band": assessed["context_band"], "reasons": reasons, "account_takeover": account_takeover, "alert_id": alert_id,
                     "ledger": {"seq": entry["seq"], "hash": entry["hash"]}, "payment": payment, "durable": durable,
                     "store": if durable { "redis" } else { "memory" }});
    Ok((rec, alert, entry))
}

/// The Redis store, None in memory mode; with Redis the engine check every live path makes first. Called under the state
/// lock, so the Redis I/O that follows can run without it.
fn store_of(s: &mut AppState) -> Result<Option<Arc<Durable>>, ApiError> {
    if !s.live.configured() {
        return Ok(None);
    }
    s.need_engine()?;
    Ok(s.live.redis.clone())
}

fn read_io(d: &Durable) -> std::sync::RwLockReadGuard<'_, ()> {
    d.alert_io.read().unwrap_or_else(|p| p.into_inner())
}

/// With Redis, `live:alerts` is the authority for live alerts: load the alert into this instance's desk before it is read
/// (refreshing a copy already there, since another instance may have acted on it), then run `f` with the state locked.
/// The HGET runs without the state lock. In memory mode just `f`.
pub fn with_alert<T>(app: &crate::Shared, id: &str, f: impl FnOnce(&mut AppState) -> Result<T, ApiError>) -> Result<T, ApiError> {
    let du = store_of(&mut lock(&app.state))?;
    let _io = du.as_deref().map(read_io);
    let a = match &du { Some(d) => d.get_alert(id)?, None => None };
    let mut s = lock(&app.state);
    if du.is_some() {
        settle_action(&mut s, id, a.as_ref());
    }
    if let Some(a) = a {
        s.desk.alerts.insert(id.to_string(), a);
    }
    f(&mut s)
}

/// The evidence pack of an alert. For a live alert it is built from the store only (the alert, the live alerts it shares
/// an account with, its audit entries), so every instance gives the same pack and a restart does not change it.
pub(crate) fn evidence(app: &crate::Shared, id: &str) -> Result<Option<Value>, ApiError> {
    let found = with_alert(app, id, |s| {
        Ok(match (s.desk.alerts.get(id), crate::audit::store(s)) {
            // an alert of /v2/assess exists in this process only, and another process may use its number too
            (Some(a), Some(d)) => Ok((a.clone(), if a["event_id"].is_null() { Err(linked_alerts(a, s.desk.alerts.values())) } else { Ok(d) })),
            _ => Err(s.desk.evidence(id)),
        })
    })?;
    let (a, linked) = match found {
        Ok(x) => x,
        Err(own) => return Ok(own),
    };
    let (audit, refused) = crate::audit::checked(app, &[("alert_id", id)], linked.is_err())?;
    let linked = match linked { Ok(d) => d.rows()?.linked(&a), Err(own) => own };
    Ok(Some(evidence_pack(&a, linked, audit, refused)))
}

/// The void entry naming an action's desk-chain entries still in the log (a demo reset meanwhile may have dropped
/// them); the audit log is never truncated.
fn void_action(s: &mut AppState, id: &str, added: &[EntryId], reason: &str) {
    let (seqs, voids) = still_logged(&s.desk, added);
    if !voids.is_empty() {
        s.desk.append(json!({"type": "alert_action_void", "alert_id": id, "voided_seqs": seqs, "voids": voids, "reason": reason}));
    }
}

/// The void reason for an analyst action whose write-back did not land.
pub const WRITE_BACK_NOT_APPLIED: &str = "write_back_not_applied";

/// An action on `id` whose write-back outcome was unknown, now that the stored alert is read again: its entries stand
/// if the stored actions hold every action id it wrote, else a void entry names them. A stored action without an id
/// (written before ids) never matches, so it cannot pass for ours.
fn settle_action(s: &mut AppState, id: &str, stored: Option<&Value>) {
    let Some((ours, added)) = s.live.unsettled_actions.shift_remove(id) else { return };
    let held = stored.and_then(|a| a["actions"].as_array()).map(Vec::as_slice).unwrap_or_default();
    if !ours.iter().all(|o| held.iter().any(|x| x.get("id") == Some(o))) {
        void_action(s, id, &added, WRITE_BACK_NOT_APPLIED);
    }
}

/// Stable error code of the `409` a stale alert version gets (P-02).
pub const STALE_ALERT_VERSION: &str = "stale_alert_version";

/// An alert's version: the number of entries in its `actions`. Every decision, triage and system event appends one and
/// none is ever removed, so it only grows; a client sends the version it saw as `expected_version`.
pub fn alert_version(a: &Value) -> usize {
    a["actions"].as_array().map_or(0, Vec::len)
}

fn stale(current: Option<usize>) -> ApiError {
    ApiError { status: 409, detail: json!({"code": STALE_ALERT_VERSION, "version": current,
        "message": "the alert changed since you loaded it; reload it and decide again"}) }
}

/// The alert as stored now is not at `expected` (None: the client sent no version, nothing to check).
fn check_version(s: &AppState, id: &str, expected: Option<usize>) -> Result<(), ApiError> {
    match (expected, s.desk.alerts.get(id).map(alert_version)) {
        (Some(e), Some(v)) if e != v => Err(stale(Some(v))),
        _ => Ok(()),
    }
}

/// An analyst action on a live alert, whose nonce the caller has checked: as `with_alert` with `act`, then
/// (Redis mode) the acted alert is written back to `live:alerts` (other alerts are left alone). Redis I/O runs without
/// the state lock; one instance's actions on live alerts are applied one at a time (alert_io). `expected` is the alert
/// version the client saw: a stale one is refused (409) before `act`, so nothing reaches the ledger. In Redis mode the
/// write-back is a compare-and-set on the stored alert, so a concurrent action on another instance cannot be lost: the
/// later one is refused (409) and its ledger entries stay, named by an `alert_action_void` entry.
pub fn act_on_alert<T>(app: &crate::Shared, id: &str, expected: Option<usize>, act: impl FnOnce(&mut AppState) -> Result<T, ApiError>) -> Result<T, ApiError> {
    act_on_alert_stored(app, id, expected, act).map(|(out, _)| out)
}

/// `act_on_alert`, also returning the acted alert as stored (in Redis mode with its actions' ids) for a response body.
pub fn act_on_alert_stored<T>(app: &crate::Shared, id: &str, expected: Option<usize>, act: impl FnOnce(&mut AppState) -> Result<T, ApiError>)
                              -> Result<(T, Option<Value>), ApiError> {
    let d = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => {
                check_version(&s, id, expected)?;
                let out = act(&mut s)?;
                return Ok((out, s.desk.alerts.get(id).cloned()));
            }
        }
    };
    let _io = d.alert_io.write().unwrap_or_else(|p| p.into_inner());
    let prev = d.get_alert_raw(id)?;
    let (out, stored_out, save, pending, hook) = {
        let mut s = lock(&app.state);
        let stored: Option<Value> = prev.as_deref().and_then(|v| serde_json::from_str(v).ok());
        settle_action(&mut s, id, stored.as_ref());
        if let Some(a) = stored {
            s.desk.alerts.insert(id.to_string(), a);
        }
        check_version(&s, id, expected)?;
        let mark = s.desk.log.len();
        let before = s.desk.alerts.get(id).map_or(0, alert_version);
        let out = act(&mut s)?;
        // a server-generated id on each action this call added: settle_action and the idempotent write-back match by it,
        // so an identical action from another instance is never taken for this one
        let mut ids = vec![];
        if let Some(mut acted) = s.desk.alerts.get(id).cloned() {
            for o in acted["actions"].as_array_mut().into_iter().flatten().skip(before).filter_map(Value::as_object_mut) {
                let i = json!(alert_marker());
                o.insert("id".into(), i.clone());
                ids.push(i);
            }
            s.desk.alerts.insert(id.to_string(), acted);
        }
        // the desk-chain entries this action added, by seq and hash: they are voided by name if the write-back loses
        let added = chain_ids(&s.desk.log, mark);
        let acted = s.desk.alerts.get(id).cloned();
        let save = acted.as_ref().filter(|a| a.get("event_id").is_some()).map(|a| a.to_string());
        (out, acted, save, (ids, added), s.live.before_cas.take())
    };
    if let Some(h) = hook {
        h();
    }
    if let Some(a) = save {
        let keys = [d.key("alerts"), d.key("alerts_rev"), d.key("alerts_n"), d.key("alerts_history")];
        let marker = alert_marker();
        let n = d.run(true, |st| redis::cmd("EVAL").arg(save_alert_script()).arg(keys.len()).arg(&keys[..]).arg(id).arg(&a)
            .arg(&marker).arg(prev.as_deref().unwrap_or("")).query::<i64>(&mut st.con)).map_err(|e| {
            // the write may or may not have landed (a lost reply): the stored alert is the authority, and the next read
            // of it settles this action's entries
            let mut s = lock(&app.state);
            s.desk.alerts.remove(id);
            s.live.unsettled_actions.insert(id.to_string(), pending.clone());
            if s.live.unsettled_actions.len() > MAX_UNSETTLED {
                s.live.unsettled_actions.shift_remove_index(0);
            }
            store_err(e)
        })?;
        if n < 0 {
            let mut s = lock(&app.state);
            // the stored alert is the authority; the next read loads it again
            s.desk.alerts.remove(id);
            void_action(&mut s, id, &pending.1, STALE_ALERT_VERSION);
            return Err(stale(None));
        }
    }
    Ok((out, stored_out))
}

/// The desk's alerts newest first, then (Redis mode) live alerts only in `live:alerts`, newest id first. A live alert
/// in both is shown as stored in Redis. The HGETALL runs without the state lock.
pub fn all_alerts(app: &crate::Shared) -> Result<Vec<Value>, ApiError> {
    read_all_alerts(app, false)
}

fn read_all_alerts(app: &crate::Shared, committed_live_only: bool) -> Result<Vec<Value>, ApiError> {
    let du = store_of(&mut lock(&app.state))?;
    let durable = du.is_some();
    let mut stored: IndexMap<String, Option<Value>> = IndexMap::new();
    if let Some(du) = du {
        let k = du.key("alerts");
        let m: Vec<(String, String)> = du.run(true, |st| redis::cmd("HGETALL").arg(&k).query(&mut st.con)).map_err(store_err)?;
        stored = m.into_iter().filter_map(|(id, v)| serde_json::from_str(&v).ok().map(|a| (id, Some(a)))).collect();
        stored.sort_by(|a, _, b, _| b.cmp(a));
    }
    let s = lock(&app.state);
    let mut out: Vec<Value> = s.desk.alerts.iter().rev().filter_map(|(id, a)| {
        // taken, not removed: a removal moves every later entry, under the state lock
        stored.get_mut(id).and_then(Option::take).or_else(|| {
            (!committed_live_only || !durable || a["event_id"].is_null()).then(|| a.clone())
        })
    }).collect();
    out.extend(stored.into_values().flatten());
    Ok(out)
}

/// Full rows from one store read. In Redis mode, a process-local copy of a live alert is never authoritative.
pub(crate) fn authoritative_alert_rows(app: &crate::Shared) -> Result<Vec<(Arc<Value>, bool)>, ApiError> {
    Ok(read_all_alerts(app, true)?.into_iter().map(|a| (Arc::new(a), false)).collect())
}

/// What GET /api/v2/alerts filters and sorts on, in the order of `all_alerts`: (row, stored). A stored row is the
/// `list_row` of an alert in `live:alerts` (`full_alerts` reads the whole alert for the page only); any other row is a
/// desk alert itself. Indexing is disabled during mixed-version rollouts.
pub(crate) fn alert_rows(app: &crate::Shared) -> Result<Vec<(Arc<Value>, bool)>, ApiError> {
    let du = store_of(&mut lock(&app.state))?;
    let Some(du) = du else {
        return Ok(lock(&app.state).desk.alerts.shared().rev().map(|a| (a.clone(), false)).collect());
    };
    if !du.indexed_alerts {
        return authoritative_alert_rows(app);
    }
    let ix = du.rows()?;
    let mut shown = std::collections::HashSet::new();
    let mut out: Vec<(Arc<Value>, bool)> = Vec::with_capacity(ix.rows.len());
    for (id, a) in lock(&app.state).desk.alerts.iter().rev() {
        match ix.rows.get_key_value(id) {
            Some((k, r)) => {
                shown.insert(k.as_str());
                out.push((r.clone(), true));
            }
            None if a["event_id"].is_null() => out.push((Arc::new(a.clone()), false)),
            None => {}
        }
    }
    out.extend(ix.rows.iter().rev().filter(|(id, _)| !shown.contains(id.as_str())).map(|(_, r)| (r.clone(), true)));
    Ok(out)
}

/// Read the full page and verify that it still matches the rows used to select it.
/// On mismatch the caller rebuilds the current page from Redis and the next request rebuilds the index.
pub(crate) fn full_alerts(app: &crate::Shared, rows: Vec<(Arc<Value>, bool)>) -> Result<Option<Vec<Value>>, ApiError> {
    if rows.iter().all(|r| !r.1) {
        return Ok(Some(rows.into_iter().map(|(r, _)| Arc::unwrap_or_clone(r)).collect()));
    }
    let Some(du) = store_of(&mut lock(&app.state))? else { return Ok(None) };
    let Some(ids): Option<Vec<&str>> = rows.iter().filter(|r| r.1).map(|r| r.0["alert_id"].as_str()).collect() else {
        lock(&du.listing).cursor = None;
        return Ok(None);
    };
    let k = du.key("alerts");
    let stored: Vec<Option<String>> = du.run(true, |st| redis::cmd("HMGET").arg(&k).arg(&ids).query(&mut st.con)).map_err(store_err)?;
    let mut stored = stored.into_iter();
    let page = rows.into_iter().map(|(r, is_stored)| {
        if !is_stored {
            return Some(Arc::unwrap_or_clone(r));
        }
        let full: Value = serde_json::from_str(&stored.next().flatten()?).ok()?;
        (list_row(&full) == *r).then_some(full)
    }).collect::<Option<Vec<_>>>();
    if page.is_none() {
        lock(&du.listing).cursor = None;
    }
    Ok(page)
}

/// The part of an alert GET /api/v2/alerts searches, filters and sorts on (lib.rs: v2_alerts, alert_key, alert_band,
/// alert_typology, alert_is_demo), read the same way as from the whole alert.
pub(crate) fn list_row(a: &Value) -> Value {
    let p = &a["payment"];
    let reasons: Vec<Value> = a["assessed"]["payment"]["reasons"].as_array().into_iter().flatten().map(|r| json!({"motifs": r["motifs"]})).collect();
    json!({"alert_id": a["alert_id"], "status": a["status"], "event_id": a["event_id"], "case_id": a["case_id"], "shown_decision": a["shown_decision"],
           "workflow": a["workflow"],
           "payment": {"from_bank": p["from_bank"], "from_account": p["from_account"], "to_bank": p["to_bank"], "to_account": p["to_account"],
                       "timestamp": p["timestamp"]},
           "assessed": {"risk_score": {"score": a["assessed"]["risk_score"]["score"], "band": a["assessed"]["risk_score"]["band"]},
                        "payment": {"reasons": reasons}}})
}

/// The newest stored live decisions, newest first, for the website's read endpoints (intel.rs): up to `n` of the
/// events kept in memory, or of the feed (FEED) with Redis, where older results exist only under their own ev:{id}
/// key. Returns (records, events ingested so far, how many the store can list). Redis I/O runs without the state lock.
pub(crate) fn recent(app: &crate::Shared, n: usize) -> Result<(Vec<Value>, u64, usize), ApiError> {
    let du = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => return Ok((s.live.events.values().rev().take(n).cloned().collect(), s.live.seq, s.live.max_events.unwrap_or(*MEM_EVENTS))),
        }
    };
    let k = du.key("seq");
    let seq: Option<u64> = du.run(true, |st| redis::cmd("GET").arg(&k).query(&mut st.con)).map_err(store_err)?;
    Ok((du.feed("feed", n.min(FEED))?, seq.unwrap_or(0), FEED))
}

/// One stored live decision by event id (with Redis for EVENT_TTL_S after it was ingested); None when unknown or
/// still being processed.
pub(crate) fn stored_event(app: &crate::Shared, id: &str) -> Result<Option<Value>, ApiError> {
    let du = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => return Ok(s.live.events.get(id).cloned()),
        }
    };
    let k = du.key(&format!("ev:{id}"));
    let v: Option<String> = du.run(true, |st| redis::cmd("GET").arg(&k).query(&mut st.con)).map_err(store_err)?;
    Ok(v.filter(|v| !v.starts_with("pending")).and_then(|v| serde_json::from_str(&v).ok()))
}

/// Investigations (workflow.rs) follow the alerts: with Redis the hash `live:cases` is the authority, so the case is
/// loaded into this instance before `act` runs with the state locked, and written back after it when `save`. One
/// instance's case and alert writes are applied one at a time (alert_io), so `act` must not call act_on_alert.
pub(crate) fn act_on_case<T>(app: &crate::Shared, id: &str, save: bool, act: impl FnOnce(&mut AppState) -> Result<T, ApiError>) -> Result<T, ApiError> {
    let d = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => return act(&mut s),
        }
    };
    let _io = d.alert_io.write().unwrap_or_else(|p| p.into_inner());
    let k = d.key("cases");
    let c: Option<String> = d.run(true, |st| redis::cmd("HGET").arg(&k).arg(id).query(&mut st.con)).map_err(store_err)?;
    let (out, stored) = {
        let mut s = lock(&app.state);
        if let Some(c) = c.and_then(|c| serde_json::from_str(&c).ok()) {
            s.cases.insert(id.to_string(), c);
        }
        let out = act(&mut s)?;
        (out, s.cases.get(id).filter(|_| save).map(|c| c.to_string()))
    };
    if let Some(c) = stored {
        d.run(true, |st| redis::cmd("HSET").arg(&k).arg(id).arg(&c).query::<i64>(&mut st.con)).map_err(store_err)?;
    }
    Ok(out)
}

/// Every investigation, newest first (with Redis: as stored in `live:cases`).
pub(crate) fn all_cases(app: &crate::Shared) -> Result<Vec<Value>, ApiError> {
    let du = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => return Ok(s.cases.values().rev().cloned().collect()),
        }
    };
    let k = du.key("cases");
    let m: Vec<(String, String)> = du.run(true, |st| redis::cmd("HGETALL").arg(&k).query(&mut st.con)).map_err(store_err)?;
    let mut out: Vec<(String, Value)> = m.into_iter().filter_map(|(id, v)| serde_json::from_str(&v).ok().map(|c| (id, c))).collect();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(out.into_iter().map(|x| x.1).collect())
}

/// The next investigation number: a store-wide counter with Redis (ids from several instances do not collide).
pub(crate) fn next_case_seq(app: &crate::Shared) -> Result<u64, ApiError> {
    let du = {
        let mut s = lock(&app.state);
        match store_of(&mut s)? {
            Some(d) => d,
            None => {
                s.case_seq += 1;
                return Ok(s.case_seq);
            }
        }
    };
    let k = du.key("case_seq");
    du.run(false, |st| redis::cmd("INCR").arg(&k).query(&mut st.con)).map_err(store_err)
}

/// POST /api/v2/events/payment
pub async fn v2_events_payment(State(app): State<AppRef>, h: HeaderMap, b: Bytes) -> Response {
    match events_payment(app, h, b).await {
        Ok(r) => r,
        Err(e) => {
            // a 409 here means another request holds the claim: it is done or expired within CLAIM_TTL_S
            let conflict = e.status == 409;
            let mut r = e.into_response();
            if conflict {
                r.headers_mut().insert("retry-after", HeaderValue::from(CLAIM_TTL_S));
            }
            r
        }
    }
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    ApiError::new(500, format!("internal error: {e}"))
}

async fn events_payment(app: AppRef, h: HeaderMap, b: Bytes) -> Result<Response, ApiError> {
    crate::refuse_in_demo("the payment webhook")?;
    let secret = std::env::var("RUSETECT_WEBHOOK_SECRET").unwrap_or_default();
    if secret.trim().len() < 16 {
        return Err(ApiError::new(503, "ingest webhook disabled: set RUSETECT_WEBHOOK_SECRET (16+ characters)"));
    }
    // rotation: the old secret stays valid while senders switch; a short or empty value is ignored
    let previous = std::env::var("RUSETECT_WEBHOOK_SECRET_PREVIOUS").unwrap_or_default();
    let mut secrets = vec![secret.trim().as_bytes()];
    if previous.trim().len() >= 16 {
        secrets.push(previous.trim().as_bytes());
    }
    let now = chrono::Utc::now().timestamp();
    verify_signature(&secrets, header(&h, "x-rusetect-timestamp").as_deref(), header(&h, "x-rusetect-signature").as_deref(), &b, now)?;
    let ev = parse_obj(&b, |o, e| {
        let id = o.req_str(e, "event_id");
        if o.get("event_id").is_some_and(|v| v.is_string()) {
            o.check_len(e, "event_id", &id, Some(1), Some(128));
        }
        Event { id, a: AssessIn::parse_event(o, e), auth: o.get("auth").filter(|v| !v.is_null()).cloned() }
    })?;
    if let Some(a) = &ev.auth {
        check_auth_request(a).map_err(|e| ApiError { detail: json!(format!("auth.{}", e.detail.as_str().unwrap_or(""))), ..e })?;
    }
    // the store as configured now (tests swap it), read under a brief lock on the blocking pool; memory mode is done
    // there in the same locked call
    let app2 = app.clone();
    let first = tokio::task::spawn_blocking(move || {
        let mut st = lock(&app2.state);
        match st.live.redis.clone() {
            Some(du) => Ok((du, st.need_engine().map(|_| ()), ev)),
            None => Err(ingest(&mut st, &ev)),
        }
    }).await.map_err(internal)?;
    let (rec, replayed) = match first {
        Err(done) => done?,
        Ok((du, ready, ev)) => {
            // Redis work waits for a pool slot; the permit moves into the job, so a client disconnect cannot free it early
            let slot = du.slots.clone().acquire_owned().await.map_err(internal)?;
            tokio::task::spawn_blocking(move || {
                let _slot = slot;
                ingest_redis(&app, &du, &ev, ready)
            }).await.map_err(internal)??
        }
    };
    let mut r = PyJson(StatusCode::OK, rec).into_response();
    if replayed {
        r.headers_mut().insert("idempotent-replayed", HeaderValue::from_static("true"));
    }
    Ok(r)
}

/// GET /api/v2/live: the latest live decisions (newest first) for the console, which polls it. With `action`, only the
/// stored events with that action: of every event in memory mode, of the newest FEED with Redis, except shadow_review,
/// which has a list of its own there. The LRANGE runs without the state lock.
pub async fn v2_live(State(app): State<AppRef>, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Result<PyJson, ApiError> {
    require_reader(&h)?;
    let action = crate::intel::q_one_of(&q, "action", &EVENT_ACTIONS)?;
    tokio::task::spawn_blocking(move || {
        let (du, mem) = {
            let mut st = lock(&app.state);
            st.need_engine()?;
            let mem: Vec<Value> = match (&st.live.redis, &action) {
                (Some(_), _) => vec![],
                (None, None) => st.live.feed.iter().take(50).cloned().collect(),
                (None, Some(a)) => st.live.events.values().rev().filter(|e| e["action"] == a.as_str()).take(FEED).cloned().collect(),
            };
            (st.live.redis.clone(), mem)
        };
        let events = match (du, action) {
            (Some(d), None) => d.feed("feed", 50)?,
            (Some(d), Some(a)) if a == SHADOW_REVIEW => d.feed("shadow", FEED)?,
            (Some(d), Some(a)) => d.feed("feed", FEED)?.into_iter().filter(|e| e["action"] == a.as_str()).collect(),
            (None, _) => mem,
        };
        let st = lock(&app.state);
        Ok(PyJson(StatusCode::OK, json!({"durable": st.live.durable(), "store": st.live.store_json(), "events": events})))
    }).await.map_err(internal)?
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::process::Child;

    mod common {
        include!("../tests/common/mod.rs");
    }

    pub(crate) struct Server(Child, pub(crate) String);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }

    pub(crate) fn server() -> Option<Server> {
        common::redis_server().map(|(child, url)| Server(child, url))
    }

    #[test]
    fn the_engine_is_loaded_before_the_first_event() {
        let d = Live::redis("redis://127.0.0.1:1/0", "p:").unwrap().redis.unwrap();
        assert!(d.eng.get().is_none());
        d.preload();
        assert!((0..1000).any(|_| { std::thread::sleep(Duration::from_millis(20)); d.eng.get().is_some() }));
    }

    /// After a request that the store did not count in time, the others do not wait for it until the rest is over.
    #[tokio::test]
    async fn a_store_that_did_not_count_in_time_is_left_alone_for_a_while() {
        let Some(srv) = server() else { return };
        let d = Live::redis(&srv.1, "c:").unwrap().redis.unwrap();
        assert_eq!((shared_count(&d, "x", 1).await, shared_count(&d, "x", 5).await), (Some(1), Some(6)));
        *lock(&d.count_rest) = Some(Instant::now() + COUNT_REST);
        assert_eq!(shared_count(&d, "x", 1).await, None);
        *lock(&d.count_rest) = Some(Instant::now());
        assert_eq!(shared_count(&d, "x", 1).await, Some(7), "asked again: the request in the rest was not counted");
        assert!(lock(&d.count_rest).is_none());
    }

    /// An unwind voids only its entries whose (seq, hash) still match: after a desk reset it appends no void, whether
    /// the log is empty or other entries now hold the same seqs.
    #[test]
    fn unwind_voids_only_entries_still_in_the_log() {
        let mut desk = ReviewDesk::new();
        desk.append(json!({"type": "x"}));
        let mark = desk.log.len();
        desk.append(json!({"type": "y"}));
        let att = Attempt { seq: 1, alert_id: None, added: chain_ids(&desk.log, mark) };
        let v = att.void(&desk, "e").expect("a void while the entry is in the log");
        assert_eq!((v["voided_seqs"].clone(), v["voids"].clone()), (json!([2]), json!([desk.log[1]["hash"]])));
        desk.reset();
        att.unwind(&mut desk, "e");
        assert!(desk.log.is_empty(), "nothing to void: no void entry");
        desk.append(json!({"type": "z1"}));
        desk.append(json!({"type": "z2"}));
        att.unwind(&mut desk, "e");
        assert_eq!(desk.log.len(), 2, "seq 2 now has another hash: no void entry");
    }

    /// The account index of the rows follows every change: a new account, a row taken out, an alert paying itself.
    #[test]
    fn linked_alerts_follow_the_rows() {
        let row = |id: &str, from: &str, to: &str| json!({"alert_id": id, "payment": {"from_account": from, "to_account": to}});
        let mut ix = Listing::default();
        for (id, from, to) in [("L3", "A", "P"), ("L1", "B", "P"), ("L2", "P", "C"), ("L4", "D", "D")] {
            ix.set(id.into(), Some(row(id, from, to)));
        }
        let a = row("L3", "A", "P");
        assert_eq!(ix.linked(&a), [json!("L1"), json!("L2")]);
        ix.set("L1".into(), Some(row("L1", "B", "Q")));
        ix.set("L2".into(), None);
        ix.set("L5".into(), Some(row("L5", "A", "D")));
        assert_eq!((ix.linked(&a), ix.linked(&row("L4", "D", "D"))), (vec![json!("L5")], vec![json!("L5")]));
        for id in ["L1", "L3", "L4", "L5"] {
            ix.set(id.into(), None);
        }
        assert!(ix.by_account.is_empty() && ix.rows.is_empty(), "nothing is left behind");
    }

    /// Memory mode: the rows a page is cut from are the desk's own alerts, so a page copies the alerts it shows and no
    /// others, however many are stored; a change made meanwhile does not reach a row already read.
    #[test]
    fn memory_rows_do_not_copy_the_desk() {
        let app = crate::new_shared();
        let mut s = lock(&app.state);
        (s.live, s.desk) = (Live::default(), ReviewDesk::new());
        for i in 0..300 {
            s.desk.alerts.insert(format!("M{i}"), json!({"alert_id": format!("M{i}"), "status": "open"}));
        }
        drop(s);
        let rows = alert_rows(&app).unwrap();
        let mut s = lock(&app.state);
        assert_eq!(rows.len(), 300);
        assert!(rows.iter().zip(s.desk.alerts.shared().rev()).all(|(r, a)| Arc::ptr_eq(&r.0, a)), "an alert was copied");
        s.desk.set_field("M299", "status", json!("released"));
        assert_eq!((&rows[0].0["status"], &s.desk.alerts["M299"]["status"]), (&json!("open"), &json!("released")));
    }

    fn get(con: &mut redis::Connection, k: &str) -> Option<String> {
        redis::cmd("GET").arg(k).query(con).unwrap()
    }

    /// A request whose claim expired and was taken by a retry neither commits over, nor deletes, the retry's claim or
    /// result: it gets a 409 while the retry works and the retry's result afterwards.
    #[test]
    fn a_stale_claim_holder_cannot_overwrite_or_delete_a_newer_claim_or_result() {
        let Some(r) = server() else { return };
        let du = Durable::new(redis::Client::open(r.1.as_str()).unwrap(), "s:", false);
        let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
        let key = du.key("ev:e1");
        let (seq_a, a) = du.claim(&key).unwrap().unwrap();
        redis::cmd("DEL").arg(&key).query::<()>(&mut con).unwrap(); // A's claim expires (CLAIM_TTL_S)
        let (seq_b, b) = du.claim(&key).unwrap().unwrap();
        assert_ne!(a, b);
        let rec = |seq| json!({"event_id": "e1", "seq": seq});
        // A, still working, fails: its release leaves B's claim
        du.release(&key, &a);
        assert_eq!(get(&mut con, &key).as_deref(), Some(b.as_str()));
        // A commits: refused, nothing written, and the sender is told B is still processing
        let (applied, held) = du.commit(&key, &a, &rec(seq_a), &json!({"n": "a"}), None).unwrap();
        assert_eq!((applied, held.as_deref()), (0, Some(b.as_str())));
        assert_eq!(stored(held).unwrap_err().status, 409);
        assert_eq!(redis::cmd("LLEN").arg(du.key("ledger")).query::<i64>(&mut con).unwrap(), 0);
        // B commits; then A's late commit and release leave B's result alone, and A gets B's result as a replay
        assert_eq!(du.commit(&key, &b, &rec(seq_b), &json!({"n": "b"}), Some(&json!({"alert_id": "L1"}))).unwrap().0, 1);
        let (applied, held) = du.commit(&key, &a, &rec(seq_a), &json!({"n": "a"}), None).unwrap();
        assert_eq!(applied, 0);
        assert_eq!(stored(held).unwrap(), (rec(seq_b), true));
        du.release(&key, &a);
        assert_eq!(get(&mut con, &key).map(|v| serde_json::from_str::<Value>(&v).unwrap()), Some(rec(seq_b)));
        assert_eq!(redis::cmd("LLEN").arg(du.key("ledger")).query::<i64>(&mut con).unwrap(), 1);
        assert_eq!(redis::cmd("LLEN").arg(du.key("feed")).query::<i64>(&mut con).unwrap(), 1);
        // a claim that expired with no retry: A's commit writes nothing (a 503: nothing committed)
        let key2 = du.key("ev:e2");
        let (_, c) = du.claim(&key2).unwrap().unwrap();
        redis::cmd("DEL").arg(&key2).query::<()>(&mut con).unwrap();
        let (applied, held) = du.commit(&key2, &c, &rec(9), &json!({}), None).unwrap();
        assert_eq!((applied, &held), (0, &None));
        assert_eq!(stored(held).unwrap_err().status, 503);
        assert_eq!(get(&mut con, &key2), None);
    }

    /// K payers paying one payee at once: with the payee's stripe held too, each scoring reads the payee's state after
    /// the previous one wrote it, so the payee's in-count features are 0..K, as in serial scoring.
    #[test]
    fn concurrent_payers_into_one_payee_see_each_others_writes() {
        let Some(r) = server() else { return };
        let du = Arc::new(Durable::new(redis::Client::open(r.1.as_str()).unwrap(), "p:", false));
        const K: usize = 24;
        let barrier = Arc::new(std::sync::Barrier::new(K));
        let threads: Vec<_> = (0..K).map(|i| {
            let (du, barrier) = (du.clone(), barrier.clone());
            std::thread::spawn(move || {
                let p = rusetect::payment::Payment {
                    from_bank: "070".into(), from_account: format!("KP{i}"), to_bank: "011".into(), to_account: "ONEPAYEE".into(),
                    amount_paid: 100.0, payment_currency: "US Dollar".into(), receiving_currency: "US Dollar".into(),
                    payment_format: "ACH".into(), tmin: 27_000_000, eid: Some(i as i64 + 1),
                };
                barrier.wait();
                let _accounts = du.account_stripes(&p);
                du.run(true, |st| {
                    let (f, w) = st.features_read(&p)?;
                    w.query::<i64>(&mut st.con)?;
                    Ok((f.0[rusetect::engine::fx::D_IN_N], f.0[rusetect::engine::fx::D_FANIN_24H]))
                }).unwrap()
            })
        }).collect();
        let mut seen: Vec<(f64, f64)> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        seen.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let serial: Vec<(f64, f64)> = (0..K).map(|n| (n as f64, n as f64 + 1.0)).collect();
        assert_eq!(seen, serial, "each payment sees the payees in_n and fan-in after the previous write");
    }
}

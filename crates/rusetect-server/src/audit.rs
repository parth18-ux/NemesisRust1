//! The stored audit log (docs/live.md): one log in Redis that every server process adds to and reads from.
//!
//! Each process run writes its own hash chain (`ReviewDesk::chain` is inside every hash). An entry joins the desk's log
//! under the state lock, and the part of that log the store does not hold yet (`ReviewDesk::saved`) is the outbox:
//! [`save`] writes it before a response goes out, [`sweep`] covers clients that left and work outside a request, and
//! [`save_all`] a normal stop. When the store is down the entries wait in the outbox for the sweep. Of the stored entries
//! only the newest stay in memory (`review::TAIL`). Memory mode and the demo store nothing and read the desk's own log.
//!
//! Keys: `audit:log` (place -> entry), `audit:n` (the last place), `audit:by` ("field:id" -> places, for the INDEXED
//! fields), `audit:heads` (chain -> its last entry's seq and hash and the chain's number, signed). Nothing is trimmed.
use crate::live::{store_err, Durable, STORE_LIMIT};
use crate::{ApiError, AppRef, AppState, Shared};
use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use rusetect::review::{entry_ok, hash_ok, names, INDEXED};
use rusetect::security::Signer;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Entries written or read per round trip.
const BATCH: usize = 500;
/// Round trips one GET /v2/audit spends on entries it has not checked, and on checking older ones again.
/// shortcut: a log that grows by more than AGAIN batches between two reads is not checked again to its end until a restart; when that happens, check on a schedule.
const CATCH_UP: usize = 100;
const AGAIN: usize = 4;
/// While the stored log is bad, GET /v2/audit reads it again this often at most, and answers `false` from memory otherwise.
const RECHECK: Duration = Duration::from_secs(60);
/// How often the outbox is looked at outside requests: a client that left, work without a request, a store that was down.
const SWEEP: Duration = Duration::from_secs(1);

/// Lua: the ids an entry is indexed by ("field:id" for the INDEXED fields), and its chain.
const IDS: &str = r#"
local function ids(v)
  local ok, e = pcall(cjson.decode, v)
  local out = {}
  if ok and type(e) == 'table' then
    for _, f in ipairs({FIELDS}) do
      if type(e[f]) == 'string' then out[#out + 1] = f .. ':' .. e[f] end
    end
  end
  return out, ok and type(e) == 'table' and type(e.chain) == 'string' and e.chain
end
"#;

/// KEYS log n by heads; ARGV: chain, its head, the number the head gives the chain, seq of the first entry, the entries.
/// {0, number, ''} when a new chain must take another number (nothing written), else {1, seq of the chain's last stored entry, its
/// head}. A head whose hash is not that of the entry it names is someone else's: nothing is written, and [`head_seq`] refuses it.
/// Entries already stored are skipped, so a repeat after a lost reply adds nothing; after a gap (the store lost entries)
/// nothing is written and the caller goes on from the seq returned. Reads come first: a key of the wrong type fails before
/// any write. A lost audit:n never makes a new entry take the place of an old one.
const ADD: &str = r#"
local n = math.max(tonumber(redis.call('GET', KEYS[2]) or 0), redis.call('HLEN', KEYS[1]))
local chains = redis.call('HLEN', KEYS[4])
redis.call('HLEN', KEYS[3])
local head = redis.call('HGET', KEYS[4], ARGV[1])
if not head and tonumber(ARGV[3]) ~= chains + 1 then return {0, chains + 1, ''} end
local h = head and cjson.decode(head) or {seq = 0}
local have, first = h.seq, tonumber(ARGV[4])
local last = first + #ARGV - 5
if first > have + 1 or last <= have then return {1, have, head or ''} end
if head and h.hash ~= (have < first and cjson.decode(ARGV[5]).prev or cjson.decode(ARGV[5 + have - first]).hash) then return {1, have, head} end
for i = 5 + have + 1 - first, #ARGV do
  n = n + 1
  redis.call('HSET', KEYS[1], n, ARGV[i])
  for _, id in ipairs(ids(ARGV[i])) do
    local at = redis.call('HGET', KEYS[3], id)
    redis.call('HSET', KEYS[3], id, at and at .. ',' .. n or n)
  end
end
redis.call('SET', KEYS[2], n)
redis.call('HSET', KEYS[4], ARGV[1], ARGV[2])
return {1, last, ARGV[2]}
"#;

/// KEYS as ADD; ARGV: place to read after, how many, this process's chain, chains whose head is wanted. In one step: the
/// last place, the number of entries and of heads, whether the index names every entry read, this chain's head, the
/// entries, and, when they reach the last place, the heads of the wanted chains and of the entries' chains.
const READ: &str = r#"
local n, out, wanted, indexed = redis.call('GET', KEYS[2]) or '0', {}, {}, 1
for i = 4, #ARGV do wanted[ARGV[i]] = 1 end
for p = ARGV[1] + 1, math.min(ARGV[1] + ARGV[2], tonumber(n) or 0) do
  local v = redis.call('HGET', KEYS[1], p) or ''
  out[#out + 1] = v
  local by, chain = ids(v)
  if chain then wanted[chain] = 1 end
  for _, id in ipairs(by) do
    if not string.find(',' .. (redis.call('HGET', KEYS[3], id) or '') .. ',', ',' .. p .. ',', 1, true) then indexed = 0 end
  end
end
local heads = {}
if ARGV[1] + ARGV[2] >= tonumber(n) then
  for c in pairs(wanted) do heads[#heads + 1] = redis.call('HGET', KEYS[4], c) or '' end
end
return {tonumber(n) or 0, redis.call('HLEN', KEYS[1]), redis.call('HLEN', KEYS[4]), indexed, redis.call('HGET', KEYS[4], ARGV[3]) or '', out, heads}
"#;

type Reply = (u64, u64, usize, u8, String, Vec<String>, Vec<String>);

/// KEYS as ADD; ARGV: this process's chain, then the ids to find. This chain's head, the places and the entries, in the
/// order stored.
const FIND: &str = r#"
local seen, places, out = {}, {}, {}
for i = 2, #ARGV do
  for p in string.gmatch(redis.call('HGET', KEYS[3], ARGV[i]) or '', '%d+') do
    if not seen[p] then seen[p] = 1 places[#places + 1] = tonumber(p) end
  end
end
table.sort(places)
for i, p in ipairs(places) do out[i] = redis.call('HGET', KEYS[1], p) or '' end
return {redis.call('HGET', KEYS[4], ARGV[1]) or '', places, out}
"#;

/// The part of [`Durable`] that belongs to the audit log.
#[derive(Default)]
pub(crate) struct Store {
    /// held while the outbox is written, so entries are stored in order: the number this process's chain has or asks for (0: not known yet)
    number: Mutex<u64>,
    /// the last write failed
    failed: AtomicBool,
    check: Mutex<Check>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// The store the audit log is kept in; None in memory mode and in the demo, whose log is this process's own.
pub(crate) fn store(s: &AppState) -> Option<Arc<Durable>> {
    s.live.redis.clone().filter(|_| !crate::demo_declared())
}

/// Entries of this process not stored yet.
fn unsaved(s: &AppState) -> usize {
    store(s).map_or(0, |_| s.desk.total().saturating_sub(s.desk.saved))
}

/// For /api/health.
pub(crate) fn status(s: &AppState) -> Value {
    json!({"stored": store(s).is_some(), "unsaved": unsaved(s)})
}

fn script<T: redis::FromRedisValue>(d: &Durable, body: &str, args: &[&str]) -> redis::RedisResult<T> {
    let keys = ["audit:log", "audit:n", "audit:by", "audit:heads"].map(|k| d.prefixed(k));
    let ids = IDS.replace("FIELDS", &INDEXED.map(|f| format!("'{f}'")).join(", "));
    d.with_con(|c| redis::cmd("EVAL").arg(format!("{ids}{body}")).arg(keys.len()).arg(&keys[..]).arg(args).query(c))
}

/// The seq of this chain's stored head ('' when there is none: 0). None when this process did not write that head: it names
/// another hash than the entry in memory, or an entry that is no longer (or was never) there without this server's signature.
fn head_seq(s: &AppState, head: &str) -> Option<usize> {
    if head.is_empty() {
        return Some(0);
    }
    let h: Value = serde_json::from_str(head).ok()?;
    let seq = h["seq"].as_u64()? as usize;
    let ours = match s.desk.hash_of(seq) {
        Some(hash) => h["hash"] == hash,
        // an earlier head, after a failover. Without a key it cannot be told from a forged one: a new chain starts and nothing in memory is lost
        None => seq < s.desk.saved && h["chain"] == s.desk.chain && (s.signer.ephemeral || signed(&h, &s.signer)),
    };
    ours.then_some(seq)
}

/// The signature in a stored head is this server's (or an earlier key's of it).
fn signed(head: &Value, signer: &Signer) -> bool {
    let mut h = head.as_object().cloned().unwrap_or_default();
    let signature = h.shift_remove("signature");
    h.shift_remove("key_id");
    signature.as_ref().and_then(Value::as_str).is_some_and(|s| signer.check(&Value::Object(h), s))
}

/// Store the entries that were in the outbox when the call came (another caller may have done it meanwhile), in order and
/// in batches, without the state lock. A store known to be down is left to [`retry`].
fn flush(app: &Shared) {
    let (d, target) = {
        let s = lock(&app.state);
        match store(&s) {
            Some(d) if s.desk.saved < s.desk.total() => (d, s.desk.total()),
            _ => return,
        }
    };
    if d.down() {
        return;
    }
    let mut number = lock(&d.audit.number);
    // it went down while this caller waited: one timeout is enough
    if d.down() {
        return;
    }
    loop {
        let (chain, args) = {
            let s = lock(&app.state);
            if s.desk.saved >= target.min(s.desk.total()) {
                return;
            }
            let batch: Vec<&Value> = s.desk.after(s.desk.saved).iter().take(BATCH).collect();
            let last = batch[batch.len() - 1];
            let mut head = json!({"type": "audit_head", "chain": s.desk.chain, "no": *number, "seq": last["seq"], "hash": last["hash"]});
            // a key made up for this process proves nothing after it ends, so it signs no head
            if !s.signer.ephemeral {
                let sig = s.signer.sign(&head);
                head["key_id"] = sig["key_id"].clone();
                head["signature"] = sig["signature"].clone();
            }
            let mut args = vec![s.desk.chain.clone(), head.to_string(), number.to_string(), batch[0]["seq"].to_string()];
            args.extend(batch.iter().map(|e| e.to_string()));
            (s.desk.chain.clone(), args)
        };
        match script::<(u64, u64, String)>(&d, ADD, &args.iter().map(String::as_str).collect::<Vec<_>>()) {
            Ok((0, next, _)) => *number = next,
            Ok((_, _, head)) => {
                let mut s = lock(&app.state);
                if s.desk.chain == chain {
                    let Some(have) = head_seq(&s, &head) else {
                        if !d.audit.failed.swap(true, Ordering::Relaxed) {
                            eprintln!("audit log not stored, kept in memory and tried again (the head of chain {chain} in the store was changed)");
                        }
                        return;
                    };
                    let (lost, saved) = (have < s.desk.saved, s.desk.saved);
                    s.desk.stored(have);
                    if s.desk.chain != chain {
                        eprintln!("audit log: the store lost entries of this process after {have} of {saved}, and some are no longer in memory; chain {} follows {chain} and stores the rest", s.desk.chain);
                    } else if lost {
                        eprintln!("audit log: the store lost entries of this process after {have} of {saved}; storing them again");
                    }
                }
                d.audit.failed.store(false, Ordering::Relaxed);
            }
            Err(e) => {
                if !d.audit.failed.swap(true, Ordering::Relaxed) {
                    eprintln!("audit log not stored, kept in memory and tried again ({e})");
                }
                return;
            }
        }
    }
}

/// The layer around every route: what the handler appended is stored before its response goes out. The response itself
/// does not change when the store is down (/api/health counts the entries that wait), and waits STORE_LIMIT at most.
pub(crate) async fn save(State(app): State<AppRef>, req: Request, next: Next) -> Response {
    let r = next.run(req).await;
    let nothing = app.state.try_lock().is_ok_and(|s| unsaved(&s) == 0);
    if !nothing {
        let _ = tokio::time::timeout(STORE_LIMIT, tokio::task::spawn_blocking(move || flush(&app))).await;
    }
    r
}

/// The server stops: store what still waits, trying again until STORE_LIMIT.
pub async fn save_all(app: AppRef) {
    let waiting = || unsaved(&lock(&app.state));
    let _ = tokio::time::timeout(STORE_LIMIT, async {
        while waiting() > 0 {
            let a = app.clone();
            let _ = tokio::task::spawn_blocking(move || retry(&a)).await;
            if waiting() > 0 {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }).await;
    let left = waiting();
    if left > 0 {
        eprintln!("audit log: stopped with {left} entries not stored; they are lost");
    }
}

/// [`flush`] for a store that may be down: it is asked first, without the lock that requests wait for. The question is the
/// next free chain number, so a process's first entry needs one round trip like every other.
fn retry(app: &Shared) {
    let Some(d) = store(&lock(&app.state)) else { return };
    if d.down() || *lock(&d.audit.number) == 0 {
        let Ok(n) = d.with_con(|c| redis::cmd("HLEN").arg(d.prefixed("audit:heads")).query::<u64>(c)) else { return };
        let mut number = lock(&d.audit.number);
        if *number == 0 {
            *number = n + 1;
        }
    }
    flush(app);
}

/// Every SWEEP until the app is dropped, store what no response waited for. Needs a tokio runtime (without one the next
/// request stores it).
pub(crate) fn sweep(app: &AppRef) {
    let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
    let app = Arc::downgrade(app);
    rt.spawn(async move {
        while let Some(app) = app.upgrade() {
            let _ = tokio::task::spawn_blocking(move || retry(&app)).await;
            tokio::time::sleep(SWEEP).await;
        }
    });
}

/// The audit entries that name any of `ids` ((an INDEXED field, its id)), in the order stored, then this process's own
/// that are not stored yet. `own` are ids that other processes may use for something else (an alert of /v2/assess):
/// only the entries that this process wrote count, and the whole answer is then ordered by time.
pub(crate) fn entries(app: &Shared, ids: &[(&str, &str)], own: &[(&str, &str)]) -> Result<Vec<Value>, ApiError> {
    let mut out: Vec<Value> = find(app, ids)?.into_iter().filter_map(|(_, e)| e).collect();
    if !own.is_empty() {
        out.extend(find_own(app, own)?.into_iter().filter_map(|(_, e)| e).filter(|e| !names(e, ids)));
        out.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
    }
    Ok(out)
}

/// The audit entries that name any of `ids` and match their own hash, and the places of those that do not (or are gone,
/// or no longer name the id they are indexed under). Whether an entry belongs to its chain is for GET /v2/audit. `own`: as
/// in [`entries`]; a place whose entry is gone is named whoever wrote it.
pub(crate) fn checked(app: &Shared, ids: &[(&str, &str)], own: bool) -> Result<(Vec<Value>, Vec<u64>), ApiError> {
    let (mut good, mut refused) = (vec![], vec![]);
    for (place, e) in if own { find_own(app, ids)? } else { find(app, ids)? } {
        match e.filter(hash_ok) {
            Some(e) => good.push(e),
            None => refused.push(place),
        }
    }
    Ok((good, refused))
}

type Found = Vec<(u64, Option<Value>)>;

/// [`find`] without the entries that other processes wrote.
fn find_own(app: &Shared, ids: &[(&str, &str)]) -> Result<Found, ApiError> {
    let mut found = find(app, ids)?;
    let s = lock(&app.state);
    found.retain(|(_, e)| e.as_ref().is_none_or(|e| s.desk.wrote(e)));
    Ok(found)
}

/// (place, entry) for each entry indexed under one of `ids`: None when it is gone, unreadable or names none of them.
/// Place 0: an entry of this process that is not stored yet.
fn find(app: &Shared, ids: &[(&str, &str)]) -> Result<Found, ApiError> {
    let here = |entries: Vec<Value>| entries.into_iter().map(|e| (0, Some(e)));
    let (d, chain) = {
        let s = lock(&app.state);
        match store(&s) {
            Some(d) => (d, s.desk.chain.clone()),
            None => return Ok(here(s.desk.entries(ids)).collect()),
        }
    };
    let by: Vec<String> = ids.iter().map(|(k, id)| format!("{k}:{id}")).collect();
    let args: Vec<&str> = std::iter::once(chain.as_str()).chain(by.iter().map(String::as_str)).collect();
    let (head, places, found): (String, Vec<u64>, Vec<String>) = script(&d, FIND, &args).map_err(store_err)?;
    let mut out: Vec<_> = places.into_iter().zip(found.iter().map(|e| serde_json::from_str(e).ok().filter(|e| names(e, ids)))).collect();
    let s = lock(&app.state);
    let have = head_seq(&s, &head).unwrap_or(s.desk.saved) as u64;
    // a chain that started after the reading is not in it
    out.extend(here(s.desk.entries(ids).into_iter().filter(|e| e["chain"] != chain || e["seq"].as_u64() > Some(have)).collect()));
    Ok(out)
}

/// One reading of the stored log from its start: every entry follows the entry before it in its chain, the index names
/// it, and at the end the signed head of each chain is its last entry and no chain number is missing.
#[derive(Default)]
struct Pass {
    /// entries read and found good
    at: u64,
    /// chain -> (seq, hash) of its last entry read
    chains: Tips,
    /// chain -> the number its head gives it
    numbers: HashMap<String, u64>,
    /// chains read since their head was last compared
    due: BTreeSet<String>,
    /// the last place in the store, as the last step saw it
    n: u64,
}

/// chain -> (seq, hash) of its last entry read.
type Tips = HashMap<String, (u64, String)>;

/// The check of the stored log, kept between calls.
#[derive(Default)]
struct Check {
    /// entries not checked before
    new: Pass,
    /// the same entries once more from the start
    again: Pass,
    /// how far each chain was read before `new` started again: it must hold those entries still
    known: Tips,
    /// no pass has reached the end with everything good since the last one that failed
    bad: bool,
    /// while `bad`: when the log was last read
    read: Option<Instant>,
    /// entries found good by the last reading
    checked: u64,
}

impl Check {
    /// One call's part of the check, and how many entries were good. When something is wrong the whole log is read again:
    /// after a failover a running process stores its lost entries again, at new places. Only a pass that is good to the
    /// end and holds every entry seen before makes the verdict good again, so an edit, a deletion or a cut stays found.
    fn run(&mut self, d: &Durable, signer: &Signer, chain: &str) -> Result<(Seen, u64), ApiError> {
        if self.bad && self.read.is_some_and(|t| t.elapsed() < RECHECK) {
            // a reading from behind the last place: no entries, only where the log and this chain end
            let (n, _, _, _, own, _, _): Reply = script(d, READ, &["9000000000000000", "0", chain]).map_err(store_err)?;
            return Ok((Seen { good: Some(false), n, head: own }, self.checked));
        }
        let was_bad = self.bad;
        let mut seen = self.read_on(d, signer, chain)?;
        if self.bad && !was_bad {
            seen = self.read_on(d, signer, chain)?;
        }
        self.read = Some(Instant::now());
        seen.good = seen.good.or(self.bad.then_some(false));
        Ok((seen, self.checked))
    }

    fn read_on(&mut self, d: &Durable, signer: &Signer, chain: &str) -> Result<Seen, ApiError> {
        let mut seen = self.new.advance(d, signer, chain, CATCH_UP, &self.known)?;
        self.checked = self.new.at;
        if seen.good == Some(true) {
            if self.known.iter().all(|(c, (seq, _))| self.new.chains.get(c).is_some_and(|x| x.0 >= *seq)) {
                self.known.clear();
                self.bad = false;
                match self.again.advance(d, signer, chain, AGAIN, &self.known)?.good {
                    Some(true) => self.again = Pass::default(),
                    Some(false) => seen.good = Some(false),
                    None => {}
                }
            } else {
                seen.good = Some(false);
            }
        }
        if seen.good == Some(false) {
            for (c, tip) in std::mem::take(&mut self.new).chains {
                if self.known.get(&c).is_none_or(|k| k.0 < tip.0) {
                    self.known.insert(c, tip);
                }
            }
            self.again = Pass::default();
            self.bad = true;
        }
        Ok(seen)
    }
}

/// Test hook: the next GET /v2/audit reads a bad log again without waiting for [`RECHECK`].
#[doc(hidden)]
pub fn recheck_now(app: &Shared) {
    if let Some(d) = store(&lock(&app.state)) {
        lock(&d.audit.check).read = None;
    }
}

/// What one step of a [`Pass`] saw: a verdict (None: there is more to read), the last place in the store, and the
/// head of this process's chain.
struct Seen {
    good: Option<bool>,
    n: u64,
    head: String,
}

impl Pass {
    /// Read up to `batches` batches. A bad entry stops the pass in front of it, so it is found again next time.
    fn advance(&mut self, d: &Durable, signer: &Signer, chain: &str, batches: usize, known: &Tips) -> Result<Seen, ApiError> {
        let mut seen = self.step(d, signer, chain, known)?;
        for _ in 1..batches {
            if seen.good.is_some() {
                break;
            }
            seen = self.step(d, signer, chain, known)?;
        }
        Ok(seen)
    }

    fn step(&mut self, d: &Durable, signer: &Signer, chain: &str, known: &Tips) -> Result<Seen, ApiError> {
        let (at, count) = (self.at.to_string(), BATCH.to_string());
        // the heads are asked for and sent once, with the batch that is expected to be the last
        let last = self.at + BATCH as u64 >= self.n;
        let asked = last || self.due.is_empty();
        let due = self.due.iter().filter(|_| last).map(String::as_str);
        let args: Vec<&str> = [at.as_str(), &count, chain].into_iter().chain(due).collect();
        let (n, stored, chains, indexed, own, found, heads): Reply = script(d, READ, &args).map_err(store_err)?;
        self.n = n;
        let seen = |good| Ok(Seen { good, n, head: own.clone() });
        // n < at: the store holds fewer entries than this process has read
        if n < self.at || stored != n || indexed != 1 || !found.iter().all(|e| self.take(e, known)) {
            return seen(Some(false));
        }
        if self.at < n || !asked {
            return seen(None);
        }
        let good = heads.iter().all(|h| self.head_ok(h, signer)) && chains == self.chains.len()
            && self.numbers.values().copied().collect::<BTreeSet<_>>().into_iter().eq(1..=chains as u64);
        if good {
            self.due.clear();
        }
        seen(Some(good))
    }

    /// The next entry, if it follows its chain's last one and is the one `known` at the end of its chain.
    fn take(&mut self, e: &str, known: &Tips) -> bool {
        let Ok(e) = serde_json::from_str::<Value>(e) else { return false };
        let Some(chain) = e["chain"].as_str() else { return false };
        let (seq, mut hash) = self.chains.get(chain).cloned().unwrap_or_else(|| (0, "0".repeat(64)));
        if e["seq"].as_u64() != Some(seq + 1) || !entry_ok(&e, &mut hash) {
            return false;
        }
        if known.get(chain).is_some_and(|k| k.0 == seq + 1 && k.1 != hash) {
            return false;
        }
        self.at += 1;
        self.due.insert(chain.to_string());
        self.chains.insert(chain.to_string(), (seq + 1, hash));
        true
    }

    /// A stored head names its chain's last entry read, and this server's key (or an earlier one of it) signed it. A
    /// server without a key of its own cannot tell, and says so (`chain_signed`).
    fn head_ok(&mut self, head: &str, signer: &Signer) -> bool {
        let Ok(h) = serde_json::from_str::<Value>(head) else { return false };
        let (Some(chain), Some(no)) = (h["chain"].as_str(), h["no"].as_u64()) else { return false };
        self.numbers.insert(chain.to_string(), no);
        self.chains.get(chain).is_some_and(|(seq, hash)| h["seq"] == *seq && h["hash"] == *hash)
            && (signer.ephemeral || signed(&h, signer))
    }
}

/// GET /v2/audit: the newest `limit` entries before place `before`, oldest first, over every process.
pub(crate) fn page(app: &Shared, limit: usize, before: u64) -> Result<Value, ApiError> {
    let bounds = |total: usize| {
        let end = (before.max(1) - 1).min(total as u64) as usize;
        (end.saturating_sub(limit), end)
    };
    let answer = |entries: Vec<Value>, total: usize, valid: Option<bool>, checked: u64, signed: bool| {
        let start = bounds(total).0;
        json!({"entries": entries, "total": total, "limit": limit, "next": (start > 0).then_some(start + 1),
               "chain_valid": valid, "chain_checked": checked, "chain_signed": signed})
    };
    let (d, chain, saved, signer) = {
        let mut s = lock(&app.state);
        match store(&s) {
            Some(d) => (d, s.desk.chain.clone(), s.desk.saved, s.signer.clone()),
            None => {
                let (total, valid) = (s.desk.log.len(), s.desk.verify_new());
                let (start, end) = bounds(total);
                return Ok(answer(s.desk.log[start..end].to_vec(), total, Some(valid), total as u64, false));
            }
        }
    };
    let (mut seen, checked) = lock(&d.audit.check).run(&d, &signer, &chain)?;
    // the stored entries, then this process's own that are not stored yet
    // shortcut: more than review::TAIL entries stored since `seen` would be missing here; take `seen` again if a process ever writes so fast
    let rest: Vec<Value> = {
        let s = lock(&app.state);
        let have = if s.desk.chain == chain { head_seq(&s, &seen.head) } else { Some(0) };
        // the store no longer holds an entry of this process that it confirmed, or holds a head that is not of this process
        if have.is_none_or(|h| h < saved) {
            seen.good = Some(false);
        }
        s.desk.after(have.unwrap_or(s.desk.saved)).to_vec()
    };
    let total = seen.n as usize + rest.len();
    let (start, end) = bounds(total);
    let places: Vec<usize> = (start + 1..=end.min(seen.n as usize)).collect();
    let mut entries: Vec<Value> = vec![];
    if !places.is_empty() {
        let k = d.prefixed("audit:log");
        let found: Vec<Option<String>> = d.with_con(|c| redis::cmd("HMGET").arg(&k).arg(&places).query(c)).map_err(store_err)?;
        entries.extend(found.into_iter().flatten().filter_map(|e| serde_json::from_str(&e).ok()));
    }
    entries.extend(rest.into_iter().skip(start.saturating_sub(seen.n as usize)).take(end.saturating_sub(start.max(seen.n as usize))));
    Ok(answer(entries, total, seen.good, checked, !signer.ephemeral))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// More entries than one step reads: no verdict until the last one is checked, and none of them is checked twice.
    #[test]
    fn a_pass_gives_a_verdict_only_after_the_last_entry() {
        let Some(r) = crate::live::tests::server() else { return };
        let d = crate::live::Live::redis(&r.1, "ps:").unwrap().redis.unwrap();
        let mut desk = rusetect::review::ReviewDesk::new();
        for i in 0..BATCH + 1 {
            desk.append(json!({"type": "note", "i": i}));
        }
        let last = desk.log.last().unwrap();
        let head = json!({"type": "audit_head", "chain": desk.chain, "no": 1, "seq": last["seq"], "hash": last["hash"]}).to_string();
        let entries: Vec<String> = desk.log.iter().map(Value::to_string).collect();
        let add = |number: &str| {
            let args: Vec<&str> = [desk.chain.as_str(), &head, number, "1"].into_iter().chain(entries.iter().map(String::as_str)).collect();
            script::<(u64, u64, String)>(&d, ADD, &args).map(|r| (r.0, r.1)).unwrap()
        };
        assert_eq!((add("7"), add("1"), add("1")), ((0, 1), (1, BATCH as u64 + 1), (1, BATCH as u64 + 1)), "a wrong number is refused, a repeat adds nothing");
        let (mut p, signer, known) = (Pass::default(), Signer::from_env(), Tips::new());
        let seen = p.advance(&d, &signer, &desk.chain, 1, &known).unwrap();
        assert_eq!((seen.good, seen.n, p.at), (None, BATCH as u64 + 1, BATCH as u64));
        let seen = p.advance(&d, &signer, &desk.chain, CATCH_UP, &known).unwrap();
        assert_eq!((seen.good, p.at, seen.head), (Some(true), BATCH as u64 + 1, head.clone()));
        // the heads are sent with the last entries only, and every chain read on the way is compared then
        let read = |after: &str| script::<Reply>(&d, READ, &[after, &BATCH.to_string(), "", &desk.chain]).unwrap().6.len();
        assert_eq!((read("0"), read(&BATCH.to_string())), (0, 1));
        let mut other = rusetect::review::ReviewDesk::new();
        let e = other.append(json!({"type": "note"}));
        let args = [&other.chain, &json!({"chain": other.chain, "no": 2, "seq": 1, "hash": "of another entry"}).to_string(), "2", "1", &e.to_string()].map(String::from);
        for i in 0..BATCH + 1 {
            desk.append(json!({"type": "note", "i": i}));
        }
        script::<(u64, u64, String)>(&d, ADD, &args.each_ref().map(String::as_str)).unwrap();
        let last = desk.log.last().unwrap();
        let head = json!({"type": "audit_head", "chain": desk.chain, "no": 1, "seq": last["seq"], "hash": last["hash"]}).to_string();
        let more: Vec<String> = desk.log[BATCH + 1..].iter().map(Value::to_string).collect();
        let first = (BATCH + 2).to_string();
        let args: Vec<&str> = [desk.chain.as_str(), &head, "1", &first].into_iter().chain(more.iter().map(String::as_str)).collect();
        script::<(u64, u64, String)>(&d, ADD, &args).unwrap();
        let seen = p.advance(&d, &signer, &desk.chain, CATCH_UP, &known).unwrap();
        assert_eq!((seen.good, p.at), (Some(false), seen.n), "a wrong head of a chain that ended batches ago");
    }
}

//! Load qualification (roadmap P-03), protocol in results/load_qualification_protocol.json: the signed Redis webhook under an
//! open loop. Every request has a planned send time and its latency counts from that time, so a slow server is not hidden.
//! `e2e_bench load` runs the protocol and writes results/load_qualification.json after every phase; `e2e_bench load b`
//! runs parts b and d again and keeps a and c of that file. `e2e_bench load memory <name>` is a short run about the memory of
//! the audit log and writes results/audit_log_memory.json (not part of the protocol). `e2e_bench load guard` is the short check for CI: it writes
//! nothing and exits with 1 when a rule fails.
use super::f1::{cpu_s, redis_used, status_kb};
use super::*;
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::Mutex;

const READER: &str = "e2e-bench-viewer-key-0123456789";
const TAG: &str = "load";
const NO_LIMIT: usize = 1_000_000_000;
/// a sender gives up on an answer after this long, as tools/pilot_sender.py does; the event is sent again later
const TIMEOUT: Duration = Duration::from_secs(15);
const RESENDERS: usize = 32;
/// status of an event that got no answer: the connection broke, or TIMEOUT passed
const NO_ANSWER: u16 = 0;
/// one answer in this many is kept, and its event sent again at the end
const SAMPLE_EVERY: usize = 500;

/// What one webhook event got. `lag`, `total` (ms) count from the planned time, `at` (s) is that time from the window's start.
struct Row {
    at: f64,
    lag: f64,
    total: f64,
    status: u16,
    seq: u64,
    alert: Option<Box<str>>,
    body: Option<Vec<u8>>,
}

struct Sample {
    at: Instant,
    /// CPU seconds used so far by server, Redis, load generator
    cpu: [f64; 3],
    server_mb: f64,
    redis_mb: f64,
}

/// What the watcher thread collects while a store is under load.
#[derive(Default)]
struct Watch {
    samples: Vec<Sample>,
    /// ledger entries seen per event number, and entries that belong to no event
    ledger: Vec<u8>,
    strangers: usize,
}

struct Rig {
    port: u16,
    con: redis::Connection,
    rows: Vec<Row>,
    watch: Arc<Mutex<Watch>>,
    /// set by the watcher when the machine runs out of memory: the load stops
    stop: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    watcher: Option<std::thread::JoinHandle<()>>,
    commit: Value,
    _server: Kill,
    redis: Kill,
    dir: std::path::PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Relaxed);
        if let Some(w) = self.watcher.take() {
            let _ = w.join();
        }
        // before its folder goes
        let _ = self.redis.0.kill();
        let _ = self.redis.0.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// Nearest rank.
fn pct(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() { 0.0 } else { sorted[((p / 100.0 * sorted.len() as f64).ceil() as usize).clamp(1, sorted.len()) - 1] }
}

fn series(mut v: Vec<f64>) -> Value {
    v.sort_by(f64::total_cmp);
    json!({"p50": r2(pct(&v, 50.0)), "p95": r2(pct(&v, 95.0)), "p99": r2(pct(&v, 99.0)), "max": r2(pct(&v, 100.0))})
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    if v.is_empty() { 0.0 } else if v.len() % 2 == 1 { v[v.len() / 2] } else { (v[v.len() / 2 - 1] + v[v.len() / 2]) / 2.0 }
}

fn mem_available_mb() -> u64 {
    std::fs::read_to_string("/proc/meminfo").unwrap_or_default().lines().find(|l| l.starts_with("MemAvailable:"))
        .and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) / 1024
}

/// Take every entry out of the ledger list and count it by event. The server keeps the newest 100,000 only, so a long run
/// must read them as it goes.
fn drain_ledger(con: &mut redis::Connection, watch: &Mutex<Watch>) {
    if redis::cmd("RENAME").arg("bench:live:ledger").arg("bench:taken").query::<()>(con).is_err() {
        return; // no entry since the last time
    }
    loop {
        let part: Vec<String> = redis::cmd("LPOP").arg("bench:taken").arg(2_000).query::<Option<_>>(con).unwrap().unwrap_or_default();
        if part.is_empty() {
            return;
        }
        let ids: Vec<Option<usize>> = part.iter().map(|e| {
            let e: Value = serde_json::from_str(e).ok()?;
            e["event_id"].as_str()?.strip_prefix(TAG)?.strip_prefix('-')?.parse().ok()
        }).collect();
        let mut w = watch.lock().unwrap();
        for id in ids {
            let Some(k) = id else { w.strangers += 1; continue };
            if w.ledger.len() <= k {
                w.ledger.resize(k + 1, 0);
            }
            w.ledger[k] = w.ledger[k].saturating_add(1);
        }
    }
}

async fn connect(port: u16) -> std::io::Result<BufReader<TcpStream>> {
    let s = TcpStream::connect(("127.0.0.1", port)).await?;
    s.set_nodelay(true)?;
    Ok(BufReader::new(s))
}

/// Send event `k` once: its status, and what a 200 said.
async fn send(port: u16, con: &mut Option<BufReader<TcpStream>>, k: usize) -> (u16, Vec<u8>, bool) {
    if con.is_none() {
        *con = connect(port).await.ok();
    }
    let Some(c) = con.as_mut() else { return (NO_ANSWER, vec![], false) };
    match tokio::time::timeout(TIMEOUT, exchange(c, &request(port, true, k, TAG))).await {
        Ok(Ok((status, replayed, body))) => (status, body, replayed),
        _ => {
            *con = None;
            (NO_ANSWER, vec![], false)
        }
    }
}

fn parsed(k: usize, status: u16, body: Vec<u8>) -> (u64, Option<Box<str>>, Option<Vec<u8>>) {
    if status != 200 {
        return (0, None, None);
    }
    let v: Value = serde_json::from_slice(&body).unwrap_or_default();
    (v["seq"].as_u64().unwrap_or(0), v["alert_id"].as_str().map(Into::into), k.is_multiple_of(SAMPLE_EVERY).then_some(body))
}

impl Rig {
    /// A fresh Redis (append only file, written to disk every second) and a fresh server with the alert index on.
    async fn start(limit: usize) -> Rig {
        let (rport, dir) = (free_port(), std::env::temp_dir().join(format!("load-bench-{}-{}", std::process::id(), chrono::Utc::now().timestamp_millis())));
        std::fs::create_dir_all(&dir).unwrap();
        let redis = Kill(Command::new("redis-server").args(["--bind", "127.0.0.1", "--port", &rport.to_string(), "--save", "",
            "--appendonly", "yes", "--appendfsync", "everysec", "--dir", dir.to_str().unwrap()]).stdout(Stdio::null()).spawn().expect("redis-server must be installed"));
        let url = format!("redis://127.0.0.1:{rport}/0");
        let mut con = None;
        for _ in 0..100 {
            con = redis::Client::open(url.as_str()).unwrap().get_connection().ok();
            if con.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let keys = json!({READER: {"analyst": "bench.viewer", "role": "viewer"}});
        let (server, port) = server_with(free_port(), Some(&url), &[("RUSETECT_ALERT_INDEX", "1".into()), ("RUSETECT_RATE_LIMIT", limit.to_string()),
            ("RUSETECT_ANALYST_KEYS", keys.to_string())]).await;
        let (sp, rp) = (server.0.id().to_string(), redis.0.id().to_string());
        let (watch, stop, done) = (Arc::new(Mutex::new(Watch::default())), Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let watcher = std::thread::spawn({
            let (watch, stop, done) = (watch.clone(), stop.clone(), done.clone());
            move || {
                let mut con = redis::Client::open(url).unwrap().get_connection().unwrap();
                for tick in 1u64.. {
                    if done.load(Ordering::Relaxed) {
                        return;
                    }
                    let s = Sample { at: Instant::now(), cpu: [cpu_s(&sp), cpu_s(&rp), cpu_s("self")], server_mb: status_kb(&sp, "VmRSS:") as f64 / 1024.0,
                                     redis_mb: redis_used(&mut con) as f64 / 1048576.0 };
                    watch.lock().unwrap().samples.push(s);
                    if mem_available_mb() < 2_000 {
                        stop.store(true, Ordering::Relaxed);
                    }
                    if tick.is_multiple_of(5) {
                        drain_ledger(&mut con, &watch);
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
        });
        let mut c = connect(port).await.unwrap();
        let (_, _, health) = exchange(&mut c, &get("/api/health")).await.unwrap();
        let commit = serde_json::from_slice::<Value>(&health).unwrap()["commit"].clone();
        Rig { port, con: con.expect("redis-server did not start"), rows: vec![], watch, stop, done, watcher: Some(watcher), commit, _server: server, redis, dir }
    }

    /// Offer events at each (rate per second, seconds) in turn, on `conns` kept connections. An event whose time has come while all
    /// connections are busy waits for one: that wait is its `lag`. Returns the first event number and the start time.
    async fn offer(&mut self, plan: &[(f64, f64)], conns: usize) -> (usize, Instant) {
        let first = self.rows.len();
        let mut times = vec![];
        let mut began = 0.0;
        for (rate, secs) in plan {
            times.extend((0..(rate * secs) as usize).map(|i| began + i as f64 / rate));
            began += secs;
        }
        let times = Arc::new(times);
        let mut open = vec![];
        for _ in 0..conns {
            open.push(connect(self.port).await.unwrap());
        }
        let t0 = tokio::time::Instant::now() + Duration::from_millis(200);
        let next = Arc::new(AtomicUsize::new(0));
        let mut tasks = vec![];
        for c in open {
            let (times, next, stop, port) = (times.clone(), next.clone(), self.stop.clone(), self.port);
            tasks.push(tokio::spawn(async move {
                let (mut con, mut out) = (Some(c), vec![]);
                while !stop.load(Ordering::Relaxed) {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(&at) = times.get(i) else { break };
                    let planned = t0 + Duration::from_secs_f64(at);
                    tokio::time::sleep_until(planned).await;
                    let lag = ms(planned.elapsed());
                    let (status, body, _) = send(port, &mut con, first + i).await;
                    let total = ms(planned.elapsed());
                    let (seq, alert, body) = parsed(first + i, status, body);
                    out.push((i, Row { at, lag, total, status, seq, alert, body }));
                }
                out
            }));
        }
        let mut rows = vec![];
        for t in tasks {
            rows.extend(t.await.unwrap());
        }
        rows.sort_by_key(|r| r.0);
        self.rows.extend(rows.into_iter().map(|r| r.1));
        (first, t0.into_std())
    }

    /// Figures of the events planned from `from` to `to` seconds after `t0`, among the rows from `first` on.
    fn window(&self, first: usize, t0: Instant, from: f64, to: f64) -> Value {
        let rows: Vec<&Row> = self.rows[first..].iter().filter(|r| r.at >= from && r.at < to).collect();
        let mut status = BTreeMap::<String, usize>::new();
        for r in &rows {
            *status.entry(if r.status == NO_ANSWER { "no_answer".into() } else { r.status.to_string() }).or_default() += 1;
        }
        let end = |r: &Row| r.at + r.total / 1000.0;
        let all = &self.rows[first..];
        let answered = all.iter().filter(|r| r.status == 200 && end(r) >= from && end(r) < to).count();
        let last = rows.iter().map(|r| end(r)).fold(to, f64::max);
        let w = self.watch.lock().unwrap();
        let (a, b) = (t0 + Duration::from_secs_f64(from), t0 + Duration::from_secs_f64(to));
        let s: Vec<&Sample> = w.samples.iter().filter(|s| s.at >= a && s.at <= b).collect();
        let cpu = |i: usize| match (s.first(), s.last()) {
            (Some(x), Some(y)) if y.at > x.at => r2((y.cpu[i] - x.cpu[i]) / (y.at - x.at).as_secs_f64()),
            _ => 0.0,
        };
        json!({"offered_per_s": r2(rows.len() as f64 / (to - from)), "answered_200_per_s": r2(answered as f64 / (to - from)), "events": rows.len(), "status": status,
               "latency_ms": series(rows.iter().filter(|r| r.status == 200).map(|r| r.total).collect()),
               "queue_lag_ms": series(rows.iter().map(|r| r.lag).collect()),
               "unanswered_at_end": all.iter().filter(|r| r.at < to && end(r) > to).count(), "drain_s": r2(last - to),
               "cpu_cores": {"server": cpu(0), "redis": cpu(1), "load_generator": cpu(2)},
               "server_rss_mb": r2(s.iter().map(|s| s.server_mb).fold(0.0, f64::max)), "redis_used_memory_mb": r2(s.iter().map(|s| s.redis_mb).fold(0.0, f64::max))})
    }

    /// Send every event again that was refused or got no answer, until it is answered 200 (at most a minute each), as a sender must.
    /// Returns how many there were.
    async fn resend(&mut self) -> usize {
        let todo: Arc<Vec<usize>> = Arc::new(self.rows.iter().enumerate().filter(|(_, r)| r.status != 200).map(|(k, _)| k).collect());
        let (next, port) = (Arc::new(AtomicUsize::new(0)), self.port);
        let mut tasks = vec![];
        for _ in 0..RESENDERS {
            let (todo, next) = (todo.clone(), next.clone());
            tasks.push(tokio::spawn(async move {
                let (mut con, mut out) = (None, vec![]);
                while let Some(&k) = todo.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let began = Instant::now();
                    loop {
                        let (status, body, _) = send(port, &mut con, k).await;
                        // an answer such as 422 stays the same however often the event is sent
                        if ![NO_ANSWER, 409, 429, 503].contains(&status) || began.elapsed() > Duration::from_secs(60) {
                            out.push((k, status, parsed(k, status, body)));
                            break;
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                }
                out
            }));
        }
        for t in tasks {
            for (k, status, (seq, alert, body)) in t.await.unwrap() {
                let r = &mut self.rows[k];
                (r.status, r.seq, r.alert, r.body) = (status, seq, alert, body);
            }
        }
        todo.len()
    }

    /// The correctness gate, after `resend`: everything sent is in the store once, and a replay changes nothing.
    async fn gate(&mut self) -> Value {
        let resent = self.resend().await;
        let n = self.rows.len();
        self.done.store(true, Ordering::Relaxed);
        self.watcher.take().unwrap().join().unwrap();
        drain_ledger(&mut self.con, &self.watch);
        let (once, total, strangers) = {
            let w = self.watch.lock().unwrap();
            (w.ledger.iter().filter(|&&c| c == 1).count(), w.ledger.iter().map(|&c| c as usize).sum::<usize>(), w.strangers)
        };
        let mut other_result = 0;
        for (i, part) in self.rows.chunks(2_000).enumerate() {
            let keys: Vec<String> = (0..part.len()).map(|j| format!("bench:live:ev:{TAG}-{}", i * 2_000 + j)).collect();
            let got: Vec<Option<String>> = redis::cmd("MGET").arg(keys).query(&mut self.con).unwrap();
            other_result += part.iter().zip(got).filter(|(r, v)| {
                let v: Value = v.as_deref().and_then(|v| serde_json::from_str(v).ok()).unwrap_or_default();
                r.status != 200 || v["seq"].as_u64() != Some(r.seq) || v["alert_id"].as_str() != r.alert.as_deref()
            }).count();
        }
        let numbers: HashSet<u64> = self.rows.iter().map(|r| r.seq).collect();
        let answered: HashSet<&str> = self.rows.iter().filter_map(|r| r.alert.as_deref()).collect();
        let stored: Vec<String> = redis::cmd("HKEYS").arg("bench:live:alerts").query(&mut self.con).unwrap();
        let alerts_match = stored.len() == answered.len() && stored.iter().all(|a| answered.contains(a.as_str()));
        let accounts: Vec<String> = redis::cmd("KEYS").arg("bench:a:*").query(&mut self.con).unwrap();
        let scored: usize = accounts.iter().map(|a| redis::cmd("HGET").arg(a).arg("out_n").query::<Option<usize>>(&mut self.con).unwrap().unwrap_or(0)).sum();
        // replays: the same answer, and nothing written
        let samples: Vec<(usize, &Vec<u8>)> = self.rows.iter().enumerate().filter_map(|(k, r)| r.body.as_ref().map(|b| (k, b))).collect();
        let (mut con, mut not_identical) = (None, 0);
        for (k, body) in &samples {
            let mut got = send(self.port, &mut con, *k).await;
            while got.0 == 429 {
                tokio::time::sleep(Duration::from_secs(1)).await;
                got = send(self.port, &mut con, *k).await;
            }
            not_identical += (got.0 != 200 || !got.2 || &got.1 != *body) as usize;
        }
        let ledger_after: usize = redis::cmd("LLEN").arg("bench:live:ledger").query(&mut self.con).unwrap();
        let green = n > 0 && once == n && total == n && strangers == 0 && other_result == 0 && numbers.len() == n && alerts_match && scored == n
            && !samples.is_empty() && not_identical == 0 && ledger_after == 0;
        json!({"green": green, "events_sent": n, "sent_again_after_a_refusal_or_no_answer": resent, "in_ledger_once": once, "ledger_entries": total + strangers,
               "stored_result_missing_or_different": other_result, "different_sequence_numbers": numbers.len(), "payments_in_account_history": scored,
               "alerts_answered": answered.len(), "alerts_stored": stored.len(), "alert_ids_match": alerts_match,
               "replays_sent": samples.len(), "replays_not_identical": not_identical, "ledger_entries_written_by_replays": ledger_after})
    }
}

fn get(path: &str) -> Vec<u8> {
    format!("GET {path} HTTP/1.1\r\nhost: 127.0.0.1\r\nx-analyst-key: {READER}\r\n\r\n").into_bytes()
}

fn f(v: &Value, p: &str) -> f64 {
    v.pointer(p).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

fn only_200(w: &Value) -> bool {
    w["status"].as_object().is_some_and(|s| s.keys().all(|k| k == "200"))
}

/// The server keeps up with this rate.
fn holds(w: &Value) -> bool {
    only_200(w) && f(w, "/answered_200_per_s") >= 0.99 * f(w, "/offered_per_s") && f(w, "/drain_s") < 1.0
}

/// a. Rising rates on one fresh store, until two in a row do not hold.
async fn ramp(rep: usize) -> Value {
    const CONNS: usize = 256;
    let mut rig = Rig::start(NO_LIMIT).await;
    rig.offer(&[(200.0, 5.0)], CONNS).await; // warm-up
    let (mut levels, mut missed) = (vec![], 0);
    for step in 1..=20 {
        let rate = 500.0 * step as f64;
        let (first, t0) = rig.offer(&[(rate, 15.0)], CONNS).await;
        let mut w = rig.window(first, t0, 0.0, 15.0);
        w["holds"] = json!(holds(&w));
        eprintln!("a rep {rep} {rate}/s: {} ok/s p99 {} ms, holds {}", w["answered_200_per_s"], w["latency_ms"]["p99"], w["holds"]);
        missed = if holds(&w) { 0 } else { missed + 1 };
        levels.push(w);
        if missed == 2 {
            break;
        }
    }
    let up_to = |ok: &dyn Fn(&Value) -> bool| levels.iter().take_while(|w| ok(w)).last().map_or(0.0, |w| f(w, "/offered_per_s"));
    let (capacity, quick) = (up_to(&holds), up_to(&|w| holds(w) && f(w, "/latency_ms/p99") < 50.0));
    json!({"capacity_per_s": capacity, "capacity_with_p99_under_50_ms_per_s": quick, "server_commit": rig.commit, "levels": levels, "gate": rig.gate().await})
}

/// c. A step above capacity between two calm parts, all at planned times.
async fn overload(capacity: f64, limit: usize, conns: usize) -> Value {
    const STEPS: [(&str, f64, f64); 3] = [("before", 0.5, 30.0), ("overload", 1.5, 20.0), ("after", 0.5, 90.0)];
    let mut rig = Rig::start(limit).await;
    rig.offer(&[(200.0, 5.0)], 64).await;
    let plan: Vec<(f64, f64)> = STEPS.iter().map(|s| (s.1 * capacity, s.2)).collect();
    let (first, t0) = rig.offer(&plan, conns).await;
    let mut out = json!({"rate_limit_per_10_s": limit, "connections": conns});
    let mut from = 0.0;
    for (name, _, secs) in STEPS {
        out[name] = rig.window(first, t0, from, from + secs);
        from += secs;
    }
    let slices: Vec<Value> = (0..28).map(|i| rig.window(first, t0, i as f64 * 5.0, i as f64 * 5.0 + 5.0)).collect();
    let normal = f64::max(50.0, 2.0 * f(&out["before"], "/latency_ms/p95"));
    // seconds from the end of the step to the first slice from which on every slice is normal
    let bad = slices[10..].iter().rposition(|w| !only_200(w) || f(w, "/latency_ms/p95") > normal);
    out["recovered_after_s"] = match bad { None => json!(0), Some(17) => Value::Null, Some(i) => json!((i + 1) * 5) };
    out["slices_of_5_s"] = json!(slices.iter().map(|w| json!({"status": w["status"], "p95_ms": w["latency_ms"]["p95"], "unanswered_at_end": w["unanswered_at_end"], "server_rss_mb": w["server_rss_mb"]})).collect::<Vec<_>>());
    out["gate"] = rig.gate().await;
    eprintln!("c limit {limit}: overload {} recovered after {} s, gate {}", out["overload"]["status"], out["recovered_after_s"], out["gate"]["green"]);
    out
}

/// b. `rate` for `minutes`, then d. more events and the reads, on the same store.
async fn sustained(rate: f64, minutes: usize) -> (Value, Value) {
    FIRST_PAYMENT.store(1_325_376_000, Ordering::Relaxed); // 2012-01-01: room for 7 million payments before today
    let began = Instant::now();
    let mut rig = Rig::start(NO_LIMIT).await;
    rig.offer(&[(200.0, 5.0)], 64).await;
    let start_mb = redis_used(&mut rig.con) as f64 / 1048576.0;
    let (first, t0) = rig.offer(&[(rate, minutes as f64 * 60.0)], 256).await;
    let by_minute: Vec<Value> = (0..minutes).map(|m| rig.window(first, t0, m as f64 * 60.0, (m + 1) as f64 * 60.0)).collect();
    let whole = rig.window(first, t0, 0.0, minutes as f64 * 60.0);
    let mid = |p: &str, r: std::ops::Range<usize>| median(by_minute[r].iter().map(|w| f(w, p)).collect());
    let redis_at = |m: usize| f(&by_minute[m - 1], "/redis_used_memory_mb");
    let per_event = |mb: f64, events: f64| r2(mb * 1048576.0 / events);
    let half = minutes / 2;
    let b = json!({"rate_per_s": rate, "minutes": minutes, "stopped_early_for_memory": rig.stop.load(Ordering::Relaxed), "whole": whole,
        "p50_ms": {"minutes_1_to_5": mid("/latency_ms/p50", 0..5), "last_5_minutes": mid("/latency_ms/p50", minutes - 5..minutes)},
        "p99_ms": {"minutes_1_to_5": mid("/latency_ms/p99", 0..5), "last_5_minutes": mid("/latency_ms/p99", minutes - 5..minutes)},
        "server_rss_mb": {"minute_5": by_minute[4]["server_rss_mb"], "last_minute": by_minute[minutes - 1]["server_rss_mb"]},
        "redis_bytes_per_event": {"first_half": per_event(redis_at(half) - start_mb, rate * 60.0 * half as f64),
                                  "second_half": per_event(redis_at(minutes) - redis_at(half), rate * 60.0 * (minutes - half) as f64)},
        "by_minute": by_minute});
    eprintln!("b: {} {} {}", b["p99_ms"], b["server_rss_mb"], b["redis_bytes_per_event"]);

    // d. fill up, as fast as 32 senders go, until 1,000,000 alerts or 28 minutes since the start of b
    let alerts = |con: &mut redis::Connection| redis::cmd("HLEN").arg("bench:live:alerts").query::<usize>(con).unwrap();
    while alerts(&mut rig.con) < 1_000_000 && began.elapsed() < Duration::from_secs(28 * 60) && !rig.stop.load(Ordering::Relaxed) {
        rig.offer(&[(1e9, 2e-5)], 32).await;
    }
    let mut ids: Vec<String> = redis::cmd("HKEYS").arg("bench:live:alerts").query(&mut rig.con).unwrap();
    ids.sort();
    let (events, stored, port) = (rig.rows.len(), ids.len(), rig.port);
    let stopped = rig.stop.swap(false, Ordering::Relaxed);
    let read = |path: String, planned: Instant| async move {
        tokio::time::sleep_until(planned.into()).await;
        let mut c = connect(port).await.unwrap();
        let r = tokio::time::timeout(Duration::from_secs(60), exchange(&mut c, &get(&path))).await;
        let (status, bytes) = match r { Ok(Ok((s, _, b))) => (s, b.len()), _ => (NO_ANSWER, 0) };
        (path, status, ms(planned.elapsed()), bytes)
    };
    // the first list request reads the whole store into the index
    let mut cold = vec![];
    for _ in 0..5 {
        let (_, status, t, bytes) = read("/api/v2/alerts?limit=20".into(), Instant::now()).await;
        eprintln!("d first list request: {status} in {t:.0} ms");
        cold.push(json!({"status": status, "ms": r2(t), "bytes": bytes}));
        if status == 200 {
            break;
        }
    }
    // 60 s: two list requests and two alert pages a second, next to 60 events a second
    let r0 = Instant::now() + Duration::from_millis(500);
    let reads: Vec<_> = (0..240).map(|i| {
        let path = if i % 2 == 0 { "/api/v2/alerts?limit=20".to_string() } else { format!("/api/v2/alerts/{}/evidence", ids[i * stored / 240]) };
        tokio::spawn(read(path, r0 + Duration::from_millis(250 * i as u64)))
    }).collect();
    let (first, t0) = rig.offer(&[(60.0, 60.0)], 64).await;
    let mut done = vec![];
    for r in reads {
        done.push(r.await.unwrap());
    }
    let of = |list: bool| {
        let rows: Vec<_> = done.iter().filter(|r| r.0.ends_with("evidence") != list).collect();
        let mut status = BTreeMap::<String, usize>::new();
        for r in &rows {
            *status.entry(r.1.to_string()).or_default() += 1;
        }
        json!({"requests": rows.len(), "status": status, "latency_ms": series(rows.iter().map(|r| r.2).collect()), "mean_bytes": rows.iter().map(|r| r.3).sum::<usize>() / rows.len()})
    };
    let d = json!({"alerts_in_store": stored, "events_in_store": events, "one_million_alerts_reached": stored >= 1_000_000, "stopped_for_memory": stopped,
        "minutes_since_the_start_of_b": r2(began.elapsed().as_secs_f64() / 60.0), "first_list_requests": cold,
        "GET /api/v2/alerts?limit=20": of(true), "GET /api/v2/alerts/{id}/evidence": of(false), "webhook_next_to_the_reads": rig.window(first, t0, 0.0, 60.0),
        "gate_of_b_and_d": rig.gate().await});
    eprintln!("d: {stored} alerts, list {} page {}, gate {}", d["GET /api/v2/alerts?limit=20"]["latency_ms"], d["GET /api/v2/alerts/{id}/evidence"]["latency_ms"], d["gate_of_b_and_d"]["green"]);
    (b, d)
}

/// What the measurement of b says about the size of a machine. Redis drops nothing in the first 26 hours (SEEN_TTL_S), so its
/// memory after that time is events times bytes; it goes on growing after that: results expire on day 7,
/// but alerts and the audit log never do.
fn sizing(b: &Value) -> Value {
    let (rate, minutes) = (f(b, "/rate_per_s"), f(b, "/minutes"));
    let server_mb = (f(b, "/server_rss_mb/last_minute") - f(b, "/server_rss_mb/minute_5")) / ((minutes - 5.0) * 60.0 * rate);
    let bytes = f(b, "/redis_bytes_per_event/second_half");
    json!({"computed_from": "b_sustained; the last two lines assume that the growth goes on in the same way, which was not measured",
           "server_and_redis_cpu_seconds_per_1000_events": r2((f(b, "/whole/cpu_cores/server") + f(b, "/whole/cpu_cores/redis")) / rate * 1000.0),
           "redis_gb_per_million_events": r2(bytes / 1000.0), "server_mb_per_million_events": r2(server_mb * 1e6),
           "redis_gb_after_26_hours_at_this_rate": r2(bytes * rate * 26.0 * 3600.0 / 1e9), "server_gb_more_per_day_at_this_rate": r2(server_mb * rate * 86_400.0 / 1024.0)})
}

fn rule(name: &str, pass: bool, seen: Value) -> Value {
    eprintln!("{} {name}: {seen}", if pass { "PASS" } else { "FAIL" });
    json!({"rule": name, "pass": pass, "seen": seen})
}

/// The rules of the protocol, by the same names.
fn verdict(a: &[Value], b: &Value, c: &[Value; 2], d: &Value) -> Vec<Value> {
    let quick = median(a.iter().map(|r| f(r, "/capacity_with_p99_under_50_ms_per_s")).collect());
    let gates: Vec<bool> = a.iter().chain(c).map(|r| r["gate"]["green"] == true).chain([d["gate_of_b_and_d"]["green"] == true]).collect();
    let told = |r: &Value| ["before", "overload", "after"].iter().all(|p| r[p]["status"].as_object().is_some_and(|s| s.keys().all(|k| ["200", "429", "503"].contains(&k.as_str()))));
    let refused = |r: &Value| r["overload"]["status"]["429"].as_u64().unwrap_or(0);
    let back = |r: &Value| r["recovered_after_s"].as_u64().is_some_and(|s| s <= 45);
    let (list, page) = (&d["GET /api/v2/alerts?limit=20"], &d["GET /api/v2/alerts/{id}/evidence"]);
    let seconds = |r: &Value| only_200(r) && f(r, "/latency_ms/p95") < 1000.0;
    let growth = |k: &str, x: &str, y: &str, most: f64| f(&b[k], y) <= most * f(&b[k], x);
    vec![
        rule("gate", gates.iter().all(|g| *g), json!(gates)),
        rule("a_capacity", quick >= 3000.0, json!({"median_per_s": quick})),
        rule("b_keeps_up", b["stopped_early_for_memory"] == false && holds(&b["whole"]), json!({"status": b["whole"]["status"], "answered_200_per_s": b["whole"]["answered_200_per_s"]})),
        rule("b_latency_stable", growth("p99_ms", "/minutes_1_to_5", "/last_5_minutes", 1.5), b["p99_ms"].clone()),
        rule("b_server_memory_stable", growth("server_rss_mb", "/minute_5", "/last_minute", 1.1), b["server_rss_mb"].clone()),
        rule("b_redis_memory_per_event_stable", growth("redis_bytes_per_event", "/first_half", "/second_half", 1.2), b["redis_bytes_per_event"].clone()),
        rule("c_refusals_are_told", c.iter().all(told) && refused(&c[0]) > 0, json!([c[0]["overload"]["status"], c[1]["overload"]["status"]])),
        rule("c_recovers", c.iter().all(back), json!([c[0]["recovered_after_s"], c[1]["recovered_after_s"]])),
        rule("d_first_list", d["first_list_requests"][0]["status"] == 200, d["first_list_requests"].clone()),
        rule("d_reads", seconds(list) && seconds(page), json!({"list_p95_ms": list["latency_ms"]["p95"], "page_p95_ms": page["latency_ms"]["p95"]})),
        rule("d_webhook_next_to_reads", only_200(&d["webhook_next_to_the_reads"]), d["webhook_next_to_the_reads"]["status"].clone()),
    ]
}

/// 100 events a second for 10 s against a limit that lets 500 through: some are refused, and after the resend all are stored once.
/// This is also the speed floor: a server slower than about 50 events a second never reaches its limit, so nothing gets a 429.
async fn guard() -> bool {
    let mut rig = Rig::start(500).await;
    let (first, t0) = rig.offer(&[(100.0, 10.0)], 64).await;
    let w = rig.window(first, t0, 0.0, 10.0);
    let status = |k: &str| w["status"][k].as_u64().unwrap_or(0);
    let gate = rig.gate().await;
    [rule("every event is answered 200 or 429, and 429 is used", status("200") + status("429") == 1_000 && status("429") > 0, w["status"].clone()),
     rule("everything sent is stored once, replays are identical", gate["green"] == true, gate)].iter().all(|r| r["pass"] == true)
}

/// G-25: what the server's memory grows by at a steady rate, next to what the audit entries stored in that time take in a
/// `ReviewDesk` that keeps them all. `name` is the run's key in the result file: before or after the fix.
async fn memory(name: &str) {
    const RATE: f64 = 1_700.0;
    const MINUTES: usize = 5;
    /// by then the desk holds its most alerts, so they grow no more
    const FROM: usize = 2;
    let mut rig = Rig::start(NO_LIMIT).await;
    rig.offer(&[(200.0, 5.0)], 64).await;
    let mut by_minute = vec![];
    for minute in 1..=MINUTES {
        let (first, t0) = rig.offer(&[(RATE, 60.0)], 256).await;
        let w = rig.window(first, t0, 0.0, 60.0);
        let entries: usize = redis::cmd("HLEN").arg("bench:audit:log").query(&mut rig.con).unwrap();
        eprintln!("{name} minute {minute}: {} MB, {entries} audit entries", w["server_rss_mb"]);
        by_minute.push(json!({"minute": minute, "server_rss_mb": w["server_rss_mb"], "audit_entries_stored": entries, "status": w["status"], "latency_ms": w["latency_ms"]}));
    }
    let stored: Vec<String> = redis::cmd("HVALS").arg("bench:audit:log").query(&mut rig.con).unwrap();
    let gate = rig.gate().await;
    let own_mb = || status_kb("self", "VmRSS:") as f64 / 1024.0;
    let (mut desk, empty) = (rusetect::review::ReviewDesk::new(), own_mb());
    for e in &stored {
        desk.append(serde_json::from_str(e).unwrap());
    }
    let per_entry = (own_mb() - empty) * 1048576.0 / stored.len() as f64;
    let of = |k: &str| f(&by_minute[MINUTES - 1], k) - f(&by_minute[FROM - 1], k);
    let (grown, entries) = (of("/server_rss_mb"), of("/audit_entries_stored"));
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../results/audit_log_memory.json");
    let mut out: Value = std::fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
    out["what"] = json!("Memory of the server and of its audit log at a steady rate (G-25). A short run on one machine, not the protocol of P-03 and no answer to its rule b_server_memory_stable");
    out["generated_by"] = json!("crates/rusetect-server/examples/e2e_bench/load.rs (e2e_bench load memory <name>)");
    out[name] = json!({"finished_at": chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(), "machine": machine(),
        "server_binary_sha256": cmd_out("sha256sum", &[server_bin().to_str().unwrap()]).and_then(|s| s.split_whitespace().next().map(String::from)),
        "rate_per_s": RATE, "by_minute": by_minute, "gate": gate, "growth_from_minute": FROM, "growth_to_minute": MINUTES,
        "server_rss_grew_mb": r2(grown), "audit_entries_added": entries, "bytes_per_audit_entry_in_a_desk_that_keeps_all": r2(per_entry),
        "mb_these_entries_take_in_such_a_desk": r2(per_entry * entries / 1048576.0)});
    std::fs::write(&path, serde_json::to_string_pretty(&out).unwrap() + "\n").unwrap();
    eprintln!("{name}: grew {grown:.1} MB, {entries} entries of {per_entry:.0} bytes");
}

/// The server binary next to this example's directory.
fn server_bin() -> std::path::PathBuf {
    std::env::current_exe().unwrap().parent().unwrap().parent().unwrap().join("rusetect-server")
}

pub async fn main(arg: Option<&str>) {
    if arg == Some("memory") {
        return memory(&std::env::args().nth(3).expect("load memory <name>")).await;
    }
    if arg == Some("guard") {
        let ok = guard().await;
        std::process::exit(!ok as i32);
    }
    assert!(arg.is_none() || arg == Some("b"), "load [b|guard|memory <name>]");
    let results = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../results");
    let sha = |p: &std::path::Path| cmd_out("sha256sum", &[p.to_str().unwrap()]).and_then(|s| s.split_whitespace().next().map(String::from));
    let bin = server_bin();
    let protocol = results.join("load_qualification_protocol.json");
    assert!(protocol.exists(), "write the protocol first");
    let mut out = json!({"what": "Load qualification of the signed Redis webhook on one machine (roadmap P-03), protocol in results/load_qualification_protocol.json",
        "generated_by": "crates/rusetect-server/examples/e2e_bench/load.rs (e2e_bench load)", "protocol_sha256": sha(&protocol),
        "started_at": chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(), "git_head": cmd_out("git", &["describe", "--always", "--dirty"]), "server_binary_sha256": sha(&bin),
        "scope": "One machine: load generator, server and Redis share 4 CPUs. Loopback, no TLS, one server instance. Not the Vercel deployment, not a 24 h soak, not a production capacity figure.",
        "machine": machine(), "rusetect_live_pool": std::env::var("RUSETECT_LIVE_POOL").ok()});
    let save = |out: &Value| std::fs::write(results.join("load_qualification.json"), serde_json::to_string_pretty(out).unwrap() + "\n").unwrap();
    if arg == Some("b") {
        let old: Value = serde_json::from_str(&std::fs::read_to_string(results.join("load_qualification.json")).expect("run `e2e_bench load` first")).unwrap();
        assert!(["protocol_sha256", "server_binary_sha256"].iter().all(|k| old[k] == out[k]), "a and c belong to another protocol or server");
        out = old;
        out["b_and_d_started_at"] = json!(chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string());
    } else {
        let mut a = vec![];
        for rep in 1..=3 {
            a.push(ramp(rep).await);
            out["a_open_loop"] = json!({"repetitions": a});
            save(&out);
        }
        let capacity = median(a.iter().map(|r| f(r, "/capacity_per_s")).collect());
        out["a_open_loop"]["capacity_per_s"] = json!(capacity);
        out["server_commit"] = a[0]["server_commit"].clone();
        assert!(capacity > 0.0, "the lowest rate does not hold");
        out["c_overload"] = json!({"with_the_rate_limit": overload(capacity, 10 * capacity as usize, 256).await,
                                   "without_a_rate_limit": overload(capacity, NO_LIMIT, 4_000).await});
        save(&out);
    }
    let a = out["a_open_loop"]["repetitions"].as_array().unwrap().clone();
    let c = [out["c_overload"]["with_the_rate_limit"].clone(), out["c_overload"]["without_a_rate_limit"].clone()];
    let capacity = f(&out, "/a_open_loop/capacity_per_s");
    let (b, d) = sustained((capacity / 200.0).floor() * 100.0, 20).await;
    (out["b_sustained"], out["d_reads"]) = (b.clone(), d.clone());
    out["sizing"] = sizing(&b);
    let rules = verdict(&a, &b, &c, &d);
    out["pass"] = json!(rules.iter().all(|r| r["pass"] == true));
    out["rules"] = json!(rules);
    out["finished_at"] = json!(chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string());
    save(&out);
}

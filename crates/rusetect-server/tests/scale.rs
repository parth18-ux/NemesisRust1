//! Redis backed state equals the in memory engine; partitioned workers score every payment once
//! (port of tests/test_scale.py). Skipped when redis-server is not installed.
use rusetect::payment::{read_demo_rows, Payment};
use rusetect::{paths, Engine};
use rusetect_server::scale::{producer::publish, redis_state::RedisState, worker::run};
use std::process::{Child, Command, Stdio};

struct Redis {
    child: Child,
    url: String,
}

impl Drop for Redis {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

fn start() -> Option<Redis> {
    let which = Command::new("sh").arg("-c").arg("command -v redis-server").output().ok()?;
    if !which.status.success() {
        eprintln!("redis-server not installed: skipping");
        return None;
    }
    let port = std::net::TcpListener::bind("127.0.0.1:0").ok()?.local_addr().ok()?.port();
    let child = Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"])
        .stdout(Stdio::null()).spawn().ok()?;
    let url = format!("redis://127.0.0.1:{port}/0");
    for _ in 0..100 {
        if redis::Client::open(url.as_str()).ok().and_then(|c| c.get_connection().ok()).is_some() {
            return Some(Redis { child, url });
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    None
}

fn rows(n: usize) -> Vec<Payment> {
    read_demo_rows(&paths::models_dir().join("demo_stream.csv.gz")).unwrap().iter().take(n).enumerate()
        .map(|(i, r)| Payment { eid: Some(i as i64), ..Payment::from_demo_row(r).unwrap() }).collect()
}

#[test]
fn redis_state_matches_engine() {
    let Some(r) = start() else { return };
    let mut eng = Engine::new(&paths::models_dir(), false).unwrap();
    let con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let mut rs = RedisState::new(con, eng.cfg.clone(), "");
    for (i, p) in rows(6000).iter().enumerate() {
        let sf = eng.sender_fan_in_24h(p);
        let fa = eng.features(p);
        let fb = rs.features(p).unwrap();
        assert_eq!(rs.last_sender_fan_in, sf, "row {i}");
        for k in 0..31 {
            let (a, b) = (fa.0[k], fb.0[k]);
            // math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-9): Redis keeps running sums as long doubles
            let same = (a.is_nan() && b.is_nan()) || a == b || (a - b).abs() <= (1e-9 * a.abs().max(b.abs())).max(1e-9);
            assert!(same, "row {i} feature {}: {a} vs {b}", rusetect::engine::FEATURES[k]);
        }
    }
}

#[test]
fn partitioned_workers_score_everything() {
    let Some(r) = start() else { return };
    let mut con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let pays = rows(3000);
    publish(&mut con, &pays, 2, "", 2000, true).unwrap();
    let hs: Vec<_> = (0..2).map(|k| { let u = r.url.clone(); std::thread::spawn(move || run(&u, k, 200, "rusetect", "").unwrap()) }).collect();
    let total: usize = hs.into_iter().map(|h| h.join().unwrap()).sum();
    assert_eq!(total, 3000);
    let out: Vec<redis::Value> = redis::cmd("XRANGE").arg("decisions").arg("-").arg("+").query(&mut con).unwrap();
    let mut eids = vec![];
    for e in out {
        let redis::Value::Array(parts) = e else { continue };
        let Some(redis::Value::Array(kv)) = parts.get(1) else { continue };
        for c in kv.chunks(2) {
            if let (redis::Value::BulkString(k), redis::Value::BulkString(v)) = (&c[0], &c[1]) {
                if k == b"d" {
                    let d: serde_json::Value = serde_json::from_slice(v).unwrap();
                    assert!(rusetect::engine::DECISIONS.contains(&d["final_decision"].as_str().unwrap()));
                    eids.push(d["eid"].as_i64().unwrap());
                }
            }
        }
    }
    eids.sort();
    assert_eq!(eids, (0..3000).collect::<Vec<i64>>());
}

#[test]
fn redis_pair_window_matches_engine_window() {
    let Some(r) = start() else { return };
    let con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let mut rs = RedisState::new(con, Engine::new(&paths::models_dir(), false).unwrap().cfg.clone(), "");
    let mut w = rusetect::engine::PairWindow::new();
    let mut x = 7u64;
    let mut t = 0i64;
    for i in 0..3000i64 {
        x ^= x << 13; x ^= x >> 7; x ^= x << 17;
        t += (x % 60) as i64;
        let (payer, payee, risk) = (format!("P{}", x % 7), format!("D{}", (x >> 8) % 3), ((x >> 16) % 1000) as f64 / 1000.0);
        let p = Payment { from_bank: "1".into(), from_account: payer.clone(), to_bank: "2".into(), to_account: "x".into(), amount_paid: 1.0,
            payment_currency: "US Dollar".into(), receiving_currency: "US Dollar".into(), payment_format: "ACH".into(), tmin: t, eid: Some(i) };
        let (n, a) = w.push((payer, payee.clone()), t, risk);
        let (m, b) = rs.pair_window(&p, &payee, risk).unwrap();
        assert_eq!(n, m, "row {i}");
        assert!((a - b).abs() < 1e-12, "row {i}: {a} vs {b}");
    }
    // a redelivered payment is not counted twice
    let p = Payment { from_bank: "1".into(), from_account: "Q".into(), to_bank: "2".into(), to_account: "x".into(), amount_paid: 1.0,
        payment_currency: "US Dollar".into(), receiving_currency: "US Dollar".into(), payment_format: "ACH".into(), tmin: t, eid: Some(99_999) };
    assert_eq!(rs.pair_window(&p, "d", 0.5).unwrap().0, 1);
    assert_eq!(rs.pair_window(&p, "d", 0.5).unwrap().0, 1);
    // nor when it is rescored with another risk: its own member is replaced, never read as a prior payment
    assert_eq!(rs.pair_window(&p, "d", 0.25).unwrap(), (1, 0.25));
    let q = Payment { eid: Some(99_998), ..p.clone() };
    let (n, nor) = rs.pair_window(&q, "d", 0.5).unwrap();
    assert_eq!(n, 2);
    assert!((nor - (1.0 - 0.75 * 0.5)).abs() < 1e-12);
    assert_eq!(rs.pair_window(&p, "d", 0.1).unwrap().0, 2);
    // duplicate members written before the upgrade count once, at their highest risk
    let old = ["7|0.2".to_string(), "7|0.4".to_string(), "8|0.5".to_string()];
    let (n, nor) = RedisState::pair_window_of(&old);
    assert_eq!(n, 2);
    assert!((nor - (1.0 - 0.6 * 0.5)).abs() < 1e-12);
}

/// A redelivered payment scores as its first delivery did, even after a newer payment trimmed the pair's earlier
/// payment from the 24 h window.
#[test]
fn a_redelivered_payment_keeps_its_pair_score_after_history_is_pruned() {
    let Some(r) = start() else { return };
    let con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let mut sc = rusetect_server::scale::worker::Scorer::new(con, "").unwrap();
    let t = |s: &str| rusetect::pyfmt::parse_minutes(s).unwrap();
    let pay = |eid: i64, tmin: i64| Payment { from_bank: "070".into(), from_account: "REDELIVER".into(), to_bank: "011".into(),
        to_account: "LM1".into(), amount_paid: 9000.0, payment_currency: "US Dollar".into(), receiving_currency: "US Dollar".into(),
        payment_format: "ACH".into(), tmin, eid: Some(eid) };
    let (prior, target, later) = (pay(1, t("2022-09-09 10:00")), pay(2, t("2022-09-09 10:05")), pay(3, t("2022-09-10 10:01")));
    let first = sc.score(&[prior, target.clone(), later]).unwrap()[1].clone();
    assert_ne!(first["payment_decision"], rusetect::engine::DECISIONS[0], "the fixture must not be approved: {first}");
    let again = sc.score(&[target]).unwrap().remove(0);
    for k in ["payment_decision", "risk", "final_decision"] {
        assert_eq!(again[k], first[k], "{k}: the redelivery uses the first delivery's pair history");
    }
}

#[test]
fn worker_decisions_match_engine() {
    let Some(r) = start() else { return };
    let con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let mut sc = rusetect_server::scale::worker::Scorer::new(con, "").unwrap();
    let mut eng = Engine::new(&paths::models_dir(), true).unwrap();
    let pays = rows(4000);
    let got = sc.score(&pays).unwrap();
    let mut flagged = 0;
    for (i, (p, g)) in pays.iter().zip(&got).enumerate() {
        let e = eng.score_payment(p);
        assert_eq!(g["payment_decision"], e["decision"], "row {i}");
        flagged += (e["decision"] != rusetect::engine::DECISIONS[0]) as usize;
    }
    assert!(flagged > 0, "the slice exercises flagged payments");
}

#[test]
fn malformed_messages_go_to_dead_letter_and_an_unknown_rail_is_not_scored() {
    let Some(r) = start() else { return };
    let mut con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    redis::cmd("XADD").arg("payments:0").arg("*").arg("p").arg("{not json").query::<()>(&mut con).unwrap();
    let odd = |format: &str| Payment { payment_format: format.into(), from_account: "ODD".into(), eid: Some(-7), ..rows(1)[0].clone() };
    publish(&mut con, &[odd("UPI"), odd("")], 1, "", 2, false).unwrap();
    publish(&mut con, &rows(50), 1, "", 50, true).unwrap();
    assert_eq!(run(&r.url, 0, 20, "rusetect", "").unwrap(), 51, "the worker survives and decides every good payment");
    let n: usize = redis::cmd("XLEN").arg("deadletter").query(&mut con).unwrap();
    assert_eq!(n, 2, "bad JSON and an empty payment format are both dead-lettered");
    let out: Vec<(String, std::collections::HashMap<String, String>)> = redis::cmd("XRANGE").arg("decisions").arg("-").arg("+").query(&mut con).unwrap();
    let d: Vec<serde_json::Value> = out.iter().filter_map(|x| x.1.get("d")).map(|d| serde_json::from_str(d).unwrap()).filter(|d: &serde_json::Value| d["eid"] == -7).collect();
    assert_eq!((d.len(), d[0]["final_decision"].as_str(), d[0]["risk"].is_null()), (1, Some("Not scored"), true), "{d:?}");
    assert_eq!(d[0]["unscored"], "the payment model was not trained on payment_format \"UPI\"");
    let state: Vec<String> = redis::cmd("KEYS").arg("*ODD*").query(&mut con).unwrap();
    assert!(state.is_empty(), "no account state written: {state:?}");
}

#[test]
fn redelivered_payment_counts_once() {
    let Some(r) = start() else { return };
    let cfg = Engine::new(&paths::models_dir(), false).unwrap().cfg.clone();
    let rs = |px: &str| RedisState::new(redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap(), cfg.clone(), px);
    let a = rows(1)[0].clone();
    let b = Payment { to_account: format!("{}x", a.to_account), tmin: a.tmin + 5, eid: Some(1_000_000), ..a.clone() };
    let (mut dup, mut once) = (rs("dup:"), rs("once:"));
    let first = dup.features(&a).unwrap();
    // the redelivery is scored from the features it was first scored with, not from state that holds its own write
    let again = dup.features(&a).unwrap();
    assert!(first.0.iter().zip(again.0.iter()).all(|(x, y)| x == y || (x.is_nan() && y.is_nan())));
    once.features(&a).unwrap();
    let (x, y) = (dup.features(&b).unwrap(), once.features(&b).unwrap());
    for k in 0..31 {
        assert!(x.0[k] == y.0[k] || (x.0[k].is_nan() && y.0[k].is_nan()), "feature {}", rusetect::engine::FEATURES[k]);
    }
}

#[test]
fn claim_and_writes_are_atomic() {
    let Some(r) = start() else { return };
    let cfg = Engine::new(&paths::models_dir(), false).unwrap().cfg.clone();
    let mut con = redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap();
    let mut rs = RedisState::new(redis::Client::open(r.url.as_str()).unwrap().get_connection().unwrap(), cfg, "");
    let p = rows(1)[0].clone();
    let a = format!("a:{{{}|{}}}", p.from_bank, p.from_account);
    // claim already present (e.g. left by a crashed worker under the old two-step code): no writes at all
    redis::cmd("SET").arg("seen:{0}").arg(1).query::<()>(&mut con).unwrap();
    let mut state = |eid: i64| -> (bool, Option<i64>) {
        let (s, n): (bool, Option<i64>) = redis::pipe().cmd("EXISTS").arg(format!("seen:{{{eid}}}")).cmd("HGET").arg(&a).arg("out_n").query(&mut con).unwrap();
        (s, n)
    };
    rs.features(&p).unwrap();
    assert_eq!(state(0), (true, None));
    // a fresh eid: claim and writes appear together; the redelivery changes neither
    let q = Payment { eid: Some(7), ..p.clone() };
    rs.features(&q).unwrap();
    assert_eq!(state(7), (true, Some(1)));
    rs.features(&q).unwrap();
    assert_eq!(state(7), (true, Some(1)));
}

/// Forward one Redis connection on a local port, holding the first client write that carries an EVAL (score_one's claim
/// and pair-score round trip) until `release` fires: the racer has read state but not yet claimed seen:{eid}.
fn holding_proxy(redis_url: &str) -> (String, std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>) {
    use std::io::{Read, Write};
    let up = redis_url.trim_start_matches("redis://").trim_end_matches("/0").to_string();
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("redis://{}/0", l.local_addr().unwrap());
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let (held_tx, held) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let (mut c, _) = l.accept().unwrap();
        let mut s = std::net::TcpStream::connect(&up).unwrap();
        let (mut c2, mut s2) = (c.try_clone().unwrap(), s.try_clone().unwrap());
        std::thread::spawn(move || { let _ = std::io::copy(&mut s2, &mut c2); });
        let (mut buf, mut holding) = (vec![0u8; 1 << 16], true);
        while let Ok(n) = c.read(&mut buf) {
            if n == 0 { break }
            if holding && buf[..n].windows(4).any(|w| w == b"EVAL") {
                holding = false;
                let _ = held_tx.send(());
                let _ = wait.recv();
            }
            if s.write_all(&buf[..n]).is_err() { break }
        }
    });
    (url, release, held)
}

/// Two workers score the same eid at once, and another payment to the same payee lands between their reads, so they
/// compute different features. Racer A reads, then is held before its claim; the other payment and racer B run in
/// full (B claims seen:{eid}); then A continues. A must score from B's stored features and pair score, so both return
/// what a later redelivery (stored result only) returns.
#[test]
fn concurrent_first_deliveries_converge_on_one_stored_score() {
    let Some(r) = start() else { return };
    let scorer = |url: &str| rusetect_server::scale::worker::Scorer::new(redis::Client::open(url).unwrap().get_connection().unwrap(), "").unwrap();
    // a demo payment the cascade rates well above its floor, so a change in its features moves its risk
    let mut direct = scorer(&r.url);
    let history = rows(4000);
    let scored = direct.score(&history).unwrap();
    let pick = scored.iter().enumerate().filter_map(|(i, d)| d["risk"].as_f64().map(|x| (i, x))).filter(|&(_, x)| x < 0.9)
        .max_by(|a, b| a.1.total_cmp(&b.1)).unwrap().0;
    let last = history.last().unwrap().tmin;
    // to a fresh payee, so the pair window holds only this payment and its risk is its own
    let target = Payment { to_account: "RACEPAYEE".into(), tmin: last + 1, eid: Some(1_000_000), ..history[pick].clone() };
    // in between: other payers pay the target's payee and the target's payer pays other payees
    let between: Vec<Payment> = (0..10).map(|i| Payment { from_account: format!("MULE{i}"), eid: Some(1_000_100 + i), ..target.clone() })
        .chain((0..10).map(|i| Payment { to_account: format!("FAN{i}"), eid: Some(1_000_200 + i), ..target.clone() })).collect();
    let (url, release, held) = holding_proxy(&r.url);
    let mut a = scorer(&url);
    let ta = { let p = target.clone(); std::thread::spawn(move || a.score(&[p]).unwrap().remove(0)) };
    held.recv().unwrap();
    direct.score(&between).unwrap();
    let b = direct.score(std::slice::from_ref(&target)).unwrap().remove(0);
    release.send(()).unwrap();
    let a = ta.join().unwrap();
    let again = direct.score(&[target]).unwrap().remove(0);
    assert!(!again["risk"].is_null(), "the fixture must escalate so the risk is compared: {again}");
    for (who, g) in [("A (lost the claim)", &a), ("B (won it)", &b)] {
        for k in ["payment_decision", "risk", "context_band", "final_decision"] {
            assert_eq!(g[k], again[k], "{who} {k}: every attempt returns the one stored result");
        }
    }
}

//! Stateless scoring worker: reads payments from one Redis Stream partition, keeps account state in Redis, scores the
//! payment cascade and the context layer per payment, and writes decisions to the "decisions" stream.
use super::redis_state::{decode_features, RedisState};
use crate::inputs::{is_name, unscored};
use rusetect::context_rules::{assess, combine, from_engine_features};
use rusetect::engine::{DECISIONS, NOT_SCORED};
use rusetect::payment::Payment;
use rusetect::pyfmt::{dumps, py_round, DEFAULT_STYLE};
use rusetect::{paths, Engine};
use serde_json::{json, Value};

pub struct Scorer {
    pub eng: Engine,
    pub state: RedisState,
}

impl Scorer {
    pub fn new(con: redis::Connection, prefix: &str) -> anyhow::Result<Self> {
        let eng = Engine::new(&paths::models_dir(), true)?;
        let state = RedisState::new(con, eng.cfg.clone(), prefix);
        Ok(Scorer { eng, state })
    }

    pub fn score(&mut self, payments: &[Payment]) -> redis::RedisResult<Vec<Value>> {
        payments.iter().map(|p| score_one(&self.eng, &mut self.state, p)).collect()
    }
}

/// The abstaining result of `score_one`: no decision, no risk, and `why` (inputs::unscored).
pub fn abstain(eid: Option<i64>, why: String) -> Value {
    json!({"eid": eid, "payment_decision": NOT_SCORED, "risk": null, "context_band": null, "final_decision": NOT_SCORED,
           "raised_by_context": false, "unscored": why})
}

/// One payment through the cascade with account state in Redis: same structuring window and format hardening as
/// Engine::finish_risk (the window applies with or without the hardening file, as there), then the context layer.
/// A payment with an eid (live or from the stream) is scored with the pair score saved by its first scoring, so a retry
/// or redelivery decides as its first attempt did. A rail or currency the models never saw gets `abstain`, with no
/// account state read or written.
pub fn score_one(eng: &Engine, state: &mut RedisState, p: &Payment) -> redis::RedisResult<Value> {
    if let Some(why) = unscored(p) {
        return Ok(abstain(p.eid, why));
    }
    let m = eng.models.as_ref().unwrap();
    let cfg = &eng.cfg;
    let (mut f, write) = state.features_read(p)?;
    let mut sf = state.last_sender_fan_in;
    let cascade = |f: &rusetect::engine::Features| {
        let x = eng.vec(f);
        let s1 = m.l1.predict(&x) as f64;
        let esc = s1 >= cfg.l1_threshold;
        (esc, if esc { m.l2(&x) } else { s1 }, x)
    };
    let (mut esc, mut risk, mut x) = cascade(&f);
    let payer_window = m.hardening.as_ref().is_some_and(|h| h.payer_window);
    let payee = if payer_window { String::new() } else { format!("{}|{}", p.to_bank, p.to_account) };
    // one round trip: the account-state write script, then the pair window (different keys, so the order is free)
    let mut pl = redis::pipe();
    pl.add_command(write);
    let (n, pair) = if let Some(eid) = p.eid {
        state.pair_score_cmds(&mut pl, p, &payee, risk, eid, &state.last_stored);
        let (_, mut reply): (i64, Vec<String>) = pl.query(&mut state.con)?;
        // an overlapping attempt claimed seen:{eid} first: score from its features, as every later retry will
        if reply.len() == 2 && reply[0] == "lost" {
            let won = reply.pop().unwrap();
            let bad = || redis::RedisError::from((redis::ErrorKind::TypeError, "unreadable seen:{eid}"));
            (sf, f.0) = decode_features(&won).ok_or_else(bad)?;
            (esc, risk, x) = cascade(&f);
            let mut pl = redis::pipe();
            state.pair_score_cmds(&mut pl, p, &payee, risk, eid, &won);
            (reply,) = pl.query(&mut state.con)?;
        }
        let bad = || redis::RedisError::from((redis::ErrorKind::TypeError, "unexpected pair-score reply"));
        match &reply[..] {
            [n, s] => (n.parse::<usize>().map_err(|_| bad())?, s.parse::<f64>().map_err(|_| bad())?),
            _ => return Err(bad()),
        }
    } else {
        state.pair_window_cmds(&mut pl, p, &payee, risk);
        let (_, members): (i64, Vec<String>) = pl.query(&mut state.con)?;
        RedisState::pair_window_of(&members)
    };

    let raised = if n > 1 { pair.max(risk) } else { risk };
    if let Some(h) = m.hardening.as_ref() {
        risk = h.risk(&x, raised).0;
        esc = true;
    } else {
        esc |= raised > risk;
        risk = raised;
    }
    let (vt, ht, bt) = eng.thresholds();
    let rank = if !esc { 0 } else if risk >= bt { 3 } else if risk >= ht { 2 } else if risk >= vt { 1 } else { 0 };
    let ctx = assess(None, &from_engine_features(&f, sf), true, None, true, None, None);
    let c = combine(DECISIONS[rank], &ctx);
    Ok(json!({"eid": p.eid, "payment_decision": DECISIONS[rank], "risk": if esc { json!(py_round(risk, 5)) } else { Value::Null },
              "context_band": ctx.band, "final_decision": c["final_decision"], "raised_by_context": c["raised_by_context"]}))
}

/// Consume one partition until a stop marker arrives; returns how many payments got a decision (abstentions included).
pub fn run(redis_url: &str, partition: u32, batch: usize, group: &str, prefix: &str) -> anyhow::Result<usize> {
    let client = redis::Client::open(redis_url)?;
    let mut con = client.get_connection()?;
    let stream = format!("{prefix}payments:{partition}");
    let _: redis::RedisResult<()> = redis::cmd("XGROUP").arg("CREATE").arg(&stream).arg(group).arg("0").arg("MKSTREAM").query(&mut con);
    let mut sc = Scorer::new(client.get_connection()?, prefix)?;
    let mut n = 0usize;
    // start with this consumer's own unacknowledged messages (a crash between scoring and XACK), then new ones.
    // Delivery is at-least-once: a message scored but not acknowledged before a crash is scored again.
    let mut cursor = "0";
    loop {
        let resp: redis::Value = redis::cmd("XREADGROUP").arg("GROUP").arg(group).arg(format!("worker-{partition}")).arg("COUNT").arg(batch)
            .arg("BLOCK").arg(2000).arg("STREAMS").arg(&stream).arg(cursor).query(&mut con)?;
        let msgs = parse_stream(resp);
        if msgs.is_empty() {
            cursor = ">";
            continue;
        }
        let (mut stop, mut pays, mut ids, mut enq) = (false, vec![], vec![], vec![]);
        for (id, fields) in msgs {
            ids.push(id.clone());
            if fields.iter().any(|(k, _)| k == "stop") {
                stop = true;
                continue;
            }
            let Some(pj) = fields.iter().find(|(k, _)| k == "p").map(|x| x.1.clone()) else { continue };
            // a malformed message goes to a dead-letter stream (and is acknowledged) instead of stopping the worker
            match serde_json::from_str::<Payment>(&pj) {
                Ok(p) if p.amount_paid.is_finite() && p.amount_paid > 0.0
                    && [&p.payment_format, &p.payment_currency, &p.receiving_currency].into_iter().all(|s| is_name(s)) => pays.push(p),
                bad => {
                    let why = bad.err().map(|e| e.to_string())
                        .unwrap_or_else(|| "amount_paid must be finite and positive; payment_format and currencies must be 1 to 64 characters, no control characters".into());
                    redis::cmd("XADD").arg(format!("{prefix}deadletter")).arg("*").arg("id").arg(&id).arg("reason").arg(why).arg("p").arg(&pj).query::<()>(&mut con)?;
                    continue;
                }
            }
            enq.push(fields.iter().find(|(k, _)| k == "enq_ns").and_then(|x| x.1.parse::<u128>().ok()).unwrap_or(0));
        }
        if !pays.is_empty() {
            let res = sc.score(&pays)?;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let mut pl = redis::pipe();
            for (mut d, e) in res.into_iter().zip(enq) {
                d["latency_ms"] = json!(py_round(now.saturating_sub(e) as f64 / 1e6, 2));
                d["partition"] = json!(partition);
                pl.cmd("XADD").arg(format!("{prefix}decisions")).arg("*").arg("d").arg(dumps(&d, DEFAULT_STYLE)).ignore();
            }
            pl.cmd("XACK").arg(&stream).arg(group).arg(&ids).ignore();
            pl.query::<()>(&mut con)?;
            n += pays.len();
        } else if !ids.is_empty() {
            redis::cmd("XACK").arg(&stream).arg(group).arg(&ids).query::<()>(&mut con)?;
        }
        if stop {
            redis::cmd("XADD").arg(format!("{prefix}decisions")).arg("*").arg("done").arg(partition).arg("n").arg(n).query::<()>(&mut con)?;
            return Ok(n);
        }
    }
}

/// XREADGROUP reply -> [(id, [(field, value)])]
fn parse_stream(v: redis::Value) -> Vec<(String, Vec<(String, String)>)> {
    use redis::Value as V;
    let s = |v: &V| -> String {
        match v {
            V::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
            V::SimpleString(s) => s.clone(),
            V::Int(i) => i.to_string(),
            _ => String::new(),
        }
    };
    let mut out = vec![];
    if let V::Array(streams) = v {
        for st in streams {
            let V::Array(pair) = st else { continue };
            let Some(V::Array(entries)) = pair.get(1) else { continue };
            for e in entries {
                let V::Array(e) = e else { continue };
                let id = e.first().map(s).unwrap_or_default();
                let mut fields = vec![];
                if let Some(V::Array(kv)) = e.get(1) {
                    for c in kv.chunks(2) {
                        if c.len() == 2 {
                            fields.push((s(&c[0]), s(&c[1])));
                        }
                    }
                }
                out.push((id, fields));
            }
        }
    }
    out
}

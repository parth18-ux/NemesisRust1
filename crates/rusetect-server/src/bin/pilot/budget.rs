//! RuseTect against the incumbent under a fixed number of reviews a day (docs/PILOT.md).
use crate::input::{blank, day, iso, read_csv, read_text, score, timestamp, Row};
use crate::{Args, Stop};
use chrono::{DateTime, NaiveDate, Utc};
use rusetect::pyfmt::median;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

type Time = DateTime<Utc>;
/// By event_id: (case, time of its confirmation).
type Outcomes = HashMap<String, (String, Time)>;

const OUTCOME_COLUMNS: [&str; 3] = ["event_id", "case_id", "confirmed_at"];
const SCORE_COLUMNS: [&str; 3] = ["served", "amount_usd", "velocity"];
const PAYMENT_COLUMNS: [&str; 6] = ["event_id", "timestamp", "review_group", "served", "amount_usd", "velocity"];
const METHODS: [&str; 4] = ["served", "amount_usd", "velocity", "random"];

/// The days `start` up to, not including, `end`, and the reviews allowed on each.
struct Window {
    start: NaiveDate,
    end: NaiveDate,
    budget: usize,
}

impl Window {
    fn new(args: &Args) -> Result<Window, Stop> {
        let w = Window {
            start: args.read("start", day)?,
            end: args.read("end", day)?,
            budget: args.read("reviews-per-day", |v| v.parse().ok())?,
        };
        if w.start >= w.end || w.budget < 1 {
            return Err(Stop::Usage("start must be before end, and the review budget positive".into()));
        }
        Ok(w)
    }

    fn has(&self, t: Time) -> bool {
        (self.start..self.end).contains(&t.date_naive())
    }
}

/// --as-of: what was confirmed until then counts.
fn as_of(args: &Args, w: &Window) -> Result<Time, Stop> {
    let t = args.read("as-of", timestamp)?;
    if t.date_naive() < w.end {
        return Err(Stop::Usage("the label snapshot (--as-of) must be at or after --end".into()));
    }
    Ok(t)
}

fn report(what: &str, r: Result<Value, String>) -> Result<String, Stop> {
    let v = r.map_err(|why| Stop::Failed(2, format!("{what}: {why}")))?;
    serde_json::to_string_pretty(&v).map_err(|e| Stop::Failed(2, format!("{what}: {e}")))
}

fn time_of(row: &Row, column: &str) -> Result<Time, String> {
    timestamp(row.get(column)).ok_or_else(|| format!("{column}: expected an ISO timestamp with time, not {:?}", row.get(column)))
}

fn read_outcomes(path: &str) -> Result<Outcomes, String> {
    read_csv(path, &OUTCOME_COLUMNS, |row| {
        let case = row.get("case_id");
        if blank(case) {
            return Err("empty case_id".into());
        }
        Ok((case.to_string(), time_of(row, "confirmed_at")?))
    })
}

/// The confirmed case of a payment, or None when it was confirmed after the snapshot.
fn label<'a>(outcomes: &'a Outcomes, id: &str, paid: Time, as_of: Time) -> Result<Option<Result<&'a str, ()>>, String> {
    let Some((case, confirmed)) = outcomes.get(id) else { return Ok(None) };
    if *confirmed < paid {
        return Err("a holdout event has a confirmation before its payment timestamp".into());
    }
    Ok(Some(if *confirmed <= as_of { Ok(case) } else { Err(()) }))
}

fn share(part: usize, all: usize) -> Value {
    if all == 0 { Value::Null } else { json!(part as f64 / all as f64) }
}

// ------------------------------------------------------------------ evaluate

/// One payment of the sender's log.
#[derive(PartialEq, Clone, Copy)]
struct Sent {
    paid: Time,
    /// None: RuseTect gave no decision (shadow_review)
    priority: Option<u8>,
    risk: f64,
}

fn read_replay(path: &str) -> Result<HashMap<String, Sent>, String> {
    let mut events = HashMap::new();
    // only "\n" ends a line, as in the log
    for (i, line) in read_text(path)?.split('\n').enumerate().filter(|(_, l)| !blank(l)) {
        let (id, sent) = replay_row(line).map_err(|why| format!("replay line {}: {why}", i + 1))?;
        if events.insert(id, sent).is_some_and(|before| before != sent) {
            return Err(format!("replay line {}: duplicate event_id has conflicting replay results", i + 1));
        }
    }
    Ok(events)
}

fn replay_row(line: &str) -> Result<(String, Sent), String> {
    let row: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    if row.get("status").and_then(Value::as_f64) != Some(200.0) || row.get("replayed").is_none() {
        return Err("replay contains an unsuccessful send".into());
    }
    let id = row.get("event_id").and_then(Value::as_str).filter(|id| !blank(id)).ok_or("missing event_id")?;
    let risk = match row.get("risk").ok_or("replay log is missing risk; regenerate it with the updated sender")? {
        Value::Null => f64::NEG_INFINITY,
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()).ok_or("expected a finite score")? + 0.0,
        Value::String(s) => score(s)?,
        _ => return Err("expected a numeric score".into()),
    };
    // the webhook accepts 2026/08/01 too
    let paid = row.get("timestamp").and_then(Value::as_str).and_then(|t| timestamp(&t.replace('/', "-"))).ok_or("expected an ISO timestamp with time")?;
    let priority = match row.get("action").and_then(Value::as_str) {
        Some("allow") => Some(0),
        Some("verify") => Some(1),
        Some("hold") => Some(2),
        Some("block") => Some(3),
        Some("shadow_review") => None,
        _ => return Err(format!("unknown action {}", row.get("action").unwrap_or(&Value::Null))),
    };
    Ok((id.to_string(), Sent { paid, priority, risk }))
}

fn evaluate(replay: &HashMap<String, Sent>, incumbent: &HashMap<String, f64>, outcomes: &Outcomes, w: &Window, as_of: Time) -> Result<Value, String> {
    let mut days: BTreeMap<NaiveDate, Vec<(&str, Sent, f64)>> = BTreeMap::new();
    let (mut labels, mut pending, mut missing, mut payments, mut unscored) = (HashMap::new(), 0, 0, 0, 0);
    for (id, sent) in replay.iter().filter(|(_, s)| w.has(s.paid)) {
        payments += 1;
        unscored += usize::from(sent.priority.is_none());
        match incumbent.get(id) {
            Some(x) => days.entry(sent.paid.date_naive()).or_default().push((id, *sent, *x)),
            None => missing += 1,
        }
        match label(outcomes, id, sent.paid, as_of)? {
            Some(Ok(case)) => drop(labels.insert(id.as_str(), case)),
            Some(Err(())) => pending += 1,
            None => {}
        }
    }
    if payments == 0 {
        return Err("no replay events in the holdout".into());
    }
    if missing > 0 {
        return Err(format!("incumbent scores missing for {missing} holdout events"));
    }
    // both rankings break ties by earliest payment, then event ID
    let (mut current, mut comparison) = (vec![], vec![]);
    for events in days.values_mut() {
        events.sort_by(|(i, a, x), (j, b, y)| y.total_cmp(x).then_with(|| (a.paid, i).cmp(&(b.paid, j))));
        comparison.extend(events.iter().take(w.budget).map(|e| e.0));
        // a payment RuseTect did not score is never one of its reviews; its confirmed case still counts against its recall
        events.retain(|(_, s, _)| s.priority.is_some());
        events.sort_by(|(i, a, _), (j, b, _)| {
            b.priority.cmp(&a.priority).then_with(|| b.risk.total_cmp(&a.risk)).then_with(|| (a.paid, i).cmp(&(b.paid, j)))
        });
        current.extend(events.iter().take(w.budget).map(|e| e.0));
    }
    let cases = labels.values().collect::<HashSet<_>>().len();
    let side = |selected: &[&str]| {
        let hits: Vec<&str> = selected.iter().filter_map(|id| labels.get(id).copied()).collect();
        let found: HashSet<&str> = hits.iter().copied().collect();
        let v = json!({
            "reviews": selected.len(),
            "reviews_linked_to_confirmed_cases": hits.len(),
            "confirmed_cases_found": found.len(),
            "confirmed_event_yield": share(hits.len(), selected.len()),
            "confirmed_case_recall": share(found.len(), cases),
        });
        (v, found)
    };
    let ((rusetect, ours), (baseline, theirs)) = (side(&current), side(&comparison));
    Ok(json!({
        "holdout_start_utc": w.start.to_string(),
        "holdout_end_utc_exclusive": w.end.to_string(),
        "labels_as_of_utc": iso(as_of),
        "reviews_per_utc_day": w.budget,
        "days_with_payments": days.len(),
        "payments": payments,
        "payments_not_scored": unscored,
        "confirmed_cases": cases,
        "events_confirmed_after_snapshot": pending,
        "rusetect": rusetect,
        "incumbent": baseline,
        "cases_found_by_both": ours.intersection(&theirs).count(),
        "cases_found_only_by_rusetect": ours.difference(&theirs).count(),
        "cases_found_only_by_incumbent": theirs.difference(&ours).count(),
    }))
}

pub fn evaluate_main(args: &Args) -> Result<String, Stop> {
    let w = Window::new(args)?;
    let as_of = as_of(args, &w)?;
    let read = || {
        let replay = read_replay(&args.files[0])?;
        let incumbent = read_csv(&args.files[1], &["event_id", "score"], |row| score(row.get("score")))?;
        evaluate(&replay, &incumbent, &read_outcomes(&args.files[2])?, &w, as_of)
    };
    report("pilot evaluation", read())
}

// ------------------------------------------------------------------ freeze-policy and queue

struct Payment {
    id: String,
    paid: Time,
    group: String,
    /// in the order of METHODS
    scores: [f64; 4],
}

fn random_score(seed: i64, id: &str) -> f64 {
    let hash = Sha256::digest(format!("{seed}:{id}"));
    let first = hash[..8].iter().fold(0u64, |n, b| n << 8 | u64::from(*b));
    (first >> 11) as f64 / (1u64 << 53) as f64
}

/// The payments in the window, in the order of their time.
fn load_payments(path: &str, w: &Window, seed: i64) -> Result<Vec<Payment>, String> {
    let rows = read_csv(path, &PAYMENT_COLUMNS, |row| {
        let group = row.get("review_group");
        if blank(group) {
            return Err("empty review_group".into());
        }
        let mut scores = [0.0; 4];
        for (x, column) in scores.iter_mut().zip(SCORE_COLUMNS) {
            *x = score(row.get(column)).map_err(|why| format!("{column}: {why}"))?;
        }
        Ok((time_of(row, "timestamp")?, group.to_string(), scores))
    })?;
    let mut out: Vec<Payment> = rows
        .into_iter()
        .filter(|(_, (paid, ..))| w.has(*paid))
        .map(|(id, (paid, group, mut scores))| {
            scores[3] = random_score(seed, &id);
            Payment { id, paid, group, scores }
        })
        .collect();
    out.sort_by(|a, b| (a.paid, &a.id).cmp(&(b.paid, &b.id)));
    Ok(out)
}

/// For each method the highest thresholds that let `target` groups through.
fn freeze(payments: &[Payment], target: usize) -> [f64; 4] {
    std::array::from_fn(|m| {
        let mut peaks: HashMap<&str, f64> = HashMap::new();
        for p in payments {
            let peak = peaks.entry(&p.group).or_insert(f64::NEG_INFINITY);
            *peak = peak.max(p.scores[m]);
        }
        let mut peaks: Vec<f64> = peaks.into_values().collect();
        peaks.sort_by(|a, b| b.total_cmp(a));
        peaks[target.min(peaks.len()) - 1]
    })
}

/// What one method reviews: each group once, at most the budget a day, in the order of time.
struct Queue<'a> {
    reviews: Vec<&'a Payment>,
    by_day: BTreeMap<String, usize>,
}

fn select<'a>(payments: &'a [Payment], thresholds: &[f64; 4], budget: usize) -> [Queue<'a>; 4] {
    std::array::from_fn(|m| {
        let mut q = Queue { reviews: vec![], by_day: BTreeMap::new() };
        let mut groups = HashSet::new();
        for p in payments {
            let used = q.by_day.entry(p.paid.date_naive().to_string()).or_insert(0);
            if *used < budget && p.scores[m] >= thresholds[m] && groups.insert(&p.group) {
                q.reviews.push(p);
                *used += 1;
            }
        }
        q
    })
}

fn by_method<T: Into<Value>>(values: impl IntoIterator<Item = T>) -> Map<String, Value> {
    METHODS.iter().map(|m| m.to_string()).zip(values.into_iter().map(Into::into)).collect()
}

pub fn freeze_main(args: &Args) -> Result<String, Stop> {
    let w = Window::new(args)?;
    let seed = args.read("random-seed", |v| v.parse::<i64>().ok())?;
    let days = w.end.signed_duration_since(w.start).num_days() as usize;
    let make = || {
        let payments = load_payments(&args.files[0], &w, seed)?;
        if payments.is_empty() {
            return Err("no payments in the validation window".into());
        }
        let thresholds = freeze(&payments, days.saturating_mul(w.budget));
        let queues = select(&payments, &thresholds, w.budget);
        Ok(json!({
            "validation_start_utc": w.start.to_string(),
            "validation_end_utc_exclusive": w.end.to_string(),
            "reviews_per_utc_day": w.budget,
            "random_seed": seed,
            "thresholds": by_method(thresholds),
            "validation": {
                "payments": payments.len(),
                "calendar_days": days,
                "methods": by_method(queues.iter().map(|q| json!({"reviews": q.reviews.len(), "reviews_by_payment_day": q.by_day}))),
            },
        }))
    };
    report("pilot policy", make())
}

struct Policy {
    validation_end: NaiveDate,
    thresholds: [f64; 4],
    seed: i64,
    budget: usize,
}

fn read_policy(path: &str) -> Result<Policy, String> {
    let v: Value = serde_json::from_str(&read_text(path)?).map_err(|e| format!("{path}: {e}"))?;
    let frozen = v["thresholds"].as_object().filter(|t| t.len() == METHODS.len() && METHODS.iter().all(|m| t.contains_key(*m)));
    let frozen = frozen.ok_or_else(|| format!("require a frozen threshold for each method: {}", METHODS.join(", ")))?;
    let mut thresholds = [0.0; 4];
    for (x, m) in thresholds.iter_mut().zip(METHODS) {
        *x = match &frozen[m] {
            Value::String(s) => score(s)?,
            n => n.as_f64().filter(|x| x.is_finite()).ok_or_else(|| format!("the threshold of {m} is not a finite number"))?,
        };
    }
    if !(0.0..=1.0).contains(&thresholds[3]) {
        return Err("require a random threshold between 0 and 1".into());
    }
    Ok(Policy {
        validation_end: v["validation_end_utc_exclusive"].as_str().and_then(day).ok_or("require validation_end_utc_exclusive, a day")?,
        thresholds,
        seed: v["random_seed"].as_i64().ok_or("require an integer random_seed")?,
        budget: v["reviews_per_utc_day"].as_u64().filter(|n| *n > 0).ok_or("require a positive integer reviews_per_utc_day")? as usize,
    })
}

fn summarize(queues: &[Queue; 4], payments: &[Payment], outcomes: &Outcomes, as_of: Time) -> Result<Map<String, Value>, String> {
    let (mut first_payment, mut labels, mut pending) = (HashMap::new(), HashMap::new(), 0);
    for p in payments {
        match label(outcomes, &p.id, p.paid, as_of)? {
            Some(Ok(case)) => {
                labels.insert(p.id.as_str(), case);
                first_payment.entry(case).or_insert(p.paid);
            }
            Some(Err(())) => pending += 1,
            None => {}
        }
    }
    // by case, the time of the first review that led to it
    let found: Vec<(usize, HashMap<&str, Time>)> = queues
        .iter()
        .map(|q| {
            let (mut linked, mut first) = (0, HashMap::new());
            for p in &q.reviews {
                if let Some(case) = labels.get(p.id.as_str()) {
                    linked += 1;
                    first.entry(*case).or_insert(p.paid);
                }
            }
            (linked, first)
        })
        .collect();
    let methods = queues.iter().zip(&found).map(|(q, (linked, first))| {
        let delays: Vec<f64> = first.iter().map(|(case, t)| t.signed_duration_since(first_payment[case]).num_microseconds().unwrap_or(i64::MAX) as f64 / 1e6 / 60.0).collect();
        json!({
            "reviews": q.reviews.len(),
            "reviews_by_day": q.by_day,
            "confirmed_cases_found": first.len(),
            "confirmed_event_yield": share(*linked, q.reviews.len()),
            "confirmed_case_recall": share(first.len(), first_payment.len()),
            "median_minutes_to_first_review": if delays.is_empty() { Value::Null } else { json!(median(&delays)) },
            "confirmed_cases_also_found_by_served": first.keys().filter(|case| found[0].1.contains_key(*case)).count(),
        })
    });
    let mut out = Map::new();
    out.insert("payments".into(), json!(payments.len()));
    out.insert("confirmed_cases".into(), json!(first_payment.len()));
    out.insert("events_confirmed_after_snapshot".into(), json!(pending));
    out.insert("methods".into(), by_method(methods).into());
    Ok(out)
}

pub fn queue_main(args: &Args) -> Result<String, Stop> {
    let w = Window::new(args)?;
    let as_of = as_of(args, &w)?;
    let make = || {
        let policy = read_policy(&args.files[2])?;
        if policy.validation_end > w.start {
            return Err("validation overlaps holdout".into());
        }
        if policy.budget != w.budget {
            return Err("review budget differs from the frozen policy".into());
        }
        let payments = load_payments(&args.files[0], &w, policy.seed)?;
        if payments.is_empty() {
            return Err("no payments in the holdout".into());
        }
        let queues = select(&payments, &policy.thresholds, w.budget);
        let mut v = json!({
            "holdout_start_utc": w.start.to_string(),
            "holdout_end_utc_exclusive": w.end.to_string(),
            "labels_as_of_utc": iso(as_of),
            "validation_end_utc_exclusive": policy.validation_end.to_string(),
            "reviews_per_utc_day": w.budget,
            "thresholds": by_method(policy.thresholds),
            "random_seed": policy.seed,
        });
        if let Some(v) = v.as_object_mut() {
            v.extend(summarize(&queues, &payments, &read_outcomes(&args.files[1])?, as_of)?);
        }
        Ok(v)
    };
    report("pilot queue", make())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::input::tests::File;

    const PAYMENTS: &str = "event_id,timestamp,review_group,served,amount_usd,velocity";

    fn at(s: &str) -> Time {
        timestamp(s).unwrap()
    }

    fn window(start: &str, end: &str, budget: usize) -> Window {
        Window { start: day(start).unwrap(), end: day(end).unwrap(), budget }
    }

    fn replay(rows: &[&str]) -> Result<HashMap<String, Sent>, String> {
        read_replay(&File::new(&rows.join("\n")).0)
    }

    fn row(id: &str, action: &str, risk: &str, time: &str) -> String {
        format!(r#"{{"event_id": "{id}", "status": 200, "replayed": false, "risk": {risk}, "action": "{action}", "timestamp": "{time}"}}"#)
    }

    #[test]
    fn a_payment_without_a_score_is_never_a_rusetect_review() {
        let (a, b) = (row("known", "allow", "null", "2026-08-01 10:00"), row("upi", "shadow_review", "null", "2026/08/01 10:00"));
        let end = at("2026-08-02T00:00:00Z");
        let incumbent = HashMap::from([("known".to_string(), 0.0), ("upi".to_string(), 1.0)]);
        let outcomes = HashMap::from([("upi".to_string(), ("case".to_string(), end))]);
        let r = evaluate(&replay(&[&a, &b]).unwrap(), &incumbent, &outcomes, &window("2026-08-01", "2026-08-02", 2), end).unwrap();
        assert_eq!((&r["payments"], &r["payments_not_scored"]), (&json!(2), &json!(1)));
        assert_eq!((&r["rusetect"]["reviews"], &r["rusetect"]["confirmed_case_recall"]), (&json!(1), &json!(0.0)));
        assert_eq!((&r["incumbent"]["reviews"], &r["incumbent"]["confirmed_case_recall"]), (&json!(2), &json!(1.0)));
    }

    #[test]
    fn the_strongest_action_then_the_risk_then_the_earliest_payment_is_reviewed_first() {
        let rows = [("e", "hold", "0.2", "10:00"), ("d", "block", "0.1", "10:00"), ("c", "hold", "0.9", "10:01"), ("b", "hold", "0.9", "10:00"), ("a", "hold", "0.9", "10:01")]
            .map(|(id, action, risk, t)| row(id, action, risk, &format!("2026-08-01 {t}")));
        let sent = replay(&rows.each_ref().map(String::as_str)).unwrap();
        let incumbent: HashMap<String, f64> = sent.keys().map(|id| (id.clone(), 0.0)).collect();
        let end = at("2026-08-02 00:00");
        let mut order = vec![];
        for budget in 1..=5 {
            // each payment is a case of its own: with one more review a day, one more case is found
            for id in ["a", "b", "c", "d", "e"].into_iter().filter(|id| !order.contains(id)).collect::<Vec<_>>() {
                let outcomes = HashMap::from([(id.to_string(), (id.to_string(), end))]);
                let r = evaluate(&sent, &incumbent, &outcomes, &window("2026-08-01", "2026-08-02", budget), end).unwrap();
                if r["rusetect"]["confirmed_cases_found"] == 1 {
                    order.push(id);
                }
            }
        }
        assert_eq!(order, ["d", "b", "a", "c", "e"]);
    }

    #[test]
    fn a_replay_that_is_not_complete_is_refused() {
        let good = row("a", "allow", "0.1", "2026-08-01 10:00");
        assert_eq!(replay(&[&good, "", &good]).unwrap().len(), 1);
        for (bad, why) in [
            (good.replace("200", "503"), "an unsuccessful send"),
            (good.replace("\"replayed\"", "\"x\""), "an unsuccessful send"),
            (good.replace("\"risk\"", "\"x\""), "missing risk"),
            (good.replace("0.1", "true"), "a numeric score"),
            (good.replace("0.1", "0.2"), "conflicting"),
            (good.replace("allow", "pay"), "unknown action"),
            (good.replace(" 10:00", ""), "an ISO timestamp"),
            (good.replace("\"a\"", "\" \""), "missing event_id"),
            ("{".into(), "EOF"),
        ] {
            let e = replay(&[&good, &bad]).err().unwrap();
            assert!(e.starts_with("replay line 2: ") && e.contains(why), "{e}");
        }
    }

    #[test]
    fn a_snapshot_hides_later_confirmations_and_an_impossible_one_is_refused() {
        let sent = replay(&[&row("a", "hold", "0.5", "2026-08-01 10:00")]).unwrap();
        let (incumbent, w) = (HashMap::from([("a".to_string(), 1.0)]), window("2026-08-01", "2026-08-02", 1));
        let r = |confirmed: &str| evaluate(&sent, &incumbent, &HashMap::from([("a".into(), ("case".into(), at(confirmed)))]), &w, at("2026-08-03 00:00"));
        let later = r("2026-08-03 00:01").unwrap();
        assert_eq!((&later["confirmed_cases"], &later["events_confirmed_after_snapshot"]), (&json!(0), &json!(1)));
        assert!(later["rusetect"]["confirmed_case_recall"].is_null());
        assert_eq!(r("2026-08-03 00:00").unwrap()["confirmed_cases"], 1);
        assert!(r("2026-08-01 09:59").unwrap_err().contains("before its payment"));
        assert!(evaluate(&sent, &HashMap::new(), &HashMap::new(), &w, at("2026-08-03 00:00")).unwrap_err().contains("missing for 1"));
    }

    #[test]
    fn the_frozen_policy_reviews_each_group_once_within_the_budget() {
        let f = File::new(&format!("{PAYMENTS}\na,2026-01-01T10:00:00Z,g1,0.9,1,0\nb,2026-01-01T11:00:00Z,g1,0.95,1,0\nc,2026-01-01T12:00:00Z,g2,0.8,1,0\nd,2026-01-02T10:00:00Z,g3,0.7,1,0\n"));
        let w = window("2026-01-01", "2026-01-03", 1);
        let payments = load_payments(&f.0, &w, 41).unwrap();
        let thresholds = freeze(&payments, 2);
        assert_eq!(thresholds[0], 0.8); // the best payment of g1 and of g2
        let [served, ..] = select(&payments, &thresholds, 1);
        assert_eq!(served.reviews.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["a"]);
        assert_eq!(json!(served.by_day), json!({"2026-01-01": 1, "2026-01-02": 0}));
        let id = "rehearsal-000001";
        assert_eq!(random_score(41, id), random_score(41, id));
        assert!((0.0..1.0).contains(&random_score(-1, id)) && random_score(41, id) != random_score(42, id));
    }

    #[test]
    fn a_policy_needs_every_threshold_and_a_positive_whole_budget() {
        let policy = |change: Value| {
            let mut v = json!({"validation_end_utc_exclusive": "2026-08-01", "random_seed": 41, "reviews_per_utc_day": 1,
                "thresholds": {"served": 0.5, "amount_usd": 0.5, "velocity": 0.5, "random": 0.5}});
            v.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
            read_policy(&File::new(&v.to_string()).0)
        };
        assert_eq!(policy(json!({})).unwrap().budget, 1);
        for budget in [json!(null), json!(true), json!(0), json!(-1), json!(1.0), json!("1")] {
            assert!(policy(json!({"reviews_per_utc_day": budget})).err().unwrap().contains("reviews_per_utc_day"));
        }
        for change in [json!({"random_seed": 1.5}), json!({"thresholds": {"served": 0.5}}), json!({"validation_end_utc_exclusive": "soon"}),
            json!({"thresholds": {"served": 0.5, "amount_usd": 0.5, "velocity": 0.5, "random": 1.5}})] {
            assert!(policy(change.clone()).is_err(), "{change}");
        }
    }
}

//! Signed ingest webhook (/api/v2/events/payment): signature, freshness, idempotency, the inline action (alert and
//! ledger entry) and the durable store. The Redis test is skipped when redis-server is not installed.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use tower::ServiceExt;

mod common;

const SECRET: &str = "test-webhook-secret-0123456789";
const PREVIOUS: &str = "old-webhook-secret-0123456789";

fn app() -> (axum::Router, rusetect_server::AppRef) {
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    std::env::set_var("RUSETECT_WEBHOOK_SECRET_PREVIOUS", PREVIOUS);
    let shared = rusetect_server::new_shared();
    (rusetect_server::build_app(shared.clone()), shared)
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn sign(ts: i64, body: &str, secret: &str) -> String {
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    m.update(format!("{ts}.{body}").as_bytes());
    format!("v1={}", hex::encode(m.finalize().into_bytes()))
}

/// POST a signed event; returns (status, body, replayed header).
async fn send(app: &axum::Router, body: &Value, ts: i64, sig: Option<String>) -> (StatusCode, Value, bool) {
    let raw = body.to_string();
    let sig = sig.unwrap_or_else(|| sign(ts, &raw, SECRET));
    let req = Request::builder().method("POST").uri("/api/v2/events/payment").header("content-type", "application/json")
        .header("x-rusetect-timestamp", ts.to_string()).header("x-rusetect-signature", sig).body(Body::from(raw)).unwrap();
    let r = app.clone().oneshot(req).await.unwrap();
    let (st, replayed) = (r.status(), r.headers().get("idempotent-replayed").is_some());
    let b = r.into_body().collect().await.unwrap().to_bytes();
    (st, serde_json::from_slice(&b).unwrap_or(Value::Null), replayed)
}

async fn get(app: &axum::Router, path: &str) -> Value {
    let r = app.clone().oneshot(Request::builder().uri(path).body(Body::empty()).unwrap()).await.unwrap();
    serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

async fn status_of(app: &axum::Router, req: Request<Body>) -> (StatusCode, Value) {
    let r = app.clone().oneshot(req).await.unwrap();
    let st = r.status();
    (st, serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap_or(Value::Null))
}

fn review(aid: &str, key: &str, action: &str, nonce: &str) -> Request<Body> {
    Request::builder().method("POST").uri(format!("/api/v2/alerts/{aid}/review")).header("content-type", "application/json")
        .header("x-analyst-key", key).header("x-nonce", nonce).body(Body::from(json!({"action": action}).to_string())).unwrap()
}

async fn post(app: &axum::Router, path: &str, body: Value) -> Value {
    let req = Request::builder().method("POST").uri(path).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
    serde_json::from_slice(&app.clone().oneshot(req).await.unwrap().into_body().collect().await.unwrap().to_bytes()).unwrap()
}

fn event(id: &str, acct: &str) -> Value {
    json!({"event_id": id, "timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": acct, "to_bank": "011", "to_account": "LM1",
           "amount_paid": 9000, "payment_format": "ACH"})
}

fn auth(ts: f64, amount: f64) -> Value {
    json!({"user_id": "live-user", "ts": ts, "device": {"device_id": "attacker-phone", "platform": "android", "sim_change_hours": 1.0},
           "network": {"ip": "49.229.31.106", "city": "Mumbai", "lat": 19.07, "lon": 72.87},
           "behaviour": {"time_to_submit_s": 20, "input_events": 30}, "transaction": {"amount": amount, "payee_id": "mule-9"}})
}

/// A first event from a never-seen device is challenged; after the challenge fails, the next event is blocked.
async fn blocked_event(app: &axum::Router, tag: &str) -> Value {
    let mut e1 = event(&format!("{tag}-1"), &format!("{tag}A"));
    e1["auth"] = auth(1.767e9, 60000.0);
    let (s, r1, _) = send(app, &e1, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{r1}");
    assert_eq!(r1["account_takeover"]["decision"], "challenge", "{r1}");
    assert_ne!(r1["action"], "allow", "a challenge asks for verification at least");
    let v = post(app, "/api/v2/challenge/verify", json!({"decision_id": r1["account_takeover"]["decision_id"], "passed": false})).await;
    assert_eq!(v["decision"], "block", "{v}");
    let mut e2 = event(&format!("{tag}-2"), &format!("{tag}A"));
    e2["timestamp"] = json!("2022-09-09 10:05");
    e2["auth"] = auth(1.767e9 + 60.0, 100.0);
    let (s, r2, _) = send(app, &e2, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{r2}");
    r2
}

#[tokio::test]
async fn valid_signature_is_accepted_and_a_replay_returns_the_stored_result() {
    let (app, shared) = app();
    let e = event("evt-1", "LV1");
    let (s, r, replayed) = send(&app, &e, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert!(!replayed);
    assert!(["allow", "verify", "hold", "block"].contains(&r["action"].as_str().unwrap()), "{r}");
    assert_eq!((r["event_id"].as_str(), r["source"].as_str(), r["durable"].as_bool()), (Some("evt-1"), Some("live"), Some(false)));
    assert!(r["ledger"]["hash"].is_string());
    // the same event again (fresh timestamp and signature, as a sender's retry would be): the stored result, no re-scoring
    let (s, again, replayed) = send(&app, &e, now(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(replayed);
    assert_eq!(again, r);
    {
        let st = shared.state.lock().unwrap();
        assert_eq!(st.desk.log.iter().filter(|x| x["type"] == "live_decision").count(), 1, "one ledger entry");
        assert_eq!(st.engine.as_ref().unwrap().n_seen, 1, "account state written once");
    }
    let live = get(&app, "/api/v2/live").await;
    assert_eq!(live["events"].as_array().unwrap().len(), 1);
    assert_eq!(live["events"][0]["event_id"], "evt-1");
}

/// The band filter takes the documented values (verify, hold, block) and splits the queue by the shown decision, also for
/// alerts whose stored display score calls every hold and recommended block "analyst hold"; that name still filters.
#[tokio::test]
async fn alert_band_filter_matches_the_shown_decision() {
    let (app, _) = app();
    let f = get(&app, "/api/v2/fixtures/mule").await;
    for (i, amt) in f["deposits_inr"].as_array().unwrap().iter().enumerate() {
        post(&app, "/api/v2/assess", json!({"timestamp": format!("2022-09-09 10:{i:02}"), "from_bank": "070", "from_account": format!("BF{i}"), "to_bank": "011",
             "to_account": "BFM", "amount_paid": amt, "payment_currency": "Rupee", "payment_format": "ACH", "message": f["victim_message_for_V01"], "consent": i == 0})).await;
    }
    blocked_event(&app, "band").await;
    let all = get(&app, "/api/v2/alerts").await["alerts"].as_array().unwrap().clone();
    let ids = |keep: &dyn Fn(&Value) -> bool| all.iter().filter(|a| keep(a)).map(|a| a["alert_id"].clone()).collect::<Vec<_>>();
    let mut n = 0;
    for (band, shown) in [("hold", "Hold for analyst"), ("block", "Hold + recommend block"), ("verify", "Step-up verification")] {
        let want = ids(&|a| a["shown_decision"] == shown);
        assert!(!want.is_empty(), "the test needs an alert shown as {shown}: {all:?}");
        let got = get(&app, &format!("/api/v2/alerts?band={band}")).await;
        assert_eq!(got["alerts"].as_array().unwrap().iter().map(|a| a["alert_id"].clone()).collect::<Vec<_>>(), want, "band={band}");
        n += want.len();
    }
    assert_eq!(n, all.len(), "every alert has exactly one band");
    let stored = ids(&|a| a["assessed"]["risk_score"]["band"] == "analyst hold");
    assert!(!stored.is_empty());
    assert_eq!(get(&app, "/api/v2/alerts?band=analyst%20hold").await["total"], stored.len());
}

#[tokio::test]
async fn bad_signature_and_stale_timestamp_are_refused() {
    let (app, shared) = app();
    let e = event("evt-bad", "LV2");
    let raw = e.to_string();
    let (s, _, _) = send(&app, &e, now(), Some(sign(now(), &raw, "another-secret-0123456789"))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "wrong secret");
    let (s, _, _) = send(&app, &e, now(), Some(sign(now(), &raw.replace("9000", "9001"), SECRET))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "body changed after signing");
    let (s, _, _) = send(&app, &e, now(), Some("v1=zz".into())).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "malformed");
    let stale = now() - 301;
    let (s, r, _) = send(&app, &e, stale, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "correctly signed but older than 5 minutes");
    assert!(r["detail"].as_str().unwrap().contains("5 minutes"));
    let (s, _, _) = send(&app, &e, now() + 301, None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED, "too far in the future");
    let mut no_id = e.clone();
    no_id.as_object_mut().unwrap().remove("event_id");
    assert_eq!(send(&app, &no_id, now(), None).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    // an unknown rail or currency is accepted (unscored) only as a name: not empty, 64 characters at most, no control characters
    for (field, v) in [("payment_format", json!("")), ("payment_format", json!("U".repeat(65))), ("payment_currency", json!("IN\nR")),
                       ("receiving_currency", json!("\u{7f}")), ("payment_format", json!(7))] {
        let mut bad = e.clone();
        bad[field] = v;
        assert_eq!(send(&app, &bad, now(), None).await.0, StatusCode::UNPROCESSABLE_ENTITY, "{field} {}", bad[field]);
    }
    let mut no_format = e.clone();
    no_format.as_object_mut().unwrap().remove("payment_format");
    assert_eq!(send(&app, &no_format, now(), None).await.0, StatusCode::UNPROCESSABLE_ENTITY, "the format is still required");
    assert_eq!(shared.state.lock().unwrap().engine.as_ref().unwrap().n_seen, 0, "nothing was scored");
}

#[tokio::test]
async fn block_decision_opens_an_alert_and_a_ledger_entry() {
    let (app, shared) = app();
    let r = blocked_event(&app, "blk").await;
    assert_eq!((r["action"].as_str(), r["account_takeover"]["decision"].as_str()), (Some("block"), Some("block")), "{r}");
    assert_eq!(r["final_decision"], "Block + STR draft");
    let aid = r["alert_id"].as_str().expect("alert opened").to_string();
    let st = shared.state.lock().unwrap();
    let a = &st.desk.alerts[&aid];
    assert_eq!((a["status"].as_str(), a["event_id"].as_str()), (Some("open"), Some("blk-2")));
    let entry = st.desk.log.iter().find(|x| x["type"] == "live_decision" && x["event_id"] == "blk-2").expect("ledger entry");
    assert_eq!((entry["action"].as_str(), entry["alert_id"].as_str()), (Some("block"), Some(aid.as_str())));
    assert_eq!(entry["hash"], r["ledger"]["hash"]);
    // the ledger position is the entry's place in the log, not the event's store-wide sequence (kept as event_seq)
    let pos = st.desk.log.iter().position(|x| x["hash"] == entry["hash"]).unwrap() + 1;
    assert_eq!(r["ledger"]["seq"], json!(pos));
    assert_eq!(entry["event_seq"], r["seq"]);
    assert_ne!(r["ledger"]["seq"], r["seq"], "alert and earlier entries put the ledger ahead of the event sequence");
    assert!(st.desk.verify_chain());
}

/// An event on `acct` whose rail and currency the models never saw.
fn upi_event(id: &str, acct: &str) -> Value {
    let mut e = event(id, acct);
    e["timestamp"] = json!("2022-09-09 10:02");
    e["payment_format"] = json!("UPI");
    e["receiving_currency"] = json!("Dirham");
    e
}

/// The model abstains on an unknown rail or currency: `app` (same store kind as `clean`) stores the event unscored, nothing
/// reads it as an allow, a hold or an alert, and the next payment on the pair scores as in `clean`, which never got it.
async fn check_abstention(clean: &axum::Router, app: &axum::Router, shared: &rusetect_server::AppRef) {
    let (a, b) = pair_events("UN");
    assert_eq!((send(clean, &a, now(), None).await.0, send(app, &a, now(), None).await.0), (StatusCode::OK, StatusCode::OK));
    let e = upi_event("UN-upi", "UN");
    let (s, r, replayed) = send(app, &e, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{r}");
    assert_eq!((r["action"].as_str(), r["final_decision"].as_str(), r["payment_decision"].as_str()), (Some("shadow_review"), Some("Not scored"), Some("Not scored")), "{r}");
    assert_eq!(r["unscored"], "the payment model was not trained on payment_format \"UPI\", receiving_currency \"Dirham\"");
    assert!(r["risk"].is_null() && r["alert_id"].is_null() && r["context_band"].is_null(), "{r}");
    assert!(r["ledger"]["hash"].is_string(), "{r}");
    assert_eq!(send(app, &e, now(), None).await, (StatusCode::OK, r.clone(), true), "a repeat is a replay");
    let (s, want, _) = send(clean, &b, now(), None).await;
    let (_, got, _) = send(app, &b, now(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_ne!(want["action"], "allow", "the pair window raises the second payment: {want}");
    for k in ["action", "final_decision", "payment_decision", "risk", "context_band", "reasons", "unscored"] {
        assert_eq!(got[k], want[k], "{k}: scored as if the unscored event never came");
    }
    assert!(shared.state.lock().unwrap().desk.verify_chain());
    // every reader keeps it apart from allowed and from flagged payments
    let (d, dc) = (get(app, "/api/v2/dashboard").await, get(clean, "/api/v2/dashboard").await);
    assert_eq!(d["payments"]["by_band"]["value"]["shadow_review"], 1, "{d}");
    assert_eq!(d["payments"]["by_band"]["value"]["allow"], dc["payments"]["by_band"]["value"]["allow"]);
    assert_eq!((&d["payments"]["flagged"], &d["alerts"]["total"]), (&dc["payments"]["flagged"], &dc["alerts"]["total"]));
    assert_eq!(get(app, "/api/v2/drift").await["window"]["size"], get(clean, "/api/v2/drift").await["window"]["size"]);
    let t = get(app, "/api/v2/transactions/UN-upi").await;
    assert_eq!((&t["risk"]["band"], &t["risk"]["score"], &t["transaction"]["unscored"]), (&json!("shadow_review"), &Value::Null, &r["unscored"]), "{t}");
    assert_eq!(t["beneficiary_history"]["flagged_payments"], 1, "only the raised payment: {t}");
    assert_eq!(get(app, "/api/v2/transactions?band=shadow_review").await["total"], 1);
    let seed = |g: Value| g["nodes"].as_array().unwrap().iter().find(|n| n["seed"] == true).unwrap().clone();
    let (g, gc) = (seed(get(app, "/api/v2/graph?account=UN").await), seed(get(clean, "/api/v2/graph?account=UN").await));
    assert_eq!((&g["sent"], &g["flagged_payments"]), (&json!(3), &gc["flagged_payments"]));
    // the feed by action; ordinary payments do not push the unscored event out of its list
    for i in 0..200 {
        assert_eq!(send(app, &event(&format!("UN-f{i}"), &format!("UNF{i}")), now(), None).await.0, StatusCode::OK);
    }
    let shadow = get(app, "/api/v2/live?action=shadow_review").await;
    assert_eq!(shadow["events"], json!([r]));
    for action in ["allow", "verify", "hold", "block"] {
        let v = get(app, &format!("/api/v2/live?action={action}")).await;
        assert!(v["events"].as_array().unwrap().iter().all(|x| x["action"] == action), "{action}");
    }
    let req = Request::builder().uri("/api/v2/live?action=approve").body(Body::empty()).unwrap();
    assert_eq!(status_of(app, req).await.0, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn an_unknown_rail_is_stored_unscored_in_memory() {
    let ((clean, _), (app, shared)) = (app(), app());
    check_abstention(&clean, &app, &shared).await;
    assert_eq!(shared.state.lock().unwrap().engine.as_ref().unwrap().n_seen, 202, "all but the unscored event");
    // the interactive routes still refuse it
    let req = Request::builder().method("POST").uri("/api/v2/assess").header("content-type", "application/json").body(Body::from(upi_event("x", "UN").to_string())).unwrap();
    assert_eq!(status_of(&app, req).await.0, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn an_unknown_rail_is_stored_unscored_in_redis() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let ((clean, _, _), (app, shared, du)) = (redis_instance(&r, "uc:"), redis_instance(&r, "un:"));
    check_abstention(&clean, &app, &shared).await;
    let ledger: Vec<String> = redis::cmd("LRANGE").arg("un:live:ledger").arg(0).arg(-1).query(&mut con).unwrap();
    let entry: Vec<Value> = ledger.iter().map(|x| serde_json::from_str::<Value>(x).unwrap()).filter(|x| x["event_id"] == "UN-upi").collect();
    assert_eq!((entry.len(), &entry[0]["action"], &entry[0]["seq"]), (1, &json!("shadow_review"), &Value::Null), "{entry:?}");
    assert!(entry[0]["unscored"].is_string());
    // accounts named only by an unscored event leave no account state, and a feed write that failed is completed by the replay
    let e = upi_event("UN-upi2", "UNONLY");
    du.fail_next_commit(5);
    assert_eq!(send(&app, &e, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (s, _, replayed) = send(&app, &e, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, true));
    assert_eq!(get(&app, "/api/v2/live?action=shadow_review").await["events"].as_array().unwrap().len(), 2);
    assert_eq!(redis::cmd("KEYS").arg("un:*UNONLY*").query::<Vec<String>>(&mut con).unwrap(), Vec::<String>::new());
}

/// The account-takeover check still runs on an unscored event: it can raise it, which opens an alert, but there is still no score.
#[tokio::test]
async fn account_takeover_raises_an_unscored_event() {
    let mem = app();
    let r = redis_server();
    let mut apps = vec![mem];
    if let Some(r) = &r {
        let (a, s, _) = redis_instance(r, "up:");
        apps.push((a, s));
    }
    for (app, _) in apps {
        let mut e = upi_event("UP-1", "UP");
        e["auth"] = auth(1.767e9, 60000.0);
        let (s, r, _) = send(&app, &e, now(), None).await;
        assert_eq!((s, r["account_takeover"]["raised"].as_bool()), (StatusCode::OK, Some(true)), "{r}");
        assert_eq!((r["action"].as_str(), r["final_decision"].as_str(), r["payment_decision"].as_str()), (Some("verify"), Some("Step-up verification"), Some("Not scored")));
        assert!(r["risk"].is_null() && r["unscored"].is_string(), "{r}");
        let aid = r["alert_id"].as_str().expect("an alert");
        let draft = get(&app, &format!("/api/v2/alerts/{aid}/str")).await;
        assert!(draft["sections"]["D_grounds_of_suspicion"][0].as_str().unwrap().starts_with("no payment score"), "{draft}");
        assert_eq!(get(&app, "/api/v2/live?action=shadow_review").await["events"], json!([]), "it has a decision and an alert");
        assert_eq!(get(&app, "/api/v2/live?action=verify").await["events"].as_array().unwrap().len(), 1);
        // the same check on a scored allow: the draft does not blame the payment score
        let mut e = event("UP-2", "UP2");
        e["auth"] = auth(1.767e9, 60000.0);
        let (_, r, _) = send(&app, &e, now(), None).await;
        assert_eq!((r["payment_decision"].as_str(), r["account_takeover"]["raised"].as_bool()), (Some("Approve"), Some(true)), "{r}");
        let draft = get(&app, &format!("/api/v2/alerts/{}/str", r["alert_id"].as_str().unwrap())).await;
        assert!(draft["sections"]["D_grounds_of_suspicion"][0].as_str().unwrap().ends_with("raised by the account-takeover check alone"), "{draft}");
    }
}

/// With Redis the alert keeps the context band but not the checks behind it: the STR draft still names what raised it.
#[tokio::test]
async fn an_alert_raised_by_context_in_redis_is_not_blamed_on_the_payment_score() {
    let Some(r) = redis_server() else { return };
    let (app, _, _) = redis_instance(&r, "cx:");
    // five payers, then their payee pays most of it on within a minute
    for i in 0..5 {
        let mut e = event(&format!("CX-{i}"), &format!("CXP{i}"));
        (e["to_account"], e["amount_paid"]) = (json!("CXM"), json!(100));
        send(&app, &e, now(), None).await;
    }
    let mut e = event("CX-out", "CXM");
    (e["from_bank"], e["to_bank"], e["timestamp"], e["amount_paid"]) = (json!("011"), json!("012"), json!("2022-09-09 10:01"), json!(98));
    let (_, r, _) = send(&app, &e, now(), None).await;
    assert_eq!((&r["payment_decision"], &r["context_band"], &r["action"]), (&json!("Approve"), &json!("MEDIUM"), &json!("verify")), "{r}");
    let draft = get(&app, &format!("/api/v2/alerts/{}/str", r["alert_id"].as_str().unwrap())).await;
    let grounds = draft["sections"]["D_grounds_of_suspicion"][0].as_str().unwrap();
    assert!(grounds.starts_with("raised by the context checks (context band MEDIUM") && !grounds.contains("score"), "{draft}");
    assert!(draft["summary"].as_str().unwrap().contains(&format!("(context band MEDIUM). Grounds: {grounds}.")), "{draft}");
}

#[tokio::test]
async fn demo_reset_is_refused_once_live_events_exist() {
    let (app, shared) = app();
    let r = blocked_event(&app, "rst").await;
    let req = || Request::builder().method("POST").uri("/api/v2/demo/reset?warm=false").body(Body::empty()).unwrap();
    let (s, body) = status_of(&app, req()).await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
    assert!(body["detail"].as_str().unwrap().contains("live events"));
    let st = shared.state.lock().unwrap();
    assert!(st.desk.alerts.contains_key(r["alert_id"].as_str().unwrap()), "the live alert is kept");
}

#[test]
fn extreme_timestamps_are_refused_without_overflow() {
    for ts in [i64::MIN.to_string(), i64::MAX.to_string()] {
        let e = rusetect_server::live::verify_signature(&[b"k"], Some(&ts), Some("v1=00"), b"{}", 1_700_000_000).unwrap_err();
        assert_eq!(e.status, 401);
    }
    let e = rusetect_server::live::verify_signature(&[b"k"], Some("0"), Some("v1=00"), b"{}", i64::MIN).unwrap_err();
    assert_eq!(e.status, 401);
}

/// Memory mode never forgets an event id: once its idempotency store is full a new id is refused with nothing committed,
/// and every known id still replays (a forgotten id would be scored again on a re-send, as a rehearsal re-send showed).
#[tokio::test]
async fn memory_mode_refuses_new_events_when_its_idempotency_store_is_full() {
    let (app, shared) = app();
    shared.state.lock().unwrap().live.max_events = Some(2);
    for i in 0..2 {
        assert_eq!(send(&app, &event(&format!("cap-{i}"), &format!("CAP{i}")), now(), None).await.0, StatusCode::OK);
    }
    let seq = get(&app, "/api/v2/audit").await["entries"].as_array().map(|a| a.len()).expect("audit entries");
    let (st, body, _) = send(&app, &event("cap-2", "CAP2"), now(), None).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(get(&app, "/api/v2/audit").await["entries"].as_array().map(|a| a.len()), Some(seq), "nothing committed");
    for i in 0..2 {
        let (st, _, replayed) = send(&app, &event(&format!("cap-{i}"), &format!("CAP{i}")), now(), None).await;
        assert!(st == StatusCode::OK && replayed, "cap-{i} still replays");
    }
}

#[tokio::test]
async fn memory_fallback_reports_not_durable() {
    let (app, _) = app();
    let h = get(&app, "/api/health").await;
    assert_eq!((h["durable"].as_bool(), h["store"]["kind"].as_str()), (Some(false), Some("memory")));
    assert_eq!(get(&app, "/api/v2/live").await["durable"], false);
    assert_eq!(h["ready"], true, "memory mode is ready once the engine is loaded");
}

#[tokio::test]
async fn previous_secret_is_accepted_during_rotation() {
    let (app, _) = app();
    let e = event("evt-rot-1", "ROT1");
    let ts = now();
    let (s, r, _) = send(&app, &e, ts, Some(sign(ts, &e.to_string(), PREVIOUS))).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let (s, _, _) = send(&app, &event("evt-rot-2", "ROT2"), ts, Some(sign(ts, &event("evt-rot-2", "ROT2").to_string(), "a-third-secret-not-configured"))).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
}

struct Redis(Child, String);

impl Drop for Redis {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

fn redis_server() -> Option<Redis> {
    common::redis_server().map(|(child, url)| Redis(child, url))
}

#[tokio::test]
async fn redis_store_commits_durably_and_dedupes_across_instances() {
    let Some(r) = redis_server() else { return };
    let instance = || {
        let (app, shared) = app();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "t:").unwrap();
        app
    };
    let (a, b) = (instance(), instance());
    assert_eq!(get(&a, "/api/health").await["durable"], true);
    let e = event("evt-r1", "RV1");
    let (s, first, _) = send(&a, &e, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{first}");
    assert_eq!((first["durable"].as_bool(), first["store"].as_str()), (Some(true), Some("redis")));
    // a second function instance (a cold start) sees the stored result: no second scoring, no second write
    let (s, again, replayed) = send(&b, &e, now(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(replayed);
    assert_eq!(again, first);
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let out_n: i64 = redis::cmd("HGET").arg("t:a:{070|RV1}").arg("out_n").query(&mut con).unwrap();
    assert_eq!(out_n, 1, "account state written once");
    let n: i64 = redis::cmd("LLEN").arg("t:live:ledger").query(&mut con).unwrap();
    assert_eq!(n, 1);
    // the block path: alert and ledger entry in Redis; the feed is shared by every instance
    let blk = blocked_event(&a, "rblk").await;
    assert_eq!(blk["action"], "block", "{blk}");
    let aid = blk["alert_id"].as_str().unwrap();
    let alert: String = redis::cmd("HGET").arg("t:live:alerts").arg(aid).query(&mut con).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&alert).unwrap()["event_id"], "rblk-2");
    let ledger: Vec<String> = redis::cmd("LRANGE").arg("t:live:ledger").arg(0).arg(-1).query(&mut con).unwrap();
    assert!(ledger.iter().any(|x| x.contains("\"rblk-2\"") && x.contains("\"block\"")));
    let feed = get(&b, "/api/v2/live").await;
    assert_eq!(feed["events"].as_array().unwrap().len(), 3);
    assert_eq!(feed["events"][0]["event_id"], "rblk-2");
    // the ledger list is capped
    let n_ledger: i64 = redis::cmd("LLEN").arg("t:live:ledger").query(&mut con).unwrap();
    assert!(n_ledger as usize <= rusetect_server::live::LEDGER_MAX);
    // another instance lists the durable alert and reviews it; the action is written back to Redis
    let listed = get(&b, "/api/v2/alerts").await;
    assert!(listed["alerts"].as_array().unwrap().iter().any(|x| x["alert_id"] == aid), "{listed}");
    let (s, acted) = status_of(&b, review(aid, "demo-analyst-1", "approve_block", "nonce-redis-1")).await;
    assert_eq!((s, acted["status"].as_str()), (StatusCode::OK, Some("block_pending_second_approval")), "{acted}");
    let stored: String = redis::cmd("HGET").arg("t:live:alerts").arg(aid).query(&mut con).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap()["status"], "block_pending_second_approval");
    // the first instance sees that approval: the same analyst cannot approve twice, a second one completes the block
    assert_eq!(status_of(&a, review(aid, "demo-analyst-1", "approve_block", "nonce-redis-2")).await.0, StatusCode::BAD_REQUEST);
    let (s, done) = status_of(&a, review(aid, "demo-analyst-2", "approve_block", "nonce-redis-3")).await;
    assert_eq!((s, done["status"].as_str()), (StatusCode::OK, Some("blocked")), "{done}");
}

#[tokio::test]
async fn redis_failures_release_the_claim_or_keep_an_applied_commit() {
    let Some(r) = redis_server() else { return };
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "f:").unwrap();
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    // scoring fails (an account key of the wrong type): the claim is released, so the sender's retry is processed
    redis::cmd("SET").arg("f:a:{070|FV1}").arg("x").query::<()>(&mut con).unwrap();
    let (s, _, _) = send(&app, &event("evt-f1", "FV1"), now(), None).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
    let claim: Option<String> = redis::cmd("GET").arg("f:live:ev:evt-f1").query(&mut con).unwrap();
    assert_eq!(claim, None, "claim released");
    redis::cmd("DEL").arg("f:a:{070|FV1}").query::<()>(&mut con).unwrap();
    let (s, ok, replayed) = send(&app, &event("evt-f1", "FV1"), now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{ok}");
    // a side-record key of the wrong type (the feed): the commit writes nothing, not even the result, so the answer is a
    // 503 rather than a success with a missing feed record; the claim is released and, once the key is fixed, the
    // retry is processed (not a replay) and leaves one ledger entry
    redis::cmd("SET").arg("f:live:feed").arg("x").query::<()>(&mut con).unwrap();
    let (s, _, _) = send(&app, &event("evt-f2", "FV2"), now(), None).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(redis::cmd("GET").arg("f:live:ev:evt-f2").query::<Option<String>>(&mut con).unwrap(), None, "nothing stored");
    redis::cmd("DEL").arg("f:live:feed").query::<()>(&mut con).unwrap();
    let (s, first, replayed) = send(&app, &event("evt-f2", "FV2"), now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{first}");
    let (s, again, replayed) = send(&app, &event("evt-f2", "FV2"), now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, true));
    assert_eq!(again, first);
    let n: i64 = redis::cmd("LLEN").arg("f:live:ledger").query(&mut con).unwrap();
    assert_eq!(n, 2, "one ledger entry per event");
    // a dropped connection is reopened once, without a PING per request
    redis::cmd("CLIENT").arg("KILL").arg("TYPE").arg("normal").arg("SKIPME").arg("yes").query::<i64>(&mut con).unwrap();
    let (s, _, _) = send(&app, &event("evt-f3", "FV3"), now(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(get(&app, "/api/health").await["store"]["reachable"], true);
}

/// Redis down: the webhook fails closed (503 + Retry-After, the event is not committed or marked seen, /api/health says
/// not ready), and once Redis is back the same event is scored and committed, not lost.
#[tokio::test]
async fn redis_outage_fails_closed_and_recovers() {
    let Some(mut r) = redis_server() else { return };
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "o:").unwrap();
    let (s, _, _) = send(&app, &event("evt-o1", "OV1"), now(), None).await;
    assert_eq!(s, StatusCode::OK);
    let _ = r.0.kill();
    let _ = r.0.wait();
    let e = event("evt-o2", "OV2");
    let (raw, ts) = (e.to_string(), now());
    let req = Request::builder().method("POST").uri("/api/v2/events/payment").header("content-type", "application/json")
        .header("x-rusetect-timestamp", ts.to_string()).header("x-rusetect-signature", sign(ts, &raw, SECRET)).body(Body::from(raw)).unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resp.headers().get("retry-after").and_then(|v| v.to_str().ok()), Some(rusetect_server::RETRY_AFTER_S));
    let h = get(&app, "/api/health").await;
    assert_eq!((h["ready"].as_bool(), h["durable"].as_bool()), (Some(false), Some(false)), "{h}");
    // Redis returns on the same port: the retry of the refused event is processed (not a replay), and health recovers
    let port = r.1.trim_end_matches("/0").rsplit(':').next().unwrap().to_string();
    r.0 = Command::new("redis-server").args(["--port", &port, "--save", "", "--appendonly", "no"]).stdout(Stdio::null()).spawn().unwrap();
    assert!(common::answers(&mut r.0, &r.1), "Redis is back");
    let (s, body, replayed) = send(&app, &e, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{body}");
    assert_eq!(body["durable"], true);
    assert_eq!(get(&app, "/api/health").await["ready"], true);
}

/// The routes that decide from this instance's memory answer 503 with Retry-After, no decision, whenever the store takes no
/// write: dead, hung, full or a read-only replica. No other request notices the fault first. They answer again afterwards.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_route_decides_on_a_payment_or_a_login_unless_the_store_takes_writes() {
    let Some(mut r) = redis_server() else { return };
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    let mut state = rusetect_server::AppState::load();
    state.live = rusetect_server::live::Live::redis(&r.1, "nd:").unwrap();
    let app = rusetect_server::build_app(std::sync::Arc::new(rusetect_server::Shared::new(state)));
    let mut pay = event("unused", "ND1");
    pay.as_object_mut().unwrap().remove("event_id");
    let routes = [("/api/v2/payment", pay.clone()), ("/api/v2/assess", pay.clone()), ("/api/v2/payments/batch", json!([pay])),
                  ("/api/v2/authenticate", auth(1.767e9, 600.0)), ("/api/v2/challenge/verify", json!({"decision_id": "none", "passed": true})),
                  ("/api/v2/payments/confirm", json!({"account": "none", "pin": "2468"})), ("/api/v2/identity/check", json!({})),
                  ("/api/v2/alerts/none/reverify", json!({}))];
    let ask = |path: &'static str, body: Value| {
        let app = app.clone();
        async move {
            let req = Request::builder().method("POST").uri(path).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
            let resp = app.oneshot(req).await.unwrap();
            (resp.status(), resp.headers().contains_key("retry-after"))
        }
    };
    let up = |path: &str| if path.ends_with("verify") { StatusCode::NOT_FOUND } else { StatusCode::OK }; // no such challenge or alert
    let (url, pid) = (r.1.clone(), r.0.id().to_string());
    let redis = |args: &[&str]| {
        let mut c = redis::cmd(args[0]);
        args[1..].iter().for_each(|a| { c.arg(*a); });
        c.query::<()>(&mut redis::Client::open(url.as_str()).unwrap().get_connection().unwrap()).unwrap()
    };
    let signal = |s: &str| assert!(Command::new("kill").args([s, &pid]).status().unwrap().success());
    for fault in ["full", "read-only", "hung", "dead"] {
        for (path, body) in &routes {
            assert_eq!(ask(path, body.clone()).await.0, up(path), "{path} before the store is {fault}");
        }
        match fault {
            "full" => redis(&["CONFIG", "SET", "maxmemory", "1"]),
            "read-only" => redis(&["REPLICAOF", "127.0.0.1", "1"]),
            "hung" => signal("-STOP"),
            _ => { r.0.kill().unwrap(); r.0.wait().unwrap(); }
        }
        // one after the other, then all at once, five times over
        for (path, body) in &routes {
            assert_eq!(ask(path, body.clone()).await, (StatusCode::SERVICE_UNAVAILABLE, true), "{path} with the store {fault}");
        }
        let t = std::time::Instant::now();
        let burst: Vec<_> = (0..5).flat_map(|_| routes.iter()).map(|(path, body)| tokio::spawn(ask(path, body.clone()))).collect();
        for b in burst {
            assert_eq!(b.await.unwrap().0, StatusCode::SERVICE_UNAVAILABLE, "a burst with the store {fault}");
        }
        assert!(t.elapsed().as_secs_f64() < 3.0, "requests do not wait one after the other: {:?} with the store {fault}", t.elapsed());
        match fault {
            "full" => redis(&["CONFIG", "SET", "maxmemory", "0"]),
            "read-only" => redis(&["REPLICAOF", "NO", "ONE"]),
            "hung" => signal("-CONT"),
            _ => {}
        }
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await; // a failed test write stands for a second
    }
}

/// An event_id another request is still processing: 409 with Retry-After of the claim's lifetime, and nothing written.
#[tokio::test]
async fn a_claimed_event_is_a_409_with_retry_after() {
    let Some(r) = redis_server() else { return };
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "ra:").unwrap();
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    redis::cmd("SET").arg("ra:live:ev:evt-ra").arg("pending:77").query::<()>(&mut con).unwrap();
    let e = event("evt-ra", "RA1");
    let (raw, ts) = (e.to_string(), now());
    let req = Request::builder().method("POST").uri("/api/v2/events/payment").header("content-type", "application/json")
        .header("x-rusetect-timestamp", ts.to_string()).header("x-rusetect-signature", sign(ts, &raw, SECRET)).body(Body::from(raw)).unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    let ra = rusetect_server::live::CLAIM_TTL_S.to_string();
    assert_eq!(resp.headers().get("retry-after").and_then(|v| v.to_str().ok()), Some(ra.as_str()));
    assert_eq!(llen(&mut con, "ra:live:ledger"), 0);
    let claim: Option<String> = redis::cmd("GET").arg("ra:live:ev:evt-ra").query(&mut con).unwrap();
    assert_eq!(claim.as_deref(), Some("pending:77"), "another request's claim is left alone");
}

fn llen(con: &mut redis::Connection, k: &str) -> i64 {
    redis::cmd("LLEN").arg(k).query(con).unwrap()
}

fn get_int(con: &mut redis::Connection, k: &str) -> i64 {
    redis::cmd("GET").arg(k).query::<Option<i64>>(con).unwrap().unwrap_or(0)
}

/// 32 concurrent sends of one event_id: one is scored and committed, the others wait (409) or replay it unchanged; a
/// replay does not take a sequence number.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_duplicates_commit_once() {
    let Some(r) = redis_server() else { return };
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "cd:").unwrap();
    let e = event("evt-dup", "CD1");
    let tasks: Vec<_> = (0..32).map(|_| {
        let (app, e) = (app.clone(), e.clone());
        tokio::spawn(async move { send(&app, &e, now(), None).await })
    }).collect();
    let mut res = vec![];
    for t in tasks {
        res.push(t.await.unwrap());
    }
    let first: Vec<&Value> = res.iter().filter(|(s, _, rp)| *s == StatusCode::OK && !rp).map(|x| &x.1).collect();
    assert_eq!(first.len(), 1, "exactly one non-replayed 200");
    for (s, b, rp) in &res {
        assert!(*s == StatusCode::CONFLICT || (*s == StatusCode::OK && (!rp || b == first[0])), "{s} {b}");
    }
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    assert_eq!(llen(&mut con, "cd:live:ledger"), 1);
    let out_n: i64 = redis::cmd("HGET").arg("cd:a:{070|CD1}").arg("out_n").query(&mut con).unwrap();
    assert_eq!(out_n, 1, "account state written once");
    assert_eq!(get_int(&mut con, "cd:live:seq"), 1);
    let (s, again, replayed) = send(&app, &e, now(), None).await;
    assert_eq!((s, replayed, &again), (StatusCode::OK, true, first[0]));
    assert_eq!(get_int(&mut con, "cd:live:seq"), 1, "a replay does not advance live:seq");
}

/// 200 events from 16 concurrent senders, a quarter from one payer, some raised by the account-takeover check: sequence numbers are unique
/// and gap-free, every event has one ledger entry, the shared payer's count is exact, and the chained entries reach
/// live:ledger in chain order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_events_keep_ledger_and_state_consistent() {
    let Some(r) = redis_server() else { return };
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "cc:").unwrap();
    let tasks: Vec<_> = (0..16).map(|t| {
        let app = app.clone();
        tokio::spawn(async move {
            let mut out = vec![];
            for i in (t..200).step_by(16) {
                let mut e = event(&format!("cc-{i}"), &if i % 4 == 0 { "CCSAME".to_string() } else { format!("CC{i}") });
                if i % 10 == 1 {
                    let mut a = auth(1.767e9, 60000.0);
                    a["user_id"] = json!(format!("cc-user-{i}"));
                    e["auth"] = a;
                }
                out.push(send(&app, &e, now(), None).await);
            }
            out
        })
    }).collect();
    let mut res = vec![];
    for t in tasks {
        res.extend(t.await.unwrap());
    }
    assert!(res.iter().all(|(s, _, rp)| *s == StatusCode::OK && !rp), "every event scored once");
    let mut seqs: Vec<u64> = res.iter().map(|x| x.1["seq"].as_u64().unwrap()).collect();
    seqs.sort();
    assert_eq!(seqs, (1..=200).collect::<Vec<u64>>(), "unique and gap-free");
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    assert_eq!(llen(&mut con, "cc:live:ledger"), 200);
    let out_n: i64 = redis::cmd("HGET").arg("cc:a:{070|CCSAME}").arg("out_n").query(&mut con).unwrap();
    assert_eq!(out_n, 50, "the shared payer's count is exact");
    let ledger: Vec<String> = redis::cmd("LRANGE").arg("cc:live:ledger").arg(0).arg(-1).query(&mut con).unwrap();
    let st = shared.state.lock().unwrap();
    let chained: Vec<Value> = ledger.iter().map(|x| serde_json::from_str::<Value>(x).unwrap()).filter(|e| !e["seq"].is_null()).collect();
    assert!(chained.len() >= 20, "the events raised by the account-takeover check are chained: {}", chained.len());
    let mut last = 0;
    for e in &chained {
        let n = e["seq"].as_u64().unwrap();
        assert!(n > last, "chained entries in increasing seq");
        let prev = if n == 1 { "0".repeat(64) } else { st.desk.log[n as usize - 2]["hash"].as_str().unwrap().to_string() };
        assert_eq!(e["prev"].as_str(), Some(prev.as_str()), "prev is the previous hash");
        assert_eq!(e, &st.desk.log[n as usize - 1]);
        last = n;
    }
    assert!(st.desk.verify_chain(), "the desk chain verifies");
}

/// Redis killed under 16 senders: every response is 200 or 503, every 200 has its stored ev: record (Redis persists
/// every write here), and once Redis is back each 503 event is processed on retry, not replayed (unless its commit
/// had been applied before the reply was lost).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_outage_fails_closed() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let Some(mut probe) = redis_server() else { return };
    let port = probe.1.trim_end_matches("/0").rsplit(':').next().unwrap().to_string();
    let _ = probe.0.kill();
    let _ = probe.0.wait();
    let dir = std::env::temp_dir().join(format!("rusetect-outage-{port}"));
    std::fs::create_dir_all(&dir).unwrap();
    let url = format!("redis://127.0.0.1:{port}/0");
    let start = || {
        let mut c = Command::new("redis-server").args(["--port", &port, "--save", "", "--appendonly", "yes", "--appendfsync", "always"])
            .arg("--dir").arg(&dir).stdout(Stdio::null()).spawn().unwrap();
        assert!(common::answers(&mut c, &url), "Redis is up");
        Redis(c, url.clone())
    };
    let mut r = start();
    let (app, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&url, "co:").unwrap();
    let done = std::sync::Arc::new(AtomicUsize::new(0));
    let tasks: Vec<_> = (0..16).map(|t| {
        let (app, done) = (app.clone(), done.clone());
        tokio::spawn(async move {
            let mut out = vec![];
            for k in 0..40 {
                let e = event(&format!("co-{t}-{k}"), &format!("CO{t}"));
                let (s, b, _) = send(&app, &e, now(), None).await;
                done.fetch_add(1, Ordering::Relaxed);
                out.push((e, s, b));
            }
            out
        })
    }).collect();
    while done.load(Ordering::Relaxed) < 48 {
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
    }
    let _ = r.0.kill();
    let _ = r.0.wait();
    let mut res = vec![];
    for t in tasks {
        res.extend(t.await.unwrap());
    }
    assert!(res.iter().all(|x| x.1 == StatusCode::OK || x.1 == StatusCode::SERVICE_UNAVAILABLE), "200 or 503 only");
    assert!(res.iter().any(|x| x.1 == StatusCode::SERVICE_UNAVAILABLE), "the outage was hit");
    r = start();
    let mut con = redis::Client::open(url.as_str()).unwrap().get_connection().unwrap();
    for (e, s, b) in &res {
        let id = e["event_id"].as_str().unwrap();
        let stored: Option<String> = redis::cmd("GET").arg(format!("co:live:ev:{id}")).query(&mut con).unwrap();
        if *s == StatusCode::OK {
            assert_eq!(stored.as_deref().map(|v| serde_json::from_str::<Value>(v).unwrap()).as_ref(), Some(b), "a 200 has its stored record");
            continue;
        }
        let applied = stored.as_deref().is_some_and(|v| !v.starts_with("pending"));
        // an unfinished claim from before the outage expires after CLAIM_TTL_S (60 s): until then the retry is a 409
        let mut tries = 0;
        let (s, body, replayed) = loop {
            let x = send(&app, e, now(), None).await;
            if x.0 != StatusCode::CONFLICT || tries == 70 {
                break x;
            }
            tries += 1;
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        };
        assert_eq!(s, StatusCode::OK, "{body}");
        assert!(!replayed || applied, "a 503 event is processed on retry, not replayed: {id}");
    }
    drop(r);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A second 9000 ACH payment on one pair inside 24 h: the pair window raises it above allow, so it opens an alert.
fn pair_events(acct: &str) -> (Value, Value) {
    let mut b = event(&format!("{acct}-2"), acct);
    b["timestamp"] = json!("2022-09-09 10:05");
    (event(&format!("{acct}-1"), acct), b)
}

/// One process's view of one event: (live alerts for it, live:ledger entries for it, desk alerts for it, desk
/// live_decision entries for it not voided). Checks the desk chain and that record, alert, evidence pack and ledger agree.
fn one_decision(shared: &rusetect_server::AppRef, con: &mut redis::Connection, px: &str, rec: &Value) -> (usize, usize, usize, usize) {
    let id = rec["event_id"].as_str().unwrap();
    let alerts: Vec<(String, String)> = redis::cmd("HGETALL").arg(format!("{px}live:alerts")).query(con).unwrap();
    let alerts: Vec<Value> = alerts.iter().map(|x| serde_json::from_str::<Value>(&x.1).unwrap()).filter(|a| a["event_id"] == id).collect();
    let ledger: Vec<String> = redis::cmd("LRANGE").arg(format!("{px}live:ledger")).arg(0).arg(-1).query(con).unwrap();
    let ledger: Vec<Value> = ledger.iter().map(|x| serde_json::from_str::<Value>(x).unwrap()).filter(|e| e["event_id"] == id).collect();
    let stored: String = redis::cmd("GET").arg(format!("{px}live:ev:{id}")).query(con).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), *rec, "ev: record is the answer");
    for e in &ledger {
        assert_eq!((&e["final_decision"], &e["alert_id"], &e["hash"]), (&rec["final_decision"], &rec["alert_id"], &rec["ledger"]["hash"]));
    }
    let st = shared.state.lock().unwrap();
    assert!(st.desk.verify_chain());
    let voided: Vec<&Value> = st.desk.log.iter().filter(|e| e["type"] == "alert_action_void").flat_map(|e| e["voids"].as_array().unwrap()).collect();
    let desk_alerts = st.desk.alerts.values().filter(|a| a["event_id"] == id).count();
    let entries: Vec<&Value> = st.desk.log.iter().filter(|e| e["type"] == "live_decision" && e["event_id"] == id && !voided.contains(&&e["hash"])).collect();
    for e in &entries {
        assert_eq!((&e["final_decision"], &e["hash"]), (&rec["final_decision"], &rec["ledger"]["hash"]));
    }
    if let Some(aid) = rec["alert_id"].as_str() {
        assert_eq!(alerts.iter().map(|a| a["alert_id"].as_str().unwrap()).collect::<Vec<_>>(), [aid]);
        let pack = st.desk.evidence(aid).expect("evidence pack");
        assert_eq!(pack["alert"]["event_id"], id);
        assert_eq!(pack["alert"]["assessed"]["final_decision"], rec["final_decision"]);
        let decided: Vec<&Value> = pack["audit_entries"].as_array().unwrap().iter().filter(|e| e["type"] == "live_decision").collect();
        assert_eq!(decided.len(), 1, "{pack}");
        assert_eq!(decided[0]["hash"], rec["ledger"]["hash"]);
    }
    (alerts.len(), ledger.len(), desk_alerts, entries.len())
}

fn redis_instance(r: &Redis, px: &str) -> (axum::Router, rusetect_server::AppRef, std::sync::Arc<rusetect_server::live::Durable>) {
    let (app, shared) = app();
    let live = rusetect_server::live::Live::redis(&r.1, px).unwrap();
    let du = live.redis.clone().unwrap();
    shared.state.lock().unwrap().live = live;
    (app, shared, du)
}

/// The commit fails after decide opened the alert and chained the entries: the attempt is taken out of the desk, the
/// claim released, and the retry (scored again from the features the payment was first scored with, its own pair-window
/// member replaced) gives exactly what a clean single send gives: one alert, one ledger entry, one decision.
#[tokio::test]
async fn a_commit_failure_then_a_retry_leaves_one_alert_one_entry_and_the_clean_decision() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, b) = pair_events("CF1");
    // clean single send, in its own namespace
    let (clean_app, _, _) = redis_instance(&r, "c:");
    assert_eq!(send(&clean_app, &a, now(), None).await.0, StatusCode::OK);
    let (s, clean, _) = send(&clean_app, &b, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{clean}");
    assert_ne!(clean["action"], "allow", "the pair window raises the second payment: {clean}");
    // the same two payments, the second one's commit failing once
    let (app, shared, du) = redis_instance(&r, "k:");
    assert_eq!(send(&app, &a, now(), None).await.0, StatusCode::OK);
    du.fail_next_commit(1);
    assert_eq!(send(&app, &b, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    {
        let st = shared.state.lock().unwrap();
        assert_eq!(st.desk.log.last().unwrap()["type"], "alert_action_void", "the attempt's chain entries are voided, not removed");
        assert!(!st.desk.alerts.values().any(|x| x["event_id"] == "CF1-2"), "no orphan alert");
    }
    assert_eq!(redis::cmd("GET").arg("k:live:ev:CF1-2").query::<Option<String>>(&mut con).unwrap(), None, "claim released");
    let (s, rec, replayed) = send(&app, &b, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{rec}");
    assert_eq!(one_decision(&shared, &mut con, "k:", &rec), (1, 1, 1, 1));
    for k in ["action", "final_decision", "payment_decision", "risk", "context_band"] {
        assert_eq!(rec[k], clean[k], "{k}: the retry decides as a clean single send");
    }
    // the pair window holds each payment once, with the same risks as the clean send
    let window = |px: &str, con: &mut redis::Connection| {
        let keys: Vec<String> = redis::cmd("KEYS").arg(format!("{px}pr:*")).query(con).unwrap();
        assert_eq!(keys.len(), 1);
        redis::cmd("ZRANGE").arg(&keys[0]).arg(0).arg(-1).query::<Vec<String>>(con).unwrap()
    };
    let w = window("k:", &mut con);
    assert_eq!(w.len(), 2, "{w:?}");
    assert_eq!(w, window("c:", &mut con));
    // and a further retry is a replay
    let (s, again, replayed) = send(&app, &b, now(), None).await;
    assert_eq!((s, replayed, &again), (StatusCode::OK, true, &rec));
    assert_eq!(one_decision(&shared, &mut con, "k:", &rec), (1, 1, 1, 1));
}

/// An ingest whose commit did not land: its desk-chain entries stay, named by a void entry, so no seq is reused with a
/// different hash, and later entries take strictly greater seqs.
#[tokio::test]
async fn an_uncommitted_ingest_is_voided_not_truncated() {
    let Some(r) = redis_server() else { return };
    let (a, b) = pair_events("NT1");
    let (app, shared, du) = redis_instance(&r, "nt:");
    assert_eq!(send(&app, &a, now(), None).await.0, StatusCode::OK);
    let mark = shared.state.lock().unwrap().desk.log.len();
    du.fail_next_commit(1);
    assert_eq!(send(&app, &b, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let attempt: Vec<(Value, Value)> = {
        let st = shared.state.lock().unwrap();
        st.desk.log.iter().skip(mark).filter(|e| e["type"] != "alert_action_void").map(|e| (e["seq"].clone(), e["hash"].clone())).collect()
    };
    assert!(!attempt.is_empty(), "the failed attempt's chain entries are still in the log");
    let (s, rec, _) = send(&app, &b, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{rec}");
    let st = shared.state.lock().unwrap();
    assert!(st.desk.verify_chain());
    let seqs: Vec<u64> = st.desk.log.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]), "no seq is reused: {seqs:?}");
    let void = st.desk.log.iter().find(|e| e["type"] == "alert_action_void" && e["event_id"] == "NT1-2").expect("a void entry");
    assert_eq!(void["reason"], "ingest_not_committed");
    for (q, h) in &attempt {
        let e = st.desk.log.iter().find(|e| &e["seq"] == q).expect("the entry is still in the log");
        assert_eq!(&e["hash"], h, "seq {q} keeps its hash");
        assert!(void["voided_seqs"].as_array().unwrap().contains(q) && void["voids"].as_array().unwrap().contains(h), "{void}");
    }
    let last = attempt.iter().filter_map(|(q, _)| q.as_u64()).max().unwrap();
    assert!(rec["ledger"]["seq"].as_u64().unwrap() > last, "the retry's entry comes after the voided ones: {rec}");
}

/// A retry after a newer payment to the same pair has landed: the newer payment is already in the pair window, but the
/// retry counts only payments up to its own minute, so its risk and decision equal a clean single send of it.
#[tokio::test]
async fn a_retry_after_a_newer_payment_on_the_pair_scores_as_a_clean_single_send() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, b) = pair_events("NR1");
    let (clean_app, _, _) = redis_instance(&r, "nc:");
    let (s, clean, _) = send(&clean_app, &a, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{clean}");
    // A's commit fails once; newer B on the same pair lands; then A is retried
    let (app, shared, du) = redis_instance(&r, "nr:");
    du.fail_next_commit(1);
    assert_eq!(send(&app, &a, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (s, newer, _) = send(&app, &b, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{newer}");
    let keys: Vec<String> = redis::cmd("KEYS").arg("nr:pr:*").query(&mut con).unwrap();
    assert_eq!(redis::cmd("ZCARD").arg(&keys[0]).query::<usize>(&mut con).unwrap(), 2, "B is in the window before A's retry");
    let (s, rec, replayed) = send(&app, &a, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{rec}");
    for k in ["action", "final_decision", "payment_decision", "risk", "context_band"] {
        assert_eq!(rec[k], clean[k], "{k}: the retry decides as a clean single send of A");
    }
    assert_eq!(one_decision(&shared, &mut con, "nr:", &rec).1, 1);
}

#[tokio::test]
async fn a_retry_keeps_its_original_pair_score_after_history_is_pruned() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (prior, target) = pair_events("PRUNED");
    let mut later = event("PRUNED-3", "PRUNED");
    // This payment's cutoff is between prior (10:00) and target (10:05).
    later["timestamp"] = json!("2022-09-10 10:01");

    let (clean_app, _, _) = redis_instance(&r, "pc:");
    assert_eq!(send(&clean_app, &prior, now(), None).await.0, StatusCode::OK);
    let (s, clean, _) = send(&clean_app, &target, now(), None).await;
    assert_eq!(s, StatusCode::OK, "{clean}");
    assert_ne!(clean["action"], "allow", "{clean}");

    let (app, shared, du) = redis_instance(&r, "prune:");
    assert_eq!(send(&app, &prior, now(), None).await.0, StatusCode::OK);
    du.fail_next_commit(1);
    assert_eq!(send(&app, &target, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(send(&app, &later, now(), None).await.0, StatusCode::OK);
    let keys: Vec<String> = redis::cmd("KEYS").arg("prune:pr:*").query(&mut con).unwrap();
    assert_eq!(keys.len(), 1);
    let remaining: usize = redis::cmd("ZCOUNT").arg(&keys[0]).arg("-inf").arg(rusetect::pyfmt::parse_minutes("2022-09-09 10:05").unwrap())
        .query(&mut con).unwrap();
    assert_eq!(remaining, 1, "the live window has pruned the prior payment");

    let (s, rec, replayed) = send(&app, &target, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{rec}");
    for k in ["action", "final_decision", "payment_decision", "risk", "context_band"] {
        assert_eq!(rec[k], clean[k], "{k}: the retry uses the first attempt's pair history");
    }
    assert_eq!(one_decision(&shared, &mut con, "prune:", &rec), (1, 1, 1, 1));
}

/// The commit is applied but its reply is lost: the request finds its own result and answers with it; the alert and the
/// ledger entry it opened stand, once; a retry is a replay.
#[tokio::test]
async fn a_lost_commit_reply_gives_one_decision() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (app, shared, du) = redis_instance(&r, "lr:");
    let mut e = event("LR-1", "LR1");
    e["amount_paid"] = json!(950000);
    e["timestamp"] = json!("2022-09-09 03:00");
    du.fail_next_commit(2);
    let (s, rec, replayed) = send(&app, &e, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{rec}");
    assert!(rec["alert_id"].is_string(), "{rec}");
    assert_eq!(one_decision(&shared, &mut con, "lr:", &rec), (1, 1, 1, 1));
    let (s, again, replayed) = send(&app, &e, now(), None).await;
    assert_eq!((s, replayed, &again), (StatusCode::OK, true, &rec));
    assert_eq!(one_decision(&shared, &mut con, "lr:", &rec), (1, 1, 1, 1));
}

/// The commit fails and the store cannot say whether it landed: the desk drops its copy of the alert and keeps the chain
/// entries (live:ledger may hold them). When the claim has expired and the retry finds the event uncommitted, those
/// entries are voided before the retry decides: one alert, one live decision, one ledger entry, the chain still valid.
#[tokio::test]
async fn an_unknown_commit_outcome_is_settled_by_the_retry() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (app, shared, du) = redis_instance(&r, "uk:");
    let (a, b) = pair_events("UK1");
    assert_eq!(send(&app, &a, now(), None).await.0, StatusCode::OK);
    du.fail_next_commit(3);
    assert_eq!(send(&app, &b, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert!(!shared.state.lock().unwrap().desk.alerts.values().any(|x| x["event_id"] == "UK1-2"));
    let claim: Option<String> = redis::cmd("GET").arg("uk:live:ev:UK1-2").query(&mut con).unwrap();
    assert!(claim.unwrap().starts_with("pending:"), "outcome unknown: the claim is left to expire");
    redis::cmd("DEL").arg("uk:live:ev:UK1-2").query::<()>(&mut con).unwrap(); // CLAIM_TTL_S passes
    let (s, rec, replayed) = send(&app, &b, now(), None).await;
    assert_eq!((s, replayed), (StatusCode::OK, false), "{rec}");
    assert_eq!(one_decision(&shared, &mut con, "uk:", &rec), (1, 1, 1, 1));
    let st = shared.state.lock().unwrap();
    let void = st.desk.log.iter().find(|e| e["type"] == "alert_action_void").expect("the earlier attempt is voided");
    assert_eq!((void["event_id"].as_str(), void["voids"].as_array().unwrap().len()), (Some("UK1-2"), 2), "{void}");
}

/// Memory mode decides and commits in one locked call, so there is no partial failure; a retry is a replay and record,
/// alert, evidence pack and ledger agree on the one decision.
#[tokio::test]
async fn memory_mode_retry_keeps_one_decision() {
    let (app, shared) = app();
    let (a, b) = pair_events("MM1");
    assert_eq!(send(&app, &a, now(), None).await.0, StatusCode::OK);
    let (s, rec, _) = send(&app, &b, now(), None).await;
    assert_eq!(s, StatusCode::OK);
    let (s, again, replayed) = send(&app, &b, now(), None).await;
    assert_eq!((s, replayed, &again), (StatusCode::OK, true, &rec));
    let st = shared.state.lock().unwrap();
    let entries: Vec<&Value> = st.desk.log.iter().filter(|e| e["type"] == "live_decision" && e["event_id"] == "MM1-2").collect();
    assert_eq!(entries.len(), 1);
    assert_eq!((&entries[0]["final_decision"], &entries[0]["hash"]), (&rec["final_decision"], &rec["ledger"]["hash"]));
    assert_eq!(st.desk.alerts.values().filter(|x| x["event_id"] == "MM1-2").count(), rec["alert_id"].is_string() as usize);
    if let Some(aid) = rec["alert_id"].as_str() {
        let pack = st.desk.evidence(aid).unwrap();
        assert_eq!(pack["alert"]["event_id"], "MM1-2");
        assert_eq!(pack["audit_entries"].as_array().unwrap().iter().filter(|e| e["type"] == "live_decision").count(), 1);
    }
    assert_eq!(st.engine.as_ref().unwrap().n_seen, 2, "account state written once per payment");
}

/// A feed, ledger or alert record is never missing behind a success. A key of the wrong type: the commit writes
/// nothing (503, claim released) and the retry is processed once the key is fixed. A write that fails after the result
/// was stored: 503, the record stays listed in repair:{id}, and each replay completes it (503 again while the store is
/// still broken), then answers with the stored result; every record exists once.
#[tokio::test]
async fn a_failed_feed_ledger_or_alert_write_is_never_a_silent_success() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (app, shared, du) = redis_instance(&r, "sw:");
    let blocking = |id: &str| {
        let mut e = event(id, &format!("{id}A"));
        e["amount_paid"] = json!(950000);
        e["timestamp"] = json!("2022-09-09 03:00");
        e
    };
    for (i, (target, key)) in [("feed", "sw:live:feed"), ("ledger", "sw:live:ledger"), ("alert", "sw:live:alerts")].into_iter().enumerate() {
        let (break_key, fix_key) = (|con: &mut redis::Connection| {
            redis::cmd("RENAME").arg(key).arg(format!("{key}:keep")).query::<()>(con).ok();
            redis::cmd("SET").arg(key).arg("x").query::<()>(con).unwrap();
        }, |con: &mut redis::Connection| {
            redis::cmd("DEL").arg(key).query::<()>(con).unwrap();
            redis::cmd("RENAME").arg(format!("{key}:keep")).arg(key).query::<()>(con).ok();
        });
        // the wrong type: nothing written, the retry is processed afresh
        let e = blocking(&format!("SWT{i}"));
        break_key(&mut con);
        assert_eq!(send(&app, &e, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE, "{target}");
        assert_eq!(redis::cmd("GET").arg(format!("sw:live:ev:SWT{i}")).query::<Option<String>>(&mut con).unwrap(), None, "{target}");
        fix_key(&mut con);
        let (s, rec, replayed) = send(&app, &e, now(), None).await;
        assert_eq!((s, replayed), (StatusCode::OK, false), "{target}: {rec}");
        assert_eq!(one_decision(&shared, &mut con, "sw:", &rec), (1, 1, 1, 1), "{target}");
        // the write fails after the result was stored: 503 until the replay has completed the record
        let e = blocking(&format!("SWF{i}"));
        du.fail_next_commit(5 + i as u8);
        let (s, body, _) = send(&app, &e, now(), None).await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{target}: {body}");
        let stored: String = redis::cmd("GET").arg(format!("sw:live:ev:SWF{i}")).query(&mut con).unwrap();
        let rec: Value = serde_json::from_str(&stored).unwrap();
        let pending: Vec<String> = redis::cmd("HKEYS").arg(format!("sw:live:repair:SWF{i}")).query(&mut con).unwrap();
        assert!(pending.contains(&target.to_string()), "{target}: {pending:?}");
        break_key(&mut con);
        assert_eq!(send(&app, &e, now(), None).await.0, StatusCode::SERVICE_UNAVAILABLE, "{target}: store still broken");
        fix_key(&mut con);
        let (s, again, replayed) = send(&app, &e, now(), None).await;
        assert_eq!((s, replayed, &again), (StatusCode::OK, true, &rec), "{target}");
        assert_eq!(redis::cmd("EXISTS").arg(format!("sw:live:repair:SWF{i}")).query::<i64>(&mut con).unwrap(), 0);
        assert_eq!(one_decision(&shared, &mut con, "sw:", &rec), (1, 1, 1, 1), "{target}");
        let feed: Vec<String> = redis::cmd("LRANGE").arg("sw:live:feed").arg(0).arg(-1).query(&mut con).unwrap();
        assert_eq!(feed.iter().filter(|x| x.contains(&format!("\"SWF{i}\""))).count(), 1, "{target}: one feed record");
        // a further replay writes nothing more
        assert_eq!(send(&app, &e, now(), None).await.1, rec);
        assert_eq!(one_decision(&shared, &mut con, "sw:", &rec), (1, 1, 1, 1), "{target}");
    }
}

/// Redis bytes one `GET path` costs, as the server counts them (INFO stats; the INFO reply itself is a constant).
async fn redis_out_bytes(app: &axum::Router, con: &mut redis::Connection, path: &str) -> (Value, i64) {
    let out = |con: &mut redis::Connection| -> i64 {
        let info: String = redis::cmd("INFO").arg("stats").query(con).unwrap();
        info.lines().find_map(|l| l.strip_prefix("total_net_output_bytes:")).unwrap().trim().parse().unwrap()
    };
    let before = out(con);
    let v = get(app, path).await;
    (v, out(con) - before)
}

// Synthetic current-writer metadata, matching the bounded history kept by production.
const MARK_FIXTURE_ALERT: &str = "
    redis.call('ZADD', KEYS[1], redis.call('INCR', KEYS[2]), ARGV[1])
    redis.call('LPUSH', KEYS[3], ARGV[2])
    redis.call('LTRIM', KEYS[3], 0, 4095)
";

fn fixture_alert(con: &mut redis::Connection, prefix: &str, id: &str, status: &str, marker: Option<&str>) {
    let value = json!({"alert_id": id, "event_id": id, "status": status, "payment": {"amount_paid": 100}});
    let mut write = redis::pipe();
    write.atomic().cmd("HSET").arg(format!("{prefix}live:alerts")).arg(id).arg(value.to_string()).ignore();
    if let Some(marker) = marker {
        write.cmd("EVAL").arg(MARK_FIXTURE_ALERT).arg(3)
            .arg(format!("{prefix}live:alerts_rev")).arg(format!("{prefix}live:alerts_n"))
            .arg(format!("{prefix}live:alerts_history")).arg(id).arg(marker).ignore();
    }
    write.query::<()>(con).unwrap();
}

#[tokio::test]
async fn default_alert_list_reads_unmarked_legacy_writes() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (reader, _, _) = redis_instance(&r, "legacy:");
    let path = "/api/v2/alerts?limit=20";
    assert_eq!(get(&reader, path).await["total"], 0);

    fixture_alert(&mut con, "legacy:", "legacy-alert", "open", None);
    let before = get(&reader, &format!("{path}&status=open")).await;
    assert_eq!(before["total"], 1, "{before}");
    assert_eq!(before["alerts"][0]["alert_id"], "legacy-alert");

    fixture_alert(&mut con, "legacy:", "legacy-alert", "hold", None);
    let after = get(&reader, &format!("{path}&status=hold")).await;
    assert_eq!(after["total"], 1, "{after}");
    assert_eq!(after["alerts"][0]["status"], "hold");
    assert_eq!(get(&reader, &format!("{path}&status=open")).await["total"], 0);
}

#[tokio::test]
async fn indexed_alert_list_rebuilds_for_a_different_history_at_the_same_revision() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (reader, shared) = app();
    let prefix = "rollback:";
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis_with_alert_index(&r.1, prefix, true).unwrap();
    let path = "/api/v2/alerts?limit=20";
    fixture_alert(&mut con, prefix, "base", "open", Some("base"));
    let keys = ["rollback:live:alerts", "rollback:live:alerts_rev", "rollback:live:alerts_n", "rollback:live:alerts_history"];
    let saved = keys.map(|key| redis::cmd("DUMP").arg(key).query::<Vec<u8>>(&mut con).unwrap());

    fixture_alert(&mut con, prefix, "discarded", "open", Some("discarded"));
    assert_eq!(get(&reader, &format!("{path}&q=discarded")).await["total"], 1);
    let mut restore = redis::pipe();
    restore.atomic();
    for (key, data) in keys.into_iter().zip(saved) {
        restore.cmd("RESTORE").arg(key).arg(0).arg(data).arg("REPLACE").ignore();
    }
    restore.query::<()>(&mut con).unwrap();
    fixture_alert(&mut con, prefix, "replacement", "open", Some("replacement"));
    let revision: u64 = redis::cmd("GET").arg("rollback:live:alerts_n").query(&mut con).unwrap();
    assert_eq!(revision, 2);

    // Only the replacement matches the query. A stale index would select no rows and never hydrate.
    let page = get(&reader, &format!("{path}&q=replacement")).await;
    assert_eq!(page["all"], 2, "{page}");
    assert_eq!(page["total"], 1, "{page}");
    assert_eq!(page["alerts"][0]["alert_id"], "replacement");
    assert_eq!(get(&reader, &format!("{path}&q=discarded")).await["total"], 0);
}

#[tokio::test]
async fn indexed_alert_list_recomputes_the_page_on_hydration_mismatch() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (reader, shared) = app();
    let prefix = "hydrate:";
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis_with_alert_index(&r.1, prefix, true).unwrap();
    fixture_alert(&mut con, prefix, "z-first", "open", Some("first"));
    fixture_alert(&mut con, prefix, "a-second", "open", Some("second"));
    let path = "/api/v2/alerts?status=open&sort=id&order=desc&limit=1";
    let before = get(&reader, path).await;
    assert_eq!(before["total"], 2, "{before}");
    assert_eq!(before["alerts"][0]["alert_id"], "z-first");

    // Keep the indexed projection older than the page contents, as when a write lands before hydration.
    fixture_alert(&mut con, prefix, "z-first", "hold", None);
    let after = get(&reader, path).await;
    assert_eq!(after["all"], 1, "{after}");
    assert_eq!(after["total"], 1, "{after}");
    assert_eq!(after["alerts"][0]["alert_id"], "a-second");
    assert_eq!(after["alerts"][0]["payment"]["amount_paid"], 100);
    let held = get(&reader, "/api/v2/alerts?status=hold&limit=1").await;
    assert_eq!(held["total"], 1, "the next request must rebuild its index: {held}");
    assert_eq!(held["alerts"][0]["alert_id"], "z-first");
}

#[tokio::test]
async fn a_bad_alert_index_does_not_commit_a_review_action() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (writer, _, _) = redis_instance(&r, "bad-index:");
    let alert = blocked_event(&writer, "bad-index").await;
    let id = alert["alert_id"].as_str().unwrap();
    let read = |con: &mut redis::Connection| -> String {
        redis::cmd("HGET").arg("bad-index:live:alerts").arg(id).query(con).unwrap()
    };
    let before = read(&mut con);
    redis::cmd("SET").arg("bad-index:live:alerts_history").arg("wrong type").query::<()>(&mut con).unwrap();

    let (status, _) = status_of(&writer, review(id, "demo-analyst-1", "hold", "nonce-bad-index")).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(read(&mut con), before, "a rejected write leaves the durable alert intact");
}

/// A page of the alert list reads the page and the alerts changed since the last call from Redis, not the whole store:
/// its Redis cost is the same with 200 and 3,200 older stored alerts, it still counts every alert, and an action taken on another
/// instance shows on the next page.
#[tokio::test]
async fn indexed_alert_list_redis_bytes_do_not_grow_with_the_store() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, shared) = app();
    shared.state.lock().unwrap().live = rusetect_server::live::Live::redis_with_alert_index(&r.1, "ls:", true).unwrap();
    let (b, _, _) = redis_instance(&r, "ls:");
    let aid = blocked_event(&b, "lsb").await["alert_id"].as_str().unwrap().to_string();
    let body: String = redis::cmd("HGET").arg("ls:live:alerts").arg(&aid).query(&mut con).unwrap();
    let live_n: u64 = redis::cmd("HLEN").arg("ls:live:alerts").query(&mut con).unwrap();
    // stored alerts with old ids, as other instances (or earlier deployments) wrote them
    let store = |con: &mut redis::Connection, from: usize, n: usize, mark: bool| {
        let mut p = redis::pipe();
        for i in from..from + n {
            let id = format!("A-0000-{i:06}");
            let mut v: Value = serde_json::from_str(&body).unwrap();
            v["alert_id"] = json!(id);
            p.cmd("HSET").arg("ls:live:alerts").arg(&id).arg(v.to_string()).ignore();
            if mark {
                p.cmd("EVAL").arg(MARK_FIXTURE_ALERT).arg(3)
                    .arg("ls:live:alerts_rev").arg("ls:live:alerts_n").arg("ls:live:alerts_history").arg(&id).arg(&id).ignore();
            }
        }
        p.query::<()>(con).unwrap();
    };
    store(&mut con, 0, 200, false);
    let path = "/api/v2/alerts?limit=20";
    let first = get(&a, path).await;
    assert_eq!((first["total"].as_u64(), first["alerts"][0]["alert_id"].as_str()), (Some(live_n + 200), Some(aid.as_str())), "{first}");
    assert!(first["alerts"][0]["assessed"]["final_decision"].is_string() && first["alerts"][0]["payment"]["amount_paid"].is_number(), "a page holds whole alerts");
    let (small, small_bytes) = redis_out_bytes(&a, &mut con, path).await;
    assert_eq!(small, first);
    let pack = format!("/api/v2/alerts/{aid}/evidence");
    let (few, few_bytes) = redis_out_bytes(&a, &mut con, &pack).await;
    store(&mut con, 200, 3_000, true);
    assert_eq!(get(&a, path).await["total"], live_n + 3_200, "alerts written since the last call are listed");
    let (large, large_bytes) = redis_out_bytes(&a, &mut con, path).await;
    assert_eq!((large["total"].as_u64(), large["all"].as_u64(), large["alerts"].as_array().unwrap().len()), (Some(live_n + 3_200), Some(live_n + 3_200), 20));
    assert!(large_bytes <= small_bytes + 64, "Redis bytes per page: {small_bytes} with 200 old alerts, {large_bytes} with 3,200");
    // the linked alerts of an evidence pack come from the same index
    let (many, many_bytes) = redis_out_bytes(&a, &mut con, &pack).await;
    let linked = |p: &Value| p["linked_alerts"].as_array().unwrap().len();
    assert_eq!(linked(&many), linked(&few) + 3_000, "every alert that shares an account");
    assert!(many_bytes <= few_bytes + 64, "Redis bytes per pack: {few_bytes} with 200 old alerts, {many_bytes} with 3,200");
    // an action on instance b is listed by instance a
    let (s, acted) = status_of(&b, review(&aid, "demo-analyst-1", "hold", "nonce-ls-1")).await;
    assert_eq!(s, StatusCode::OK, "{acted}");
    let held = get(&a, &format!("{path}&q={aid}")).await;
    assert_eq!((held["total"].as_u64(), held["alerts"][0]["status"].as_str()), (Some(1), acted["status"].as_str()), "{held}");
}

fn review_at(aid: &str, key: &str, action: &str, nonce: &str, version: usize) -> Request<Body> {
    Request::builder().method("POST").uri(format!("/api/v2/alerts/{aid}/review")).header("content-type", "application/json")
        .header("x-analyst-key", key).header("x-nonce", nonce)
        .body(Body::from(json!({"action": action, "expected_version": version}).to_string())).unwrap()
}

/// The alert's analyst actions in this instance's ledger that no void entry names (the ones that stood).
fn actions_logged(shared: &rusetect_server::AppRef, aid: &str) -> usize {
    let log = &shared.state.lock().unwrap().desk.log;
    let voided: Vec<&Value> = log.iter().filter_map(|e| e["voids"].as_array()).flatten().collect();
    log.iter().filter(|e| e["type"] == "analyst_action" && e["alert_id"] == aid && !voided.contains(&&e["hash"])).count()
}

fn voids_of(shared: &rusetect_server::AppRef, aid: &str) -> Vec<Value> {
    shared.state.lock().unwrap().desk.log.iter().filter(|e| e["type"] == "alert_action_void" && e["alert_id"] == aid).cloned().collect()
}

/// Make `loser`'s next review lose the Redis compare-and-set: right before its write-back, `winner` runs `req` (a real
/// review on another instance) and then `then`. Needs a multi-thread runtime (the hook blocks on the winner's request).
fn lose_next_cas(loser: &rusetect_server::AppRef, winner: &axum::Router, req: Request<Body>, then: impl FnOnce() + Send + 'static)
                 -> std::sync::mpsc::Receiver<(StatusCode, Value)> {
    let (tx, rx) = std::sync::mpsc::channel();
    let winner = winner.clone();
    loser.state.lock().unwrap().live.before_cas = Some(Box::new(move || {
        tx.send(tokio::runtime::Handle::current().block_on(status_of(&winner, req))).unwrap();
        then();
    }));
    rx
}

/// Two analysts decide the same alert at once, both from the version they loaded: one decision lands with one ledger
/// entry, the other gets 409 stale_alert_version; and the chain stays valid.
async fn race(a: &axum::Router, b: &axum::Router, aid: &str, version: usize, tag: &str) -> (usize, usize) {
    let (x, y) = tokio::join!(status_of(a, review_at(aid, "demo-analyst-1", "hold", &format!("nonce-{tag}-x"), version)),
                              status_of(b, review_at(aid, "demo-analyst-2", "release", &format!("nonce-{tag}-y"), version)));
    let ok = [&x, &y].iter().filter(|r| r.0 == StatusCode::OK).count();
    let stale: Vec<&Value> = [&x, &y].iter().filter(|r| r.0 == StatusCode::CONFLICT).map(|r| &r.1).collect();
    assert_eq!((ok, stale.len()), (1, 1), "{x:?} {y:?}");
    assert_eq!(stale[0]["detail"]["code"], rusetect_server::live::STALE_ALERT_VERSION, "{}", stale[0]);
    (ok, stale[0]["detail"]["version"].is_null() as usize)
}

#[tokio::test]
async fn concurrent_reviews_at_one_version_give_one_decision_in_memory() {
    let (app, shared) = app();
    let aid = blocked_event(&app, "cas-m").await["alert_id"].as_str().unwrap().to_string();
    let v = rusetect_server::live::alert_version(&shared.state.lock().unwrap().desk.alerts[&aid]);
    race(&app, &app, &aid, v, "cas-m").await;
    assert_eq!(actions_logged(&shared, &aid), 1, "exactly one ledger entry");
    assert!(shared.state.lock().unwrap().desk.verify_chain());
    // a stale version is refused without a ledger entry; the current one is accepted; no version keeps the old contract
    let (s, body) = status_of(&app, review_at(&aid, "demo-analyst-1", "hold", "cas-m-stale", v)).await;
    assert_eq!((s, body["detail"]["version"].as_u64()), (StatusCode::CONFLICT, Some(v as u64 + 1)), "{body}");
    assert_eq!(actions_logged(&shared, &aid), 1);
    let (s, body) = status_of(&app, review(&aid, "demo-analyst-1", "hold", "cas-m-none")).await;
    assert!(s == StatusCode::OK || s == StatusCode::BAD_REQUEST, "{s} {body}");
}

#[tokio::test(flavor = "multi_thread")]
async fn concurrent_reviews_on_two_instances_give_one_decision_in_redis() {
    let Some(r) = redis_server() else { return };
    let instance = || {
        let (app, shared) = app();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, "cas:").unwrap();
        (app, shared)
    };
    let ((a, sa), (b, sb)) = (instance(), instance());
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (mut cas_refusals, mut voided) = (0, 0);
    for i in 0..20 {
        // after the first block the same user's payments are blocked, each with its own alert
        let rec = if i == 0 { blocked_event(&a, "cas-r").await } else {
            let mut e = event(&format!("cas-r{i}"), &format!("CASR{i}"));
            e["auth"] = auth(1.767e9 + 120.0 + i as f64, 100.0);
            send(&a, &e, now(), None).await.1
        };
        let aid = rec["alert_id"].as_str().unwrap_or_else(|| panic!("{rec}")).to_string();
        let stored: String = redis::cmd("HGET").arg("cas:live:alerts").arg(&aid).query(&mut con).unwrap();
        let v = rusetect_server::live::alert_version(&serde_json::from_str(&stored).unwrap());
        if i % 5 == 4 {
            // deterministic loss: instance a decides while b's action waits for its write-back
            let won = lose_next_cas(&sb, &a, review_at(&aid, "demo-analyst-1", "hold", &format!("nonce-cas-r{i}-w"), v), || {});
            let (st, body) = status_of(&b, review_at(&aid, "demo-analyst-2", "release", &format!("nonce-cas-r{i}-l"), v)).await;
            assert_eq!((st, &body["detail"]["code"]), (StatusCode::CONFLICT, &json!(rusetect_server::live::STALE_ALERT_VERSION)), "{body}");
            assert_eq!(won.recv().unwrap().0, StatusCode::OK);
            cas_refusals += 1;
        } else {
            cas_refusals += race(&a, &b, &aid, v, &format!("cas-r{i}")).await.1;
        }
        let stored: String = redis::cmd("HGET").arg("cas:live:alerts").arg(&aid).query(&mut con).unwrap();
        assert_eq!(rusetect_server::live::alert_version(&serde_json::from_str(&stored).unwrap()), v + 1, "one action stored");
        assert_eq!(actions_logged(&sa, &aid) + actions_logged(&sb, &aid), 1, "exactly one standing ledger entry across instances");
        for v in voids_of(&sa, &aid).iter().chain(&voids_of(&sb, &aid)) {
            voided += 1;
            assert_eq!((v["reason"].as_str(), v["voids"].as_array().map(Vec::len)), (Some(rusetect_server::live::STALE_ALERT_VERSION), Some(1)), "{v}");
        }
    }
    assert!(cas_refusals > 0 && voided >= cas_refusals, "the compare-and-set refused {cas_refusals} and voided {voided}");
    assert!(sa.state.lock().unwrap().desk.verify_chain() && sb.state.lock().unwrap().desk.verify_chain());
    eprintln!("{cas_refusals} of 20 races were refused by the Redis compare-and-set (the rest by the version check)");
}

/// Two instances (shared Redis) for the compare-and-set tests.
fn cas_pair(r: &Redis, px: &str) -> ((axum::Router, rusetect_server::AppRef), (axum::Router, rusetect_server::AppRef)) {
    let instance = || {
        let (app, shared) = app();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(&r.1, px).unwrap();
        (app, shared)
    };
    (instance(), instance())
}

/// The second block approval loses the race on instance b: b publishes nothing to the consortium (only the winner on a
/// does), b's losing entries stay in its ledger with a void naming them, and its evidence pack lists them as voided.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_block_race_publishes_nothing_to_the_consortium() {
    let Some(r) = redis_server() else { return };
    let ((a, sa), (b, sb)) = cas_pair(&r, "casp:");
    let aid = blocked_event(&a, "casp").await["alert_id"].as_str().unwrap().to_string();
    let (st, first) = status_of(&a, review_at(&aid, "demo-analyst-1", "approve_block", "nonce-casp-1", 0)).await;
    assert_eq!((st, first["status"].as_str()), (StatusCode::OK, Some("block_pending_second_approval")), "{first}");
    let ledger = |s: &rusetect_server::AppRef| s.state.lock().unwrap().consortium.ledger.len();
    let (la, lb) = (ledger(&sa), ledger(&sb));
    let won = lose_next_cas(&sb, &a, review_at(&aid, "demo-analyst-2", "approve_block", "nonce-casp-2", 1), || {});
    let (st, body) = status_of(&b, review_at(&aid, "demo-supervisor", "approve_block", "nonce-casp-3", 1)).await;
    assert_eq!((st, &body["detail"]["code"]), (StatusCode::CONFLICT, &json!(rusetect_server::live::STALE_ALERT_VERSION)), "{body}");
    let (st, won) = won.recv().unwrap();
    assert_eq!((st, won["status"].as_str()), (StatusCode::OK, Some("blocked")), "{won}");
    assert_eq!(ledger(&sb), lb, "the losing instance published nothing");
    assert_eq!(ledger(&sa), la + 1, "the decision that stood published once");
    assert!(won["published"].is_u64(), "the winner recorded its ledger entry: {won}");
    // b's losing action is still in its ledger, named by the void entry; nothing was truncated
    let voids = voids_of(&sb, &aid);
    assert_eq!(voids.len(), 1, "{voids:?}");
    let seq = voids[0]["voided_seqs"][0].clone();
    let lost = sb.state.lock().unwrap().desk.log[seq.as_u64().unwrap() as usize - 1].clone();
    assert_eq!((lost["type"].as_str(), lost["analyst"].as_str(), &lost["hash"]), (Some("analyst_action"), Some("supervisor.meera"), &voids[0]["voids"][0]));
    assert_eq!(actions_logged(&sb, &aid), 0);
    assert!(sb.state.lock().unwrap().desk.verify_chain());
    let pack = get(&b, &format!("/api/v2/alerts/{aid}/evidence")).await;
    assert_eq!(pack["voided_seqs"], json!([seq]), "the evidence pack shows the lost action as voided: {pack}");
}

/// A demo reset while a review waits for its write-back: the lost race neither panics nor writes a void for entries
/// the reset already dropped.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_race_after_a_desk_reset_does_not_panic() {
    let Some(r) = redis_server() else { return };
    let ((a, _), (b, sb)) = cas_pair(&r, "casz:");
    let aid = blocked_event(&a, "casz").await["alert_id"].as_str().unwrap().to_string();
    let loser = sb.clone();
    let won = lose_next_cas(&sb, &a, review_at(&aid, "demo-analyst-1", "hold", "nonce-casz-1", 0), move || loser.state.lock().unwrap().desk.reset());
    let (st, body) = status_of(&b, review_at(&aid, "demo-analyst-2", "release", "nonce-casz-2", 0)).await;
    assert_eq!((st, &body["detail"]["code"]), (StatusCode::CONFLICT, &json!(rusetect_server::live::STALE_ALERT_VERSION)), "{body}");
    assert_eq!(won.recv().unwrap().0, StatusCode::OK);
    assert!(sb.state.lock().unwrap().desk.log.is_empty(), "no void for entries the reset dropped");
}

/// From `loser`'s next compare-and-set on, every one after the first `skip` loses: `winner` triages the alert first.
fn lose_cas_after(loser: rusetect_server::AppRef, winner: axum::Router, aid: String, skip: usize) {
    let l = loser.clone();
    loser.state.lock().unwrap().live.before_cas = Some(Box::new(move || {
        if skip == 0 {
            let req = Request::builder().method("POST").uri(format!("/api/v2/alerts/{aid}/triage")).header("content-type", "application/json")
                .header("x-analyst-key", "demo-analyst-1").header("x-nonce", format!("nonce-wb-{}", uuid_ish()))
                .body(Body::from(json!({"comment": "concurrent triage"}).to_string())).unwrap();
            let (st, body) = tokio::runtime::Handle::current().block_on(status_of(&winner, req));
            assert_eq!(st, StatusCode::OK, "{body}");
        }
        lose_cas_after(l, winner, aid, skip.saturating_sub(1));
    }));
}

fn uuid_ish() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
}

/// The block stands and is published but every write-back of the published record loses: the client is told the block
/// went through (200 with a warning), not to decide again (409 stale_alert_version).
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_published_write_back_still_reports_the_block() {
    let Some(r) = redis_server() else { return };
    let ((a, _), (b, sb)) = cas_pair(&r, "casw:");
    let aid = blocked_event(&a, "casw").await["alert_id"].as_str().unwrap().to_string();
    let (st, first) = status_of(&a, review_at(&aid, "demo-analyst-1", "approve_block", "nonce-casw-1", 0)).await;
    assert_eq!(st, StatusCode::OK, "{first}");
    let before = sb.state.lock().unwrap().consortium.ledger.len();
    lose_cas_after(sb.clone(), a.clone(), aid.clone(), 1);
    let (st, body) = status_of(&b, review_at(&aid, "demo-analyst-2", "approve_block", "nonce-casw-2", 1)).await;
    assert_eq!((st, body["status"].as_str(), body["warning"].as_str()), (StatusCode::OK, Some("blocked"), Some("published_record_not_saved")), "{body}");
    assert_eq!(sb.state.lock().unwrap().consortium.ledger.len(), before + 1, "the block was published");
    sb.state.lock().unwrap().live.before_cas = None;
}

/// A TCP relay to Redis for one instance, so the test can partition that instance alone. `mode`: 0 passes every byte,
/// 1 drops replies (commands still reach Redis), 2 drops both ways, 3 drops the next reply only (then back to 0); a
/// dropped chunk closes that connection.
struct Link(std::sync::Arc<std::sync::atomic::AtomicU8>, String);

impl Link {
    fn set(&self, mode: u8) {
        self.0.store(mode, std::sync::atomic::Ordering::SeqCst);
    }
}

async fn pump(mut r: tokio::net::tcp::OwnedReadHalf, mut w: tokio::net::tcp::OwnedWriteHalf, mode: std::sync::Arc<std::sync::atomic::AtomicU8>, cut_at: u8) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut buf = vec![0u8; 1 << 16];
    while let Ok(n) = r.read(&mut buf).await {
        let m = mode.load(std::sync::atomic::Ordering::SeqCst);
        let cut = if m == 3 { cut_at == 1 && mode.compare_exchange(3, 0, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst).is_ok() } else { m >= cut_at };
        if n == 0 || cut || w.write_all(&buf[..n]).await.is_err() {
            return;
        }
    }
}

async fn link(r: &Redis) -> Link {
    let target = r.1.trim_start_matches("redis://").trim_end_matches("/0").to_string();
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("redis://{}/0", l.local_addr().unwrap());
    let mode = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
    let m = mode.clone();
    tokio::spawn(async move {
        while let Ok((c, _)) = l.accept().await {
            let (m, target) = (m.clone(), target.clone());
            tokio::spawn(async move {
                let Ok(s) = tokio::net::TcpStream::connect(&target).await else { return };
                let ((cr, cw), (sr, sw)) = (c.into_split(), s.into_split());
                tokio::select! { _ = pump(cr, sw, m.clone(), 2) => {}, _ = pump(sr, cw, m, 1) => {} }
            });
        }
    });
    Link(mode, url)
}

/// Send every event to its instance (`to(i)`) at once; returns (event, status, body, replayed) in input order.
async fn send_all(evs: Vec<Value>, to: impl Fn(usize) -> axum::Router) -> Vec<(Value, StatusCode, Value, bool)> {
    let tasks: Vec<_> = evs.into_iter().enumerate().map(|(i, e)| {
        let app = to(i);
        tokio::spawn(async move {
            let (s, b, rp) = send(&app, &e, now(), None).await;
            (e, s, b, rp)
        })
    }).collect();
    let mut out = vec![];
    for t in tasks {
        out.push(t.await.unwrap());
    }
    out
}

/// P-02 failure test. Two instances share one Redis; instance a reaches it through a relay the test cuts. Signed
/// ingests (each event delivered to both instances at once) and concurrent reviews run before, during and after a
/// partition of a, including a cut right before a's review write-back (lost request) and one that drops only the
/// reply (the write lands). Afterwards: one stored decision per event, every 2xx stored as answered, every 503
/// absent until retried, the analyst actions stored on each alert equal the ledger entries that stand across both
/// instances, both chains verify with voided entries kept, and every evidence pack signature verifies.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_partitioned_instance_loses_and_duplicates_no_decision() {
    let Some(r) = redis_server() else { return };
    let ln = link(&r).await;
    let instance = |url: &str| {
        let (app, shared) = app();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(url, "pt:").unwrap();
        (app, shared)
    };
    let ((a, sa), (b, sb)) = (instance(&ln.1), instance(&r.1));
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let both = |i: usize| if i.is_multiple_of(2) { a.clone() } else { b.clone() };
    let mut answers = vec![];
    // 1. connected: each payment delivered to both instances at once; the second payment on a pair opens an alert
    let pairs: Vec<(Value, Value)> = (0..8).map(|i| pair_events(&format!("PT{i}"))).collect();
    for k in 0..2 {
        let evs: Vec<Value> = pairs.iter().flat_map(|p| { let e = if k == 0 { &p.0 } else { &p.1 }; [e.clone(), e.clone()] }).collect();
        answers.extend(send_all(evs, both).await);
    }
    assert!(answers.iter().all(|x| x.1 == StatusCode::OK || x.1 == StatusCode::CONFLICT), "connected: 200 or 409 only");
    let mut aids: Vec<String> = vec![];
    for (_, e) in &pairs {
        let rec: Value = serde_json::from_str(&redis::cmd("GET").arg(format!("pt:live:ev:{}", e["event_id"].as_str().unwrap())).query::<String>(&mut con).unwrap()).unwrap();
        aids.push(rec["alert_id"].as_str().unwrap_or_else(|| panic!("the pair window opens an alert: {rec}")).to_string());
    }
    let version = |con: &mut redis::Connection, aid: &str| {
        let stored: String = redis::cmd("HGET").arg("pt:live:alerts").arg(aid).query(con).unwrap();
        rusetect_server::live::alert_version(&serde_json::from_str(&stored).unwrap())
    };
    // concurrent reviews on both instances from one version: one decision each
    let races: Vec<_> = aids[..4].iter().map(|aid| {
        let (a, b, aid, v) = (a.clone(), b.clone(), aid.clone(), version(&mut con, aid));
        tokio::spawn(async move { race(&a, &b, &aid, v, &format!("pt-{aid}")).await })
    }).collect();
    for t in races {
        t.await.unwrap();
    }
    // 2. a partitioned: its ingests and reviews fail closed and leave nothing in Redis; b carries on, and the senders
    // fail over to b
    ln.set(2);
    let refused = send_all((0..6).map(|i| event(&format!("pq-{i}"), &format!("PQ{i}"))).collect(), |_| a.clone()).await;
    assert!(refused.iter().all(|x| x.1 == StatusCode::SERVICE_UNAVAILABLE), "a fails closed");
    for (e, ..) in &refused {
        let held: Option<String> = redis::cmd("GET").arg(format!("pt:live:ev:{}", e["event_id"].as_str().unwrap())).query(&mut con).unwrap();
        assert_eq!(held, None, "a 503 leaves no record or claim");
    }
    let v4 = version(&mut con, &aids[4]);
    let (s, body) = status_of(&a, review_at(&aids[4], "demo-analyst-1", "hold", "nonce-pt-a4", v4)).await;
    assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(status_of(&b, review_at(&aids[4], "demo-analyst-2", "hold", "nonce-pt-b4", v4)).await.0, StatusCode::OK);
    answers.extend(send_all(refused.iter().map(|x| x.0.clone()).chain((0..6).map(|i| event(&format!("pb-{i}"), &format!("PB{i}")))).collect(), |_| b.clone()).await);
    answers.extend(refused);
    // 3. the link drops at a's write-back: the request is lost (aids[5]) or only its reply (aids[6], the write lands)
    for (k, mode) in [(5, 2), (6, 1)] {
        ln.set(0);
        let cut = ln.0.clone();
        sa.state.lock().unwrap().live.before_cas = Some(Box::new(move || cut.store(mode, std::sync::atomic::Ordering::SeqCst)));
        let (s, body) = status_of(&a, review_at(&aids[k], "demo-analyst-1", "hold", &format!("nonce-pt-c{k}"), version(&mut con, &aids[k]))).await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    }
    // 4. restored: the senders retry on a (replays of b's decisions), and both instances act on the alerts again
    ln.set(0);
    let retried = send_all(answers.iter().filter(|x| x.1 == StatusCode::SERVICE_UNAVAILABLE).map(|x| x.0.clone()).collect(), |_| a.clone()).await;
    assert!(retried.iter().all(|x| x.1 == StatusCode::OK && x.3), "every refused event was decided once, on b");
    answers.extend(retried);
    for (k, who) in [(5, &b), (6, &b), (7, &a)] {
        let v = version(&mut con, &aids[k]);
        let (s, body) = status_of(who, review_at(&aids[k], "demo-analyst-2", "verify", &format!("nonce-pt-d{k}"), v)).await;
        assert_eq!(s, StatusCode::OK, "{body}");
    }
    // reconciliation: one decision per event, stored as answered
    let ledger: Vec<Value> = redis::cmd("LRANGE").arg("pt:live:ledger").arg(0).arg(-1).query::<Vec<String>>(&mut con).unwrap()
        .iter().map(|x| serde_json::from_str(x).unwrap()).collect();
    let mut ids: Vec<&str> = answers.iter().map(|x| x.0["event_id"].as_str().unwrap()).collect();
    ids.sort();
    ids.dedup();
    for id in &ids {
        let fresh: Vec<&Value> = answers.iter().filter(|x| x.0["event_id"] == *id && x.1 == StatusCode::OK && !x.3).map(|x| &x.2).collect();
        assert_eq!(fresh.len(), 1, "{id}: decided exactly once");
        let stored: Value = serde_json::from_str(&redis::cmd("GET").arg(format!("pt:live:ev:{id}")).query::<String>(&mut con).unwrap()).unwrap();
        for x in answers.iter().filter(|x| x.0["event_id"] == *id && x.1 == StatusCode::OK) {
            assert_eq!(x.2, stored, "{id}: every 2xx is the stored decision");
        }
        assert_eq!(ledger.iter().filter(|e| e["event_id"] == *id).count(), 1, "{id}: one live:ledger entry");
    }
    // the analyst actions stored on each alert are exactly the ledger entries that stand across the two instances
    for aid in &aids {
        let stored: Value = serde_json::from_str(&redis::cmd("HGET").arg("pt:live:alerts").arg(aid).query::<String>(&mut con).unwrap()).unwrap();
        for (app, shared) in [(&a, &sa), (&b, &sb)] {
            // each instance's evidence pack is signed: the signature verifies against that instance's key
            let pack = get(app, &format!("/api/v2/alerts/{aid}/evidence")).await;
            let fields = json!({"pack_hash": pack["pack_hash"], "alert_id": aid});
            assert_eq!(post(app, "/api/v2/verify", json!({"signed_fields": fields, "signature": pack["signature"]["signature"]})).await["valid"], true, "{pack}");
            assert!(shared.state.lock().unwrap().desk.verify_chain());
        }
        assert_eq!(actions_logged(&sa, aid) + actions_logged(&sb, aid), rusetect_server::live::alert_version(&stored), "{aid}: {stored}");
    }
    assert_eq!(voids_of(&sa, &aids[5]).len(), 1, "a's lost write-back is voided");
    assert!(voids_of(&sa, &aids[6]).is_empty(), "a's write-back that landed stands");
    // voided entries are kept, under their seq and hash
    for s in [&sa, &sb] {
        let log = &s.state.lock().unwrap().desk.log;
        assert!(log.windows(2).all(|w| w[0]["seq"].as_u64() < w[1]["seq"].as_u64()));
        for v in log.iter().filter(|e| e["type"] == "alert_action_void") {
            for (q, h) in v["voided_seqs"].as_array().unwrap().iter().zip(v["voids"].as_array().unwrap()) {
                assert_eq!(&log[q.as_u64().unwrap() as usize - 1]["hash"], h);
            }
        }
    }
}

/// Two instances on `r`, a through a relay, and one live alert: (a, its state, b, its state, relay, alert id, con).
async fn two_on_one_alert(r: &Redis, prefix: &str) -> (axum::Router, rusetect_server::AppRef, axum::Router, rusetect_server::AppRef, Link, String, redis::Connection) {
    let ln = link(r).await;
    let instance = |url: &str| {
        let (app, shared) = app();
        shared.state.lock().unwrap().live = rusetect_server::live::Live::redis(url, prefix).unwrap();
        (app, shared)
    };
    let ((a, sa), (b, sb)) = (instance(&ln.1), instance(&r.1));
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (e1, e2) = pair_events("RT0");
    for e in [&e1, &e2] {
        assert_eq!(send(&b, e, now(), None).await.0, StatusCode::OK);
    }
    let rec: Value = serde_json::from_str(&redis::cmd("GET").arg(format!("{prefix}live:ev:{}", e2["event_id"].as_str().unwrap())).query::<String>(&mut con).unwrap()).unwrap();
    let aid = rec["alert_id"].as_str().unwrap().to_string();
    (a, sa, b, sb, ln, aid, con)
}

fn stored_version(con: &mut redis::Connection, prefix: &str, aid: &str) -> usize {
    let stored: String = redis::cmd("HGET").arg(format!("{prefix}live:alerts")).arg(aid).query(con).unwrap();
    rusetect_server::live::alert_version(&serde_json::from_str(&stored).unwrap())
}

/// A review whose write-back request was lost on a (503), retried word for word on b, is one decision: a's entry is
/// voided when a reads the alert again, although the stored action has the same analyst, action and note.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_identical_retry_on_another_instance_voids_the_lost_write_back() {
    let Some(r) = redis_server() else { return };
    let (a, sa, b, sb, ln, aid, mut con) = two_on_one_alert(&r, "ir:").await;
    let v = stored_version(&mut con, "ir:", &aid);
    let cut = ln.0.clone();
    sa.state.lock().unwrap().live.before_cas = Some(Box::new(move || cut.store(2, std::sync::atomic::Ordering::SeqCst)));
    assert_eq!(status_of(&a, review_at(&aid, "demo-analyst-1", "hold", "nonce-ir-a", v)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    ln.set(0);
    let (s, body) = status_of(&b, review_at(&aid, "demo-analyst-1", "hold", "nonce-ir-b", v)).await;
    assert_eq!(s, StatusCode::OK);
    get(&a, &format!("/api/v2/alerts/{aid}/evidence")).await;
    assert_eq!(stored_version(&mut con, "ir:", &aid), v + 1);
    assert_eq!(actions_logged(&sa, &aid) + actions_logged(&sb, &aid), 1, "one stored action, one standing entry");
    let void = voids_of(&sa, &aid)[0].clone();
    assert_eq!(void["reason"], rusetect_server::live::WRITE_BACK_NOT_APPLIED);
    let pack = get(&b, &format!("/api/v2/alerts/{aid}/evidence")).await;
    assert_eq!((&pack["voided_hashes"], &pack["voided_seqs"]), (&void["voids"], &void["voided_seqs"]), "b's pack shows a's lost action as voided, and not its own with the same seq");
    let stored: Value = serde_json::from_str(&redis::cmd("HGET").arg("ir:live:alerts").arg(&aid).query::<String>(&mut con).unwrap()).unwrap();
    assert!(stored["actions"][v]["id"].is_string() && body["actions"][v]["id"] == stored["actions"][v]["id"], "the 200 body is the alert as stored, action id included");
}

/// The write-back lands but its reply is lost; the pool reconnects and sends the same compare-and-set again. That
/// retry is the same write, so the review answers 200 and its entry stands (not 409 stale_alert_version).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resent_write_back_that_already_landed_succeeds() {
    let Some(r) = redis_server() else { return };
    let (a, sa, _b, sb, ln, aid, mut con) = two_on_one_alert(&r, "rs:").await;
    let v = stored_version(&mut con, "rs:", &aid);
    let cut = ln.0.clone();
    sa.state.lock().unwrap().live.before_cas = Some(Box::new(move || cut.store(3, std::sync::atomic::Ordering::SeqCst)));
    let (s, body) = status_of(&a, review_at(&aid, "demo-analyst-1", "hold", "nonce-rs-a", v)).await;
    assert_eq!(s, StatusCode::OK, "{body}");
    assert_eq!(stored_version(&mut con, "rs:", &aid), v + 1);
    assert!(voids_of(&sa, &aid).is_empty());
    assert_eq!(actions_logged(&sa, &aid) + actions_logged(&sb, &aid), 1);
}

// ---------------------------------------------------------------- the stored audit log (src/audit.rs)

/// An instance on `url` with a signing key of its own (not one made up for the process).
fn signed_instance(url: &str, px: &str) -> (axum::Router, rusetect_server::AppRef) {
    let (app, shared) = app();
    {
        let mut s = shared.state.lock().unwrap();
        s.live = rusetect_server::live::Live::redis(url, px).unwrap();
        s.signer.ephemeral = false;
    }
    (app, shared)
}

/// Another process on the same store with the same signing key.
fn restarted(url: &str, px: &str, old: &rusetect_server::AppRef) -> (axum::Router, rusetect_server::AppRef) {
    let (app, shared) = signed_instance(url, px);
    let signer = old.state.lock().unwrap().signer.clone();
    shared.state.lock().unwrap().signer = signer;
    (app, shared)
}

fn note(shared: &rusetect_server::AppRef, from: usize, n: usize) {
    let mut s = shared.state.lock().unwrap();
    for i in from..from + n {
        s.desk.append(json!({"type": "note", "alert_id": format!("N{}", i % 3), "i": i}));
    }
}

/// The stored entries, in the order stored.
fn stored_audit(con: &mut redis::Connection, px: &str) -> Vec<Value> {
    let mut log: Vec<(usize, String)> = redis::cmd("HGETALL").arg(format!("{px}audit:log")).query(con).unwrap();
    log.sort();
    assert_eq!(log.iter().map(|x| x.0).collect::<Vec<_>>(), (1..=log.len()).collect::<Vec<_>>(), "places have no gap");
    log.iter().map(|x| serde_json::from_str(&x.1).unwrap()).collect()
}

async fn audit(app: &axum::Router) -> Value {
    get(app, "/api/v2/audit").await
}

#[tokio::test]
async fn the_audit_log_survives_a_restart_and_is_shared_by_every_instance() {
    let Some(r) = redis_server() else { return };
    let (a, sa) = signed_instance(&r.1, "au:");
    let (b, sb) = restarted(&r.1, "au:", &sa);
    let aid = blocked_event(&a, "aua").await["alert_id"].as_str().unwrap().to_string();
    blocked_event(&b, "aub").await;
    let hold = Request::builder().method("POST").uri("/api/v2/investigations").header("content-type", "application/json")
        .header("x-analyst-key", "demo-analyst-1").header("x-nonce", "nonce-au-case").body(Body::from(json!({"title": "ring", "alert_ids": [aid]}).to_string())).unwrap();
    let (st, case) = status_of(&a, hold).await;
    assert_eq!(st, StatusCode::OK, "{case}");
    assert_eq!(status_of(&b, review(&aid, "demo-analyst-2", "hold", "nonce-au-hold")).await.0, StatusCode::OK);
    let paths = [format!("/api/v2/alerts/{aid}/evidence"), "/api/v2/transactions/aua-2".into(), format!("/api/v2/investigations/{}", case["case_id"].as_str().unwrap())];
    let read = |app: axum::Router| { let paths = paths.clone(); async move { [get(&app, &paths[0]).await, get(&app, &paths[1]).await, get(&app, &paths[2]).await] } };
    let seen = read(a.clone()).await;
    let types = |v: &Value| v.as_array().unwrap().iter().map(|e| e["type"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let entries = &seen[0]["audit_entries"];
    assert!(types(entries).ends_with(&["live_decision".into(), "analyst_action".into()]), "a's decision, then b's review: {entries}");
    assert_ne!(entries[0]["chain"], entries.as_array().unwrap().last().unwrap()["chain"], "each process run writes its own chain");
    assert_eq!(seen[0]["linked_alerts"].as_array().unwrap().len(), 3, "every other alert of a and b pays the same payee: {}", seen[0]);
    assert!(types(&seen[1]["timeline"]).contains(&"analyst_action".into()) && types(&seen[2]["audit_entries"]) == ["alert_opened", "live_decision", "case_event", "analyst_action"], "{seen:?}");
    let log = audit(&a).await;
    assert_eq!((&log["chain_valid"], &log["chain_signed"], &log["chain_checked"]), (&json!(true), &json!(true), &log["total"]), "{log}");
    assert_eq!(log["total"], stored_audit(&mut redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap(), "au:").len());
    drop((a, b, sb));
    // a new process on the same store: the same log, evidence pack (and its hash), timeline and case page
    let (c, _) = restarted(&r.1, "au:", &sa);
    let after = read(c.clone()).await;
    assert_eq!(after[0]["pack_hash"], seen[0]["pack_hash"]);
    assert_eq!(after, seen);
    assert_eq!(audit(&c).await, log);
    let verify = json!({"signed_fields": {"pack_hash": seen[0]["pack_hash"], "alert_id": aid}, "signature": seen[0]["signature"]["signature"]});
    assert_eq!(post(&c, "/api/v2/verify", verify).await["valid"], true);
}

/// More entries than one batch, from two processes: stored in order, checked whole, and paged with `before`.
#[tokio::test]
async fn audit_pages_cover_every_process_and_what_is_not_stored_yet() {
    let Some(r) = redis_server() else { return };
    let ln = link(&r).await;
    let (a, sa) = signed_instance(&ln.1, "pg:");
    let (b, sb) = restarted(&r.1, "pg:", &sa);
    note(&sa, 0, 1203);
    get(&a, "/api/health").await;
    note(&sb, 0, 5);
    get(&b, "/api/health").await;
    note(&sa, 1203, 2);
    let page = |before: u64| { let b = b.clone(); async move { get(&b, &format!("/api/v2/audit?limit=100&before={before}")).await } };
    let first = page(1 << 40).await;
    let mut total = first["total"].as_u64().unwrap();
    if total == 1208 {
        get(&a, "/api/health").await; // a had not stored its last two yet
        total = page(1 << 40).await["total"].as_u64().unwrap();
    }
    assert_eq!((total, &first["chain_valid"]), (1210, &json!(true)));
    let (mut before, mut all) = (Some(total + 1), vec![]);
    while let Some(n) = before {
        let p = page(n).await;
        all.splice(0..0, p["entries"].as_array().unwrap().clone());
        before = p["next"].as_u64();
    }
    assert_eq!(all, stored_audit(&mut redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap(), "pg:"), "every page once, in the order stored");
    // the store is down: what a appends is answered for, counted, and read back once the store is there again
    ln.set(2);
    note(&sa, 1205, 3);
    let (st, _) = status_of(&a, Request::builder().method("POST").uri("/api/v2/message").header("content-type", "application/json")
        .body(Body::from(json!({"text": "hello"}).to_string())).unwrap()).await;
    assert_eq!(st, StatusCode::OK, "the answer of a route that needs no store does not change");
    assert_eq!(get(&a, "/api/health").await["audit"], json!({"stored": true, "unsaved": 3}));
    ln.set(0);
    // no request of a needed: the sweep stores them
    let unsaved = || { let s = sa.state.lock().unwrap(); s.desk.log.len() - s.desk.saved };
    for _ in 0..200 {
        if unsaved() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(unsaved(), 0);
    let last = audit(&b).await;
    assert_eq!((&last["total"], &last["chain_valid"]), (&json!(1213), &json!(true)), "{}", last["entries"][199]);
}

/// The entries land but the reply is lost, and an index key of the wrong type refuses a write: nothing is stored twice,
/// nothing is stored in part, and nothing is lost.
#[tokio::test]
async fn a_lost_audit_reply_or_a_refused_write_neither_duplicates_nor_loses_entries() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let ln = link(&r).await;
    let (a, sa) = signed_instance(&ln.1, "lr:");
    for i in 0..6 {
        ln.set(if i % 2 == 0 { 3 } else { 0 });
        note(&sa, i, 1);
        // a cut reply can mark the store down until the sweep (once a second) reaches it again
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while get(&a, "/api/health").await["audit"]["unsaved"] != 0 {
            assert!(std::time::Instant::now() < deadline, "entry {i} was not stored within 10 s");
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
    ln.set(0);
    get(&a, "/api/health").await;
    redis::pipe().cmd("RENAME").arg("lr:audit:by").arg("lr:kept").cmd("SET").arg("lr:audit:by").arg("x").query::<()>(&mut con).unwrap();
    note(&sa, 6, 1);
    let health = get(&a, "/api/health").await;
    assert_eq!((&health["audit"]["unsaved"], stored_audit(&mut con, "lr:").len()), (&json!(1), 6), "{health}");
    redis::cmd("RENAME").arg("lr:kept").arg("lr:audit:by").query::<()>(&mut con).unwrap();
    note(&sa, 7, 1);
    status_of(&a, Request::builder().method("POST").uri("/api/v2/none").body(Body::empty()).unwrap()).await;
    let order: Vec<u64> = stored_audit(&mut con, "lr:").iter().map(|e| e["i"].as_u64().unwrap()).collect();
    assert_eq!(order, (0..8).collect::<Vec<_>>());
    assert_eq!(audit(&a).await["chain_valid"], true);
    // the store came back without its newest entries (a failover): the process that wrote them writes them again
    redis::cmd("DEL").arg("lr:audit:log").arg("lr:audit:n").arg("lr:audit:by").arg("lr:audit:heads").query::<()>(&mut con).unwrap();
    assert_eq!(audit(&a).await["chain_valid"], false, "entries it had confirmed are gone");
    note(&sa, 8, 1);
    get(&a, "/api/health").await;
    rusetect_server::audit::recheck_now(&sa);
    assert_eq!((stored_audit(&mut con, "lr:").len(), &audit(&a).await["chain_valid"]), (9, &json!(true)));
}

/// Someone who can write to Redis but has no signing key: every edit, deletion or truncation below is seen by a server
/// that had already checked the entry and by one started afterwards.
#[tokio::test]
async fn a_changed_audit_store_is_not_valid() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    // rewrites the store: the entries as `f` leaves them (at new places, indexed), the heads as `g` leaves them
    fn rewrite(con: &mut redis::Connection, px: &str, f: impl Fn(&mut Vec<Value>), g: impl Fn(&mut Vec<(String, Value)>, &[Value])) {
        let mut log = stored_audit(con, px);
        f(&mut log);
        let heads: Vec<(String, String)> = redis::cmd("HGETALL").arg(format!("{px}audit:heads")).query(con).unwrap();
        let mut heads: Vec<(String, Value)> = heads.into_iter().map(|(c, h)| (c, serde_json::from_str(&h).unwrap())).collect();
        g(&mut heads, &log);
        let mut by: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        let mut p = redis::pipe();
        for k in ["log", "n", "by", "heads"] {
            p.cmd("DEL").arg(format!("{px}audit:{k}")).ignore();
        }
        for (i, e) in log.iter().enumerate() {
            p.cmd("HSET").arg(format!("{px}audit:log")).arg(i + 1).arg(e.to_string()).ignore();
            by.entry(format!("alert_id:{}", e["alert_id"].as_str().unwrap())).or_default().push((i + 1).to_string());
        }
        for (k, v) in by {
            p.cmd("HSET").arg(format!("{px}audit:by")).arg(k).arg(v.join(",")).ignore();
        }
        for (c, h) in &heads {
            p.cmd("HSET").arg(format!("{px}audit:heads")).arg(c).arg(h.to_string()).ignore();
        }
        p.cmd("SET").arg(format!("{px}audit:n")).arg(log.len()).ignore();
        p.query::<()>(con).unwrap();
    }
    // hash the chain of the last entry again after an edit, and name its new end in the head, still signed for the old one
    fn rehash(log: &mut [Value]) {
        let chain = log.last().unwrap()["chain"].clone();
        let mut prev = json!("0".repeat(64));
        for e in log.iter_mut().filter(|e| e["chain"] == chain) {
            let o = e.as_object_mut().unwrap();
            o.insert("prev".into(), prev);
            o.shift_remove("hash");
            let h = rusetect::review::hash_obj(e);
            e["hash"] = json!(h);
            prev = json!(h);
        }
    }
    fn follow(heads: &mut [(String, Value)], log: &[Value]) {
        for (c, h) in heads {
            let last = log.iter().rfind(|e| e["chain"] == *c.as_str()).unwrap();
            (h["seq"], h["hash"]) = (last["seq"].clone(), last["hash"].clone());
        }
    }
    type Change = fn(&mut redis::Connection, &str);
    let changes: [(&str, Change); 9] = [
        ("nothing", |con, px| rewrite(con, px, |_| {}, |_, _| {})),
        ("an entry edited", |con, px| rewrite(con, px, |l| l[1]["i"] = json!(99), |_, _| {})),
        ("an entry edited and its chain hashed again", |con, px| rewrite(con, px, |l| { l[5]["i"] = json!(99); rehash(l) }, |h, l| follow(h, l))),
        ("an entry deleted", |con, px| rewrite(con, px, |l| { l.remove(1); }, |_, _| {})),
        ("the newest entry deleted", |con, px| rewrite(con, px, |l| { l.pop(); }, |h, l| follow(h, l))),
        ("the entries of one process deleted", |con, px| rewrite(con, px, |l| { l.drain(..3); }, |h, l| h.retain(|(c, _)| l.iter().any(|e| e["chain"] == c.as_str())))),
        ("an entry deleted from the hash", |con, px| redis::cmd("HDEL").arg(format!("{px}audit:log")).arg(2).query::<()>(con).unwrap()),
        ("an entry taken out of the index", |con, px| redis::cmd("HDEL").arg(format!("{px}audit:by")).arg("alert_id:N1").query::<()>(con).unwrap()),
        ("a head deleted", |con, px| { let k = format!("{px}audit:heads"); let c: Vec<String> = redis::cmd("HKEYS").arg(&k).query(con).unwrap(); redis::cmd("HDEL").arg(k).arg(&c[0]).query::<()>(con).unwrap() }),
    ];
    let (a, sa) = signed_instance(&r.1, "tm:");
    let ((b, sb), (c, sc)) = (restarted(&r.1, "tm:", &sa), restarted(&r.1, "tm:", &sa));
    // a server process as it starts, on the store under `px`
    let start = |shared: &rusetect_server::AppRef, px: &str| {
        let mut s = shared.state.lock().unwrap();
        s.desk.reset();
        s.live = rusetect_server::live::Live::redis(&r.1, px).unwrap();
    };
    for (i, (what, change)) in changes.iter().enumerate() {
        let px = format!("tm{i}:");
        start(&sa, &px);
        note(&sa, 0, 3);
        get(&a, "/api/health").await;
        start(&sb, &px);
        note(&sb, 3, 3);
        get(&b, "/api/health").await;
        assert_eq!((&audit(&a).await["chain_valid"], &audit(&b).await["chain_valid"]), (&json!(true), &json!(true)));
        change(&mut con, &px);
        start(&sc, &px);
        for (who, app) in [("which checked it before", &a), ("started afterwards", &c)] {
            for _ in 0..2 {
                assert_eq!(audit(app).await["chain_valid"], *what == "nothing", "{what}, on a server {who}");
                rusetect_server::audit::recheck_now(if who.starts_with("started") { &sc } else { &sa });
            }
        }
    }
}

/// A chain signed with the old key and one signed with the new key are both good while the old public key is configured;
/// a head nobody signed is not.
#[tokio::test]
async fn audit_heads_signed_with_an_earlier_key_still_verify() {
    let Some(r) = redis_server() else { return };
    let (a, sa) = signed_instance(&r.1, "kr:");
    note(&sa, 0, 1);
    get(&a, "/api/health").await;
    let old = sa.state.lock().unwrap().signer.public_b64.clone();
    let (b, sb) = signed_instance(&r.1, "kr:");
    note(&sb, 1, 1);
    get(&b, "/api/health").await;
    assert_eq!(audit(&b).await["chain_valid"], false, "the old key is not known");
    sb.state.lock().unwrap().signer.previous = vec![old];
    rusetect_server::audit::recheck_now(&sb);
    assert_eq!(audit(&b).await["chain_valid"], true);
    let (c, _, _) = redis_instance(&r, "kr:");
    let seen = audit(&c).await;
    assert_eq!((&seen["chain_valid"], &seen["chain_signed"]), (&json!(true), &json!(false)), "without a key of its own it checks hashes only, and says so");
    let (_, sd, _) = redis_instance(&r, "kr:");
    let d = rusetect_server::build_app(sd.clone());
    note(&sd, 2, 1);
    get(&d, "/api/health").await;
    assert_eq!(audit(&b).await["chain_valid"], false, "a chain without a signature");
}

/// A store that accepts connections and never answers: a request waits for it once and for a limited time, the next ones
/// and /api/health not at all, and the entries still wait to be stored.
#[test]
fn a_store_that_never_answers_does_not_stop_the_server() {
    // a runtime that is not waited for: a server blocked for ever must fail this test, not hang it
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let r = rt.block_on(rt.spawn(never_answers()));
    rt.shutdown_background();
    r.unwrap();
}

async fn never_answers() {
    let hung = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("redis://:secret@{}/1", hung.local_addr().unwrap());
    std::thread::spawn(move || hung.incoming().collect::<Vec<_>>());
    let (app, shared) = signed_instance(&url, "hg:");
    note(&shared, 0, 1);
    let verify = |app: axum::Router| async move {
        let t = std::time::Instant::now();
        tokio::time::timeout(std::time::Duration::from_secs(20), post(&app, "/api/v2/verify", json!({"signed_fields": {}, "signature": "AA=="}))).await.expect("answered");
        t.elapsed().as_secs_f64()
    };
    let first: Vec<_> = (0..30).map(|_| tokio::spawn(verify(app.clone()))).collect();
    for t in first {
        let waited = t.await.unwrap();
        assert!(waited < 7.0, "one time limit at most: {waited}");
    }
    // the store counts as down when the first attempt ends, a moment after the limit
    let t = std::time::Instant::now();
    while t.elapsed().as_secs() < 3 && get(&app, "/api/health").await["store"]["reachable"] != false {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    for _ in 0..12 {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await; // the sweep tries in the meantime
        let waited = verify(app.clone()).await;
        assert!(waited < 1.0, "a store known to be down is not asked by requests: {waited}");
    }
    let t = std::time::Instant::now();
    let health = get(&app, "/api/health").await;
    assert!(t.elapsed().as_secs_f64() < 1.0);
    assert_eq!((&health["audit"]["unsaved"], &health["ready"]), (&json!(1), &json!(false)));
}

/// The connection logs in and selects the database of the URL (live.rs does it, not the redis crate).
#[tokio::test]
async fn the_store_is_reached_with_the_password_and_database_of_its_url() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    redis::cmd("CONFIG").arg("SET").arg("requirepass").arg("pw").query::<()>(&mut con).unwrap();
    redis::cmd("SELECT").arg(2).query::<()>(&mut con).unwrap();
    let host = r.1.trim_start_matches("redis://").trim_end_matches("/0");
    for (i, (url, works)) in [(format!("redis://:pw@{host}/2"), true), (format!("redis://default:pw@{host}/2"), true), (format!("redis://:no@{host}/2"), false)].iter().enumerate() {
        let (app, shared) = signed_instance(url, &format!("pw{i}:"));
        note(&shared, 0, 1);
        get(&app, "/api/health").await;
        assert_eq!(get(&app, "/api/health").await["audit"]["unsaved"], json!(!works as u8), "{i}");
        assert_eq!(redis::cmd("HLEN").arg(format!("pw{i}:audit:log")).query::<u8>(&mut con).unwrap(), *works as u8, "{i}");
    }
}

/// The server binary: an entry that waits (here because the store was away for a moment) is stored on a normal stop.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_signal_stores_the_entries_that_wait() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    for signal in ["TERM", "INT"] {
        let ln = link(&r).await;
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}/api");
        let prefix = format!("st{signal}:");
        let mut server = Command::new(env!("CARGO_BIN_EXE_rusetect-server")).args(["--host", "127.0.0.1", "--port", &port.to_string()])
            .env_remove("RUSETECT_DEMO").env("RUSETECT_ANALYST_KEYS", r#"{"analyst-key-0123456789": {"analyst": "asha", "role": "analyst"}}"#)
            .env("RUSETECT_SIGNING_KEY", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=").env("RUSETECT_CONSORTIUM_SECRET", "test-consortium-secret")
            .env("RUSETECT_HASH_SALT", "test-hash-salt").env("REDIS_URL", &ln.1).env("RUSETECT_REDIS_PREFIX", &prefix)
            .stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
        let health = || { let q = http.get(format!("{base}/health")).send(); async { Some(q.await.ok()?.json::<Value>().await.unwrap()) } };
        let mut up = false;
        for _ in 0..400 {
            up = health().await.is_some();
            if up {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(up, "the server started");
        let payment = json!({"timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": "ST1", "to_bank": "011", "to_account": "ST2",
                             "amount_paid": 9300, "payment_format": "ACH", "consent": true, "message": "The finance office has revised the vendor details. Please remit the balance to the replacement beneficiary ahead of the afternoon cutoff. Call 9876543210 or pay vendor.new@ybl."});
        let post = |path: String, body: Value| http.post(format!("{base}{path}")).header("x-analyst-key", "analyst-key-0123456789").json(&body).send();
        let alert = post("/v2/assess".into(), payment).await.unwrap().json::<Value>().await.unwrap();
        let aid = alert["alert_id"].as_str().expect("the assessment opened an alert").to_string();
        assert_eq!(health().await.unwrap()["audit"]["unsaved"], 0);
        let stored: u64 = redis::cmd("HLEN").arg(format!("{prefix}audit:log")).query(&mut con).unwrap();
        ln.set(2);
        let q = post(format!("/v2/alerts/{aid}/customer"), json!({"answer": "stop"})).await.unwrap();
        assert_eq!(q.status(), 200, "{}", q.text().await.unwrap());
        let waiting = health().await.unwrap()["audit"]["unsaved"].as_u64().unwrap();
        assert!(waiting > 0, "the customer's answer has an entry");
        // the store answers again only after the first try of the stopping server
        tokio::spawn(async move { tokio::time::sleep(std::time::Duration::from_millis(700)).await; ln.set(0); });
        assert!(Command::new("kill").args([&format!("-{signal}"), &server.id().to_string()]).status().unwrap().success());
        let t = std::time::Instant::now();
        while server.try_wait().unwrap().is_none() {
            if t.elapsed().as_secs() > 10 {
                let _ = server.kill();
                panic!("{signal}: still running after 10 s");
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(redis::cmd("HLEN").arg(format!("{prefix}audit:log")).query::<u64>(&mut con).unwrap(), stored + waiting, "SIG{signal}");
    }
}

/// Alert numbers of /v2/assess are per process: they are not in the pack of a live alert, so every instance signs the
/// same pack. An entry changed in Redis is left out of the pack, and the pack names its place.
#[tokio::test]
async fn an_evidence_pack_holds_only_what_the_store_holds_unchanged() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, sa) = signed_instance(&r.1, "ep:");
    let (b, sb) = restarted(&r.1, "ep:", &sa);
    let aid = blocked_event(&a, "epa").await["alert_id"].as_str().unwrap().to_string();
    assert_eq!(status_of(&a, review(&aid, "demo-analyst-1", "hold", "nonce-ep-hold")).await.0, StatusCode::OK);
    let path = format!("/api/v2/alerts/{aid}/evidence");
    let first = get(&b, &path).await;
    {
        let mut s = sa.state.lock().unwrap();
        let own = json!({"alert_id": "A00001", "status": "open", "payment": s.desk.alerts[&aid]["payment"], "actions": []});
        s.desk.alerts.insert("A00001".into(), own);
    }
    let pack = get(&a, &path).await;
    assert_eq!((&pack["pack_hash"], &pack["linked_alerts"]), (&first["pack_hash"], &first["linked_alerts"]), "an alert only a has changes nothing");
    assert!(!pack["linked_alerts"].as_array().unwrap().is_empty() && pack.get("refused_audit_entries").is_none(), "{pack}");
    drop(sb);
    let log = stored_audit(&mut con, "ep:");
    let of = |t: &str| log.iter().rposition(|e| e["type"] == t && e["alert_id"] == *aid).unwrap();
    let (held, decided) = (of("analyst_action"), of("live_decision"));
    let mut edited = log[held].clone();
    edited["action"] = json!("release");
    // one entry edited, one renamed to another alert: neither is in the pack, and neither goes unnoticed
    let mut moved = log[decided].clone();
    moved["alert_id"] = json!("L999");
    for (i, e) in [(held, edited), (decided, moved)] {
        redis::cmd("HSET").arg("ep:audit:log").arg(i + 1).arg(e.to_string()).query::<()>(&mut con).unwrap();
    }
    let pack = get(&b, &path).await;
    assert_eq!(pack["refused_audit_entries"], json!([decided + 1, held + 1]), "{pack}");
    assert_eq!(pack["audit_entries"].as_array().unwrap().len() + 2, first["audit_entries"].as_array().unwrap().len());
    assert_ne!(pack["pack_hash"], first["pack_hash"]);
    let draft = get(&b, &format!("/api/v2/alerts/{aid}/str")).await;
    assert!(draft["summary"].as_str().unwrap().ends_with(" 2 audit log entries about this alert were changed or removed in the store and are not in the evidence pack."), "{draft}");
}

/// Wait until everything `s` appended is stored.
async fn all_stored(s: &rusetect_server::AppRef) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while { let s = s.state.lock().unwrap(); s.desk.saved < s.desk.total() } {
        assert!(std::time::Instant::now() < deadline, "not stored within 60 s");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// GET /v2/audit reads a long log in parts: ask until there is a verdict.
async fn verdict(app: &axum::Router) -> Value {
    loop {
        let log = audit(app).await;
        if !log["chain_valid"].is_null() {
            return log;
        }
    }
}

/// Only the newest stored entries stay in memory (G-25), and every answer is the same as with all of them. Then the store
/// loses more than those: the process starts a new chain that says so, and stores what it still has.
#[tokio::test]
async fn the_memory_keeps_a_tail_of_the_stored_audit_log_and_the_answers_do_not_change() {
    use rusetect::review::TAIL;
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, sa) = signed_instance(&r.1, "tl:");
    let (b, sb) = restarted(&r.1, "tl:", &sa);
    let aid = blocked_event(&a, "tla").await["alert_id"].as_str().unwrap().to_string();
    // an alert of /v2/assess with the same number in each process
    for (s, by) in [(&sa, "a"), (&sb, "b")] {
        let mut s = s.state.lock().unwrap();
        s.desk.alerts.insert("A00001".into(), json!({"alert_id": "A00001", "status": "open", "payment": {"from_account": by}, "actions": []}));
        s.desk.append(json!({"type": "alert_opened", "alert_id": "A00001", "by": by}));
    }
    let open = Request::builder().method("POST").uri("/api/v2/investigations").header("content-type", "application/json").header("x-analyst-key", "demo-analyst-1")
        .header("x-nonce", "nonce-tl-case").body(Body::from(json!({"title": "ring", "alert_ids": [aid, "A00001"]}).to_string())).unwrap();
    let (st, case) = status_of(&a, open).await;
    assert_eq!(st, StatusCode::OK, "{case}");
    {
        let mut s = sa.state.lock().unwrap();
        s.desk.append(json!({"type": "evidence_upload", "case_id": case["case_id"], "sha256": "f1"}));
        s.desk.append(json!({"type": "evidence_delete", "sha256": "f1"}));
    }
    get(&a, "/api/health").await;
    get(&b, "/api/health").await;
    all_stored(&sa).await;
    all_stored(&sb).await;
    let paths = ["/api/v2/alerts/A00001/evidence".into(), format!("/api/v2/alerts/{aid}/evidence"), format!("/api/v2/investigations/{}", case["case_id"].as_str().unwrap()),
                 "/api/v2/transactions/tla-2".into(), "/api/v2/audit?limit=5&before=6".into()];
    let read = || { let (a, paths) = (a.clone(), paths.clone()); async move {
        let mut out = vec![];
        for p in &paths {
            out.push(get(&a, p).await);
        }
        out[4] = out[4]["entries"].clone();
        out
    } };
    let before = read().await;
    let own = before[0]["audit_entries"].as_array().unwrap();
    assert!(own[0]["by"] == "a" && own.iter().all(|e| e["by"] != "b"), "only what this process wrote: {}", before[0]);
    let types = |v: &Value| v["audit_entries"].as_array().unwrap().iter().map(|e| e["type"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let on_case = types(&before[2]);
    assert!(["alert_opened", "live_decision", "case_event", "evidence_upload", "evidence_delete"].iter().all(|t| on_case.iter().any(|x| x == t)), "{on_case:?}");
    assert_eq!(before[2]["audit_entries"].as_array().unwrap().iter().filter(|e| e["by"].is_string()).map(|e| &e["by"]).collect::<Vec<_>>(), ["a"]);

    note(&sa, 0, TAIL + 20);
    get(&a, "/api/health").await;
    all_stored(&sa).await;
    {
        let s = sa.state.lock().unwrap();
        assert_eq!(s.desk.log.len(), TAIL, "the memory holds the tail");
        assert_eq!(s.desk.after(0)[0]["type"], "note", "and none of the entries asked for below");
    }
    assert_eq!(read().await, before);
    let log = verdict(&a).await;
    assert_eq!((&log["chain_valid"], &log["chain_checked"]), (&json!(true), &log["total"]), "{log}");
    assert_eq!(log["total"], stored_audit(&mut con, "tl:").len());

    // an entry of the own alert that was changed in the store is refused, not shown
    let stored = stored_audit(&mut con, "tl:");
    let at = stored.iter().position(|e| e["by"] == "a").unwrap();
    let mut edited = stored[at].clone();
    edited["type"] = json!("edited");
    let mut put = |e: &Value| redis::cmd("HSET").arg("tl:audit:log").arg(at + 1).arg(e.to_string()).query::<()>(&mut con).unwrap();
    put(&edited);
    assert_eq!(get(&a, &paths[0]).await["refused_audit_entries"], json!([at + 1]));
    put(&stored[at]);

    // the store comes back empty: the entries that left the memory are lost
    redis::cmd("DEL").arg("tl:audit:log").arg("tl:audit:n").arg("tl:audit:by").arg("tl:audit:heads").query::<()>(&mut con).unwrap();
    let (old, dropped) = { let s = sa.state.lock().unwrap(); (s.desk.chain.clone(), s.desk.total() - s.desk.log.len()) };
    note(&sa, TAIL + 20, 1);
    get(&a, "/api/health").await;
    all_stored(&sa).await;
    let stored = stored_audit(&mut con, "tl:");
    assert_eq!(stored.len(), TAIL + 2, "a line about the loss, then all that was in memory");
    assert_eq!((&stored[0]["type"], &stored[0]["after_chain"], &stored[0]["entries_kept"], &stored[0]["entries_lost"]),
               (&json!("audit_chain_restarted"), &json!(old), &json!(0), &json!(dropped)));
    assert!(stored[1..].iter().map(|e| e["i"].as_u64().unwrap()).eq(20..=TAIL as u64 + 20) && stored.iter().all(|e| e["chain"] != *old));
    rusetect_server::audit::recheck_now(&sa);
    assert_eq!(verdict(&a).await["chain_valid"], false, "a process that had read the lost entries misses them");
    let (c, _) = restarted(&r.1, "tl:", &sa);
    assert_eq!(verdict(&c).await["chain_valid"], true);
}

/// Someone changes the head of a running process's chain in Redis. An entry that was never stored must not count as stored.
#[tokio::test]
async fn a_forged_head_neither_loses_entries_nor_restarts_the_chain() {
    use rusetect::review::TAIL;
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, sa) = signed_instance(&r.1, "fh:");
    let head = |con: &mut redis::Connection, chain: &str| redis::cmd("HGET").arg("fh:audit:heads").arg(chain).query::<String>(con).unwrap();
    let put = |con: &mut redis::Connection, chain: &str, h: &str| redis::cmd("HSET").arg("fh:audit:heads").arg(chain).arg(h).query::<()>(con).unwrap();
    let state = || { let s = sa.state.lock().unwrap(); (s.desk.chain.clone(), s.desk.total(), s.desk.saved) };
    note(&sa, 0, 5);
    get(&a, "/api/health").await;
    all_stored(&sa).await;
    let chain = state().0;
    let early = head(&mut con, &chain);
    note(&sa, 5, TAIL + 5);
    get(&a, "/api/health").await;
    all_stored(&sa).await;
    let good = head(&mut con, &chain);
    let n = TAIL + 10; // stored, and 3 more in each round; all but the last TAIL left the memory
    // far above, inside the next batch, the last one, the last one dropped, below that
    for (i, seq) in [1_000_000_000, n + 3 + 2, n + 6, n + 9 - TAIL, 3].into_iter().enumerate() {
        let mut forged: Value = serde_json::from_str(&good).unwrap();
        (forged["seq"], forged["hash"]) = (json!(seq), json!("f".repeat(64)));
        put(&mut con, &chain, &forged.to_string());
        note(&sa, n + 3 * i, 3);
        for _ in 0..2 {
            assert_eq!(get(&a, "/api/health").await["audit"]["unsaved"], 3, "head at {seq}");
        }
        assert_eq!(state(), (chain.clone(), n + 3 * i + 3, n + 3 * i), "head at {seq}: the same chain, and the entries wait");
        let page = audit(&a).await;
        assert_eq!((&page["chain_valid"], &page["total"]), (&json!(false), &json!(n + 3 * i + 3)), "head at {seq}: they are shown");
        // repaired: they are stored
        let last = &stored_audit(&mut con, "fh:")[n + 3 * i - 1];
        let mut right: Value = serde_json::from_str(&good).unwrap();
        (right["seq"], right["hash"]) = (last["seq"].clone(), last["hash"].clone());
        put(&mut con, &chain, &right.to_string());
        get(&a, "/api/health").await;
        all_stored(&sa).await;
        assert!(stored_audit(&mut con, "fh:").iter().map(|e| e["i"].as_u64().unwrap()).eq(0..(n + 3 * i + 3) as u64), "head at {seq}: each once, in order");
    }
    // this server's own earlier head (an old copy came back), then one without a signature on a server without a key: one new
    // chain each time, with all that was in memory
    for forge in [false, true] {
        let (chain, total, _) = state();
        let mut low: Value = serde_json::from_str(&early).unwrap();
        if forge {
            sa.state.lock().unwrap().signer.ephemeral = true;
            low = json!({"chain": chain, "seq": 1, "hash": "f"});
        }
        put(&mut con, &chain, &low.to_string());
        note(&sa, total, 1);
        let in_memory = sa.state.lock().unwrap().desk.log.len();
        get(&a, "/api/health").await;
        all_stored(&sa).await;
        let (new, total, _) = state();
        assert_ne!(new, chain);
        assert_eq!((total, stored_audit(&mut con, "fh:").iter().filter(|e| e["chain"] == new).count()), (in_memory + 1, in_memory + 1));
        note(&sa, total, 1);
        get(&a, "/api/health").await;
        all_stored(&sa).await;
        assert_eq!(state().0, new, "and no other one");
    }
}

/// A bad log is not read again for every call: within a minute the answer comes from memory.
#[tokio::test]
async fn a_bad_audit_log_is_read_again_once_a_minute_at_most() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, sa) = signed_instance(&r.1, "bd:");
    note(&sa, 0, 3);
    get(&a, "/api/health").await;
    let good = stored_audit(&mut con, "bd:")[1].to_string();
    let mut put = |v: &str| redis::cmd("HSET").arg("bd:audit:log").arg(2).arg(v).query::<()>(&mut con).unwrap();
    put(&good.replace("\"i\":1", "\"i\":9"));
    let first = audit(&a).await;
    assert_eq!((&first["chain_valid"], &first["chain_checked"]), (&json!(false), &json!(1)));
    put(&good);
    note(&sa, 3, 1);
    get(&a, "/api/health").await;
    let kept = audit(&a).await;
    assert_eq!((&kept["chain_valid"], &kept["chain_checked"], &kept["total"]), (&json!(false), &json!(1), &json!(4)), "the verdict is kept, the page is current");
    assert_eq!(kept["entries"].as_array().unwrap().len(), 4);
    rusetect_server::audit::recheck_now(&sa);
    assert_eq!(audit(&a).await["chain_valid"], true);
}

/// Redis comes back without its newest entries (a failover). Running processes store theirs again and the log is valid for
/// them too, not only for a process started later. An entry of a process that is gone stays missed by those that read it.
#[tokio::test]
async fn running_instances_check_the_log_again_after_a_failover() {
    let Some(r) = redis_server() else { return };
    let mut con = redis::Client::open(r.1.as_str()).unwrap().get_connection().unwrap();
    let (a, sa) = signed_instance(&r.1, "fo:");
    let (b, sb) = restarted(&r.1, "fo:", &sa);
    let copy = |con: &mut redis::Connection, from: &str, to: &str| {
        for k in ["log", "n", "by", "heads"] {
            redis::cmd("COPY").arg(format!("{from}audit:{k}")).arg(format!("{to}audit:{k}")).arg("REPLACE").query::<()>(con).unwrap();
        }
    };
    let store = |app: &axum::Router, s: &rusetect_server::AppRef, from, n| { note(s, from, n); let app = app.clone(); async move { get(&app, "/api/health").await } };
    let valid = |app: &axum::Router| { let app = app.clone(); async move { audit(&app).await["chain_valid"].clone() } };
    store(&a, &sa, 0, 3).await;
    store(&b, &sb, 3, 3).await;
    copy(&mut con, "fo:", "old:");
    store(&a, &sa, 6, 2).await;
    store(&b, &sb, 8, 2).await;
    assert_eq!((valid(&a).await, valid(&b).await), (json!(true), json!(true)));
    copy(&mut con, "old:", "fo:");
    store(&b, &sb, 10, 1).await;
    for _ in 0..2 {
        assert_eq!((valid(&a).await, valid(&b).await), (json!(false), json!(false)), "a has not stored its two again");
    }
    store(&a, &sa, 11, 1).await;
    rusetect_server::audit::recheck_now(&sa);
    rusetect_server::audit::recheck_now(&sb);
    assert_eq!(stored_audit(&mut con, "fo:").len(), 12);
    for _ in 0..2 {
        assert_eq!((valid(&a).await, valid(&b).await), (json!(true), json!(true)));
    }
    // a third process stores one entry and ends, and that entry is lost
    copy(&mut con, "fo:", "old:");
    let (c, sc) = restarted(&r.1, "fo:", &sa);
    store(&c, &sc, 12, 1).await;
    drop((c, sc));
    assert_eq!(valid(&a).await, true);
    copy(&mut con, "old:", "fo:");
    store(&a, &sa, 13, 1).await;
    for _ in 0..2 {
        rusetect_server::audit::recheck_now(&sa);
        assert_eq!(valid(&a).await, false, "nobody stores that entry again");
    }
}

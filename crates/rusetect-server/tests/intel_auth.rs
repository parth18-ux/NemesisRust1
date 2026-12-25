//! Role checks on the website endpoints with configured analyst keys (not the public demo): its own test binary, since
//! the keys are read once per process.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const KEYS: &str = r#"{"viewer-key-0123456789": {"analyst": "ops.view", "role": "viewer"}, "channel-key-0123456789": {"analyst": "core.banking", "role": "channel"},
    "analyst-key-0123456789": {"analyst": "asha", "role": "analyst"}, "second-key-0123456789": {"analyst": "ravi", "role": "analyst"},
    "supervisor-key-0123456789": {"analyst": "meera", "role": "supervisor"}}"#;

async fn call(app: &axum::Router, method: &str, path: &str, key: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(path).header("content-type", "application/json").header("x-nonce", format!("{:032x}", rand::random::<u128>()));
    if let Some(k) = key {
        b = b.header("x-analyst-key", k);
    }
    let r = app.clone().oneshot(b.body(body.map(|v| Body::from(v.to_string())).unwrap_or_else(Body::empty)).unwrap()).await.unwrap();
    let st = r.status();
    (st, serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap_or(Value::Null))
}

/// The shared request count is asked only for requests with a good key: a stranger must not spend the store's commands.
/// Skipped when redis-server is not installed.
#[tokio::test]
async fn a_request_without_a_good_key_costs_no_redis_command() {
    std::env::set_var("RUSETECT_ANALYST_KEYS", KEYS);
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    struct Server(std::process::Child);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }
    let Ok(child) = std::process::Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"])
        .stdout(std::process::Stdio::null()).spawn() else { return eprintln!("redis-server not installed: skipping") };
    let _server = Server(child);
    let url = format!("redis://127.0.0.1:{port}/0");
    let mut con = (0..100).find_map(|_| {
        std::thread::sleep(std::time::Duration::from_millis(50));
        redis::Client::open(url.as_str()).unwrap().get_connection().ok()
    }).unwrap();
    let mut state = rusetect_server::AppState::load();
    state.live = rusetect_server::live::Live::redis(&url, "g:").unwrap();
    let app = rusetect_server::build_app(std::sync::Arc::new(rusetect_server::Shared::new(state)));
    let mut counted = || redis::cmd("KEYS").arg("g:rate:*").query::<Vec<String>>(&mut con).unwrap().len();
    for (method, path, key, want) in [
        ("GET", "/api/v2/stats", None, StatusCode::UNAUTHORIZED),
        ("GET", "/api/v2/stats", Some("wrong-key-0123456789"), StatusCode::UNAUTHORIZED),
        ("POST", "/api/v2/payments/batch", Some("viewer-key-0123456789"), StatusCode::FORBIDDEN),
        ("GET", "/api/v2/model-card", None, StatusCode::OK),
        ("GET", "/api/health", None, StatusCode::OK),
    ] {
        assert_eq!((call(&app, method, path, key, None).await.0, counted()), (want, 0), "{path}");
    }
    assert_eq!((call(&app, "GET", "/api/v2/stats", Some("viewer-key-0123456789"), None).await.0, counted()), (StatusCode::OK, 1));
}

#[tokio::test]
async fn configured_keys_gate_reads_and_case_work_by_role() {
    std::env::set_var("RUSETECT_ANALYST_KEYS", KEYS);
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    let shared = rusetect_server::new_shared();
    let app = rusetect_server::build_app(shared.clone());
    // the mule fixture through the channel key: the first forward the engine flags opens an alert
    let pay = |from: &str, to: &str, min: usize, amount: f64| json!({"timestamp": format!("2022-09-09 {:02}:{:02}", 10 + min / 60, min % 60),
        "from_bank": if from == "MULE" { "0200" } else { "0100" }, "from_account": from, "to_bank": if to == "MULE" { "0200" } else { "0300" }, "to_account": to,
        "amount_paid": amount, "payment_currency": "Rupee", "payment_format": "ACH"});
    assert_eq!(call(&app, "POST", "/api/v2/assess", Some("viewer-key-0123456789"), Some(pay("V0", "MULE", 0, 9500.0))).await.0, StatusCode::FORBIDDEN);
    let mut fwd = Value::Null;
    for (i, amt) in [9500.0, 12000.0, 18000.0, 14500.0, 9900.0, 16500.0, 11200.0, 17800.0, 10400.0, 15000.0, 13300.0, 19500.0].into_iter().enumerate() {
        assert_eq!(call(&app, "POST", "/api/v2/assess", Some("channel-key-0123456789"), Some(pay(&format!("V{i}"), "MULE", i * 7, amt))).await.0, StatusCode::OK);
        fwd = call(&app, "POST", "/api/v2/assess", Some("channel-key-0123456789"), Some(pay("MULE", "COLL", i * 7 + 1, (amt * 98.0f64).round() / 100.0))).await.1;
        if fwd["alert_id"].is_string() {
            break;
        }
    }
    let alert = fwd["alert_id"].as_str().unwrap_or_else(|| panic!("a forward is flagged: {fwd}")).to_string();

    // reads name accounts: no key and an unknown key are refused, every role reads
    let reads = ["/api/v2/dashboard".to_string(), "/api/v2/transactions".into(), format!("/api/v2/transactions/{alert}"), "/api/v2/graph?account=MULE".into(),
                 "/api/v2/investigations".into(), "/api/v2/cases?limit=5".into(), "/api/v2/campaigns".into(), "/api/v2/fixtures/mule".into(),
                 "/api/v2/message-model".into()];
    for path in &reads {
        assert_eq!(call(&app, "GET", path, None, None).await.0, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(call(&app, "GET", path, Some("wrong-key-0123456789"), None).await.0, StatusCode::UNAUTHORIZED, "{path}");
        for key in ["viewer-key-0123456789", "channel-key-0123456789", "analyst-key-0123456789", "supervisor-key-0123456789"] {
            assert_eq!(call(&app, "GET", path, Some(key), None).await.0, StatusCode::OK, "{path} {key}");
        }
    }
    // the stored alert is what /assess answered: an assess alert is a transaction of source `assess`
    let (_, t) = call(&app, "GET", &format!("/api/v2/transactions/{alert}"), Some("viewer-key-0123456789"), None).await;
    assert_eq!((t["transaction"]["source"].as_str(), &t["transaction"]["risk"], &t["transaction"]["reasons"]), (Some("assess"), &fwd["payment"]["risk"], &fwd["payment"]["reasons"]));

    // consortium check is a write: channel and above; outside demo mode no demo key is listed, to anyone
    // runs before the review below publishes 0200:MULE, so `flagged` is still false here
    let check = json!({"identifier": "0200:MULE"});
    assert_eq!(call(&app, "POST", "/api/v2/consortium/check", None, Some(check.clone())).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call(&app, "POST", "/api/v2/consortium/check", Some("viewer-key-0123456789"), Some(check.clone())).await.0, StatusCode::FORBIDDEN);
    assert_eq!(call(&app, "POST", "/api/v2/consortium/check", Some("channel-key-0123456789"), Some(check)).await.1["flagged"], false);
    assert_eq!(call(&app, "GET", "/api/v2/demo/analysts", None, None).await, (StatusCode::OK, json!([])));
    assert_eq!(call(&app, "GET", "/api/v2/demo/analysts", Some("supervisor-key-0123456789"), None).await, (StatusCode::OK, json!([])));

    // whoami: the key's analyst and role; alerts from a configured-key instance are not demo
    assert_eq!(call(&app, "GET", "/api/v2/whoami", None, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call(&app, "GET", "/api/v2/whoami", Some("wrong-key-0123456789"), None).await.0, StatusCode::UNAUTHORIZED);
    let (_, w) = call(&app, "GET", "/api/v2/whoami", Some("second-key-0123456789"), None).await;
    assert_eq!((w["analyst"].as_str(), w["role"].as_str(), w["demo_mode"].as_bool()), (Some("ravi"), Some("analyst"), Some(false)));
    let (s, p) = call(&app, "GET", "/api/v2/alerts?limit=5", Some("viewer-key-0123456789"), None).await;
    assert_eq!((s, p["demo"].as_u64()), (StatusCode::OK, Some(0)), "{p}");
    assert_eq!(call(&app, "GET", "/api/v2/alerts?limit=5", None, None).await.0, StatusCode::UNAUTHORIZED);

    // case work: analysts and supervisors only
    let triage = format!("/api/v2/alerts/{alert}/triage");
    let open = json!({"title": "forward", "alert_ids": [alert]});
    for (key, want) in [(None, StatusCode::UNAUTHORIZED), (Some("wrong-key-0123456789"), StatusCode::UNAUTHORIZED),
                        (Some("viewer-key-0123456789"), StatusCode::FORBIDDEN), (Some("channel-key-0123456789"), StatusCode::FORBIDDEN)] {
        assert_eq!(call(&app, "POST", &triage, key, Some(json!({"priority": "high"}))).await.0, want, "{key:?}");
        assert_eq!(call(&app, "POST", "/api/v2/investigations", key, Some(open.clone())).await.0, want, "{key:?}");
        assert_eq!(call(&app, "POST", "/api/v2/investigations/INV-00001/actions", key, Some(json!({"action": "comment", "text": "x"}))).await.0, want, "{key:?}");
    }
    assert_eq!(call(&app, "POST", &triage, Some("analyst-key-0123456789"), Some(json!({"assignee": "ravi"}))).await.0, StatusCode::FORBIDDEN, "not hers to give");
    assert_eq!(call(&app, "POST", &triage, Some("supervisor-key-0123456789"), Some(json!({"assignee": "core.banking"}))).await.0, StatusCode::BAD_REQUEST, "a channel is not an analyst");
    assert_eq!(call(&app, "POST", &triage, Some("analyst-key-0123456789"), Some(json!({"assignee": "asha", "priority": "high"}))).await.1["workflow"]["assignee"], "asha");
    let (s, c) = call(&app, "POST", "/api/v2/investigations", Some("analyst-key-0123456789"), Some(open)).await;
    assert_eq!(s, StatusCode::OK, "{c}");
    let actions = format!("/api/v2/investigations/{}/actions", c["case_id"].as_str().unwrap());
    let step = |key: &'static str, action: &'static str| { let (app, actions) = (app.clone(), actions.clone());
        async move { call(&app, "POST", &actions, Some(key), Some(json!({"action": action, "text": "reviewed"}))).await.0 } };
    assert_eq!(step("analyst-key-0123456789", "request_close").await, StatusCode::OK);
    assert_eq!(step("analyst-key-0123456789", "approve_close").await, StatusCode::BAD_REQUEST, "maker and checker differ");
    assert_eq!(step("second-key-0123456789", "approve_close").await, StatusCode::OK);
    assert_eq!(step("second-key-0123456789", "reopen").await, StatusCode::FORBIDDEN);
    assert_eq!(step("supervisor-key-0123456789", "reopen").await, StatusCode::OK);

    // the narrative draft is a case read: no key or an unknown key 401, every role reads it, an unknown case 404;
    // accepting it into a comment is case work, refused to a viewer
    let narrative = format!("/api/v2/investigations/{}/narrative", c["case_id"].as_str().unwrap());
    assert_eq!(call(&app, "GET", &narrative, None, None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call(&app, "GET", &narrative, Some("wrong-key-0123456789"), None).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call(&app, "GET", "/api/v2/investigations/INV-99999/narrative", Some("viewer-key-0123456789"), None).await.0, StatusCode::NOT_FOUND);
    let (s, n) = call(&app, "GET", &narrative, Some("viewer-key-0123456789"), None).await;
    assert_eq!((s, n["requires_human_review"].as_bool()), (StatusCode::OK, Some(true)), "{n}");
    assert_eq!(call(&app, "POST", &actions, Some("viewer-key-0123456789"), Some(json!({"action": "comment", "text": "accepted draft"}))).await.0, StatusCode::FORBIDDEN);

    // G-14: the reads the handlers guard with require_reader need a key over HTTP too
    let guarded = [format!("/api/v2/alerts/{alert}/evidence"), format!("/api/v2/alerts/{alert}/str"), "/api/v2/audit".into(),
                   "/api/v2/messages".into(), "/api/v2/live".into()];
    for path in &guarded {
        assert_eq!(call(&app, "GET", path, None, None).await.0, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(call(&app, "GET", path, Some("wrong-key-0123456789"), None).await.0, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(call(&app, "GET", path, Some("viewer-key-0123456789"), None).await.0, StatusCode::OK, "{path}");
    }

    // review: analysts and supervisors only; two analysts block, and the block publishes as this bank
    let review = format!("/api/v2/alerts/{alert}/review");
    for (key, want) in [(None, StatusCode::UNAUTHORIZED), (Some("wrong-key-0123456789"), StatusCode::UNAUTHORIZED),
                        (Some("viewer-key-0123456789"), StatusCode::FORBIDDEN), (Some("channel-key-0123456789"), StatusCode::FORBIDDEN)] {
        assert_eq!(call(&app, "POST", &review, key, Some(json!({"action": "approve_block"}))).await.0, want, "{key:?}");
    }
    assert_eq!(call(&app, "POST", &review, Some("analyst-key-0123456789"), Some(json!({"action": "approve_block"}))).await.0, StatusCode::OK);
    let (s, a) = call(&app, "POST", &review, Some("second-key-0123456789"), Some(json!({"action": "approve_block"}))).await;
    assert_eq!((s, a["status"].as_str(), a["published"].is_u64()), (StatusCode::OK, Some("blocked"), true), "{a}");

    // consortium publish: analysts and supervisors only, and outside demo mode always signed as this bank
    let publish = json!({"bank": "BANK-B", "identifier": "0200:OTHER"});
    for (key, want) in [(None, StatusCode::UNAUTHORIZED), (Some("wrong-key-0123456789"), StatusCode::UNAUTHORIZED),
                        (Some("viewer-key-0123456789"), StatusCode::FORBIDDEN), (Some("channel-key-0123456789"), StatusCode::FORBIDDEN)] {
        assert_eq!(call(&app, "POST", "/api/v2/consortium/publish", key, Some(publish.clone())).await.0, want, "{key:?}");
    }
    for key in ["analyst-key-0123456789", "supervisor-key-0123456789"] {
        let (s, e) = call(&app, "POST", "/api/v2/consortium/publish", Some(key), Some(publish.clone())).await;
        assert_eq!((s, e["bank"].as_str()), (StatusCode::OK, Some(rusetect_server::THIS_BANK)), "{key} {e}");
    }

    // demo reset and next wipe or replay state: outside demo mode refused to every role, a supervisor included (T-05),
    // and the audit log and desk are left as they were
    let ledger = || { let st = shared.state.lock().unwrap(); let n = st.desk.alerts.iter().len(); (st.desk.log.clone(), n) };
    let before = ledger();
    for path in ["/api/v2/demo/reset?warm=false", "/api/v2/demo/next?n=5"] {
        for (key, want) in [(None, StatusCode::UNAUTHORIZED), (Some("wrong-key-0123456789"), StatusCode::UNAUTHORIZED),
                            (Some("viewer-key-0123456789"), StatusCode::FORBIDDEN), (Some("channel-key-0123456789"), StatusCode::FORBIDDEN),
                            (Some("analyst-key-0123456789"), StatusCode::FORBIDDEN)] {
            assert_eq!(call(&app, "POST", path, key, None).await.0, want, "{path} {key:?}");
        }
        let (s, r) = call(&app, "POST", path, Some("supervisor-key-0123456789"), None).await;
        assert_eq!((s, r["detail"]["code"].as_str()), (StatusCode::FORBIDDEN, Some(rusetect_server::DEMO_ROUTE_REFUSED)), "{path} {r}");
    }
    assert!(!before.0.is_empty());
    assert_eq!(ledger(), before, "a refused demo route leaves the ledger unchanged");
}

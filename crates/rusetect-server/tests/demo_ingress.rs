//! Threat T-02: a demo deployment (`RUSETECT_DEMO=1`) publishes everything it holds, so it refuses real-data ingress,
//! the signed payment webhook and the batch upload, with `403` and a stable code. Without the flag both work as before, and the demo's own seeded replay and interactive scoring keep working with it. One test:
//! the flag is a process environment variable, so the steps must not run in parallel.
use axum::body::Body;
use axum::http::{Request, StatusCode};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

const SECRET: &str = "test-webhook-secret-0123456789";

async fn call(app: &axum::Router, method: &str, path: &str, body: Value, headers: &[(&str, String)]) -> (StatusCode, Value) {
    let mut b = Request::builder().method(method).uri(path).header("content-type", "application/json");
    for (k, v) in headers {
        b = b.header(*k, v);
    }
    let r = app.clone().oneshot(b.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let st = r.status();
    (st, serde_json::from_slice(&r.into_body().collect().await.unwrap().to_bytes()).unwrap_or(Value::Null))
}

/// POST a correctly signed payment event.
async fn webhook(app: &axum::Router, id: &str) -> (StatusCode, Value) {
    let body = json!({"event_id": id, "timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": "T02A", "to_bank": "011",
                      "to_account": "T02B", "amount_paid": 9000, "payment_format": "ACH"});
    let ts = chrono::Utc::now().timestamp();
    let mut m = Hmac::<sha2::Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    m.update(format!("{ts}.{body}").as_bytes());
    let sig = format!("v1={}", hex::encode(m.finalize().into_bytes()));
    call(app, "POST", "/api/v2/events/payment", body, &[("x-rusetect-timestamp", ts.to_string()), ("x-rusetect-signature", sig)]).await
}

fn refused(r: &(StatusCode, Value)) -> bool {
    r.0 == StatusCode::FORBIDDEN && r.1["detail"]["code"] == rusetect_server::DEMO_INGRESS_REFUSED
}

#[tokio::test]
async fn demo_mode_refuses_real_ingress_and_keeps_demo_data() {
    std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    std::env::remove_var("RUSETECT_DEMO");
    let app = rusetect_server::build_app(rusetect_server::new_shared());

    // demo mode first: the demo reset answers 409 once a live decision is in the ledger
    std::env::set_var("RUSETECT_DEMO", "1");
    // refused before anything else: a signed event, an unsigned one, and with no webhook secret (not the 503)
    let r = webhook(&app, "t02-during").await;
    assert!(refused(&r), "{r:?}");
    assert!(refused(&call(&app, "POST", "/api/v2/events/payment", json!({}), &[]).await));
    std::env::remove_var("RUSETECT_WEBHOOK_SECRET");
    assert!(refused(&webhook(&app, "t02-nosecret").await));
    std::env::set_var("RUSETECT_WEBHOOK_SECRET", SECRET);
    let batch = json!([{"timestamp": "2022-09-09 10:01", "from_bank": "070", "from_account": "T02E", "to_bank": "011", "to_account": "T02F",
                        "amount_paid": 50, "payment_format": "ACH"}]);
    let cases = || async { call(&app, "GET", "/api/v2/cases?limit=500", Value::Null, &[]).await.1.as_array().unwrap().len() };
    let before = cases().await;
    assert!(refused(&call(&app, "POST", "/api/v2/payments/batch", batch.clone(), &[]).await));
    assert_eq!(cases().await, before, "a refused batch adds no case");
    // nothing reached the live store
    let live = call(&app, "GET", "/api/v2/live", Value::Null, &[]).await.1;
    assert!(!live.to_string().contains("t02-during"), "{live}");

    // demo seeding and the synthetic replay still work
    assert_eq!(call(&app, "POST", "/api/v2/demo/reset", json!({}), &[]).await.0, StatusCode::OK);
    let (st, next) = call(&app, "POST", "/api/v2/demo/next?n=50", json!({}), &[]).await;
    assert_eq!(st, StatusCode::OK, "{next}");
    // and so does interactive scoring of what a visitor types
    let pay = json!({"timestamp": "2022-09-09 10:05", "from_bank": "070", "from_account": "T02C", "to_bank": "011", "to_account": "T02D",
                     "amount_paid": 120, "payment_format": "ACH"});
    assert_eq!(call(&app, "POST", "/api/v2/payment", pay, &[]).await.0, StatusCode::OK);

    // outside demo mode the webhook is unchanged
    std::env::remove_var("RUSETECT_DEMO");
    assert_eq!(webhook(&app, "t02-after").await.0, StatusCode::OK, "only the flag switches the refusal");
    let (st, b) = call(&app, "POST", "/api/v2/payments/batch", batch, &[]).await;
    assert_eq!((st, b["scored"].as_i64()), (StatusCode::OK, Some(1)), "{b}");
}

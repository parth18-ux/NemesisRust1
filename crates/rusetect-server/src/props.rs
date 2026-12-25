//! Property tests of the parsers that read untrusted input: request bodies, numbers and times, and the webhook's
//! signature. Those of the Range header and multipart form are in evidence.rs, and of the S3 list in s3.rs. The cases are
//! random but the same in every run, and a failure prints its case.
use crate::inputs::{AssessIn, PaymentIn, SessionIn};
use crate::live::{verify_signature, TOLERANCE_S};
use crate::{body_json, check_auth_request, parse_obj, validate};
use axum::body::Bytes;
use hmac::{Hmac, Mac};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use rusetect::pyfmt::{hour_dow, parse_minutes, parse_minutes_slash, py_float_str, py_repr};
use rusetect::session_signals::{attack_chain, SHORT_CHAIN_MIN};
use serde_json::{json, Value};

pub(crate) fn rng() -> StdRng {
    StdRng::seed_from_u64(7)
}

pub(crate) fn each(cases: usize, f: impl Fn(&mut StdRng)) {
    let mut r = rng();
    (0..cases).for_each(|_| f(&mut r));
}

/// Up to ten pieces: mostly some of `parts`, else a random character.
pub(crate) fn soup(r: &mut StdRng, parts: &[&str]) -> String {
    (0..r.gen_range(0..=10)).map(|_| if r.gen_ratio(4, 5) { parts[r.gen_range(0..parts.len())].to_string() } else { r.gen::<char>().to_string() }).collect()
}

#[test]
fn any_text_is_a_number_or_none_and_every_float_reads_back_as_written() {
    each(200_000, |r| {
        let s = soup(r, &["1", "0", "9", "_", ".", "e", "E", "+", "-", " ", "inf", "nan", "308", "٣"]);
        if let Some(x) = py_float_str(&s) {
            assert!(!x.is_finite() || py_float_str(&py_repr(x)) == Some(x), "{s:?}");
        }
        let x = f64::from_bits(r.gen());
        if x.is_finite() {
            assert_eq!(py_float_str(&py_repr(x)), Some(x));
        }
    });
}

#[test]
fn any_text_is_a_time_or_none_and_every_minute_reads_back_as_written() {
    let (first, last) = (parse_minutes("0000-01-01 00:00").unwrap(), parse_minutes("9999-12-31 23:59").unwrap());
    each(100_000, |r| {
        let s = soup(r, &["2022", "-", "/", "02", "30", "9", " ", ":", "\u{1c}", "23", "59", "٢"]);
        for t in [parse_minutes(&s), parse_minutes_slash(&s)].into_iter().flatten() {
            assert!((first..=last).contains(&t), "{s:?}");
        }
        let t = r.gen_range(first..=last);
        let d = chrono::DateTime::from_timestamp(t * 60, 0).unwrap();
        assert_eq!(parse_minutes(&d.format("%Y-%m-%d %H:%M").to_string()), Some(t));
        assert_eq!(parse_minutes_slash(&d.format("%Y/%m/%d %H:%M").to_string()), Some(t));
        let (hour, day) = hour_dow(t);
        assert!((0..24).contains(&hour) && (1..=7).contains(&day), "{t}");
    });
}

/// A JSON value of any type; the numbers and texts are the ones at the edges.
fn junk(r: &mut StdRng, depth: usize) -> Value {
    match r.gen_range(0..if depth < 3 { 9 } else { 7 }) {
        0 => Value::Null,
        1 => json!(r.gen::<bool>()),
        2 => json!([i64::MIN, -1, 0, 1, i64::MAX][r.gen_range(0..5)]),
        3 => json!([-1.0, 0.5, 1e300, -0.0, 1e19][r.gen_range(0..5)]),
        4 => json!(u64::MAX),
        5 => json!(soup(r, &["1", "nan", "inf", "yes", "2022-09-09 10:00", "\"", "\\", "\u{0}", "transfer", "ACH"])),
        6 => json!("é".repeat([128, 129, 5000, 5001][r.gen_range(0..4)])),
        7 => Value::Array((0..r.gen_range(0..4)).map(|_| junk(r, depth + 1)).collect()),
        _ => Value::Object((0..r.gen_range(0..4)).map(|_| (soup(r, &["type", "minute", "user_id"]), junk(r, depth + 1))).collect()),
    }
}

#[test]
fn any_request_body_is_read_or_refused_with_a_bounded_422() {
    let good = json!({"timestamp": "2022-09-09 10:00", "from_bank": "070", "from_account": "A", "to_bank": "011", "to_account": "B", "amount_paid": 9300,
        "payment_currency": "Rupee", "receiving_currency": "Euro", "payment_format": "ACH", "message": "hi", "consent": true, "use_intent_model": false,
        "session": {"session_id": "s", "on_call": true, "call_minutes": 3.5, "enrolled_device_hashes": ["d"], "sim_swap_hours": 1, "device_hash": "e",
                    "events": [{"type": "new_device"}, {"type": "new_payee"}, {"type": "transfer"}]}, "user_id": "u", "ts": 1.5, "device": {}});
    let refused = |e: crate::ApiError| {
        assert_eq!(e.status, 422);
        assert!(validate::size(&e.detail) < 2 * validate::MAX_ERRORS_BYTES);
    };
    each(20_000, |r| {
        let mut v = good.clone();
        for ev in v["session"]["events"].as_array_mut().unwrap() {
            ev["minute"] = json!([i64::MIN, 0, 9, i64::MAX - 1, i64::MAX][r.gen_range(0..5)]);
        }
        for _ in 0..r.gen_range(0..3) {
            let o = if r.gen() { &mut v } else { &mut v["session"] };
            // the session itself may be junk by now
            if let Some(o) = o.as_object_mut().filter(|o| !o.is_empty()) {
                let k = o.keys().nth(r.gen_range(0..o.len())).unwrap().clone();
                if r.gen_ratio(1, 4) { o.shift_remove(&k); } else { o.insert(k, junk(r, 0)); }
            }
        }
        let _ = check_auth_request(&v);
        let mut b = v.to_string().into_bytes();
        match parse_obj(&Bytes::from(b.clone()), |o, e| (AssessIn::parse(o, e), AssessIn::parse_event(o, e))) {
            Err(e) => refused(e),
            Ok((a, _)) => {
                let p = &a.payment;
                assert!(p.amount_paid.is_finite() && p.amount_paid > 0.0, "{v}");
                let _ = p.to_payment();
                // without a password_reset only the short chain is possible
                let chain = a.session.as_ref().map(|s| attack_chain(&s.events)).unwrap_or_default();
                assert!(chain["minutes"].is_null() || chain["minutes"].as_i64().is_some_and(|m| (0..=SHORT_CHAIN_MIN).contains(&m)), "{chain} for {v}");
                // what was read is written as a body that reads the same
                let again = parse_obj(&Bytes::from(Value::Object(p.dump()).to_string()), PaymentIn::parse).map_err(|e| e.detail).unwrap();
                assert_eq!(again.dump(), p.dump());
            }
        }
        // damaged bytes: a cut, or a changed byte
        let at = r.gen_range(0..b.len());
        if r.gen() { b.truncate(at) } else { b[at] = r.gen() }
        if let Err(e) = body_json(&Bytes::from(b.clone())) {
            refused(e);
        }
        if let Err(e) = parse_obj(&Bytes::from(b), SessionIn::parse) {
            refused(e);
        }
    });
}

#[test]
fn only_a_right_signature_in_time_passes_whatever_else_the_headers_hold() {
    const SECRETS: [&[u8]; 2] = [b"current-secret-000", b"previous-secret-00"];
    each(50_000, |r| {
        let parts = ["v1=", "v0=", ",", " ", "00", "ff", "zz", "="];
        let (ts, junk, now) = (soup(r, &["1700000000", "-", "+", " ", "9223372036854775807", "0"]), soup(r, &parts), 1_700_000_000);
        for now in [now, i64::MIN, i64::MAX] {
            assert!(verify_signature(&SECRETS, Some(&ts), Some(&junk), b"body", now).is_err(), "{ts:?} {junk:?}");
        }
        let sent = now + r.gen_range(-2 * TOLERANCE_S..=2 * TOLERANCE_S);
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(SECRETS[r.gen_range(0..2)]).unwrap();
        mac.update(format!("{sent}.body").as_bytes());
        let header = format!("{junk},v1={},{}", hex::encode(mac.finalize().into_bytes()), soup(r, &parts));
        let ok = |body: &[u8]| verify_signature(&SECRETS, Some(&sent.to_string()), Some(&header), body, now).is_ok();
        assert_eq!(ok(b"body"), (now - sent).abs() <= TOLERANCE_S, "{sent} {header:?}");
        assert!(!ok(b"bodY"));
    });
}

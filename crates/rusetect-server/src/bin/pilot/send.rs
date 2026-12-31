//! Sign and post each payment of a CSV or JSON-lines file to RuseTect's webhook.
//!
//! Each record is the webhook body (docs/PILOT_ONBOARDING.md, field mapping). CSV columns are sent as text except amount_paid (a
//! number); empty cells are left out. Every attempt has a fresh timestamp and signature. Network errors, garbled answers, 409, 429
//! and 5xx are tried again with the same body and event_id (exponential backoff with full jitter, or Retry-After in seconds when
//! that is longer, at most 120 s; a date or anything unreadable there counts as 0). Other answers are final.
use crate::input::fields;
use crate::{Args, Stop};
use hmac::{Hmac, Mac};
use reqwest::blocking::Client;
use rusetect::pyfmt::{dumps, py_float_str, py_round, py_strip, JsonStyle, DEFAULT_STYLE, HASH_STYLE};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const RETRY_AFTER_MAX: f64 = 120.0;
const BACKOFF_MAX: f64 = 60.0;
const TIMEOUT: Duration = Duration::from_secs(15);
const BODY: JsonStyle = JsonStyle { item_sep: ",", key_sep: ":", ..DEFAULT_STYLE };

type Event = Map<String, Value>;

/// The records of a .csv file or a JSON-lines file, or the reason and the line of the first that cannot be read.
fn events(path: &str) -> Result<Box<dyn Iterator<Item = Result<Event, String>>>, String> {
    let file = BufReader::new(File::open(path).map_err(|e| format!("{path}: {e}"))?);
    if !path.to_lowercase().ends_with(".csv") {
        return Ok(Box::new(file.split(b'\n').enumerate().filter_map(|(i, line)| {
            let line = match line {
                Ok(l) if l.trim_ascii().is_empty() => return None,
                other => other.map_err(|e| e.to_string()),
            };
            Some(line.and_then(|l| serde_json::from_slice(&l).map_err(|e| e.to_string())).map_err(|e| format!("line {}: {e}", i + 1)))
        })));
    }
    let mut header: Option<Vec<String>> = None;
    Ok(Box::new(file.split(b'\n').enumerate().filter_map(move |(i, line)| {
        let read = line.map_err(|e| e.to_string()).and_then(|l| csv_event(&l, &mut header));
        read.map_err(|why| format!("line {}: {why}", i + 1)).transpose()
    })))
}

/// One line of a CSV file; None: the header or a blank line. A payment that is read wrongly, or not at all, must not go unnoticed, so
/// every line is one record with all its columns.
fn csv_event(line: &[u8], header: &mut Option<Vec<String>>) -> Result<Option<Event>, String> {
    let line = std::str::from_utf8(line).map_err(|_| "not UTF-8 text")?;
    let Some(header) = header else {
        let names = fields(line.strip_prefix('\u{feff}').unwrap_or(line))?;
        if names.iter().enumerate().any(|(i, name)| names[..i].contains(name)) {
            return Err("a column name is there twice".into());
        }
        *header = Some(names);
        return Ok(None);
    };
    let values = fields(line)?;
    if values.is_empty() {
        return Ok(None);
    }
    if values.len() != header.len() {
        return Err(format!("{} fields, but the header has {}", values.len(), header.len()));
    }
    let mut event = Event::new();
    for (name, value) in header.iter().zip(values).filter(|(_, v)| !v.is_empty()) {
        let value = if name == "amount_paid" {
            json!(py_float_str(&value).filter(|x| x.is_finite()).ok_or("amount_paid is not a number")?)
        } else {
            json!(value)
        };
        event.insert(name.clone(), value);
    }
    Ok(Some(event))
}

fn sign(secret: &[u8], ts: &str, body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes any key length");
    mac.update(ts.as_bytes());
    mac.update(b".");
    mac.update(body);
    format!("v1={}", hex::encode(mac.finalize().into_bytes()))
}

struct Answer {
    status: u16,
    retry_after: f64,
    replayed: bool,
    /// None: not JSON
    body: Option<Value>,
}

fn retry_after(header: Option<&str>) -> f64 {
    header.and_then(py_float_str).filter(|x| *x >= 0.0).unwrap_or(0.0).min(RETRY_AFTER_MAX)
}

struct Sender<'a> {
    http: Client,
    url: &'a str,
    secret: &'a [u8],
    attempts: u32,
    /// Seconds; the longest wait before the second attempt.
    base: f64,
    sleep: &'a dyn Fn(f64),
}

impl Sender<'_> {
    /// One signed POST; the error is in words of our own and names no address.
    fn post(&self, body: &[u8]) -> Result<Answer, &'static str> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs().to_string();
        let lost = |e: reqwest::Error| match e {
            e if e.is_timeout() => "too slow",
            e if e.is_connect() => "cannot connect",
            _ => "connection lost",
        };
        let request = self.http.post(self.url).timeout(TIMEOUT).header("Content-Type", "application/json");
        let request = request.header("X-RuseTect-Signature", sign(self.secret, &ts, body)).header("X-RuseTect-Timestamp", ts);
        let answer = request.body(body.to_vec()).send().map_err(lost)?;
        let header = |name: &str| answer.headers().get(name).and_then(|v| v.to_str().ok());
        let (retry_after, replayed) = (retry_after(header("Retry-After")), header("Idempotent-Replayed") == Some("true"));
        let status = answer.status().as_u16();
        Ok(Answer { status, retry_after, replayed, body: serde_json::from_slice(&answer.bytes().map_err(lost)?).ok() })
    }

    /// One event with its retries: the line of the log. "replayed" is there only when it was accepted.
    fn send(&self, event: &Event) -> Event {
        let body = dumps(&Value::Object(event.clone()), BODY).into_bytes();
        let mut out = Event::new();
        out.insert("event_id".into(), event.get("event_id").cloned().unwrap_or_default());
        let mut wait = 0.0;
        for n in 0..self.attempts {
            if n > 0 {
                (self.sleep)(wait); // never after the last attempt
            }
            out.insert("attempts".into(), json!(n + 1));
            wait = rand::random::<f64>() * BACKOFF_MAX.min(self.base * 2f64.powi(n as i32));
            let began = Instant::now();
            let a = match self.post(&body) {
                Ok(a) => a,
                Err(why) => {
                    // the event may or may not be committed, so it is sent again
                    out.insert("status".into(), Value::Null);
                    out.insert("error".into(), json!(why));
                    continue;
                }
            };
            out.insert("status".into(), json!(a.status));
            out.insert("rtt_ms".into(), json!(py_round(began.elapsed().as_secs_f64() * 1000.0, 2)));
            match (a.status, &a.body) {
                (200, Some(v @ Value::Object(_))) => {
                    for name in ["action", "final_decision", "alert_id", "latency_ms"] {
                        out.insert(name.into(), v[name].clone());
                    }
                    out.insert("replayed".into(), json!(a.replayed));
                    out.insert("timestamp".into(), v["payment"]["timestamp"].clone());
                    out.insert("risk".into(), v["risk"].clone());
                    out.shift_remove("error");
                    return out;
                }
                // a garbled answer: a replay returns the stored result
                (200, _) => drop(out.insert("error".into(), json!("200 without a JSON object body"))),
                (status, body) => {
                    out.insert("error".into(), body.as_ref().map_or(Value::Null, |b| b["detail"].clone()));
                    if status < 500 && status != 409 && status != 429 {
                        return out; // 401, 413, 422: another try will not help
                    }
                }
            }
            wait = a.retry_after.max(wait);
        }
        out.insert("gave_up".into(), json!(true));
        out
    }

    /// Every event of `path`, at most `rate` a second (0: no limit). Returns the summary.
    fn run(&self, path: &str, rate: f64, log: Option<&str>) -> Result<Value, String> {
        let events = events(path)?; // before the log of an earlier run is replaced
        let unwritten = |e: std::io::Error| format!("the log cannot be written: {e}");
        let mut log = log.map(File::create).transpose().map_err(unwritten)?;
        let (mut sent, mut accepted, mut replayed, mut failed, mut retried) = (0, 0, 0, 0, 0);
        let (mut actions, mut failures) = (Event::new(), Event::new());
        let count = |of: &mut Event, key: String| {
            let n = of.get(&key).and_then(Value::as_u64).unwrap_or(0);
            of.insert(key, json!(n + 1));
        };
        let plain = |v: &Value| v.as_str().map_or_else(|| v.to_string(), String::from);
        let gap = if rate > 0.0 { Duration::from_secs_f64(1.0 / rate) } else { Duration::ZERO };
        let mut next = Instant::now();
        for event in events {
            let event = event.map_err(|why| format!("{path}, {why}; {sent} events were sent before it, and sending them again is safe"))?;
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
            next = next.max(Instant::now()) + gap;
            let r = self.send(&event);
            sent += 1;
            retried += u32::from(r["attempts"].as_u64() > Some(1));
            if let Some(again) = r.get("replayed") {
                *(if *again == true { &mut replayed } else { &mut accepted }) += 1;
                count(&mut actions, plain(&r["action"]));
            } else {
                failed += 1;
                count(&mut failures, plain(if r["status"].is_null() { &r["error"] } else { &r["status"] }));
            }
            if let Some(log) = &mut log {
                writeln!(log, "{}", dumps(&Value::Object(r), DEFAULT_STYLE)).map_err(unwritten)?;
            }
        }
        Ok(json!({"sent": sent, "accepted": accepted, "replayed": replayed, "failed": failed, "retried": retried, "actions": actions, "failures": failures}))
    }
}

/// No redirects: a payment goes to the address that was given and to no other.
fn client() -> Result<Client, reqwest::Error> {
    Client::builder().user_agent("rusetect-pilot").redirect(reqwest::redirect::Policy::none()).build()
}

pub fn main(args: &Args) -> Result<String, Stop> {
    let or = |name, default| args.get(name).unwrap_or(default);
    let rate: f64 = or("rate", "20").parse().ok().filter(|r| *r == 0.0 || *r >= 0.001).ok_or(Stop::Usage("--rate is a number of events a second, 0.001 or more, or 0 for no limit".into()))?;
    let attempts: u32 = or("attempts", "8").parse().ok().filter(|n| *n > 0).ok_or(Stop::Usage("--attempts is 1 or more".into()))?;
    let name = or("secret-env", "RUSETECT_WEBHOOK_SECRET");
    let failed = |why: String| Stop::Failed(1, format!("pilot sender: {why}"));
    let url = or("url", "http://127.0.0.1:8000/api/v2/events/payment");
    // a URL parser would take "http:///api" (from an empty variable) for the host "api"
    let host = url.split_once("://").is_some_and(|(_, rest)| !rest.is_empty() && !rest.starts_with(['/', '\\', '?', '#']));
    if !host || !reqwest::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https")) {
        return Err(Stop::Usage("--url is not an http or https address".into()));
    }
    let secret = std::env::var(name).unwrap_or_default();
    let secret = py_strip(&secret); // as the server trims it: a trailing newline is common
    if secret.chars().count() < 16 {
        return Err(failed(// not the name: somebody will give the secret itself
        "set RUSETECT_WEBHOOK_SECRET, or the variable that --secret-env names, to the secret (16+ characters)".into()));
    }
    let http = client().map_err(|_| failed("no HTTP client".into()))?;
    let sleep = |s: f64| std::thread::sleep(Duration::from_secs_f64(s));
    let sender = Sender { http, url, secret: secret.as_bytes(), attempts, base: 1.0, sleep: &sleep };
    Ok(dumps(&sender.run(&args.files[0], rate, args.get("log")).map_err(failed)?, HASH_STYLE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::io::Read;
    use std::net::TcpListener;

    const SECRET: &[u8] = b"self-test-secret-not-real-0000";
    const FIELDS: &str = r#""timestamp": "2022-09-09 10:00", "from_bank": "070", "payment_format": "ACH""#;

    /// A webhook that checks signatures and answers from what is in the event: its id says how the first attempt fails.
    fn webhook() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/v2/events/payment", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut tries, mut seen) = (HashMap::<String, u32>::new(), HashMap::<String, &str>::new());
            for stream in listener.incoming() {
                let mut reader = BufReader::new(stream.unwrap());
                let mut headers = HashMap::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    match line.trim_end().split_once(": ") {
                        Some((k, v)) => drop(headers.insert(k.to_lowercase(), v.to_string())),
                        None if line.trim_end().is_empty() => break,
                        None => {} // the request line
                    }
                }
                let mut body = vec![0; headers["content-length"].parse().unwrap()];
                reader.read_exact(&mut body).unwrap();
                let event: Value = serde_json::from_slice(&body).unwrap();
                let id = event["event_id"].as_str().unwrap().to_string();
                let n = tries.entry(id.clone()).and_modify(|n| *n += 1).or_insert(1);
                let (status, extra, answer) = match (id.as_str(), *n) {
                    _ if headers["x-rusetect-signature"] != sign(SECRET, &headers["x-rusetect-timestamp"], &body) => (401, "", r#"{"detail": "bad signature"}"#.to_string()),
                    ("busy", 1) => (409, "retry-after: Wed, 21 Oct 2015 07:28:00 GMT\r\n", "{}".into()),
                    ("garbled", 1) => (200, "", "null".into()),
                    ("page", 1) => (200, "", "<html>".into()),
                    ("moved", _) => (307, "location: https://elsewhere/\r\n", "".into()),
                    ("down", _) => (503, "retry-after: 100000\r\n", r#"{"detail": "down"}"#.into()),
                    _ if !event["amount_paid"].is_f64() => (422, "", r#"{"detail": "amount_paid must be a number"}"#.into()),
                    _ => {
                        let again = seen.contains_key(&id);
                        let action = *seen.entry(id).or_insert(if event["amount_paid"].as_f64() > Some(5000.0) { "hold" } else { "allow" });
                        let v = json!({"action": action, "final_decision": "x", "alert_id": null, "latency_ms": 1.0,
                            "payment": {"timestamp": event["timestamp"]}, "risk": if action == "hold" { json!(0.8) } else { Value::Null }});
                        (200, if again { "idempotent-replayed: true\r\n" } else { "" }, v.to_string())
                    }
                };
                let head = format!("HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n{extra}\r\n", answer.len());
                reader.get_mut().write_all((head + &answer).as_bytes()).unwrap();
            }
        });
        url
    }

    fn sender<'a>(url: &'a str, secret: &'a [u8], sleep: &'a dyn Fn(f64)) -> Sender<'a> {
        Sender { http: Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap(), url, secret, attempts: 3, base: 0.01, sleep }
    }

    struct Dir(std::path::PathBuf);

    impl Dir {
        fn new(name: &str) -> Dir {
            let d = std::env::temp_dir().join(format!("rusetect-pilot-send-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&d).unwrap();
            Dir(d)
        }

        fn file(&self, name: &str, text: &str) -> String {
            let path = self.0.join(name).to_string_lossy().into_owned();
            std::fs::write(&path, text).unwrap();
            path
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_file_is_sent_counted_and_logged() {
        let (url, d) = (webhook(), Dir::new("file"));
        let line = |id: &str, amount: &str| format!("{{\"event_id\": \"{id}\", {FIELDS}, \"amount_paid\": {amount}}}\n");
        let jsonl = d.file("p.jsonl", &[line("e1", "100.0"), "\n".into(), line("busy", "9000.0"), line("e1", "100.0"), line("bad", "5")].concat());
        let log = d.file("log.jsonl", "");
        let got = sender(&url, SECRET, &|_| {}).run(&jsonl, 0.0, Some(&log)).unwrap();
        assert_eq!(got, json!({"sent": 4, "accepted": 2, "replayed": 1, "failed": 1, "retried": 1, "actions": {"allow": 2, "hold": 1}, "failures": {"422": 1}}));
        let text = std::fs::read_to_string(&log).unwrap();
        let rows: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(rows.iter().map(|r| r["risk"].clone()).collect::<Vec<_>>(), [Value::Null, json!(0.8), Value::Null, Value::Null]);
        assert_eq!((&rows[1]["timestamp"], &rows[1]["attempts"]), (&json!("2022-09-09 10:00"), &json!(2)));
        assert_eq!(rows[3]["error"], "amount_paid must be a number");
        assert!(!text.contains(std::str::from_utf8(SECRET).unwrap()));

        let csv = d.file("p.CSV", "\u{feff}event_id,from_bank,amount_paid,receiving_currency\r\nc1,\"070\",250,\r\n");
        assert_eq!(events(&csv).unwrap().next().unwrap().unwrap(), *json!({"event_id": "c1", "from_bank": "070", "amount_paid": 250.0}).as_object().unwrap());
        assert_eq!(sender(&url, SECRET, &|_| {}).run(&csv, 0.0, None).unwrap()["accepted"], 1);
        let refused = sender(&url, b"wrong-secret-0000000000000000", &|_| {}).run(&csv, 0.0, None).unwrap();
        assert_eq!((&refused["failures"], &refused["retried"]), (&json!({"401": 1}), &json!(0)));
    }

    #[test]
    fn what_is_tried_again_and_how_long_it_waits() {
        let url = webhook();
        let waits = RefCell::new(vec![]);
        let sleep = |s| waits.borrow_mut().push(s);
        let s = sender(&url, SECRET, &sleep);
        let send = |id: &str| {
            waits.borrow_mut().clear();
            s.send(json!({"event_id": id, "amount_paid": 100.0}).as_object().unwrap())
        };
        for id in ["busy", "garbled", "page"] {
            let r = send(id);
            assert_eq!((&r["status"], &r["attempts"], r.contains_key("error")), (&json!(200), &json!(2), false), "{id}");
            assert!(waits.borrow()[..] < [0.01][..] && waits.borrow().len() == 1);
        }
        let r = send("down");
        assert_eq!((&r["gave_up"], &r["attempts"], &r["error"]), (&json!(true), &json!(3), &json!("down")));
        assert_eq!(waits.borrow()[..], [RETRY_AFTER_MAX; 2]); // never after the last attempt
        let r = send("moved");
        assert_eq!((&r["status"], &r["attempts"], r.contains_key("replayed")), (&json!(307), &json!(1), false));
        let r = sender("http://127.0.0.1:9/", SECRET, &sleep).send(&Event::new());
        assert_eq!((&r["status"], &r["error"], &r["attempts"]), (&Value::Null, &json!("cannot connect"), &json!(3)));
    }

    #[test]
    fn retry_after_counts_in_seconds_only() {
        let seconds = [None, Some("5"), Some("0.5"), Some("nan"), Some("-5"), Some("inf"), Some("100000"), Some("Wed, 21 Oct 2015 07:28:00 GMT")].map(retry_after);
        assert_eq!(seconds, [0.0, 5.0, 0.5, 0.0, 0.0, 120.0, 120.0, 0.0]);
    }

    #[test]
    fn the_body_is_compact_and_keeps_the_order_and_the_signature_is_that_of_the_docs() {
        let event: Value = serde_json::from_str(r#"{"b": "é", "a": 9000, "x": 1e-7}"#).unwrap();
        assert_eq!(dumps(&event, BODY), r#"{"b":"\u00e9","a":9000,"x":1e-07}"#);
        // printf '1700000000.{}' | openssl dgst -sha256 -hmac self-test-secret-not-real-0000 -hex
        assert_eq!(sign(SECRET, "1700000000", b"{}"), "v1=0393f75ef0bd3ac03f562ddcad3d61d290122acf1e5ffdb232f4b0f39c028c27");
    }

    #[test]
    fn a_record_that_cannot_be_read_stops_the_run_with_its_line() {
        let (url, d) = (webhook(), Dir::new("bad"));
        for (name, text, why) in [
            ("a.jsonl", "{\"event_id\": \"a\", \"amount_paid\": 1.0}\n[1]\n", "line 2"),
            ("a.csv", "event_id,amount_paid\na,1\nb,x\n", "line 3: amount_paid is not a number"),
            ("b.csv", "event_id,amount_paid\na,1\nb,1,2\n", "line 3: 3 fields, but the header has 2"),
            ("c.csv", "event_id,amount_paid\r\n\r\na,1\r\nb\r\n", "line 4: 1 fields"),
            // the rest of the file must not become the memo of one payment
            ("d.csv", "event_id,amount_paid,memo\na,1,\nb,1,\"x\nc,1,\nd,1,\"\n", "line 3: a quote is not closed"),
            ("e.csv", "event_id,amount_paid\na,1\nb,1\rc,1\n", "line 3: a line break inside"),
        ] {
            let e = sender(&url, SECRET, &|_| {}).run(&d.file(name, text), 0.0, None).unwrap_err();
            assert!(e.contains(why) && e.contains("1 events were sent before it"), "{e}");
        }
        let twice = d.file("t.csv", "event_id,amount_paid,amount_paid\na,1,2\n");
        assert!(sender(&url, SECRET, &|_| {}).run(&twice, 0.0, None).unwrap_err().contains("line 1: a column name is there twice"));
        assert!(sender(&url, SECRET, &|_| {}).run("/none.jsonl", 0.0, None).is_err());
    }
}

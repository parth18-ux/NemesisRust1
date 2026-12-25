//! Evidence uploads on Cloudflare R2 (docs/EVIDENCE_UPLOADS.md) against a small S3 server in this process: it checks
//! every request's signature on its own, keeps the objects in memory, lists them in short pages, and can be made to
//! fail or to age an object. Never run against a real R2 bucket.
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use http_body_util::BodyExt;
use rusetect_server::evidence::{BlobStore, R2Store, Uploads, FS_MAX, PART_MAX, R2_MAX};
use rusetect_server::s3::S3;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;

const BUCKET: &str = "evidence-test";
const KEY_ID: &str = "AKIDTEST";
const SECRET: &str = "test/secret+value";
const DAY: Duration = Duration::from_secs(86_400);
const TTL: Duration = Duration::from_secs(90 * 86_400);

// ---------------------------------------------------------------- the S3 server

#[derive(Default)]
struct Store {
    /// key -> (bytes, last written)
    objects: BTreeMap<String, (Vec<u8>, DateTime<Utc>)>,
    /// a request with this method for a key that ends with this answers 500
    fail: Option<(&'static str, &'static str)>,
    /// requests with this method for a key that ends with this wait, and how many do
    hold: Option<(&'static str, &'static str)>,
    held: usize,
    /// reads of a key that ends with this take a moment; how many run at the same time, and the most that did
    slow: Option<&'static str>,
    running: usize,
    most: usize,
    /// once this many lists were answered, somebody writes this key again
    again: Option<(usize, String)>,
    /// keys read
    reads: Vec<String>,
    /// names in one page of a list
    page: usize,
    lists: usize,
    refused: usize,
}

#[derive(Clone)]
struct Fake {
    url: String,
    s: Arc<Mutex<Store>>,
}

impl Fake {
    fn start() -> Fake {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        // pages of three, to page through anything
        let f = Fake { url: format!("http://{}", l.local_addr().unwrap()), s: Arc::new(Mutex::new(Store { page: 3, ..Default::default() })) };
        let app = axum::Router::new().fallback(serve).with_state(f.clone());
        std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                axum::serve(tokio::net::TcpListener::from_std(l).unwrap(), app).await.unwrap()
            })
        });
        f
    }

    fn store(&self, prefix: &str, secret: &str) -> R2Store {
        let (url, prefix, secret) = (self.url.clone(), prefix.to_string(), secret.to_string());
        // not on an async test's own thread: reqwest's blocking client refuses that in debug builds
        std::thread::spawn(move || R2Store::new(S3::new(&url, BUCKET, KEY_ID, &secret).unwrap(), &prefix, TTL)).join().unwrap()
    }

    fn keys(&self) -> Vec<String> {
        self.s.lock().unwrap().objects.keys().cloned().collect()
    }

    /// Make every object whose key contains `what` this old.
    fn age(&self, what: &str, by: Duration) {
        self.s.lock().unwrap().objects.iter_mut().filter(|(k, _)| k.contains(what)).for_each(|(_, o)| o.1 = Utc::now() - by);
    }
}

fn decode(s: &str) -> String {
    let (mut out, mut b) = (vec![], s.bytes());
    while let Some(c) = b.next() {
        out.push(if c == b'%' { u8::from_str_radix(&String::from_utf8(vec![b.next().unwrap(), b.next().unwrap()]).unwrap(), 16).unwrap() } else { c });
    }
    String::from_utf8(out).unwrap()
}

fn encode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn mac(key: &[u8], msg: &str) -> Vec<u8> {
    Hmac::<Sha256>::new_from_slice(key).unwrap().chain_update(msg).finalize().into_bytes().to_vec()
}

/// Whether the request is signed with this server's key: the canonical request is rebuilt from what arrived.
fn signed(r: &axum::http::request::Parts, body: &[u8]) -> bool {
    let h = |k: &str| r.headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string();
    let auth = h("authorization");
    let field = |k: &str| auth.split([' ', ',']).find_map(|p| p.strip_prefix(k)).unwrap_or("").to_string();
    let (cred, names, at) = (field("Credential="), field("SignedHeaders="), h("x-amz-date"));
    let (id, scope) = cred.split_once('/').unwrap_or_default();
    let fresh = chrono::NaiveDateTime::parse_from_str(&at, "%Y%m%dT%H%M%SZ").is_ok_and(|t| (Utc::now().naive_utc() - t).num_minutes().abs() < 15);
    if id != KEY_ID || !fresh || scope != format!("{}/auto/s3/aws4_request", &at[..8]) || h("x-amz-content-sha256") != hex::encode(Sha256::digest(body))
        || !["host", "x-amz-date", "x-amz-content-sha256"].iter().all(|n| names.split(';').any(|s| s == *n)) {
        return false;
    }
    let path: String = r.uri.path().split('/').map(|s| encode(&decode(s))).collect::<Vec<_>>().join("/");
    let mut query: Vec<String> = r.uri.query().into_iter().flat_map(|q| q.split('&')).map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        format!("{}={}", encode(&decode(k)), encode(&decode(v)))
    }).collect();
    query.sort();
    let headers: String = names.split(';').map(|n| format!("{n}:{}\n", h(n))).collect();
    let canonical = [r.method.as_str(), &path, &query.join("&"), &headers, &names, &h("x-amz-content-sha256")].join("\n");
    let to_sign = format!("AWS4-HMAC-SHA256\n{at}\n{scope}\n{}", hex::encode(Sha256::digest(canonical)));
    let key = scope.split('/').fold(format!("AWS4{SECRET}").into_bytes(), |k, part| mac(&k, part));
    field("Signature=") == hex::encode(mac(&key, &to_sign))
}

async fn serve(State(f): State<Fake>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body = body.collect().await.unwrap().to_bytes().to_vec();
    let hit = |end: Option<&str>, method: &str| end.is_some_and(|end| parts.method == method && parts.uri.path().ends_with(end));
    let hold = f.s.lock().unwrap().hold;
    if hold.is_some_and(|(method, end)| hit(Some(end), method)) {
        f.s.lock().unwrap().held += 1;
        while f.s.lock().unwrap().hold.is_some() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    if hit(f.s.lock().unwrap().slow, "GET") {
        {
            let mut s = f.s.lock().unwrap();
            s.running += 1;
            s.most = s.most.max(s.running);
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
        f.s.lock().unwrap().running -= 1;
    }
    let mut s = f.s.lock().unwrap();
    let error = |c: u16, code: &str| (StatusCode::from_u16(c).unwrap(), format!("<Error><Code>{code}</Code><SignatureProvided>{SECRET}</SignatureProvided></Error>")).into_response();
    if !signed(&parts, &body) {
        s.refused += 1;
        return error(403, "SignatureDoesNotMatch");
    }
    let path = decode(parts.uri.path());
    let Some(key) = path.strip_prefix(&format!("/{BUCKET}")) else { return error(404, "NoSuchBucket") };
    let key = key.trim_start_matches('/').to_string();
    let time = |t: &DateTime<Utc>| t.format("%a, %d %b %Y %H:%M:%S GMT").to_string();
    match parts.method.as_str() {
        m if s.fail.is_some_and(|(method, end)| m == method && key.ends_with(end)) => error(500, "InternalError"),
        "PUT" => {
            s.objects.insert(key, (body, Utc::now()));
            StatusCode::OK.into_response()
        }
        "DELETE" => {
            s.objects.remove(&key);
            StatusCode::NO_CONTENT.into_response()
        }
        "GET" if key.is_empty() => {
            s.lists += 1;
            let q: BTreeMap<String, String> = parts.uri.query().unwrap_or("").split('&').filter_map(|kv| kv.split_once('=')).map(|(k, v)| (k.into(), decode(v))).collect();
            assert_eq!(q["list-type"], "2");
            let after = q.get("start-after").cloned().unwrap_or_default();
            let mut found = s.objects.iter().filter(|(k, _)| k.starts_with(&q["prefix"]) && **k > after);
            let page: String = found.by_ref().take(s.page).map(|(k, o)| format!("<Contents><Key>{}</Key><LastModified>{}</LastModified><Size>{}</Size></Contents>",
                k.replace('&', "&amp;"), o.1.format("%Y-%m-%dT%H:%M:%S%.3fZ"), o.0.len())).collect();
            let more = found.next().is_some();
            if let Some((_, k)) = s.again.clone().filter(|(n, _)| *n == s.lists) {
                s.objects.get_mut(&k).unwrap().1 = Utc::now();
            }
            format!("<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>{more}</IsTruncated>{page}</ListBucketResult>").into_response()
        }
        _ => {
            s.reads.push(key.clone());
            match s.objects.get(&key) {
                Some((b, at)) => ([("last-modified", time(at))], b.clone()).into_response(),
                None => error(404, "NoSuchKey"),
            }
        }
    }
}

// ---------------------------------------------------------------- the store

#[test]
fn the_store_keeps_links_expires_and_sweeps_its_own_objects_only() {
    let f = Fake::start();
    let (s, other) = (f.store("a&b:", SECRET), f.store("other:", SECRET));
    let (sha, sha2, c1, c2) = ("a".repeat(64), "b".repeat(64), "1".repeat(64), "2".repeat(64));
    let bin = format!("{sha}.bin");
    assert_eq!((s.get(&bin).unwrap(), s.exists(&bin).unwrap(), s.delete(&bin).unwrap()), (None, false, false));
    s.put(&bin, b"one").unwrap();
    s.put(&bin, b"two").unwrap();
    assert_eq!((s.get(&bin).unwrap(), s.exists(&bin).unwrap()), (Some(b"two".to_vec()), true));
    assert_eq!(f.keys(), [format!("a&b:evidence/{bin}")]);
    assert!(!other.exists(&bin).unwrap(), "another environment in the same bucket");

    // links: by case, the newest time once, over several pages; rewritten with a new upload; gone after unlink
    s.link(&sha, Some(&c1), 5).unwrap();
    s.link(&sha, Some(&c1), 7).unwrap();
    s.link(&sha, Some(&c2), 6).unwrap();
    for i in 0..5 {
        s.link(&format!("{i}").repeat(64), Some(&c1), 9).unwrap();
    }
    assert_eq!(s.links(&c1).unwrap().len(), 6);
    assert_eq!((s.links(&c1).unwrap().last(), s.links(&c2).unwrap()), (Some(&(sha.clone(), 7)), vec![(sha.clone(), 6)]));
    f.age(&sha, 80 * DAY);
    s.link(&sha, None, 8).unwrap();
    f.s.lock().unwrap().objects.iter().filter(|(k, _)| k.contains(&sha) && !k.ends_with(".bin"))
        .for_each(|(k, o)| assert!(Utc::now() - o.1 < chrono::Duration::hours(1), "the link lives as long as the file again: {k}"));
    s.link(&sha2, Some(&c2), 6).unwrap();
    s.unlink(&sha).unwrap();
    assert_eq!((s.links(&c1).unwrap().len(), s.links(&c2).unwrap()), (5, vec![(sha2.clone(), 6)]));
    assert_eq!(f.keys().iter().filter(|k| k.contains(&sha)).count(), 1, "only the file is left of it");
    f.age(&format!("case/{c2}/"), 91 * DAY);
    assert_eq!(s.links(&c2).unwrap(), vec![], "an expired link lists nothing");

    // expiry on access, by the retention
    f.age(&bin, 89 * DAY);
    assert!(s.exists(&bin).unwrap());
    f.age(&bin, 91 * DAY);
    assert_eq!(s.get(&bin).unwrap(), None);
    assert!(!f.keys().iter().any(|k| k.ends_with(&bin)), "deleted on access");
    s.put(&bin, b"x").unwrap();
    f.age(&bin, 91 * DAY);
    assert!(!s.exists(&bin).unwrap() && !f.keys().iter().any(|k| k.ends_with(&bin)));

    // the sweep: every name the store writes, nothing else, nothing of another prefix, a part after a day
    s.put(&bin, b"x").unwrap();
    let (old_part, new_part) = (format!("{sha}.{c1}.1.part"), format!("{sha}.{c1}.2.part"));
    for n in [&old_part, &new_part, &format!("{sha2}.meta")] {
        s.put(n, b"x").unwrap();
    }
    other.put(&bin, b"x").unwrap();
    for k in ["a&b:evidence/notes.txt", "a&b:evidence/x.bin", "report.pdf"] {
        f.s.lock().unwrap().objects.insert(k.into(), (vec![], Utc::now()));
    }
    f.age("", 100 * DAY);
    f.age(&new_part, DAY / 2);
    f.age(&format!("a&b:evidence/{sha2}.meta"), DAY * 2);
    f.s.lock().unwrap().page = 10; // one sweep lists five pages: enough for these from any starting place
    // expired: the file, the old part, five links to case 1 and sha2's to case 2, two objects each
    assert_eq!(s.sweep(), 1 + 1 + 12);
    let kept = [format!("a&b:evidence/{sha2}.meta"), "a&b:evidence/notes.txt".into(), format!("a&b:evidence/parts/{new_part}"), "a&b:evidence/x.bin".into(),
                format!("other:evidence/{bin}"), "report.pdf".into()];
    assert_eq!(f.keys(), kept);
    // not on every upload: the next one within the hour lists nothing
    let lists = f.s.lock().unwrap().lists;
    f.age(&new_part, 2 * DAY);
    assert_eq!((s.sweep(), f.s.lock().unwrap().lists), (0, lists));
    assert_eq!(f.store("a&b:", SECRET).sweep(), 1, "another process sweeps");
    assert_eq!(f.s.lock().unwrap().refused, 0, "every signature was right");
}

#[test]
fn a_large_backlog_is_swept_over_the_next_uploads() {
    let f = Fake::start();
    f.s.lock().unwrap().page = 1000;
    let s = f.store("", SECRET);
    for i in 0..101 {
        f.s.lock().unwrap().objects.insert(format!("evidence/parts/{i:064x}.{}.1.part", "c".repeat(64)), (vec![], Utc::now() - 2 * DAY));
    }
    assert_eq!((s.sweep(), s.sweep(), s.sweep()), (100, 1, 0), "one sweep is bounded, and the next upload goes on");
    assert!(f.keys().is_empty());
}

#[test]
fn a_file_stored_again_while_the_sweep_runs_is_not_deleted() {
    let f = Fake::start();
    let (s, a, b) = (f.store("", SECRET), format!("{}.bin", "a".repeat(64)), format!("{}.bin", "b".repeat(64)));
    for n in [&a, &b] {
        s.put(n, b"x").unwrap();
    }
    f.age("", 100 * DAY);
    {
        // the third list is the last one: the parts, from a random place to the end, from the start
        let mut st = f.s.lock().unwrap();
        (st.page, st.again) = (1000, Some((3, format!("evidence/{a}"))));
    }
    assert_eq!((s.sweep(), f.s.lock().unwrap().lists), (1, 3));
    assert_eq!(f.keys(), [format!("evidence/{a}")]);
}

#[test]
fn a_case_reads_its_files_metadata_some_at_a_time_and_keeps_the_order() {
    let f = Fake::start();
    f.s.lock().unwrap().page = 1000;
    let u = Uploads::new(Arc::new(f.store("", SECRET)), Some([7u8; 32]), "r2", R2_MAX, TTL);
    let links = f.store("", SECRET);
    let shas: Vec<String> = (0..40).map(|i| sha_of(format!("file {i}").as_bytes())).collect();
    for (i, sha) in shas.iter().enumerate() {
        u.save(&json!({"sha256": sha, "uploaded_at": "2026-01-01T00:00:00Z"}), b"x").unwrap();
        links.link(sha, Some(&sha_of(b"C-1")), 1_800_000_000_000 + i as i64).unwrap();
    }
    f.s.lock().unwrap().slow = Some(".meta");
    let got = |limit| {
        let c = u.for_case("C-1", 0, limit).unwrap();
        (c.files.iter().map(|m| m["sha256"].as_str().unwrap().to_string()).collect::<Vec<_>>(), c.more)
    };
    let newest: Vec<String> = shas.iter().rev().cloned().collect();
    assert_eq!(got(40), (newest.clone(), false));
    let most = f.s.lock().unwrap().most;
    assert!(most > 1 && most <= 16, "{most} at the same time");
    assert_eq!(got(20), (newest[..20].to_vec(), true));
}

#[test]
fn a_refused_or_unreachable_store_is_an_error_without_the_secret() {
    let f = Fake::start();
    let e = f.store("", "wrong-secret").put("x.bin", b"x").unwrap_err().to_string();
    assert!(e.contains("403") && e.contains("SignatureDoesNotMatch") && !e.contains(SECRET) && !e.contains("wrong-secret"), "{e}");
    assert!(f.keys().is_empty());
    let wrong_bucket = S3::new(&f.url, "nope", KEY_ID, SECRET).unwrap();
    assert!(wrong_bucket.put("x", b"").is_err() && wrong_bucket.list("", "").is_err(), "a bucket that is not there is an error, not an empty list");
    let nobody = S3::new("http://127.0.0.1:9", BUCKET, KEY_ID, SECRET).unwrap();
    assert!(nobody.get("x").is_err() && nobody.head("x").is_err());
}

// ---------------------------------------------------------------- over HTTP

const VIEWER: &str = "viewer-key-0123456789";
const ANALYST: &str = "analyst-key-0123456789";
const SUPERVISOR: &str = "super-key-0123456789";
const KEYS: &str = r#"{"viewer-key-0123456789": {"analyst": "ops.view", "role": "viewer"}, "analyst-key-0123456789": {"analyst": "asha", "role": "analyst"},
    "super-key-0123456789": {"analyst": "ravi", "role": "supervisor"}}"#;

struct Resp {
    status: u16,
    headers: axum::http::HeaderMap,
    bytes: Vec<u8>,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).unwrap_or(Value::Null)
    }

    fn code(&self) -> (u16, String) {
        (self.status, self.json()["detail"]["code"].as_str().unwrap_or("").to_string())
    }
}

/// `extra`: one more header; "no-nonce" leaves the nonce out.
async fn send(app: &axum::Router, method: &str, path: &str, key: &str, extra: (&str, &str), body: &[u8]) -> Resp {
    let mut b = Request::builder().method(method).uri(format!("/api/v2/evidence/uploads{path}")).header("x-analyst-key", key);
    if extra.0 != "no-nonce" {
        b = b.header("x-nonce", format!("{:032x}", rand::random::<u128>()));
    }
    if !extra.1.is_empty() {
        b = b.header(extra.0, extra.1);
    }
    let r = app.clone().oneshot(b.body(Body::from(body.to_vec())).unwrap()).await.unwrap();
    let (status, headers) = (r.status().as_u16(), r.headers().clone());
    Resp { status, headers, bytes: r.into_body().collect().await.unwrap().to_bytes().to_vec() }
}

const NONE: (&str, &str) = ("", "");

async fn parts(app: &axum::Router, key: &str, sha: &str, file: &[u8]) -> usize {
    let mut n = 0;
    for p in file.chunks(PART_MAX) {
        n += 1;
        assert_eq!(send(app, "POST", &format!("/{sha}/parts/{n}"), key, NONE, p).await.status, 201);
    }
    n
}

async fn complete(app: &axum::Router, key: &str, sha: &str, body: Value) -> Resp {
    send(app, "POST", &format!("/{sha}/complete"), key, NONE, body.to_string().as_bytes()).await
}

fn sha_of(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}

/// Text of `len` bytes that names a payer on every line.
fn statement(len: usize) -> Vec<u8> {
    let mut v = "2026-01-02 ACME Ltd paid\n".repeat(len / 25 + 1).into_bytes();
    v.truncate(len);
    v
}

fn server() -> rusetect_server::AppRef {
    static ENV: std::sync::Once = std::sync::Once::new();
    ENV.call_once(|| {
        std::env::set_var("RUSETECT_ANALYST_KEYS", KEYS);
        std::env::set_var("RUSETECT_RATE_LIMIT", "1000000");
        for k in ["RUSETECT_UPLOAD_DIR", "RUSETECT_UPLOAD_STORE", "VERCEL"] {
            std::env::remove_var(k);
        }
    });
    rusetect_server::new_shared()
}

/// Wait for another task to get there.
async fn until(what: &str, there: impl Fn() -> bool) {
    for _ in 0..1000 {
        if there() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

#[tokio::test]
async fn a_client_that_disconnects_leaves_no_file_out_of_the_ledger_and_frees_no_memory_early() {
    let f = Fake::start();
    f.s.lock().unwrap().page = 1000;
    let shared = server();
    shared.state.lock().unwrap().uploads = Some(Arc::new(Uploads::new(Arc::new(f.store("", SECRET)), Some([7u8; 32]), "r2", R2_MAX, TTL)));
    let app = rusetect_server::build_app(shared.clone());
    let ledgered = || shared.state.lock().unwrap().desk.log.iter().filter(|e| e["type"] == "evidence_upload").map(|e| e["sha256"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let files: Vec<String> = (0..6).map(|i| format!("file {i}")).collect();
    for x in &files[1..] {
        parts(&app, ANALYST, &sha_of(x.as_bytes()), x.as_bytes()).await;
    }
    let start = |i: usize| {
        let (app, x) = (app.clone(), files[i].clone());
        tokio::spawn(async move {
            if i == 0 { send(&app, "POST", "", ANALYST, NONE, x.as_bytes()).await } else { complete(&app, ANALYST, &sha_of(x.as_bytes()), json!({"parts": 1})).await }
        })
    };
    // one upload in one request and four of parts, the most at once, wait for R2 to store the file: their clients leave
    f.s.lock().unwrap().hold = Some(("PUT", ".bin"));
    let calls: Vec<_> = (0..5).map(start).collect();
    until("five writes under way", || f.s.lock().unwrap().held == 5).await;
    for c in calls {
        c.abort();
        assert!(c.await.is_err_and(|e| e.is_cancelled()));
    }
    // their files are still in memory: a fifth waits and reads none of its parts
    let fifth = start(5);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let read = |i: usize| f.s.lock().unwrap().reads.iter().any(|k| k.contains(&format!("parts/{}", sha_of(files[i].as_bytes()))));
    assert!((1..5).all(read) && !read(5));
    assert!(ledgered().is_empty());
    f.s.lock().unwrap().hold = None;
    assert_eq!(fifth.await.unwrap().status, 201);
    until("every stored file in the ledger", || ledgered().len() == 6).await;
    let (mut got, mut want) = (ledgered(), files.iter().map(|x| sha_of(x.as_bytes())).collect::<Vec<_>>());
    got.sort();
    want.sort();
    assert_eq!(got, want);
    until("the parts gone", || !f.keys().iter().any(|k| k.contains("/parts/"))).await;
}

#[tokio::test]
async fn a_client_that_disconnects_leaves_no_deletion_out_of_the_ledger() {
    let f = Fake::start();
    let shared = server();
    shared.state.lock().unwrap().uploads = Some(Arc::new(Uploads::new(Arc::new(f.store("", SECRET)), Some([7u8; 32]), "r2", R2_MAX, TTL)));
    let app = rusetect_server::build_app(shared.clone());
    let sha = sha_of(b"a file");
    assert_eq!(send(&app, "POST", "", ANALYST, NONE, b"a file").await.status, 201);
    f.s.lock().unwrap().hold = Some(("DELETE", ".bin"));
    let call = {
        let (app, path) = (app.clone(), format!("/{sha}"));
        tokio::spawn(async move { send(&app, "DELETE", &path, SUPERVISOR, NONE, b"").await })
    };
    until("the delete under way", || f.s.lock().unwrap().held == 1).await;
    call.abort();
    assert!(call.await.is_err_and(|e| e.is_cancelled()));
    f.s.lock().unwrap().hold = None;
    until("the deletion in the ledger", || shared.state.lock().unwrap().desk.log.iter().any(|e| e["type"] == "evidence_delete" && e["sha256"] == sha.as_str())).await;
    assert!(f.keys().is_empty(), "{:?}", f.keys());
}

#[tokio::test]
async fn a_large_file_goes_to_r2_in_parts_and_comes_back_in_ranges() {
    let f = Fake::start();
    let shared = server();
    let app = rusetect_server::build_app(shared.clone());
    // each call is a new process: nothing remembers when it last swept
    let install = || shared.state.lock().unwrap().uploads = Some(Arc::new(Uploads::new(Arc::new(f.store("t:", SECRET)), Some([7u8; 32]), "r2", R2_MAX, TTL)));
    install();
    let ledger = || shared.state.lock().unwrap().desk.log.len();
    let listed = |case: &'static str| {
        let app = app.clone();
        async move { send(&app, "GET", &format!("?case_id={case}"), ANALYST, NONE, b"").await.json() }
    };
    let part_keys = || f.keys().iter().filter(|k| k.starts_with("t:evidence/parts/")).count();

    // a small file is one request, as on the other stores; one request takes at most 8 MB
    let small = b"date,payer\n2026-01-02,ACME Ltd\n";
    let r = send(&app, "POST", "?case_id=C-1", ANALYST, ("content-type", "text/csv"), small).await;
    assert_eq!((r.status, &r.json()["backend"], &r.json()["sha256"]), (201, &json!("r2"), &json!(sha_of(small))), "{}", r.json());
    let l = listed("C-1").await;
    assert_eq!((&l["limit_bytes"], &l["files"][0]["sha256"]), (&json!(R2_MAX), &json!(sha_of(small))));
    let big = statement(2 * PART_MAX + 100_000);
    let r = send(&app, "POST", "", ANALYST, NONE, &big).await;
    assert_eq!((r.code(), &r.json()["detail"]["limit_bytes"]), ((413, "upload_too_large".into()), &json!(FS_MAX)));

    // a part: roles, nonce, a file id, its number and size
    let sha = sha_of(&big);
    let one = format!("/{sha}/parts/1");
    assert_eq!(send(&app, "POST", &one, VIEWER, NONE, b"x").await.status, 403);
    assert_eq!(send(&app, "POST", &one, "unknown-key-000000", NONE, b"x").await.status, 401);
    assert_eq!(send(&app, "POST", &one, ANALYST, ("no-nonce", ""), b"x").await.status, 409);
    assert_eq!(send(&app, "POST", &one, ANALYST, NONE, b"").await.status, 422);
    assert_eq!(send(&app, "POST", "/nothex/parts/1", ANALYST, NONE, b"x").await.status, 404);
    for n in ["0", "8", "x"] {
        assert_eq!(send(&app, "POST", &format!("/{sha}/parts/{n}"), ANALYST, NONE, b"x").await.code(), (422, "bad_part".into()), "25 MB is 7 parts: {n}");
    }
    assert_eq!(send(&app, "POST", &one, ANALYST, NONE, &big[..PART_MAX + 1]).await.code(), (413, "upload_too_large".into()));
    assert_eq!(part_keys(), 0, "nothing refused was stored");
    let done = json!({"parts": 3, "case_id": "C-2", "content_type": "text/plain"});
    assert_eq!(complete(&app, VIEWER, &sha, done.clone()).await.status, 403);
    assert_eq!(send(&app, "POST", &format!("/{sha}/complete"), ANALYST, ("no-nonce", ""), done.to_string().as_bytes()).await.status, 409);
    assert_eq!(complete(&app, ANALYST, &sha, json!({"parts": 8})).await.code(), (422, "bad_part".into()));
    assert_eq!(complete(&app, ANALYST, &sha, json!({"parts": 1, "by": "ravi"})).await.status, 422, "unknown fields are refused");

    // a missing part, then the parts of two analysts for the same file: neither completes nor spoils the other's
    let before = ledger();
    for n in [1, 3] {
        let b = &big[(n - 1) * PART_MAX..(n * PART_MAX).min(big.len())];
        assert_eq!(send(&app, "POST", &format!("/{sha}/parts/{n}"), ANALYST, NONE, b).await.json(), json!({"sha256": sha, "part": n, "size": b.len()}));
    }
    let r = complete(&app, ANALYST, &sha, done.clone()).await;
    assert_eq!((r.code(), &r.json()["detail"]["part"]), ((409, "part_missing".into()), &json!(2)));
    assert_eq!(complete(&app, SUPERVISOR, &sha, done.clone()).await.json()["detail"]["part"], 1, "another analyst has no parts");
    assert_eq!(send(&app, "POST", &format!("/{sha}/parts/2"), SUPERVISOR, NONE, b"other bytes").await.status, 201);
    assert_eq!(send(&app, "POST", &format!("/{sha}/parts/2"), ANALYST, NONE, b"a first try, cut off").await.status, 201);
    assert_eq!(send(&app, "POST", &format!("/{sha}/parts/2"), ANALYST, NONE, &big[PART_MAX..2 * PART_MAX]).await.status, 201, "a part can be sent again");
    assert_eq!((listed("C-2").await["files"].clone(), ledger()), (json!([]), before), "nothing shows before it is complete");
    // R2 fails while the file is stored: 503, nothing half visible, the parts still there; then the same call works
    for end in [".bin", ".meta"] {
        f.s.lock().unwrap().fail = Some(("PUT", end));
        assert_eq!(complete(&app, ANALYST, &sha, done.clone()).await.status, 503);
        assert_eq!((send(&app, "GET", &format!("/{sha}"), ANALYST, NONE, b"").await.status, listed("C-2").await["files"].clone(), ledger(), part_keys()), (404, json!([]), before, 4), "{end}");
    }
    f.s.lock().unwrap().fail = None;
    // a mistyped case or type is not the parts' fault: they stay for the corrected call
    assert_eq!(complete(&app, ANALYST, &sha, json!({"parts": 3, "case_id": "C 2/"})).await.status, 422);
    assert_eq!(complete(&app, ANALYST, &sha, json!({"parts": 3, "content_type": "text/plan"})).await.code(), (415, "type_mismatch".into()));
    assert_eq!(part_keys(), 4);
    let r = complete(&app, ANALYST, &sha, done.clone()).await;
    let m = r.json();
    assert_eq!((r.status, &m["sha256"], &m["size"], &m["media_type"], &m["case_id"], &m["uploaded_by"], &m["backend"]),
               (201, &json!(sha), &json!(big.len()), &json!("text/plain"), &json!("C-2"), &json!("asha"), &json!("r2")), "{m}");
    assert_eq!((listed("C-2").await["files"][0]["sha256"].clone(), ledger(), part_keys()), (json!(sha), before + 1, 1), "only the other analyst's part is left");
    let e = shared.state.lock().unwrap().desk.log.last().unwrap().clone();
    assert_eq!((&e["type"], &e["uploader"], &e["sha256"], &e["size"], &e["case_id"], &e["seq"]), (&json!("evidence_upload"), &json!("asha"), &json!(sha), &json!(big.len()), &json!("C-2"), &m["ledger_seq"]));
    // the same file again, from someone else and for another case: the first upload stays, both cases list it
    assert_eq!(parts(&app, SUPERVISOR, &sha, &big).await, 3);
    // while R2 cannot say who uploaded it first, nothing is replaced
    let (kept, seq) = (send(&app, "GET", &format!("/{sha}"), ANALYST, NONE, b"").await.json(), ledger());
    for fail in [("HEAD", ".bin"), ("GET", ".meta")] {
        f.s.lock().unwrap().fail = Some(fail);
        assert_eq!(complete(&app, SUPERVISOR, &sha, json!({"parts": 3, "case_id": "C-3"})).await.status, 503, "{fail:?}");
        f.s.lock().unwrap().fail = None;
        assert_eq!((send(&app, "GET", &format!("/{sha}"), ANALYST, NONE, b"").await.json(), ledger(), part_keys()), (kept.clone(), seq, 3));
    }
    let r = complete(&app, SUPERVISOR, &sha, json!({"parts": 3, "case_id": "C-3"})).await;
    assert_eq!((r.status, &r.json()["uploaded_by"], &r.json()["case_id"]), (201, &json!("asha"), &json!("C-2")));
    assert_eq!((listed("C-2").await["files"][0]["sha256"].clone(), listed("C-3").await["files"][0]["sha256"].clone(), part_keys()), (json!(sha), json!(sha), 0));

    // only ciphertext in the bucket
    for (k, (b, _)) in &f.s.lock().unwrap().objects {
        assert!(!b.windows(4).any(|w| w == b"ACME" || w == b"asha") && !k.contains("C-2"), "{k}");
    }

    // ranges: pieces that make the file again, one at a time; anything else is 416 with the size
    let content = format!("/{sha}/content");
    let mut got = vec![];
    for (i, n) in (0..big.len()).step_by(PART_MAX).zip(1..) {
        let r = send(&app, "GET", &content, ANALYST, ("range", &format!("bytes={i}-{}", i + PART_MAX - 1)), b"").await;
        assert_eq!((r.status, r.headers["content-range"].to_str().unwrap()), (206, format!("bytes {i}-{}/{}", (i + PART_MAX).min(big.len()) - 1, big.len()).as_str()), "piece {n}");
        assert!(r.headers["x-content-type-options"] == "nosniff" && r.headers["content-type"] == "text/plain");
        got.extend(r.bytes);
    }
    assert!(got == big);
    let r = send(&app, "GET", &content, ANALYST, ("range", "bytes=99999999-"), b"").await;
    assert_eq!((r.code(), r.headers["content-range"].to_str().unwrap()), ((416, "bad_range".into()), format!("bytes */{}", big.len()).as_str()));
    assert_eq!(send(&app, "GET", &content, VIEWER, ("range", "bytes=0-1"), b"").await.status, 403);
    let r = send(&app, "GET", &content, ANALYST, NONE, b"").await;
    assert!(r.status == 200 && r.headers["accept-ranges"] == "bytes" && r.bytes == big);
    std::env::set_var("VERCEL", "1");
    for h in [NONE, ("range", "bytes=0-")] {
        let r = send(&app, "GET", &content, ANALYST, h, b"").await;
        assert_eq!((r.code(), &r.json()["detail"]["limit_bytes"]), ((422, "range_required".into()), &json!(PART_MAX)), "more than Vercel can answer");
    }
    assert_eq!(send(&app, "GET", &content, ANALYST, ("range", "bytes=0-4194303"), b"").await.status, 206);
    std::env::remove_var("VERCEL");

    // refused once joined, and its parts deleted: not the declared hash, not an accepted type, too large
    let before = (ledger(), f.keys());
    let wrong = "e".repeat(64);
    let n = parts(&app, ANALYST, &wrong, b"some text").await;
    assert_eq!(complete(&app, ANALYST, &wrong, json!({"parts": n})).await.code(), (422, "hash_mismatch".into()));
    let zip = b"PK\x03\x04\0\0";
    parts(&app, ANALYST, &sha_of(zip), zip).await;
    assert_eq!(complete(&app, ANALYST, &sha_of(zip), json!({"parts": 1})).await.code(), (415, "unsupported_type".into()));
    let huge = statement(R2_MAX + 1);
    assert_eq!(parts(&app, ANALYST, &sha_of(&huge), &huge).await, 7);
    let r = complete(&app, ANALYST, &sha_of(&huge), json!({"parts": 7})).await;
    assert_eq!((r.code(), &r.json()["detail"]["limit_bytes"]), ((413, "upload_too_large".into()), &json!(R2_MAX)));
    assert_eq!((ledger(), f.keys()), before);
    let most = &huge[..R2_MAX];
    parts(&app, ANALYST, &sha_of(most), most).await;
    assert_eq!(complete(&app, ANALYST, &sha_of(most), json!({"parts": 7})).await.status, 201, "exactly the limit");

    // abandoned parts go with the first upload after a day
    parts(&app, ANALYST, &wrong, b"never completed").await;
    f.age("/parts/", 2 * DAY);
    install();
    assert_eq!(send(&app, "POST", "", ANALYST, NONE, small).await.status, 201);
    assert_eq!(part_keys(), 0);

    // deleted: the file and both ends of its links; expired: gone and deleted on access
    assert_eq!(send(&app, "DELETE", &format!("/{sha}"), ANALYST, NONE, b"").await.status, 403);
    assert_eq!(send(&app, "DELETE", &format!("/{sha}"), SUPERVISOR, NONE, b"").await.status, 200);
    assert!(!f.keys().iter().any(|k| k.contains(&sha)) && listed("C-2").await["files"] == json!([]));
    f.age(&sha_of(most), 91 * DAY);
    assert_eq!(send(&app, "GET", &format!("/{}/content", sha_of(most)), ANALYST, NONE, b"").await.status, 404);
    assert!(!f.keys().iter().any(|k| k.ends_with(&format!("{}.bin", sha_of(most)))));

    // a file under a key that was changed since cannot say who uploaded it: it can be uploaded again
    let other_key = Uploads::new(Arc::new(f.store("t:", SECRET)), Some([8u8; 32]), "r2", R2_MAX, TTL);
    shared.state.lock().unwrap().uploads = Some(Arc::new(other_key));
    assert_eq!(send(&app, "GET", &format!("/{}", sha_of(small)), ANALYST, NONE, b"").await.status, 500);
    let r = send(&app, "POST", "", SUPERVISOR, NONE, small).await;
    assert_eq!((r.status, &r.json()["uploaded_by"]), (201, &json!("ravi")));

    // R2 down altogether
    let dead = std::thread::spawn(|| R2Store::new(S3::new("http://127.0.0.1:9", BUCKET, KEY_ID, SECRET).unwrap(), "t:", TTL)).join().unwrap();
    shared.state.lock().unwrap().uploads = Some(Arc::new(Uploads::new(Arc::new(dead), Some([7u8; 32]), "r2", R2_MAX, TTL)));
    let before = ledger();
    assert_eq!((send(&app, "POST", "", ANALYST, NONE, small).await.status, send(&app, "POST", &one, ANALYST, NONE, b"x").await.status, ledger()), (503, 503, before));
    assert_eq!(send(&app, "GET", "?case_id=C-1", ANALYST, NONE, b"").await.status, 503, "not an empty list");
}

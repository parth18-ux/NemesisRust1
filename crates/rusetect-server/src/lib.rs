//! RuseTect API (port of service/server.py): layered filtration cascade for mule accounts and scam money flows.
//!
//!   /                    landing page (links to the workspace, report and API docs)
//!   /app                 React workspace (dashboard with demo replay, alerts, investigations, reports, operations ...)
//!   /console, /investigate  302 to /app#/dashboard and /app#/alerts (the retired Live Console and Investigator pages)
//!   /report              benchmark report (React page; every figure read from results/ files)
//!   /api/health          engine status
//!   /api/v2/message      L-1 lure detector: score an SMS / WhatsApp / e-mail / call transcript, decide whether to warn
//!   /api/v2/payment      score one payment (L1 -> L2 -> decision band -> L4 case), escalated by recent lures
//!   /api/v2/assess       payment cascade + context layer + session domain, signed verdict, review alert
//!   /api/v2/events/payment  signed ingest webhook: score, decide, alert, ledger and commit one payment event (live.rs)
//!   /api/v2/live         latest live decisions (Operations section)
//!   /api/v2/drift        drift monitor: score, input and band-rate drift of recent payments against validation
//!   /api/v2/dashboard, /api/v2/transactions, /api/v2/graph   read endpoints for the website (intel.rs)
//!   /api/v2/alerts/{id}/triage, /api/v2/investigations       alert triage and investigations (workflow.rs)
//!   /api/v2/ai/status    AI gateway status (ai.rs); /api/v2/ai/copilot (copilot.rs); /api/v2/ai/intel/query (intel_query.rs); /api/v2/ai/runs/* agentic runs (runs.rs); /api/v2/ai/reports/* report drafts (reports.rs); other /api/v2/ai/* paths are 404
//!   /api/v2/onboard      L0 onboarding gate for a new account application (Feedzai BAF schema)
//!   /docs                OpenAPI docs (Swagger UI), /openapi.json
//!
//! All state lives behind one mutex, so requests are applied one at a time exactly as the single-threaded Python
//! event loop applied them; scoring takes microseconds, so this is not a bottleneck.
// Deliberate: comparisons are written NaN-aware (`!(a > b)`), branches mirror the Python they port line by line,
// and min/max chains keep Python's NaN behaviour where clamp() would panic or differ.
#![allow(clippy::neg_cmp_op_on_partial_ord, clippy::if_same_then_else, clippy::manual_clamp, clippy::type_complexity)]
#![allow(clippy::doc_lazy_continuation, clippy::doc_overindented_list_items)]
pub mod ai;
pub mod ai_ops;
pub mod audit;
pub mod copilot;
pub mod evidence;
pub mod evidence_extract;
pub mod inputs;
pub mod intel;
pub mod intel_query;
pub mod live;
pub mod openapi;
#[cfg(test)]
mod props;
pub mod reports;
pub mod runs;
pub mod s3;
pub mod scale;
pub mod validate;
pub mod workflow;

use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use indexmap::IndexMap;
use inputs::{AssessIn, PaymentIn, SessionIn};
use rusetect::behaviour::{TypingProfile, Verifier};
use rusetect::branding::{NAME, SLUG, TAGLINE, VERSION};
use rusetect::consortium::Consortium;
use rusetect::context_rules as ctx;
use rusetect::coordination::CoordinationTracker;
use rusetect::intervention::{plan, DuressVault};
use rusetect::lure_fusion::LureMemory;
use rusetect::payment::{read_demo_rows, DemoRow, Payment};
use rusetect::pyfmt::{dumps, jf, py_round, RESPONSE_STYLE};
use rusetect::review::{ReviewDesk, ReviewError};
use rusetect::scam_text::MessageModel;
use rusetect::security::{allowed, analyst_for, gate, nonce_ok, parse_public_keys, route_is, NonceCache, RateLimiter, Signer, KEYS, PREVIOUS_KEYS, PUBLIC_API};
use rusetect::session_signals::{assess_session, identity_check};
use rusetect::{paths, Engine};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use validate::{Errors, Obj};

pub const THIS_BANK: &str = "BANK-A";
/// first 100K rows of demo_stream.csv.gz are pre-test history
pub const DEMO_WARM: usize = 100_000;

// ---------------------------------------------------------------- state

#[derive(Default)]
pub struct Demo {
    pub rows: Option<Arc<Vec<DemoRow>>>,
    pub ptr: usize,
    pub warm: usize,
    pub truth: IndexMap<&'static str, i64>,
    pub feed: Vec<Value>,
}

pub struct AppState {
    pub root: PathBuf,
    pub engine: Option<Engine>,
    pub messages: Option<MessageModel>,
    pub verifier: Option<Verifier>,
    pub lures: LureMemory,
    pub desk: ReviewDesk,
    pub coord: CoordinationTracker,
    pub duress: DuressVault,
    pub signer: Signer,
    pub nonces: NonceCache,
    pub consortium: Consortium,
    pub profiles: HashMap<String, TypingProfile>,
    /// Account-takeover check (allow / challenge / block); None if its model files are absent
    pub auth: Option<rusetect::account_takeover::AuthEngine>,
    /// watchlist and its hit threshold (research/out/sanctions_eval_v2.json when v2 was adopted, else sanctions_eval.json); None if absent
    pub sanctions: Option<(rusetect::sanctions::List, f64)>,
    /// payee name check (t_hi, t_lo, v2) from research/out/payee_check_eval_v2.json or payee_check_eval.json; None unless adopted
    pub payee: Option<(f64, f64, bool)>,
    pub demo: Demo,
    /// live ingest: idempotency, feed and the durable store (Redis when configured, else memory)
    pub live: live::Live,
    /// drift monitor over the last payments this instance scored (rusetect::drift); None if its reference is absent
    pub drift: Option<rusetect::drift::DriftMonitor>,
    /// investigations opened from alerts (workflow.rs); with Redis `live:cases` is the authority and this is a copy
    pub cases: IndexMap<String, Value>,
    pub case_seq: u64,
    /// the last MSG_LOG_MAX scored messages, redacted (GET /api/v2/messages); memory of this instance only
    pub msg_log: std::collections::VecDeque<Value>,
    pub msg_seq: u64,
    /// sha256 of each payment model file the engine and drift monitor loaded at start-up (Models::payment_files and
    /// drift_reference.json), reported by /api/health
    pub models_sha256: Value,
    /// AI gateway (rusetect-ai, docs/AI.md); None when no provider key is set
    pub ai: Option<rusetect_ai::Gateway>,
    /// routes, fallback, breakers, accounting and budget over `ai` (ai_ops::router); None when `ai` is
    pub ai_router: Option<Arc<rusetect_ai::Router>>,
    /// agentic runs (runs.rs) when there is no Redis store: run id -> JSON, this instance only
    pub ai_runs: IndexMap<String, String>,
    /// AI report drafts kept in memory without Redis (reports.rs): id -> JSON.
    pub ai_reports: IndexMap<String, String>,
    /// token budget of one agentic run (RUSETECT_AI_RUN_TOKENS, default runs::RUN_TOKENS); tests set it on the state
    pub run_tokens: u64,
    /// evidence uploads (evidence.rs, docs/EVIDENCE_UPLOADS.md); None when no storage is configured
    pub uploads: Option<Arc<evidence::Uploads>>,
}

pub struct Shared {
    pub state: Mutex<AppState>,
    pub rate: Mutex<RateLimiter>,
    /// the count of the payment webhook alone, so other requests from a sender's address do not use it up
    pub webhook_rate: Mutex<RateLimiter>,
    /// the store that counts requests for every instance, and the repository root (pages, fixtures): fixed at start-up and
    /// read without taking the state lock
    store: Option<Arc<live::Durable>>,
    pub root: PathBuf,
}

impl Shared {
    pub fn new(state: AppState) -> Self {
        let limit = std::env::var("RUSETECT_RATE_LIMIT").ok().and_then(|v| v.parse().ok()).unwrap_or(240);
        let rate = || Mutex::new(RateLimiter::new(limit, RATE_WINDOW_S as f64));
        Shared { rate: rate(), webhook_rate: rate(), store: state.live.redis.clone(), root: state.root.clone(), state: Mutex::new(state) }
    }
}

pub type AppRef = Arc<Shared>;

fn truth0() -> IndexMap<&'static str, i64> {
    [("tp", 0), ("fp", 0), ("fn", 0), ("pos", 0)].into_iter().collect()
}

impl AppState {
    pub fn load() -> Self {
        Self::load_from(paths::repo_root())
    }

    /// load() with the repository root given (tests point it at a copy of the models)
    pub fn load_from(root: PathBuf) -> Self {
        let models = root.join("service").join("models");
        let engine = match Engine::new(&models, true) {
            Ok(e) => Some(e),
            Err(e) => {
                eprintln!("{NAME} engine unavailable: {e:#}");
                None
            }
        };
        let drift = rusetect::drift::DriftMonitor::load(&models.join("drift_reference.json"));
        let served = engine.as_ref().and_then(|e| e.models.as_ref()).map(|m| m.payment_files()).unwrap_or_default();
        use sha2::{Digest, Sha256};
        // shortcut: hashed in a second read, not from the bytes the engine parsed; a swap mid-start-up could mismatch
        let mut models_sha256: Map<String, Value> = served.iter()
            .map(|f| (format!("service/models/{f}"), std::fs::read(models.join(f)).ok().map(|b| hex::encode(Sha256::digest(b))).into()))
            .collect();
        // the drift monitor hashed the bytes it parsed
        if let Some(d) = &drift {
            models_sha256.insert("service/models/drift_reference.json".into(), d.reference_sha256.clone().into());
        }
        let messages = match MessageModel::load(&models.join("message_model.json")) {
            Ok(m) => Some(m),
            Err(e) => {
                eprintln!("{NAME} message model unavailable: {e:#}");
                None
            }
        };
        // matcher v2 is served only when its pre-registered evaluation adopted it (research/out/sanctions_eval_v2.json)
        let v2 = read_json(root.join("research/out/sanctions_eval_v2.json")).ok().filter(|v| v["adopted"] == true);
        let thr = match &v2 { Some(v) => Ok(v["v2"].clone()), None => read_json(root.join("research/out/sanctions_eval.json")) };
        let sanctions = match (rusetect::sanctions::List::load(&models.join("sanctions_sdn.csv")), thr) {
            (Ok(mut l), Ok(v)) if v["threshold"].is_f64() => {
                l.v2 = v2.is_some();
                Some((l, v["threshold"].as_f64().unwrap()))
            }
            _ => {
                eprintln!("{NAME} sanctions list or threshold unavailable");
                None
            }
        };
        // payee check v2 is served only when its pre-registered evaluation adopted it, else v1 if adopted
        let thr = |f: &str| read_json(root.join(f)).ok().filter(|v| v["adopted"] == true).and_then(|v| Some((v["t_hi"].as_f64()?, v["t_lo"].as_f64()?)));
        let payee = thr("research/out/payee_check_eval_v2.json").map(|(h, l)| (h, l, true))
            .or_else(|| thr("research/out/payee_check_eval.json").map(|(h, l)| (h, l, false)));
        let mut st = AppState {
            verifier: Verifier::load(&models.join("typing_verifier.json")),
            root,
            engine,
            messages,
            lures: LureMemory::new(),
            desk: ReviewDesk::new(),
            coord: CoordinationTracker::default(),
            duress: DuressVault::new(),
            signer: Signer::from_env(),
            nonces: NonceCache::default(),
            consortium: Consortium::demo(),
            profiles: HashMap::new(),
            auth: match rusetect::account_takeover::AuthModel::load(&models) {
                Ok(m) => m.map(rusetect::account_takeover::AuthEngine::new),
                Err(e) => {
                    eprintln!("{NAME} authentication model unavailable: {e:#}");
                    None
                }
            },
            sanctions,
            payee,
            demo: Demo { truth: truth0(), ..Default::default() },
            live: live::Live::from_env(),
            drift,
            cases: IndexMap::new(),
            case_seq: 0,
            msg_log: Default::default(),
            msg_seq: 0,
            models_sha256: models_sha256.into(),
            // a bad AI route is dropped and listed by /api/v2/ai/status; it never stops fraud scoring
            ai: ai::from_env(),
            ai_router: None,
            ai_runs: IndexMap::new(),
            ai_reports: IndexMap::new(),
            run_tokens: runs::run_tokens_from_env(),
            uploads: None,
        };
        st.ai_router = ai_ops::router(st.ai.as_ref(), &st.live);
        st.uploads = evidence::from_env(st.live.redis.clone());
        st
    }

    fn need_engine(&mut self) -> Result<&mut Engine, ApiError> {
        self.engine.as_mut().ok_or_else(|| ApiError::new(503, format!("{NAME} models not loaded")))
    }

    fn demo_rows(&mut self) -> Result<Arc<Vec<DemoRow>>, ApiError> {
        if self.demo.rows.is_none() {
            let rows = read_demo_rows(&self.root.join("service/models/demo_stream.csv.gz")).map_err(|e| ApiError::new(500, format!("demo stream: {e}")))?;
            self.demo.rows = Some(Arc::new(rows));
        }
        Ok(self.demo.rows.clone().unwrap())
    }
}

// ---------------------------------------------------------------- responses

/// JSON written exactly as FastAPI writes it (`ensure_ascii=False`, compact separators, Python float repr).
pub struct PyJson(pub StatusCode, pub Value);

impl IntoResponse for PyJson {
    fn into_response(self) -> Response {
        let mut r = Response::new(Body::from(dumps(&self.1, RESPONSE_STYLE)));
        *r.status_mut() = self.0;
        r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
        r
    }
}

pub(crate) fn ok(v: Value) -> Result<PyJson, ApiError> {
    Ok(PyJson(StatusCode::OK, v))
}

/// Seconds a sender should wait before retrying a 503 (the Retry-After header).
pub const RETRY_AFTER_S: &str = "5";

#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub detail: Value,
}

impl ApiError {
    pub fn new(status: u16, detail: impl Into<String>) -> Self {
        ApiError { status, detail: Value::String(detail.into()) }
    }
    fn invalid(errs: Errors) -> Self {
        ApiError { status: 422, detail: Value::Array(errs.into_list()) }
    }
    /// One validation error built outside a body reader (`root` is `body` or `query`), through the same bounded
    /// collector as the rest, so what it echoes is cut before it is copied.
    pub(crate) fn validation(root: &str, kind: &str, loc: &[&str], msg: &str, input: &Value, ctx: Option<&Value>) -> Self {
        let mut e = Errors::default();
        e.push_in(root, kind, loc, msg, input, ctx);
        ApiError::invalid(e)
    }
}

/// Largest error body, wrapper included. Errors echo what the caller sent (inputs, field names, actions), so the
/// detail is copied only up to this many bytes (`validate::bounded`, whose cost does not grow with the request) and
/// the finished body is checked against the cap. Validation errors are already bounded as they are collected.
pub const MAX_ERROR_BYTES: usize = 16 * 1024;

/// The JSON body of an error: `{"detail": ...}`, plus `"truncated": true` when anything was left out to stay within
/// MAX_ERROR_BYTES. A list detail stays a list (validation errors), ending in `validate::truncated_marker()`.
pub fn error_body(detail: &Value) -> String {
    let wrap = |d: Value, cut: bool| dumps(&if cut { json!({"detail": d, "truncated": true}) } else { json!({"detail": d}) }, RESPONSE_STYLE);
    if let Value::Array(items) = detail {
        return error_list_body(items, &wrap);
    }
    let (mut d, mut cut) = validate::bounded(detail, MAX_ERROR_BYTES);
    loop {
        let body = wrap(d.clone(), cut);
        if body.len() <= MAX_ERROR_BYTES {
            return body;
        }
        // over the cap (only by the wrapper or by estimation): shorten a text detail
        cut = true;
        d = match d {
            Value::String(t) => Value::String(t.chars().take(t.chars().count().saturating_sub(64)).collect()),
            _ => json!("error detail too large to show"),
        };
    }
}

/// Bytes one error object of a list may take (a collected error holds at most about 1.7 KiB, so this never cuts one).
const ERROR_ITEM_BYTES: usize = 4 * 1024;

/// A list of validation errors within MAX_ERROR_BYTES: whole error objects are kept from the start or dropped from the
/// end, never flattened into text, and a cut list ends with `validate::truncated_marker()` next to `"truncated": true`.
/// Each item is copied through `validate::bounded`, and the walk stops once the cap is passed.
fn error_list_body(items: &[Value], wrap: &dyn Fn(Value, bool) -> String) -> String {
    let (mut kept, mut total, mut cut) = (Vec::new(), 0, false);
    for e in items {
        if e["type"] == "truncated" {
            cut = true;
            continue;
        }
        let (b, c) = validate::bounded(e, ERROR_ITEM_BYTES);
        cut |= c;
        if !b.is_object() {
            cut = true; // not an error object: left out rather than shown as text
            continue;
        }
        let n = validate::size(&b) + 1; // and its comma
        total += n;
        kept.push((n, b));
        if total > MAX_ERROR_BYTES {
            cut = true;
            break;
        }
    }
    if !cut {
        let body = wrap(Value::Array(kept.iter().map(|x| x.1.clone()).collect()), false);
        if body.len() <= MAX_ERROR_BYTES {
            return body;
        }
    }
    let marker = validate::truncated_marker();
    let room = MAX_ERROR_BYTES - wrap(json!([marker]), true).len();
    let mut used = 0;
    let mut list: Vec<Value> = kept.into_iter().take_while(|(n, _)| {
        used += n;
        used <= room
    }).map(|x| x.1).collect();
    list.push(marker);
    wrap(Value::Array(list), true)
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut r = Response::new(Body::from(error_body(&self.detail)));
        *r.status_mut() = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        r.headers_mut().insert("content-type", HeaderValue::from_static("application/json"));
        // every 503 is temporary: tell senders when to retry. Usually nothing was committed; when a commit's reply was
        // lost and its outcome is unknown, the retry replays the stored result or is processed (docs/live.md section 4)
        if self.status == 503 {
            r.headers_mut().insert("retry-after", HeaderValue::from_static(RETRY_AFTER_S));
        }
        r
    }
}

pub(crate) type ApiResult = Result<PyJson, ApiError>;

/// Parse a JSON body; FastAPI's errors for invalid JSON.
fn body_json(b: &Bytes) -> Result<Value, ApiError> {
    if b.is_empty() {
        return Err(ApiError::validation("body", "missing", &[], "Field required", &Value::Null, None));
    }
    serde_json::from_slice(b).map_err(|e| {
        ApiError::validation("body", "json_invalid", &[&e.column().to_string()], "JSON decode error", &json!({}), Some(&json!({"error": e.to_string()})))
    })
}

/// Parse and validate a JSON object body with `f`.
fn parse_obj<T>(b: &Bytes, f: impl FnOnce(&Obj, &mut Errors) -> T) -> Result<T, ApiError> {
    let v = body_json(b)?;
    let mut e = Errors::default();
    let out = Obj::new(&v, vec![], &mut e).map(|o| f(&o, &mut e));
    match out {
        Some(t) if e.is_empty() => Ok(t),
        _ => Err(ApiError::invalid(e)),
    }
}

/// A caller's text as an error's `input`, copied only up to what an error keeps.
fn echo(s: &str) -> Value {
    Value::String(validate::clip(s, validate::MAX_INPUT_BYTES))
}

fn bad_timestamp(field: &str, value: &str) -> ApiError {
    ApiError::validation("body", "value_error", &[field], "Value error, expected YYYY-MM-DD HH:MM (UTC)", &echo(value), None)
}

/// Run a handler body on the blocking pool with the state locked (requests are serialised, as in Python).
async fn with_state<F>(app: AppRef, f: F) -> ApiResult
where
    F: FnOnce(&mut AppState) -> ApiResult + Send + 'static,
{
    blocking(move || {
        let mut st = app.state.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut st)
    })
    .await
}

/// Run a handler body on the blocking pool (it takes the state lock itself, e.g. around Redis I/O done without it).
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|e| Err(ApiError::new(500, format!("internal error: {e}"))))
}

/// Reads that copy every stored alert (`live::all_alerts`: the dashboard, transactions, graph and the alert list without RUSETECT_ALERT_INDEX). Each one
/// holds a full copy while it runs, so without a bound, concurrent reads multiplied that memory until the process was
/// killed (docs/PERFORMANCE_REPORT.md). At most this many run at once; the rest wait their turn without holding memory.
pub(crate) static HEAVY_READS: std::sync::LazyLock<tokio::sync::Semaphore> =
    std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(std::thread::available_parallelism().map_or(2, |n| n.get()).max(2)));

/// `blocking` for a read that copies every stored alert, bounded by HEAVY_READS.
pub(crate) async fn blocking_read<F>(f: F) -> ApiResult
where
    F: FnOnce() -> ApiResult + Send + 'static,
{
    blocking_with_limit(&HEAVY_READS, f).await
}

async fn blocking_with_limit<F>(limit: &'static tokio::sync::Semaphore, f: F) -> ApiResult
where
    F: FnOnce() -> ApiResult + Send + 'static,
{
    let permit = limit.acquire().await.map_err(|e| ApiError::new(500, format!("internal error: {e}")))?;
    blocking(move || {
        // The blocking task can outlive the handler if the request is cancelled.
        let _permit = permit;
        f()
    }).await
}

/// The batch upload and the demo replay and reset: one at a time, the others wait their turn. They score under the one
/// state lock, so two at once would not end sooner, only leave less time to other requests.
static COSTLY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// Batch bodies this server holds at once (bytes), waiting ones included; a further batch is refused.
const BATCH_BYTES: usize = 4 * MAX_BODY_BYTES;
static BATCHES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(BATCH_BYTES);

/// The longest a costly job holds the state lock before it lets waiting requests in, and how long it then stays away: the
/// lock is not fair, and without the pause the job would take it again before a waiting request wakes up.
const TURN: Duration = Duration::from_millis(5);
const PAUSE: Duration = Duration::from_millis(1);

/// `step` for each of `items` in order with the state locked, letting waiting requests in every [`TURN`].
fn in_turns<T>(app: &Shared, items: &[T], mut step: impl FnMut(&mut AppState, &T)) {
    let mut items = items.iter().peekable();
    while items.peek().is_some() {
        let mut s = app.state.lock().unwrap_or_else(|p| p.into_inner());
        let start = Instant::now();
        for x in items.by_ref() {
            step(&mut s, x);
            if start.elapsed() >= TURN {
                break;
            }
        }
        drop(s);
        std::thread::sleep(PAUSE);
    }
}

// ---------------------------------------------------------------- router

pub fn build_app(app: AppRef) -> Router {
    let origins = std::env::var("CORS_ORIGINS").unwrap_or_else(|_| "*".into());
    let cors = if origins.trim() == "*" {
        tower_http::cors::CorsLayer::new().allow_origin(tower_http::cors::Any)
    } else {
        tower_http::cors::CorsLayer::new().allow_origin(origins.split(',').filter_map(|o| HeaderValue::from_str(o.trim()).ok()).collect::<Vec<_>>())
    }
    .allow_methods(tower_http::cors::Any)
    .allow_headers(tower_http::cors::Any);
    let api = Router::new()
        .route("/", get(health))
        .route("/health", get(health))
        .route("/v2/payment", post(v2_payment))
        .route("/v2/events/payment", post(live::v2_events_payment))
        .route("/v2/live", get(live::v2_live))
        .route("/v2/drift", get(v2_drift))
        .route("/v2/assess", post(v2_assess))
        .route("/v2/alerts", get(v2_alerts))
        .route("/v2/alerts/summary", get(v2_alert_summary))
        .route("/v2/alerts/{alert_id}/review", post(v2_review))
        .route("/v2/alerts/{alert_id}/evidence", get(v2_evidence))
        .route("/v2/alerts/{alert_id}/str", get(v2_str))
        .route("/v2/alerts/{alert_id}/customer", post(v2_customer))
        .route("/v2/alerts/{alert_id}/reverify", post(v2_reverify))
        .route("/v2/alerts/{alert_id}/triage", post(workflow::v2_triage))
        .route("/v2/investigations", get(workflow::v2_investigations).post(workflow::v2_investigation_open))
        .route("/v2/investigations/{case_id}", get(workflow::v2_investigation))
        .route("/v2/investigations/{case_id}/actions", post(workflow::v2_investigation_action))
        .route("/v2/investigations/{case_id}/narrative", get(workflow::v2_investigation_narrative))
        .route("/v2/dashboard", get(intel::v2_dashboard))
        .route("/v2/transactions", get(intel::v2_transactions))
        .route("/v2/transactions/{txn_id}", get(intel::v2_transaction))
        .route("/v2/graph", get(intel::v2_graph))
        .route("/v2/campaigns", get(v2_campaigns))
        .route("/v2/identity/check", post(v2_identity))
        .route("/v2/authenticate", post(v2_authenticate))
        .route("/v2/challenge/verify", post(v2_challenge_verify))
        .route("/v2/duress/register", post(v2_duress_register))
        .route("/v2/payments/confirm", post(v2_confirm))
        .route("/v2/behaviour/enrol", post(v2_behaviour_enrol))
        .route("/v2/behaviour/check", post(v2_behaviour_check))
        .route("/v2/consortium", get(v2_consortium))
        .route("/v2/consortium/check", post(v2_consortium_check))
        .route("/v2/consortium/publish", post(v2_consortium_publish))
        .route("/v2/keys/public", get(v2_public_key))
        .route("/v2/verify", post(v2_verify))
        .route("/v2/demo/analysts", get(v2_demo_analysts))
        .route("/v2/whoami", get(v2_whoami))
        .route("/v2/fixtures/mule", get(v2_fixture_mule))
        .route("/v2/audit", get(v2_audit))
        .route("/v2/message", post(v2_message))
        .route("/v2/messages", get(v2_messages))
        .route("/v2/sanctions/screen", post(v2_sanctions))
        .route("/v2/payee/check", post(v2_payee_check))
        .route("/v2/message-model", get(v2_message_model))
        .route("/v2/payments/batch", post(v2_batch))
        .route("/v2/cases", get(v2_cases))
        .route("/v2/onboard", post(v2_onboard))
        .route("/v2/model-card", get(v2_model_card))
        .route("/v2/stats", get(v2_stats))
        .route("/v2/demo/reset", post(demo_reset))
        .route("/v2/demo/next", post(demo_next))
        .route("/v2/ai/status", get(ai_ops::status))
        .route("/v2/ai/config", get(ai_ops::config_get).put(ai_ops::config_put))
        .route("/v2/ai/copilot", post(copilot::copilot))
        .route("/v2/ai/intel/query", post(intel_query::query))
        .route("/v2/ai/runs", post(runs::create))
        .route("/v2/ai/runs/{run_id}", get(runs::read))
        .route("/v2/ai/runs/{run_id}/advance", post(runs::advance))
        .route("/v2/ai/runs/{run_id}/pause", post(runs::pause))
        .route("/v2/ai/runs/{run_id}/resume", post(runs::resume))
        .route("/v2/ai/runs/{run_id}/cancel", post(runs::cancel))
        .route("/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/approve", post(runs::approve))
        .route("/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/reject", post(runs::reject))
        .route("/v2/ai/runs/{run_id}/checkpoints/{checkpoint_id}/performed", post(runs::performed))
        .route("/v2/ai/reports", get(reports::list).post(reports::create))
        .route("/v2/ai/reports/{report_id}", get(reports::read).put(reports::edit))
        .route("/v2/ai/reports/{report_id}/request_approval", post(reports::request_approval))
        .route("/v2/ai/reports/{report_id}/approve", post(reports::approve))
        .route("/v2/ai/reports/{report_id}/reject", post(reports::reject))
        .route("/v2/ai/reports/{report_id}/export", get(reports::export))
        .route("/v2/evidence/uploads", get(evidence::list).post(evidence::upload).layer(DefaultBodyLimit::max(evidence::ROUTE_LIMIT)))
        .route("/v2/evidence/uploads/{sha256}", get(evidence::meta).delete(evidence::remove))
        .route("/v2/evidence/uploads/{sha256}/content", get(evidence::content))
        .route("/v2/evidence/uploads/{sha256}/parts/{n}", post(evidence::part))
        .route("/v2/evidence/uploads/{sha256}/complete", post(evidence::complete))
        .route("/v2/ai/evidence/{sha256}/extract", post(evidence_extract::extract))
        .route("/v2/ai/{*rest}", get(ai::other).post(ai::other));
    Router::new()
        .route("/", get(|s| page(s, "assets/ui/index.html")))
        .route("/console", get(|| async { moved("/app#/dashboard") }))
        .route("/investigate", get(|| async { moved("/app#/alerts") }))
        .route("/report", get(|s| page(s, "assets/ui/index.html")))
        .route("/app", get(|s| page(s, "app.html")))
        .route("/assets/{*path}", get(asset))
        .route("/favicon.svg", get(favicon))
        .route("/openapi.json", get(|| async { PyJson(StatusCode::OK, openapi::spec()) }))
        .route("/docs", get(|| async { ([("content-security-policy", DOCS_CSP)], axum::response::Html(openapi::DOCS_HTML)) }))
        .nest("/api", api)
        .fallback(|| async { ApiError::new(404, "Not Found") })
        .method_not_allowed_fallback(|| async { ApiError::new(405, "Method Not Allowed") })
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(app.clone(), audit::save))
        .layer(middleware::from_fn(require_key))
        .layer(middleware::from_fn_with_state(app.clone(), rate_limit))
        .layer(middleware::from_fn(security_headers))
        .layer(cors)
        .with_state(app)
}

macro_rules! assets {
    ($($p:literal),* $(,)?) => { &[$(($p, include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../", $p)) as &[u8])),*] };
}

/// Models, pages and fixtures compiled into the binary, so the server runs where only the binary is shipped
/// (Vercel's Rust framework mode builds and runs this binary without the repository files).
const ASSETS: &[(&str, &[u8])] = assets![
    "service/models/cascade_config.json", "service/models/l0_config.json", "service/models/l1_gatekeeper.json",
    "service/models/l2_xgb.json", "service/models/l2_lgbm.json", "service/models/l0_onboarding_lgbm.json",
    "service/models/message_model.json", "service/models/typing_verifier.json", "service/models/benchmark_results.json",
    "service/models/sample_applications.json", "service/models/demo_stream.csv.gz",
    "service/models/hardening.json", "service/models/hardening_xgb.json", "service/models/drift_reference.json", "service/models/auth_config.json", "service/models/auth_xgb.json",
    "service/models/sanctions_sdn.csv", "research/out/sanctions_eval.json", "research/out/sanctions_eval_v2.json",
    "research/out/payee_check_eval.json", "research/out/payee_check_eval_v2.json",
    "service/static/app.html", "service/static/assets/tokens.css", "service/static/assets/app.css", "service/static/assets/js/theme.js",
    "service/static/assets/js/docs.js",
    "service/static/assets/ui/index.html", "service/static/assets/ui/app.js", "service/static/assets/ui/app.css",
    "service/static/assets/fonts/fonts.css", "service/static/assets/fonts/OFL.txt",
    "service/static/assets/fonts/instrument-serif-latin.woff2", "service/static/assets/fonts/instrument-serif-latin-ext.woff2",
    "service/static/assets/fonts/geist-latin.woff2", "service/static/assets/fonts/geist-latin-ext.woff2",
    "service/static/assets/fonts/geist-mono-latin.woff2", "service/static/assets/fonts/geist-mono-latin-ext.woff2",
    "service/static/assets/vendor/cytoscape.esm.min.js", "service/static/assets/vendor/cytoscape.LICENSE.txt",
    "service/static/favicon.svg", "fixtures/mule_replay.json", "results/message_model_eval.json",
];

/// Secrets that must be set once the server runs with real analyst keys (not the public demo).
pub const PRODUCTION_SECRETS: [&str; 3] = ["RUSETECT_SIGNING_KEY", "RUSETECT_CONSORTIUM_SECRET", "RUSETECT_HASH_SALT"];

/// Fail closed. Without RUSETECT_ANALYST_KEYS the server would hand out the published demo keys, so that mode must be
/// asked for explicitly with RUSETECT_DEMO=1. With analyst keys the deployment is not a demo, so the hard-coded demo
/// consortium secret, demo hash salt and per-process signing key must not be used. Returns what is missing.
pub fn missing_production_secrets(env: impl Fn(&str) -> Option<String>) -> Vec<&'static str> {
    let Some(keys) = env("RUSETECT_ANALYST_KEYS") else {
        return if env("RUSETECT_DEMO").as_deref() == Some("1") { vec![] } else { vec!["RUSETECT_ANALYST_KEYS (or RUSETECT_DEMO=1 for the public demo)"] };
    };
    if let Err(e) = rusetect::security::parse_keys(&keys) {
        eprintln!("RUSETECT_ANALYST_KEYS: {e}");
        return vec!["a valid RUSETECT_ANALYST_KEYS ({key: {analyst, role}}, keys of 16+ characters)"];
    }
    PRODUCTION_SECRETS.into_iter().filter(|k| env(k).map(|v| v.trim().is_empty()).unwrap_or(true)).collect()
}

/// Stable error code of the `403` a demo deployment gives real-data ingress (the signed payment webhook and the
/// batch upload).
pub const DEMO_INGRESS_REFUSED: &str = "demo_mode_ingress_refused";

/// True when the operator declared the public demo (`RUSETECT_DEMO=1`, the switch `check_config` requires when no
/// analyst keys are set). Read per request, like the webhook secret. A demo publishes what it holds, so it refuses
/// real-data ingress whatever else is configured (threat T-02).
pub fn demo_declared() -> bool {
    std::env::var("RUSETECT_DEMO").as_deref() == Ok("1")
}

/// `Err(403 demo_mode_ingress_refused)` while [`demo_declared`]: the guard of each real-data ingress route.
pub(crate) fn refuse_in_demo(route: &str) -> Result<(), ApiError> {
    if !demo_declared() {
        return Ok(());
    }
    Err(ApiError { status: 403, detail: json!({"code": DEMO_INGRESS_REFUSED,
        "message": format!("demo mode (RUSETECT_DEMO=1) refuses {route}: everything a demo holds is public")}) })
}

/// The Redis URL `Live::from_env` would use (REDIS_URL, else KV_URL; an empty value counts as unset) if it does not
/// parse or has an unsupported scheme. Parses only, never connects; the message never contains the URL (it holds the
/// password).
pub fn bad_redis_url(env: impl Fn(&str) -> Option<String>) -> Option<String> {
    let var = |k: &'static str| env(k).filter(|v| !v.trim().is_empty()).map(|v| (k, v));
    let (k, url) = var("REDIS_URL").or_else(|| var("KV_URL"))?;
    redis::Client::open(url.as_str()).err().map(|e| format!("{k} is set but is not a usable redis:// or rediss:// URL ({e})"))
}

/// RUSETECT_SIGNING_KEY if it is set but is not a 32 byte seed in base64 (empty counts as unset), or the public keys of
/// its earlier values if one does not parse. The message never contains the value.
pub fn bad_signing_key(env: impl Fn(&str) -> Option<String>) -> Option<String> {
    let k = env("RUSETECT_SIGNING_KEY").filter(|v| !v.is_empty())?;
    rusetect::security::parse_seed(&k).err().map(|e| format!("RUSETECT_SIGNING_KEY is {e} (openssl rand -base64 32)"))
        .or_else(|| parse_public_keys(&env(PREVIOUS_KEYS)?).err().map(|e| format!("{PREVIOUS_KEYS} is {e}")))
}

/// Git commit of this build: VERCEL_GIT_COMMIT_SHA or GITHUB_SHA at build time, else at run time, else "unknown".
/// On GitHub `pull_request` CI runs GITHUB_SHA is the merge commit, not the PR head.
pub fn build_commit(runtime: impl Fn(&str) -> Option<String>) -> String {
    [option_env!("VERCEL_GIT_COMMIT_SHA"), option_env!("GITHUB_SHA")].into_iter().flatten().map(str::to_string)
        .chain(["VERCEL_GIT_COMMIT_SHA", "GITHUB_SHA"].into_iter().filter_map(runtime))
        .find(|v| !v.trim().is_empty()).unwrap_or_else(|| "unknown".into())
}

/// Start-up check for [`missing_production_secrets`], [`bad_signing_key`] and [`bad_redis_url`] against the process environment.
pub fn check_config() -> std::io::Result<()> {
    let err = |msg: String| Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, format!("refusing to start: {msg}")));
    let env = |k: &str| std::env::var(k).ok();
    let missing = missing_production_secrets(env);
    if !missing.is_empty() {
        return err(format!("{} not set", missing.join(", ")));
    }
    bad_signing_key(env).or_else(|| bad_redis_url(env)).map_or(Ok(()), err)
}

/// If no repository root with the models can be found, unpack the embedded copy to a temporary folder and point
/// RUSETECT_ROOT at it. Call once at start-up, before any other thread reads the environment.
pub fn ensure_root() -> std::io::Result<()> {
    if paths::repo_root().join("service/models/cascade_config.json").exists() {
        return Ok(());
    }
    let root = std::env::temp_dir().join("rusetect");
    for (path, bytes) in ASSETS {
        let dst = root.join(path);
        if dst.metadata().map(|m| m.len() == bytes.len() as u64).unwrap_or(false) {
            continue;
        }
        std::fs::create_dir_all(dst.parent().unwrap())?;
        std::fs::write(dst, bytes)?;
    }
    std::env::set_var("RUSETECT_ROOT", &root);
    Ok(())
}

pub fn new_shared() -> AppRef {
    let app = Arc::new(Shared::new(AppState::load()));
    audit::sweep(&app);
    if let Some(d) = &app.store {
        d.preload();
    }
    app
}

/// Use X-Forwarded-For for client identity only behind a proxy that sets it: Vercel (VERCEL is set by the platform and
/// its edge overwrites the header) or RUSETECT_TRUST_PROXY=1.
static TRUST_PROXY: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| {
    std::env::var("RUSETECT_TRUST_PROXY").map(|v| v == "1").unwrap_or(false) || std::env::var("VERCEL").is_ok()
});

/// Accounts with a typing profile kept in memory (each holds at most 20 sessions of 1,000 key pairs).
const MAX_PROFILES: usize = 100_000;

/// Largest request body any route reads (`/v2/payments/batch` takes up to 20,000 payments); larger bodies get `413`
/// before a handler runs. Set here rather than left to axum's default so the limit is a reviewed, tested value.
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// One log line for a refused API key, for spotting guessing or a revoked key still in use. The key itself is never
/// written: only the first 8 hex characters of its SHA-256, enough to tell repeated attempts with the same key apart.
pub fn auth_failure_line(code: u16, method: &str, path: &str, client: &str, key: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let key = key.map(|k| hex::encode(&Sha256::digest(k.as_bytes())[..4])).unwrap_or_else(|| "none".into());
    format!("{NAME} auth refused: {code} {method} {path} client={client} key_sha256={key}")
}

/// Outside demo mode every /api route needs a known X-Analyst-Key except the public ones (security::gate).
async fn require_key(req: Request, next: Next) -> Response {
    if let Some(path) = req.uri().path().strip_prefix("/api") {
        let key = req.headers().get("x-analyst-key").and_then(|v| v.to_str().ok());
        if let Err((code, msg)) = gate(&KEYS, req.method().as_str(), path, key) {
            let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string()).unwrap_or_else(|| "?".into());
            let client = client_key(req.headers().get("x-forwarded-for").and_then(|v| v.to_str().ok()), peer, *TRUST_PROXY);
            eprintln!("{}", auth_failure_line(code, req.method().as_str(), path, &client, key));
            return ApiError::new(code, msg).into_response();
        }
    }
    next.run(req).await
}

/// Baseline response headers: no MIME sniffing, no framing (clickjacking), no referrer leaks.
async fn security_headers(req: Request, next: Next) -> Response {
    let mut r = next.run(req).await;
    let h = r.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    r
}

/// Rate-limit identity. X-Forwarded-For is client controlled unless a proxy we trust sets it; trusting it
/// unconditionally let any caller pick a fresh identity per request and bypass the limit. An appending proxy adds the
/// address it saw last, so only the rightmost entry is trustworthy (Vercel overwrites the header with one address).
fn client_key(forwarded: Option<&str>, peer: String, trust_proxy: bool) -> String {
    match forwarded.filter(|_| trust_proxy) {
        Some(f) => f.rsplit(',').next().unwrap_or("").trim().to_string(),
        None => peer,
    }
}

/// The window of the per-client request limit (seconds).
pub const RATE_WINDOW_S: u64 = 10;
/// Bytes of a batch upload that count as one more request.
const BATCH_UNIT: u64 = 16 * 1024;

/// What the request limit counts apart: an address, and for IPv6 its whole /64, since one customer has that many addresses.
fn rate_key(client: String) -> String {
    match client.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
        Ok(IpAddr::V6(ip)) => format!("{}/64", Ipv6Addr::from_bits(ip.to_bits() >> 64 << 64)),
        Ok(ip) => ip.to_string(),
        Err(_) => client,
    }
}

/// Routes that decide on a payment or a login, or verify an alert again, from this instance's memory. With Redis they answer only
/// when it has just taken a write, so none says approved while the webhook, which needs Redis, fails closed. The batch
/// upload asks when its turn comes (`v2_batch`).
const NEED_STORE: [&str; 7] = ["/v2/payment", "/v2/assess", "/v2/payments/confirm", "/v2/authenticate", "/v2/challenge/verify",
                               "/v2/identity/check", "/v2/alerts/*/reverify"];

fn no_decision() -> ApiError {
    ApiError::new(503, "durable store unavailable: no decision was made, retry")
}

/// Requests per 10 s per client on every /api method (GETs such as /v2/consortium and /v2/audit do work that grows
/// with stored state). This instance's own count comes first; with Redis the client's requests to every instance count
/// too, unless Redis is down or slow. The webhook has a count of its own in this instance. It never asks Redis, and neither
/// do the other public routes nor a request without a good key: a stranger must not spend the store's command quota.
async fn rate_limit(State(app): State<AppRef>, req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if path.starts_with("/api/") {
        let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string()).unwrap_or_else(|| "?".into());
        let client = rate_key(client_key(req.headers().get("x-forwarded-for").and_then(|v| v.to_str().ok()), peer, *TRUST_PROXY));
        let ok = if path == "/api/v2/events/payment" {
            app.webhook_rate.lock().unwrap_or_else(|p| p.into_inner()).allow(&client, 1)
        } else {
            // a body of unknown length counts as the largest
            let size = axum::body::HttpBody::size_hint(req.body()).upper().unwrap_or(u64::MAX).min(MAX_BODY_BYTES as u64);
            let cost = if path == "/api/v2/payments/batch" { 1 + (size / BATCH_UNIT) as usize } else { 1 };
            let (ok, limit) = {
                let mut r = app.rate.lock().unwrap_or_else(|p| p.into_inner());
                (r.allow(&client, cost), r.limit)
            };
            let key = req.headers().get("x-analyst-key").and_then(|v| v.to_str().ok());
            let known = path.strip_prefix("/api").is_some_and(|p| !PUBLIC_API.contains(&p) && gate(&KEYS, req.method().as_str(), p, key).is_ok());
            match &app.store {
                Some(d) if ok && known => {
                    // the count is a write: when it succeeds the store takes writes, and nothing more is asked
                    let n = live::shared_count(d, &client, cost).await;
                    if n.is_none() && path.strip_prefix("/api").is_some_and(|p| NEED_STORE.iter().any(|r| route_is(p, r))) && !live::takes_writes(d).await {
                        return no_decision().into_response();
                    }
                    // as `allow`: a client with room left gets one through, however much it costs
                    n.is_none_or(|n| n < limit + cost)
                }
                _ => ok,
            }
        };
        if !ok {
            return PyJson(StatusCode::TOO_MANY_REQUESTS, json!({"detail": "rate limit: too many requests, slow down"})).into_response();
        }
    }
    next.run(req).await
}

// ---------------------------------------------------------------- pages

/// The retired Live Console and Investigator pages: a 302 to the workspace section that replaced each.
fn moved(to: &'static str) -> Response {
    (StatusCode::FOUND, [("location", to)]).into_response()
}

/// A page from `service/static`, served with its content security policy.
async fn page(State(app): State<AppRef>, name: &'static str) -> Response {
    let root = app.root.clone();
    match tokio::fs::read_to_string(root.join("service/static").join(name)).await {
        Ok(html) => {
            ([("content-security-policy", APP_CSP)], axum::response::Html(html)).into_response()
        }
        Err(_) => ApiError::new(404, "Not Found").into_response(),
    }
}

/// Policy for the app shell (`/app`) and the React pages built from `web/` (`/`, `/report`). Their scripts, styles and
/// fonts are files under `/assets`, so nothing inline and no other server is allowed.
pub const APP_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; \
font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; \
frame-ancestors 'none'; form-action 'self'";

/// Policy for `/docs` (Swagger UI): its two files come from jsDelivr, pinned to one version with subresource
/// integrity (`openapi::DOCS_HTML`); the start-up script is `/assets/js/docs.js`.
pub const DOCS_CSP: &str = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; \
style-src 'self' https://cdn.jsdelivr.net; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; \
object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/// The app's embedded files under `service/static/assets/`, as (path below `/assets/`, content type).
pub fn app_assets() -> impl Iterator<Item = (&'static str, &'static str)> {
    // a built page (assets/ui/index.html) is served only by its route, with its policy, never as a raw asset
    ASSETS.iter().filter_map(|(p, _)| p.strip_prefix("service/static/assets/")).filter(|p| !p.ends_with(".html")).map(|p| {
        (p, if p.ends_with(".css") { "text/css; charset=utf-8" } else if p.ends_with(".js") { "text/javascript; charset=utf-8" }
            else if p.ends_with(".txt") { "text/plain; charset=utf-8" } else if p.ends_with(".woff2") { "font/woff2" } else { "application/octet-stream" })
    })
}

/// `/assets/{path}`: only a file in the embedded list is served, so a request cannot name any other file on disk.
async fn asset(State(app): State<AppRef>, Path(path): Path<String>) -> Response {
    let Some((name, ctype)) = app_assets().find(|(p, _)| *p == path) else {
        return ApiError::new(404, "Not Found").into_response();
    };
    match tokio::fs::read(app.root.join("service/static/assets").join(name)).await {
        // a page needs its fonts on every load and they never change under one name (assets/fonts/fonts.css)
        Ok(b) => ([("content-type", ctype), ("cache-control", if ctype == "font/woff2" { "public, max-age=31536000, immutable" } else { "no-cache" })], b).into_response(),
        Err(_) => ApiError::new(404, "Not Found").into_response(),
    }
}

async fn favicon(State(app): State<AppRef>) -> Response {
    let root = app.root.clone();
    match tokio::fs::read(root.join("service/static/favicon.svg")).await {
        Ok(b) => ([("content-type", "image/svg+xml")], b).into_response(),
        Err(_) => ApiError::new(404, "Not Found").into_response(),
    }
}

async fn health(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| {
        ok(json!({"service": format!("{NAME} API"), "name": NAME, "id": SLUG, "version": VERSION, "commit": build_commit(|k| std::env::var(k).ok()), "status": "ok", "engine_loaded": s.engine.is_some(),
                  "hardened": s.engine.as_ref().and_then(|e| e.models.as_ref()).map(|m| m.hardening.is_some()).unwrap_or(false),
                  "ruleset": ctx::RULESET_VERSION, "auth": if KEYS.demo_mode { "demo keys (set RUSETECT_ANALYST_KEYS)" } else { "configured keys" },
                  "signing": {"alg": "Ed25519", "key_id": s.signer.key_id, "ephemeral": s.signer.ephemeral},
                  "durable": s.live.durable(), "store": s.live.store_json(), "audit": audit::status(s),
                  // reported only: drift never changes `ready`
                  "drift": s.drift.as_ref().map(|d| d.status()).unwrap_or("unavailable"),
                  "models_sha256": s.models_sha256,
                  // ready: the engine is loaded and a configured Redis was not unreachable on this instance's last command
                  "ready": s.engine.is_some() && (!s.live.configured() || s.live.durable())}))
    }).await
}

// ---------------------------------------------------------------- scoring

/// Account state is kept in memory, so random account ids could exhaust it. Past this many accounts a payment that
/// would add a new account is refused (503); known accounts still score. RUSETECT_MAX_ACCOUNTS overrides the default.
pub static MAX_ACCOUNTS: std::sync::LazyLock<usize> =
    std::sync::LazyLock::new(|| std::env::var("RUSETECT_MAX_ACCOUNTS").ok().and_then(|v| v.parse().ok()).unwrap_or(2_000_000));

fn score_with_context(s: &mut AppState, p: &Payment) -> Result<Map<String, Value>, ApiError> {
    let eng = s.need_engine()?;
    if eng.n_accounts() >= *MAX_ACCOUNTS && !(eng.knows(&p.from_bank, &p.from_account) && eng.knows(&p.to_bank, &p.to_account)) {
        return Err(ApiError::new(503, "account state is full; reset the demo or raise RUSETECT_MAX_ACCOUNTS"));
    }
    Ok(score_admitted(s, p))
}

/// [`score_with_context`] after its checks: the engine is loaded and there is room for the payment's accounts.
fn score_admitted(s: &mut AppState, p: &Payment) -> Map<String, Value> {
    let mut res = s.engine.as_mut().unwrap().score_payment(p);
    if let Some(d) = s.drift.as_mut() {
        d.observe_result(&res); // the model's own decision, before lures can raise it
    }
    s.lures.apply_to_payment(p, &mut res);
    if res["decision"] != "Approve" {
        s.engine.as_ref().unwrap().add_motif_reason(p, &mut res); // a lure may have raised an approved payment
    }
    res
}

fn payment_of(p: &PaymentIn) -> Result<Payment, ApiError> {
    let d = p.to_payment().ok_or_else(|| bad_timestamp("timestamp", &p.timestamp))?;
    // a far-future minute would make every window evict relative to it and poison the account's state
    if d.tmin > (rusetect::pyfmt::time_time() / 60.0) as i64 + 1440 {
        return Err(ApiError::new(422, "timestamp is more than one day in the future"));
    }
    Ok(d)
}

/// Score one payment and update account state. Send payments in time order. A recent risky message to the payer,
/// or a payee named in one, can raise the decision (never lower it).
async fn v2_payment(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let pin = parse_obj(&b, PaymentIn::parse)?;
    let p = payment_of(&pin)?;
    with_state(app, move |s| ok(Value::Object(score_with_context(s, &p)?))).await
}

/// Payment cascade + context layer (ruleset in the response). The final decision is the stricter of the two;
/// context alone never goes beyond an analyst hold. Message text is redacted before it is returned or stored.
async fn v2_assess(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let a = parse_obj(&b, AssessIn::parse)?;
    let d = payment_of(&a.payment)?;
    with_state(app, move |s| assess(s, &a, &d)).await
}

fn assess(s: &mut AppState, a: &AssessIn, d: &Payment) -> ApiResult {
    let t0 = Instant::now();
    s.need_engine()?;
    let (sender, payee) = (d.sender_key(), d.payee_key());
    let sf = s.engine.as_ref().unwrap().sender_fan_in_24h(d);
    let flagged_payers = s.coord.flagged_payers(&payee, d.tmin);
    let shared = s.consortium.check("mule_account", &payee);
    let shared_flag = shared["flagged"].as_bool().unwrap_or(false);
    let mut pay = score_with_context(s, d)?;
    let msg = a.message.as_deref().filter(|m| !m.is_empty());
    let mm = match (a.consent, msg, s.messages.as_ref()) {
        (true, Some(m), Some(model)) => Some(model.score(m)),
        _ => None,
    };
    let band = mm.as_ref().filter(|_| a.use_intent_model).and_then(|m| m["band"].as_str().map(String::from));
    let feats = ctx::features_from_json(pay["features"].as_object().unwrap());
    let mut pc = ctx::from_engine_features(&feats, sf);
    pc.coordinated = (s.coord.enabled && flagged_payers >= s.coord.k) || shared_flag;
    let mut ss = a.session.as_ref().map(|x| x.to_signals());
    if let Some(x) = ss.as_mut() {
        x.network_flag = shared_flag;
    }
    let sres = assess_session(ss.as_ref());
    let c = ctx::assess(a.message.as_deref(), &pc, a.consent, None, true, band.as_deref(), sres.as_ref());
    let decision = pay["decision"].as_str().unwrap_or("Approve").to_string();
    let comb = ctx::combine(&decision, &c);
    let final_decision = comb["final_decision"].as_str().unwrap().to_string();
    s.coord.record(&sender, &payee, d.tmin, ctx::payment_rank(&final_decision));
    if final_decision != "Approve" {
        s.engine.as_ref().unwrap().add_motif_reason(d, &mut pay); // the context layer may have raised an approved payment
    }
    let mut out = Map::new();
    let mut pv = Map::new();
    for k in ["l1_score", "layer_exit", "risk", "decision", "reasons", "case_id", "latency_ms"] {
        pv.insert(k.into(), pay.get(k).cloned().unwrap_or(Value::Null));
    }
    out.insert("payment".into(), Value::Object(pv));
    out.insert("context".into(), c.to_json());
    for (k, v) in comb {
        out.insert(k, v);
    }
    out.insert("network".into(), json!({"flagged_payers_in_window": flagged_payers, "local_rule_enabled": s.coord.enabled,
                                        "flagged_by_consortium": shared["banks"]}));
    out.insert("message_model".into(), match &mm {
        Some(m) => json!({"band": m["band"], "workflow": m["workflow"]}),
        None => Value::Null,
    });
    let cfg = s.engine.as_ref().unwrap().cfg.raw.clone();
    out.insert("risk_score".into(), rusetect::risk_score::display_score(&final_decision, pay.get("risk").and_then(|v| v.as_f64()), c.total, &cfg));
    let wf = mm.as_ref().and_then(|m| m["workflow"].get("id")).and_then(|v| v.as_str());
    let identity = sres.as_ref().map(|x| &x.identity);
    out.insert("intervention".into(), plan(&final_decision, &c.reasons, identity, wf));
    let inputs = a.dump_without_message();
    let alert = s.desk.open_alert(&inputs, &Value::Object(out.clone()));
    let aid = alert.as_ref().map(|x| x["alert_id"].clone()).unwrap_or(Value::Null);
    out.insert("alert_id".into(), aid.clone());
    out.insert("shown_decision".into(), alert.as_ref().map(|x| x["shown_decision"].clone()).unwrap_or(json!("Approve")));
    out.insert("time_to_decision_ms".into(), jf(py_round(t0.elapsed().as_secs_f64() * 1000.0, 2)));
    let core = json!({"alert_id": aid, "final_decision": final_decision, "shown_decision": out["shown_decision"], "risk_score": out["risk_score"]["score"],
                      "ruleset": c.ruleset, "inputs": inputs});
    let mut sig = s.signer.sign(&core);
    sig["signed_fields"] = core;
    out.insert("signature".into(), sig);
    let out = Value::Object(out);
    if let Some(id) = aid.as_str() {
        s.desk.set_assessed(id, out.clone()); // the stored alert holds the finished result, as in Python
    }
    ok(out)
}

// ---------------------------------------------------------------- review desk

/// Largest page of GET /v2/alerts and GET /v2/audit, and their default page size.
const PAGE_MAX: i64 = 200;
/// The `priority` values of the alert list; `none` finds the unset ones.
pub(crate) const PRIORITY_FILTERS: [&str; 5] = ["none", "low", "medium", "high", "critical"];
pub(crate) const ALERT_SORTS: [&str; 10] = ["time", "score", "id", "priority", "assignee", "status", "source", "typology", "entity", "txn"];

/// True when an alert came from /api/v2/assess on a demo-mode instance (demo keys, public replay and fixtures); alerts
/// from the signed webhook are a bank's events and never demo.
fn alert_is_demo(a: &Value) -> bool {
    KEYS.demo_mode && a["event_id"].is_null()
}

/// The band of a shown decision, as the website names it (allow, verify, hold, block). `block` is only the engine's
/// recommendation ("Hold + recommend block"); the display score's own band never separates it from a hold.
fn alert_band(a: &Value) -> &'static str {
    let d = a["shown_decision"].as_str().unwrap_or("").to_lowercase();
    if d.contains("block") { "block" } else if d.starts_with("hold") { "hold" } else if d.starts_with("step") || d.starts_with("verify") { "verify" } else { "allow" }
}

fn alert_typology(a: &Value) -> String {
    let mut m: Vec<String> = Vec::new();
    for r in a["assessed"]["payment"]["reasons"].as_array().into_iter().flatten() {
        for x in r["motifs"].as_array().into_iter().flatten().filter_map(|x| x.as_str()) {
            let w = x.replace('_', " ");
            if !m.contains(&w) {
                m.push(w);
            }
        }
    }
    m.join(", ")
}

/// Sort key of one alert: numbers sort as numbers, everything else as text.
fn alert_key(a: &Value, sort: &str) -> (f64, String) {
    let p = &a["payment"];
    let s = |v: &Value| v.as_str().unwrap_or("").to_string();
    match sort {
        "score" => (a["assessed"]["risk_score"]["score"].as_f64().unwrap_or(f64::NEG_INFINITY), String::new()),
        "priority" => (["low", "medium", "high", "critical"].iter().position(|x| a["workflow"]["priority"] == *x).map(|i| i as f64 + 1.0).unwrap_or(0.0), String::new()),
        "id" => (0.0, s(&a["alert_id"])),
        "assignee" => (0.0, s(&a["workflow"]["assignee"])),
        "status" => (0.0, s(&a["status"])),
        "source" => (0.0, if a["event_id"].is_null() { "assess" } else { "live" }.into()),
        "typology" => (0.0, alert_typology(a)),
        "entity" => (0.0, format!("{}:{}", s(&p["to_bank"]), s(&p["to_account"]))),
        "txn" => (0.0, a["event_id"].as_str().or(a["alert_id"].as_str()).unwrap_or("").into()),
        _ => (0.0, s(&p["timestamp"])),
    }
}

/// Alerts awaiting or after human review, newest first (without `sort`: in arrival order). Each carries `demo`. The answer is one page,
/// `{alerts, total, all, offset, limit, next, sort, order, assignees, demo}` (`next`: the offset of the next page, or null): `q` searches the alert id, accounts, event
/// id, typology, assignee, case id and decision; `band`, `state`, `priority` (or `none`), `assigned_to` (or
/// `unassigned`), `demo` (true / false) filter; `sort` is one of ALERT_SORTS, `order` asc or desc; `limit` 1 to PAGE_MAX
/// (default PAGE_MAX) and `offset` page.
async fn v2_alerts(State(app): State<AppRef>, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    require_reader(&h)?;
    let limit = int_query(&q.get("limit").cloned(), "limit", PAGE_MAX)?.clamp(1, PAGE_MAX) as usize;
    let offset = int_query(&q.get("offset").cloned(), "offset", 0)?.max(0) as usize;
    let arrival = !q.contains_key("sort"); // no sort: the desk's arrival order, newest first
    let sort = q.get("sort").map(String::as_str).unwrap_or("time").to_string();
    let order = q.get("order").map(String::as_str).unwrap_or(if matches!(sort.as_str(), "time" | "score" | "priority") { "desc" } else { "asc" }).to_string();
    if !ALERT_SORTS.contains(&sort.as_str()) {
        return Err(ApiError::new(422, format!("sort must be one of {}", ALERT_SORTS.join(", "))));
    }
    if order != "asc" && order != "desc" {
        return Err(ApiError::new(422, "order must be asc or desc"));
    }
    let demo_f = match q.get("demo").map(String::as_str) {
        None | Some("") => None,
        Some("true") => Some(true),
        Some("false") => Some(false),
        Some(_) => return Err(ApiError::new(422, "demo must be true or false")),
    };
    // "analyst hold": the display score's name of a hold, accepted before
    for (k, allowed) in [("band", &["allow", "verify", "hold", "block", "analyst hold"][..]), ("state", &workflow::ALERT_STATES), ("priority", &PRIORITY_FILTERS)] {
        if q.get(k).is_some_and(|v| !v.is_empty() && !allowed.contains(&v.as_str())) {
            return Err(ApiError::new(422, format!("{k} must be one of {}", allowed.join(", "))));
        }
    }
    let text = q.get("q").map(|x| x.trim().to_lowercase()).unwrap_or_default();
    if text.chars().count() > 200 {
        return Err(ApiError::new(422, "q: at most 200 characters"));
    }
    blocking_read(move || {
        let st = q.get("status");
        let st_ok = |a: &Value| st.map(|st| a["status"] == st.as_str()).unwrap_or(true);
        let select_page = |rows: Vec<(Arc<Value>, bool)>| {
            let al: Vec<_> = rows.into_iter().filter(|r| st_ok(&r.0)).collect();
            let all = al.len();
            let mut assignees: Vec<&str> = al.iter().filter_map(|a| a.0["workflow"]["assignee"].as_str()).collect();
            assignees.sort();
            assignees.dedup();
            let assignees = json!(assignees);
            let f = |k: &str| q.get(k).filter(|x| !x.is_empty()).map(String::as_str);
            let wf = |a: &Value, k: &str| a["workflow"][k].as_str().unwrap_or("").to_string();
            let hay = |a: &Value| {
                let p = &a["payment"];
                [a["alert_id"].as_str().unwrap_or("").into(), format!("{}:{}", p["from_bank"].as_str().unwrap_or(""), p["from_account"].as_str().unwrap_or("")),
                 format!("{}:{}", p["to_bank"].as_str().unwrap_or(""), p["to_account"].as_str().unwrap_or("")), a["event_id"].as_str().unwrap_or("").into(),
                 alert_typology(a), wf(a, "assignee"), a["case_id"].as_str().unwrap_or("").into(), a["shown_decision"].as_str().unwrap_or("").into()].join(" ").to_lowercase()
            };
            let hits = al.into_iter().filter(|(a, _)| {
                (text.is_empty() || hay(a).contains(&text))
                    && f("band").is_none_or(|b| alert_band(a) == b || (b == "analyst hold" && a["assessed"]["risk_score"]["band"] == b))
                    && f("state").is_none_or(|x| wf(a, "state") == x || (x == "new" && wf(a, "state").is_empty()))
                    && f("priority").is_none_or(|x| if x == "none" { wf(a, "priority").is_empty() } else { wf(a, "priority") == x })
                    && f("assigned_to").is_none_or(|x| if x == "unassigned" { wf(a, "assignee").is_empty() } else { wf(a, "assignee") == x })
                    && demo_f.is_none_or(|d| alert_is_demo(a) == d)
            });
            // stable sort, each key computed once; ties keep the newest-first order of the desk
            let mut hits: Vec<((f64, String), (Arc<Value>, bool))> = hits.map(|h| (if arrival { (0.0, String::new()) } else { alert_key(&h.0, &sort) }, h)).collect();
            if arrival && order == "asc" {
                hits.reverse();
            }
            hits.sort_by(|(a, _), (b, _)| {
                let o = a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.1.cmp(&b.1));
                if order == "desc" { o.reverse() } else { o }
            });
            let total = hits.len();
            let demo_n = hits.iter().filter(|h| alert_is_demo(&h.1 .0)).count();
            let page = hits.into_iter().skip(offset).take(limit).map(|h| h.1).collect::<Vec<_>>();
            (page, total, all, assignees, demo_n)
        };
        // Filter and sort on the index first, then hydrate just the selected alerts.
        let (rows, total, all, assignees, demo_n) = select_page(live::alert_rows(&app)?);
        let (mut page, total, all, assignees, demo_n) = match live::full_alerts(&app, rows)? {
            Some(page) => (page, total, all, assignees, demo_n),
            None => {
                // Hydration found a mismatch. Recompute both the page and its metadata from one full snapshot.
                let (page, total, all, assignees, demo_n) = select_page(live::authoritative_alert_rows(&app)?);
                let page = page.into_iter().map(|(a, _)| Arc::unwrap_or_clone(a)).collect();
                (page, total, all, assignees, demo_n)
            }
        };
        for a in &mut page {
            a["demo"] = json!(alert_is_demo(a));
        }
        let next = (offset + limit < total).then_some(offset + limit);
        ok(json!({"alerts": page, "total": total, "all": all, "offset": offset, "limit": limit, "next": next, "sort": (!arrival).then_some(sort), "order": order,
                  "assignees": assignees, "demo": demo_n}))
    }).await
}

/// Who the presented X-Analyst-Key belongs to (analyst id and role), so the website can disable what the role or the
/// four-eyes rule would refuse. 401 without a known key. The key itself is never returned.
async fn v2_whoami(h: HeaderMap) -> ApiResult {
    let who = analyst_for(header(&h, "x-analyst-key").as_deref()).ok_or_else(|| ApiError::new(401, "missing or unknown X-Analyst-Key"))?;
    ok(json!({"analyst": who.analyst, "role": who.role, "demo_mode": KEYS.demo_mode}))
}

/// Alerts, evidence packs, STR drafts, cases and the audit log name accounts and suspicions (sharing an STR is tipping
/// off). With configured keys they need a valid X-Analyst-Key of any role; demo mode keeps them open for the public demo.
fn require_reader(h: &HeaderMap) -> Result<(), ApiError> {
    if KEYS.demo_mode || analyst_for(header(h, "x-analyst-key").as_deref()).is_some() {
        Ok(())
    } else {
        Err(ApiError::new(401, "missing or unknown X-Analyst-Key"))
    }
}

fn header(h: &HeaderMap, k: &str) -> Option<String> {
    h.get(k).and_then(|v| v.to_str().ok()).map(String::from)
}

/// Use up the request's `X-Nonce`: 409 when it is missing or was used in the last 10 minutes. With Redis it is taken there,
/// for every instance, and a request that cannot be checked is refused (503). It can wait for Redis, so call it on the
/// blocking pool, without the state lock.
pub(crate) fn use_nonce(app: &Shared, h: &HeaderMap) -> Result<(), ApiError> {
    let nonce = header(h, "x-nonce");
    let refused = || ApiError::new(409, "X-Nonce missing or already used");
    let store = {
        let mut s = app.state.lock().unwrap_or_else(|p| p.into_inner());
        match s.live.redis.clone() {
            Some(d) => d,
            None if s.nonces.use_nonce(nonce.as_deref()) => return Ok(()),
            None if s.nonces.full() => return Err(ApiError::new(503, "too many nonces in use; nothing was done, retry")),
            None => return Err(refused()),
        }
    };
    let nonce = nonce.filter(|n| nonce_ok(n)).ok_or_else(refused)?;
    let who = analyst_for(header(h, "x-analyst-key").as_deref()).map(|a| a.analyst).unwrap_or_default();
    if store.claim_nonce(&who, &nonce).map_err(live::store_err)? { Ok(()) } else { Err(refused()) }
}

/// [`use_nonce`] for an async handler.
pub(crate) async fn use_nonce_async(app: &AppRef, h: &HeaderMap) -> Result<(), ApiError> {
    let (app, h) = (app.clone(), h.clone());
    blocking(move || use_nonce(&app, &h)).await
}

pub(crate) fn review_err(e: ReviewError) -> ApiError {
    match e {
        ReviewError::NotFound => ApiError::new(404, "unknown alert"),
        ReviewError::Invalid(m) => ApiError::new(400, m),
    }
}

/// Analyst action. Needs X-Analyst-Key (who you are) and a fresh X-Nonce (no replays). Two different analysts must
/// approve a block; the block then publishes the payee to the consortium mule registry (hashed).
async fn v2_review(State(app): State<AppRef>, Path(alert_id): Path<String>, h: HeaderMap, b: Bytes) -> ApiResult {
    let (action, note, expected) = parse_obj(&b, |o, e| {
        let action = o.req_str(e, "action");
        let note = o.str_or(e, "note", "");
        o.check_len(e, "note", &note, None, Some(500));
        let _ = o.opt_str(e, "analyst");
        // TODO(S-01): require expected_version; while it is optional a client that omits it is still last-write-wins
        let expected = o.get("expected_version").map(|_| o.req_int(e, "expected_version"));
        if let Some(v) = expected {
            o.gt(e, "expected_version", v as f64, -1.0);
        }
        (action, note, expected.map(|v| v.max(0) as usize))
    })?;
    blocking(move || {
        let who = analyst_for(header(&h, "x-analyst-key").as_deref()).ok_or_else(|| ApiError::new(401, "missing or unknown X-Analyst-Key"))?;
        if !allowed(&who.role, &action) {
            return Err(ApiError::new(403, format!("role {} cannot {}", who.role, validate::clip(&action, 64))));
        }
        use_nonce(&app, &h)?;
        // the block reaches other banks only once it stands: publish after the compare-and-set, never inside `act`
        let ((alert, publish), stored) = live::act_on_alert_stored(&app, &alert_id, expected, |s| {
            let a = s.desk.act(&alert_id, &who.analyst, &action, &note).map_err(review_err)?;
            let unpublished = a.get("published").map(|p| p.is_null() || p == &json!(false) || p == &json!(0)).unwrap_or(true);
            let p = &a["payment"];
            let ident = (a["status"] == "blocked" && unpublished)
                .then(|| format!("{}:{}", p["to_bank"].as_str().unwrap_or(""), p["to_account"].as_str().unwrap_or("")));
            Ok((a, ident))
        })?;
        // as stored: in Redis mode the new action's id is added after `act`
        let alert = stored.unwrap_or(alert);
        let Some(ident) = publish else { return ok(alert) };
        let pack = live::evidence(&app, &alert_id)?;
        let pack_hash = pack.as_ref().and_then(|e| e["pack_hash"].as_str());
        let res = app.state.lock().unwrap_or_else(|p| p.into_inner())
            .consortium.publish(THIS_BANK, "mule_account", &ident, "block approved by two analysts", pack_hash);
        // record the outcome on the alert; the block is final, so only a concurrent triage can make this write-back lose
        let mut tries = 0;
        loop {
            tries += 1;
            let r = live::act_on_alert_stored(&app, &alert_id, None, |s| {
                // the block stands even when the ledger refuses the entry (e.g. full); the alert records why it was not shared
                match &res {
                    Ok(e) => {
                        s.desk.set_field(&alert_id, "published", e["seq"].clone());
                        s.desk.system_event(&alert_id, "consortium_published", "system", &format!("ledger entry {}", e["seq"]), false).map_err(review_err)?;
                    }
                    Err(m) => {
                        s.desk.set_field(&alert_id, "published", json!(false));
                        s.desk.set_field(&alert_id, "publish_error", json!(m));
                        s.desk.system_event(&alert_id, "consortium_publish_failed", "system", m, false).map_err(review_err)?;
                    }
                }
                Ok(s.desk.alerts[&alert_id].clone())
            });
            match r {
                Err(e) if tries < 3 && e.detail["code"] == live::STALE_ALERT_VERSION => continue,
                // the block stands and went out: a 409 would tell the client to decide again, so say only the record is missing
                Err(_) => {
                    let mut a = alert;
                    a["published"] = res.map(|e| e["seq"].clone()).unwrap_or(json!(false));
                    a["warning"] = json!("published_record_not_saved");
                    return ok(a);
                }
                Ok((a, stored)) => return ok(stored.unwrap_or(a)),
            }
        }
    }).await
}

async fn v2_evidence(State(app): State<AppRef>, h: HeaderMap, Path(alert_id): Path<String>) -> ApiResult {
    require_reader(&h)?;
    blocking(move || {
        let mut pack = live::evidence(&app, &alert_id)?.ok_or_else(|| ApiError::new(404, "unknown alert"))?;
        let s = app.state.lock().unwrap_or_else(|p| p.into_inner());
        pack["signature"] = s.signer.sign(&json!({"pack_hash": pack["pack_hash"], "alert_id": alert_id}));
        ok(pack)
    }).await
}

/// STR draft built from the evidence pack (template, not a language model). For analyst review; never filed automatically.
async fn v2_str(State(app): State<AppRef>, h: HeaderMap, Path(alert_id): Path<String>) -> ApiResult {
    require_reader(&h)?;
    blocking(move || {
        let pack = live::evidence(&app, &alert_id)?.ok_or_else(|| ApiError::new(404, "unknown alert"))?;
        let camps = campaigns(&app);
        let camp = camps.iter().find(|c| c["alerts"].as_array().map(|a| a.iter().any(|x| x == alert_id.as_str())).unwrap_or(false));
        ok(rusetect::str_report::draft(&pack, camp, rusetect::str_report::DEFAULT_ENTITY))
    }).await
}

/// Alerts linked into scam campaigns by shared payee, payee identifiers in messages, or near identical scripts.
async fn v2_campaigns(State(app): State<AppRef>) -> ApiResult {
    blocking(move || ok(Value::Array(campaigns(&app)))).await
}

/// The campaigns of this instance's newest alerts, built without the state lock: comparing the messages takes long.
/// One build at a time, so that requests at once do not multiply its memory. Never call it with the state locked.
pub(crate) fn campaigns(app: &Shared) -> Vec<Value> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let alerts: Vec<Arc<Value>> = app.state.lock().unwrap_or_else(|p| p.into_inner()).desk.alerts.shared().cloned().collect();
    rusetect::campaigns::build_recent_values(alerts.iter().map(|a| &**a))
}

/// A customer path may change an alert's status only from `allowed`; otherwise an analyst decision stands (409).
fn customer_may_act(alert: &Value, allowed: &[&str]) -> Result<(), ApiError> {
    if alert["status"].as_str().is_some_and(|st| allowed.contains(&st)) {
        return Ok(());
    }
    Err(ApiError::new(409, "an analyst has acted on this alert; the customer cannot change it"))
}

/// The customer's answer on the pause screen.
async fn v2_customer(State(app): State<AppRef>, Path(alert_id): Path<String>, b: Bytes) -> ApiResult {
    let answer = parse_obj(&b, |o, e| o.req_str(e, "answer"))?;
    with_state(app, move |s| {
        let alert = s.desk.alerts.get(&alert_id).ok_or_else(|| ApiError::new(404, "unknown alert"))?;
        if answer != "stop" && answer != "continue" {
            return Err(ApiError::new(400, "answer must be stop or continue"));
        }
        // the pause screen answers an alert no analyst has acted on; a hold, block, release or verification stands
        customer_may_act(alert, &["open", "cooling_off", "stopped_by_customer"])?;
        let status = if answer == "stop" { "stopped_by_customer" } else { "cooling_off" };
        ok(s.desk.system_event(&alert_id, status, "customer", &format!("pause screen answer: {answer}"), true).map_err(review_err)?)
    }).await
}

/// Customer recovery: a re-verified customer goes back to an analyst for release.
async fn v2_reverify(State(app): State<AppRef>, Path(alert_id): Path<String>, b: Bytes) -> ApiResult {
    let method = parse_obj(&b, |o, e| o.str_or(e, "method", "video_kyc"))?;
    with_state(app, move |s| {
        let alert = s.desk.alerts.get(&alert_id).ok_or_else(|| ApiError::new(404, "unknown alert"))?;
        // re-verification answers the pause screen or an analyst's "verify" request; a hold, block or release stands
        customer_may_act(alert, &["open", "cooling_off", "stopped_by_customer", "customer_verification"])?;
        ok(s.desk.system_event(&alert_id, "customer_reverified", "customer", &format!("re-verified by {method}"), true).map_err(review_err)?)
    }).await
}

/// Run before the OTP is sent: unenrolled device plus a recent SIM swap means no OTP and re-verification.
async fn v2_identity(b: Bytes) -> ApiResult {
    let si = parse_obj(&b, SessionIn::parse)?;
    let res = identity_check(&si.to_signals());
    let mut out = res.as_object().cloned().unwrap_or_default();
    out.insert("intervention".into(), plan("Approve", &[], Some(&res), None));
    ok(Value::Object(out))
}

/// Account-takeover check for a login or payment: allow, challenge (and which one) or block, with reasons in
/// English and Hindi and exact tree-SHAP signals. Body: user_id, ts (epoch seconds) and optional device, network,
/// behaviour and transaction objects; see crates/rusetect/src/account_takeover.rs.
async fn v2_authenticate(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let req: Value = serde_json::from_slice(&b).map_err(|_| ApiError::new(422, "body must be a JSON object"))?;
    check_auth_request(&req)?;
    let o = req.as_object().unwrap();
    let id = o.get("request_id").and_then(|v| v.as_str()).filter(|r| !r.is_empty() && r.len() <= 64).map(String::from)
        .unwrap_or_else(|| (0..16).map(|_| format!("{:x}", rand::random::<u8>() % 16)).collect());
    with_state(app, move |s| {
        let mut req = req;
        // payee intelligence from RuseTect: a payee other banks flagged as a mule on the consortium ledger gets the
        // risk the account-takeover check gives a held mule account (0.9), unless the caller already sent a payee risk
        let mut flagged_by = Value::Null;
        if let Some(tx) = req.get_mut("transaction").and_then(|t| t.as_object_mut()) {
            if tx.get("payee_risk").is_none_or(|v| v.is_null()) {
                if let Some(pid) = tx.get("payee_id").and_then(|v| v.as_str()).filter(|p| !p.is_empty()) {
                    let c = s.consortium.check("mule_account", pid);
                    if c["flagged"] == true {
                        tx.insert("payee_risk".into(), json!(0.9));
                        flagged_by = c["banks"].clone();
                    }
                }
            }
        }
        let a = s.auth.as_mut().ok_or_else(|| ApiError::new(503, "authentication model not loaded"))?;
        let mut out = a.authenticate(&req, id);
        out["payee_flagged_by_consortium"] = flagged_by;
        ok(out)
    }).await
}

/// An account-takeover check request: user_id, ts (epoch seconds) and optional device, network, behaviour and transaction objects.
fn check_auth_request(req: &Value) -> Result<(), ApiError> {
    let o = req.as_object().ok_or_else(|| ApiError::new(422, "body must be a JSON object"))?;
    if !o.get("user_id").and_then(|v| v.as_str()).is_some_and(|u| !u.is_empty() && u.chars().count() <= 128) {
        return Err(ApiError::new(422, "user_id: a string of 1 to 128 characters is required"));
    }
    if !o.get("ts").and_then(|v| v.as_f64()).is_some_and(|t| t.is_finite() && t > 0.0 && t < 4.0e9) {
        return Err(ApiError::new(422, "ts: epoch seconds are required"));
    }
    for k in ["device", "network", "behaviour", "transaction"] {
        if o.get(k).is_some_and(|v| !v.is_object() && !v.is_null()) {
            return Err(ApiError::new(422, format!("{k}: must be an object")));
        }
        if o.get(k).is_some_and(has_long_str) {
            return Err(ApiError::new(422, format!("{k}: strings must be at most 512 characters")));
        }
    }
    Ok(())
}

/// Any string (at any depth) over 512 characters: the authenticator keeps device and payee ids per account.
fn has_long_str(v: &Value) -> bool {
    match v {
        Value::String(s) => s.chars().count() > 512,
        Value::Array(a) => a.iter().any(has_long_str),
        Value::Object(m) => m.values().any(has_long_str),
        _ => false,
    }
}

/// The outcome of the challenge a decision asked for: passed -> allow (a passkey or bank call-back also trusts the
/// device); failed -> block, and the account's next attempts are blocked for 30 minutes.
async fn v2_challenge_verify(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (id, passed) = parse_obj(&b, |o, e| (o.req_str(e, "decision_id"), o.bool_or(e, "passed", false)))?;
    with_state(app, move |s| {
        let a = s.auth.as_mut().ok_or_else(|| ApiError::new(503, "authentication model not loaded"))?;
        a.verify_challenge(&id, passed).map(ok).unwrap_or_else(|| Err(ApiError::new(404, "no pending challenge with this decision_id")))
    }).await
}

async fn v2_duress_register(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (account, normal, duress, contacts) = parse_obj(&b, |o, e| {
        (o.req_str(e, "account"), o.req_str(e, "normal_pin"), o.req_str(e, "duress_pin"), o.str_list(e, "trusted_contacts"))
    })?;
    // PBKDF2 runs outside the shared lock, so PIN routes cannot stall every other request
    let u = tokio::task::spawn_blocking(move || rusetect::intervention::DuressVault::prepare(&normal, &duress, &contacts)).await
        .map_err(|e| ApiError::new(500, format!("internal error: {e}")))?.map_err(|m| ApiError::new(400, m))?;
    with_state(app, move |s| s.duress.insert(&account, u).map(|v| PyJson(StatusCode::OK, v)).map_err(|m| ApiError::new(409, m))).await
}

/// Confirm a payment with a PIN. The duress PIN shows success to the customer but holds the money and alerts trusted
/// contacts and the fraud desk. The response says what the customer sees and what really happened.
async fn v2_confirm(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (account, pin, alert_id) = parse_obj(&b, |o, e| (o.req_str(e, "account"), o.req_str(e, "pin"), o.opt_str(e, "alert_id")))?;
    let acct = account.clone();
    let salt = with_state(app.clone(), move |s| ok(json!(s.duress.salt(&acct).map(|b| b.to_vec())))).await?;
    let h = match serde_json::from_value::<Option<Vec<u8>>>(salt.1.clone()).ok().flatten() {
        Some(salt) => Some(tokio::task::spawn_blocking(move || rusetect::intervention::pin_hash(&pin, &salt)).await
            .map_err(|e| ApiError::new(500, format!("internal error: {e}")))?),
        None => None,
    };
    with_state(app, move |s| {
        let r = match h {
            Some(h) => s.duress.confirm_hashed(&account, &h),
            None => json!({"result": "not_registered"}),
        };
        let mut r = r;
        if r["result"] == "duress" {
            if let Some(aid) = alert_id.filter(|a| !a.is_empty() && s.desk.alerts.contains_key(a)) {
                // a duress hold escalates from any status, but never undoes a final block or release; the event is still recorded
                let final_ = matches!(s.desk.alerts[&aid]["status"].as_str(), Some("blocked" | "released"));
                let _ = s.desk.system_event(&aid, "duress_hold", "customer", "duress PIN used: funds held, trusted contacts alerted", !final_);
                if final_ {
                    r["alert_status_unchanged"] = json!(true);
                }
            }
        }
        ok(r)
    }).await
}

fn digraphs_of(m: &Map<String, Value>) -> Result<IndexMap<String, f64>, ApiError> {
    m.iter().map(|(k, v)| {
        rusetect::pyfmt::py_float_value(v).filter(|x| x.is_finite()).map(|x| (k.clone(), x))
            .ok_or_else(|| ApiError::validation("body", "float_parsing", &["digraphs", k], "Input should be a valid number", v, None))
    }).collect()
}

async fn v2_behaviour_enrol(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (account, dg) = parse_obj(&b, |o, e| (o.req_str(e, "account"), o.req_dict(e, "digraphs")))?;
    let dg = digraphs_of(&dg)?;
    with_state(app, move |s| {
        if s.profiles.len() >= MAX_PROFILES && !s.profiles.contains_key(&account) {
            return Err(ApiError::new(503, "typing profiles are full"));
        }
        let prof = s.profiles.entry(account.clone()).or_default();
        prof.enrol(dg);
        ok(json!({"account": account, "sessions": prof.sessions.len(), "ready": prof.ready()}))
    }).await
}

/// Typing rhythm check (verifier trained and tested on real keystrokes); use the result as SessionIn.typing_anomaly.
async fn v2_behaviour_check(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (account, dg) = parse_obj(&b, |o, e| (o.req_str(e, "account"), o.req_dict(e, "digraphs")))?;
    let dg = digraphs_of(&dg)?;
    with_state(app, move |s| {
        ok(match s.profiles.get(&account) {
            Some(p) => p.check(&dg, s.verifier.as_ref()),
            None => json!({"ready": false, "score": null, "anomaly": false}),
        })
    }).await
}

/// Signed, hash chained cross bank ledger; identifiers are HMAC tokens.
async fn v2_consortium(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| {
        let members: Map<String, Value> = s.consortium.banks.iter().map(|(b, k)| (b.clone(), json!(k.public_b64))).collect();
        ok(json!({"members": members, "entries": s.consortium.ledger, "valid": s.consortium.verify(), "merkle_root": s.consortium.merkle_root()}))
    }).await
}

async fn v2_consortium_check(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (registry, identifier) = parse_obj(&b, |o, e| (o.str_or(e, "registry", "mule_account"), o.req_str(e, "identifier")))?;
    with_state(app, move |s| ok(s.consortium.check(&registry, &identifier))).await
}

/// Demo: a member bank publishes a flag (needs an analyst key).
async fn v2_consortium_publish(State(app): State<AppRef>, h: HeaderMap, b: Bytes) -> ApiResult {
    let (bank, registry, identifier, reason) = parse_obj(&b, |o, e| {
        (o.str_or(e, "bank", "BANK-B"), o.str_or(e, "registry", "mule_account"), o.req_str(e, "identifier"), o.str_or(e, "reason", "confirmed mule"))
    })?;
    let key = header(&h, "x-analyst-key");
    with_state(app, move |s| {
        let who = analyst_for(key.as_deref()).ok_or_else(|| ApiError::new(401, "missing or unknown X-Analyst-Key"))?;
        if !matches!(who.role.as_str(), "analyst" | "supervisor") {
            return Err(ApiError::new(403, "publishing to the consortium needs an analyst or supervisor key"));
        }
        // a real deployment signs only as itself; the demo lets the visitor play the other member banks
        let bank = if KEYS.demo_mode { bank } else { THIS_BANK.to_string() };
        if !s.consortium.banks.contains_key(&bank) {
            return Err(ApiError::new(400, "unknown member bank"));
        }
        s.consortium.publish(&bank, &registry, &identifier, &reason, None).map(|v| PyJson(StatusCode::OK, v)).map_err(|m| ApiError::new(400, m))
    }).await
}

async fn v2_public_key(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| ok(json!({"alg": "Ed25519", "key_id": s.signer.key_id, "public_key_b64": s.signer.public_b64, "ephemeral": s.signer.ephemeral}))).await
}

async fn v2_verify(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (fields, sig) = parse_obj(&b, |o, e| (o.req_dict(e, "signed_fields"), o.req_str(e, "signature")))?;
    with_state(app, move |s| ok(json!({"valid": s.signer.check(&Value::Object(fields), &sig)}))).await
}

/// Demo keys (only when RUSETECT_ANALYST_KEYS is not set).
async fn v2_demo_analysts() -> ApiResult {
    if !KEYS.demo_mode {
        return ok(json!([]));
    }
    ok(Value::Array(KEYS.keys.iter().map(|(k, a)| json!({"key": k, "analyst": a.analyst, "role": a.role})).collect()))
}

/// A JSON file under the repository root. A failure is logged with the path; the caller gets only the file name, so a
/// 500 never shows where the server is installed.
fn read_json(path: PathBuf) -> Result<Value, ApiError> {
    let fail = |e: String| {
        eprintln!("{NAME} read {}: {e}", path.display());
        ApiError::new(500, format!("{} unavailable", path.file_name().map(|f| f.to_string_lossy()).unwrap_or_default()))
    };
    let t = std::fs::read_to_string(&path).map_err(|e| fail(e.to_string()))?;
    serde_json::from_str(&t).map_err(|e| fail(e.to_string()))
}

/// The fictional mule replay fixture used by the investigator demo.
async fn v2_fixture_mule(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| ok(read_json(s.root.join("fixtures/mule_replay.json"))?)).await
}

/// The newest `limit` audit entries (1 to PAGE_MAX, default PAGE_MAX) before place `before`, oldest first, with `next`
/// (the `before` of the page that precedes this one, or null at the first entry) and `total`: with Redis over every
/// server process (audit.rs), else and in the demo this process's log, where an entry's place is its seq.
/// `chain_valid`: `chain_checked` entries hold (true), one does not (false), or there are entries left to check (null).
async fn v2_audit(State(app): State<AppRef>, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    require_reader(&h)?;
    let limit = int_query(&q.get("limit").cloned(), "limit", PAGE_MAX)?.clamp(1, PAGE_MAX) as usize;
    let before = int_query(&q.get("before").cloned(), "before", i64::MAX)?;
    blocking(move || ok(audit::page(&app, limit, before.max(1) as u64)?)).await
}

/// L-1 lure detector. Scores the text, explains which scam workflow and tactics it matches, and applies the
/// alert-fatigue policy. Entities in risky messages join a payee watchlist.
async fn v2_message(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (text, channel, ts, bank, account) = parse_obj(&b, |o, e| {
        let text = o.req_str(e, "text");
        if o.get("text").map(|v| v.is_string()).unwrap_or(false) {
            o.check_len(e, "text", &text, Some(1), Some(5000));
        }
        (text, o.str_or(e, "channel", "sms"), o.opt_str(e, "timestamp"), o.opt_str(e, "bank"), o.opt_str(e, "account"))
    })?;
    let tmin = match &ts {
        Some(t) => rusetect::pyfmt::parse_minutes(&t.replace('/', "-")).ok_or_else(|| bad_timestamp("timestamp", t))?,
        None => chrono::Utc::now().timestamp().div_euclid(60),
    };
    with_state(app, move |s| {
        let model = s.messages.as_ref().ok_or_else(|| ApiError::new(503, "Message model not loaded"))?;
        let mut res = model.score(&text);
        let acct = account.filter(|a| !a.is_empty()).map(|a| format!("{}:{}", bank.as_deref().unwrap_or("None"), a));
        res["alert"] = s.lures.record_message(acct.as_deref(), tmin, &res);
        res["channel"] = json!(channel);
        res["message_id"] = json!(log_message(s, &text, &res));
        ok(res)
    }).await
}

/// Scored messages kept for the message history, newest last. Bounded and in memory: with Redis each instance keeps
/// its own log and a restart empties it (a shared log would need a Redis list, like the live feed).
pub const MSG_LOG_MAX: usize = 200;

/// Store a redacted copy of a scored message: identifiers become [PHONE], [UPI] and the like (context_rules::redact),
/// entities are kept as counts only.
fn log_message(s: &mut AppState, text: &str, res: &Value) -> String {
    s.msg_seq += 1;
    let id = format!("M{:06}", s.msg_seq);
    let labels = |k: &str| res[k].as_array().into_iter().flatten().map(|x| x["label"].clone()).collect::<Vec<_>>();
    let phrases: Vec<String> = res["key_phrases"].as_array().into_iter().flatten().filter_map(|p| p.as_str()).map(|p| ctx::redact(p).0).collect();
    let ents: Map<String, Value> = res["entities"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), json!(v.as_array().map_or(0, |a| a.len())))).collect();
    if s.msg_log.len() >= MSG_LOG_MAX {
        s.msg_log.pop_front();
    }
    s.msg_log.push_back(json!({"message_id": id, "at": rusetect::pyfmt::utc_now_z(), "channel": res["channel"], "text": ctx::redact(text).0,
        "band": res["band"], "risk": res["risk"], "model_risk": res["model_risk"], "workflow": res["workflow"]["label"],
        "tactics": labels("tactics"), "hard_signals": labels("hard_signals"), "key_phrases": phrases, "entity_counts": ents,
        "notified": res["alert"]["notify"], "alert_reason": res["alert"]["reason"]}));
    id
}

/// GET /api/v2/messages?q=&band=&limit=: the message history, newest first, with the model that scored it.
async fn v2_messages(State(app): State<AppRef>, h: HeaderMap, Query(q): Query<HashMap<String, String>>) -> ApiResult {
    require_reader(&h)?;
    let limit = int_query(&q.get("limit").cloned(), "limit", 50)?.clamp(1, MSG_LOG_MAX as i64) as usize;
    let band = q.get("band").filter(|b| !b.is_empty()).cloned();
    if let Some(b) = &band {
        if !["safe", "caution", "high"].contains(&b.as_str()) {
            return Err(ApiError::new(422, "band: one of safe, caution, high"));
        }
    }
    let needle = q.get("q").map(|x| x.trim().to_lowercase()).filter(|x| !x.is_empty());
    with_state(app, move |s| {
        let hits: Vec<&Value> = s.msg_log.iter().rev()
            .filter(|m| band.as_ref().is_none_or(|b| m["band"] == b.as_str()))
            .filter(|m| needle.as_ref().is_none_or(|n| m["text"].as_str().unwrap_or("").to_lowercase().contains(n.as_str())))
            .collect();
        let model = s.messages.as_ref().map(|m| json!({"meta": m.meta, "thresholds": {"caution": m.thr_caution, "high": m.thr_high}}));
        ok(json!({"total": hits.len(), "stored": s.msg_log.len(), "capacity": MSG_LOG_MAX, "model": model,
                  "scope": if s.live.configured() { "this instance's memory only (Redis mode: not shared, emptied on restart)" } else { "this server's memory (emptied on restart)" },
                  "messages": hits.into_iter().take(limit).collect::<Vec<_>>()}))
    }).await
}

/// A required name: 1 to 300 characters once trimmed (the length is checked only when the field is a string).
fn req_name(o: &Obj, e: &mut Errors, k: &str) -> String {
    let v = o.req_str(e, k);
    if o.get(k).is_some_and(|v| v.is_string()) {
        o.check_len(e, k, v.trim(), Some(1), Some(300));
    }
    v
}

/// Watchlist name screening: the five closest list entries and whether the best reaches the fitted threshold.
async fn v2_sanctions(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (name, kind) = parse_obj(&b, |o, e| {
        let name = req_name(o, e, "name");
        let kind = o.opt_str(e, "type");
        if let Some(k) = &kind {
            o.one_of(e, "type", k, &["individual", "entity"]);
        }
        (name, kind)
    })?;
    if rusetect::sanctions::normalise(&name).is_empty() {
        return Err(ApiError::new(422, "name: needs at least one letter or digit besides honorifics"));
    }
    with_state(app, move |s| {
        let (list, t) = s.sanctions.as_ref().ok_or_else(|| ApiError::new(503, "Sanctions list not loaded"))?;
        let m = list.screen(&name, kind.as_deref(), 5);
        let hit = m.first().is_some_and(|(_, sc)| *sc >= *t);
        let matches: Vec<Value> = m.iter().map(|(e, sc)| json!({"name": e.name, "list_id": e.id, "program": e.program,
            "score": (sc * 1e4).round() / 1e4})).collect();
        ok(json!({"matches": matches, "hit": hit, "threshold": t}))
    }).await
}

/// Payee name check (confirmation of payee): the name the payer typed against the account holder name.
async fn v2_payee_check(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let (entered, account, kind) = parse_obj(&b, |o, e| {
        let (entered, account) = (req_name(o, e, "entered_name"), req_name(o, e, "account_name"));
        let kind = o.opt_str(e, "account_type");
        if let Some(k) = &kind {
            o.one_of(e, "account_type", k, &["individual", "business"]);
        }
        (entered, account, kind)
    })?;
    for (k, v) in [("entered_name", &entered), ("account_name", &account)] {
        if rusetect::sanctions::normalise(v).is_empty() {
            return Err(ApiError::new(422, format!("{k}: needs at least one letter or digit besides honorifics")));
        }
    }
    with_state(app, move |s| {
        let (t_hi, t_lo, v2) = s.payee.ok_or_else(|| ApiError::new(503, "Payee check thresholds not loaded"))?;
        let r = rusetect::payee::check(&entered, &account, kind.as_deref(), t_hi, t_lo, v2);
        let mut out = json!({"verdict": r.verdict, "score": r.score, "reason": r.reason});
        if let Some(n) = r.suggested_name {
            out["suggested_name"] = json!(n);
        }
        ok(out)
    }).await
}

/// How many messages were scored, pushed, or suppressed (and why); how many payments a lure escalated.
async fn v2_alert_summary(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| ok(s.lures.summary())).await
}

async fn v2_message_model(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| {
        let p = s.root.join("results/message_model_eval.json");
        if p.exists() { ok(read_json(p)?) } else { ok(json!({})) }
    }).await
}

/// The payments of a batch in time order. The body and what was parsed from it are gone when this returns.
fn batch_payments(b: Bytes) -> Result<Vec<Payment>, ApiError> {
    let v = body_json(&b)?;
    let mut e = Errors::default();
    let Some(arr) = v.as_array() else {
        e.push("list_type", &[], "Input should be a valid list", &v);
        return Err(ApiError::invalid(e));
    };
    if arr.len() > 20000 {
        return Err(ApiError::new(413, "Batch too large (max 20000)"));
    }
    let items: Vec<PaymentIn> = arr.iter().enumerate().filter_map(|(i, x)| Obj::new(x, vec![i.to_string()], &mut e).map(|o| PaymentIn::parse(&o, &mut e))).collect();
    if !e.is_empty() {
        return Err(ApiError::invalid(e));
    }
    // in time order by the parsed minute (sorting the raw strings misorders mixed separators or unpadded months)
    let mut pays: Vec<Payment> = items.iter().map(payment_of).collect::<Result<_, _>>()?;
    pays.sort_by_key(|p| p.tmin);
    Ok(pays)
}

/// Score up to 20,000 payments in time order. All or nothing: a batch that starts is scored to its end. Other requests
/// are answered in between ([`in_turns`]), so their payments can enter account history between two of the batch.
async fn v2_batch(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    refuse_in_demo("the batch upload")?;
    let _place = BATCHES.try_acquire_many(b.len() as u32).map_err(|_| ApiError::new(503, "too many batches are waiting; nothing was scored, retry"))?;
    let pays = batch_payments(b)?;
    blocking_with_limit(&COSTLY, move || {
        // asked now, not when the request came: a batch can wait long for its turn
        if app.store.as_ref().is_some_and(|d| !tokio::runtime::Handle::current().block_on(live::takes_writes(d))) {
            return Err(no_decision());
        }
        // all or nothing: refuse up front rather than fail half way (a retry would then count the first half twice), so
        // accounts that others add meanwhile can take the total past the cap by at most this batch's own
        if app.state.lock().unwrap_or_else(|p| p.into_inner()).need_engine()?.n_accounts() + 2 * pays.len() > *MAX_ACCOUNTS {
            return Err(ApiError::new(503, "account state is too full for this batch; reset the demo or raise RUSETECT_MAX_ACCOUNTS"));
        }
        // a result is several KB: keep only what the answer needs of each
        let (mut i, mut l1, mut l2, mut flagged) = (0, 0, 0, vec![]);
        in_turns(&app, &pays, |s, p| {
            let r = score_admitted(s, p);
            l1 += (r["layer_exit"] == "L1") as usize;
            l2 += (r["layer_exit"] == "L2") as usize;
            if r["band"] != "safe" {
                flagged.push(json!({"i": i, "risk": r["risk"], "decision": r["decision"], "case_id": r["case_id"], "reasons": r["reasons"]}));
            }
            i += 1;
        });
        flagged.sort_by(|a, b| b["risk"].as_f64().partial_cmp(&a["risk"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
        flagged.truncate(500);
        let cases = app.state.lock().unwrap_or_else(|p| p.into_inner()).need_engine()?.cases(20);
        ok(json!({"scored": pays.len(), "layer_exit": {"L1": l1, "L2": l2}, "flagged": flagged, "cases": cases}))
    }).await
}

#[derive(serde::Deserialize)]
struct LimitQ {
    limit: Option<String>,
}

pub(crate) fn int_query(v: &Option<String>, name: &str, default: i64) -> Result<i64, ApiError> {
    match v {
        None => Ok(default),
        Some(s) => s.trim().parse::<i64>().map_err(|_| {
            ApiError::validation("query", "int_parsing", &[name], "Input should be a valid integer, unable to parse string as an integer", &echo(s), None)
        }),
    }
}

async fn v2_cases(State(app): State<AppRef>, h: HeaderMap, Query(q): Query<LimitQ>) -> ApiResult {
    require_reader(&h)?;
    let limit = int_query(&q.limit, "limit", 50)?.clamp(1, 500) as usize;
    with_state(app, move |s| ok(Value::Array(s.need_engine()?.cases(limit)))).await
}

/// Account-opening application in the Feedzai BAF schema; omitted fields are treated as missing.
async fn v2_onboard(State(app): State<AppRef>, b: Bytes) -> ApiResult {
    let mut appl = parse_obj(&b, |o, e| {
        let age = o.req_int(e, "customer_age");
        let mut m = o.m.clone();
        m.insert("customer_age".into(), json!(age));
        m
    })?;
    // model_dump(): the declared field first, extra fields after, in the order sent
    let age = appl.shift_remove("customer_age").unwrap();
    let mut dumped = Map::new();
    dumped.insert("customer_age".into(), age);
    dumped.extend(appl);
    with_state(app, move |s| {
        let r = s.need_engine()?.score_application(&dumped).map_err(|e| ApiError::new(422, e.to_string()))?;
        ok(r)
    }).await
}

async fn v2_model_card(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| ok(read_json(s.root.join("service/models/benchmark_results.json"))?)).await
}

/// Drift of the last payments this instance scored against the HI-Small validation profile (rusetect::drift: PSI warn
/// 0.1, alert 0.25; band-rate ratio warn 2x, alert 3x). Per instance: with Redis every function instance has its own window.
async fn v2_drift(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| match s.drift.as_ref() {
        Some(d) => {
            let mut r = d.report();
            r["scope"] = json!(if s.live.configured() { "this instance only (Redis mode: each instance keeps its own window)" } else { "this server's memory" });
            ok(r)
        }
        None => Err(ApiError::new(503, "drift reference unavailable (service/models/drift_reference.json)")),
    }).await
}

async fn v2_stats(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |s| {
        let e = s.need_engine()?;
        ok(json!({"payments_seen": e.n_seen, "accounts_tracked": e.n_accounts(), "decisions": e.decisions, "open_cases": e.case_alerts.len()}))
    }).await
}

// ---------------------------------------------------------------- demo replay

/// All payments before the demo window from the full IBM HI-Small CSV(s), if RUSETECT_HISTORY_GLOB is set.
pub fn full_history_rows() -> anyhow::Result<Option<Vec<Payment>>> {
    let Ok(pattern) = std::env::var("RUSETECT_HISTORY_GLOB") else { return Ok(None) };
    if pattern.is_empty() {
        return Ok(None);
    }
    let mut files: Vec<PathBuf> = glob::glob(&pattern)?.filter_map(|p| p.ok()).collect();
    files.sort();
    if files.is_empty() {
        return Ok(None);
    }
    let mut rows: Vec<(i64, usize, Payment)> = Vec::new();
    for f in files {
        let fh = std::fs::File::open(&f)?;
        let reader: Box<dyn std::io::Read> = if f.extension().map(|e| e == "gz").unwrap_or(false) { Box::new(flate2::read::MultiGzDecoder::new(fh)) } else { Box::new(fh) };
        let mut rd = csv::ReaderBuilder::new().has_headers(true).from_reader(std::io::BufReader::new(reader));
        for r in rd.records() {
            let r = r?;
            let g = |i: usize| r.get(i).unwrap_or("").to_string();
            let Some(tmin) = rusetect::pyfmt::parse_minutes_slash(&g(0)) else { continue };
            let rid = rows.len();
            rows.push((tmin, rid, Payment { from_bank: g(1), from_account: g(2), to_bank: g(3), to_account: g(4),
                amount_paid: rusetect::pyfmt::py_float_str(&g(7)).unwrap_or(0.0), payment_currency: g(8), receiving_currency: g(6),
                payment_format: g(9), tmin, eid: None }));
        }
    }
    rows.sort_by_key(|r| (r.0, r.1));
    let keep = (0.8 * rows.len() as f64) as usize;
    Ok(Some(rows.into_iter().take(keep).map(|r| r.2).collect()))
}

#[derive(serde::Deserialize)]
struct WarmQ {
    warm: Option<String>,
}

/// Stable error code of the `403` the demo reset and replay routes give outside demo mode (configured analyst keys).
pub const DEMO_ROUTE_REFUSED: &str = "demo_route_refused";

/// `Err(403 demo_route_refused)` unless the server runs the public demo (no analyst keys, as `/v2/demo/analysts`
/// decides): the reset wipes the audit log and the replay scores recorded data, so with real keys no role may run them
/// (threat T-05).
fn refuse_outside_demo(route: &str) -> Result<(), ApiError> {
    if KEYS.demo_mode {
        return Ok(());
    }
    Err(ApiError { status: 403, detail: json!({"code": DEMO_ROUTE_REFUSED,
        "message": format!("{route} runs only in demo mode (no RUSETECT_ANALYST_KEYS): it would change the audit log and review state")}) })
}

/// `Err(403 demo_route_refused)` in demo mode: `/v2/demo/analysts` publishes the supervisor key there, so a
/// supervisor-only change would be open to anyone.
pub(crate) fn refuse_with_demo_keys(route: &str) -> Result<(), ApiError> {
    if !KEYS.demo_mode {
        return Ok(());
    }
    Err(ApiError { status: 403, detail: json!({"code": DEMO_ROUTE_REFUSED,
        "message": format!("{route} is refused in demo mode: the demo publishes its keys (set RUSETECT_ANALYST_KEYS)")}) })
}

/// Clear state, then ingest earlier payments as account history (features only, no scoring).
async fn demo_reset(State(app): State<AppRef>, Query(q): Query<WarmQ>) -> ApiResult {
    refuse_outside_demo("the demo reset")?;
    let warm = match &q.warm {
        None => true,
        Some(v) => validate::parse_bool_str(v).ok_or_else(|| {
            ApiError::validation("query", "bool_parsing", &["warm"], "Input should be a valid boolean, unable to interpret input", &echo(v), None)
        })?,
    };
    // a turn of its own: never in the middle of a replay
    blocking_with_limit(&COSTLY, move || {
        let s = &mut *app.state.lock().unwrap_or_else(|p| p.into_inner());
        // live events are real data: wiping the desk would leave their records pointing at missing alerts
        if s.desk.log.iter().any(|e| e["type"] == "live_decision") {
            return Err(ApiError::new(409, "live events have been ingested on this server; the demo reset is disabled so they are kept"));
        }
        s.need_engine()?.reset();
        if let Some(d) = s.drift.as_mut() {
            d.reset();
        }
        s.lures.reset();
        s.msg_log.clear();
        s.desk.reset();
        s.cases.clear();
        s.case_seq = 0;
        s.coord.reset();
        s.duress.reset();
        s.consortium.reset();
        s.profiles.clear();
        if let Some(a) = s.auth.as_mut() {
            a.state.clear();
        }
        let rows = s.demo_rows()?;
        let t = Instant::now();
        let mut source = "bundled sample";
        let hist = if warm { full_history_rows().map_err(|e| ApiError::new(500, format!("history: {e}")))? } else { None };
        let eng = s.engine.as_mut().unwrap();
        let n = match hist {
            Some(h) => {
                for p in &h {
                    eng.features(p);
                }
                source = "full IBM history";
                h.len()
            }
            None => {
                let n = if warm { DEMO_WARM.min(rows.len()) } else { 0 };
                for r in &rows[..n] {
                    if let Some(p) = Payment::from_demo_row(r) {
                        eng.features(&p);
                    }
                }
                n
            }
        };
        s.demo.ptr = DEMO_WARM;
        s.demo.warm = DEMO_WARM;
        s.demo.truth = truth0();
        s.demo.feed.clear();
        ok(json!({"history_ingested": n, "source": source, "seconds": py_round(t.elapsed().as_secs_f64(), 2), "remaining": rows.len() as i64 - DEMO_WARM as i64}))
    }).await
}

#[derive(serde::Deserialize)]
struct NQ {
    n: Option<String>,
}

/// Score the next n demo payments, letting other requests in between ([`in_turns`]). Labels are only used to report
/// accuracy, never by the model.
async fn demo_next(State(app): State<AppRef>, Query(q): Query<NQ>) -> ApiResult {
    refuse_outside_demo("the demo replay")?;
    let n = int_query(&q.n, "n", 2000)?.clamp(1, 20000) as usize;
    blocking_with_limit(&COSTLY, move || {
        let (rows, start, end) = {
            let mut s = app.state.lock().unwrap_or_else(|p| p.into_inner());
            s.need_engine()?;
            let rows = s.demo_rows()?;
            if s.demo.ptr < DEMO_WARM {
                return Err(ApiError::new(409, "Load account history first (POST /api/v2/demo/reset)"));
            }
            let start = s.demo.ptr.min(rows.len());
            let end = (start + n).min(rows.len());
            s.demo.ptr += end - start;
            (rows, start, end)
        };
        let batch = &rows[start..end];
        let mut exits: IndexMap<&str, i64> = [("L1", 0), ("L2", 0)].into_iter().collect();
        let mut bands: IndexMap<&str, i64> = [("safe", 0), ("med", 0), ("high", 0)].into_iter().collect();
        let mut lat = Vec::with_capacity(batch.len());
        let mut rng = rand::thread_rng();
        in_turns(&app, batch, |s, r| {
            let Some(p) = Payment::from_demo_row(r) else { return };
            let res = s.engine.as_mut().unwrap().score_payment(&p);
            if let Some(d) = s.drift.as_mut() {
                d.observe_demo_result(&res); // its own window: replay never enters the real one (K3)
            }
            let y = r.y == "1";
            let band = res["band"].as_str().unwrap_or("safe").to_string();
            *exits.entry(if res["layer_exit"] == "L1" { "L1" } else { "L2" }).or_insert(0) += 1;
            *bands.entry(match band.as_str() { "high" => "high", "med" => "med", _ => "safe" }).or_insert(0) += 1;
            lat.push(res["latency_ms"].as_f64().unwrap_or(0.0));
            let blocked = band == "high";
            let t = &mut s.demo.truth;
            t["pos"] += y as i64;
            t["tp"] += (blocked && y) as i64;
            t["fp"] += (blocked && !y) as i64;
            t["fn"] += (!blocked && y) as i64;
            let decision = res["decision"].as_str().unwrap_or("");
            if band != "safe" && (blocked || decision.starts_with("Hold") || rand::Rng::gen::<f64>(&mut rng) < 0.15) {
                let reasons: Vec<Value> = res["reasons"].as_array().map(|a| a.iter().take(3).cloned().collect()).unwrap_or_default();
                s.demo.feed.insert(0, json!({"ts": r.ts, "from": format!("{}·{}", r.fb, r.fa), "to": format!("{}·{}", r.tb, r.ta),
                    "amount": py_round(p.amount_paid, 2), "currency": r.cur_paid, "format": r.fmt, "risk": res["risk"], "decision": res["decision"],
                    "reasons": reasons, "case_id": res["case_id"], "truth": y}));
                s.demo.feed.truncate(60);
            }
        });
        lat.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let s = app.state.lock().unwrap_or_else(|p| p.into_inner());
        let e = s.engine.as_ref().unwrap();
        ok(json!({"scored": batch.len(), "position": s.demo.ptr as i64 - s.demo.warm as i64, "total": rows.len() as i64 - s.demo.warm as i64,
                  "done": s.demo.ptr >= rows.len(), "exits": exits, "bands": bands, "truth": s.demo.truth,
                  "latency_p50_ms": if lat.is_empty() { Value::Null } else { jf(lat[lat.len() / 2]) }, "decisions": e.decisions,
                  "feed": s.demo.feed.iter().take(25).cloned().collect::<Vec<_>>(), "cases": e.cases(8), "open_cases": e.case_alerts.len(),
                  "sim_time": batch.last().map(|r| json!(r.ts)).unwrap_or(Value::Null)}))
    }).await
}

pub fn description() -> String {
    format!("{TAGLINE}. Live path: L1 XGBoost gatekeeper, L2 XGBoost + LightGBM average, L4 ring linker; L0 LightGBM scores account applications. \
             Trained and evaluated on synthetic datasets (IBM AMLworld, Feedzai BAF).")
}

#[cfg(test)]
mod tests {
    use super::{auth_failure_line, blocking_read, blocking_with_limit, client_key, ok, read_json, HEAVY_READS};

    #[test]
    fn auth_failure_line_never_holds_the_key() {
        let key = "secret-analyst-key-0123456789";
        let line = auth_failure_line(401, "POST", "/v2/payment", "1.2.3.4", Some(key));
        assert!(!line.contains(key) && !line.contains("secret"), "{line}");
        assert!(line.contains("401 POST /v2/payment client=1.2.3.4 key_sha256="), "{line}");
        assert_eq!(line, auth_failure_line(401, "POST", "/v2/payment", "1.2.3.4", Some(key)), "same key, same fingerprint");
        assert!(auth_failure_line(401, "GET", "/v2/alerts", "?", None).ends_with("key_sha256=none"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reads_that_copy_every_alert_run_at_most_heavy_reads_at_once() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        use std::sync::Arc;
        let (now, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let calls = (0..64).map(|_| {
            let (now, most) = (now.clone(), most.clone());
            tokio::spawn(blocking_read(move || {
                most.fetch_max(now.fetch_add(1, SeqCst) + 1, SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(5));
                now.fetch_sub(1, SeqCst);
                ok(serde_json::json!({}))
            }))
        }).collect::<Vec<_>>();
        for c in calls {
            assert!(c.await.unwrap().is_ok());
        }
        let bound = std::thread::available_parallelism().map_or(2, |n| n.get()).max(2);
        assert_eq!(HEAVY_READS.available_permits(), bound);
        assert!(most.load(SeqCst) <= bound && most.load(SeqCst) >= 1, "{} at once, bound {bound}", most.load(SeqCst));
    }

    #[tokio::test]
    async fn cancelled_read_holds_its_permit_until_blocking_work_finishes() {
        use std::time::Duration;
        use tokio::sync::{oneshot, Semaphore};
        use tokio::time::timeout;

        static LIMIT: Semaphore = Semaphore::const_new(1);
        let wait = Duration::from_secs(5);
        let (started, running) = oneshot::channel();
        let (release, finish) = std::sync::mpsc::channel();
        let request = tokio::spawn(blocking_with_limit(&LIMIT, move || {
            started.send(()).unwrap();
            finish.recv().unwrap();
            ok(serde_json::json!({}))
        }));

        timeout(wait, running).await.unwrap().unwrap();
        request.abort();
        assert!(matches!(request.await, Err(e) if e.is_cancelled()));
        let slot_was_held = LIMIT.try_acquire().is_err();
        release.send(()).unwrap();
        assert!(slot_was_held);
        assert!(timeout(wait, LIMIT.acquire()).await.unwrap().is_ok());
    }

    /// Batches that wait keep their payments only, not the body, and the bodies let in are at most four of the largest.
    #[tokio::test]
    async fn waiting_batches_are_bounded_and_do_not_keep_their_body() {
        use super::{v2_batch, AppState, Shared, BATCHES, COSTLY, MAX_BODY_BYTES};
        use axum::{body::Bytes, extract::State};
        use std::{sync::Arc, time::Duration};
        struct Body(Vec<u8>, #[allow(dead_code)] Arc<()>);
        impl AsRef<[u8]> for Body {
            fn as_ref(&self) -> &[u8] {
                &self.0
            }
        }
        let (app, held) = (Arc::new(Shared::new(AppState::load())), Arc::new(()));
        let batch = |size: usize| {
            let body = Bytes::from_owner(Body(format!("[{}]", " ".repeat(size - 2)).into_bytes(), held.clone()));
            let app = app.clone();
            tokio::spawn(async move { v2_batch(State(app), body).await.map(|r| r.0).map_err(|e| e.status) })
        };
        let turn = COSTLY.acquire().await.unwrap();
        let waiting: Vec<_> = (0..4).map(|_| batch(MAX_BODY_BYTES)).collect();
        let settled = async {
            while BATCHES.available_permits() > 0 || Arc::strong_count(&held) > 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), settled).await.expect("four full batches wait, without their bodies");
        assert_eq!(batch(2).await.unwrap(), Err(503));
        drop(turn);
        for b in waiting {
            assert_eq!(b.await.unwrap(), Ok(axum::http::StatusCode::OK));
        }
        assert_eq!(batch(2).await.unwrap(), Ok(axum::http::StatusCode::OK), "room again");
    }

    /// A long job lets the others in after 5 ms: no more than five steps of a millisecond or more without a pause.
    #[test]
    fn a_long_job_lets_the_others_in_every_few_milliseconds() {
        use std::time::{Duration, Instant};
        let app = super::Shared::new(super::AppState::load());
        let (mut last, mut run, mut longest) = (Instant::now(), 0, 0);
        super::in_turns(&app, &[(); 40], |_, _| {
            run = if last.elapsed() >= super::PAUSE { 1 } else { run + 1 };
            longest = longest.max(run);
            std::thread::sleep(Duration::from_millis(1));
            last = Instant::now();
        });
        assert!(longest <= 5, "{longest} steps in one turn");
    }

    #[test]
    fn an_ipv6_client_is_counted_by_its_64() {
        let key = |a: &str| super::rate_key(a.into());
        assert_eq!(key("2001:db8:1:2::1"), "2001:db8:1:2::/64");
        assert_eq!(key("2001:db8:1:2:ffff:ffff:ffff:ffff"), key("2001:db8:1:2::1"));
        assert_ne!(key("2001:db8:1:3::1"), key("2001:db8:1:2::1"));
        assert_eq!([key("203.0.113.7"), key("::ffff:203.0.113.7"), key("?")], ["203.0.113.7", "203.0.113.7", "?"]);
    }

    #[test]
    fn error_body_is_exact_at_the_cap_and_cut_one_byte_over() {
        use super::{error_body, MAX_ERROR_BYTES};
        use serde_json::json;
        // {"detail":"<n x>"} is n + 13 bytes; {"detail":["<n x>"]} is n + 15
        let at = error_body(&json!("x".repeat(MAX_ERROR_BYTES - 13)));
        assert_eq!(at.len(), MAX_ERROR_BYTES);
        assert!(!at.contains("truncated"), "a body at the cap is unchanged");
        let over = error_body(&json!("x".repeat(MAX_ERROR_BYTES - 12)));
        let v: serde_json::Value = serde_json::from_str(&over).unwrap();
        assert!(over.len() <= MAX_ERROR_BYTES && v["truncated"] == true && v["detail"].is_string(), "{}", over.len());
        // a list of validation errors, built to land exactly on the cap, then one byte over
        let err = |pad: usize| json!({"type": "string_type", "loc": ["body", "f"], "msg": "Input should be a valid string", "input": "p".repeat(pad)});
        let body_len = |d: &serde_json::Value| serde_json::to_string(&json!({"detail": d})).unwrap().len();
        let mut list: Vec<serde_json::Value> = (0..12).map(|_| err(1_200)).collect();
        let short = MAX_ERROR_BYTES - body_len(&json!(list));
        list[11] = err(1_200 + short);
        assert_eq!(body_len(&json!(list)), MAX_ERROR_BYTES);
        let check = |body: &str, cut: bool| {
            let v: serde_json::Value = serde_json::from_str(body).unwrap();
            let d = v["detail"].as_array().unwrap();
            assert!(body.len() <= MAX_ERROR_BYTES, "{}", body.len());
            for e in d {
                let keys: Vec<&str> = e.as_object().expect("every item is an error object").keys().map(|k| k.as_str()).collect();
                assert_eq!(keys, ["type", "loc", "msg", "input"], "{e}");
            }
            assert_eq!(v["truncated"] == true, cut);
            assert_eq!(d.last().unwrap()["type"] == "truncated", cut, "a cut list ends with the marker");
            d.len()
        };
        let at = error_body(&json!(list));
        assert_eq!(at.len(), MAX_ERROR_BYTES);
        assert_eq!(check(&at, false), 12, "a list at the cap is unchanged");
        list[11] = err(1_200 + short + 1);
        let n = check(&error_body(&json!(list)), true);
        assert!((2..=12).contains(&n), "whole errors dropped from the end, the rest kept: {n}");
        // a list that arrives with its marker keeps it; a stray text item is left out, not shown
        let d = check(&error_body(&json!([err(10), "text", crate::validate::truncated_marker()])), true);
        assert_eq!(d, 2);
        // far over: the copy stops at the budget instead of walking the whole value
        let huge = json!({"detail": vec!["y".repeat(100_000); 200]});
        assert!(error_body(&huge).len() <= MAX_ERROR_BYTES);
        let many = json!(vec![err(1_000); 10_000]);
        assert!(check(&error_body(&many), true) > 1);
    }

    #[test]
    fn read_json_failure_does_not_show_the_server_path() {
        let dir = std::env::temp_dir().join("rusetect-secret-install-dir");
        for name in ["missing.json", "bad.json"] {
            if name == "bad.json" {
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join(name), "{not json").unwrap();
            }
            let e = read_json(dir.join(name)).unwrap_err();
            assert_eq!((e.status, e.detail.as_str().unwrap()), (500, format!("{name} unavailable").as_str()));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_key_takes_the_rightmost_forwarded_address_only_behind_a_trusted_proxy() {
        let peer = || "10.0.0.1".to_string();
        assert_eq!(client_key(Some("6.6.6.6, 1.2.3.4"), peer(), true), "1.2.3.4", "the spoofable left entry is ignored");
        assert_eq!(client_key(Some("1.2.3.4"), peer(), true), "1.2.3.4", "Vercel overwrites the header with one address");
        assert_eq!(client_key(Some("1.2.3.4"), peer(), false), "10.0.0.1");
        assert_eq!(client_key(None, peer(), true), "10.0.0.1");
    }
}

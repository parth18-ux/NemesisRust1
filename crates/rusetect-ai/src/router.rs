//! Router (docs/AI.md section 3): sends a task profile's request down its fallback chain, keeps a circuit breaker per
//! `provider:model`, counts every call (memory ring, daily token counters) and enforces the daily token budget.
//!
//! Fallback: the next target is tried after `RateLimited`, `Unavailable`, `Timeout` or `Refused`, or when the target's
//! breaker is open or it is cooling down after a `retry-after`; `BadRequest` and `Auth` are returned as they are (the
//! next model would fail the same way). A stream falls back only before its first delta: once text has reached the
//! caller, a later error ends the stream.
use crate::config::{ConfigError, Gateway, Target};
use crate::provider::{AiError, ChatReq, ChatResp, Delta, Provider, Usage};
use crate::registry::{Profile, Registry, RouteError};
use futures_channel::mpsc;
use futures_util::future::{self, BoxFuture, FutureExt};
use futures_util::stream::{self, BoxStream, StreamExt};
use futures_util::SinkExt;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};

/// Failures within `Router::window` that open a target's breaker.
pub const BREAKER_FAILURES: usize = 3;
/// Longest wait a provider's `retry-after` can impose on one target before it is tried again.
pub const RETRY_AFTER_CAP: Duration = Duration::from_secs(60);
/// Call records kept in memory for `/api/v2/ai/status`.
pub const RING: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RouterError {
    /// the profile has no route (gateway off, or the route was dropped or removed): 503
    #[error("no route for {0}")]
    NotConfigured(&'static str),
    /// a target cannot serve the profile: 422
    #[error(transparent)]
    Caps(#[from] RouteError),
    /// RUSETECT_AI_DAILY_TOKENS reached: 429 `ai_budget_exhausted`
    #[error("the daily AI token budget is used up")]
    Budget,
    /// the last provider error (`BadRequest` and `Auth` without trying the next target)
    #[error(transparent)]
    Provider(AiError),
}

/// What a finished call used, for the caller's ledger entry (`ai_output`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CallMeta {
    pub provider: String,
    pub model: String,
    /// configuration revision the route came from
    pub config_rev: u64,
    /// the first target of the chain when another one answered
    pub fallback_from: Option<String>,
    pub latency_ms: u64,
    pub usage: Usage,
}

/// One streamed item: `Start` names the target that answers (before its first delta), then provider deltas, then
/// `Done` once the stream ended well.
#[derive(Debug, Clone, PartialEq)]
pub enum Routed {
    Start(Target),
    Delta(Delta),
    Done(CallMeta),
}

/// One provider call as accounted: names, timing, tokens and outcome; never request or answer text.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CallRecord {
    pub provider: String,
    pub model: String,
    pub latency_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// `ok`, `error`, or `cancelled` (the caller dropped the future or stream; usage is what had arrived)
    pub outcome: &'static str,
    pub error: Option<&'static str>,
}

/// Routes in force and their revision (0: from RUSETECT_AI_ROUTES at start-up).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RouteConfig {
    pub revision: u64,
    pub routes: BTreeMap<Profile, Vec<Target>>,
}

impl RouteConfig {
    /// `{profile: ["provider:model", ...]}`
    pub fn routes_json(&self) -> Value {
        Value::Object(self.routes.iter().map(|(p, ts)| (p.name().to_string(), ts.iter().map(|t| t.to_string()).collect())).collect())
    }
}

/// Daily token counters shared by every server instance (Redis in the server). Fields are `{provider}:input` and
/// `{provider}:output`; `day` is the UTC date. An error leaves the router on its own memory counters.
pub trait DayStore: Send + Sync {
    fn add(&self, day: String, fields: Vec<(String, u64)>) -> BoxFuture<'static, Result<(), String>>;
    fn read(&self, day: String) -> BoxFuture<'static, Result<BTreeMap<String, u64>, String>>;
}

#[derive(Default)]
struct Health {
    failures: VecDeque<Instant>,
    cool_until: Option<Instant>,
}

#[derive(Default)]
struct Acct {
    ring: VecDeque<CallRecord>,
    day: String,
    tokens: BTreeMap<String, u64>,
}

pub struct Router {
    providers: BTreeMap<String, Arc<dyn Provider>>,
    reg: &'static Registry,
    config: RwLock<RouteConfig>,
    health: Mutex<HashMap<String, Health>>,
    acct: Mutex<Acct>,
    store: Option<Arc<dyn DayStore>>,
    /// RUSETECT_AI_DAILY_TOKENS: input plus output tokens a UTC day may use, across instances when `store` is set
    pub budget: Option<u64>,
    /// breaker window: `BREAKER_FAILURES` failures inside it open the breaker, which closes once they are older
    pub window: Duration,
    pub retry_cap: Duration,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn today() -> String {
    chrono::Utc::now().format("%Y-%m-%d").to_string()
}

/// The `AiError` kind as a short name (status and ledger).
pub fn kind(e: &AiError) -> &'static str {
    match e {
        AiError::RateLimited(..) => "rate_limited",
        AiError::Unavailable(..) => "unavailable",
        AiError::Refused(_) => "refused",
        AiError::BadRequest(_) => "bad_request",
        AiError::Auth(_) => "auth",
        AiError::Timeout(_) => "timeout",
    }
}

fn advances(e: &AiError) -> bool {
    !matches!(e, AiError::BadRequest(_) | AiError::Auth(_))
}

impl Router {
    pub fn new(providers: BTreeMap<String, Arc<dyn Provider>>, reg: &'static Registry, routes: BTreeMap<Profile, Vec<Target>>,
               budget: Option<u64>, store: Option<Arc<dyn DayStore>>) -> Router {
        Router { providers, reg, config: RwLock::new(RouteConfig { revision: 0, routes }), health: Mutex::default(), acct: Mutex::default(),
                 store, budget, window: Duration::from_secs(60), retry_cap: RETRY_AFTER_CAP }
    }

    /// The gateway's adapters and start-up routes.
    pub fn from_gateway(g: &Gateway, budget: Option<u64>, store: Option<Arc<dyn DayStore>>) -> Router {
        let providers = g.providers().into_iter().filter_map(|p| Some((p.to_string(), g.provider(p)?))).collect();
        Router::new(providers, Registry::embedded(), g.routes.clone(), budget, store)
    }

    pub fn config(&self) -> RouteConfig {
        self.config.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Check `{profile: ["provider:model", ...]}` against the registry and the providers that have a key.
    pub fn validate(&self, raw: BTreeMap<String, Vec<String>>) -> Result<BTreeMap<Profile, Vec<Target>>, ConfigError> {
        raw.into_iter().map(|(name, chain)| Gateway::route(&name, chain, self.reg, &|p| self.providers.contains_key(p))).collect()
    }

    /// Replace the routes if the revision is still `expected`: Ok(the old config), or Err(the current revision).
    pub fn swap(&self, expected: u64, routes: BTreeMap<Profile, Vec<Target>>) -> Result<RouteConfig, u64> {
        let mut c = self.config.write().unwrap_or_else(|p| p.into_inner());
        if c.revision != expected {
            return Err(c.revision);
        }
        Ok(std::mem::replace(&mut *c, RouteConfig { revision: expected + 1, routes }))
    }

    /// Take the configuration stored in Redis, the authority when there is one: whatever it holds replaces this
    /// instance's copy, an older revision too (Redis lost `ai:config` and counts again from 0).
    pub fn install(&self, cfg: RouteConfig) {
        *self.config.write().unwrap_or_else(|p| p.into_inner()) = cfg;
    }

    fn usable(&self, t: &str, now: Instant) -> bool {
        let mut h = lock(&self.health);
        let Some(h) = h.get_mut(t) else { return true };
        while h.failures.front().is_some_and(|f| now.duration_since(*f) >= self.window) {
            h.failures.pop_front();
        }
        h.failures.len() < BREAKER_FAILURES && h.cool_until.is_none_or(|u| now >= u)
    }

    fn note(&self, t: &str, r: Result<(), &AiError>) {
        let now = Instant::now();
        let mut all = lock(&self.health);
        let h = all.entry(t.to_string()).or_default();
        match r {
            Ok(()) => *h = Health::default(),
            Err(e) => {
                if matches!(e, AiError::RateLimited(..) | AiError::Unavailable(..) | AiError::Timeout(_)) {
                    h.failures.push_back(now);
                }
                if let AiError::RateLimited(_, Some(d)) | AiError::Unavailable(_, Some(d)) = e {
                    h.cool_until = Some(now + (*d).min(self.retry_cap));
                }
            }
        }
    }

    /// Count one call in memory now; returns the shared-store write still to run, if any.
    fn account(&self, t: &Target, started: Instant, usage: Usage, outcome: &'static str, error: Option<&'static str>)
               -> Option<BoxFuture<'static, Result<(), String>>> {
        let rec = CallRecord { provider: t.provider.clone(), model: t.model.clone(), latency_ms: started.elapsed().as_millis() as u64,
                               input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, outcome, error };
        let day = today();
        let fields = vec![(format!("{}:input", t.provider), usage.input_tokens), (format!("{}:output", t.provider), usage.output_tokens)];
        {
            let mut a = lock(&self.acct);
            if a.day != day {
                a.day = day.clone();
                a.tokens.clear();
            }
            for (k, n) in &fields {
                *a.tokens.entry(k.clone()).or_default() += n;
            }
            if a.ring.len() == RING {
                a.ring.pop_front();
            }
            a.ring.push_back(rec);
        }
        self.store.as_ref().filter(|_| usage.input_tokens + usage.output_tokens > 0).map(|s| s.add(day, fields))
    }

    /// Today's token counters, from the shared store when it answers, else this instance's memory; and their source.
    pub async fn tokens_today(&self) -> (BTreeMap<String, u64>, &'static str) {
        let day = today();
        if let Some(s) = &self.store {
            if let Ok(t) = s.read(day.clone()).await {
                return (t, "redis");
            }
        }
        let a = lock(&self.acct);
        (if a.day == day { a.tokens.clone() } else { BTreeMap::new() }, "memory")
    }

    async fn plan(&self, profile: Profile) -> Result<RouteConfig, RouterError> {
        let c = self.config();
        let targets = c.routes.get(&profile).ok_or(RouterError::NotConfigured(profile.name()))?;
        for t in targets {
            self.reg.check(profile, &t.provider, &t.model)?;
        }
        if let Some(limit) = self.budget {
            if self.tokens_today().await.0.values().sum::<u64>() >= limit {
                return Err(RouterError::Budget);
            }
        }
        Ok(c)
    }

    fn req_for(req: &ChatReq, t: &Target) -> ChatReq {
        let mut r = ChatReq { model: t.model.clone(), ..req.clone() };
        r.drop_opaque_except(&t.provider);
        r
    }

    /// Complete on the first target of `profile`'s chain that answers.
    pub async fn complete(&self, profile: Profile, req: &ChatReq) -> Result<(ChatResp, CallMeta), RouterError> {
        let c = self.plan(profile).await?;
        let (mut first_fail, mut last) = (None, None);
        for t in &c.routes[&profile] {
            let key = t.to_string();
            let Some(p) = self.providers.get(&t.provider).filter(|_| self.usable(&key, Instant::now())) else {
                first_fail.get_or_insert(key);
                continue;
            };
            let started = Instant::now();
            let mut call = Call { r: self, t, started, usage: Usage::default(), open: true };
            match p.complete(&Self::req_for(req, t)).await {
                Ok(resp) => {
                    self.note(&key, Ok(()));
                    call.usage = resp.usage;
                    call.finish(None).await;
                    let meta = CallMeta { provider: t.provider.clone(), model: t.model.clone(), config_rev: c.revision, fallback_from: first_fail,
                                          latency_ms: started.elapsed().as_millis() as u64, usage: resp.usage };
                    return Ok((resp, meta));
                }
                Err(e) => {
                    self.note(&key, Err(&e));
                    call.finish(Some(&e)).await;
                    if !advances(&e) {
                        return Err(RouterError::Provider(e));
                    }
                    first_fail.get_or_insert(key);
                    last = Some(e);
                }
            }
        }
        Err(RouterError::Provider(last.unwrap_or_else(|| AiError::Unavailable("every target is open or cooling down".into(), None))))
    }

    /// Stream from the first target of `profile`'s chain that sends a delta; `Routed::Done` follows the provider's end.
    pub fn stream<'a>(&'a self, profile: Profile, req: &'a ChatReq) -> BoxStream<'a, Result<Routed, RouterError>> {
        // the provider stream borrows a request built per target, so it lives inside this future, which feeds a channel
        let (mut tx, rx) = mpsc::channel(1);
        let driver = async move {
            if let Err(e) = self.drive(profile, req, &mut tx).await {
                let _ = tx.send(Err(e)).await;
            }
        };
        stream::select(rx.map(Some), driver.into_stream().map(|()| None)).filter_map(future::ready).boxed()
    }

    async fn drive(&self, profile: Profile, req: &ChatReq, tx: &mut mpsc::Sender<Result<Routed, RouterError>>) -> Result<(), RouterError> {
        let c = self.plan(profile).await?;
        let (mut first_fail, mut last) = (None, None);
        for t in &c.routes[&profile] {
            let key = t.to_string();
            let Some(p) = self.providers.get(&t.provider).filter(|_| self.usable(&key, Instant::now())) else {
                first_fail.get_or_insert(key);
                continue;
            };
            let (started, r) = (Instant::now(), Self::req_for(req, t));
            let mut call = Call { r: self, t, started, usage: Usage::default(), open: true };
            let mut s = p.stream(&r);
            let mut item = s.next().await.unwrap_or_else(|| Err(AiError::Unavailable("stream closed before any data".into(), None)));
            if let Err(e) = item {
                self.note(&key, Err(&e));
                call.finish(Some(&e)).await;
                if !advances(&e) {
                    return Err(RouterError::Provider(e));
                }
                first_fail.get_or_insert(key);
                last = Some(e);
                continue;
            }
            // the first delta is out: from here an error ends the stream, it never falls back
            if tx.send(Ok(Routed::Start(t.clone()))).await.is_err() {
                return Ok(()); // the caller stopped reading; `call` records the cancellation
            }
            loop {
                match item {
                    Ok(d) => {
                        if let Delta::Usage(u) = &d {
                            call.usage = *u;
                        }
                        let end = matches!(d, Delta::End(_));
                        if tx.send(Ok(Routed::Delta(d))).await.is_err() || end {
                            break; // ended, or the caller stopped reading
                        }
                    }
                    Err(e) => {
                        self.note(&key, Err(&e));
                        call.finish(Some(&e)).await;
                        return Err(RouterError::Provider(e));
                    }
                }
                match s.next().await {
                    Some(i) => item = i,
                    None => break,
                }
            }
            self.note(&key, Ok(()));
            let usage = call.usage;
            call.finish(None).await;
            let meta = CallMeta { provider: t.provider.clone(), model: t.model.clone(), config_rev: c.revision, fallback_from: first_fail,
                                  latency_ms: started.elapsed().as_millis() as u64, usage };
            let _ = tx.send(Ok(Routed::Done(meta))).await;
            return Ok(());
        }
        Err(RouterError::Provider(last.unwrap_or_else(|| AiError::Unavailable("every target is open or cooling down".into(), None))))
    }

    /// Status for `/api/v2/ai/status`: revision, breaker state per target, latency p50/p95 per provider over the recent
    /// ring, today's tokens and the budget. Names and numbers only.
    pub async fn status(&self) -> Value {
        let (tokens, source) = self.tokens_today().await;
        let c = self.config();
        let now = Instant::now();
        let mut health = Map::new();
        for t in c.routes.values().flatten() {
            let key = t.to_string();
            let usable = self.usable(&key, now);
            let h = lock(&self.health);
            let (fails, cooling) = h.get(&key).map(|h| (h.failures.len(), h.cool_until.is_some_and(|u| now < u))).unwrap_or_default();
            let state = if fails >= BREAKER_FAILURES { "open" } else if !usable && cooling { "cooling" } else { "closed" };
            health.insert(key, json!({"breaker": state, "recent_failures": fails}));
        }
        let mut lat: BTreeMap<&str, Vec<u64>> = BTreeMap::new();
        let a = lock(&self.acct);
        for r in a.ring.iter().filter(|r| r.outcome == "ok") {
            lat.entry(&r.provider).or_default().push(r.latency_ms);
        }
        let pct = |v: &[u64], q: f64| v[((v.len() as f64 * q).ceil() as usize).clamp(1, v.len()) - 1];
        let latency: Map<String, Value> = lat.into_iter().map(|(p, mut v)| {
            v.sort_unstable();
            (p.to_string(), json!({"p50": pct(&v, 0.5), "p95": pct(&v, 0.95), "calls": v.len()}))
        }).collect();
        let errors = a.ring.iter().filter(|r| r.outcome == "error").count();
        let sum = |suffix: &str| tokens.iter().filter(|(k, _)| k.ends_with(suffix)).map(|(_, n)| n).sum::<u64>();
        let (input, output) = (sum(":input"), sum(":output"));
        json!({
            "config_rev": c.revision,
            "routes": c.routes_json(),
            "health": health,
            "latency_ms": latency,
            "recent_calls": a.ring.len(),
            "recent_errors": errors,
            "tokens_today": {"day": today(), "input": input, "output": output, "total": input + output, "by_field": tokens, "source": source},
            "budget": {"daily_tokens": self.budget, "exhausted": self.budget.is_some_and(|b| input + output >= b)},
        })
    }
}

/// One provider call being accounted. Dropped before `finish` (the caller dropped the future or stream), it records
/// the usage that had arrived with outcome `cancelled`.
struct Call<'a> {
    r: &'a Router,
    t: &'a Target,
    started: Instant,
    usage: Usage,
    open: bool,
}

impl Call<'_> {
    async fn finish(mut self, err: Option<&AiError>) {
        self.open = false;
        if let Some(w) = self.r.account(self.t, self.started, self.usage, if err.is_some() { "error" } else { "ok" }, err.map(kind)) {
            // shortcut: a failed shared write is not retried, so other instances under-count it; memory still has it
            let _ = w.await;
        }
    }
}

impl Drop for Call<'_> {
    fn drop(&mut self) {
        if !self.open {
            return;
        }
        let w = self.r.account(self.t, self.started, self.usage, "cancelled", None);
        // the shared write outlives the dropped call when a runtime is there to run it; memory is counted either way
        if let (Some(w), Ok(h)) = (w, tokio::runtime::Handle::try_current()) {
            h.spawn(w);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::{Message, Part, Role, StopReason};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// A provider that answers from a script, one entry per call (the last entry repeats), and counts its calls.
    /// Each entry is the deltas of one stream; `complete` takes the text of the first delta or the first error.
    struct Script {
        id: &'static str,
        script: Mutex<VecDeque<Vec<Result<Delta, AiError>>>>,
        calls: AtomicUsize,
        models: Mutex<Vec<String>>,
    }

    impl Script {
        fn new(id: &'static str, script: Vec<Vec<Result<Delta, AiError>>>) -> Arc<Script> {
            Arc::new(Script { id, script: Mutex::new(script.into()), calls: AtomicUsize::new(0), models: Mutex::default() })
        }
        fn next(&self, req: &ChatReq) -> Vec<Result<Delta, AiError>> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            lock(&self.models).push(req.model.clone());
            let mut s = lock(&self.script);
            if s.len() > 1 { s.pop_front().unwrap() } else { s[0].clone() }
        }
    }

    impl Provider for Script {
        fn id(&self) -> &str {
            self.id
        }
        fn complete<'a>(&'a self, req: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
            let first = self.next(req).into_iter().next().unwrap();
            Box::pin(async move {
                let Delta::Text(text) = first? else { panic!("script") };
                Ok(ChatResp { model: format!("{}-v1", req.model), parts: vec![Part::Text { text }], usage: Usage { input_tokens: 10, output_tokens: 5 },
                              ..Default::default() })
            })
        }
        fn stream<'a>(&'a self, req: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
            stream::iter(self.next(req)).boxed()
        }
    }

    fn text(t: &str) -> Vec<Result<Delta, AiError>> {
        vec![Ok(Delta::Text(t.into())), Ok(Delta::Usage(Usage { input_tokens: 10, output_tokens: 5 })), Ok(Delta::End(StopReason::EndTurn))]
    }
    fn err(e: AiError) -> Vec<Result<Delta, AiError>> {
        vec![Err(e)]
    }
    fn unavailable() -> AiError {
        AiError::Unavailable("503".into(), None)
    }
    fn req() -> ChatReq {
        ChatReq { messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "hi".into() }] }], ..Default::default() }
    }
    fn t(s: &str) -> Target {
        let (p, m) = s.split_once(':').unwrap();
        Target { provider: p.into(), model: m.into() }
    }

    /// Fast: opus (provider "a") then haiku (provider "b"); the registry is the embedded one, under two provider names.
    fn router(a: Arc<dyn Provider>, b: Arc<dyn Provider>) -> Router {
        static REG: std::sync::LazyLock<Registry> = std::sync::LazyLock::new(|| {
            let mut r = Registry::parse(include_str!("../models.json")).unwrap();
            let mut extra = r.models.clone();
            for m in &mut extra {
                m.provider = "b".into();
            }
            for m in &mut r.models {
                m.provider = "a".into();
            }
            r.models.extend(extra);
            r
        });
        let providers: BTreeMap<String, Arc<dyn Provider>> = [("a".to_string(), a), ("b".to_string(), b)].into();
        let routes = [(Profile::Fast, vec![t("a:claude-opus-5-5"), t("b:claude-haiku-5-5")])].into();
        Router::new(providers, &REG, routes, None, None)
    }

    #[tokio::test]
    async fn falls_back_in_order_on_each_advancing_error() {
        for e in [AiError::RateLimited("429".into(), None), unavailable(), AiError::Timeout("t".into()), AiError::Refused("no".into())] {
            let (a, b) = (Script::new("a", vec![err(e.clone())]), Script::new("b", vec![text("from b")]));
            let r = router(a.clone(), b.clone());
            let (resp, meta) = r.complete(Profile::Fast, &req()).await.unwrap();
            assert_eq!(resp.parts, [Part::Text { text: "from b".into() }], "{e}");
            assert_eq!((meta.provider.as_str(), meta.model.as_str(), meta.fallback_from.as_deref()), ("b", "claude-haiku-5-5", Some("a:claude-opus-5-5")));
            assert_eq!((a.calls.load(Ordering::SeqCst), b.calls.load(Ordering::SeqCst)), (1, 1));
            assert_eq!(*lock(&a.models), ["claude-opus-5-5"], "each target gets its own model id");
        }
        // first target answers: no fallback
        let (a, b) = (Script::new("a", vec![text("from a")]), Script::new("b", vec![text("from b")]));
        let (_, meta) = router(a, b.clone()).complete(Profile::Fast, &req()).await.unwrap();
        assert_eq!((meta.provider.as_str(), meta.fallback_from, b.calls.load(Ordering::SeqCst)), ("a", None, 0));
        // every target fails: the last error comes back
        let r = router(Script::new("a", vec![err(unavailable())]), Script::new("b", vec![err(AiError::Timeout("slow".into()))]));
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap_err(), RouterError::Provider(AiError::Timeout("slow".into())));
    }

    #[tokio::test]
    async fn bad_request_and_auth_do_not_advance() {
        for e in [AiError::BadRequest("schema".into()), AiError::Auth("key".into())] {
            let (a, b) = (Script::new("a", vec![err(e.clone())]), Script::new("b", vec![text("from b")]));
            let r = router(a, b.clone());
            assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap_err(), RouterError::Provider(e.clone()));
            let got: Vec<_> = r.stream(Profile::Fast, &req()).collect().await;
            assert_eq!(got, [Err(RouterError::Provider(e))]);
            assert_eq!(b.calls.load(Ordering::SeqCst), 0);
        }
    }

    #[tokio::test]
    async fn breaker_opens_after_three_failures_and_closes_after_the_window() {
        let (a, b) = (Script::new("a", vec![err(unavailable()), err(unavailable()), err(unavailable()), text("a is back")]),
                      Script::new("b", vec![text("from b")]));
        let mut r = router(a.clone(), b);
        r.window = Duration::from_millis(300);
        for _ in 0..3 {
            assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap().1.provider, "b");
        }
        assert_eq!(r.status().await["health"]["a:claude-opus-5-5"], json!({"breaker": "open", "recent_failures": 3}));
        // open: a is skipped without a call
        let (_, meta) = r.complete(Profile::Fast, &req()).await.unwrap();
        assert_eq!((meta.provider.as_str(), meta.fallback_from.as_deref(), a.calls.load(Ordering::SeqCst)), ("b", Some("a:claude-opus-5-5"), 3));
        std::thread::sleep(Duration::from_millis(350));
        let (resp, meta) = r.complete(Profile::Fast, &req()).await.unwrap();
        assert_eq!((meta.provider.as_str(), &resp.parts[0]), ("a", &Part::Text { text: "a is back".into() }), "closed again");
        assert_eq!(r.status().await["health"]["a:claude-opus-5-5"]["breaker"], "closed");
    }

    #[tokio::test]
    async fn retry_after_cools_a_target_down_up_to_the_cap() {
        let (a, b) = (Script::new("a", vec![err(AiError::RateLimited("429".into(), Some(Duration::from_secs(3600)))), text("a")]),
                      Script::new("b", vec![text("b")]));
        let mut r = router(a.clone(), b);
        r.retry_cap = Duration::from_millis(200);
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap().1.provider, "b");
        assert_eq!(r.status().await["health"]["a:claude-opus-5-5"]["breaker"], "cooling");
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap().1.provider, "b", "a is cooling down");
        assert_eq!(a.calls.load(Ordering::SeqCst), 1);
        std::thread::sleep(Duration::from_millis(250));
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap().1.provider, "a", "an hour's retry-after is capped");
    }

    #[tokio::test]
    async fn a_stream_falls_back_only_before_its_first_delta() {
        // before the first delta: fall back to b
        let r = router(Script::new("a", vec![err(unavailable())]), Script::new("b", vec![text("from b")]));
        let got: Vec<_> = r.stream(Profile::Fast, &req()).collect().await;
        assert_eq!(got[..2], [Ok(Routed::Start(Target { provider: "b".into(), model: "claude-haiku-5-5".into() })), Ok(Routed::Delta(Delta::Text("from b".into())))]);
        let Some(Ok(Routed::Done(meta))) = got.last() else { panic!("{got:?}") };
        assert_eq!((meta.provider.as_str(), meta.fallback_from.as_deref(), meta.usage.output_tokens), ("b", Some("a:claude-opus-5-5"), 5));
        // after the first delta: the error ends the stream and b is never called
        let b = Script::new("b", vec![text("from b")]);
        let r = router(Script::new("a", vec![vec![Ok(Delta::Text("par".into())), Err(unavailable())]]), b.clone());
        let got: Vec<_> = r.stream(Profile::Fast, &req()).collect().await;
        assert_eq!(got[1..], [Ok(Routed::Delta(Delta::Text("par".into()))), Err(RouterError::Provider(unavailable()))]);
        assert_eq!(b.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_route_to_a_model_without_the_profiles_caps_is_refused() {
        let mut r = router(Script::new("a", vec![text("a")]), Script::new("b", vec![text("b")]));
        static REG: std::sync::LazyLock<Registry> = std::sync::LazyLock::new(|| {
            let mut r = Registry::parse(include_str!("../models.json")).unwrap();
            r.models.iter_mut().for_each(|m| { m.provider = "a".into(); m.caps.image = false; });
            r
        });
        r.reg = &REG;
        r.swap(0, [(Profile::Multimodal, vec![t("a:claude-opus-5-5")])].into()).unwrap();
        let e = r.complete(Profile::Multimodal, &req()).await.unwrap_err();
        assert!(matches!(e, RouterError::Caps(RouteError::MissingCaps { .. })), "{e:?}");
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap_err(), RouterError::NotConfigured("fast"));
    }

    #[tokio::test]
    async fn the_daily_budget_refuses_once_used_up() {
        let mut r = router(Script::new("a", vec![text("a")]), Script::new("b", vec![text("b")]));
        r.budget = Some(20);
        r.complete(Profile::Fast, &req()).await.unwrap(); // 15 tokens
        r.complete(Profile::Fast, &req()).await.unwrap(); // 30: over
        assert_eq!(r.complete(Profile::Fast, &req()).await.unwrap_err(), RouterError::Budget);
        assert_eq!(r.stream(Profile::Fast, &req()).collect::<Vec<_>>().await, [Err(RouterError::Budget)]);
        let s = r.status().await;
        assert_eq!((&s["tokens_today"]["total"], &s["budget"]["exhausted"], &s["tokens_today"]["source"]), (&json!(30), &json!(true), &json!("memory")));
        assert_eq!(s["latency_ms"]["a"]["calls"], 2);
    }

    #[test]
    fn config_swap_is_compare_and_set_and_validated() {
        let r = router(Script::new("a", vec![text("a")]), Script::new("b", vec![text("b")]));
        let raw = |j: &str| serde_json::from_str::<BTreeMap<String, Vec<String>>>(j).unwrap();
        assert!(matches!(r.validate(raw(r#"{"fast":["c:claude-opus-5-5"]}"#)), Err(ConfigError::Route(RouteError::UnknownModel(_)))));
        assert!(matches!(r.validate(raw(r#"{"chat":["a:claude-opus-5-5"]}"#)), Err(ConfigError::UnknownProfile(_))));
        let routes = r.validate(raw(r#"{"verify":["b:claude-haiku-5-5"]}"#)).unwrap();
        assert_eq!(r.swap(1, routes.clone()), Err(0));
        let old = r.swap(0, routes).unwrap();
        assert_eq!((old.revision, r.config().revision, r.config().routes_json()), (0, 1, json!({"verify": ["b:claude-haiku-5-5"]})));
        r.install(RouteConfig { revision: 0, routes: BTreeMap::new() });
        assert_eq!(r.config(), RouteConfig::default(), "install takes what Redis holds, an older revision too");
    }

    /// Sends some text and its usage, then never ends; `complete` never answers.
    struct Hang;

    impl Provider for Hang {
        fn id(&self) -> &str {
            "a"
        }
        fn complete<'a>(&'a self, _: &'a ChatReq) -> BoxFuture<'a, Result<ChatResp, AiError>> {
            future::pending().boxed()
        }
        fn stream<'a>(&'a self, _: &'a ChatReq) -> BoxStream<'a, Result<Delta, AiError>> {
            stream::iter([Ok(Delta::Text("par".into())), Ok(Delta::Usage(Usage { input_tokens: 10, output_tokens: 5 }))]).chain(stream::pending()).boxed()
        }
    }

    #[tokio::test]
    async fn a_dropped_call_is_recorded_as_cancelled_with_its_usage() {
        let r = router(Arc::new(Hang), Script::new("b", vec![text("b")]));
        assert!(r.complete(Profile::Fast, &req()).now_or_never().is_none());
        let last = || lock(&r.acct).ring.back().cloned().unwrap();
        assert_eq!((last().provider.as_str(), last().outcome, last().output_tokens), ("a", "cancelled", 0));
        let q = req();
        let mut s = r.stream(Profile::Fast, &q);
        assert!(matches!(s.next().await, Some(Ok(Routed::Start(_)))));
        assert_eq!(s.next().await, Some(Ok(Routed::Delta(Delta::Text("par".into())))));
        assert!(matches!(s.next().await, Some(Ok(Routed::Delta(Delta::Usage(_))))));
        assert!(s.next().now_or_never().is_none(), "the provider hangs");
        drop(s);
        assert_eq!((last().outcome, last().input_tokens, last().output_tokens), ("cancelled", 10, 5));
        assert_eq!(lock(&r.acct).ring.len(), 2);
        assert_eq!(r.tokens_today().await.0.values().sum::<u64>(), 15, "the dropped stream's tokens count");
    }
}

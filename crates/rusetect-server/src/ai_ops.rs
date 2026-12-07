//! AI gateway operations (docs/AI.md section 3): the router built from the gateway, its daily token counters in Redis,
//! `GET /api/v2/ai/status`, the supervisor's `GET/PUT /api/v2/ai/config`, the HTTP answer for a router error, and the
//! `ai_output` ledger event a task appends for what a model produced.
use crate::live::{Durable, Live};
use crate::{ai, blocking, header, ok, refuse_with_demo_keys, with_state, ApiError, ApiResult, AppRef, PyJson};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use rusetect::review::ReviewDesk;
use rusetect::security::{analyst_for, canon};
use rusetect_ai::{AiError, CallMeta, ChatReq, DayStore, Gateway, Part, Profile, RouteConfig, Router, RouterError, Target};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub const DAILY_TOKENS: &str = "RUSETECT_AI_DAILY_TOKENS";
/// Redis key (under RUSETECT_REDIS_PREFIX) of the admin route configuration.
pub const CONFIG_KEY: &str = "ai:config";
/// Daily token counters are kept a little over two days.
const DAY_TTL_S: i64 = 3 * 86_400;

/// The router for a configured gateway: budget from RUSETECT_AI_DAILY_TOKENS (a value that is not a whole number
/// allows no tokens, so a typo cannot lift the cap), token counters in the live store's Redis when there is one.
pub fn router(gw: Option<&Gateway>, live: &Live) -> Option<Arc<Router>> {
    let g = gw?;
    let budget = std::env::var(DAILY_TOKENS).ok().filter(|v| !v.trim().is_empty()).map(|v| v.trim().parse().unwrap_or_else(|_| {
        eprintln!("{} {DAILY_TOKENS} is not a whole number: no AI tokens are allowed until it is fixed", rusetect::branding::NAME);
        0
    }));
    let store = live.redis.clone().map(|d| Arc::new(RedisDays(d)) as Arc<dyn DayStore>);
    Some(Arc::new(Router::from_gateway(g, budget, store)))
}

type Fut<T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send>>;

/// `{prefix}ai:tokens:{day}`: a hash of `{provider}:input` / `{provider}:output` counters, shared by every instance.
struct RedisDays(Arc<Durable>);

impl RedisDays {
    fn run<T: Send + 'static>(&self, day: &str, f: impl FnMut(&mut redis::Connection, &str) -> redis::RedisResult<T> + Send + 'static) -> Fut<T> {
        let (d, key) = (self.0.clone(), self.0.prefixed(&format!("ai:tokens:{day}")));
        let mut f = f;
        Box::pin(async move {
            tokio::task::spawn_blocking(move || d.with_con(|c| f(c, &key)).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
        })
    }
}

impl DayStore for RedisDays {
    fn add(&self, day: String, fields: Vec<(String, u64)>) -> Fut<()> {
        self.run(&day, move |c, key| {
            let mut p = redis::pipe();
            for (f, n) in &fields {
                p.cmd("HINCRBY").arg(key).arg(f).arg(*n).ignore();
            }
            p.cmd("EXPIRE").arg(key).arg(DAY_TTL_S).ignore().query(c)
        })
    }

    fn read(&self, day: String) -> Fut<BTreeMap<String, u64>> {
        self.run(&day, |c, key| redis::cmd("HGETALL").arg(key).query(c))
    }
}

fn not_configured() -> ApiResult {
    Ok(PyJson(StatusCode::SERVICE_UNAVAILABLE, json!({"ai": "not_configured"})))
}

/// The answer a task handler gives for a router error. Provider messages can quote the request, so only the kind is
/// returned.
pub fn router_error(e: &RouterError) -> PyJson {
    let (code, kind) = match e {
        RouterError::NotConfigured(_) => return PyJson(StatusCode::SERVICE_UNAVAILABLE, json!({"ai": "not_configured"})),
        RouterError::Caps(r) => return PyJson(StatusCode::UNPROCESSABLE_ENTITY, json!({"code": "ai_route_capability", "detail": r.to_string()})),
        RouterError::Budget => (429, "ai_budget_exhausted"),
        RouterError::Provider(AiError::RateLimited(..)) => (429, "ai_rate_limited"),
        RouterError::Provider(AiError::BadRequest(_)) => (400, "ai_bad_request"),
        RouterError::Provider(AiError::Refused(_)) => (422, "ai_refused"),
        RouterError::Provider(AiError::Auth(_)) => (502, "ai_provider_auth"),
        RouterError::Provider(AiError::Timeout(_)) => (504, "ai_timeout"),
        RouterError::Provider(_) => (503, "ai_unavailable"),
    };
    PyJson(StatusCode::from_u16(code).unwrap(), json!({"code": kind, "detail": e.to_string().split(':').next().unwrap_or_default()}))
}

/// The router and the Redis store as configured now (tests swap both), read under a brief state lock.
fn handles(app: &AppRef) -> (Option<Arc<Router>>, Option<Arc<Durable>>) {
    let s = app.state.lock().unwrap_or_else(|p| p.into_inner());
    (s.ai_router.clone(), s.live.redis.clone())
}

/// Install the configuration stored in Redis, the authority, whenever there is one; with none (Redis restarted without
/// persistence) keep these routes at revision 0, which is what the compare-and-set expects. Ok(false): Redis did not answer.
/// shortcut: an instance picks up another instance's change only here (status, config GET/PUT); a task routed before
/// that uses this instance's copy. Upgrade by syncing before each task once AI-04 routes tasks.
fn sync(r: &Router, d: &Durable) -> Result<bool, ApiError> {
    let raw: Option<String> = match d.with_con(|c| redis::cmd("GET").arg(d.prefixed(CONFIG_KEY)).query(c)) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{} AI config: Redis unreachable ({e}); using this instance's copy", rusetect::branding::NAME);
            return Ok(false);
        }
    };
    let Some(raw) = raw else {
        r.install(RouteConfig { revision: 0, routes: r.config().routes });
        return Ok(true);
    };
    let stored: Result<(u64, BTreeMap<String, Vec<String>>), String> = serde_json::from_str::<Value>(&raw).map_err(|e| e.to_string()).and_then(|v| {
        Ok((v["revision"].as_u64().ok_or("no revision")?, serde_json::from_value(v["routes"].clone()).map_err(|e| e.to_string())?))
    });
    match stored.and_then(|(rev, routes)| Ok((rev, r.validate(routes).map_err(|e| e.to_string())?))) {
        Ok((revision, routes)) => r.install(RouteConfig { revision, routes }),
        // a stored route this binary cannot serve (e.g. a model left the registry) keeps the current routes
        Err(e) => eprintln!("{} AI config in Redis ignored: {e}", rusetect::branding::NAME),
    }
    Ok(true)
}

fn config_json(c: &RouteConfig, redis: Option<bool>) -> Value {
    let (store, persisted, note) = match redis {
        Some(true) => ("redis", true, None),
        Some(false) => ("redis", false, Some("Redis did not answer: this instance's copy, not saved")),
        None => ("memory", false, Some("no Redis store: this configuration lives in this instance's memory and is lost on restart")),
    };
    json!({"revision": c.revision, "routes": c.routes_json(), "store": store, "persisted": persisted, "note": note})
}

fn supervisor(key: Option<&str>) -> Result<String, ApiError> {
    let who = analyst_for(key).ok_or_else(|| ApiError::new(401, "missing or unknown X-Analyst-Key"))?;
    if who.role != "supervisor" {
        return Err(ApiError::new(403, "the AI configuration needs a supervisor key"));
    }
    Ok(who.analyst)
}

/// `GET /api/v2/ai/status` (docs/AI.md): `ai::status_json`, and with a gateway the router's live routes, revision,
/// breaker per target, latency p50/p95 per provider, today's tokens and the budget. Names and numbers only.
pub async fn status(State(app): State<AppRef>) -> ApiResult {
    let (router, redis) = handles(&app);
    let extra = match router {
        Some(r) => {
            if let Some(d) = redis {
                let r2 = r.clone();
                blocking(move || sync(&r2, &d).map(|_| PyJson(StatusCode::OK, Value::Null))).await?;
            }
            Some(r.status().await)
        }
        None => None,
    };
    with_state(app, move |st| {
        let mut v = ai::status_json(st.ai.as_ref());
        if let (Some(Value::Object(x)), Value::Object(m)) = (extra, &mut v) {
            m.extend(x);
        }
        ok(v)
    }).await
}

/// `GET /api/v2/ai/config` (supervisor): the routes in force, their revision and where they are kept.
pub async fn config_get(State(app): State<AppRef>, h: HeaderMap) -> ApiResult {
    let key = header(&h, "x-analyst-key");
    blocking(move || {
        supervisor(key.as_deref())?;
        let (Some(r), redis) = handles(&app) else { return not_configured() };
        let answered = redis.as_deref().map(|d| sync(&r, d)).transpose()?;
        ok(config_json(&r.config(), answered))
    }).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfigIn {
    /// the revision being replaced (409 when another change landed first)
    revision: u64,
    routes: BTreeMap<String, Vec<String>>,
}

/// Profiles whose chain changed: `{profile: {"from": [...] | null, "to": [...] | null}}` (target names only).
fn diff(old: &BTreeMap<Profile, Vec<Target>>, new: &BTreeMap<Profile, Vec<Target>>) -> Value {
    let names = |ts: Option<&Vec<Target>>| ts.map(|ts| ts.iter().map(|t| t.to_string()).collect::<Vec<_>>());
    Value::Object(Profile::ALL.iter().filter(|p| old.get(p) != new.get(p))
        .map(|p| (p.name().to_string(), json!({"from": names(old.get(p)), "to": names(new.get(p))}))).collect::<Map<_, _>>())
}

/// `PUT /api/v2/ai/config` (supervisor, fresh `X-Nonce`): body `{"revision": n, "routes": {profile: ["provider:model"]}}`
/// replaces every route. Checked against the registry and the providers with a key (`422`); `409` when `revision` is
/// not the one in force. Saved in Redis (`{prefix}ai:config`) when there is a store, else in memory only; every change
/// appends `ai_config_changed` to the ledger. Refused in demo mode (`403 demo_route_refused`): the demo publishes its
/// supervisor key.
pub async fn config_put(State(app): State<AppRef>, h: HeaderMap, b: Bytes) -> ApiResult {
    refuse_with_demo_keys("changing the AI configuration")?;
    let (key, nonce) = (header(&h, "x-analyst-key"), header(&h, "x-nonce"));
    blocking(move || {
        let who = supervisor(key.as_deref())?;
        let (Some(r), redis) = handles(&app) else { return not_configured() };
        let body: ConfigIn = serde_json::from_slice(&b).map_err(|e| ApiError::new(422, format!("body: {e}")))?;
        {
            let mut s = app.state.lock().unwrap_or_else(|p| p.into_inner());
            if !s.nonces.use_nonce(nonce.as_deref()) {
                return Err(ApiError::new(409, "X-Nonce missing or already used"));
            }
        }
        let routes = r.validate(body.routes).map_err(|e| ApiError::new(422, e.to_string()))?;
        let conflict = |cur: u64| ApiError::new(409, format!("revision {} is not the one in force ({cur}); read the configuration again", body.revision));
        let (old, persisted) = match &redis {
            Some(d) if sync(&r, d)? => {
                let old = r.config();
                let new = RouteConfig { revision: body.revision + 1, routes: routes.clone() };
                let stored = json!({"revision": new.revision, "routes": new.routes_json(), "updated_by": who, "updated_at": rusetect::pyfmt::utc_now_z()});
                let cas = redis::cmd("EVAL").arg(CAS).arg(1).arg(d.prefixed(CONFIG_KEY)).arg(body.revision).arg(stored.to_string()).clone();
                let cur: i64 = d.with_con(|c| cas.query(c)).map_err(|e| ApiError::new(503, format!("AI config not saved: Redis error ({e})")))?;
                if cur >= 0 {
                    return Err(conflict(cur as u64));
                }
                r.install(new);
                (old, Some(true))
            }
            Some(_) => return Err(ApiError::new(503, "AI config not saved: Redis did not answer")),
            None => (r.swap(body.revision, routes.clone()).map_err(conflict)?, None),
        };
        let c = r.config();
        let mut s = app.state.lock().unwrap_or_else(|p| p.into_inner());
        let e = s.desk.append(json!({"type": "ai_config_changed", "who": who, "revision": c.revision, "persisted": persisted.is_some(),
                                     "diff": diff(&old.routes, &routes)}));
        let mut out = config_json(&c, persisted);
        out["ledger"] = json!({"seq": e["seq"], "hash": e["hash"]});
        ok(out)
    }).await
}

/// Compare-and-set of the stored configuration: -1 when written, else the revision in force.
const CAS: &str = r#"local cur = redis.call('GET', KEYS[1])
local rev = 0
if cur then rev = tonumber(cjson.decode(cur)['revision']) end
if rev ~= tonumber(ARGV[1]) then return rev end
redis.call('SET', KEYS[1], ARGV[2])
return -1"#;

fn sha256(v: &Value) -> String {
    hex::encode(Sha256::digest(canon(v)))
}

/// What a task hands to [`append_ai_output`]. `input_refs` are ids of what the model read (alerts, cases, attachments),
/// never their contents or account numbers.
pub struct AiOutput<'a> {
    pub task: &'a str,
    pub run_id: &'a str,
    pub meta: &'a CallMeta,
    /// the model id the provider reported (`ChatResp::model`)
    pub model_version: &'a str,
    pub prompt: &'a ChatReq,
    pub output: &'a [Part],
    pub input_refs: &'a [String],
}

/// Append the `ai_output` provenance event to the hash-chained ledger: who answered (provider, model, version, config
/// revision, fallback), hashes of the prompt and output (canonical JSON, SHA-256), the input ids, usage and latency.
/// No prompt or output text enters the ledger.
pub fn append_ai_output(desk: &mut ReviewDesk, o: &AiOutput) -> Value {
    let m = o.meta;
    desk.append(json!({"type": "ai_output", "task": o.task, "run_id": o.run_id, "provider": m.provider, "model": m.model,
                       "model_version": o.model_version, "config_rev": m.config_rev, "fallback_from": m.fallback_from,
                       "prompt_sha256": sha256(&json!(o.prompt)), "output_sha256": sha256(&json!(o.output)), "input_refs": o.input_refs,
                       "usage": m.usage, "latency_ms": m.latency_ms}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusetect_ai::{Message, Registry, Role, RouteError, Usage};

    fn gateway() -> Gateway {
        let env = |k: &str| match k {
            "ANTHROPIC_API_KEY" => Some("sk-ant-secret-value-9".into()),
            "RUSETECT_AI_SELFHOSTED_URL" => Some("https://llm.internal.example".into()),
            "RUSETECT_AI_ROUTES" => Some(r#"{"fast":["anthropic:claude-haiku-5-5","anthropic:claude-opus-5-5"]}"#.into()),
            _ => None,
        };
        Gateway::from_env(env, Registry::embedded()).unwrap()
    }

    #[tokio::test]
    async fn router_status_never_contains_a_key() {
        let r = router(Some(&gateway()), &Live::default()).unwrap();
        let s = r.status().await;
        let text = s.to_string();
        for secret in ["sk-ant-secret-value-9", "llm.internal.example"] {
            assert!(!text.contains(secret), "{secret} leaked: {text}");
        }
        assert_eq!(s["health"]["anthropic:claude-haiku-5-5"]["breaker"], "closed");
        assert_eq!((&s["config_rev"], &s["tokens_today"]["source"], &s["budget"]["daily_tokens"]), (&json!(0), &json!("memory"), &Value::Null));
    }

    #[test]
    fn router_errors_answer_with_their_status() {
        let code = |e: RouterError| router_error(&e).0.as_u16();
        assert_eq!(router_error(&RouterError::Budget).1, json!({"code": "ai_budget_exhausted", "detail": "the daily AI token budget is used up"}));
        assert_eq!(code(RouterError::Caps(RouteError::UnknownModel("a:b".into()))), 422);
        assert_eq!(code(RouterError::NotConfigured("fast")), 503);
        let leaky = router_error(&RouterError::Provider(AiError::BadRequest("echo: account 1234".into())));
        assert_eq!((leaky.0.as_u16(), leaky.1["detail"].as_str()), (400, Some("bad request")), "no provider text");
        assert_eq!(code(RouterError::Provider(AiError::Auth("k".into()))), 502);
    }

    #[test]
    fn ai_output_event_holds_hashes_not_text() {
        let mut desk = ReviewDesk::new();
        desk.append(json!({"type": "alert_opened"}));
        let prompt = ChatReq { model: "claude-opus-5-5".into(),
                               messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "payer Asha Rao acct 99887766".into() }] }],
                               ..Default::default() };
        let output = [Part::Text { text: "Likely mule: Asha Rao".into() }];
        let meta = CallMeta { provider: "anthropic".into(), model: "claude-opus-5-5".into(), config_rev: 3, fallback_from: Some("openai:x".into()),
                              latency_ms: 812, usage: Usage { input_tokens: 40, output_tokens: 9 } };
        let refs = ["A00001".to_string()];
        let o = AiOutput { task: "narrative", run_id: "run-1", meta: &meta, model_version: "claude-opus-5-5", prompt: &prompt, output: &output, input_refs: &refs };
        let e = append_ai_output(&mut desk, &o);
        assert_eq!((&e["type"], &e["seq"], &e["prev"]), (&json!("ai_output"), &json!(2), &desk.log[0]["hash"]), "chained after the last entry");
        assert_eq!((&e["config_rev"], &e["fallback_from"], &e["usage"]), (&json!(3), &json!("openai:x"), &json!({"input_tokens": 40, "output_tokens": 9})));
        assert_eq!(e["prompt_sha256"], json!(sha256(&json!(prompt))));
        assert_eq!(e["output_sha256"].as_str().unwrap().len(), 64);
        assert_eq!(append_ai_output(&mut desk, &o)["prompt_sha256"], e["prompt_sha256"], "same prompt, same hash");
        let text = e.to_string();
        for pii in ["Asha", "99887766", "mule"] {
            assert!(!text.contains(pii), "{pii} in the ledger: {text}");
        }
        assert!(desk.verify_new());
    }

    #[tokio::test]
    async fn daily_tokens_are_shared_through_redis() {
        let Some(srv) = crate::live::tests::server() else { return };
        let live = Live::redis(&srv.1, "dt:").unwrap();
        let days = RedisDays(live.redis.clone().unwrap());
        days.add("2026-12-06".into(), vec![("anthropic:input".into(), 7), ("anthropic:output".into(), 2)]).await.unwrap();
        days.add("2026-12-06".into(), vec![("anthropic:input".into(), 3)]).await.unwrap();
        let got = days.read("2026-12-06".into()).await.unwrap();
        assert_eq!(got, [("anthropic:input".to_string(), 10), ("anthropic:output".to_string(), 2)].into());
        assert!(days.read("2026-12-07".into()).await.unwrap().is_empty());
        let r = router(Some(&gateway()), &live).unwrap();
        assert_eq!(r.status().await["tokens_today"]["source"], "redis");
    }
}

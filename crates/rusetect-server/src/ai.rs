//! AI gateway routes (docs/AI.md). `GET /api/v2/ai/status` says whether a gateway is configured, which providers
//! have keys (names only), the routes, routes dropped at start-up (`errors`), and what each registry model can do.
//! No task endpoint exists yet: a later AI change adds them, and each answers `503 {"ai":"not_configured"}` through `route` when
//! its profile has no working route. Every other `/api/v2/ai/*` path is `404`.
use crate::{ok, with_state, ApiError, ApiResult, AppRef, PyJson};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusetect_ai::{Gateway, Profile, Registry, Target};
use serde_json::{json, Map, Value};

/// The gateway from the environment; `None` when no provider key is set. Logs one stderr line per dropped route, and
/// one if the system has no root certificates (the adapters' TLS trusts only the system store).
pub fn from_env() -> Option<Gateway> {
    let gw = Gateway::from_env(|k| std::env::var(k).ok(), Registry::embedded());
    for e in gw.iter().flat_map(|g| &g.errors) {
        eprintln!("{} AI route dropped: {e}", rusetect::branding::NAME);
    }
    if gw.is_some() && rustls_native_certs::load_native_certs().certs.is_empty() {
        eprintln!("{} AI: the system root certificate store is empty, so HTTPS calls to providers will fail (install ca-certificates)", rusetect::branding::NAME);
    }
    gw
}

/// The route a task handler uses for `profile`, or the `503 {"ai":"not_configured"}` it answers without one (gateway
/// off, or the profile's route missing or dropped at start-up).
pub fn route(gw: Option<&Gateway>, profile: Profile) -> Result<&[Target], PyJson> {
    gw.and_then(|g| g.routes.get(&profile)).map(Vec::as_slice)
        .ok_or_else(|| PyJson(StatusCode::SERVICE_UNAVAILABLE, json!({"ai": "not_configured"})))
}

/// Status body. Built from provider names, routes and the registry only, so it cannot hold a key.
pub fn status_json(gw: Option<&Gateway>) -> Value {
    let routes: Map<String, Value> = gw.map(|g| g.routes.iter()
        .map(|(p, ts)| (p.name().to_string(), ts.iter().map(|t| t.to_string()).collect()))
        .collect()).unwrap_or_default();
    let profiles: Map<String, Value> = Profile::ALL.iter().map(|p| (p.name().to_string(), json!(p.required()))).collect();
    json!({
        "configured": gw.is_some(),
        "providers": gw.map(|g| g.providers()).unwrap_or_default(),
        "routes": routes,
        "errors": gw.map(|g| g.errors.iter().map(|e| e.to_string()).collect::<Vec<_>>()).unwrap_or_default(),
        "profiles": profiles,
        "registry": Registry::embedded().models,
    })
}

pub async fn status(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |st| ok(status_json(st.ai.as_ref()))).await
}

/// Any other `/api/v2/ai/*` path: `404`, configured or not. Only real task handlers (still to come) answer `503`, via `route`.
pub async fn other() -> Response {
    ApiError::new(404, "Not Found").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_never_contains_a_key() {
        let env = |k: &str| match k {
            "ANTHROPIC_API_KEY" => Some("sk-ant-secret-value-1".into()),
            "RUSETECT_AI_SELFHOSTED_URL" => Some("https://llm.internal.example".into()),
            "RUSETECT_AI_SELFHOSTED_KEY" => Some("selfhosted-secret-2".into()),
            "RUSETECT_AI_ROUTES" => Some(r#"{"verify":["anthropic:claude-haiku-5-5"]}"#.into()),
            _ => None,
        };
        let g = Gateway::from_env(env, Registry::embedded()).unwrap();
        let s = status_json(Some(&g));
        let text = s.to_string();
        for secret in ["sk-ant-secret-value-1", "selfhosted-secret-2", "llm.internal.example"] {
            assert!(!text.contains(secret), "{secret} leaked: {text}");
        }
        assert_eq!((&s["configured"], &s["providers"], &s["routes"]),
                   (&json!(true), &json!(["anthropic", "selfhosted"]), &json!({"verify": ["anthropic:claude-haiku-5-5"]})));
        assert_eq!(s["profiles"]["multimodal"], json!(["image", "pdf"]));
        assert_eq!(s["registry"][0]["caps"]["forced_tool_choice"], false);
        let off = status_json(None);
        assert_eq!((&off["configured"], &off["providers"], &off["routes"]), (&json!(false), &json!([]), &json!({})));
        assert_eq!(off["registry"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn a_dropped_route_is_listed_and_its_task_is_not_configured() {
        let env = |k: &str| match k {
            "ANTHROPIC_API_KEY" => Some("sk-ant-secret-value-1".into()),
            "RUSETECT_AI_ROUTES" => Some(r#"{"fast":["anthropic:claude-opus-9"],"verify":["anthropic:claude-haiku-5-5"]}"#.into()),
            _ => None,
        };
        let g = Gateway::from_env(env, Registry::embedded()).unwrap();
        let s = status_json(Some(&g));
        assert_eq!(s["routes"], json!({"verify": ["anthropic:claude-haiku-5-5"]}));
        assert_eq!(s["errors"], json!(["RUSETECT_AI_ROUTES: unknown model anthropic:claude-opus-9 (not in the registry)"]));
        assert!(!s.to_string().contains("sk-ant-secret"));
        assert_eq!(route(Some(&g), Profile::Verify).ok().unwrap()[0].to_string(), "anthropic:claude-haiku-5-5");
        for r in [route(Some(&g), Profile::Fast), route(Some(&g), Profile::Reasoning), route(None, Profile::Verify)] {
            let Err(PyJson(code, body)) = r else { panic!("expected 503") };
            assert_eq!((code, body), (StatusCode::SERVICE_UNAVAILABLE, json!({"ai": "not_configured"})));
        }
    }
}

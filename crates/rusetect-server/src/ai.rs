//! AI gateway routes (docs/AI.md). `GET /api/v2/ai/status` says whether a gateway is configured, which providers
//! have keys (names only), the routes, and what each registry model can do. Until a gateway is configured every other
//! `/api/v2/ai/*` path answers `503 {"ai":"not_configured"}`.
use crate::{ok, with_state, ApiError, ApiResult, AppRef, PyJson};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusetect_ai::{ConfigError, Gateway, Profile, Registry};
use serde_json::{json, Map, Value};

/// The gateway from the environment; `Ok(None)` when no provider key is set. `check_config` refuses to start on `Err`.
pub fn from_env() -> Result<Option<Gateway>, ConfigError> {
    Gateway::from_env(|k| std::env::var(k).ok(), Registry::embedded())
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
        "profiles": profiles,
        "registry": Registry::embedded().models,
    })
}

pub async fn status(State(app): State<AppRef>) -> ApiResult {
    with_state(app, |st| ok(status_json(st.ai.as_ref()))).await
}

/// Any other `/api/v2/ai/*` path. No AI endpoint exists yet beyond status, so a configured gateway gives `404`.
pub async fn other(State(app): State<AppRef>) -> Response {
    if app.state.lock().unwrap_or_else(|p| p.into_inner()).ai.is_some() {
        return ApiError::new(404, "Not Found").into_response();
    }
    PyJson(StatusCode::SERVICE_UNAVAILABLE, json!({"ai": "not_configured"})).into_response()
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
        let g = Gateway::from_env(env, Registry::embedded()).unwrap().unwrap();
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
}

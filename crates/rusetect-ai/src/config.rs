//! Gateway configuration, read only from the environment (docs/AI.md). Keys never leave this module except through
//! `Gateway::key`; `Debug` hides them. With no provider key the gateway is off (`None`) and the server says so.
use crate::registry::{Profile, Registry, RouteError};
use std::collections::BTreeMap;
use std::fmt;

/// (provider name, env var holding its key)
const KEY_VARS: [(&str, &str); 3] = [("anthropic", "ANTHROPIC_API_KEY"), ("openai", "OPENAI_API_KEY"), ("gemini", "GEMINI_API_KEY")];
const SELFHOSTED: &str = "selfhosted";
const SELFHOSTED_URL: &str = "RUSETECT_AI_SELFHOSTED_URL";
const SELFHOSTED_KEY: &str = "RUSETECT_AI_SELFHOSTED_KEY";
const ROUTES: &str = "RUSETECT_AI_ROUTES";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfigError {
    #[error("RUSETECT_AI_ROUTES is not a JSON object of profile to [\"provider:model\", ...]: {0}")]
    RoutesJson(String),
    #[error("RUSETECT_AI_ROUTES: unknown profile {0} (reasoning, investigation, fast, multimodal or verify)")]
    UnknownProfile(String),
    #[error("RUSETECT_AI_ROUTES: {0} is not provider:model")]
    BadTarget(String),
    #[error("RUSETECT_AI_ROUTES: profile {0} has an empty route")]
    EmptyRoute(String),
    #[error("RUSETECT_AI_ROUTES: {0} needs a provider with no key set")]
    ProviderNotConfigured(String),
    #[error("RUSETECT_AI_ROUTES: {0}")]
    Route(#[from] RouteError),
}

/// One step of a route's fallback chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub provider: String,
    pub model: String,
}

impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.provider, self.model)
    }
}

struct Creds {
    key: String,
    url: Option<String>,
}

pub struct Gateway {
    providers: BTreeMap<&'static str, Creds>,
    /// profile -> targets in fallback order
    pub routes: BTreeMap<Profile, Vec<Target>>,
}

impl fmt::Debug for Gateway {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Gateway").field("providers", &self.providers.keys().collect::<Vec<_>>()).field("routes", &self.routes).finish()
    }
}

impl Gateway {
    /// Read keys and routes with `env` (std::env::var in the server). `Ok(None)`: no provider key, the gateway is off.
    /// Every route target must be in `reg`, have its profile's capabilities, and belong to a provider with a key.
    pub fn from_env(env: impl Fn(&str) -> Option<String>, reg: &Registry) -> Result<Option<Gateway>, ConfigError> {
        let env = |k: &str| env(k).filter(|v| !v.trim().is_empty());
        let mut providers: BTreeMap<&'static str, Creds> =
            KEY_VARS.iter().filter_map(|(p, var)| Some((*p, Creds { key: env(var)?, url: None }))).collect();
        if let Some(url) = env(SELFHOSTED_URL) {
            providers.insert(SELFHOSTED, Creds { key: env(SELFHOSTED_KEY).unwrap_or_default(), url: Some(url) });
        }
        let mut routes = BTreeMap::new();
        if let Some(raw) = env(ROUTES) {
            let parsed: BTreeMap<String, Vec<String>> = serde_json::from_str(&raw).map_err(|e| ConfigError::RoutesJson(e.to_string()))?;
            for (name, chain) in parsed {
                let profile = Profile::parse(&name).ok_or(ConfigError::UnknownProfile(name.clone()))?;
                if chain.is_empty() {
                    return Err(ConfigError::EmptyRoute(name));
                }
                let mut targets = vec![];
                for t in chain {
                    let (provider, model) = t.split_once(':').filter(|(p, m)| !p.is_empty() && !m.is_empty()).ok_or_else(|| ConfigError::BadTarget(t.clone()))?;
                    reg.check(profile, provider, model)?;
                    if !providers.contains_key(provider) {
                        return Err(ConfigError::ProviderNotConfigured(t.clone()));
                    }
                    targets.push(Target { provider: provider.into(), model: model.into() });
                }
                routes.insert(profile, targets);
            }
        }
        Ok((!providers.is_empty()).then_some(Gateway { providers, routes }))
    }

    /// Names of the providers that have a key (or, self-hosted, a URL).
    pub fn providers(&self) -> Vec<&'static str> {
        self.providers.keys().copied().collect()
    }

    /// The key for a provider adapter to send. Never log or return it.
    pub fn key(&self, provider: &str) -> Option<&str> {
        self.providers.get(provider).map(|c| c.key.as_str())
    }

    /// Base URL of the self-hosted provider.
    pub fn base_url(&self, provider: &str) -> Option<&str> {
        self.providers.get(provider)?.url.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Cap;

    fn load(vars: &[(&str, &str)]) -> Result<Option<Gateway>, ConfigError> {
        let vars: BTreeMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Gateway::from_env(|k| vars.get(k).cloned(), Registry::embedded())
    }

    #[test]
    fn no_keys_means_no_gateway() {
        assert!(load(&[]).unwrap().is_none());
        assert!(load(&[("ANTHROPIC_API_KEY", "  ")]).unwrap().is_none(), "a blank key is no key");
    }

    #[test]
    fn keys_and_routes_load_in_fallback_order() {
        let g = load(&[("ANTHROPIC_API_KEY", "sk-test-1"), ("RUSETECT_AI_SELFHOSTED_URL", "http://llm.local"),
                       ("RUSETECT_AI_ROUTES", r#"{"reasoning":["anthropic:claude-opus-5-5","anthropic:claude-sonnet-5-5"],"fast":["anthropic:claude-haiku-5-5"]}"#)])
            .unwrap().unwrap();
        assert_eq!(g.providers(), ["anthropic", "selfhosted"]);
        assert_eq!((g.key("anthropic"), g.key("selfhosted"), g.base_url("selfhosted")), (Some("sk-test-1"), Some(""), Some("http://llm.local")));
        let chain: Vec<String> = g.routes[&Profile::Reasoning].iter().map(|t| t.to_string()).collect();
        assert_eq!(chain, ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"]);
        assert!(!format!("{g:?}").contains("sk-test-1"), "Debug must not show keys");
    }

    #[test]
    fn bad_routes_are_refused_with_a_typed_error() {
        let key = ("ANTHROPIC_API_KEY", "sk-test-1");
        let routes = |r: &'static str| load(&[key, ("RUSETECT_AI_ROUTES", r)]).unwrap_err();
        assert!(matches!(routes("{not json"), ConfigError::RoutesJson(_)));
        assert!(matches!(routes(r#"["anthropic:claude-opus-5-5"]"#), ConfigError::RoutesJson(_)));
        assert_eq!(routes(r#"{"chat":["anthropic:claude-opus-5-5"]}"#), ConfigError::UnknownProfile("chat".into()));
        assert_eq!(routes(r#"{"fast":[]}"#), ConfigError::EmptyRoute("fast".into()));
        assert_eq!(routes(r#"{"fast":["claude-opus-5-5"]}"#), ConfigError::BadTarget("claude-opus-5-5".into()));
        assert_eq!(routes(r#"{"fast":["anthropic:claude-opus-9"]}"#), ConfigError::Route(RouteError::UnknownModel("anthropic:claude-opus-9".into())));
        assert_eq!(routes(r#"{"fast":["openai:claude-opus-5-5"]}"#), ConfigError::Route(RouteError::UnknownModel("openai:claude-opus-5-5".into())));
        // a provider with no key: refused at start-up, not at the first request
        assert_eq!(load(&[("RUSETECT_AI_ROUTES", r#"{"fast":["anthropic:claude-haiku-5-5"]}"#)]).unwrap_err(),
                   ConfigError::ProviderNotConfigured("anthropic:claude-haiku-5-5".into()));
    }

    #[test]
    fn a_route_needing_a_missing_capability_is_refused() {
        let mut reg = Registry::parse(include_str!("../models.json")).unwrap();
        reg.models[2].caps.citations = false;
        let vars = |k: &str| match k {
            "ANTHROPIC_API_KEY" => Some("sk-test-1".to_string()),
            "RUSETECT_AI_ROUTES" => Some(r#"{"investigation":["anthropic:claude-opus-5-5","anthropic:claude-haiku-5-5"]}"#.to_string()),
            _ => None,
        };
        assert_eq!(Gateway::from_env(vars, &reg).unwrap_err(), ConfigError::Route(RouteError::MissingCaps {
            profile: "investigation", target: "anthropic:claude-haiku-5-5".into(), missing: vec![Cap::Citations] }));
    }
}

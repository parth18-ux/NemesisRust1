//! Gateway configuration, read only from the environment (docs/AI.md). Keys never leave this module except through
//! `Gateway::key`; `Debug` hides them. With no provider key the gateway is off (`None`) and the server says so.
use crate::http::{self, Timeouts};
use crate::provider::Provider;
use crate::registry::{Profile, Registry, RouteError};
use crate::{anthropic, gemini, openai_compat};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

/// (provider name, env var holding its key)
const KEY_VARS: [(&str, &str); 3] = [("anthropic", "ANTHROPIC_API_KEY"), ("openai", "OPENAI_API_KEY"), ("gemini", "GEMINI_API_KEY")];
const SELFHOSTED: &str = "selfhosted";
const SELFHOSTED_URL: &str = "RUSETECT_AI_SELFHOSTED_URL";
const SELFHOSTED_KEY: &str = "RUSETECT_AI_SELFHOSTED_KEY";
const ROUTES: &str = "RUSETECT_AI_ROUTES";
const CONNECT_TIMEOUT: &str = "RUSETECT_AI_CONNECT_TIMEOUT_SECS";
const TOTAL_TIMEOUT: &str = "RUSETECT_AI_TIMEOUT_SECS";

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
    #[error("{0} is not a whole number of seconds above 0")]
    BadTimeout(&'static str),
    #[error("AI HTTP client: {0}")]
    Http(String),
    #[error("RUSETECT_AI_SELFHOSTED_URL must be an https URL (http only for localhost, 127.0.0.0/8 or ::1); selfhosted is off")]
    SelfhostedUrl,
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
    adapters: BTreeMap<&'static str, Arc<dyn Provider>>,
    pub timeouts: Timeouts,
    /// profile -> targets in fallback order
    pub routes: BTreeMap<Profile, Vec<Target>>,
    /// routes dropped at start-up, and why (names and targets only, never a key)
    pub errors: Vec<ConfigError>,
}

impl fmt::Debug for Gateway {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Gateway").field("providers", &self.providers.keys().collect::<Vec<_>>()).field("timeouts", &self.timeouts).field("routes", &self.routes).field("errors", &self.errors).finish()
    }
}

impl Gateway {
    /// Read keys and routes with `env` (std::env::var in the server). `None`: no provider key, the gateway is off.
    /// A route whose targets are not all in `reg`, with its profile's capabilities and a provider key, is dropped and
    /// its error kept in `errors`: a bad AI route must not stop the server, which also scores fraud.
    pub fn from_env(env: impl Fn(&str) -> Option<String>, reg: &Registry) -> Option<Gateway> {
        let env = |k: &str| env(k).filter(|v| !v.trim().is_empty());
        let mut providers: BTreeMap<&'static str, Creds> =
            KEY_VARS.iter().filter_map(|(p, var)| Some((*p, Creds { key: env(var)?, url: None }))).collect();
        let (mut routes, mut errors) = (BTreeMap::new(), vec![]);
        match env(SELFHOSTED_URL) {
            Some(url) if selfhosted_url_ok(&url) => {
                providers.insert(SELFHOSTED, Creds { key: env(SELFHOSTED_KEY).unwrap_or_default(), url: Some(url) });
            }
            Some(_) => errors.push(ConfigError::SelfhostedUrl),
            None => {}
        }
        if providers.is_empty() && errors.is_empty() {
            return None;
        }
        let parsed: BTreeMap<String, Vec<String>> = match env(ROUTES).map(|raw| serde_json::from_str(&raw)) {
            None => BTreeMap::new(),
            Some(Ok(parsed)) => parsed,
            Some(Err(e)) => {
                errors.push(ConfigError::RoutesJson(e.to_string()));
                BTreeMap::new()
            }
        };
        for (name, chain) in parsed {
            match Self::route(&name, chain, reg, &|p| providers.contains_key(p)) {
                Ok((profile, targets)) => {
                    routes.insert(profile, targets);
                }
                Err(e) => errors.push(e),
            }
        }
        let mut timeouts = Timeouts::default();
        for (var, slot) in [(CONNECT_TIMEOUT, &mut timeouts.connect), (TOTAL_TIMEOUT, &mut timeouts.total)] {
            match env(var).map(|v| v.trim().parse::<u64>()) {
                None => {}
                Some(Ok(n)) if n > 0 => *slot = Duration::from_secs(n),
                Some(_) => errors.push(ConfigError::BadTimeout(var)),
            }
        }
        let adapters = match http::client(timeouts) {
            Ok(c) => Self::adapters(&providers, c),
            Err(e) => {
                errors.push(ConfigError::Http(e.to_string()));
                BTreeMap::new()
            }
        };
        Some(Gateway { providers, adapters, timeouts, routes, errors })
    }

    /// One adapter per provider with a key (self-hosted: a URL), sharing one HTTP client.
    fn adapters(providers: &BTreeMap<&'static str, Creds>, c: http::Clients) -> BTreeMap<&'static str, Arc<dyn Provider>> {
        providers.iter().map(|(name, cr)| {
            let a: Arc<dyn Provider> = match *name {
                "anthropic" => Arc::new(anthropic::Anthropic::new(c.clone(), anthropic::BASE_URL, &cr.key)),
                "gemini" => Arc::new(gemini::Gemini::new(c.clone(), gemini::BASE_URL, &cr.key)),
                "openai" => Arc::new(openai_compat::OpenAiCompat::new("openai", c.clone(), openai_compat::BASE_URL, &cr.key)),
                _ => Arc::new(openai_compat::OpenAiCompat::new(SELFHOSTED, c.clone(), cr.url.as_deref().unwrap_or_default(), &cr.key)),
            };
            (*name, a)
        }).collect()
    }

    /// The adapter for a provider that has a key. Not routed yet: the router and fallback arrive in AI-03.
    pub fn provider(&self, name: &str) -> Option<Arc<dyn Provider>> {
        self.adapters.get(name).cloned()
    }

    /// One profile's chain, checked against the registry and `has_provider` (also used by the admin config API).
    pub(crate) fn route(name: &str, chain: Vec<String>, reg: &Registry, has_provider: &dyn Fn(&str) -> bool) -> Result<(Profile, Vec<Target>), ConfigError> {
        let profile = Profile::parse(name).ok_or_else(|| ConfigError::UnknownProfile(name.into()))?;
        if chain.is_empty() {
            return Err(ConfigError::EmptyRoute(name.into()));
        }
        let mut targets = vec![];
        for t in chain {
            let (provider, model) = t.split_once(':').filter(|(p, m)| !p.is_empty() && !m.is_empty()).ok_or_else(|| ConfigError::BadTarget(t.clone()))?;
            reg.check(profile, provider, model)?;
            if !has_provider(provider) {
                return Err(ConfigError::ProviderNotConfigured(t.clone()));
            }
            targets.push(Target { provider: provider.into(), model: model.into() });
        }
        Ok((profile, targets))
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

/// https, or plain http to this machine only: a self-hosted key (and the prompts) must not cross a network in clear. Also the
/// rule for the R2 endpoint of evidence uploads (rusetect-server).
pub fn selfhosted_url_ok(raw: &str) -> bool {
    let Ok(u) = reqwest::Url::parse(raw.trim()) else { return false };
    let host = u.host_str().unwrap_or_default();
    match u.scheme() {
        "https" => !host.is_empty(),
        "http" => host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Cap;

    fn load(vars: &[(&str, &str)]) -> Option<Gateway> {
        let vars: BTreeMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Gateway::from_env(|k| vars.get(k).cloned(), Registry::embedded())
    }

    #[test]
    fn no_keys_means_no_gateway() {
        assert!(load(&[]).is_none());
        assert!(load(&[("ANTHROPIC_API_KEY", "  ")]).is_none(), "a blank key is no key");
    }

    #[test]
    fn keys_and_routes_load_in_fallback_order() {
        let g = load(&[("ANTHROPIC_API_KEY", "sk-test-1"), ("RUSETECT_AI_SELFHOSTED_URL", "https://llm.local"),
                       ("RUSETECT_AI_ROUTES", r#"{"reasoning":["anthropic:claude-opus-5-5","anthropic:claude-sonnet-5-5"],"fast":["anthropic:claude-haiku-5-5"]}"#)])
            .unwrap();
        assert_eq!(g.providers(), ["anthropic", "selfhosted"]);
        assert!(g.errors.is_empty());
        assert_eq!((g.key("anthropic"), g.key("selfhosted"), g.base_url("selfhosted")), (Some("sk-test-1"), Some(""), Some("https://llm.local")));
        let chain: Vec<String> = g.routes[&Profile::Reasoning].iter().map(|t| t.to_string()).collect();
        assert_eq!(chain, ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5"]);
        assert!(!format!("{g:?}").contains("sk-test-1"), "Debug must not show keys");
        assert_eq!((g.provider("anthropic").unwrap().id(), g.provider("selfhosted").unwrap().id()), ("anthropic", "selfhosted"));
        assert!(g.provider("openai").is_none(), "no key, no adapter");
        assert_eq!(g.timeouts, Timeouts::default());
    }

    #[test]
    fn selfhosted_url_must_be_https_unless_local() {
        for ok in ["https://llm.example.com/v1", "http://localhost:8080/v1", "http://127.0.0.1:8000/v1", "http://127.9.9.9/v1", "http://[::1]:8000/v1"] {
            let g = load(&[("RUSETECT_AI_SELFHOSTED_URL", ok)]).unwrap();
            assert!(g.errors.is_empty() && g.provider("selfhosted").is_some(), "{ok}");
        }
        for bad in ["http://llm.local/v1", "http://10.0.0.5/v1", "http://localhost.example.com/v1", "ftp://127.0.0.1", "not a url"] {
            let g = load(&[("ANTHROPIC_API_KEY", "sk-test-1"), ("RUSETECT_AI_SELFHOSTED_URL", bad)]).unwrap();
            assert_eq!((g.providers(), &g.errors[..]), (vec!["anthropic"], &[ConfigError::SelfhostedUrl][..]), "{bad}");
        }
        // the only provider refused: the gateway stays on to report why, with no provider
        let g = load(&[("RUSETECT_AI_SELFHOSTED_URL", "http://llm.local/v1")]).unwrap();
        assert!(g.providers().is_empty() && g.errors == [ConfigError::SelfhostedUrl]);
    }

    #[test]
    fn timeouts_come_from_the_environment() {
        let g = load(&[("GEMINI_API_KEY", "k"), ("RUSETECT_AI_CONNECT_TIMEOUT_SECS", "3"), ("RUSETECT_AI_TIMEOUT_SECS", "0")]).unwrap();
        assert_eq!(g.timeouts, Timeouts { connect: Duration::from_secs(3), ..Timeouts::default() });
        assert_eq!(g.errors, [ConfigError::BadTimeout("RUSETECT_AI_TIMEOUT_SECS")]);
        assert_eq!(g.provider("gemini").unwrap().id(), "gemini");
    }

    #[test]
    fn bad_routes_are_dropped_with_a_typed_error_and_the_rest_kept() {
        let key = ("ANTHROPIC_API_KEY", "sk-test-1");
        let good = r#""verify":["anthropic:claude-haiku-5-5"]"#;
        let errors = |r: &str| {
            let g = load(&[key, ("RUSETECT_AI_ROUTES", &format!("{{{r},{good}}}"))]).unwrap();
            assert_eq!(g.routes.keys().copied().collect::<Vec<_>>(), [Profile::Verify], "{r}");
            g.errors
        };
        assert_eq!(errors(r#""chat":["anthropic:claude-opus-5-5"]"#), [ConfigError::UnknownProfile("chat".into())]);
        assert_eq!(errors(r#""fast":[]"#), [ConfigError::EmptyRoute("fast".into())]);
        assert_eq!(errors(r#""fast":["claude-opus-5-5"]"#), [ConfigError::BadTarget("claude-opus-5-5".into())]);
        // one bad target drops the whole chain, not just that step
        assert_eq!(errors(r#""fast":["anthropic:claude-haiku-5-5","anthropic:claude-opus-9"]"#),
                   [ConfigError::Route(RouteError::UnknownModel("anthropic:claude-opus-9".into()))]);
        assert_eq!(errors(r#""fast":["openai:claude-opus-5-5"]"#), [ConfigError::Route(RouteError::UnknownModel("openai:claude-opus-5-5".into()))]);
        let selfhosted = r#""fast":["selfhosted:llama"]"#;
        assert_eq!(errors(selfhosted), [ConfigError::Route(RouteError::UnknownModel("selfhosted:llama".into()))], "needs a registry entry");
        let g = load(&[key, ("RUSETECT_AI_ROUTES", "{not json")]).unwrap();
        assert!(g.routes.is_empty() && matches!(g.errors[..], [ConfigError::RoutesJson(_)]));
        // a provider with no key: the route is dropped, the anthropic gateway stays on
        let g = load(&[("OPENAI_API_KEY", "sk-test-2"), ("RUSETECT_AI_ROUTES", r#"{"fast":["anthropic:claude-haiku-5-5"]}"#)]).unwrap();
        assert_eq!(g.errors, [ConfigError::ProviderNotConfigured("anthropic:claude-haiku-5-5".into())]);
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
        let g = Gateway::from_env(vars, &reg).unwrap();
        assert!(g.routes.is_empty());
        assert_eq!(g.errors, [ConfigError::Route(RouteError::MissingCaps {
            profile: "investigation", target: "anthropic:claude-haiku-5-5".into(), missing: vec![Cap::Citations] })]);
    }
}

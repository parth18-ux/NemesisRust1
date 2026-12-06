//! What each model can do (embedded `models.json`) and what each task profile needs. A route to a model that lacks
//! a capability its profile needs is refused with `RouteError::MissingCaps`, never silently degraded.
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Caps {
    pub stream: bool,
    pub structured: bool,
    pub tools: bool,
    pub forced_tool_choice: bool,
    pub image: bool,
    pub pdf: bool,
    pub citations: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Cap {
    Stream,
    Structured,
    Tools,
    ForcedToolChoice,
    Image,
    Pdf,
    Citations,
}

impl Caps {
    pub fn has(&self, c: Cap) -> bool {
        match c {
            Cap::Stream => self.stream,
            Cap::Structured => self.structured,
            Cap::Tools => self.tools,
            Cap::ForcedToolChoice => self.forced_tool_choice,
            Cap::Image => self.image,
            Cap::Pdf => self.pdf,
            Cap::Citations => self.citations,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelEntry {
    pub provider: String,
    pub model: String,
    pub caps: Caps,
    /// context window, tokens
    pub context: u64,
    /// largest output, tokens
    pub max_out: u64,
}

/// Task profiles a route is configured for (the keys of RUSETECT_AI_ROUTES).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Profile {
    Reasoning,
    Investigation,
    Fast,
    Multimodal,
    Verify,
}

impl Profile {
    pub const ALL: [Profile; 5] = [Profile::Reasoning, Profile::Investigation, Profile::Fast, Profile::Multimodal, Profile::Verify];

    pub fn name(self) -> &'static str {
        match self {
            Profile::Reasoning => "reasoning",
            Profile::Investigation => "investigation",
            Profile::Fast => "fast",
            Profile::Multimodal => "multimodal",
            Profile::Verify => "verify",
        }
    }

    pub fn parse(s: &str) -> Option<Profile> {
        Profile::ALL.into_iter().find(|p| p.name() == s)
    }

    /// Capabilities every model on this profile's route must have.
    pub fn required(self) -> &'static [Cap] {
        match self {
            Profile::Reasoning => &[Cap::Stream, Cap::Tools],
            Profile::Investigation => &[Cap::Tools, Cap::Structured, Cap::Citations],
            Profile::Fast => &[Cap::Stream],
            Profile::Multimodal => &[Cap::Image, Cap::Pdf],
            Profile::Verify => &[Cap::Structured],
        }
    }
}

/// A route that cannot be served as configured (the server will answer these with 422).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RouteError {
    #[error("unknown model {0} (not in the registry)")]
    UnknownModel(String),
    #[error("{target} cannot serve {profile}: it lacks {missing:?}")]
    MissingCaps { profile: &'static str, target: String, missing: Vec<Cap> },
}

#[derive(Debug)]
pub struct Registry {
    pub models: Vec<ModelEntry>,
}

const MODELS_JSON: &str = include_str!("../models.json");

static EMBEDDED: LazyLock<Registry> = LazyLock::new(|| Registry::parse(MODELS_JSON).expect("models.json is checked by a unit test"));

impl Registry {
    pub fn parse(json: &str) -> Result<Registry, serde_json::Error> {
        Ok(Registry { models: serde_json::from_str(json)? })
    }

    /// The registry compiled into the binary.
    pub fn embedded() -> &'static Registry {
        &EMBEDDED
    }

    pub fn get(&self, provider: &str, model: &str) -> Option<&ModelEntry> {
        self.models.iter().find(|m| m.provider == provider && m.model == model)
    }

    /// The model behind `provider:model` if it has every capability `profile` needs.
    pub fn check(&self, profile: Profile, provider: &str, model: &str) -> Result<&ModelEntry, RouteError> {
        let target = format!("{provider}:{model}");
        let m = self.get(provider, model).ok_or_else(|| RouteError::UnknownModel(target.clone()))?;
        let missing: Vec<Cap> = profile.required().iter().copied().filter(|c| !m.caps.has(*c)).collect();
        if missing.is_empty() {
            Ok(m)
        } else {
            Err(RouteError::MissingCaps { profile: profile.name(), target, missing })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_registry_loads_with_the_anthropic_models() {
        let r = Registry::embedded();
        let ids: Vec<_> = r.models.iter().map(|m| format!("{}:{}", m.provider, m.model)).collect();
        assert_eq!(ids, ["anthropic:claude-opus-5-5", "anthropic:claude-sonnet-5-5", "anthropic:claude-haiku-5-5"]);
        // forced tool choice is a 400 on Opus and Sonnet 5.5, accepted on Haiku 5.5
        assert!(!r.get("anthropic", "claude-opus-5-5").unwrap().caps.forced_tool_choice);
        assert!(!r.get("anthropic", "claude-sonnet-5-5").unwrap().caps.forced_tool_choice);
        assert!(r.get("anthropic", "claude-haiku-5-5").unwrap().caps.forced_tool_choice);
    }

    #[test]
    fn a_registry_entry_with_a_misspelt_or_missing_cap_is_refused() {
        assert!(Registry::parse(r#"[{"provider":"p","model":"m","caps":{"stream":true},"context":1,"max_out":1}]"#).is_err());
        let typo = r#"[{"provider":"p","model":"m","caps":{"stream":true,"structured":true,"tools":true,"forced_tool_choice":true,
            "image":true,"pdf":true,"citation":true},"context":1,"max_out":1}]"#;
        assert!(Registry::parse(typo).is_err());
    }

    #[test]
    fn capability_check_names_what_is_missing() {
        let mut r = Registry::parse(MODELS_JSON).unwrap();
        assert!(r.check(Profile::Multimodal, "anthropic", "claude-opus-5-5").is_ok());
        assert_eq!(r.check(Profile::Fast, "anthropic", "nope"), Err(RouteError::UnknownModel("anthropic:nope".into())));
        r.models[0].caps.image = false;
        r.models[0].caps.pdf = false;
        assert_eq!(r.check(Profile::Multimodal, "anthropic", "claude-opus-5-5"),
                   Err(RouteError::MissingCaps { profile: "multimodal", target: "anthropic:claude-opus-5-5".into(), missing: vec![Cap::Image, Cap::Pdf] }));
    }
}

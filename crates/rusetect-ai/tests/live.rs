//! Real-provider checks. Ignored by default, and each one also returns early unless RUSETECT_AI_IT=1 and the
//! provider's key are set, because they make paid API calls:
//!
//!     RUSETECT_AI_IT=1 ANTHROPIC_API_KEY=... RUSETECT_AI_IT_MODEL_OPENAI=... cargo test -p rusetect-ai --test live -- --ignored
//!
//! OpenAI and Gemini have no registry models yet, so their model id comes from RUSETECT_AI_IT_MODEL_<PROVIDER>.
use futures_util::StreamExt;
use rusetect_ai::{ChatReq, Delta, Gateway, Message, Part, Registry, Role};

fn gateway() -> Option<Gateway> {
    if std::env::var("RUSETECT_AI_IT").ok().as_deref() != Some("1") {
        eprintln!("skipped: set RUSETECT_AI_IT=1 to call real providers");
        return None;
    }
    Gateway::from_env(|k| std::env::var(k).ok(), Registry::embedded())
}

async fn check(provider: &str, default_model: Option<&str>) {
    let Some(g) = gateway() else { return };
    let Some(p) = g.provider(provider) else { return eprintln!("skipped: no {provider} key") };
    let var = format!("RUSETECT_AI_IT_MODEL_{}", provider.to_uppercase());
    let Some(model) = std::env::var(&var).ok().or(default_model.map(str::to_string)) else { return eprintln!("skipped: set {var}") };
    let req = ChatReq {
        model,
        messages: vec![Message { role: Role::User, parts: vec![Part::Text { text: "Reply with the single word: ok".into() }] }],
        max_tokens: Some(2000),
        ..Default::default()
    };
    let resp = p.complete(&req).await.expect("complete");
    assert!(resp.parts.iter().any(|p| matches!(p, Part::Text { .. })), "{resp:?}");
    let deltas: Vec<Delta> = p.stream(&req).map(|d| d.expect("stream")).collect().await;
    assert!(matches!(deltas.last(), Some(Delta::End(_))), "{deltas:?}");
}

#[tokio::test]
#[ignore = "paid API call; needs RUSETECT_AI_IT=1 and ANTHROPIC_API_KEY"]
async fn anthropic_live() {
    check("anthropic", Some("claude-haiku-5-5")).await;
}

#[tokio::test]
#[ignore = "paid API call; needs RUSETECT_AI_IT=1, OPENAI_API_KEY and RUSETECT_AI_IT_MODEL_OPENAI"]
async fn openai_live() {
    check("openai", None).await;
}

#[tokio::test]
#[ignore = "paid API call; needs RUSETECT_AI_IT=1, GEMINI_API_KEY and RUSETECT_AI_IT_MODEL_GEMINI"]
async fn gemini_live() {
    check("gemini", None).await;
}

#[tokio::test]
#[ignore = "calls the self-hosted server; needs RUSETECT_AI_IT=1, RUSETECT_AI_SELFHOSTED_URL and RUSETECT_AI_IT_MODEL_SELFHOSTED"]
async fn selfhosted_live() {
    check("selfhosted", None).await;
}

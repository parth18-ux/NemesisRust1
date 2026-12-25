//! RuseTect API server.
//!   rusetect-server [--host 0.0.0.0] [--port 8000]      (or HOST / PORT environment variables)
//! Reads models and pages from the repository root (RUSETECT_ROOT, or found from the working directory).
use std::net::SocketAddr;
use std::time::Duration;

/// How long open requests may take to finish after a stop signal. With the audit log's own limit (5 s) it stays under the
/// 10 s Docker waits before it kills.
const DRAIN: Duration = Duration::from_secs(3);

/// SIGINT (Ctrl-C), or SIGTERM where there is one (docker stop, systemd).
async fn stop_signal() {
    let int = tokio::signal::ctrl_c();
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        tokio::select! { _ = int => {}, _ = term.recv() => {} }
        return;
    }
    let _ = int.await;
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    rusetect_server::check_config()?;
    rusetect_server::ensure_root()?;
    let args: Vec<String> = std::env::args().collect();
    let arg = |k: &str| args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned();
    let host = arg("--host").or_else(|| std::env::var("HOST").ok()).unwrap_or_else(|| "0.0.0.0".into());
    let port: u16 = arg("--port").or_else(|| std::env::var("PORT").ok()).and_then(|p| p.parse().ok()).unwrap_or(8000);
    let shared = tokio::task::spawn_blocking(rusetect_server::new_shared).await?;
    let app = rusetect_server::build_app(shared.clone());
    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    eprintln!("{} API listening on http://{addr}", rusetect::branding::NAME);
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let serve = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async { stop_signal().await; let _ = stop.send(()); });
    let late = async { let _ = stopped.await; tokio::time::sleep(DRAIN).await; };
    let served = tokio::select! { r = async { serve.await } => r, _ = late => Ok(()) };
    rusetect_server::audit::save_all(shared).await;
    served?;
    // not by returning: that would wait for work still blocked on a store that does not answer
    std::process::exit(0)
}

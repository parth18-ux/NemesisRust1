// Also included by the unit tests in src/live.rs, so no inner attributes or doc comments here.
use std::process::{Child, Command, Stdio};

/// A Redis server of the caller's own and its URL, or None when redis-server is not installed.
pub fn redis_server() -> Option<(Child, String)> {
    for _ in 0..10 {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let mut child = match Command::new("redis-server").args(["--port", &port.to_string(), "--save", "", "--appendonly", "no"]).stdout(Stdio::null()).spawn() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                assert!(std::env::var_os("CI").is_none(), "redis-server is missing: in CI these tests must run");
                eprintln!("redis-server not installed: skipping");
                return None;
            }
            Err(e) => panic!("redis-server: {e}"),
        };
        let url = format!("redis://127.0.0.1:{port}/0");
        if answers(&mut child, &url) {
            return Some((child, url));
        }
    }
    panic!("redis-server did not start on any of ten ports");
}

/// Wait until this very process answers on `url`; false when it stops first, for example because the port was taken.
/// An open connection proves nothing: a process that another test starts holds a copy of the listener that chose the
/// port for a few milliseconds, accepts, and then resets the connection. While it loads saved data it answers INFO only.
pub fn answers(child: &mut Child, url: &str) -> bool {
    let me = format!("process_id:{}\r\n", child.id());
    for _ in 0..200 {
        let info = redis::Client::open(url).and_then(|c| c.get_connection()).and_then(|mut c| redis::cmd("INFO").query::<String>(&mut c));
        if info.is_ok_and(|i| i.contains(&me) && i.contains("\nloading:0")) {
            return true;
        }
        if child.try_wait().unwrap().is_some() {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    false
}

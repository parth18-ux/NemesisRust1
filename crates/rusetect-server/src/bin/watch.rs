//! Check RuseTect servers once, say what is wrong, and exit. Run it every minute (cron, a systemd timer, any monitor).
//!
//!     RUSETECT_WATCH_KEY=<viewer key> rusetect-watch https://server-a https://server-b --state /var/lib/rusetect/watch.json
//!
//! Give the address of each instance, not only the load balancer: an address that several instances share shows one of them.
//! Output: one JSON line for each finding, nothing when all is well. `runbook` is the section of docs/RUNBOOK.md to open.
//! Exit code: 0 ok, 1 warn, 2 alert. A finding that a normal blip can cause counts as `warn` until it was there in `needed`
//! runs in a row (RULES says which and why); the counts are in the state file. A finding that a run cannot check stays.
//!
//!     --expected FILE   a saved answer of /api/health from a good deployment: `commit` and `models_sha256` must equal it.
//!                       Without it the servers are compared with each other.
//!     RUSETECT_WATCH_KEY  an API key with the role viewer. Never an argument, never printed.
//!     RUSETECT_WATCH_URL  optional, https only: gets a JSON POST {"status", "text"} when the lasting findings change.
//!
//! It only reads. It changes no model, threshold, payment or case.
use indexmap::IndexMap;
use reqwest::blocking::Client;
use reqwest::header::HeaderValue;
use rusetect::pyfmt::{dumps, DEFAULT_STYLE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};
use std::io::{ErrorKind, Write};
use std::time::{Duration, Instant};

const HELP: &str = "usage: rusetect-watch URL... --state FILE [--expected FILE]\n\
    Checks each RuseTect server once: one JSON line for each finding, nothing when all is well.\n\
    Exit code: 0 ok, 1 warn, 2 alert. Set RUSETECT_WATCH_KEY to an API key with the role viewer and, if a message\n\
    is wanted when the findings change, RUSETECT_WATCH_URL to an https address. See docs/RUNBOOK.md, section 0.";
/// For all requests to one server, and for the message.
const SERVER_LIMIT: Duration = Duration::from_secs(20);
const POST_LIMIT: Duration = Duration::from_secs(10);
const LEVELS: [&str; 3] = ["ok", "warn", "alert"];
const WATCHER: &str = "0. Run the watcher";

/// (finding, severity, runs in a row before it counts in full, RUNBOOK section)
const RULES: [(&str, &str, u64, &str); 12] = [
    ("server", "alert", 2, "0. A server does not answer"), // one lost request, or a restart, is normal
    ("store", "alert", 2, "1. Redis down"),                // a dropped Redis connection is made again by the next request
    ("key", "alert", 1, "4. Secret and key rotation"),
    ("engine", "alert", 1, "10. Model swap and rollback"),
    ("limited", "warn", 3, "8. A high-volume sender gets 429"), // other requests from this address may share the count
    ("audit_unsaved", "alert", 3, "5. Audit log in backup and restore"), // Redis may have been away for a moment
    ("audit_chain", "alert", 1, "5. Audit log in backup and restore"), // an entry changed or gone is never normal
    ("audit_unchecked", "warn", 3, "5. Audit log in backup and restore"), // a long log takes a few reads after a restart
    ("drift", "alert", 3, "7. Drift alert"),               // the status can move to and fro near a threshold
    ("drift_missing", "warn", 1, "7. Drift alert"),
    ("commit", "warn", 3, "5. Deploy rollback"), // instances differ while a deployment is under way
    ("models", "alert", 3, "10. Model swap and rollback"), // the same
];

fn rule(check: &str) -> Option<&'static (&'static str, &'static str, u64, &'static str)> {
    RULES.iter().find(|r| r.0 == check)
}

fn level(severity: &str) -> usize {
    LEVELS.iter().position(|l| *l == severity).unwrap_or(0)
}

/// Why a server could not be checked to the end.
#[derive(Clone, Copy)]
enum Fault {
    Limited,
    NoAnswer(&'static str),
    NotOurs,
}

/// (status, JSON body); the body is null when the status is not a success.
type Answer = Result<(u16, Value), Fault>;

/// What went wrong with a request, in words of our own: the text of the error can hold the address, and that can hold a secret.
fn reason(e: &reqwest::Error) -> &'static str {
    match e {
        e if e.is_timeout() => "too slow",
        e if e.is_connect() => "cannot connect",
        _ => "connection lost",
    }
}

/// The body of a refused request is not read: it can hold the store's own error text.
/// `limit` is for the whole request, so a server that answers one byte at a time is given up too.
fn get(http: &Client, key: &HeaderValue, url: &str, limit: Duration) -> Answer {
    let lost = |e: reqwest::Error| Fault::NoAnswer(reason(&e));
    let answer = http.get(url).header("X-Analyst-Key", key).timeout(limit).send().map_err(lost)?;
    let status = answer.status();
    if !status.is_success() {
        return Ok((status.as_u16(), Value::Null));
    }
    let body = answer.bytes().map_err(lost)?;
    Ok((status.as_u16(), serde_json::from_slice(&body).map_err(|_| Fault::NotOurs)?))
}

fn field<'a>(v: &'a Value, name: &str) -> Result<&'a Value, Fault> {
    v.get(name).ok_or(Fault::NotOurs)
}

fn flag(v: &Value, name: &str) -> Result<bool, Fault> {
    field(v, name)?.as_bool().ok_or(Fault::NotOurs)
}

fn text<'a>(v: &'a Value, name: &str) -> Result<&'a str, Fault> {
    field(v, name)?.as_str().ok_or(Fault::NotOurs)
}

struct Finding {
    check: &'static str,
    text: String,
    severity: &'static str,
}

impl Finding {
    /// With the severity of its rule.
    fn new(check: &'static str, text: impl Into<String>) -> Finding {
        Finding { check, text: text.into(), severity: rule(check).map_or("alert", |r| r.1) }
    }
}

/// One server: its findings, its /api/health, and the checks that this run could not make.
struct Look {
    found: Vec<Finding>,
    health: Option<Value>,
    blind: HashSet<&'static str>,
}

type Get<'a> = &'a dyn Fn(&str, Duration) -> Answer;

fn look(server: &str, get: Get, limit: Duration, pause: Duration) -> Look {
    let mut l = Look { found: vec![], health: None, blind: RULES.iter().map(|r| r.0).filter(|c| *c != "server").collect() };
    let end = Instant::now() + limit;
    let ask = |path: &str| {
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Fault::NoAnswer("too slow"));
        }
        match get(&format!("{server}{path}"), left)? {
            (429, _) => Err(Fault::Limited),
            answer => Ok(answer),
        }
    };
    match l.checks(&ask, pause) {
        Ok(()) => {}
        Err(Fault::Limited) => l.found.push(Finding::new("limited", "the watcher is over the request limit, so not everything is checked")),
        Err(Fault::NoAnswer(why)) => l.found.push(Finding::new("server", format!("no answer ({why})"))),
        Err(Fault::NotOurs) => l.found.push(Finding::new("server", "the answer is not that of a RuseTect server")),
    }
    l
}

impl Look {
    fn checked(&mut self, checks: &[&str]) {
        self.blind.retain(|c| !checks.contains(c));
    }

    fn checks(&mut self, ask: &dyn Fn(&str) -> Answer, pause: Duration) -> Result<(), Fault> {
        // the store read comes first: /api/health repeats what the last Redis command saw, however long ago that was
        let (read, _) = ask("/api/v2/live")?;
        let (status, health) = ask("/api/health")?;
        if status != 200 {
            self.found.push(Finding::new("server", format!("/api/health answers {status}")));
            return Ok(());
        }
        // compare() needs both
        if text(&health, "commit").is_err() || !field(&health, "models_sha256")?.is_object() {
            return Err(Fault::NotOurs);
        }
        self.health = Some(health.clone());
        self.checked(&["limited", "engine"]);
        let engine = flag(&health, "engine_loaded")?;
        let ready = || flag(&health, "ready");
        if !engine {
            self.found.push(Finding::new("engine", "the models are not loaded, so nothing is scored"));
        } else if read == 401 || read == 403 {
            self.checked(&["key"]);
            self.found.push(Finding::new("key", format!("the watcher's API key is refused ({read}), so the store and the audit log are not checked")));
        } else if read != 200 || !ready()? {
            self.checked(&["key", "store"]);
            self.found.push(Finding::new("store", format!("the store does not work: a read answers {read}, ready is {}", ready()?)));
        }
        match text(&health, "drift")? {
            "ok" => {}
            now @ ("warn" | "alert") => {
                let (status, drift) = ask("/api/v2/drift")?;
                let why = if status == 200 {
                    let reasons = field(&drift, "reasons")?.as_array().ok_or(Fault::NotOurs)?;
                    let reasons: Vec<&str> = reasons.iter().map(|r| r.as_str().ok_or(Fault::NotOurs)).collect::<Result<_, _>>()?;
                    format!("{} ({}, {} payments)", reasons.join("; "), text(&drift, "traffic")?, field(field(&drift, "window")?, "size")?)
                } else {
                    "reasons not readable".into()
                };
                let severity = if now == "warn" { "warn" } else { "alert" };
                self.found.push(Finding { severity, ..Finding::new("drift", format!("drift on this instance is {now}: {why}")) });
            }
            _ => self.found.push(Finding::new("drift_missing", "drift is not measured: the reference file is missing or unreadable")),
        }
        self.checked(&["drift", "drift_missing"]);
        let unsaved = |h: &Value| field(field(h, "audit")?, "unsaved")?.as_u64().ok_or(Fault::NotOurs);
        let mut waiting = unsaved(&health)?;
        for _ in 0..2 {
            // under traffic a new entry often waits for a moment, so only entries that stay count
            if waiting > 0 {
                std::thread::sleep(pause);
                waiting = unsaved(&ask("/api/health")?.1)?;
            }
        }
        if waiting > 0 {
            self.found.push(Finding::new("audit_unsaved", format!("audit entries that wait in memory: {waiting}; a restart now loses them")));
        }
        self.checked(&["audit_unsaved"]);
        if engine && read == 200 && ready()? {
            let (status, audit) = ask("/api/v2/audit?limit=1")?;
            self.checked(&["key", "store"]);
            if status != 200 {
                self.found.push(Finding::new("store", format!("the audit log cannot be read ({status})")));
                return Ok(());
            }
            let valid = field(&audit, "chain_valid")?;
            self.checked(&["audit_unchecked"]);
            if valid.is_null() {
                self.found.push(Finding::new("audit_unchecked", "the audit log is not checked to its end yet"));
                return Ok(());
            }
            let valid = valid.as_bool().ok_or(Fault::NotOurs)?;
            self.checked(&["audit_chain"]);
            if !valid {
                self.found.push(Finding::new("audit_chain", "the audit log fails its check: an entry was changed or is missing, or an earlier public key is not set"));
            }
        }
        Ok(())
    }
}

/// Commit and model files of every server against `expected`, or against the first server that answered.
fn compare(healths: &[(String, Value)], expected: Option<&Value>) -> Vec<Finding> {
    let Some((name, want)) = expected.map(|e| ("the expected file", e)).or(healths.first().map(|(s, h)| (s.as_str(), h))) else { return vec![] };
    let mut out = vec![];
    if let Some(commit) = want.get("commit") {
        let plain = |v: &Value| v.as_str().map_or_else(|| v.to_string(), String::from);
        let odd: Vec<String> = healths.iter().filter(|(_, h)| h["commit"] != *commit).map(|(s, h)| format!("{s} runs {}", plain(&h["commit"]))).collect();
        if !odd.is_empty() {
            out.push(Finding::new("commit", format!("{}; {name} has {}", odd.join("; "), plain(commit))));
        }
    }
    if let Some(b) = want.get("models_sha256").and_then(Value::as_object) {
        let mut odd = vec![];
        for (s, h) in healths {
            let Some(a) = h["models_sha256"].as_object() else { continue };
            let files: BTreeSet<&str> = a.keys().chain(b.keys()).filter(|f| a.get(*f) != b.get(*f)).map(String::as_str).collect();
            if !files.is_empty() {
                odd.push(format!("{s}: {}", files.into_iter().collect::<Vec<_>>().join(", ")));
            }
        }
        if !odd.is_empty() {
            out.push(Finding::new("models", format!("model files differ from {name}: {}", odd.join("; "))));
        }
    }
    out
}

/// By finding ("check server"): (runs in a row, text, severity).
type Seen = IndexMap<String, (u64, String, String)>;

/// What the next run has to know. `told`: the lasting findings in the last message.
#[derive(Serialize, Deserialize, Default)]
struct State {
    seen: Seen,
    told: Vec<String>,
}

/// One line of output.
#[derive(Serialize)]
struct Line {
    severity: String,
    check: String,
    server: String,
    problem: String,
    runbook: &'static str,
    #[serde(skip_serializing_if = "none")]
    seen: u64,
    #[serde(skip_serializing_if = "none")]
    needed: u64,
}

/// The warning about a lost message has no count.
fn none(n: &u64) -> bool {
    *n == 0
}

fn worst<'a>(lines: impl IntoIterator<Item = &'a Line>) -> usize {
    lines.into_iter().map(|l| level(&l.severity)).max().unwrap_or(0)
}

/// `found`: the findings of this run, by server; `old`: those until now; `blind`: the findings this run could not check, which
/// stay as they were. Returns the lines to print and the new `old`.
fn judge(found: Vec<(String, Finding)>, old: &Seen, blind: &HashSet<String>) -> (Vec<Line>, Seen) {
    let mut new = Seen::new();
    for (server, f) in found {
        let name = format!("{} {server}", f.check);
        let before = old.get(&name).map_or(0, |o| o.0);
        new.insert(name, (before.saturating_add(1), f.text, f.severity.into()));
    }
    let now = new.len();
    for (name, o) in old {
        if blind.contains(name) && !new.contains_key(name) {
            new.insert(name.clone(), o.clone());
        }
    }
    let mut lines = vec![];
    for (i, (name, (seen, text, severity))) in new.iter().enumerate() {
        let (check, server) = name.split_once(' ').unwrap_or((name, ""));
        let Some(&(_, _, needed, runbook)) = rule(check) else { continue };
        lines.push(Line {
            severity: if *seen >= needed { severity.clone() } else { "warn".into() },
            check: check.into(),
            server: server.into(),
            problem: if i < now { text.clone() } else { format!("{text} (seen earlier, could not be checked now)") },
            runbook,
            seen: *seen,
            needed,
        });
    }
    (lines, new)
}

/// (what the last message must have said, the POST body or None when nothing changed). Blips are left out.
fn message(lines: &[Line], told: &[String]) -> (Vec<String>, Option<Value>) {
    let lasting: Vec<&Line> = lines.iter().filter(|l| l.seen >= l.needed).collect();
    let mut now: Vec<String> = lasting.iter().map(|l| format!("{} {} {}", l.severity, l.check, l.server)).collect();
    now.sort();
    if now == told {
        return (now, None);
    }
    let text: Vec<String> = lasting.iter().map(|l| format!("{}: {}: {}. RUNBOOK section {}", l.severity, l.server, l.problem, l.runbook)).collect();
    let text = if text.is_empty() { "ok: every earlier finding is over".into() } else { text.join("\n") };
    let body = json!({"status": LEVELS[worst(lasting)], "text": text});
    (now, Some(body))
}

fn post(http: &Client, url: &str, body: &Value) -> Result<(), String> {
    let request = http.post(url).header("Content-Type", "application/json").body(body.to_string());
    let status = request.timeout(POST_LIMIT).send().map_err(|e| reason(&e).to_string())?.status();
    if status.is_success() { Ok(()) } else { Err(format!("answer {}", status.as_u16())) }
}

/// The state of the last run; none on the first run or when the file is damaged (the counts then start again).
fn load(path: &str) -> Result<State, String> {
    let bytes = match std::fs::read(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(State::default()),
        other => other.map_err(|e| format!("the state file cannot be read: {}", e.kind()))?,
    };
    let state: State = serde_json::from_slice(&bytes).unwrap_or_default();
    let known = |(name, (_, _, severity)): (&String, &(u64, String, String))| {
        rule(name.split(' ').next().unwrap_or("")).is_some() && LEVELS.contains(&severity.as_str())
    };
    Ok(if state.seen.iter().all(known) { state } else { State::default() })
}

fn save(path: &str, state: &State) -> Result<(), String> {
    let new = format!("{path}.new");
    let bytes = serde_json::to_vec(state).map_err(|_| "the state cannot be written as JSON")?;
    std::fs::write(&new, bytes).and_then(|()| std::fs::rename(&new, path)).map_err(|e| format!("the state file cannot be saved: {}", e.kind()))
}

fn load_expected(path: &str) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("the expected file cannot be read: {}", e.kind()))?;
    let v: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let models = v.get("models_sha256");
    if (v.get("commit").is_none() && models.is_none()) || models.is_some_and(|m| !m.is_object()) {
        return Err("the expected file is not a saved answer of /api/health".into());
    }
    Ok(v)
}

type Post<'a> = &'a dyn Fn(&Value) -> Result<(), String>;

/// Where a run looks and what it writes to; the tests put their own in.
struct World<'a> {
    look: &'a dyn Fn(&str) -> Look,
    post: Option<Post<'a>>,
    out: &'a mut dyn Write,
}

fn print(out: &mut dyn Write, line: &impl Serialize) -> Result<(), String> {
    let v = serde_json::to_value(line).map_err(|_| "a finding cannot be written as JSON")?;
    writeln!(out, "{}", dumps(&v, DEFAULT_STYLE)).map_err(|e| format!("the output cannot be written: {}", e.kind()))
}

fn run(servers: &[String], state: &str, expected: Option<&str>, world: &mut World) -> Result<usize, String> {
    let expected = expected.map(load_expected).transpose()?;
    let State { seen, mut told } = load(state)?;
    let old = State { seen, told: told.clone() };
    save(state, &old)?; // without a state no finding can last, so find out before anything else
    let (mut found, mut healths, mut blind) = (vec![], vec![], HashSet::new());
    for server in servers {
        let l = (world.look)(server);
        found.extend(l.found.into_iter().map(|f| (server.clone(), f)));
        blind.extend(l.blind.iter().map(|check| format!("{check} {server}")));
        healths.extend(l.health.map(|h| (server.clone(), h)));
    }
    found.extend(compare(&healths, expected.as_ref()).into_iter().map(|f| ("all servers".to_string(), f)));
    if healths.len() < servers.len() {
        blind.extend(["commit all servers".to_string(), "models all servers".to_string()]);
    }
    let (mut lines, seen) = judge(found, &old.seen, &blind);
    let (now, body) = message(&lines, &told);
    match (world.post, body) {
        (Some(post), Some(body)) => match post(&body) {
            Ok(()) => told = now,
            // the next run sends it again
            Err(why) => lines.push(Line {
                severity: "warn".into(),
                check: "message".into(),
                server: "RUSETECT_WATCH_URL".into(),
                problem: format!("the message was not delivered ({why})"),
                runbook: WATCHER,
                seen: 0,
                needed: 0,
            }),
        },
        _ => told = now,
    }
    save(state, &State { seen, told })?;
    for line in &lines {
        print(world.out, line)?;
    }
    Ok(worst(&lines))
}

/// The watcher cannot work: say so on every way out.
fn failed(why: &str, world: &mut World) -> usize {
    let problem = format!("the watcher itself failed ({why}), so nothing is watched");
    if let Some(post) = world.post {
        // when this fails too, the exit code still says it
        let _ = post(&json!({"status": "alert", "text": format!("alert: {problem}. RUNBOOK section {WATCHER}")}));
    }
    let _ = print(world.out, &json!({"severity": "alert", "check": "watcher", "problem": problem, "runbook": WATCHER}));
    level("alert")
}

struct Args {
    servers: Vec<String>,
    state: String,
    expected: Option<String>,
}

/// `https:///path` and `https:` (from an empty variable) name no host, but a URL parser takes the next word for one.
fn has_host(address: &str) -> bool {
    let host = address.split_once("://").and_then(|(_, rest)| rest.split(['/', '\\', '?', '#']).next()).unwrap_or("");
    !host.is_empty() && reqwest::Url::parse(address).is_ok()
}

/// None: help is wanted.
fn parse(args: impl IntoIterator<Item = String>) -> Result<Option<Args>, String> {
    let (mut servers, mut state, mut expected) = (vec![], None, None);
    let mut args = args.into_iter();
    while let Some(a) = args.next() {
        let (name, value) = match a.split_once('=') {
            Some((name, value)) if a.starts_with("--") => (name.to_string(), Some(value.to_string())),
            _ => (a, None),
        };
        match name.as_str() {
            "-h" | "--help" => return Ok(None),
            "--state" | "--expected" => {
                let value = value.or_else(|| args.next()).filter(|v| !v.is_empty()).ok_or(format!("{name} needs a file"))?;
                *(if name == "--state" { &mut state } else { &mut expected }) = Some(value);
            }
            _ if name.starts_with('-') => return Err(format!("unknown option {name}")),
            _ if !name.starts_with("https://") && !name.starts_with("http://") => return Err("a server address starts with https:// or http://".into()),
            _ if !has_host(&name) => return Err("a server address has no host".into()),
            _ => {
                let server = name.trim_end_matches('/').to_string();
                if !servers.contains(&server) {
                    servers.push(server);
                }
            }
        }
    }
    if servers.is_empty() {
        return Err("give the address of at least one server".into());
    }
    Ok(Some(Args { servers, state: state.ok_or("--state FILE is required")?, expected }))
}

/// (the key as a header, the address for messages) from the two values in the environment.
fn settings(key: &str, url: &str) -> Result<(HeaderValue, Option<String>), String> {
    let (key, url) = (key.trim(), url.trim());
    if key.is_empty() {
        return Err("set RUSETECT_WATCH_KEY to an API key with the role viewer".into());
    }
    if !url.is_empty() && !(url.starts_with("https://") && has_host(url)) {
        return Err("RUSETECT_WATCH_URL must start with https:// and a host".into());
    }
    let mut header = HeaderValue::from_str(key).map_err(|_| "RUSETECT_WATCH_KEY holds a character that no key has")?;
    header.set_sensitive(true);
    Ok((header, (!url.is_empty()).then(|| url.to_string())))
}

fn main() {
    let code = watch();
    // not a return from main: that waits for the HTTP client's thread, and with it for a name lookup that hangs
    std::process::exit(code as i32)
}

fn watch() -> usize {
    let usage = |why: String| {
        eprintln!("{HELP}\nrusetect-watch: error: {why}");
        2
    };
    let args = match parse(std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned())) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{HELP}");
            return 0;
        }
        Err(why) => return usage(why),
    };
    let env = |k: &str| match std::env::var(k) {
        Err(std::env::VarError::NotUnicode(_)) => Err(format!("{k} is not UTF-8 text")),
        value => Ok(value.unwrap_or_default()),
    };
    let settings = env("RUSETECT_WATCH_KEY").and_then(|key| settings(&key, &env("RUSETECT_WATCH_URL")?));
    let (key, url) = match settings {
        Ok(s) => s,
        Err(why) => return usage(why),
    };
    // no redirects: the key and the findings go to the address that was given and to no other
    let http = Client::builder().user_agent("rusetect-watch").redirect(reqwest::redirect::Policy::none()).build();
    let mut out = std::io::stdout();
    let Ok(http) = http else {
        return failed("no HTTP client", &mut World { look: &|_| unreachable!(), post: None, out: &mut out });
    };
    let http = std::mem::ManuallyDrop::new(http); // see main
    let send = |body: &Value| post(&http, url.as_deref().unwrap_or_default(), body);
    let mut world = World {
        look: &|server| look(server, &|address, limit| get(&http, &key, address, limit), SERVER_LIMIT, Duration::from_secs(1)),
        post: url.as_ref().map(|_| &send as _),
        out: &mut out,
    };
    run(&args.servers, &args.state, args.expected.as_deref(), &mut world).unwrap_or_else(|why| failed(&why, &mut world))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::io::Read;
    use std::path::PathBuf;

    const KEY: &str = "a-secret-key";
    const HOOK: &str = "https://hook/?secret=hook-secret";
    const A: &str = "https://a";
    const B: &str = "https://b";
    const RUNBOOK: &str = include_str!("../../../../docs/RUNBOOK.md");

    type Answers = IndexMap<&'static str, Answer>;

    /// A healthy server's answers, with `health` laid over /api/health.
    fn server(health: Value) -> Answers {
        let mut h = json!({"engine_loaded": true, "ready": true, "audit": {"unsaved": 0}, "drift": "ok", "commit": "c1", "models_sha256": {"m.json": "1"}});
        h.as_object_mut().unwrap().extend(health.as_object().unwrap().clone());
        IndexMap::from([
            ("/api/v2/live", Ok((200, json!({})))),
            ("/api/health", Ok((200, h))),
            ("/api/v2/audit?limit=1", Ok((200, json!({"chain_valid": true})))),
            ("/api/v2/drift", Ok((200, json!({"reasons": ["score PSI 0.300 >= 0.25"], "traffic": "live_and_api", "window": {"size": 2000}})))),
        ])
    }

    fn well() -> Answers {
        server(json!({}))
    }

    /// `answers` with another one for `path`.
    fn with(mut answers: Answers, path: &'static str, answer: Answer) -> Answers {
        answers.insert(path, answer);
        answers
    }

    fn live(status: u16) -> Answers {
        with(well(), "/api/v2/live", Ok((status, Value::Null)))
    }

    fn chain(valid: Value) -> Answers {
        with(well(), "/api/v2/audit?limit=1", Ok((200, json!({"chain_valid": valid}))))
    }

    fn seen_by_watcher(answers: &Answers) -> Look {
        let get = |url: &str, _| answers[&url[A.len()..]].clone();
        look(A, &get, SERVER_LIMIT, Duration::ZERO)
    }

    #[test]
    fn each_fault_has_its_finding() {
        const AUDIT: &str = "/api/v2/audit?limit=1";
        let down = || Err(Fault::NoAnswer("cannot connect"));
        for (want, answers) in [
            (vec![], well()),
            (vec![("store", "alert")], live(503)), // health still says ready: a quiet server whose Redis died
            (vec![("store", "alert")], server(json!({"ready": false}))),
            (vec![("store", "alert")], with(well(), AUDIT, Ok((503, Value::Null)))),
            (vec![("engine", "alert")], with(server(json!({"engine_loaded": false, "ready": false})), "/api/v2/live", Ok((503, Value::Null)))),
            (vec![("key", "alert")], live(401)),
            (vec![("limited", "warn")], live(429)),
            (vec![("limited", "warn")], with(well(), "/api/health", Ok((429, Value::Null)))),
            (vec![("limited", "warn")], with(well(), AUDIT, Ok((429, Value::Null)))),
            (vec![("drift", "alert"), ("server", "alert")], with(server(json!({"drift": "alert"})), AUDIT, down())),
            (vec![("audit_chain", "alert")], chain(json!(false))),
            (vec![("audit_unchecked", "warn")], chain(Value::Null)),
            (vec![("audit_unsaved", "alert")], server(json!({"audit": {"unsaved": 2}}))),
            (vec![("drift", "warn")], server(json!({"drift": "warn"}))),
            (vec![("drift", "alert")], server(json!({"drift": "alert"}))),
            (vec![("drift_missing", "warn")], server(json!({"drift": "unavailable"}))),
            (vec![("server", "alert")], with(well(), "/api/health", Ok((500, Value::Null)))),
            (vec![("server", "alert")], with(well(), "/api/health", Ok((200, json!({"some": "page"}))))),
            (vec![("server", "alert")], with(well(), "/api/v2/live", down())),
        ] {
            let found: Vec<_> = seen_by_watcher(&answers).found.iter().map(|f| (f.check, f.severity)).collect();
            assert_eq!(found, want);
        }
    }

    #[test]
    fn an_audit_entry_that_is_stored_a_moment_later_is_no_finding() {
        let (answers, unsaved) = (well(), Cell::new(3));
        let get = |url: &str, _| {
            let (status, mut body) = answers[&url[A.len()..]].clone()?;
            if url.ends_with("health") {
                unsaved.set(unsaved.get() - 1);
                body["audit"]["unsaved"] = json!(unsaved.get());
            }
            Ok((status, body))
        };
        assert!(look(A, &get, SERVER_LIMIT, Duration::ZERO).found.is_empty());
        assert_eq!(unsaved.get(), 0);
    }

    /// Answers one request with `head` and then a space every 0.1 s for 4 s. Returns the address.
    fn slow_server(head: &'static str) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let _ = stream.read(&mut [0; 4096]); // the request
                let _ = stream.write_all(head.as_bytes());
                for _ in 0..40 {
                    if stream.write_all(b" ").is_err() {
                        break; // the watcher hung up
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
        address
    }

    fn client() -> Client {
        Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
    }

    #[test]
    fn a_server_that_answers_one_byte_at_a_time_is_given_up() {
        let (http, key) = (client(), HeaderValue::from_static(KEY));
        let get = |url: &str, limit| get(&http, &key, url, limit);
        let began = Instant::now();
        let l = look(&slow_server("HTTP/1.1 200 OK\r\ncontent-length: 40\r\n\r\n"), &get, Duration::from_millis(500), Duration::ZERO);
        assert_eq!(l.found.iter().map(|f| (f.check, f.text.as_str())).collect::<Vec<_>>(), [("server", "no answer (too slow)")]);
        assert!(began.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn the_key_and_the_message_are_sent() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/x", listener.local_addr().unwrap());
        let requests = std::thread::spawn(move || {
            [(); 2].map(|()| {
                let (mut stream, mut all) = (listener.accept().unwrap().0, String::new());
                while !(all.ends_with('}') || all.starts_with("GET") && all.ends_with("\r\n\r\n")) {
                    let mut part = [0; 4096];
                    let n = stream.read(&mut part).unwrap();
                    all.push_str(std::str::from_utf8(&part[..n]).unwrap());
                }
                stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").unwrap();
                all
            })
        });
        let http = client();
        assert!(matches!(get(&http, &HeaderValue::from_static(KEY), &address, POST_LIMIT), Ok((200, _))));
        post(&http, &address, &json!({"status": "ok", "text": "x"})).unwrap();
        let [read, message] = requests.join().unwrap();
        assert!(read.starts_with("GET /x ") && read.to_lowercase().contains(&format!("x-analyst-key: {KEY}\r\n")), "{read}");
        assert!(message.starts_with("POST /x ") && !message.contains(KEY), "{message}");
        assert!(message.ends_with(r#"{"status":"ok","text":"x"}"#), "{message}");
    }

    #[test]
    fn the_env_file_in_the_runbook_keeps_an_address_with_an_ampersand() {
        let line = RUNBOOK.lines().map(str::trim).find(|l| l.starts_with("RUSETECT_WATCH_URL=")).unwrap();
        let address = "https://hook/?a=1&b=2";
        let script = format!("{}\nprintf %s \"$RUSETECT_WATCH_URL\"", line.replace("<https address>", address));
        let out = std::process::Command::new("sh").args(["-c", &script]).output().unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap(), address);
    }

    #[test]
    fn a_redirect_is_not_followed() {
        let http = client();
        let target = slow_server("HTTP/1.1 307 Temporary Redirect\r\nlocation: https://elsewhere/\r\ncontent-length: 0\r\n\r\n");
        assert!(matches!(get(&http, &HeaderValue::from_static(KEY), &target, POST_LIMIT), Ok((307, Value::Null))));
        assert_eq!(post(&http, &target, &json!({})), Err("answer 307".into()));
    }

    #[test]
    fn servers_against_each_other_and_against_the_expected_file() {
        let one = json!({"commit": "c1", "models_sha256": {"m.json": "1", "n.json": "1"}});
        let two = json!({"commit": "c2", "models_sha256": {"m.json": "2", "n.json": "1"}});
        let only_commit = json!({"commit": "c2"});
        let found = |healths: &[(&str, &Value)], expected| {
            let healths: Vec<_> = healths.iter().map(|(s, h)| (s.to_string(), (*h).clone())).collect();
            compare(&healths, expected).into_iter().map(|f| (f.check, f.text)).collect::<Vec<_>>()
        };
        assert_eq!(found(&[(A, &one), (B, &one)], None), []);
        assert_eq!(found(&[(A, &one), (B, &two)], None), [
            ("commit", "https://b runs c2; https://a has c1".into()),
            ("models", "model files differ from https://a: https://b: m.json".into()),
        ]);
        assert_eq!(found(&[(A, &two)], Some(&one)).iter().map(|f| f.0).collect::<Vec<_>>(), ["commit", "models"]);
        assert_eq!(found(&[(A, &two)], Some(&only_commit)), []);
        assert_eq!(found(&[], None), []);
    }

    #[test]
    fn a_blip_is_a_warning_until_it_lasts_and_the_count_starts_again() {
        let mut seen = Seen::new();
        let mut turn = |bad: bool| {
            let found = if bad { vec![(A.to_string(), Finding::new("store", "x"))] } else { vec![] };
            let (lines, new) = judge(found, &seen, &HashSet::new());
            seen = new;
            LEVELS[worst(&lines)]
        };
        assert_eq!([turn(true), turn(true), turn(false), turn(true)], ["warn", "alert", "ok", "warn"]);
    }

    #[test]
    fn drift_that_grows_from_warn_to_alert_keeps_its_count() {
        let (mut seen, mut last) = (Seen::new(), 0);
        for severity in ["warn", "warn", "alert"] {
            let (lines, new) = judge(vec![(A.into(), Finding { severity, ..Finding::new("drift", "x") })], &seen, &HashSet::new());
            (seen, last) = (new, worst(&lines));
        }
        assert_eq!(LEVELS[last], "alert");
    }

    #[test]
    fn every_runbook_section_exists() {
        let headings: Vec<String> = RUNBOOK.lines().filter(|l| l.starts_with("##")).map(|l| l.replace('`', "")).collect();
        for section in RULES.iter().map(|r| r.3).chain([WATCHER]) {
            let (number, title) = section.split_once(". ").unwrap();
            assert!(headings.iter().any(|h| h.starts_with(&format!("## {number}. "))) && headings.iter().any(|h| h.contains(title)), "{section}");
        }
    }

    /// A state file of its own, and what the message address received.
    struct Bench {
        dir: PathBuf,
        received: RefCell<Vec<Value>>,
    }

    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    impl Bench {
        fn new(name: &str) -> Bench {
            let dir = std::env::temp_dir().join(format!("rusetect-watch-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Bench { dir, received: RefCell::default() }
        }

        fn path(&self, name: &str) -> String {
            self.dir.join(name).to_string_lossy().into()
        }

        /// One run; None: a server that is down. Returns the exit code and the lines.
        fn turn(&self, servers: &[(&str, Option<Answers>)], delivered: bool) -> (usize, Vec<Value>) {
            let look = |s: &str| match &servers.iter().find(|(name, _)| *name == s).unwrap().1 {
                Some(answers) => {
                    let get = |url: &str, _| answers[&url[s.len()..]].clone();
                    look(s, &get, SERVER_LIMIT, Duration::ZERO)
                }
                None => look(s, &|_, _| Err(Fault::NoAnswer("cannot connect")), SERVER_LIMIT, Duration::ZERO),
            };
            let post = |body: &Value| {
                if !delivered {
                    return Err("cannot connect".to_string());
                }
                self.received.borrow_mut().push(body.clone());
                Ok(())
            };
            let mut out = vec![];
            let names: Vec<String> = servers.iter().map(|s| s.0.to_string()).collect();
            let code = run(&names, &self.path("state.json"), None, &mut World { look: &look, post: Some(&post), out: &mut out }).unwrap();
            (code, String::from_utf8(out).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect())
        }

        fn statuses(&self) -> Vec<String> {
            self.received.borrow().iter().map(|b| b["status"].as_str().unwrap().to_string()).collect()
        }
    }

    #[test]
    fn a_message_goes_out_once_for_each_change_and_again_when_it_failed() {
        let b = Bench::new("message");
        let turn = |up: bool, delivered| b.turn(&[(A, Some(if up { well() } else { live(503) }))], delivered);
        assert_eq!([true, false, true, false].map(|up| turn(up, true).0), [0, 1, 0, 1]);
        assert!(b.statuses().is_empty()); // two blips
        let (code, lines) = turn(false, false);
        assert_eq!((code, lines[1]["check"].as_str()), (2, Some("message")));
        assert!(lines[1].get("seen").is_none());
        assert_eq!([false, false, true, true].map(|up| turn(up, true).0), [2, 2, 0, 0]);
        assert_eq!(b.statuses(), ["alert", "ok"]);
    }

    #[test]
    fn a_finding_that_cannot_be_checked_is_not_over() {
        let other = || server(json!({"models_sha256": {"m.json": "2"}}));
        for (i, (check, bad, unable)) in [
            ("audit_chain", vec![(A, Some(chain(json!(false))))], vec![(A, None)]),
            ("audit_chain", vec![(A, Some(chain(json!(false))))], vec![(A, Some(live(401)))]),
            ("audit_chain", vec![(A, Some(chain(json!(false))))], vec![(A, Some(live(429)))]),
            ("audit_chain", vec![(A, Some(chain(json!(false))))], vec![(A, Some(live(503)))]),
            ("audit_chain", vec![(A, Some(chain(json!(false))))], vec![(A, Some(chain(Value::Null)))]),
            ("store", vec![(A, Some(live(503)))], vec![(A, Some(live(401)))]),
            ("drift", vec![(A, Some(server(json!({"drift": "alert"}))))], vec![(A, None)]),
            ("models", vec![(A, Some(well())), (B, Some(other()))], vec![(A, Some(well())), (B, None)]),
        ].into_iter().enumerate() {
            let b = Bench::new(&format!("unable-{i}"));
            for _ in 0..3 {
                assert!(b.turn(&bad, true).0 > 0, "{check} {i}");
            }
            let (code, lines) = b.turn(&unable, true);
            assert_eq!(code, 2, "{check} {i}");
            assert!(lines.iter().any(|l| l["check"] == check && l["severity"] == "alert"), "{check} {i}: {lines:?}");
            assert!(!b.statuses().contains(&"ok".to_string()), "{check} {i}");
            let well: Vec<_> = bad.iter().map(|(s, _)| (*s, Some(well()))).collect();
            assert_eq!(b.turn(&well, true).0, 0, "{check} {i}");
            assert_eq!(b.statuses().last().unwrap(), "ok", "{check} {i}");
        }
    }

    #[test]
    fn a_damaged_state_file_starts_the_counts_again() {
        for text in ["", "{", "[]", r#"{"seen": 1, "told": []}"#, r#"{"seen": {"nonsense x": [9, "x", "alert"]}, "told": []}"#,
            r#"{"seen": {"store https://a": [9, "x", "loud"]}, "told": []}"#, r#"{"seen": {"store https://a": [-1, "x", "alert"]}, "told": []}"#] {
            let b = Bench::new("damaged");
            std::fs::write(b.path("state.json"), text).unwrap();
            assert_eq!([0; 2].map(|_| b.turn(&[(A, Some(live(503)))], true).0), [1, 2], "{text}");
        }
    }

    #[test]
    fn a_watcher_that_cannot_work_says_so_before_it_checks_anything() {
        let b = Bench::new("cannot");
        let (state, no_dir, no_file) = (b.path("state.json"), b.path("none/state.json"), b.path("none.json"));
        std::fs::write(b.path("page.json"), "{}").unwrap();
        for (state, expected) in [(&no_dir, None), (&state, Some(no_file)), (&state, Some(b.path("page.json")))] {
            let (sent, mut out) = (RefCell::new(vec![]), vec![]);
            let post = |body: &Value| {
                sent.borrow_mut().push(body.clone());
                Ok(())
            };
            let mut world = World { look: &|_| panic!("checked without a state"), post: Some(&post), out: &mut out };
            let why = run(&[A.into()], state, expected.as_deref(), &mut world).unwrap_err();
            assert_eq!(failed(&why, &mut world), 2);
            assert_eq!(sent.borrow()[0]["status"], "alert");
            assert!(String::from_utf8(out).unwrap().contains("the watcher itself failed"));
        }
    }

    #[test]
    fn an_output_that_cannot_be_written_is_a_failure() {
        struct Full;
        impl Write for Full {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(ErrorKind::StorageFull.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let b = Bench::new("full");
        let answers = live(503);
        let mut world = World { look: &|_| seen_by_watcher(&answers), post: None, out: &mut Full };
        assert!(run(&[A.into()], &b.path("state.json"), None, &mut world).unwrap_err().contains("the output cannot be written"));
    }

    #[test]
    fn a_key_is_needed_and_messages_go_over_https_only() {
        assert!(settings("", "").is_err());
        assert!(settings(KEY, "http://hook").is_err());
        assert!(settings(KEY, "https:///hook").is_err());
        assert!(settings("two\nlines", "").is_err());
        assert_eq!(settings(&format!("{KEY}\n"), HOOK).unwrap().1.as_deref(), Some(HOOK));
    }

    #[test]
    fn the_command_line() {
        let parse = |line: &str| parse(line.split(' ').map(String::from));
        let a = parse("https://a/ http://b --state s https://a --expected=e").unwrap().unwrap();
        assert_eq!((a.servers, a.state, a.expected), (vec!["https://a".into(), "http://b".into()], "s".into(), Some("e".into())));
        assert!(parse("--help").unwrap().is_none());
        for wrong in ["https://a", "--state s", "a.example --state s", "https://a --state", "https://a --state s --key k",
            "https:// --state s", "https:///api --state s", "http://?x --state s"] {
            assert!(parse(wrong).is_err(), "{wrong}");
        }
    }
}

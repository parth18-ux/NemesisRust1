//! What a bank runs in a pilot (docs/PILOT_ONBOARDING.md, docs/PILOT.md), in one program:
//!
//!     rusetect-pilot send            sign and post payments to the webhook
//!     rusetect-pilot evaluate        compare RuseTect and the incumbent under the same daily review budget
//!     rusetect-pilot freeze-policy   fix the review thresholds on an earlier, unlabelled window
//!     rusetect-pilot queue           compare chronological review queues under that frozen policy
mod budget;
mod input;
mod send;

use std::collections::HashMap;

const HELP: &str = "usage: rusetect-pilot COMMAND ...

  send FILE [--url URL] [--rate N] [--attempts N] [--secret-env NAME] [--log FILE]
      Signs and posts each payment of a .csv or JSON-lines file of webhook bodies. The secret comes from the environment variable
      RUSETECT_WEBHOOK_SECRET, or from the one that --secret-env names. --rate: events a second (20; 0 is no limit).
      --log: one JSON line for each event, without the secret; it is the REPLAY file of `evaluate`.
  evaluate REPLAY INCUMBENT OUTCOMES --start DAY --end DAY --as-of TIME --reviews-per-day N
      INCUMBENT: CSV with event_id,score. OUTCOMES: CSV with event_id,case_id,confirmed_at.
  freeze-policy PAYMENTS --start DAY --end DAY --reviews-per-day N --random-seed N
      PAYMENTS: CSV with event_id,timestamp,review_group,served,amount_usd,velocity.
  queue PAYMENTS OUTCOMES POLICY --start DAY --end DAY --as-of TIME --reviews-per-day N
      POLICY: the output of `freeze-policy`.

Days are UTC, written 2026-08-01; --end is the first day after the window. Every command prints one JSON report.";

/// Why the program stops: a wrong command line (exit code 2, with the help) or a failure (its exit code).
pub enum Stop {
    Usage(String),
    Failed(i32, String),
}

pub struct Args {
    pub files: Vec<String>,
    options: HashMap<String, String>,
}

impl Args {
    /// `files` names, then only options out of `known`, each with a value.
    fn new(args: impl IntoIterator<Item = String>, files: usize, known: &[&str]) -> Result<Args, Stop> {
        let mut a = Args { files: vec![], options: HashMap::new() };
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            let Some(option) = arg.strip_prefix("--") else {
                a.files.push(arg);
                continue;
            };
            let (name, value) = match option.split_once('=') {
                Some((name, value)) => (name.to_string(), Some(value.to_string())),
                None => (option.to_string(), args.next()),
            };
            if !known.contains(&name.as_str()) {
                return Err(Stop::Usage(format!("unknown option --{name}")));
            }
            let value = value.ok_or_else(|| Stop::Usage(format!("--{name} needs a value")))?;
            a.options.insert(name, value);
        }
        if a.files.len() != files {
            return Err(Stop::Usage(format!("{files} file(s) wanted, {} given", a.files.len())));
        }
        Ok(a)
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.options.get(name).map(String::as_str)
    }

    /// The value of a required option.
    pub fn read<T>(&self, name: &str, parse: impl Fn(&str) -> Option<T>) -> Result<T, Stop> {
        let value = self.get(name).ok_or_else(|| Stop::Usage(format!("--{name} is required")))?;
        parse(value).ok_or_else(|| Stop::Usage(format!("--{name}: cannot read {value:?}")))
    }
}

fn run(args: Vec<String>) -> Result<String, Stop> {
    let mut args = args.into_iter();
    let command = args.next().unwrap_or_default();
    if command == "-h" || command == "--help" || args.as_slice().iter().any(|a| a == "-h" || a == "--help") {
        return Ok(HELP.into());
    }
    const WINDOW: [&str; 4] = ["start", "end", "as-of", "reviews-per-day"];
    match command.as_str() {
        "send" => send::main(&Args::new(args, 1, &["url", "rate", "attempts", "secret-env", "log"])?),
        "evaluate" => budget::evaluate_main(&Args::new(args, 3, &WINDOW)?),
        "freeze-policy" => budget::freeze_main(&Args::new(args, 1, &["start", "end", "reviews-per-day", "random-seed"])?),
        "queue" => budget::queue_main(&Args::new(args, 3, &WINDOW)?),
        _ => Err(Stop::Usage("a command is wanted: send, evaluate, freeze-policy or queue".into())),
    }
}

fn main() {
    use std::io::Write;
    let code = match run(std::env::args().skip(1).collect()) {
        Ok(report) => match writeln!(std::io::stdout(), "{report}") {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("rusetect-pilot: the report cannot be written: {e}");
                1
            }
        },
        Err(Stop::Usage(why)) => {
            eprintln!("{HELP}\n\nrusetect-pilot: {why}");
            2
        }
        Err(Stop::Failed(code, why)) => {
            eprintln!("{why}");
            code
        }
    };
    std::process::exit(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line() {
        let read = |line: &str| Args::new(line.split(' ').map(String::from), 1, &["start", "rate"]).ok();
        let a = read("f.csv --start 2026-01-01 --rate=0").unwrap();
        assert_eq!((a.files[0].as_str(), a.get("start"), a.get("rate")), ("f.csv", Some("2026-01-01"), Some("0")));
        assert_eq!(a.read("rate", |v| v.parse::<f64>().ok()).ok(), Some(0.0));
        assert!(a.read("start", |v| v.parse::<f64>().ok()).is_err() && a.read("end", |_| Some(())).is_err());
        for wrong in ["f.csv g.csv", "--start x", "f.csv --start", "f.csv --other 1"] {
            assert!(read(wrong).is_none(), "{wrong}");
        }
        assert!(matches!(run(vec![]), Err(Stop::Usage(_))));
        assert_eq!(run(vec!["send".into(), "--help".into()]).ok().as_deref(), Some(HELP));
    }
}

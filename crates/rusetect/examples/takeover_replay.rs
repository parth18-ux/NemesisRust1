//! Replays the logins and payments of research/takeover_train.py through the account-takeover check.
//!     cargo run --release -p rusetect --example takeover_replay -- features <stream.jsonl> <out.csv>
//!     cargo run --release -p rusetect --example takeover_replay -- decide <stream.jsonl> <out.csv> [models folder]
//! A line is {"request": .., "attack": bool, "scenario": .., "completes": bool, "passes": {"sms_otp": bool, ..}}.
//! `features` writes the 27 model inputs. What an account remembers then follows `completes` and not a model's opinion, so no
//! older model has a say in the training data. `decide` runs the real check; a challenge ends as `passes` says.
use rusetect::{account_takeover as at, paths};
use serde_json::Value;
use std::io::{BufRead, Write};

fn main() -> anyhow::Result<()> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let dir = a.get(3).map(std::path::PathBuf::from).unwrap_or_else(paths::models_dir);
    let mut eng = at::AuthEngine::new(at::AuthModel::load(&dir)?.expect("auth model"));
    let features = a[0] == "features";
    let mut out = std::io::BufWriter::new(std::fs::File::create(&a[2])?);
    if features {
        writeln!(out, "attack,scenario,{}", at::SPEC.map(|s| s.0).join(","))?;
    } else {
        writeln!(out, "attack,scenario,risk,decision,challenge,stopped,device_new")?;
    }
    for (i, line) in std::io::BufReader::new(std::fs::File::open(&a[1])?).lines().enumerate() {
        let v: Value = serde_json::from_str(&line?)?;
        let (req, attack, completes) = (&v["request"], v["attack"] == true, v["completes"] == true);
        if features {
            // free challenges for what does not complete, unaffordable ones for the rest: the policy, not the model, decides
            eng.policy = at::AuthPolicy { efficacy: [1.0; 4], friction: [if completes { 1e18 } else { 0.0 }; 4], block_min_p: 2.0, ..Default::default() };
        }
        let id = i.to_string();
        let r = eng.authenticate(req, id.clone());
        let challenge = r["challenge_type"].as_str().unwrap_or("");
        let passed = if features { completes } else { v["passes"][challenge] == true };
        if r["decision"] == "challenge" {
            eng.verify_challenge(&id, passed);
        }
        let head = format!("{},{}", attack as u8, v["scenario"].as_str().unwrap_or(""));
        if features {
            let f: Vec<String> = at::SPEC.iter().map(|s| r["features"][s.0].as_f64().map(|x| x.to_string()).unwrap_or_default()).collect();
            writeln!(out, "{head},{}", f.join(","))?;
        } else {
            let stopped = r["decision"] == "block" || (r["decision"] == "challenge" && !passed);
            writeln!(out, "{head},{},{},{challenge},{},{}", r["risk_score"], r["decision"].as_str().unwrap(), stopped as u8, r["features"]["device_new"])?;
        }
    }
    Ok(())
}

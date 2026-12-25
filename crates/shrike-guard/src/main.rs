use shrike_guard::{run_compliance_check, run_fact_check, GuardRequest};
use std::io::{self, Read};

fn main() {
    let mut input = String::new();
    if let Err(err) = io::stdin().read_to_string(&mut input) {
        eprintln!("shrike-guard stdin error: {err}");
        std::process::exit(1);
    }

    let req: GuardRequest = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("shrike-guard invalid JSON request: {err}");
            std::process::exit(1);
        }
    };

    let output = match req {
        GuardRequest::FactCheck {
            repo_root,
            locations,
        } => serde_json::to_string_pretty(&run_fact_check(&repo_root, &locations)).unwrap(),
        GuardRequest::ComplianceCheck { fields } => {
            serde_json::to_string_pretty(&run_compliance_check(&fields)).unwrap()
        }
    };

    println!("{output}");
}

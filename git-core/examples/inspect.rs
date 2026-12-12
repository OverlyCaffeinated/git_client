//! Dev helper: print a repository snapshot as JSON.
//! `cargo run -p git-core --example inspect -- /path/to/repo`

use std::env;

fn main() {
    let path = env::args().nth(1).expect("usage: inspect <repo path>");
    match git_core::GitRepo::open(&path).and_then(|r| r.snapshot()) {
        Ok(snapshot) => {
            println!("{}", serde_json::to_string_pretty(&snapshot).unwrap());
        }
        Err(err) => {
            eprintln!("ERROR: {}", err);
            std::process::exit(1);
        }
    }
}

use shrike_indexer::{index_repository, IndexOptions};
use std::env;
use std::path::PathBuf;

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut root: Option<PathBuf> = None;
    let mut ignore_globs = Vec::new();
    let mut max_depth = 6usize;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => {
                i += 1;
                if let Some(val) = args.get(i) {
                    root = Some(PathBuf::from(val));
                }
            }
            "--ignore" => {
                i += 1;
                if let Some(val) = args.get(i) {
                    ignore_globs.push(val.clone());
                }
            }
            "--max-depth" => {
                i += 1;
                if let Some(val) = args.get(i) {
                    if let Ok(parsed) = val.parse::<usize>() {
                        max_depth = parsed;
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }

    let Some(root) = root else {
        eprintln!("Usage: shrike-indexer --root <dir> [--ignore <glob>...] [--max-depth <n>]");
        std::process::exit(1);
    };

    match index_repository(&IndexOptions {
        root,
        ignore_globs,
        max_depth,
    }) {
        Ok(units) => {
            println!("{}", serde_json::to_string_pretty(&units).unwrap());
        }
        Err(err) => {
            eprintln!("shrike-indexer error: {err}");
            std::process::exit(1);
        }
    }
}

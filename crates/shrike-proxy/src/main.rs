use shrike_proxy::{serve_control, serve_proxy, ProxyStore};
use std::env;
use std::thread;

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut listen = "127.0.0.1:48080".to_string();
    let mut control = "127.0.0.1:48081".to_string();
    let mut redact = vec![
        "Authorization".to_string(),
        "Cookie".to_string(),
        "Set-Cookie".to_string(),
        "X-API-Key".to_string(),
    ];

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--listen" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    listen = v.clone();
                }
            }
            "--control" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    control = v.clone();
                }
            }
            "--redact-header" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    redact.push(v.clone());
                }
            }
            _ => {}
        }
        i += 1;
    }

    let store = ProxyStore::new(redact);
    let control_store = store.clone();
    let control_addr = control.clone();
    thread::spawn(move || {
        if let Err(err) = serve_control(&control_addr, control_store) {
            eprintln!("shrike-proxy control server error: {err}");
            std::process::exit(1);
        }
    });

    eprintln!("shrike-proxy listening on {listen} (control API: {control})");
    if let Err(err) = serve_proxy(&listen, store) {
        eprintln!("shrike-proxy proxy server error: {err}");
        std::process::exit(1);
    }
}

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeRecord {
    pub exchange_id: String,
    pub method: String,
    pub url: String,
    pub host: String,
    pub status: u16,
    pub duration_ms: u64,
    pub request_headers: BTreeMap<String, String>,
    pub response_headers: BTreeMap<String, String>,
    pub request_body_preview: String,
    pub response_body_preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_request: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReplayOverrides {
    pub path: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaceBurstRequest {
    pub host: String,
    pub port: u16,
    pub raw_http_request: String,
    pub concurrency: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaceBurstItem {
    pub index: usize,
    pub exchange_id: String,
    pub status: u16,
    pub duration_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaceBurstResponse {
    pub mode: String,
    pub concurrency: usize,
    pub status_counts: BTreeMap<String, usize>,
    pub exchange_ids: Vec<String>,
    pub items: Vec<RaceBurstItem>,
}

#[derive(Clone)]
pub struct ProxyStore {
    next_id: Arc<AtomicU64>,
    exchanges: Arc<Mutex<Vec<ExchangeRecord>>>,
    redact_headers: Arc<Vec<String>>,
}

impl ProxyStore {
    pub fn new(redact_headers: Vec<String>) -> Self {
        Self {
            next_id: Arc::new(AtomicU64::new(1)),
            exchanges: Arc::new(Mutex::new(Vec::new())),
            redact_headers: Arc::new(
                redact_headers
                    .into_iter()
                    .map(|h| h.to_lowercase())
                    .collect(),
            ),
        }
    }

    pub fn alloc_id(&self) -> String {
        self.next_id.fetch_add(1, Ordering::SeqCst).to_string()
    }

    pub fn redact_header(&self, key: &str, value: &str) -> String {
        if self.redact_headers.contains(&key.to_lowercase()) {
            "[REDACTED]".to_string()
        } else {
            value.to_string()
        }
    }

    pub fn record(&self, rec: ExchangeRecord) {
        if let Ok(mut list) = self.exchanges.lock() {
            list.push(rec);
        }
    }

    pub fn list(&self, limit: usize) -> Vec<ExchangeRecord> {
        let Ok(list) = self.exchanges.lock() else {
            return Vec::new();
        };
        let len = list.len();
        let start = len.saturating_sub(limit);
        list[start..].to_vec()
    }

    pub fn get(&self, id: &str) -> Option<ExchangeRecord> {
        let list = self.exchanges.lock().ok()?;
        list.iter().find(|e| e.exchange_id == id).cloned()
    }
}

fn parse_status_code(raw_resp: &[u8]) -> u16 {
    let text = String::from_utf8_lossy(raw_resp);
    text.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0)
}

fn read_http_message(stream: &mut TcpStream) -> Vec<u8> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut header_end: Option<usize> = None;
    let mut content_length: Option<usize> = None;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let end = pos + 4;
                        header_end = Some(end);
                        let hdr = String::from_utf8_lossy(&buf[..end]);
                        for line in hdr.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("content-length") {
                                    content_length = v.trim().parse::<usize>().ok();
                                }
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    let body_len = buf.len().saturating_sub(end);
                    match content_length {
                        Some(expected) if body_len >= expected => break,
                        None if buf.windows(4).any(|w| w == b"\r\n\r\n") && chunk.len() > n => break,
                        _ => {}
                    }
                }
            }
            Err(_) => break,
        }
    }
    buf
}

/// Real HTTP/1.1 Last-Byte Sync barrier engine.
/// Opens `concurrency` TCP connections, sends all bytes except the final byte of each request,
/// aligns all worker threads on `std::sync::Barrier`, and releases the final byte simultaneously.
pub fn run_h1_last_byte_burst(store: &ProxyStore, req: &RaceBurstRequest) -> RaceBurstResponse {
    let count = req.concurrency.clamp(2, 50);
    let raw_bytes = req.raw_http_request.as_bytes();
    let split_at = raw_bytes.len().saturating_sub(1);
    let prefix = Arc::new(raw_bytes[..split_at].to_vec());
    let last_byte = Arc::new(raw_bytes[split_at..].to_vec());
    let addr = format!("{}:{}", req.host, req.port);
    let barrier = Arc::new(Barrier::new(count));

    let mut handles = Vec::with_capacity(count);
    for idx in 0..count {
        let addr_c = addr.clone();
        let prefix_c = Arc::clone(&prefix);
        let last_c = Arc::clone(&last_byte);
        let barrier_c = Arc::clone(&barrier);
        let store_c = store.clone();

        handles.push(thread::spawn(move || {
            let exchange_id = store_c.alloc_id();
            let mut stream = match TcpStream::connect(&addr_c) {
                Ok(s) => s,
                Err(err) => {
                    barrier_c.wait();
                    return RaceBurstItem {
                        index: idx,
                        exchange_id,
                        status: 0,
                        duration_ms: 0,
                        error: Some(err.to_string()),
                    };
                }
            };
            let _ = stream.set_nodelay(true);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));

            if !prefix_c.is_empty() {
                if let Err(err) = stream.write_all(&prefix_c).and_then(|_| stream.flush()) {
                    barrier_c.wait();
                    return RaceBurstItem {
                        index: idx,
                        exchange_id,
                        status: 0,
                        duration_ms: 0,
                        error: Some(err.to_string()),
                    };
                }
            }

            // Synchronize all connections right before releasing the final byte
            barrier_c.wait();
            let started = Instant::now();
            if let Err(err) = stream.write_all(&last_c).and_then(|_| stream.flush()) {
                return RaceBurstItem {
                    index: idx,
                    exchange_id,
                    status: 0,
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(err.to_string()),
                };
            }

            let resp = read_http_message(&mut stream);
            let duration_ms = started.elapsed().as_millis() as u64;
            let status = parse_status_code(&resp);
            let body_preview = String::from_utf8_lossy(&resp)
                .chars()
                .take(512)
                .collect::<String>();

            store_c.record(ExchangeRecord {
                exchange_id: exchange_id.clone(),
                method: "RACE".to_string(),
                url: format!("http://{addr_c}"),
                host: addr_c.clone(),
                status,
                duration_ms,
                request_headers: BTreeMap::new(),
                response_headers: BTreeMap::new(),
                request_body_preview: format!("last-byte-sync #{idx}"),
                response_body_preview: body_preview,
                raw_request: None,
            });

            RaceBurstItem {
                index: idx,
                exchange_id,
                status,
                duration_ms,
                error: None,
            }
        }));
    }

    let mut items = Vec::with_capacity(count);
    let mut status_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut exchange_ids = Vec::with_capacity(count);

    for h in handles {
        if let Ok(item) = h.join() {
            *status_counts.entry(item.status.to_string()).or_insert(0) += 1;
            exchange_ids.push(item.exchange_id.clone());
            items.push(item);
        }
    }
    items.sort_by_key(|i| i.index);

    RaceBurstResponse {
        mode: "h1_last_byte".to_string(),
        concurrency: count,
        status_counts,
        exchange_ids,
        items,
    }
}

fn write_json_response(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn build_replayed_request(original_raw: &str, overrides: &ReplayOverrides) -> (String, String, String) {
    let (head, orig_body) = original_raw
        .split_once("\r\n\r\n")
        .unwrap_or((original_raw, ""));
    let mut head_lines = head.lines();
    let req_line = head_lines.next().unwrap_or("GET / HTTP/1.1");
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().unwrap_or("GET").to_string();
    let orig_path = req_parts.next().unwrap_or("/");
    let version = req_parts.next().unwrap_or("HTTP/1.1");
    let target_path = overrides.path.as_deref().unwrap_or(orig_path).to_string();

    let mut headers: Vec<(String, String)> = Vec::new();
    for line in head_lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }

    if let Some(ov_headers) = &overrides.headers {
        for (k, v) in ov_headers {
            if let Some(existing) = headers.iter_mut().find(|(ek, _)| ek.eq_ignore_ascii_case(k)) {
                existing.1 = v.clone();
            } else {
                headers.push((k.clone(), v.clone()));
            }
        }
    }

    let body = overrides.body.as_deref().unwrap_or(orig_body);
    if !body.is_empty() || overrides.body.is_some() {
        let len_str = body.len().to_string();
        if let Some(cl) = headers.iter_mut().find(|(ek, _)| ek.eq_ignore_ascii_case("content-length")) {
            cl.1 = len_str;
        } else {
            headers.push(("Content-Length".to_string(), len_str));
        }
    }

    let mut rebuilt = format!("{method} {target_path} {version}\r\n");
    for (k, v) in &headers {
        rebuilt.push_str(&format!("{k}: {v}\r\n"));
    }
    rebuilt.push_str("\r\n");
    rebuilt.push_str(body);

    (rebuilt, method, target_path)
}

pub fn replay_exchange(
    store: &ProxyStore,
    source_id: &str,
    overrides: &ReplayOverrides,
) -> Result<ExchangeRecord, String> {
    let source = store
        .get(source_id)
        .ok_or_else(|| format!("Exchange '{source_id}' not found"))?;
    let raw_req = source
        .raw_request
        .as_deref()
        .ok_or_else(|| format!("Exchange '{source_id}' has no stored raw request for replay"))?;

    let (rebuilt_raw, method, target_path) = build_replayed_request(raw_req, overrides);
    let upstream_addr = if source.host.contains(':') {
        source.host.clone()
    } else {
        format!("{}:80", source.host)
    };

    let started = Instant::now();
    let mut upstream = TcpStream::connect(&upstream_addr)
        .map_err(|e| format!("Failed to connect upstream {upstream_addr}: {e}"))?;
    upstream
        .write_all(rebuilt_raw.as_bytes())
        .and_then(|_| upstream.flush())
        .map_err(|e| format!("Failed to send replayed request: {e}"))?;

    let resp = read_http_message(&mut upstream);
    let duration_ms = started.elapsed().as_millis() as u64;
    let status = parse_status_code(&resp);
    let resp_text = String::from_utf8_lossy(&resp);

    let mut req_headers = BTreeMap::new();
    for line in rebuilt_raw.split_once("\r\n\r\n").map(|(h, _)| h).unwrap_or("").lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            req_headers.insert(k.trim().to_string(), store.redact_header(k.trim(), v.trim()));
        }
    }
    let mut resp_headers = BTreeMap::new();
    for line in resp_text.lines().skip(1) {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            resp_headers.insert(k.trim().to_string(), store.redact_header(k.trim(), v.trim()));
        }
    }

    let rec = ExchangeRecord {
        exchange_id: store.alloc_id(),
        method,
        url: target_path,
        host: source.host.clone(),
        status,
        duration_ms,
        request_headers: req_headers,
        response_headers: resp_headers,
        request_body_preview: rebuilt_raw.chars().take(512).collect(),
        response_body_preview: resp_text.chars().take(512).collect(),
        raw_request: Some(rebuilt_raw),
    };
    store.record(rec.clone());
    Ok(rec)
}

pub fn handle_control_connection(mut stream: TcpStream, store: &ProxyStore) {
    let raw = read_http_message(&mut stream);
    let text = String::from_utf8_lossy(&raw);
    let mut lines = text.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    if method == "GET" && path == "/health" {
        write_json_response(&mut stream, "200 OK", r#"{"ok":true,"service":"shrike-proxy"}"#);
        return;
    }

    if method == "POST" && path.starts_with("/api/exchanges/") && path.ends_with("/replay") {
        let id = path
            .trim_start_matches("/api/exchanges/")
            .trim_end_matches("/replay");
        let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("{}");
        let overrides: ReplayOverrides = if body.trim().is_empty() {
            ReplayOverrides::default()
        } else {
            serde_json::from_str(body).unwrap_or_default()
        };
        match replay_exchange(store, id, &overrides) {
            Ok(rec) => write_json_response(&mut stream, "200 OK", &serde_json::to_string(&rec).unwrap()),
            Err(err) => {
                let msg = serde_json::json!({ "error": err });
                write_json_response(&mut stream, "404 Not Found", &msg.to_string());
            }
        }
        return;
    }

    if method == "GET" && path.starts_with("/api/exchanges") {
        if let Some(id) = path.strip_prefix("/api/exchanges/") {
            match store.get(id) {
                Some(rec) => write_json_response(&mut stream, "200 OK", &serde_json::to_string(&rec).unwrap()),
                None => write_json_response(&mut stream, "404 Not Found", r#"{"error":"not_found"}"#),
            }
        } else {
            let list = store.list(100);
            write_json_response(&mut stream, "200 OK", &serde_json::to_string(&list).unwrap());
        }
        return;
    }

    if method == "POST" && path == "/api/race/burst" {
        let body = text.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");
        match serde_json::from_str::<RaceBurstRequest>(body) {
            Ok(req) => {
                let result = run_h1_last_byte_burst(store, &req);
                write_json_response(&mut stream, "200 OK", &serde_json::to_string(&result).unwrap());
            }
            Err(err) => {
                let msg = serde_json::json!({ "error": format!("invalid request: {err}") });
                write_json_response(&mut stream, "400 Bad Request", &msg.to_string());
            }
        }
        return;
    }

    write_json_response(&mut stream, "404 Not Found", r#"{"error":"unknown_route"}"#);
}

pub fn serve_control(addr: &str, store: ProxyStore) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr)?;
    for conn in listener.incoming().flatten() {
        let s = store.clone();
        thread::spawn(move || handle_control_connection(conn, &s));
    }
    Ok(())
}

pub fn serve_proxy(addr: &str, store: ProxyStore) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr)?;
    for conn in listener.incoming().flatten() {
        let s = store.clone();
        thread::spawn(move || handle_proxy_connection(conn, &s));
    }
    Ok(())
}

fn handle_proxy_connection(mut client: TcpStream, store: &ProxyStore) {
    let raw = read_http_message(&mut client);
    if raw.is_empty() {
        return;
    }
    let started = Instant::now();
    let text = String::from_utf8_lossy(&raw);
    let mut lines = text.lines();
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let target_url = parts.next().unwrap_or("/").to_string();

    let mut host_header = String::new();
    let mut req_headers = BTreeMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("host") {
                host_header = val.to_string();
            }
            req_headers.insert(key.to_string(), store.redact_header(key, val));
        }
    }

    if host_header.is_empty() {
        write_json_response(&mut client, "400 Bad Request", r#"{"error":"missing_host"}"#);
        return;
    }
    let upstream_addr = if host_header.contains(':') {
        host_header.clone()
    } else {
        format!("{host_header}:80")
    };

    let Ok(mut upstream) = TcpStream::connect(&upstream_addr) else {
        write_json_response(&mut client, "502 Bad Gateway", r#"{"error":"upstream_connect_failed"}"#);
        return;
    };
    if upstream.write_all(&raw).and_then(|_| upstream.flush()).is_err() {
        write_json_response(&mut client, "502 Bad Gateway", r#"{"error":"upstream_write_failed"}"#);
        return;
    }

    let resp = read_http_message(&mut upstream);
    let status = parse_status_code(&resp);
    let duration_ms = started.elapsed().as_millis() as u64;
    let exchange_id = store.alloc_id();

    let resp_text = String::from_utf8_lossy(&resp);
    let mut resp_headers = BTreeMap::new();
    for line in resp_text.lines().skip(1) {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            resp_headers.insert(k.trim().to_string(), store.redact_header(k.trim(), v.trim()));
        }
    }

    store.record(ExchangeRecord {
        exchange_id: exchange_id.clone(),
        method,
        url: target_url,
        host: host_header,
        status,
        duration_ms,
        request_headers: req_headers,
        response_headers: resp_headers,
        request_body_preview: text.chars().take(512).collect(),
        response_body_preview: resp_text.chars().take(512).collect(),
        raw_request: Some(text.to_string()),
    });

    let _ = client.write_all(&resp);
    let _ = client.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn h1_last_byte_burst_hits_local_server_with_all_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let hit_counter = Arc::new(AtomicU64::new(0));
        let counter_c = Arc::clone(&hit_counter);

        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let c = Arc::clone(&counter_c);
                thread::spawn(move || {
                    let mut s = stream;
                    let _ = read_http_message(&mut s);
                    c.fetch_add(1, Ordering::SeqCst);
                    write_json_response(&mut s, "200 OK", r#"{"ok":true}"#);
                });
            }
        });

        let store = ProxyStore::new(vec!["Authorization".into(), "Cookie".into()]);
        let req = RaceBurstRequest {
            host: "127.0.0.1".into(),
            port,
            raw_http_request: format!(
                "POST /redeem HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            ),
            concurrency: 6,
        };

        let resp = run_h1_last_byte_burst(&store, &req);
        assert_eq!(resp.concurrency, 6, "resp={resp:?}");
        assert_eq!(resp.status_counts.get("200"), Some(&6), "resp={resp:?}");
        assert_eq!(resp.exchange_ids.len(), 6);
        assert_eq!(hit_counter.load(Ordering::SeqCst), 6);
        assert_eq!(store.list(10).len(), 6);
    }

    #[test]
    fn proxy_store_redacts_sensitive_headers() {
        let store = ProxyStore::new(vec!["Authorization".into(), "Set-Cookie".into()]);
        assert_eq!(store.redact_header("authorization", "Bearer secret"), "[REDACTED]");
        assert_eq!(store.redact_header("Content-Type", "application/json"), "application/json");
    }

    #[test]
    fn build_replayed_request_overrides_path_headers_and_body() {
        let orig = "POST /orders/1/pay HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nAuthorization: Bearer user_a\r\nContent-Length: 10\r\n\r\n{\"a\":1234}";
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer user_b".into());
        let (rebuilt, method, path) = build_replayed_request(
            orig,
            &ReplayOverrides {
                path: Some("/orders/2/pay".into()),
                headers: Some(headers),
                body: Some("{\"b\":99}".into()),
            },
        );
        assert_eq!(method, "POST");
        assert_eq!(path, "/orders/2/pay");
        assert!(rebuilt.starts_with("POST /orders/2/pay HTTP/1.1\r\n"));
        assert!(rebuilt.contains("Authorization: Bearer user_b\r\n"));
        assert!(rebuilt.contains("Content-Length: 8\r\n"));
        assert!(rebuilt.ends_with("\r\n\r\n{\"b\":99}"));
    }
}

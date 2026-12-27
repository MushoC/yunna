//! Yunna native desktop shell (Option A):
//! - Top-right Menu Bar / System Tray live status summary (compute route + 24h spend/tokens)
//! - Native main window (`Close` hides to Menu Bar; Dock click or Tray `打开主看板` restores)
//! - Auto-attaches to existing `127.0.0.1:18900` daemon or spawns/reaps a managed child server
//! - Strict loopback navigation boundary (`127.0.0.1` / `localhost` on configured port only)

use serde_json::Value;
use std::{
    env,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{
    App, AppHandle, Manager, RunEvent, Url, WebviewUrl, WindowEvent,
    image::Image,
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::TrayIconBuilder,
    webview::{NewWindowResponse, WebviewWindowBuilder},
};

const MAIN: &str = "main";
const DEFAULT_PORT: u16 = 18900;
const TRAY_TEMPLATE_RGBA: &[u8] = include_bytes!("../icons/tray-template.rgba");

struct ManagedDaemon {
    child: Mutex<Option<Child>>,
    wake: Arc<(Mutex<u64>, Condvar)>,
}

impl ManagedDaemon {
    fn stop(&self) {
        if let Ok(mut slot) = self.child.lock()
            && let Some(mut child) = slot.take()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    fn nudge_refresh(&self) {
        let (lock, cvar) = &*self.wake;
        if let Ok(mut seq) = lock.lock() {
            *seq = seq.wrapping_add(1);
            cvar.notify_all();
        }
    }
}

impl Drop for ManagedDaemon {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn configured_port() -> u16 {
    env::var("YUNNA_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_PORT)
}

pub fn is_allowed_navigation(raw: &str, port: u16) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.as_str() == "about:blank" {
        return true;
    }
    match (url.scheme(), url.host_str(), url.port_or_known_default()) {
        ("tauri", Some("localhost"), _) | ("http", Some("tauri.localhost"), _) => true,
        ("http", Some("127.0.0.1" | "localhost"), Some(p)) => p == port,
        _ => false,
    }
}

fn is_external_http(raw: &str, port: u16) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https") && !is_allowed_navigation(raw, port)
}

fn open_in_browser(url: String) {
    let (program, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
        ("/usr/bin/open", &[])
    } else if cfg!(windows) {
        ("rundll32", &["url.dll,FileProtocolHandler"])
    } else {
        ("xdg-open", &[])
    };
    thread::spawn(move || {
        let _ = Command::new(program).args(args).arg(&url).status();
    });
}

/// Minimal zero-dependency HTTP/1.1 GET over loopback (`127.0.0.1:<port>`).
fn loopback_get_json(port: u16, path: &str, read_timeout_ms: u64) -> Option<Value> {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(read_timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;

    let mut buf = Vec::with_capacity(8192);
    stream.take(512 * 1024).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status_ok = head
        .lines()
        .next()
        .is_some_and(|line| line.contains(" 200 "));
    if !status_ok {
        return None;
    }
    let trimmed = body.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    // Handle chunked transfer-encoding if Node emits chunk lengths
    let decoded = decode_chunked(body)?;
    serde_json::from_str::<Value>(&decoded).ok()
}

fn decode_chunked(raw: &str) -> Option<String> {
    let mut rest = raw;
    let mut out = String::new();
    loop {
        let (len_line, after_len) = rest.split_once("\r\n")?;
        let size_hex = len_line.split(';').next()?.trim();
        let size = usize::from_str_radix(size_hex, 16).ok()?;
        if size == 0 {
            return Some(out);
        }
        if after_len.len() < size + 2 {
            return None;
        }
        out.push_str(&after_len[..size]);
        rest = &after_len[size + 2..];
    }
}

fn is_yunna_healthy(port: u16) -> bool {
    loopback_get_json(port, "/api/v1/health", 500).is_some_and(|v| {
        v.get("ok").and_then(Value::as_bool) == Some(true)
            && v.get("service").and_then(Value::as_str) == Some("yunna")
    })
}

fn enriched_path(home: Option<&Path>) -> String {
    let mut dirs = Vec::new();
    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
    }
    if cfg!(target_os = "macos") {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    if let Some(existing) = env::var_os("PATH") {
        for p in env::split_paths(&existing) {
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
    }
    env::join_paths(dirs)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn find_executable(names: &[&str], search_path: &str) -> Option<PathBuf> {
    for dir in env::split_paths(search_path) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_bundled_or_dev_entry(app: &App) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("yunna").join("bin").join("yunna.mjs");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|root| root.join("bin").join("yunna.mjs"))?;
    dev.is_file().then_some(dev)
}

fn ensure_daemon(app: &App, port: u16) -> Option<Child> {
    if is_yunna_healthy(port) {
        return None;
    }
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let path_env = enriched_path(home.as_deref());
    let port_str = port.to_string();

    let mut cmd = if let Some(entry) = find_bundled_or_dev_entry(app)
        && let Some(node) = find_executable(
            if cfg!(windows) { &["node.exe"] } else { &["node"] },
            &path_env,
        )
    {
        let mut c = Command::new(node);
        c.arg(entry);
        c
    } else if let Some(yunna_bin) = find_executable(
        if cfg!(windows) { &["yunna.cmd", "yunna.exe", "yunna"] } else { &["yunna"] },
        &path_env,
    ) {
        Command::new(yunna_bin)
    } else {
        return None;
    };

    cmd.args(["--no-open", "--port", &port_str])
        .env("PATH", &path_env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if is_yunna_healthy(port) {
            return Some(child);
        }
        if let Ok(Some(_)) = child.try_wait() {
            return None;
        }
        thread::sleep(Duration::from_millis(120));
    }
    Some(child)
}

pub fn format_tray_summaries(health_ok: bool, port: u16, fleet: Option<&Value>, board: Option<&Value>) -> (String, String, String) {
    let status = if health_ok {
        format!("● Yunna 在线 · 127.0.0.1:{port}")
    } else {
        format!("○ Yunna 未就绪 · 127.0.0.1:{port}")
    };

    let compute = fleet
        .and_then(|f| {
            let rec = f.get("recommendation")?;
            let target_id = rec.get("target_id").and_then(Value::as_str)?;
            let mode = rec.get("mode").and_then(Value::as_str).unwrap_or("direct");
            let prefix = match mode {
                "wait" => "算力预排",
                "relay" => "算力接力",
                _ => "算力首选",
            };
            let label = f
                .get("devices")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .chain(
                    f.get("pools")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten(),
                )
                .chain(
                    f.get("services")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten(),
                )
                .find(|node| node.get("id").and_then(Value::as_str) == Some(target_id))
                .and_then(|node| node.get("label").and_then(Value::as_str))
                .unwrap_or(target_id);
            Some(format!("{prefix}：{label}"))
        })
        .unwrap_or_else(|| "算力调度：点击打开看板查看".to_string());

    let usage = board
        .and_then(|b| {
            let totals = b.get("totals")?;
            let api = totals.get("api_cost_usd").and_then(Value::as_f64).unwrap_or(0.0);
            let sub = totals.get("sub_cost_usd").and_then(Value::as_f64).unwrap_or(0.0);
            let tokens = totals.get("total_tokens").and_then(Value::as_f64).unwrap_or(0.0);
            let tok_m = tokens / 1_000_000.0;
            if api > 0.005 {
                Some(format!("近 24h：API ${api:.2} · 折算 ${sub:.2} · {tok_m:.1}M Token"))
            } else {
                Some(format!("近 24h：订阅折算 ${sub:.2} · {tok_m:.1}M Token"))
            }
        })
        .unwrap_or_else(|| "近 24h 账本：正在同步…".to_string());

    (status, compute, usage)
}

fn spawn_tray_poller(
    port: u16,
    wake: Arc<(Mutex<u64>, Condvar)>,
    status_item: MenuItem<tauri::Wry>,
    compute_item: MenuItem<tauri::Wry>,
    usage_item: MenuItem<tauri::Wry>,
) {
    thread::spawn(move || {
        let mut seen = 0u64;
        loop {
            let ok = is_yunna_healthy(port);
            let fleet = ok.then(|| loopback_get_json(port, "/api/v1/fleet?workload=blender_3d", 3500)).flatten();
            let board = ok.then(|| loopback_get_json(port, "/api/v1/board/summary?hours=24", 2000)).flatten();
            let (s, c, u) = format_tray_summaries(ok, port, fleet.as_ref(), board.as_ref());
            let _ = status_item.set_text(s);
            let _ = compute_item.set_text(c);
            let _ = usage_item.set_text(u);

            let (lock, cvar) = &*wake;
            if let Ok(guard) = lock.lock() {
                let res = cvar.wait_timeout_while(guard, Duration::from_secs(25), |seq| *seq == seen);
                if let Ok((guard_after, _)) = res {
                    seen = *guard_after;
                }
            } else {
                thread::sleep(Duration::from_secs(25));
            }
        }
    });
}

fn open_window(app: &App, port: u16) -> tauri::Result<()> {
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN)
        .expect("main window config required")
        .clone();
    let live_url = Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid loopback url");
    config.url = WebviewUrl::External(live_url);

    WebviewWindowBuilder::from_config(app, &config)?
        .on_navigation(move |url| {
            let raw = url.as_str();
            if is_external_http(raw, port) {
                open_in_browser(raw.to_string());
                return false;
            }
            is_allowed_navigation(raw, port)
        })
        .on_new_window(move |url, _| {
            let raw = url.as_str();
            if is_external_http(raw, port) {
                open_in_browser(raw.to_string());
            }
            NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hang_tray(app: &App, port: u16, wake: Arc<(Mutex<u64>, Condvar)>) -> tauri::Result<()> {
    let status_item = MenuItemBuilder::with_id("status", format!("● Yunna · 127.0.0.1:{port}"))
        .enabled(false)
        .build(app)?;
    let compute_item = MenuItemBuilder::with_id("compute", "算力首选：正在探测…")
        .enabled(false)
        .build(app)?;
    let usage_item = MenuItemBuilder::with_id("usage", "近 24h 账本：正在读取…")
        .enabled(false)
        .build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&status_item)
        .item(&compute_item)
        .item(&usage_item)
        .separator()
        .text("show", "打开主看板")
        .text("refresh", "立即刷新状态")
        .text("browser", "在浏览器中打开")
        .separator()
        .text("quit", "退出 Yunna")
        .build()?;

    let tray_icon = Image::new_owned(TRAY_TEMPLATE_RGBA.to_vec(), 44, 44);
    TrayIconBuilder::new()
        .icon_templated(tray_icon)
        .tooltip("Yunna — 多 AI 追溯与算力调度")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "refresh" => {
                app.state::<ManagedDaemon>().nudge_refresh();
            }
            "browser" => open_in_browser(format!("http://127.0.0.1:{port}/")),
            "quit" => {
                app.state::<ManagedDaemon>().stop();
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    spawn_tray_poller(port, wake, status_item, compute_item, usage_item);
    Ok(())
}

pub fn run() {
    let port = configured_port();
    tauri::Builder::default()
        .setup(move |app| {
            let child = ensure_daemon(app, port);
            let wake = Arc::new((Mutex::new(0u64), Condvar::new()));
            app.manage(ManagedDaemon {
                child: Mutex::new(child),
                wake: Arc::clone(&wake),
            });
            open_window(app, port)?;
            hang_tray(app, port, wake)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to start Yunna desktop shell")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                show_main(app);
            }
            RunEvent::Exit => {
                app.state::<ManagedDaemon>().stop();
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn allows_only_configured_loopback_and_internal_origins() {
        assert!(is_allowed_navigation("http://127.0.0.1:18900/", 18900));
        assert!(is_allowed_navigation("http://127.0.0.1:18900/api/v1/stream", 18900));
        assert!(is_allowed_navigation("http://localhost:18900/?tab=events", 18900));
        assert!(is_allowed_navigation("tauri://localhost/index.html", 18900));
        assert!(is_allowed_navigation("http://tauri.localhost/", 18900));
        assert!(is_allowed_navigation("about:blank", 18900));

        assert!(!is_allowed_navigation("http://127.0.0.1:9999/", 18900));
        assert!(!is_allowed_navigation("https://evil.example/", 18900));
        assert!(!is_allowed_navigation("http://127.0.0.1.evil.example:18900/", 18900));
        assert!(!is_allowed_navigation("javascript:alert(1)", 18900));
        assert!(!is_allowed_navigation("file:///etc/passwd", 18900));
    }

    #[test]
    fn formats_live_menu_bar_summaries_cleanly() {
        let fleet = json!({
            "recommendation": { "target_id": "render_box", "mode": "direct" },
            "devices": [{ "id": "render_box", "label": "RenderBox" }],
            "pools": [],
            "services": []
        });
        let board = json!({
            "totals": {
                "api_cost_usd": 0.0,
                "sub_cost_usd": 42.5,
                "total_tokens": 128_400_000.0
            }
        });
        let (s, c, u) = format_tray_summaries(true, 18900, Some(&fleet), Some(&board));
        assert_eq!(s, "● Yunna 在线 · 127.0.0.1:18900");
        assert_eq!(c, "算力首选：RenderBox");
        assert_eq!(u, "近 24h：订阅折算 $42.50 · 128.4M Token");
    }
}

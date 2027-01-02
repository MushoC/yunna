//! Yunna native desktop shell (Option A):
//! - Top-right Menu Bar / System Tray live status summary (compute route + 24h spend/tokens)
//! - Native main window (`Close` destroys the WebView and leaves the Menu Bar; Dock click or Tray `打开主看板` rebuilds it)
//! - Auto-attaches to existing `127.0.0.1:18900` daemon or spawns a managed child server that exits with this process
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
    App, AppHandle, LogicalPosition, LogicalSize, Manager, RunEvent, Url, WebviewUrl, WindowEvent,
    image::Image,
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, WebviewWindowBuilder},
};

const MAIN: &str = "main";
const DEFAULT_PORT: u16 = 18900;
const TRAY_TEMPLATE_RGBA: &[u8] = include_bytes!("../icons/tray-template.rgba");

/// Opening the menu refreshes it at once; between openings only the ledger line is kept roughly current.
const TRAY_IDLE_REFRESH: Duration = Duration::from_secs(600);

type Frame = (LogicalPosition<f64>, LogicalSize<f64>);

struct Shell {
    port: u16,
    child: Mutex<Option<Child>>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    /// Frame of the last closed window. Held while a window is built, so two quick clicks build one.
    frame: Mutex<Option<Frame>>,
}

impl Shell {
    /// Closing stdin asks the daemon to close SQLite and exit; kill it only if it does not within 2 s.
    fn stop(&self) {
        let Some(mut child) = self.child.lock().ok().and_then(|mut slot| slot.take()) else {
            return;
        };
        drop(child.stdin.take());
        for _ in 0..100 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    fn nudge_refresh(&self) {
        let (lock, cvar) = &*self.wake;
        if let Ok(mut seq) = lock.lock() {
            *seq = seq.wrapping_add(1);
            cvar.notify_all();
        }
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

/// Minimal zero-dependency GET over loopback (`127.0.0.1:<port>`). HTTP/1.0, so the body is never chunked.
fn loopback_get_json(port: u16, path: &str, read_timeout_ms: u64) -> Option<Value> {
    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(read_timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;

    let mut buf = Vec::with_capacity(8192);
    stream.take(4 * 1024 * 1024).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status_ok = head
        .lines()
        .next()
        .is_some_and(|line| line.contains(" 200 "));
    if !status_ok {
        return None;
    }
    serde_json::from_str(body).ok()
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
    if cfg!(windows) {
        if let Some(appdata) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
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

pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn read_pkg_version(entry: &Path) -> Option<(u64, u64, u64)> {
    let pkg_path = entry.parent()?.parent()?.join("package.json");
    let raw = std::fs::read_to_string(pkg_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    parse_semver(parsed.get("version")?.as_str()?)
}

fn find_global_yunna_entry(search_path: &str) -> Option<PathBuf> {
    let names: &[&str] = if cfg!(windows) {
        &["yunna.cmd", "yunna.ps1", "yunna"]
    } else {
        &["yunna"]
    };
    let bin = find_executable(names, search_path)?;
    if let Ok(resolved) = std::fs::canonicalize(&bin)
        && resolved.file_name().and_then(|n| n.to_str()) == Some("yunna.mjs")
        && resolved.is_file()
    {
        return Some(resolved);
    }
    let sibling = bin
        .parent()?
        .join("node_modules")
        .join("yunna")
        .join("bin")
        .join("yunna.mjs");
    sibling.is_file().then_some(sibling)
}

pub fn select_daemon_entry(bundled: Option<PathBuf>, global: Option<PathBuf>) -> Option<PathBuf> {
    match (bundled, global) {
        (Some(b), Some(g)) => {
            if let (Some(bv), Some(gv)) = (read_pkg_version(&b), read_pkg_version(&g))
                && gv > bv
            {
                return Some(g);
            }
            Some(b)
        }
        (Some(b), None) => Some(b),
        (None, Some(g)) => Some(g),
        (None, None) => None,
    }
}

fn find_bundled_or_dev_entry(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("yunna").join("bin").join("yunna.mjs");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    #[cfg(debug_assertions)]
    {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|root| root.join("bin").join("yunna.mjs"))?;
        return dev.is_file().then_some(dev);
    }
    #[cfg(not(debug_assertions))]
    None
}

fn ensure_daemon(app: &AppHandle, port: u16) -> Option<Child> {
    if is_yunna_healthy(port) {
        return None;
    }
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let path_env = enriched_path(home.as_deref());
    let port_str = port.to_string();

    let bundled = find_bundled_or_dev_entry(app);
    let chosen_entry = if cfg!(debug_assertions) {
        bundled
    } else {
        select_daemon_entry(bundled, find_global_yunna_entry(&path_env))
    };

    let mut cmd = if let Some(entry) = chosen_entry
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

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    // `Child` keeps the write end of stdin: when this process ends for any reason, the daemon sees EOF and exits.
    cmd.args(["--no-open", "--parent-stdin", "--port", &port_str])
        .env("PATH", &path_env)
        .stdin(Stdio::piped())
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
    format_tray_summaries_with_presence(health_ok, port, fleet, board, None)
}

pub fn format_tray_summaries_with_presence(
    health_ok: bool,
    port: u16,
    fleet: Option<&Value>,
    board: Option<&Value>,
    presence: Option<&Value>,
) -> (String, String, String) {
    let status = if !health_ok {
        format!("○ Yunna 未就绪 · 127.0.0.1:{port}")
    } else if let Some(p) = presence {
        let running = p.get("active_agents").and_then(Value::as_u64).unwrap_or(0);
        let awaiting = p.get("awaiting_owner").and_then(Value::as_u64).unwrap_or(0);
        let long_c = p.get("long_compute").and_then(Value::as_u64).unwrap_or(0);
        let interrupted = p.get("interrupted").and_then(Value::as_u64).unwrap_or(0);
        if interrupted > 0 {
            format!("⚠ Yunna · {interrupted} 异常中断 · {running} 执行中")
        } else if running > 0 || awaiting > 0 || long_c > 0 {
            let mut parts = Vec::new();
            if running > 0 {
                parts.push(format!("{running} 执行中"));
            }
            if long_c > 0 {
                parts.push(format!("{long_c} 长任务"));
            }
            if awaiting > 0 {
                parts.push(format!("{awaiting} 等拍板"));
            }
            format!("● Yunna 在线 · {}", parts.join(" · "))
        } else {
            format!("● Yunna 在线 · 127.0.0.1:{port}")
        }
    } else {
        format!("● Yunna 在线 · 127.0.0.1:{port}")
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
        let (lock, cvar) = &*wake;
        let mut seen = 0u64;
        let mut fleet = None;
        while let Ok(guard) = lock.lock()
            && let Ok((seq, wait)) = cvar.wait_timeout_while(guard, TRAY_IDLE_REFRESH, |seq| *seq == seen)
        {
            seen = *seq;
            drop(seq);
            let ok = is_yunna_healthy(port);
            let presence = ok.then(|| loopback_get_json(port, "/api/v1/presence", 1200)).flatten();
            let board = ok.then(|| loopback_get_json(port, "/api/v1/board/summary?window_hours=24", 2000)).flatten();
            let paint = |fleet: Option<&Value>| {
                let (s, c, u) = format_tray_summaries_with_presence(ok, port, fleet, board.as_ref(), presence.as_ref());
                let _ = status_item.set_text(s);
                let _ = compute_item.set_text(c);
                let _ = usage_item.set_text(u);
            };
            paint(fleet.as_ref());
            // Probing the fleet costs SSH to every machine, so it only happens when someone is looking.
            if ok && !wait.timed_out()
                && let Some(fresh) = loopback_get_json(port, "/api/v1/fleet?workload=blender_3d", 8000)
            {
                fleet = Some(fresh);
                paint(fleet.as_ref());
            }
        }
    });
}

fn open_window(app: &AppHandle, port: u16, frame: Option<Frame>) -> tauri::Result<()> {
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
    // Reopen where it was closed, unless that display is gone.
    if let Some((at, size)) = frame
        && let Ok(Some(_)) = app.monitor_from_point(at.x + size.width / 2.0, at.y + 8.0)
    {
        (config.x, config.y, config.width, config.height) = (Some(at.x), Some(at.y), size.width, size.height);
    }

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

/// Focuses the window. Without one it first starts the daemon if that is gone, then builds a window. On its own
/// thread: the daemon can take seconds, and building a WebView inside an event handler deadlocks on Windows.
fn show_main(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let shell = app.state::<Shell>();
        let Ok(frame) = shell.frame.lock() else { return };
        if app.get_webview_window(MAIN).is_none() {
            // A busy daemon misses the health probe. Starting a second one would replace, and so stop, our healthy one.
            let ours_runs = shell.child.lock().is_ok_and(|mut slot| {
                slot.as_mut().is_some_and(|child| matches!(child.try_wait(), Ok(None)))
            });
            if !ours_runs
                && let Some(child) = ensure_daemon(&app, shell.port)
                && let Ok(mut slot) = shell.child.lock()
            {
                *slot = Some(child);
            }
            shell.nudge_refresh();
            if let Err(err) = open_window(&app, shell.port, *frame) {
                eprintln!("[yunna] main window: {err}");
            }
        }
        if let Some(window) = app.get_webview_window(MAIN) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    });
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
        .text("teleport", "快速跳转 (⌥Y)")
        .text("refresh", "立即刷新状态")
        .text("browser", "在浏览器中打开")
        .separator()
        .text("quit", "退出 Yunna")
        .build()?;

    let tray_icon = Image::new_owned(TRAY_TEMPLATE_RGBA.to_vec(), 44, 44);
    TrayIconBuilder::new()
        .icon_templated(tray_icon)
        .tooltip("Yunna — 设备、Agent 与资源雷达")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "teleport" => open_in_browser(format!("http://127.0.0.1:{port}/?hud=1")),
            "refresh" => app.state::<Shell>().nudge_refresh(),
            "browser" => open_in_browser(format!("http://127.0.0.1:{port}/")),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { .. } = event {
                tray.app_handle().state::<Shell>().nudge_refresh();
            }
        })
        .build(app)?;

    spawn_tray_poller(port, wake, status_item, compute_item, usage_item);
    Ok(())
}

pub fn run() {
    let port = configured_port();
    tauri::Builder::default()
        .setup(move |app| {
            let wake = Arc::new((Mutex::new(0u64), Condvar::new()));
            app.manage(Shell { port, child: Mutex::new(None), wake: Arc::clone(&wake), frame: Mutex::new(None) });
            hang_tray(app, port, wake)?;
            show_main(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing destroys the window, so the renderer and its event stream end with it.
            if let WindowEvent::CloseRequested { .. } = event
                && let (Ok(scale), Ok(at), Ok(size)) = (window.scale_factor(), window.outer_position(), window.inner_size())
                && let Ok(mut frame) = window.state::<Shell>().frame.try_lock()
            {
                *frame = Some((at.to_logical(scale), size.to_logical(scale)));
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to start Yunna desktop shell")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                show_main(app);
            }
            // `None` means the last window closed; the menu bar stays. Quitting passes a code.
            RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            RunEvent::Exit => app.state::<Shell>().stop(),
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

        let presence = json!({
            "active_agents": 2,
            "awaiting_owner": 1,
            "long_compute": 0,
            "interrupted": 0,
            "mood": "focused"
        });
        let (sp, _, _) = format_tray_summaries_with_presence(true, 18900, Some(&fleet), Some(&board), Some(&presence));
        assert_eq!(sp, "● Yunna 在线 · 2 执行中 · 1 等拍板");
    }

    #[test]
    fn parses_semver_and_prefers_newer_global_entry() {
        assert_eq!(parse_semver("0.4.0"), Some((0, 4, 0)));
        assert_eq!(parse_semver("v1.12.3"), Some((1, 12, 3)));
        assert_eq!(parse_semver("0.4.0-beta.1"), None);
        assert_eq!(parse_semver("bad"), None);

        let root = env::temp_dir().join(format!("yunna-entry-test-{}", std::process::id()));
        let bundled_pkg = root.join("bundled");
        let global_pkg = root.join("global");
        let bundled_entry = bundled_pkg.join("bin").join("yunna.mjs");
        let global_entry = global_pkg.join("bin").join("yunna.mjs");
        std::fs::create_dir_all(bundled_entry.parent().unwrap()).unwrap();
        std::fs::create_dir_all(global_entry.parent().unwrap()).unwrap();
        std::fs::write(&bundled_entry, "").unwrap();
        std::fs::write(&global_entry, "").unwrap();

        std::fs::write(bundled_pkg.join("package.json"), r#"{"version":"0.4.0"}"#).unwrap();
        std::fs::write(global_pkg.join("package.json"), r#"{"version":"0.4.1"}"#).unwrap();
        assert_eq!(
            select_daemon_entry(Some(bundled_entry.clone()), Some(global_entry.clone())),
            Some(global_entry.clone())
        );

        std::fs::write(global_pkg.join("package.json"), r#"{"version":"0.4.0"}"#).unwrap();
        assert_eq!(
            select_daemon_entry(Some(bundled_entry.clone()), Some(global_entry.clone())),
            Some(bundled_entry.clone())
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}

use serde::Serialize;
use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, State};

struct ServerState {
    child: Mutex<Option<Child>>,
    port: Mutex<u16>,
}

#[derive(Serialize)]
struct LanInfo {
    port: u16,
    local_url: String,
    lan_urls: Vec<String>,
    online_url: String,
}

fn pick_port(preferred: u16) -> u16 {
    if TcpListener::bind(("0.0.0.0", preferred)).is_ok() {
        return preferred;
    }
    TcpListener::bind(("0.0.0.0", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(preferred)
}

fn lan_ips() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(ip) = local_ip_address::local_ip() {
        let s = ip.to_string();
        if !s.starts_with("127.") {
            out.push(s);
        }
    }
    // fallback: parse common interfaces via hostname is skipped; local_ip is usually enough
    out
}

fn resource_root(app: &tauri::AppHandle) -> std::path::PathBuf {
    // In dev, use current working dir; in bundle, use resource dir.
    if let Ok(dir) = app.path().resource_dir() {
        if dir.join("server").join("index.js").exists() {
            return dir;
        }
    }
    std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."))
}

#[tauri::command]
fn get_lan_info(state: State<ServerState>) -> LanInfo {
    let port = *state.port.lock().unwrap();
    let lan_urls = lan_ips().into_iter().map(|ip| format!("http://{}:{}", ip, port)).collect();
    LanInfo {
        port,
        local_url: format!("http://localhost:{}", port),
        lan_urls,
        online_url: String::new(),
    }
}

#[tauri::command]
fn start_local_server(app: tauri::AppHandle, state: State<ServerState>) -> Result<LanInfo, String> {
    let mut guard = state.child.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        // already running?
        if let Ok(None) = child.try_wait() {
            return Ok(get_lan_info(state.clone()));
        }
    }

    let port = pick_port(3000);
    {
        let mut p = state.port.lock().unwrap();
        *p = port;
    }

    let root = resource_root(&app);
    let server_entry = root.join("server").join("index.js");
    if !server_entry.exists() {
        return Err(format!("Server not found at {}", server_entry.display()));
    }

    // Prefer node from PATH
    let child = Command::new("node")
        .arg(&server_entry)
        .current_dir(&root)
        .env("PORT", port.to_string())
        .env("HOST", "0.0.0.0")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start node server: {}. Make sure Node.js is installed.", e))?;

    *guard = Some(child);
    drop(guard);

    Ok(get_lan_info(state))
}

#[tauri::command]
fn stop_local_server(state: State<ServerState>) -> Result<(), String> {
    let mut guard = state.child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    open::that(&url).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port = pick_port(3000);
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .manage(ServerState {
            child: Mutex::new(None),
            port: Mutex::new(port),
        })
        .invoke_handler(tauri::generate_handler![get_lan_info, start_local_server, stop_local_server, open_url])
        .setup(|app| {
            let handle = app.handle().clone();
            // Auto-start local server and navigate to it
            let state = app.state::<ServerState>();
            let port = {
                let mut p = state.port.lock().unwrap();
                let picked = pick_port(3000);
                *p = picked;
                picked
            };
            // try to start server
            let root = resource_root(&handle);
            let server_entry = root.join("server").join("index.js");
            if server_entry.exists() {
                if let Ok(child) = Command::new("node")
                    .arg(&server_entry)
                    .current_dir(&root)
                    .env("PORT", port.to_string())
                    .env("HOST", "0.0.0.0")
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    let st = app.state::<ServerState>();
                    *st.child.lock().unwrap() = Some(child);
                    // navigate main window to local server
                    if let Some(win) = app.get_webview_window("main") {
                        let url = format!("http://localhost:{}", port);
                        let _ = win.eval(&format!("window.location.replace('{}')", url));
                    }
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

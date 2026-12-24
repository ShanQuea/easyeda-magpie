#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct Backend(Mutex<Option<Child>>);

fn locate(app: &AppHandle) -> Option<(PathBuf, PathBuf)> {
    if let Ok(dir) = app.path().resource_dir() {
        let dir = PathBuf::from(dir.to_string_lossy().trim_start_matches(r"\\?\"));
        let (node, server) = (dir.join("node.exe"), dir.join("server").join("server.mjs"));
        if node.exists() && server.exists() {
            return Some((node, server));
        }
    }
    let server = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../dist/server.mjs");
    server.exists().then(|| (PathBuf::from("node"), server))
}

#[cfg(windows)]
fn paint_caption(window: &tauri::WebviewWindow, theme: tauri::Theme) {
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(hwnd: *mut std::ffi::c_void, attribute: u32, value: *const std::ffi::c_void, size: u32) -> i32;
    }
    if let Ok(hwnd) = window.hwnd() {
        let (back, words) = if theme == tauri::Theme::Dark { (0x001C_1A1Au32, 0x00F4_F2F2u32) } else { (0x00F5_F3F3, 0x001F_1D1D) };
        for (attribute, color) in [(35, back), (36, words)] {
            unsafe { DwmSetWindowAttribute(hwnd.0 as _, attribute, (&color as *const u32).cast(), 4) };
        }
    }
}

fn start(app: &AppHandle) -> Result<String, String> {
    let (node, server) = locate(app).ok_or("安装不完整，找不到后台程序，请重新安装")?;
    let mut command = Command::new(node);
    command.arg(server).arg("--shell").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // 不弹黑窗口
    }
    let mut child = command.spawn().map_err(|e| format!("后台起不来：{e}"))?;
    let out = child.stdout.take().ok_or("读不到后台的输出")?;
    *app.state::<Backend>().0.lock().unwrap() = Some(child);
    let mut lines = BufReader::new(out).lines();
    let url = loop {
        let line = lines.next().ok_or("后台刚起来就退出了")?.map_err(|e| e.to_string())?;
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
            if let Some(url) = v["url"].as_str() {
                break url.to_string();
            }
        }
    };
    std::thread::spawn(move || lines.for_each(drop));
    Ok(url)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .manage(Backend(Mutex::new(None)))
        .setup(|app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("灵鹊")
                .inner_size(1360.0, 860.0)
                .min_inner_size(900.0, 600.0)
                .center()
                // 窗口里只开自己的页面
                .on_navigation(|url| url.scheme() == "tauri" || matches!(url.host_str(), Some("127.0.0.1" | "tauri.localhost")))
                .build()?;
            #[cfg(windows)]
            {
                paint_caption(&window, window.theme().unwrap_or(tauri::Theme::Light));
                let painted = window.clone();
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::ThemeChanged(theme) = event {
                        paint_caption(&painted, *theme);
                    }
                });
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || match start(&handle) {
                Ok(url) => {
                    if let Ok(url) = url.parse() {
                        let _ = window.navigate(url);
                    }
                }
                Err(message) => {
                    let text = serde_json::to_string(&message).unwrap_or_default();
                    let _ = window.eval(format!("document.querySelector('p').textContent = {text}"));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("灵鹊窗口打不开")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Backend>().0.lock().unwrap().take();
            }
        });
}

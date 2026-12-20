//! The window: the real cloud of the chosen account, signed in by the app. Rust does the rest:
//! uploads of what is dropped on the window, accounts in the menu bar and the keychain, the tray icon.
use crate::api::{self, Account, Accounts};
use crate::{cli, engine::Engine};
use serde_json::json;
use std::{
    collections::HashSet,
    path::PathBuf,
    process::{Child, Command},
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    image::Image,
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, DragDropEvent, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry,
};

struct AppState {
    engine: Arc<Engine>,
    folder: Mutex<Option<i64>>,        // the folder open in the cloud page (a drop goes there)
    account: Mutex<Option<Account>>,   // the account the window shows
    allowed: Mutex<HashSet<String>>,   // cloud addresses whose page may talk to the app
    seq: Mutex<u32>,
    tray_items: Mutex<Option<(MenuItem<Wry>, MenuItem<Wry>)>>, // status line, pause/continue
}

// ───── what the pages may call (see build.rs and capabilities/) ─────

#[tauri::command]
fn tick(state: State<AppState>, folder: Option<i64>) -> crate::engine::Summary {
    *state.folder.lock().unwrap() = folder;
    state.engine.summary()
}

#[tauri::command]
fn toggle_pause(state: State<AppState>) {
    state.engine.set_paused(state.engine.busy());
}

/// One file in the upload window: pause, resume, cancel.
#[tauri::command]
fn upload_job(state: State<AppState>, id: u64, action: String) {
    state.engine.job(id, &action);
}

#[tauri::command]
fn cancel_all(state: State<AppState>) {
    state.engine.cancel_all();
}

/// "Datei bereits vorhanden": replace, skip, keep_both or cancel.
#[tauri::command]
fn resolve_conflicts(state: State<AppState>, mode: String) {
    if ["replace", "skip", "keep_both", "cancel"].contains(&mode.as_str()) {
        state.engine.resolve_conflicts(&mode);
    }
}

#[tauri::command]
fn retry_failed(state: State<AppState>) {
    state.engine.retry_failed();
}

#[tauri::command]
fn clear_list(state: State<AppState>) {
    state.engine.clear();
}

#[tauri::command]
fn has_accounts() -> bool {
    !Accounts::load().list.is_empty()
}

#[tauri::command]
fn cancel_add(app: AppHandle) {
    show_account(&app, Accounts::load().find(None).ok());
}

#[tauri::command]
async fn add_account(app: AppHandle, server: String, email: String, password: String, code: Option<String>, app_password: bool) -> Result<(), String> {
    let acc = tauri::async_runtime::spawn_blocking(move || api::add_account(&server, &email, &password, code.as_deref(), app_password))
        .await
        .map_err(|e| e.to_string())??;
    let _ = refresh_menus(&app);
    show_account(&app, Some(acc));
    Ok(())
}

/// A fresh token for the cloud the window shows: its page asks when it lost its sign-in (opened offline,
/// token expired) and twice a day, so the app stays signed in like any desktop app. "signed_out" = the app
/// password is gone, asking again won't help.
#[tauri::command]
async fn fresh_token(app: AppHandle, webview: tauri::Webview) -> Result<String, String> {
    let client = {
        let st = app.state::<AppState>();
        let acc = st.account.lock().unwrap().clone().ok_or("kein Konto")?;
        let from = webview.url().map(|u| u.origin().ascii_serialization()).unwrap_or_default();
        if from != origin_of(&acc.server) {
            return Err("andere Seite".into()); // a token only ever goes to its own cloud
        }
        st.engine.client(&acc.id)?
    };
    tauri::async_runtime::spawn_blocking(move || client.renew())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| match e {
            api::Error::Http(401, _) => "signed_out".to_string(),
            e => e.to_string(),
        })
}

// ───── window ─────

fn origin_of(server: &str) -> String {
    Url::parse(server).map(|u| u.origin().ascii_serialization()).unwrap_or_default()
}

fn open_external(url: &str) {
    let _ = Command::new("open").arg(url).spawn();
}

/// Lets the cloud page of this address call the harmless upload commands (nothing else).
fn allow_origin(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    let st = app.state::<AppState>();
    let mut allowed = st.allowed.lock().unwrap();
    if allowed.insert(origin.to_string()) {
        app.add_capability(
            CapabilityBuilder::new(format!("cloud-{}", allowed.len()))
                .remote(format!("{origin}/*"))
                .window("*")
                .permission("allow-tick")
                .permission("allow-toggle-pause")
                .permission("allow-retry-failed")
                .permission("allow-clear-list")
                .permission("allow-upload-job")
                .permission("allow-cancel-all")
                .permission("allow-resolve-conflicts")
                .permission("allow-fresh-token"),
        )?;
    }
    Ok(())
}

fn download_path(name: &std::ffi::OsStr) -> PathBuf {
    let dir = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads");
    let p = std::path::Path::new(name);
    let stem = p.file_stem().unwrap_or_default().to_string_lossy();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let mut out = dir.join(name);
    let mut i = 2;
    while out.exists() {
        out = dir.join(format!("{stem} ({i}){ext}"));
        i += 1;
    }
    out
}

/// Shows an account's cloud (None = the sign-in page) in a fresh window: its token goes into the page
/// before the page starts, so a new window is the clean way to switch.
fn show_account(app: &AppHandle, acc: Option<Account>) {
    let app = app.clone();
    thread::spawn(move || {
        if let Err(e) = open_window(&app, acc) {
            eprintln!("Fenster: {e}");
        }
    });
}

fn open_window(app: &AppHandle, acc: Option<Account>) -> tauri::Result<()> {
    let st = app.state::<AppState>();
    let label = {
        let mut s = st.seq.lock().unwrap();
        *s += 1;
        format!("main{s}")
    };
    let old: Vec<_> = app.webview_windows().into_values().collect();
    let url = match &acc {
        Some(a) => WebviewUrl::External(Url::parse(&a.server).map_err(|e| tauri::Error::Anyhow(e.into()))?),
        None => WebviewUrl::App("index.html".into()),
    };
    let title = acc.as_ref().map(|a| format!("nyzacloud – {}", a.label())).unwrap_or_else(|| "nyzacloud".into());
    let mut b = WebviewWindowBuilder::new(app, &label, url).title(title).inner_size(1280.0, 820.0).min_inner_size(760.0, 520.0);
    if let Some(a) = &acc {
        let origin = origin_of(&a.server);
        allow_origin(app, &origin)?;
        // Offline at start: no fresh token, the page keeps the one it stored last time.
        let token = st.engine.client(&a.id).ok().and_then(|c| c.token().ok()).unwrap_or_default();
        let cfg = json!({ "origin": origin, "server": a.server, "token": token, "uid": a.uid });
        b = b.initialization_script(include_str!("inject.js").replace("__CFG__", &cfg.to_string()));
        b = b.on_navigation(move |u| {
            let inside = !matches!(u.scheme(), "http" | "https") || u.origin().ascii_serialization() == origin;
            if !inside {
                open_external(u.as_str()); // other sites open in the browser, the window stays the cloud
            }
            inside
        });
    }
    b = b
        .on_new_window(|u, _| {
            open_external(u.as_str());
            NewWindowResponse::Deny
        })
        .on_download(|_, ev| {
            match ev {
                DownloadEvent::Requested { destination, .. } => {
                    if let Some(n) = destination.file_name().map(|n| n.to_owned()) {
                        *destination = download_path(&n);
                    }
                }
                DownloadEvent::Finished { path: Some(p), success: true, .. } => {
                    let _ = Command::new("open").arg("-R").arg(p).spawn(); // show it in Finder
                }
                _ => {}
            }
            true
        });
    let w = b.build()?;
    if let Some(o) = old.first() {
        if let (Ok(p), Ok(s)) = (o.outer_position(), o.inner_size()) {
            let _ = w.set_position(p);
            let _ = w.set_size(s);
        }
    }
    for o in old {
        let _ = o.destroy();
    }
    *st.account.lock().unwrap() = acc;
    *st.folder.lock().unwrap() = None;

    let (wh, ah) = (w.clone(), app.clone());
    w.on_window_event(move |e| match e {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close(); // uploads go on; the dock icon or the menu bar bring it back
            let _ = wh.hide();
        }
        WindowEvent::DragDrop(DragDropEvent::Enter { .. }) => {
            let _ = wh.eval("window.__nyzaDesk && __nyzaDesk.drag(true)");
        }
        WindowEvent::DragDrop(DragDropEvent::Leave) => {
            let _ = wh.eval("window.__nyzaDesk && __nyzaDesk.drag(false)");
        }
        WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            let _ = wh.eval("window.__nyzaDesk && __nyzaDesk.drag(false)");
            let st = ah.state::<AppState>();
            let acc = st.account.lock().unwrap().clone();
            if let Some(acc) = acc {
                let (engine, folder, paths) = (st.engine.clone(), *st.folder.lock().unwrap(), paths.clone());
                thread::spawn(move || engine.add(&acc.id, folder, &paths, true, "")); // a big folder takes a moment to list
            }
        }
        _ => {}
    });
    Ok(())
}

fn show_window(app: &AppHandle) {
    match app.webview_windows().into_values().next() {
        Some(w) => {
            let _ = w.show();
            let _ = w.set_focus();
        }
        None => show_account(app, Accounts::load().find(None).ok()),
    }
}

// ───── menus ─────

/// The clouds (a click switches, signed in already), "sign in to another one", and "sign out of this one":
/// put into `sub` from position `at` on.
fn add_cloud_items(app: &AppHandle, sub: &Submenu<Wry>, mut at: usize) -> tauri::Result<()> {
    let all = Accounts::load();
    let mut put = |item: &dyn tauri::menu::IsMenuItem<Wry>| -> tauri::Result<()> {
        sub.insert(item, at)?;
        at += 1;
        Ok(())
    };
    for a in &all.list {
        put(&CheckMenuItem::with_id(app, format!("acc:{}", a.id), a.label(), true, all.active.as_ref() == Some(&a.id), None::<&str>)?)?;
    }
    if !all.list.is_empty() {
        put(&PredefinedMenuItem::separator(app)?)?;
    }
    let add = if all.list.is_empty() { "Cloud anmelden…" } else { "Weitere Cloud anmelden…" };
    put(&MenuItem::with_id(app, "acc-add", add, true, Some("CmdOrCtrl+Shift+N"))?)?;
    if !all.list.is_empty() {
        put(&MenuItem::with_id(app, "acc-remove", "Diese Cloud abmelden…", true, None::<&str>)?)?;
        put(&MenuItem::with_id(app, "reload", "Neu laden", true, Some("CmdOrCtrl+R"))?)?;
    }
    Ok(())
}

fn refresh_menus(app: &AppHandle) -> tauri::Result<()> {
    let menu = Menu::default(app)?;
    // the clouds sit in the app menu ("nyzacloud"), right under "About"
    if let Some(tauri::menu::MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
        app_menu.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        add_cloud_items(app, app_menu, 2)?;
    }
    app.set_menu(menu)?;
    let clouds = Submenu::with_id(app, "accounts", "Clouds", true)?;
    add_cloud_items(app, &clouds, 0)?;

    let status = MenuItem::with_id(app, "status", "Keine Uploads", false, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "Pausieren", true, None::<&str>)?;
    let tray_menu = Menu::with_items(
        app,
        &[
            &status,
            &pause,
            &MenuItem::with_id(app, "retry", "Fehlgeschlagene wiederholen", true, None::<&str>)?,
            &MenuItem::with_id(app, "clear", "Liste leeren", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &clouds,
            &MenuItem::with_id(app, "show", "Fenster zeigen", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "nyzacloud beenden", true, None::<&str>)?,
        ],
    )?;
    if let Some(t) = app.tray_by_id("tray") {
        t.set_menu(Some(tray_menu))?;
    }
    *app.state::<AppState>().tray_items.lock().unwrap() = Some((status, pause));
    Ok(())
}

fn confirm(text: &str, button: &str) -> bool {
    let script = format!("display dialog \"{}\" buttons {{\"Abbrechen\", \"{button}\"}} default button \"Abbrechen\" with icon caution", text.replace('"', "'"));
    Command::new("osascript").args(["-e", &script]).output().map(|o| o.status.success()).unwrap_or(false)
}

fn on_menu(app: &AppHandle, id: &str) {
    let st = app.state::<AppState>();
    match id {
        "pause" => st.engine.set_paused(st.engine.busy()),
        "retry" => st.engine.retry_failed(),
        "clear" => st.engine.clear(),
        "show" => show_window(app),
        "quit" => {
            st.engine.flush();
            app.exit(0);
        }
        "reload" => {
            if let Some(w) = app.webview_windows().into_values().next() {
                let _ = w.eval("location.reload()");
            }
        }
        "acc-add" => show_account(app, None),
        "acc-remove" => {
            let Some(acc) = st.account.lock().unwrap().clone() else { return };
            let app = app.clone();
            thread::spawn(move || {
                let text = format!("Von {} in der App abmelden? In der Cloud bleibt alles, wie es ist; das App-Passwort kannst du dort unter Einstellungen löschen.", acc.label());
                if !confirm(&text, "Abmelden") {
                    return;
                }
                let mut all = Accounts::load();
                let _ = all.remove(&acc.id);
                app.state::<AppState>().engine.forget_account(&acc.id);
                let _ = refresh_menus(&app);
                show_account(&app, all.find(None).ok());
            });
        }
        _ => {
            if let Some(acc_id) = id.strip_prefix("acc:") {
                let mut all = Accounts::load();
                if let Some(acc) = all.list.iter().find(|a| a.id == acc_id).cloned() {
                    all.active = Some(acc.id.clone());
                    let _ = all.save();
                    let _ = refresh_menus(app);
                    show_account(app, Some(acc));
                }
            }
        }
    }
}

/// Once a second: progress in the menu bar, queue to disk, and the Mac kept awake while uploading.
fn ticker(app: AppHandle) {
    thread::spawn(move || {
        let mut awake: Option<Child> = None;
        let mut last = (String::new(), String::new());
        loop {
            thread::sleep(Duration::from_secs(1));
            let st = app.state::<AppState>();
            let s = st.engine.summary();
            st.engine.flush();
            let title = if s.active { format!("↑ {}%", if s.bytes > 0 { s.sent * 100 / s.bytes } else { 0 }) } else { String::new() };
            let line = if s.files == 0 { "Keine Uploads".to_string() } else { cli::progress_line(&s) };
            if (title.clone(), line.clone()) != last {
                if let Some(t) = app.tray_by_id("tray") {
                    let _ = t.set_title(if title.is_empty() { None } else { Some(title.clone()) });
                }
                if let Some((status, pause)) = st.tray_items.lock().unwrap().as_ref() {
                    let _ = status.set_text(&line);
                    let _ = pause.set_text(if s.paused > 0 && !st.engine.busy() { "Fortsetzen" } else { "Pausieren" });
                }
                last = (title, line);
            }
            let busy = !s.running.is_empty();
            if busy && awake.is_none() {
                // no idle sleep while uploading (closing the lid still sleeps; the upload then carries on afterwards)
                awake = Command::new("caffeinate").args(["-i", "-w", &std::process::id().to_string()]).spawn().ok();
            } else if !busy {
                if let Some(mut c) = awake.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }
    });
}

pub fn run() {
    let engine = Engine::new(Some(api::home().join("queue.json")));
    engine.start(3);
    let app = tauri::Builder::default()
        .manage(AppState {
            engine,
            folder: Mutex::default(),
            account: Mutex::default(),
            allowed: Mutex::default(),
            seq: Mutex::default(),
            tray_items: Mutex::default(),
        })
        .invoke_handler(tauri::generate_handler![tick, toggle_pause, upload_job, cancel_all, resolve_conflicts, retry_failed, clear_list, has_accounts, cancel_add, add_account, fresh_token])
        .on_menu_event(|app, ev| on_menu(app, ev.id().as_ref()))
        .setup(|app| {
            TrayIconBuilder::with_id("tray")
                .icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
                .show_menu_on_left_click(true)
                .build(app)?;
            let h = app.handle().clone();
            refresh_menus(&h)?;
            ticker(h.clone());
            show_account(&h, Accounts::load().find(None).ok());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("nyzacloud konnte nicht starten");
    app.run(|app, ev| match ev {
        RunEvent::Exit => app.state::<AppState>().engine.flush(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        _ => {}
    });
}

//! `nyza …` on the command line and `nyza mcp` for Claude: the same accounts as the app, the same tools (ops.rs).
use crate::api::{self, Accounts};
use crate::engine::Engine;
use crate::ops;
use serde_json::{json, Map, Value};
use std::{io::BufRead, io::Write, thread, time::Duration};

const HELP: &str = "nyza – nyza-cloud vom Terminal und für Claude

  nyza accounts                              Konten anzeigen
  nyza ls [ordner]                           Ordner anschauen
  nyza search <name>                         suchen
  nyza upload <datei|ordner>… [--to ordner] [--mode replace|skip|keep_both]
                                             hochladen (fortsetzbar; ohne --mode: gleiche überspringen, andere ersetzen)
  nyza download <pfad> [--to lokaler/ordner] herunterladen (Standard: ~/Downloads)
  nyza mkdir <ordner/pfad>                   Ordner anlegen
  nyza mv <pfad>… --to <ordner>              verschieben
  nyza cp <pfad>… --to <ordner>              kopieren
  nyza rename <pfad> <neuer name>            umbenennen
  nyza rm <pfad>…                            in den Papierkorb
  nyza trash | nyza restore <name>…          Papierkorb zeigen, zurückholen
  nyza link <pfad> [--name x] [--password x] [--expires 2026-12-31] [--email a@b]… [--message x] [--no-download] [--gallery]
                                             Freigabe-Link (mit --email gleich per Mail verschicken)
  nyza links | nyza unlink <adresse|#id>     Links zeigen, löschen
  nyza users                                 Team-Mitglieder
  nyza share <pfad> <email|name> [--edit]    intern mit einem Team-Mitglied teilen
  nyza versions <datei> | nyza restore-version <datei> <#id>
  nyza fav <pfad> [--off]                    Favorit
  nyza add-account <server> <email> [--code 2fa]
                                             Konto hinzufügen; Passwort oder App-Passwort kommt über stdin
  nyza remove-account <konto>                Konto entfernen
  nyza mcp                                   MCP-Server für Claude (stdio)

  -a cloud: Name, Teil der Server-Adresse oder E-Mail, z. B. -a peak oder -a \"NYZA Cloud\" (ohne: die aktive)
  Pfade sind Cloud-Pfade wie Kunden/Peak/Logo.pdf";

/// command → tool, and what its words without -- are
const CMDS: &[(&str, &str, &[&str])] = &[
    ("accounts", "accounts", &[]),
    ("ls", "list", &["path"]),
    ("search", "search", &["query"]),
    ("download", "download", &["path"]),
    ("mkdir", "mkdir", &["path"]),
    ("mv", "move", &["paths…"]),
    ("cp", "copy", &["paths…"]),
    ("rename", "rename", &["path", "name"]),
    ("rm", "delete", &["paths…"]),
    ("trash", "trash", &[]),
    ("restore", "restore", &["names…"]),
    ("link", "link", &["path"]),
    ("links", "links", &[]),
    ("unlink", "unlink", &["link"]),
    ("users", "users", &[]),
    ("share", "share_user", &["path", "user"]),
    ("versions", "versions", &["path"]),
    ("restore-version", "restore_version", &["path", "version"]),
    ("fav", "favorite", &["path"]),
];

pub fn main(args: Vec<String>) -> i32 {
    let mut pos = Vec::new();
    let mut a = Map::new();
    let mut it = args.into_iter();
    while let Some(x) = it.next() {
        match x.as_str() {
            "-h" | "--help" | "help" => {
                println!("{HELP}");
                return 0;
            }
            "-a" | "--account" => {
                a.insert("account".into(), json!(it.next()));
            }
            "--edit" => {
                a.insert("can_edit".into(), json!(true));
            }
            "--gallery" => {
                a.insert("gallery".into(), json!(true));
            }
            "--no-download" => {
                a.insert("allow_download".into(), json!(false));
            }
            "--off" => {
                a.insert("on".into(), json!(false));
            }
            "--email" => {
                let e = a.entry("emails").or_insert(json!([]));
                e.as_array_mut().unwrap().push(json!(it.next()));
            }
            f if f.starts_with("--") => {
                a.insert(f[2..].into(), json!(it.next()));
            }
            _ => pos.push(x),
        }
    }
    let s = |k: &str| a.get(k).and_then(Value::as_str).map(String::from);
    let r = match pos.first().map(String::as_str) {
        Some("upload") if pos.len() > 1 => upload(&a, &pos[1..]),
        Some("add-account") if pos.len() == 3 => {
            let mut pw = String::new();
            std::io::stdin().read_line(&mut pw).ok();
            let pw = pw.trim_end_matches(['\r', '\n']);
            // XXXX-XXXX-XXXX-XXXX is an app password; anything else is the account password (the app then makes its own)
            let plain = pw.replace('-', "");
            let is_app_pw = plain.len() == 16 && plain.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
            api::add_account(&pos[1], &pos[2], pw, s("code").as_deref(), is_app_pw).map(|acc| format!("Konto hinzugefügt: {}", acc.label())).map_err(|e| {
                if e == "needs_2fa" { "2FA ist an: den Code mit --code 123456 mitgeben".into() } else { e }
            })
        }
        Some("remove-account") if pos.len() == 2 => {
            let mut all = Accounts::load();
            all.find(Some(&pos[1])).and_then(|acc| all.remove(&acc.id).map(|_| format!("Konto entfernt: {}", acc.label())))
        }
        Some("mcp") => {
            mcp();
            Ok(String::new())
        }
        Some(cmd) => match CMDS.iter().find(|c| c.0 == cmd) {
            Some((_, tool, names)) => {
                for (i, n) in names.iter().enumerate() {
                    if let Some(list) = n.strip_suffix('…') {
                        a.insert(list.into(), json!(pos.get(i + 1..).unwrap_or_default()));
                    } else if let Some(v) = pos.get(i + 1) {
                        a.insert((*n).into(), json!(v));
                    }
                }
                ops::call(&Engine::new(None), tool, &Value::Object(a))
            }
            None => Err(HELP.into()),
        },
        None => Err(HELP.into()),
    };
    match r {
        Ok(out) => {
            if !out.is_empty() {
                println!("{out}");
            }
            0
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

pub fn size(b: u64) -> String {
    let u = ["B", "KB", "MB", "GB", "TB"];
    let mut v = b as f64;
    let mut i = 0;
    while v >= 1024.0 && i < u.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 { format!("{b} B") } else { format!("{v:.1} {}", u[i]) }
}

/// In the foreground with a progress line, until everything is up.
fn upload(a: &Map<String, Value>, paths: &[String]) -> Result<String, String> {
    let e = Engine::new(None);
    let mut args = Value::Object(a.clone());
    args["paths"] = json!(paths);
    ops::call(&e, "upload", &args)?;
    let n = e.summary().files;
    e.start(3);
    loop {
        let s = e.summary();
        eprint!("\r{}          ", progress_line(&s));
        if !s.active {
            eprintln!();
            let errors: Vec<String> = s.errors.iter().map(|(n, why)| format!("  {n}: {why}")).collect();
            return if s.failed > 0 { Err(format!("{} von {n} Dateien fehlgeschlagen:\n{}", s.failed, errors.join("\n"))) } else { Ok(format!("Fertig: {n} Dateien")) };
        }
        thread::sleep(Duration::from_millis(500));
    }
}

pub fn progress_line(s: &crate::engine::Summary) -> String {
    let mut line = format!("{} von {} Dateien · {} / {}", s.done, s.files, size(s.sent), size(s.bytes));
    if s.paused > 0 {
        line += &format!(" · {} pausiert", s.paused);
    }
    if s.failed > 0 {
        line += &format!(" · {} fehlgeschlagen", s.failed);
    }
    if !s.note.is_empty() {
        line += &format!(" · {}", s.note);
    }
    line
}

// ───── MCP (JSON-RPC over stdin/stdout, one message per line) ─────

fn mcp() {
    let e = Engine::new(None);
    e.start(3);
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(id) = msg.get("id").cloned() else { continue }; // a notification: nothing to answer
        let p = &msg["params"];
        let result = match msg["method"].as_str().unwrap_or("") {
            "initialize" => json!({
                "protocolVersion": p["protocolVersion"].as_str().unwrap_or("2025-06-18"),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "nyza", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "nyza-cloud: Dateien und Ordner per Cloud-Pfad (z. B. \"Kunden/Peak/Logo.pdf\") verwalten, hochladen, herunterladen und teilen. Mehrere Clouds: nennt der Nutzer eine Cloud (\"in der Peak-Cloud\"), bei jedem Aufruf account setzen; accounts listet alle. Ohne account gilt die in der App aktive Cloud."
            }),
            "ping" => json!({}),
            "tools/list" => json!({ "tools": ops::tools() }),
            "tools/call" => {
                let r = ops::call(&e, p["name"].as_str().unwrap_or(""), &p["arguments"]);
                json!({ "content": [{ "type": "text", "text": r.as_ref().unwrap_or_else(|e| e) }], "isError": r.is_err() })
            }
            m => {
                let _ = writeln!(out, "{}", json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Unbekannt: {m}") } }));
                let _ = out.flush();
                continue;
            }
        };
        let _ = writeln!(out, "{}", json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        let _ = out.flush();
    }
}

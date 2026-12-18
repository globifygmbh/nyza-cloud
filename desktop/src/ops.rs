//! What Claude (MCP) and the `nyza` command can do in a cloud: the same as in the web. Every tool takes
//! cloud paths like "Kunden/Peak/Logo.pdf" and answers in plain German text.
use crate::api::{num, pick, Accounts, Client, Error};
use crate::cli::size;
use crate::engine::Engine;
use serde_json::{json, Value};
use std::{collections::HashMap, fs, path::PathBuf, sync::Arc};

pub enum Item {
    Root,
    Folder(i64),
    File(i64),
}

fn e2s(e: Error) -> String {
    e.to_string()
}

pub fn client(account: Option<&str>) -> Result<Client, String> {
    Ok(Client::new(Accounts::load().find(account)?))
}

/// A cloud path → the folder or file there ("" = the top level).
pub fn find(c: &Client, path: &str) -> Result<Item, String> {
    let path = path.trim_matches('/');
    if path.is_empty() {
        return Ok(Item::Root);
    }
    let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
    let pid = c.resolve_path(parent)?;
    let l = c.listing(pid).map_err(e2s)?;
    if let Some(f) = pick(&l.folders, name, |f| &f.1) {
        return Ok(Item::Folder(f.0));
    }
    if let Some(f) = pick(&l.files, name, |f| &f.1) {
        return Ok(Item::File(f.0));
    }
    // the top level lists only the newest 200 files: ask the search for the rest
    let v = c.get(&format!("/api/files/search?q={}", enc(name))).map_err(e2s)?;
    let hit = v["files"].as_array().into_iter().flatten().find(|f| num(&f["folder_id"]) == pid && f["name"].as_str().map(|n| n.to_lowercase()) == Some(name.to_lowercase()));
    hit.and_then(|f| num(&f["id"])).map(Item::File).ok_or_else(|| format!("„{path}“ nicht gefunden"))
}

fn enc(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// The target folder for move/copy/upload: must exist ("" = top level).
fn folder_at(c: &Client, path: &str) -> Result<Option<i64>, String> {
    match find(c, path)? {
        Item::Root => Ok(None),
        Item::Folder(id) => Ok(Some(id)),
        Item::File(_) => Err(format!("„{path}“ ist eine Datei, kein Ordner")),
    }
}

/// id → "Kunden/Peak"
fn paths_of(c: &Client) -> Result<HashMap<i64, String>, String> {
    let all = c.all_folders().map_err(e2s)?;
    let by: HashMap<i64, (Option<i64>, String)> = all.iter().map(|(id, p, n)| (*id, (*p, n.clone()))).collect();
    let mut out = HashMap::new();
    for (id, _, _) in &all {
        let (mut parts, mut cur, mut guard) = (vec![], Some(*id), 0);
        while let (Some(i), true) = (cur, guard < 64) {
            let Some((p, n)) = by.get(&i) else { break };
            parts.push(n.clone());
            cur = *p;
            guard += 1;
        }
        parts.reverse();
        out.insert(*id, parts.join("/"));
    }
    Ok(out)
}

fn strs(a: &Value, k: &str) -> Vec<String> {
    match &a[k] {
        Value::Array(v) => v.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        Value::String(s) if !s.is_empty() => vec![s.clone()],
        _ => vec![],
    }
}

/// Runs one tool. `e` is the upload engine of this process (uploads run in the background).
pub fn call(e: &Arc<Engine>, name: &str, a: &Value) -> Result<String, String> {
    let s = |k: &str| a[k].as_str().filter(|v| !v.is_empty());
    let need = |k: &str| s(k).ok_or_else(|| format!("{k} fehlt"));
    let flag = |k: &str, default: bool| a[k].as_bool().or_else(|| a[k].as_str().map(|v| v == "true")).unwrap_or(default);
    if name == "accounts" {
        return Ok(accounts_text());
    }
    if name == "status" {
        return Ok(status(e));
    }
    let c = client(s("account"))?;
    match name {
        "list" => {
            let l = c.listing(folder_at(&c, s("path").unwrap_or(""))?).map_err(e2s)?;
            let mut out: Vec<String> = l.folders.iter().map(|(_, n)| format!("{n}/")).collect();
            out.extend(l.files.iter().map(|(_, n, sz)| format!("{n}  ({})", size(*sz))));
            Ok(if out.is_empty() { "(leer)".into() } else { out.join("\n") })
        }
        "search" => {
            let v = c.get(&format!("/api/files/search?q={}", enc(need("query")?))).map_err(e2s)?;
            let paths = paths_of(&c)?;
            let at = |f: &Value| num(&f["folder_id"]).and_then(|id| paths.get(&id)).map(|p| format!("{p}/")).unwrap_or_default();
            let mut out: Vec<String> = v["folders"].as_array().into_iter().flatten().filter_map(|f| paths.get(&num(&f["id"])?).map(|p| format!("{p}/"))).collect();
            out.extend(v["files"].as_array().into_iter().flatten().map(|f| format!("{}{}  ({})", at(f), f["name"].as_str().unwrap_or(""), size(num(&f["size"]).unwrap_or(0) as u64))));
            Ok(if out.is_empty() { "Nichts gefunden.".into() } else { out.join("\n") })
        }
        "upload" => {
            let mode = s("mode").unwrap_or("");
            if !["", "replace", "skip", "keep_both"].contains(&mode) {
                return Err("mode: replace, skip oder keep_both".into());
            }
            let folder = folder_at(&c, s("to").unwrap_or(""))?;
            let paths: Vec<PathBuf> = strs(a, "paths").iter().map(|p| fs::canonicalize(p).map_err(|_| format!("„{p}“ gibt es nicht"))).collect::<Result<_, _>>()?;
            if paths.is_empty() {
                return Err("paths fehlt".into());
            }
            let n = e.add(&c.acc.id, folder, &paths, false, mode);
            Ok(format!("{n} Dateien in der Warteschlange. Fortschritt mit status."))
        }
        "download" => {
            let to = s("to").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"));
            fs::create_dir_all(&to).map_err(|e| format!("{}: {e}", to.display()))?;
            let path = need("path")?.trim_matches('/');
            let name = path.rsplit('/').next().unwrap_or("nyza");
            let (mut files, mut bytes) = (0, 0);
            let dest = match find(&c, path)? {
                Item::File(id) => {
                    let d = free(&to, name);
                    bytes += c.download(id, &d).map_err(e2s)?;
                    files += 1;
                    d
                }
                Item::Folder(id) => {
                    let d = free(&to, name);
                    fetch_tree(&c, id, &d, &mut files, &mut bytes)?;
                    d
                }
                Item::Root => return Err("Welcher Ordner oder welche Datei?".into()),
            };
            Ok(format!("{files} Dateien ({}) nach {}", size(bytes), dest.display()))
        }
        "mkdir" => {
            let (mut cur, mut made) = (None, 0);
            for part in need("path")?.split('/').filter(|p| !p.is_empty()) {
                let l = c.listing(cur).map_err(e2s)?;
                cur = Some(match pick(&l.folders, part, |f| &f.1) {
                    Some(f) => f.0,
                    None => {
                        made += 1;
                        c.create_folder(cur, part, l.tone.as_deref()).map_err(e2s)?
                    }
                });
            }
            Ok(if made == 0 { "Den Ordner gibt es schon.".into() } else { format!("Angelegt: {}", need("path")?) })
        }
        "move" | "copy" => {
            let to = folder_at(&c, s("to").unwrap_or(""))?;
            let mut done = vec![];
            for p in strs(a, "paths") {
                let r = match (find(&c, &p)?, name) {
                    (Item::File(id), "move") => c.patch(&format!("/api/files/{id}"), json!({ "folder_id": to })),
                    (Item::File(id), _) => c.post("/api/files/copy", json!({ "file_ids": [id], "folder_id": to })),
                    (Item::Folder(id), "move") => c.patch(&format!("/api/folders/{id}"), json!({ "parent_id": to })),
                    (Item::Folder(id), _) => c.post(&format!("/api/folders/{id}/copy"), json!({ "parent_id": to })),
                    (Item::Root, _) => return Err("Die oberste Ebene lässt sich nicht verschieben".into()),
                };
                r.map_err(|e| format!("{p}: {e}"))?;
                done.push(p);
            }
            if done.is_empty() {
                return Err("paths fehlt".into());
            }
            Ok(format!("{} nach „{}“: {}", if name == "move" { "Verschoben" } else { "Kopiert" }, s("to").unwrap_or("oberste Ebene"), done.join(", ")))
        }
        "rename" => {
            let new = need("name")?;
            match find(&c, need("path")?)? {
                Item::File(id) => c.patch(&format!("/api/files/{id}"), json!({ "name": new })),
                Item::Folder(id) => c.patch(&format!("/api/folders/{id}"), json!({ "name": new })),
                Item::Root => return Err("Was soll umbenannt werden?".into()),
            }
            .map_err(e2s)?;
            Ok(format!("Umbenannt in „{new}“"))
        }
        "delete" => {
            let mut done = vec![];
            for p in strs(a, "paths") {
                match find(&c, &p)? {
                    Item::File(id) => c.delete(&format!("/api/files/{id}")),
                    Item::Folder(id) => c.delete(&format!("/api/folders/{id}")),
                    Item::Root => return Err("Die oberste Ebene lässt sich nicht löschen".into()),
                }
                .map_err(|e| format!("{p}: {e}"))?;
                done.push(p);
            }
            if done.is_empty() {
                return Err("paths fehlt".into());
            }
            Ok(format!("In den Papierkorb: {} (mit restore zurückholen)", done.join(", ")))
        }
        "trash" => {
            let v = c.get("/api/trash").map_err(e2s)?;
            let out: Vec<String> = v["files"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|f| format!("{}  ({}, gelöscht {})", f["name"].as_str().unwrap_or(""), size(num(&f["size"]).unwrap_or(0) as u64), f["deleted_at"].as_str().unwrap_or("")))
                .collect();
            Ok(if out.is_empty() { "Der Papierkorb ist leer.".into() } else { out.join("\n") })
        }
        "restore" => {
            let v = c.get("/api/trash").map_err(e2s)?;
            let trash = v["files"].as_array().cloned().unwrap_or_default();
            let mut done = vec![];
            for n in strs(a, "names") {
                let f = trash.iter().find(|f| f["name"].as_str() == Some(n.as_str())).ok_or_else(|| format!("„{n}“ ist nicht im Papierkorb"))?;
                let id = num(&f["id"]).unwrap_or(0);
                c.post(&format!("/api/files/{id}/restore"), json!({})).map_err(e2s)?;
                // it lay in a folder that is in the trash too: that folder comes back with it
                if let Some(fid) = num(&f["folder_id"]) {
                    if let Err(Error::Http(404, _)) = c.get(&format!("/api/folders/{fid}")) {
                        if let Ok(r) = c.post(&format!("/api/folders/{fid}/restore"), json!({})) {
                            done.push(format!("Ordner „{}“", r["folder"]["name"].as_str().unwrap_or("?")));
                        }
                    }
                }
                done.push(n);
            }
            Ok(format!("Zurückgeholt: {}", done.join(", ")))
        }
        "link" => {
            let (folder, file) = match find(&c, need("path")?)? {
                Item::Folder(id) => (Some(id), None),
                Item::File(id) => (None, Some(id)),
                Item::Root => return Err("Welcher Ordner oder welche Datei?".into()),
            };
            let emails = strs(a, "emails");
            let mut body = json!({
                "folder_id": folder, "file_id": file, "label": s("name").unwrap_or("Claude"),
                "allow_download": flag("allow_download", true), "gallery": flag("gallery", false),
                "share_base": c.acc.server, "emails": emails, "message": s("message").unwrap_or(""),
            });
            if let Some(p) = s("password") {
                body["password"] = json!(p);
            }
            if let Some(d) = s("expires") {
                let ok = d.len() == 10 && d.bytes().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == b'-' } else { c.is_ascii_digit() });
                if !ok {
                    return Err("expires: Datum als JJJJ-MM-TT, z. B. 2026-12-31".into());
                }
                body["expires_at"] = json!(format!("{d} 23:59:59"));
            }
            let v = c.post("/api/shares", body).map_err(e2s)?;
            let url = format!("{}/s/{}", c.acc.server, v["share"]["token"].as_str().unwrap_or(""));
            let sent = num(&v["share"]["invited"]).unwrap_or(0);
            Ok(match (emails.len(), sent) {
                (0, _) => url,
                (n, s) if s as usize == n => format!("{url}\nPer Mail geschickt an {}", emails.join(", ")),
                (_, s) => format!("{url}\nMail ging nur an {s} von {} Adressen – ist der Mailversand in der Cloud eingerichtet?", emails.len()),
            })
        }
        "links" => {
            let v = c.get("/api/shares").map_err(e2s)?;
            let out: Vec<String> = v["shares"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|l| {
                    let what = l["folder_name"].as_str().map(|n| format!("{n}/")).or_else(|| l["file_name"].as_str().map(String::from)).unwrap_or_default();
                    let mut extra = vec![];
                    if let Some(lb) = l["label"].as_str().filter(|x| !x.is_empty()) {
                        extra.push(format!("„{lb}“"));
                    }
                    if l["password_hash"].as_str().is_some() {
                        extra.push("mit Passwort".into());
                    }
                    if let Some(x) = l["expires_at"].as_str() {
                        extra.push(format!("bis {}", &x[..x.len().min(10)]));
                    }
                    extra.push(format!("{} Downloads", num(&l["download_count"]).unwrap_or(0)));
                    format!("#{} {what}  {}/s/{}  ({})", num(&l["id"]).unwrap_or(0), c.acc.server, l["token"].as_str().unwrap_or(""), extra.join(", "))
                })
                .collect();
            Ok(if out.is_empty() { "Keine Links.".into() } else { out.join("\n") })
        }
        "unlink" => {
            let key = need("link")?.trim().trim_start_matches('#');
            let token = key.rsplit("/s/").next().unwrap_or(key).trim_end_matches('/');
            let v = c.get("/api/shares").map_err(e2s)?;
            let l = v["shares"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|l| l["token"].as_str() == Some(token) || num(&l["id"]).map(|i| i.to_string()).as_deref() == Some(key))
                .ok_or("Diesen Link gibt es nicht (links zeigt alle)")?;
            c.delete(&format!("/api/shares/{}", num(&l["id"]).unwrap_or(0))).map_err(e2s)?;
            Ok("Link gelöscht – er funktioniert nicht mehr.".into())
        }
        "users" => {
            let v = c.get("/api/users").map_err(e2s)?;
            let out: Vec<String> = v["users"].as_array().into_iter().flatten().map(|u| format!("{} <{}>", u["name"].as_str().unwrap_or(""), u["email"].as_str().unwrap_or(""))).collect();
            Ok(out.join("\n"))
        }
        "share_user" => {
            let who = need("user")?.to_lowercase();
            let v = c.get("/api/users").map_err(e2s)?;
            let u = v["users"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|u| u["email"].as_str().map(str::to_lowercase) == Some(who.clone()) || u["name"].as_str().map(str::to_lowercase) == Some(who.clone()))
                .ok_or_else(|| format!("„{who}“ ist nicht im Team dieser Cloud (users zeigt alle). Für Leute von außen: link mit emails."))?;
            let mut body = json!({ "target_user_id": u["id"], "can_edit": flag("can_edit", false) });
            match find(&c, need("path")?)? {
                Item::Folder(id) => body["folder_id"] = json!(id),
                Item::File(id) => body["file_id"] = json!(id),
                Item::Root => return Err("Welcher Ordner oder welche Datei?".into()),
            }
            c.post("/api/internal-shares", body).map_err(e2s)?;
            Ok(format!("Geteilt mit {} ({})", u["name"].as_str().unwrap_or(""), if flag("can_edit", false) { "darf bearbeiten" } else { "nur ansehen" }))
        }
        "versions" | "restore_version" | "favorite" => {
            let item = find(&c, need("path")?)?;
            match (name, item) {
                ("favorite", Item::File(id)) => c.post(&format!("/api/files/{id}/star"), json!({ "starred": flag("on", true) })),
                ("favorite", Item::Folder(id)) => c.post(&format!("/api/folders/{id}/star"), json!({ "starred": flag("on", true) })),
                ("versions", Item::File(id)) => {
                    let v = c.get(&format!("/api/files/{id}/versions")).map_err(e2s)?;
                    let out: Vec<String> = v["versions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|x| format!("#{}  {}  {}", num(&x["id"]).unwrap_or(0), x["created_at"].as_str().unwrap_or(""), size(num(&x["size"]).unwrap_or(0) as u64)))
                        .collect();
                    return Ok(if out.is_empty() { "Keine früheren Versionen.".into() } else { format!("Frühere Versionen (neueste zuerst):\n{}", out.join("\n")) });
                }
                ("restore_version", Item::File(id)) => {
                    let vid = need("version")?.trim_start_matches('#').to_string();
                    c.post(&format!("/api/files/{id}/versions/{vid}/restore"), json!({}))
                }
                _ => return Err("Das geht nur mit einer Datei".into()),
            }
            .map_err(e2s)?;
            Ok(match name {
                "favorite" if flag("on", true) => "Zu den Favoriten hinzugefügt".into(),
                "favorite" => "Aus den Favoriten entfernt".into(),
                _ => "Version wiederhergestellt (die bisherige bleibt als Version erhalten)".into(),
            })
        }
        _ => Err(format!("Unbekanntes Werkzeug {name}")),
    }
}

/// A name in `dir` that is not taken yet: "a.pdf", "a (2).pdf", …
fn free(dir: &std::path::Path, name: &str) -> PathBuf {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (1..).map(|i| dir.join(if i == 1 { name.to_string() } else { format!("{stem} ({i}){ext}") })).find(|p| !p.exists()).unwrap()
}

fn fetch_tree(c: &Client, id: i64, dest: &std::path::Path, files: &mut usize, bytes: &mut u64) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let l = c.listing(Some(id)).map_err(e2s)?;
    for (fid, name, _) in &l.files {
        *bytes += c.download(*fid, &dest.join(name.replace('/', "_"))).map_err(|e| format!("{name}: {e}"))?;
        *files += 1;
    }
    for (sub, name) in &l.folders {
        fetch_tree(c, *sub, &dest.join(name.replace('/', "_")), files, bytes)?;
    }
    Ok(())
}

pub fn accounts_text() -> String {
    let all = Accounts::load();
    if all.list.is_empty() {
        return "Noch kein Konto. In der App anmelden oder: nyza add-account <server> <email>".into();
    }
    all.list
        .iter()
        .map(|a| format!("{} {}  ({})", if all.active.as_ref() == Some(&a.id) { "*" } else { " " }, a.label(), a.name))
        .collect::<Vec<_>>()
        .join("\n")
}

fn status(e: &Engine) -> String {
    let st = e.summary();
    let mut out = crate::cli::progress_line(&st);
    for (n, sent, size) in &st.running {
        out += &format!("\nläuft: {n} {}%", sent * 100 / (*size).max(1));
    }
    for (n, why) in &st.errors {
        out += &format!("\nFehler: {n}: {why}");
    }
    out + if st.active { "" } else { "\nNichts mehr offen." }
}

/// The tools as MCP announces them.
pub fn tools() -> Value {
    let acc = json!({ "type": "string", "description": "Welche Cloud: wie der Nutzer sie nennt (\"NYZA Cloud\", \"Peak\"), Teil der Server-Adresse oder E-Mail; leer = die in der App aktive. Passt es auf mehrere, kommt ein Fehler mit der Liste: dann nachfragen, nicht raten." });
    let path = |d: &str| json!({ "type": "string", "description": d });
    let paths = json!({ "type": "array", "items": { "type": "string" }, "description": "Pfade in der Cloud, z. B. [\"Kunden/Peak/Logo.pdf\", \"Kunden/Peak/2025\"]" });
    let to = json!({ "type": "string", "description": "Zielordner in der Cloud, z. B. \"Kunden/Peak/2026\" (muss existieren; leer = oberste Ebene)" });
    let tool = |name: &str, desc: &str, req: &[&str], props: Value| {
        let mut p = props;
        p["account"] = acc.clone();
        json!({ "name": name, "description": desc, "inputSchema": { "type": "object", "required": req, "properties": p } })
    };
    json!([
        tool("accounts", "Listet die nyza-cloud-Konten dieses Macs (Server, E-Mail). * = aktiv.", &[], json!({})),
        tool("list", "Zeigt Unterordner und Dateien eines Cloud-Ordners.", &[], json!({ "path": path("Ordnerpfad, z. B. \"Kunden/Peak\" (leer = oberste Ebene)") })),
        tool("search", "Sucht Dateien und Ordner nach Namen; gibt ihre Pfade zurück.", &["query"], json!({ "query": path("Teil des Namens") })),
        tool("upload", "Lädt lokale Dateien/Ordner hoch (im Hintergrund, in Stücken, fortsetzbar; Ordnerstruktur bleibt). Fortschritt mit status.", &["paths"], json!({
            "paths": { "type": "array", "items": { "type": "string" }, "description": "Absolute lokale Pfade" },
            "to": to.clone(),
            "mode": { "type": "string", "enum": ["replace", "skip", "keep_both"], "description": "Wenn der Name im Ziel schon existiert: replace = ersetzen (alte bleibt als Version), skip = überspringen, keep_both = zusätzlich als „Name (2)“. Leer: gleiche Dateien überspringen, andere ersetzen." } })),
        tool("status", "Fortschritt der Uploads, die über diesen MCP-Server gestartet wurden.", &[], json!({})),
        tool("download", "Lädt eine Datei oder einen ganzen Ordner auf den Mac herunter.", &["path"], json!({ "path": path("Pfad in der Cloud"), "to": path("Lokaler Ordner (Standard: ~/Downloads)") })),
        tool("mkdir", "Legt einen Ordner an (fehlende Zwischenordner gleich mit).", &["path"], json!({ "path": path("z. B. \"Kunden/Peak/2026/Shooting\"") })),
        tool("move", "Verschiebt Dateien und Ordner in einen anderen Ordner.", &["paths", "to"], json!({ "paths": paths.clone(), "to": to.clone() })),
        tool("copy", "Kopiert Dateien und Ordner (mit Inhalt) in einen Ordner.", &["paths", "to"], json!({ "paths": paths.clone(), "to": to })),
        tool("rename", "Benennt eine Datei oder einen Ordner um.", &["path", "name"], json!({ "path": path("Pfad in der Cloud"), "name": path("Neuer Name (nur der Name, kein Pfad)") })),
        tool("delete", "Verschiebt Dateien/Ordner in den Papierkorb (mit restore zurückholbar). Nur auf ausdrücklichen Wunsch.", &["paths"], json!({ "paths": paths })),
        tool("trash", "Zeigt die Dateien im Papierkorb.", &[], json!({})),
        tool("restore", "Holt Dateien aus dem Papierkorb zurück (lag sie in einem gelöschten Ordner, kommt der Ordner mit).", &["names"], json!({ "names": { "type": "array", "items": { "type": "string" }, "description": "Dateinamen, wie trash sie zeigt" } })),
        tool("link", "Erstellt einen Freigabe-Link für einen Ordner oder eine Datei und kann ihn gleich per Mail verschicken.", &["path"], json!({
            "path": path("Pfad in der Cloud, z. B. \"Kunden/Peak/Logo.pdf\""),
            "name": path("Name des Links, sieht nur der Besitzer (Standard: Claude)"),
            "emails": { "type": "array", "items": { "type": "string" }, "description": "An diese Adressen schickt die Cloud den Link per Mail" },
            "message": path("Persönliche Nachricht in der Mail"),
            "password": path("Passwortschutz (optional)"),
            "expires": path("Gültig bis, JJJJ-MM-TT (optional)"),
            "allow_download": { "type": "boolean", "description": "Herunterladen erlauben (Standard: ja)" },
            "gallery": { "type": "boolean", "description": "Ordner als Galerie zeigen" } })),
        tool("links", "Listet alle Freigabe-Links mit Adresse, Passwort/Ablauf und Downloads.", &[], json!({})),
        tool("unlink", "Löscht einen Freigabe-Link (er funktioniert dann nicht mehr).", &["link"], json!({ "link": path("Die Link-Adresse oder #id aus links") })),
        tool("users", "Zeigt die Team-Mitglieder dieser Cloud.", &[], json!({})),
        tool("share_user", "Teilt einen Ordner oder eine Datei intern mit einem Team-Mitglied (es sieht ihn dann unter „Für mich geteilt“).", &["path", "user"], json!({
            "path": path("Pfad in der Cloud"), "user": path("E-Mail oder Name aus users"), "can_edit": { "type": "boolean", "description": "Darf bearbeiten/hochladen (Standard: nur ansehen)" } })),
        tool("versions", "Zeigt die früheren Versionen einer Datei.", &["path"], json!({ "path": path("Pfad der Datei") })),
        tool("restore_version", "Stellt eine frühere Version einer Datei wieder her.", &["path", "version"], json!({ "path": path("Pfad der Datei"), "version": path("#id aus versions") })),
        tool("favorite", "Markiert eine Datei oder einen Ordner als Favorit (oder entfernt ihn).", &["path"], json!({ "path": path("Pfad in der Cloud"), "on": { "type": "boolean", "description": "false = aus den Favoriten nehmen" } }))
    ])
}

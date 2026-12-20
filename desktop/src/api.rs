//! Talking to a nyza-cloud server, and the accounts (list in a JSON file, app passwords in the keychain).
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::Duration,
};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Account {
    pub id: String,
    pub server: String, // where the cloud lives, e.g. https://portal.peakmediahouse.at or https://host/cloud
    pub email: String,
    pub uid: i64,
    pub name: String,
}

impl Account {
    pub fn label(&self) -> String {
        let host = self.server.split("://").nth(1).unwrap_or(&self.server);
        format!("{} – {}", host, self.email)
    }
}

/// Where accounts.json and queue.json live. NYZA_HOME overrides it (tests, a second setup).
pub fn home() -> PathBuf {
    if let Ok(h) = std::env::var("NYZA_HOME") {
        return h.into();
    }
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library/Application Support/at.nyza.desktop")
}

#[derive(Serialize, Deserialize, Default)]
pub struct Accounts {
    pub list: Vec<Account>,
    pub active: Option<String>,
}

impl Accounts {
    pub fn load() -> Self {
        fs::read(home().join("accounts.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    pub fn save(&self) -> Result<(), String> {
        fs::create_dir_all(home()).map_err(|e| e.to_string())?;
        fs::write(home().join("accounts.json"), serde_json::to_vec_pretty(self).unwrap()).map_err(|e| e.to_string())
    }
    /// By id, e-mail, or words found in the server address, e-mail or name ("peak", "NYZA Cloud", "nic@");
    /// none = the active one. Several hits are an error, never a guess.
    pub fn find(&self, q: Option<&str>) -> Result<Account, String> {
        let Some(q) = q.map(str::trim).filter(|q| !q.is_empty()) else {
            return self.active.as_ref().and_then(|id| self.list.iter().find(|a| &a.id == id)).or(self.list.first()).cloned().ok_or_else(|| {
                "Noch kein Konto – in der App anmelden oder: nyza add-account <server> <email>".into()
            });
        };
        let ql = q.to_lowercase();
        if let Some(a) = self.list.iter().find(|a| a.id == q || a.email.to_lowercase() == ql) {
            return Ok(a.clone());
        }
        // "cloud" is how people call any of them ("die Peak-Cloud"), so it picks nothing
        let words: Vec<&str> = ql.split(|c: char| c.is_whitespace() || c == '-' || c == '_').filter(|w| !w.is_empty() && *w != "cloud").collect();
        let hits: Vec<&Account> = self
            .list
            .iter()
            .filter(|a| {
                let hay = format!("{} {} {}", a.server, a.email, a.name).to_lowercase();
                !words.is_empty() && words.iter().all(|w| hay.contains(w))
            })
            .collect();
        match hits.as_slice() {
            [a] => Ok((*a).clone()),
            [] => Err(format!("Kein Konto passt zu „{q}“. Es gibt:\n{}", self.labels())),
            _ => Err(format!("„{q}“ passt auf mehrere Konten, bitte genauer (z. B. die E-Mail):\n{}", hits.iter().map(|a| a.label()).collect::<Vec<_>>().join("\n"))),
        }
    }
    fn labels(&self) -> String {
        self.list.iter().map(|a| a.label()).collect::<Vec<_>>().join("\n")
    }
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        self.list.retain(|a| a.id != id);
        if self.active.as_deref() == Some(id) {
            self.active = self.list.first().map(|a| a.id.clone());
        }
        let _ = keychain(id).delete_credential();
        self.save()
    }
}

fn keychain(id: &str) -> keyring::Entry {
    keyring::Entry::new("nyza-desktop", id).expect("keychain entry")
}

#[derive(Debug)]
pub enum Error {
    Net(String),
    Http(u16, String),
}

impl Error {
    /// Worth trying again later: no connection (sleep, network change, server restart) or a busy server.
    pub fn retryable(&self) -> bool {
        match self {
            Error::Net(_) => true,
            Error::Http(s, _) => *s >= 500 || *s == 429 || *s == 408,
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Error::Net(m) => write!(f, "Keine Verbindung ({m})"),
            Error::Http(s, m) if m.is_empty() => write!(f, "Server antwortet mit {s}"),
            Error::Http(_, m) => write!(f, "{m}"),
        }
    }
}

fn agent() -> &'static ureq::Agent {
    static A: OnceLock<ureq::Agent> = OnceLock::new();
    A.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(15))
            .timeout_read(Duration::from_secs(90)) // a connection that died in sleep must not hang forever
            .timeout_write(Duration::from_secs(90))
            .user_agent(concat!("nyza-desktop/", env!("CARGO_PKG_VERSION")))
            .build()
    })
}

#[derive(Clone, Copy)]
pub enum Body<'a> {
    None,
    Json(&'a Value),
    Bytes(&'a str, &'a [u8]),
}

/// Sends the body while reporting how much has gone out, so a slow 8 MB chunk still moves the bar.
struct Counting<'a, F: FnMut(u64)> {
    data: &'a [u8],
    pos: usize,
    cb: F,
}

impl<F: FnMut(u64)> Read for Counting<'_, F> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = buf.len().min(self.data.len() - self.pos).min(256 * 1024);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        (self.cb)(self.pos as u64);
        Ok(n)
    }
}

fn send(req: ureq::Request, body: Body, progress: Option<&mut dyn FnMut(u64)>) -> Result<Value, Error> {
    let r = match (body, progress) {
        (Body::Json(v), _) => req.send_json(v),
        (Body::Bytes(ct, b), Some(cb)) => req
            .set("Content-Type", ct)
            .set("Content-Length", &b.len().to_string())
            .send(Counting { data: b, pos: 0, cb }),
        (Body::Bytes(ct, b), None) => req.set("Content-Type", ct).send_bytes(b),
        (Body::None, _) => req.call(),
    };
    match r {
        Ok(resp) => resp.into_json::<Value>().map_err(|e| Error::Net(e.to_string())),
        Err(ureq::Error::Status(code, resp)) => {
            let v: Value = resp.into_json().unwrap_or(Value::Null);
            Err(Error::Http(code, v["error"].as_str().unwrap_or("").to_string()))
        }
        Err(ureq::Error::Transport(t)) => Err(Error::Net(t.to_string())),
    }
}

/// "portal.peakmediahouse.at/" → "https://portal.peakmediahouse.at"
pub fn normalize_server(s: &str) -> String {
    let s = s.trim().trim_end_matches('/');
    if s.starts_with("http://") || s.starts_with("https://") { s.to_string() } else { format!("https://{s}") }
}

fn post(server: &str, path: &str, body: &Value, token: Option<&str>) -> Result<Value, Error> {
    let mut req = agent().post(&format!("{server}{path}"));
    if let Some(t) = token {
        req = req.set("Authorization", &format!("Bearer {t}"));
    }
    send(req, Body::Json(body), None)
}

/// E-mail + app password → API token (and the user). Needs a server with /api/auth/app-token.
pub fn app_token(server: &str, email: &str, app_password: &str) -> Result<(String, Value), Error> {
    match post(server, "/api/auth/app-token", &json!({ "email": email, "password": app_password }), None) {
        Ok(v) => Ok((v["token"].as_str().unwrap_or("").to_string(), v["user"].clone())),
        Err(Error::Http(404 | 405, _)) => Err(Error::Http(404, "Dieser Server kennt die Desktop-App noch nicht – bitte nyza-cloud aktualisieren".into())),
        Err(e) => Err(e),
    }
}

/// Signs in once and stores the account. With the account password the app makes its own app password,
/// so the password itself is never kept. Err("needs_2fa") = ask for the code and call again.
pub fn add_account(server: &str, email: &str, password: &str, code: Option<&str>, is_app_password: bool) -> Result<Account, String> {
    let server = normalize_server(server);
    let email = email.trim();
    let app_pw = if is_app_password {
        password.trim().to_string()
    } else {
        let v = post(&server, "/api/auth/login", &json!({ "email": email, "password": password }), None).map_err(login_err)?;
        let token = if v["requires_2fa"].as_bool() == Some(true) {
            let Some(code) = code.filter(|c| !c.trim().is_empty()) else { return Err("needs_2fa".into()) };
            let t = post(&server, "/api/auth/2fa/login", &json!({ "challenge": v["challenge"], "code": code.trim() }), None).map_err(|e| match e {
                Error::Http(401, m) => format!("Code nicht angenommen ({m})"),
                e => login_err(e),
            })?;
            t["token"].as_str().unwrap_or("").to_string()
        } else {
            v["token"].as_str().unwrap_or("").to_string()
        };
        let v = post(&server, "/api/app-passwords", &json!({ "name": format!("nyza Desktop ({})", computer_name()) }), Some(&token)).map_err(|e| e.to_string())?;
        v["password"].as_str().unwrap_or("").to_string()
    };
    let (_, user) = app_token(&server, email, &app_pw).map_err(login_err)?;
    let mut all = Accounts::load();
    // signing in again to a cloud that is already there renews it in place (same id: its uploads go on)
    let same = all.list.iter().position(|a| a.server == server && a.email.eq_ignore_ascii_case(email));
    let acc = Account {
        id: same.map(|i| all.list[i].id.clone()).unwrap_or_else(new_id),
        server,
        email: email.to_string(),
        uid: num(&user["id"]).unwrap_or(0),
        name: user["name"].as_str().unwrap_or("").to_string(),
    };
    keychain(&acc.id).set_password(&app_pw).map_err(|e| format!("Schlüsselbund: {e}"))?;
    match same {
        Some(i) => all.list[i] = acc.clone(),
        None => all.list.push(acc.clone()),
    }
    all.active = Some(acc.id.clone());
    all.save()?;
    Ok(acc)
}

fn login_err(e: Error) -> String {
    match e {
        Error::Http(401, _) => "E-Mail oder Passwort falsch".into(),
        Error::Net(m) => format!("Server nicht erreichbar ({m})"),
        e => e.to_string(),
    }
}

fn computer_name() -> String {
    std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Mac".into())
}

fn new_id() -> String {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    format!("{:x}", n ^ ((std::process::id() as u128) << 64))[..12].to_string()
}

/// PDO hands back numbers as strings on some servers.
pub fn num(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

#[derive(Clone, Default)]
pub struct Listing {
    pub folders: Vec<(i64, String)>,
    pub files: Vec<(i64, String, u64)>,
    pub tone: Option<String>, // the folder's colour; new subfolders take it, like in the web
    pub name: Option<String>, // the folder's own name (None on the top level)
}

/// One account's connection: fetches (and renews) its token from the app password in the keychain.
pub struct Client {
    pub acc: Account,
    token: Mutex<Option<String>>,
}

impl Client {
    pub fn new(acc: Account) -> Self {
        Client { acc, token: Mutex::new(None) }
    }

    pub fn token(&self) -> Result<String, Error> {
        if let Some(t) = self.token.lock().unwrap().clone() {
            return Ok(t);
        }
        let pw = keychain(&self.acc.id).get_password().map_err(|e| Error::Http(401, format!("App-Passwort nicht im Schlüsselbund ({e})")))?;
        let (t, _) = app_token(&self.acc.server, &self.acc.email, &pw).map_err(|e| match e {
            Error::Http(401, _) => Error::Http(401, "Abgemeldet: das App-Passwort gibt es nicht mehr – Konto neu hinzufügen".into()),
            e => e,
        })?;
        *self.token.lock().unwrap() = Some(t.clone());
        Ok(t)
    }

    /// A new token from the app password, not the kept one (that may be the one that expired).
    pub fn renew(&self) -> Result<String, Error> {
        *self.token.lock().unwrap() = None;
        self.token()
    }

    pub fn call(&self, method: &str, path: &str, body: Body, mut progress: Option<&mut dyn FnMut(u64)>) -> Result<Value, Error> {
        for attempt in 0..2 {
            let t = self.token()?;
            let req = agent().request(method, &format!("{}{}", self.acc.server, path)).set("Authorization", &format!("Bearer {t}"));
            let p: Option<&mut dyn FnMut(u64)> = match progress {
                Some(ref mut f) => Some(&mut **f),
                None => None,
            };
            match send(req, body, p) {
                Err(Error::Http(401, _)) if attempt == 0 => *self.token.lock().unwrap() = None, // expired: fetch a fresh one
                r => return r,
            }
        }
        unreachable!()
    }

    pub fn get(&self, path: &str) -> Result<Value, Error> {
        self.call("GET", path, Body::None, None)
    }
    pub fn post(&self, path: &str, body: Value) -> Result<Value, Error> {
        self.call("POST", path, Body::Json(&body), None)
    }
    pub fn patch(&self, path: &str, body: Value) -> Result<Value, Error> {
        self.call("PATCH", path, Body::Json(&body), None)
    }
    pub fn delete(&self, path: &str) -> Result<Value, Error> {
        self.call("DELETE", path, Body::None, None)
    }

    /// Every folder of the account: (id, parent, name).
    pub fn all_folders(&self) -> Result<Vec<(i64, Option<i64>, String)>, Error> {
        let v = self.get("/api/folders?all=1")?;
        Ok(v["folders"]
            .as_array()
            .map(|a| a.iter().filter_map(|f| Some((num(&f["id"])?, num(&f["parent_id"]), f["name"].as_str()?.to_string()))).collect())
            .unwrap_or_default())
    }

    /// Streams a file's content to `dest`; answers the bytes written.
    pub fn download(&self, id: i64, dest: &std::path::Path) -> Result<u64, Error> {
        for attempt in 0..2 {
            let t = self.token()?;
            let r = agent().get(&format!("{}/api/files/{id}/raw", self.acc.server)).set("Authorization", &format!("Bearer {t}")).call();
            match r {
                Ok(resp) => {
                    let tmp = dest.with_extension("nyza-part");
                    let mut f = fs::File::create(&tmp).map_err(|e| Error::Http(0, format!("{}: {e}", tmp.display())))?;
                    let n = std::io::copy(&mut resp.into_reader(), &mut f).map_err(|e| Error::Net(e.to_string()))?;
                    fs::rename(&tmp, dest).map_err(|e| Error::Http(0, e.to_string()))?;
                    return Ok(n);
                }
                Err(ureq::Error::Status(401, _)) if attempt == 0 => *self.token.lock().unwrap() = None,
                Err(ureq::Error::Status(code, resp)) => {
                    let v: Value = resp.into_json().unwrap_or(Value::Null);
                    return Err(Error::Http(code, v["error"].as_str().unwrap_or("").to_string()));
                }
                Err(ureq::Error::Transport(t)) => return Err(Error::Net(t.to_string())),
            }
        }
        unreachable!()
    }

    pub fn listing(&self, folder: Option<i64>) -> Result<Listing, Error> {
        let (folders, files, tone, name) = match folder {
            Some(id) => {
                let v = self.get(&format!("/api/folders/{id}"))?;
                (v["subfolders"].clone(), v["files"].clone(), v["folder"]["tone"].as_str().map(String::from), v["folder"]["name"].as_str().map(String::from))
            }
            // shortcut: the server lists at most 200 files on the top level, so the "already there" check can miss some there and upload them again as a new version; fine until someone keeps thousands of loose files at the top.
            None => (self.get("/api/folders")?["folders"].clone(), self.get("/api/files?root=1&limit=200")?["files"].clone(), None, None),
        };
        let arr = |v: &Value| v.as_array().cloned().unwrap_or_default();
        Ok(Listing {
            folders: arr(&folders).iter().filter_map(|f| Some((num(&f["id"])?, f["name"].as_str()?.to_string()))).collect(),
            files: arr(&files)
                .iter()
                .filter_map(|f| Some((num(&f["id"])?, f["name"].as_str()?.to_string(), num(&f["size"]).unwrap_or(0) as u64)))
                .collect(),
            tone,
            name,
        })
    }

    pub fn create_folder(&self, parent: Option<i64>, name: &str, tone: Option<&str>) -> Result<i64, Error> {
        // kind must be sent: the server stores NULL without it and fails
        let v = self.post("/api/folders", json!({ "name": name, "parent_id": parent, "kind": "normal", "tone": tone.unwrap_or("violet") }))?;
        num(&v["folder"]["id"]).ok_or_else(|| Error::Http(500, "Ordner ohne id".into()))
    }

    /// "Kunden/Peak" → folder id (None = top level). Only existing folders.
    pub fn resolve_path(&self, path: &str) -> Result<Option<i64>, String> {
        let mut cur = None;
        for name in path.split('/').filter(|s| !s.is_empty()) {
            let l = self.listing(cur).map_err(|e| e.to_string())?;
            cur = Some(pick(&l.folders, name, |f| &f.1).map(|f| f.0).ok_or_else(|| format!("Ordner „{name}“ nicht gefunden"))?);
        }
        Ok(cur)
    }

    pub fn chunk_init(&self, folder: Option<i64>, name: &str, size: u64, fingerprint: &str) -> Result<(String, u64), Error> {
        let v = self.post(
            "/api/files/chunk/init",
            json!({ "folder_id": folder, "file_name": name, "total_size": size, "chunk_size": CHUNK, "fingerprint": fingerprint }),
        )?;
        Ok((v["session_id"].as_str().unwrap_or("").to_string(), num(&v["received"]).unwrap_or(0) as u64))
    }

    /// Sends the bytes that start at `offset`; answers how much the server has now.
    pub fn chunk_append(&self, sid: &str, offset: u64, data: &[u8], progress: &mut dyn FnMut(u64)) -> Result<u64, Error> {
        let v = self.call("POST", &format!("/api/files/chunk/{sid}?offset={offset}"), Body::Bytes("application/octet-stream", data), Some(progress))?;
        Ok(num(&v["received"]).unwrap_or(0) as u64)
    }

    pub fn chunk_status(&self, sid: &str) -> Result<u64, Error> {
        Ok(num(&self.get(&format!("/api/files/chunk/{sid}"))?["received"]).unwrap_or(0) as u64)
    }

    /// `mode` on a taken name: "" / replace = new version, keep_both = "Name (2)".
    pub fn chunk_finalize(&self, sid: &str, mode: &str) -> Result<(), Error> {
        match self.post(&format!("/api/files/chunk/{sid}/finalize"), json!({ "mode": mode })) {
            Err(Error::Http(409, _)) => Ok(()), // the answer to an earlier try got lost: it is already done
            r => r.map(|_| ()),
        }
    }

    /// Empty files can't go through the chunk upload (it needs a size), so they take the plain form upload.
    pub fn upload_empty(&self, folder: Option<i64>, name: &str, mode: &str) -> Result<(), Error> {
        let b = "nyzaDesktopBoundary7f3a";
        let mut body = format!("--{b}\r\nContent-Disposition: form-data; name=\"mode\"\r\n\r\n{mode}\r\n");
        if let Some(f) = folder {
            body += &format!("--{b}\r\nContent-Disposition: form-data; name=\"folder_id\"\r\n\r\n{f}\r\n");
        }
        body += &format!(
            "--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{}\"\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--{b}--\r\n",
            name.replace('"', "%22")
        );
        self.call("POST", "/api/files", Body::Bytes(&format!("multipart/form-data; boundary={b}"), body.as_bytes()), None).map(|_| ())
    }
}

/// By name: exactly, else without case (the server treats names that way).
pub fn pick<'a, T>(list: &'a [T], name: &str, key: impl Fn(&T) -> &String) -> Option<&'a T> {
    list.iter().find(|x| key(x) == name).or_else(|| list.iter().find(|x| key(x).to_lowercase() == name.to_lowercase()))
}

pub const CHUNK: u64 = 8 * 1024 * 1024; // same as the web upload

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cloud_is_found_by_its_name_and_never_guessed() {
        let acc = |id: &str, server: &str, email: &str| Account { id: id.into(), server: server.into(), email: email.into(), uid: 1, name: "Nic".into() };
        let all = Accounts {
            list: vec![
                acc("a", "https://cloud.nyza-studio.at", "nic@nyza-studio.at"),
                acc("b", "https://portal.peakmediahouse.at", "nic@caha.info"),
                acc("c", "https://portal.peakmediahouse.at", "office@peakmediahouse.at"),
            ],
            active: Some("b".into()),
        };
        let id = |q: Option<&str>| all.find(q).map(|a| a.id);
        assert_eq!(id(None).unwrap(), "b");
        assert_eq!(id(Some("NYZA Cloud")).unwrap(), "a");
        assert_eq!(id(Some("nyza-studio")).unwrap(), "a");
        assert_eq!(id(Some("nic@caha.info")).unwrap(), "b");
        assert_eq!(id(Some("peak office")).unwrap(), "c");
        assert!(id(Some("Peak-Cloud")).unwrap_err().contains("mehrere"));
        assert!(id(Some("dropbox")).unwrap_err().contains("Kein Konto"));
        assert!(id(Some("cloud")).is_err());
    }
}

//! The upload queue: files go up in 8 MB chunks through the server's resumable upload. A lost connection
//! (sleep, network change, dead spot) is retried until it comes back and the upload carries on where the
//! server stopped. The app keeps the queue on disk, so a quit or crash continues on the next start.
use crate::api::{Accounts, Client, Error, Listing, CHUNK};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, UNIX_EPOCH},
};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum St {
    Waiting,
    Running,
    Paused,
    Done,
    Skipped, // already in the cloud (same name and size), or skipped on purpose
    Failed,
    Conflict, // the name is taken in the cloud: waits for Ersetzen / Überspringen / Beide behalten
    Canceled,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Job {
    pub id: u64,
    pub account: String,
    pub path: PathBuf,
    pub folder: Option<i64>, // where it was dropped (None = top level)
    pub dir: String,         // subfolders below that, "Shooting/RAW"
    pub size: u64,
    pub st: St,
    #[serde(default)]
    pub err: String,
    #[serde(default)]
    pub mode: String, // on a taken name: replace (new version), skip, keep_both; "" = not decided yet
    #[serde(default)]
    pub ask: bool, // the app asks on a taken name; CLI/MCP skip identical files and version the rest
    #[serde(default)]
    pub batch: u64, // one drop: the answer to the conflict question counts for all of it, like in the web
    #[serde(default)]
    pub at: String, // the drop folder's name, for the question
}

impl Job {
    pub fn name(&self) -> String {
        self.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Queue {
    jobs: Vec<Job>,
    next: u64,
}

/// One line of the upload window.
#[derive(Serialize, Debug)]
pub struct Row {
    pub id: u64,
    pub name: String,
    pub size: u64,
    pub st: St,
    pub sent: u64,
    pub err: String,
}

#[derive(Serialize, Default, Debug)]
pub struct Summary {
    pub files: usize,
    pub done: usize,
    pub failed: usize,
    pub bytes: u64,
    pub sent: u64,
    pub paused: usize,
    pub canceled: usize,
    pub active: bool, // something left to do (or waiting for the conflict question)
    pub note: String,
    pub running: Vec<(String, u64, u64)>, // name, sent, size
    pub errors: Vec<(String, String)>,    // name, why
    pub seq: u64,                         // goes up with every finished file
    pub conflict: usize,                  // files whose name is taken, waiting for the question
    pub conflicts: Vec<(String, u64)>,    // the first few: name, size
    pub conflict_folder: Option<i64>,     // drop folder of the first one (the web remembers the answer per folder)
    pub conflict_at: String,              // and its name
    pub conflict_files: usize,            // all files of the uploads that wait for the question
    pub items: Vec<Row>,
}

enum Stop {
    Pause,
    Fail(Error),
}

impl From<Error> for Stop {
    fn from(e: Error) -> Self {
        Stop::Fail(e)
    }
}

const DELAYS: [u64; 7] = [1, 2, 4, 8, 15, 30, 60];
const JUNK: [&str; 12] = [
    ".ds_store", ".localized", ".apdisk", "thumbs.db", "desktop.ini", "ehthumbs.db", ".trashes", ".spotlight-v100", ".temporaryitems",
    ".fseventsd", ".documentrevisions-v100", ".volumeicon.icns",
];

/// Finder/Explorer leftovers the server would hide anyway (same list as its WebDAV).
pub fn is_junk(name: &str) -> bool {
    let n = name.to_lowercase();
    n.starts_with("._") || JUNK.contains(&n.as_str())
}

pub struct Engine {
    q: Mutex<Queue>,
    cv: Condvar,
    file: Option<PathBuf>,
    dirty: Mutex<bool>,
    live: Mutex<HashMap<u64, u64>>, // running job → bytes the server has
    note: Mutex<String>,
    seq: Mutex<u64>,
    clients: Mutex<HashMap<String, Arc<Client>>>,
    dirs: Mutex<HashMap<(String, Option<i64>), Listing>>, // also serialises folder creation, so a folder is made once
}

impl Engine {
    /// `file`: where the queue is kept between starts (the app); None = in memory only (CLI, MCP).
    pub fn new(file: Option<PathBuf>) -> Arc<Self> {
        let mut q: Queue = file.as_ref().and_then(|f| fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        for j in q.jobs.iter_mut().filter(|j| j.st == St::Running) {
            j.st = St::Waiting; // was cut off by a quit or crash: the server still has its part
        }
        Arc::new(Engine {
            q: Mutex::new(q),
            cv: Condvar::new(),
            file,
            dirty: Mutex::new(false),
            live: Mutex::default(),
            note: Mutex::default(),
            seq: Mutex::new(0),
            clients: Mutex::default(),
            dirs: Mutex::default(),
        })
    }

    pub fn start(self: &Arc<Self>, workers: usize) {
        for _ in 0..workers {
            let e = self.clone();
            thread::spawn(move || e.worker());
        }
    }

    pub fn client(&self, account: &str) -> Result<Arc<Client>, String> {
        let mut c = self.clients.lock().unwrap();
        if let Some(cl) = c.get(account) {
            return Ok(cl.clone());
        }
        let acc = Accounts::load().list.into_iter().find(|a| a.id == account).ok_or("Konto nicht mehr vorhanden")?;
        let cl = Arc::new(Client::new(acc));
        c.insert(account.to_string(), cl.clone());
        Ok(cl)
    }

    pub fn forget_account(&self, account: &str) {
        self.clients.lock().unwrap().remove(account);
    }

    /// Queues files and whole folders (their structure is rebuilt in the cloud). Returns the number of files.
    /// `ask`: stop at a taken name and ask (the app); `mode`: what to do then without asking.
    pub fn add(&self, account: &str, folder: Option<i64>, paths: &[PathBuf], ask: bool, mode: &str) -> usize {
        let mut found = Vec::new();
        for p in paths {
            let base = p.parent().unwrap_or(Path::new("/")).to_path_buf();
            walk(p, &base, &mut found);
        }
        self.dirs.lock().unwrap().clear(); // folders may have changed in the web meanwhile
        let mut q = self.q.lock().unwrap();
        // CLI/MCP: a new round starts a new list. The app keeps it until it's closed, like the web's upload window.
        if !ask && !q.jobs.iter().any(|j| open(j.st)) {
            q.jobs.retain(|j| j.st == St::Failed);
        }
        let queued: HashSet<(String, Option<i64>, PathBuf)> = q
            .jobs
            .iter()
            .filter(|j| open(j.st))
            .map(|j| (j.account.clone(), j.folder, j.path.clone()))
            .collect();
        let mut n = 0;
        let batch = q.next + 1;
        for (path, dir, size) in found {
            if queued.contains(&(account.to_string(), folder, path.clone())) {
                continue; // dropped twice
            }
            q.next += 1;
            let id = q.next;
            q.jobs.push(Job {
                id,
                account: account.to_string(),
                path,
                folder,
                dir,
                size,
                st: St::Waiting,
                err: String::new(),
                mode: mode.to_string(),
                ask,
                batch,
                at: String::new(),
            });
            n += 1;
        }
        self.changed(&mut q);
        n
    }

    /// All of them, like "Alle pausieren" / "Alle fortsetzen" in the web.
    pub fn set_paused(&self, paused: bool) {
        let mut q = self.q.lock().unwrap();
        for j in q.jobs.iter_mut() {
            match j.st {
                St::Waiting | St::Running if paused => j.st = St::Paused,
                St::Paused if !paused => j.st = St::Waiting,
                _ => {}
            }
        }
        self.changed(&mut q);
    }

    /// Something is going up or waiting to (not paused, not waiting for the conflict question).
    pub fn busy(&self) -> bool {
        self.q.lock().unwrap().jobs.iter().any(|j| matches!(j.st, St::Waiting | St::Running))
    }

    /// One file: pause, resume or cancel (a running one stops after the piece it is sending).
    pub fn job(&self, id: u64, action: &str) {
        let mut q = self.q.lock().unwrap();
        if let Some(j) = q.jobs.iter_mut().find(|j| j.id == id) {
            j.st = match (action, j.st) {
                ("pause", St::Waiting | St::Running) => St::Paused,
                ("resume", St::Paused) => St::Waiting,
                ("cancel", s) if open(s) => St::Canceled,
                (_, s) => s,
            };
        }
        self.changed(&mut q);
    }

    pub fn cancel_all(&self) {
        let mut q = self.q.lock().unwrap();
        for j in q.jobs.iter_mut().filter(|j| open(j.st)) {
            j.st = St::Canceled;
        }
        self.changed(&mut q);
    }

    pub fn retry_failed(&self) {
        let mut q = self.q.lock().unwrap();
        for j in q.jobs.iter_mut().filter(|j| j.st == St::Failed) {
            j.st = St::Waiting;
            j.err.clear();
        }
        self.changed(&mut q);
    }

    /// The answer to "Datei bereits vorhanden": counts for every upload (drop) that is waiting for it, also for the
    /// files in it not checked yet. "cancel" drops what of those uploads has not started.
    pub fn resolve_conflicts(&self, mode: &str) {
        let mut q = self.q.lock().unwrap();
        let batches: HashSet<u64> = q.jobs.iter().filter(|j| j.st == St::Conflict).map(|j| j.batch).collect();
        if mode == "cancel" {
            q.jobs.retain(|j| !(batches.contains(&j.batch) && matches!(j.st, St::Waiting | St::Conflict)));
        } else {
            for j in q.jobs.iter_mut().filter(|j| batches.contains(&j.batch)) {
                if j.mode.is_empty() {
                    j.mode = mode.to_string();
                }
                if j.st == St::Conflict {
                    j.st = if mode == "skip" { St::Skipped } else { St::Waiting };
                }
            }
        }
        self.changed(&mut q);
    }

    /// Closes the upload window: the finished ones go, what is still open stays.
    pub fn clear(&self) {
        let mut q = self.q.lock().unwrap();
        q.jobs.retain(|j| open(j.st));
        self.changed(&mut q);
    }

    pub fn summary(&self) -> Summary {
        let q = self.q.lock().unwrap();
        let live = self.live.lock().unwrap();
        let mut s = Summary { note: self.note.lock().unwrap().clone(), seq: *self.seq.lock().unwrap(), ..Default::default() };
        let conflicted: HashSet<u64> = q.jobs.iter().filter(|j| j.st == St::Conflict).map(|j| j.batch).collect();
        // shortcut: past 300 files the window lists only what is not finished yet (a big folder would send thousands of lines a second); a full list would need paging.
        let long = q.jobs.len() > 300;
        for j in &q.jobs {
            s.conflict_files += conflicted.contains(&j.batch) as usize;
            let have = match j.st {
                St::Done | St::Skipped => j.size,
                St::Running | St::Paused => live.get(&j.id).copied().unwrap_or(0),
                _ => 0,
            };
            if s.items.len() < 300 && !(long && matches!(j.st, St::Done | St::Skipped | St::Canceled)) {
                s.items.push(Row { id: j.id, name: j.name(), size: j.size, st: j.st, sent: have, err: j.err.clone() });
            }
            s.files += 1;
            s.bytes += j.size;
            match j.st {
                St::Done | St::Skipped => {
                    s.done += 1;
                    s.sent += j.size;
                }
                St::Running => {
                    s.sent += have;
                    s.running.push((j.name(), have, j.size));
                }
                St::Paused => {
                    s.paused += 1;
                    s.sent += have;
                }
                St::Canceled => s.canceled += 1,
                St::Failed => {
                    s.failed += 1;
                    if s.errors.len() < 20 {
                        s.errors.push((j.name(), j.err.clone()));
                    }
                }
                St::Conflict => {
                    if s.conflict == 0 {
                        s.conflict_folder = j.folder;
                        s.conflict_at = j.at.clone();
                    }
                    s.conflict += 1;
                    if s.conflicts.len() < 3 {
                        s.conflicts.push((j.name(), j.size));
                    }
                }
                St::Waiting => {}
            }
            s.active |= matches!(j.st, St::Waiting | St::Running | St::Conflict);
        }
        if s.running.is_empty() {
            s.note.clear();
        }
        s
    }

    /// Writes the queue if it changed (called about once a second by the app; not per file, a queue can be long).
    pub fn flush(&self) {
        let Some(f) = &self.file else { return };
        if !std::mem::replace(&mut *self.dirty.lock().unwrap(), false) {
            return;
        }
        let body = serde_json::to_vec(&*self.q.lock().unwrap()).unwrap();
        let tmp = f.with_extension("tmp");
        let _ = fs::create_dir_all(f.parent().unwrap());
        if fs::write(&tmp, body).is_ok() {
            let _ = fs::rename(tmp, f);
        }
    }

    fn changed(&self, _q: &mut Queue) {
        *self.dirty.lock().unwrap() = true;
        self.cv.notify_all();
    }

    fn worker(self: Arc<Self>) {
        loop {
            let job = {
                let mut q = self.q.lock().unwrap();
                loop {
                    if let Some(j) = q.jobs.iter_mut().find(|j| j.st == St::Waiting) {
                        j.st = St::Running;
                        break j.clone();
                    }
                    q = self.cv.wait(q).unwrap();
                }
            };
            let mut at = String::new();
            let r = self.run(&job, &mut at);
            if r.is_ok() {
                self.live.lock().unwrap().remove(&job.id); // a paused one keeps showing how far it got
            }
            let mut q = self.q.lock().unwrap();
            // paused or canceled meanwhile: that stays
            if let Some(j) = q.jobs.iter_mut().find(|j| j.id == job.id && j.st == St::Running) {
                match r {
                    Ok(St::Conflict) => {
                        j.st = St::Conflict;
                        j.at = at;
                    }
                    Ok(st) => {
                        j.st = st;
                        *self.seq.lock().unwrap() += 1;
                    }
                    Err(Stop::Pause) => j.st = St::Waiting,
                    Err(Stop::Fail(e)) => {
                        j.st = St::Failed;
                        j.err = e.to_string();
                    }
                }
            }
            self.changed(&mut q);
        }
    }

    /// The file was paused or canceled (or the list closed) while it was going up.
    fn stopped(&self, id: u64) -> bool {
        !self.q.lock().unwrap().jobs.iter().any(|j| j.id == id && j.st == St::Running)
    }

    /// Runs `f` until it works: waits out lost connections and busy servers, gives up on real refusals.
    fn retry<T>(&self, id: u64, mut f: impl FnMut() -> Result<T, Error>) -> Result<T, Stop> {
        let mut i = 0;
        loop {
            match f() {
                Ok(v) => {
                    if i > 0 {
                        self.note.lock().unwrap().clear();
                    }
                    return Ok(v);
                }
                // no connection: wait as long as it takes; a server that keeps failing: give up after ~5 minutes
                Err(e) if e.retryable() && (matches!(e, Error::Net(_)) || i < 9) => {
                    let wait = DELAYS[i.min(DELAYS.len() - 1)];
                    *self.note.lock().unwrap() = format!("{e} – neuer Versuch in {wait} s");
                    for _ in 0..wait {
                        if self.stopped(id) {
                            return Err(Stop::Pause);
                        }
                        thread::sleep(Duration::from_secs(1));
                    }
                    i += 1;
                }
                Err(e) => return Err(Stop::Fail(e)),
            }
        }
    }

    /// The cloud folder for `dir` below `base`, made where missing (and reused when it is there).
    fn resolve(&self, c: &Client, base: Option<i64>, dir: &str) -> Result<Option<i64>, Error> {
        let mut cur = base;
        for name in dir.split('/').filter(|s| !s.is_empty()) {
            let mut cache = self.dirs.lock().unwrap();
            let l = listing(&mut cache, c, cur)?;
            cur = Some(match l.folders.iter().find(|(_, n)| n == name) {
                Some((id, _)) => *id,
                None => {
                    let id = c.create_folder(cur, name, l.tone.as_deref())?;
                    l.folders.push((id, name.to_string()));
                    id
                }
            });
        }
        Ok(cur)
    }

    /// Done, Skipped, or Conflict (then `at` gets the drop folder's name for the question).
    fn run(&self, job: &Job, at: &mut String) -> Result<St, Stop> {
        let c = self.client(&job.account).map_err(|e| Stop::Fail(Error::Http(0, e)))?;
        let name = job.name();
        let meta = fs::metadata(&job.path).map_err(|e| Stop::Fail(Error::Http(0, format!("Datei nicht lesbar: {e}"))))?;
        let size = meta.len();
        let folder = self.retry(job.id, || self.resolve(&c, job.folder, &job.dir))?;
        let lower = name.to_lowercase(); // the server compares names without case, like the web does
        let there = self.retry(job.id, || {
            let mut cache = self.dirs.lock().unwrap();
            Ok(listing(&mut cache, &c, folder)?.files.iter().find(|(_, n, _)| n.to_lowercase() == lower).map(|f| f.2))
        })?;
        let mode = match (there, job.mode.as_str()) {
            (None, _) => "",
            (Some(_), "skip") => return Ok(St::Skipped),
            (Some(_), m @ ("replace" | "keep_both")) => m,
            (Some(_), _) if job.ask => {
                *at = self.retry(job.id, || Ok(listing(&mut self.dirs.lock().unwrap(), &c, job.folder)?.name.clone()))?.unwrap_or_else(|| "Meine Dateien".into());
                return Ok(St::Conflict);
            }
            (Some(s), _) if s == size => return Ok(St::Skipped), // CLI/MCP without a mode: the same file is there already
            (Some(_), _) => "replace",
        };
        if size == 0 {
            self.retry(job.id, || c.upload_empty(folder, &name, mode))?;
            return Ok(St::Done);
        }
        let fp = fingerprint(&job.path, size, &meta).map_err(|e| Stop::Fail(Error::Http(0, format!("Datei nicht lesbar: {e}"))))?;
        let mut f = File::open(&job.path).map_err(|e| Stop::Fail(Error::Http(0, format!("Datei nicht lesbar: {e}"))))?;
        let mut buf = Vec::with_capacity(CHUNK as usize);
        'session: loop {
            let (sid, mut off) = self.retry(job.id, || c.chunk_init(folder, &name, size, &fp))?;
            while off < size {
                if self.stopped(job.id) {
                    return Err(Stop::Pause);
                }
                self.live.lock().unwrap().insert(job.id, off);
                buf.clear();
                f.seek(SeekFrom::Start(off)).and_then(|_| (&mut f).take(CHUNK.min(size - off)).read_to_end(&mut buf)).map_err(|e| Stop::Fail(Error::Http(0, e.to_string())))?;
                if buf.is_empty() {
                    return Err(Stop::Fail(Error::Http(0, "Die Datei ist während des Hochladens kleiner geworden".into())));
                }
                let base = off;
                let mut report = |p: u64| {
                    self.live.lock().unwrap().insert(job.id, base + p);
                };
                match self.retry(job.id, || c.chunk_append(&sid, base, &buf, &mut report)) {
                    Ok(have) => off = have,
                    Err(Stop::Fail(Error::Http(409, _))) => off = self.retry(job.id, || c.chunk_status(&sid))?, // out of step: go on from what the server has
                    Err(Stop::Fail(Error::Http(404, _))) => continue 'session, // cleaned up after a long break: start over
                    Err(e) => return Err(e),
                }
            }
            self.live.lock().unwrap().insert(job.id, size);
            match self.retry(job.id, || c.chunk_finalize(&sid, mode)) {
                Err(Stop::Fail(Error::Http(404, _))) => continue 'session,
                r => return r.map(|_| St::Done),
            }
        }
    }
}

/// Still to do: not finished, failed or canceled.
fn open(s: St) -> bool {
    matches!(s, St::Waiting | St::Running | St::Paused | St::Conflict)
}

fn listing<'a>(cache: &'a mut HashMap<(String, Option<i64>), Listing>, c: &Client, folder: Option<i64>) -> Result<&'a mut Listing, Error> {
    let key = (c.acc.id.clone(), folder);
    if !cache.contains_key(&key) {
        let l = c.listing(folder)?;
        cache.insert(key.clone(), l);
    }
    Ok(cache.get_mut(&key).unwrap())
}

/// Same as the web upload's: size, change date and the start of the file, so a file the browser
/// began uploading can be finished here and the other way round.
fn fingerprint(path: &Path, size: u64, meta: &fs::Metadata) -> std::io::Result<String> {
    let ms = meta.modified()?.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let mut head = Vec::new();
    File::open(path)?.take(1024 * 1024).read_to_end(&mut head)?;
    let h = Sha256::digest(&head);
    Ok(format!("{size}-{ms}-{}", h[..12].iter().map(|b| format!("{b:02x}")).collect::<String>()))
}

/// Collects (file, its folder below `base`, size), skipping links and Finder leftovers.
fn walk(p: &Path, base: &Path, out: &mut Vec<(PathBuf, String, u64)>) {
    let Ok(meta) = fs::symlink_metadata(p) else { return };
    if p.file_name().map(|n| is_junk(&n.to_string_lossy())).unwrap_or(false) {
        return;
    }
    if meta.is_dir() {
        let Ok(rd) = fs::read_dir(p) else { return };
        let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
        entries.sort();
        for e in entries {
            walk(&e, base, out);
        }
    } else if meta.is_file() {
        let dir = p.parent().and_then(|d| d.strip_prefix(base).ok()).map(|d| d.to_string_lossy().replace('\\', "/")).unwrap_or_default();
        out.push((p.to_path_buf(), dir, meta.len()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue_file(name: &str, body: &str) -> PathBuf {
        let f = std::env::temp_dir().join(format!("nyza-{name}-{}.json", std::process::id()));
        fs::write(&f, body).unwrap();
        f
    }

    #[test]
    fn a_paused_file_stays_paused_after_a_restart_and_a_cut_off_file_goes_on() {
        let f = queue_file(
            "pause",
            r#"{"jobs":[{"id":1,"account":"x","path":"/nope","folder":null,"dir":"","size":5,"st":"paused"},
                        {"id":2,"account":"x","path":"/nope","folder":null,"dir":"","size":5,"st":"running"}],"next":2}"#,
        );
        let e = Engine::new(Some(f.clone()));
        e.start(2);
        thread::sleep(Duration::from_millis(300));
        let s = e.summary();
        // the cut-off one ran again (and failed: no such account), the paused one waited
        assert!(s.paused == 1 && s.failed == 1 && s.active == false, "{s:?}");
        e.set_paused(false);
        thread::sleep(Duration::from_millis(300));
        assert_eq!(e.summary().failed, 2);
        e.flush();
        assert!(!fs::read_to_string(&f).unwrap().contains("paused"));
        fs::remove_file(f).unwrap();
    }

    #[test]
    fn the_conflict_answer_counts_for_the_whole_drop_and_cancel_drops_its_rest() {
        let job = |id: u64, st: &str, batch: u64| format!(r#"{{"id":{id},"account":"x","path":"/a{id}","folder":null,"dir":"","size":1,"st":"{st}","batch":{batch},"ask":true}}"#);
        let body = format!(r#"{{"jobs":[{},{},{},{}],"next":4}}"#, job(1, "done", 1), job(2, "conflict", 1), job(3, "waiting", 1), job(4, "waiting", 2));
        let e = Engine::new(Some(queue_file("conflict", &body))); // no workers: nothing runs
        assert_eq!((e.summary().conflict, e.summary().conflict_files), (1, 3));
        e.resolve_conflicts("keep_both");
        let modes: Vec<(St, String)> = e.q.lock().unwrap().jobs.iter().map(|j| (j.st, j.mode.clone())).collect();
        assert_eq!(
            modes,
            vec![(St::Done, "keep_both".into()), (St::Waiting, "keep_both".into()), (St::Waiting, "keep_both".into()), (St::Waiting, "".into())]
        );
        e.q.lock().unwrap().jobs[3].st = St::Conflict;
        e.resolve_conflicts("cancel");
        let left: Vec<u64> = e.q.lock().unwrap().jobs.iter().map(|j| j.id).collect();
        assert_eq!(left, vec![1, 2, 3]); // only drop 2 is gone
        fs::remove_file(e.file.clone().unwrap()).unwrap();
    }

    #[test]
    fn walk_keeps_structure_and_drops_junk() {
        let root = std::env::temp_dir().join(format!("nyza-walk-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Shooting/RAW")).unwrap();
        fs::write(root.join("Shooting/a.jpg"), b"a").unwrap();
        fs::write(root.join("Shooting/RAW/b.cr3"), b"bb").unwrap();
        fs::write(root.join("Shooting/.DS_Store"), b"x").unwrap();
        fs::write(root.join("Shooting/._a.jpg"), b"x").unwrap();
        let mut out = Vec::new();
        walk(&root.join("Shooting"), &root, &mut out);
        let got: Vec<(String, String, u64)> = out.iter().map(|(p, d, s)| (p.file_name().unwrap().to_string_lossy().into(), d.clone(), *s)).collect();
        assert_eq!(got, vec![("b.cr3".into(), "Shooting/RAW".into(), 2), ("a.jpg".into(), "Shooting".into(), 1)]);
        fs::remove_dir_all(root).unwrap();
    }
}

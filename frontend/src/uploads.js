// Shared upload logic for owner + public-client flows.
// Files above CHUNK_THRESHOLD go through the resumable chunked endpoints
// (init → append* → finalize); smaller ones use a single multipart POST.
// Each chunk is retried a few times on transient network errors → "resume".

import { API } from './api.js';

const CHUNK_THRESHOLD = 8 * 1024 * 1024;   // 8 MB
const CHUNK_SIZE = 8 * 1024 * 1024;        // 8 MB
const RETRY_DELAYS = [1, 2, 4, 8, 15, 30, 30, 30]; // seconds, ~2 min in all: rides out a dead spot on the train

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chrome (and other browsers) freeze/throttle background tabs after a few
// minutes to save CPU/battery — queued microtasks (XHR onload/onprogress
// handlers) stop running, so the upload loop stalls until the tab is
// foregrounded again. Holding a Web Lock is one of the documented
// exemptions from that freezing, so we keep one held for the duration of
// the upload run. Falls back to running unguarded where unsupported.
//
// The lock name is unique per run: holding *any* lock is what earns the
// exemption, so there is nothing to gain from sharing one — and a shared
// name made every upload wait behind any other tab (or a hung earlier run)
// still holding it, so new uploads silently never started.
let lockSeq = 0;
const lockPrefix = 'nyza-upload-' + Math.random().toString(36).slice(2) + '-';
export function withUploadLock(fn) {
  const run = () => withWakeLock(fn);
  if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) return run();
  try {
    return navigator.locks.request(lockPrefix + (++lockSeq), run);
  } catch {
    return run();
  }
}

// Phones stop a web page as soon as the screen locks or the app goes to the
// background — no browser API can upload from there (that needs a native app).
// What we can do: keep the screen awake while uploading, so an idle phone doesn't
// lock itself mid-upload. Re-acquired when the page comes back (the OS drops it on hide).
async function withWakeLock(fn) {
  if (typeof navigator === 'undefined' || !navigator.wakeLock) return fn();
  let lock = null;
  const grab = async () => { try { if (document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen'); } catch { lock = null; } };
  const onVis = () => { if (document.visibilityState === 'visible' && (!lock || lock.released)) grab(); };
  await grab();
  document.addEventListener('visibilitychange', onVis);
  try { return await fn(); }
  finally { document.removeEventListener('visibilitychange', onVis); try { lock && !lock.released && lock.release(); } catch {} }
}

// Waits the delay, but goes on right away when the browser reports the connection is back.
const waitOnline = (sec) => new Promise((r) => {
  const done = () => { clearTimeout(t); window.removeEventListener('online', done); r(); };
  const t = setTimeout(done, sec * 1000);
  window.addEventListener('online', done);
});

async function appendWithRetry(appendFn, sid, blob, onChunkProgress) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await appendFn(sid, blob, onChunkProgress);
    } catch (err) {
      if (err.code === 'aborted' || err.status === 409 || (err.status >= 400 && err.status < 500) || attempt >= RETRY_DELAYS.length) throw err;
      await waitOnline(RETRY_DELAYS[attempt]);
    }
  }
}

// Same file dropped again → same fingerprint → the server continues the old upload.
async function fingerprint(file) {
  let head = '';
  try {
    const buf = await file.slice(0, 1024 * 1024).arrayBuffer();
    head = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf))).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {} // no crypto.subtle (plain http): name + size + date still tell files apart
  return [file.size, file.lastModified || 0, head].join('-');
}

// Generic chunked driver. `ops` provides init/append/finalize bound to the
// owner or client endpoints. onProgress(fraction 0..1) is reported across the
// whole file (sum of completed chunks + current chunk progress).
async function chunked(file, ops, onProgress, signal) {
  const total = file.size;
  const initRes = await ops.init({
    file_name: file.name, total_size: total, chunk_size: CHUNK_SIZE,
    ...(ops.resumable ? { fingerprint: await fingerprint(file) } : {}),
  });
  const sid = initRes.session_id;
  let offset = Math.min(Number(initRes.received) || 0, total); // > 0 when an earlier upload of this file is continued
  onProgress && onProgress(offset / total);
  while (offset < total) {
    if (signal && signal.aborted) throw Object.assign(new Error('Abgebrochen'), { code: 'aborted' });
    const blob = file.slice(offset, Math.min(offset + CHUNK_SIZE, total));
    const base = offset;
    try {
      const r = await appendWithRetry((s, b, cb) => ops.append(s, b, cb, signal, base), sid, blob, (cp) => {
        onProgress && onProgress(Math.min(1, (base + cp * blob.size) / total));
      });
      offset = r && r.received != null ? Number(r.received) : base + blob.size; // the server's count is the truth
    } catch (err) {
      if (err.status !== 409 || !ops.status) throw err;
      offset = Number((await ops.status(sid)).received) || 0; // out of step (e.g. two tabs): continue from what the server has
    }
    onProgress && onProgress(Math.min(1, offset / total));
  }
  return ops.finalize(sid);
}

export async function uploadOwner(file, folderId, onProgress, signal, mode) {
  if (file.size > CHUNK_THRESHOLD) {
    return chunked(file, {
      resumable: true,
      init: (b) => API.chunkInit({ ...b, folder_id: folderId }),
      append: (sid, blob, cb, sig, offset) => API.chunkAppend(sid, blob, cb, sig, offset),
      status: (sid) => API.chunkStatus(sid),
      finalize: (sid) => API.chunkFinalize(sid, mode),
    }, onProgress, signal);
  }
  return API.uploadFile(file, folderId, onProgress, signal, mode);
}

export async function uploadClient(token, file, opts, onProgress) {
  if (file.size > CHUNK_THRESHOLD) {
    return chunked(file, {
      init: (b) => API.clientChunkInit(token, {
        ...b, password: opts.password, uploader_name: opts.uploaderName, checklist_key: opts.checklistKey,
      }),
      append: (sid, blob, cb) => API.clientChunkAppend(token, sid, blob, cb),
      finalize: (sid) => API.clientChunkFinalize(token, sid),
    }, onProgress);
  }
  return API.clientUpload(token, file, opts, onProgress);
}

// opts: { folderId, uploadPassword, viewPassword, uploaderName }
export async function uploadPortal(token, file, opts, onProgress) {
  if (file.size > CHUNK_THRESHOLD) {
    return chunked(file, {
      init: (b) => API.portalChunkInit(token, {
        ...b, folder_id: opts.folderId, upload_password: opts.uploadPassword, password: opts.viewPassword, uploader_name: opts.uploaderName,
      }),
      append: (sid, blob, cb) => API.portalChunkAppend(token, sid, blob, cb),
      finalize: (sid) => API.portalChunkFinalize(token, sid),
    }, onProgress);
  }
  return API.portalUpload(token, file, opts, onProgress);
}

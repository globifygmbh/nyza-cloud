// API client. Reads window.NYZA_BASE (injected by index.php) so the frontend
// works at any subpath (e.g. /cloud/). Falls back to '' for `npm run dev` where
// Vite proxies /api directly.

export const BASE = (typeof window !== 'undefined' && window.NYZA_BASE) || '';

const url = (p) => BASE + p;
// File addresses take the file object where there is one: its size goes in as a version, so a file replaced under
// the same name (same id, new content) is fetched fresh instead of shown from the browser's cache (thumbs: a day).
const fid = (f) => (f && typeof f === 'object' ? f.id : f);
const fv = (f) => (f && typeof f === 'object' && f.size != null ? 'v=' + f.size : '');
const ledgerQ = (year, opts = {}) => '?year=' + year + (opts.month ? '&month=' + opts.month : '') + (opts.quarter ? '&quarter=' + opts.quarter : '');

export function getToken() {
  return localStorage.getItem('nyza.token') || null;
}
export function getCompany() {
  return localStorage.getItem('nyza.company') || '';
}
export function setCompany(id) {
  if (id) localStorage.setItem('nyza.company', String(id));
  else localStorage.removeItem('nyza.company');
}
export function setToken(t) {
  if (t) localStorage.setItem('nyza.token', t);
  else localStorage.removeItem('nyza.token');
  // The active company is per-account, the token isn't: signing out (or into a
  // different account in the same browser) must drop it, or the next account
  // keeps sending a company id it may not be allowed to see — which surfaced as
  // "Not found" when saving the Firmenprofil.
  if (!t) { localStorage.removeItem('nyza.company'); localStorage.removeItem('nyza.nav'); }
}

/**
 * Pick the company to work in, given what the server says this account may see.
 * A stored id that isn't in the list (stale, or from another Kontogruppe) is
 * dropped in favour of the server's `active`. Returns the id as a string.
 */
export function reconcileCompany(companies, active) {
  const ids = new Set((companies || []).map((c) => String(c.id)));
  const stored = getCompany();
  if (stored && ids.has(stored)) return stored;
  const next = active ? String(active) : (companies && companies[0] ? String(companies[0].id) : '');
  setCompany(next || null);
  return next;
}

// Unlock tokens of encrypted folders (this tab only): "<folderId>:<token>,…".
export function folderKeys() {
  try {
    const out = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('nyza.fkey.')) out.push(k.slice(10) + ':' + sessionStorage.getItem(k));
    }
    return out.join(',');
  } catch { return ''; }
}
export const ekParam = () => { const k = folderKeys(); return k ? '&ek=' + encodeURIComponent(k) : ''; };

async function request(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (!(opts.body instanceof FormData) && opts.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
    if (typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
  }
  const token = getToken();
  if (token && !opts.skipAuth) headers['Authorization'] = 'Bearer ' + token;
  const company = getCompany();
  if (company && !opts.skipAuth) headers['X-Company-Id'] = company;
  const fk = !opts.skipAuth && folderKeys();
  if (fk) headers['X-Folder-Key'] = fk;

  const res = await fetch(url(path), { ...opts, headers });
  const ct = res.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) {
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data.error || 'Request failed');
      err.status = res.status;
      err.code = data.code;
      err.data = data;
      throw err;
    }
    return data;
  }
  if (!res.ok) {
    const err = new Error('Request failed (' + res.status + ')');
    err.status = res.status;
    throw err;
  }
  return res;
}

// XHR-based upload so we can wire a real progress bar.
// Aborts an XHR whose request body stops moving for STALL_MS — a dropped
// connection otherwise leaves the upload "uploading" forever and blocks the
// queue behind it. Disarmed once the body is fully sent, so slow server-side
// processing after the upload isn't mistaken for a stall.
const STALL_MS = 60000;
function stallGuard(xhr, reject) {
  let t = null;
  const arm = () => { clearTimeout(t); t = setTimeout(() => { xhr.onabort = null; xhr.abort(); reject(new Error('Upload hängt — Verbindung unterbrochen')); }, STALL_MS); };
  const disarm = () => clearTimeout(t);
  xhr.upload.addEventListener('progress', arm);
  xhr.upload.addEventListener('load', disarm);
  xhr.addEventListener('loadend', disarm);
  return arm;
}

function upload(path, file, extraFields = {}, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    fd.append('file', file);
    for (const [k, v] of Object.entries(extraFields)) {
      if (v != null) fd.append(k, String(v));
    }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url(path));
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    const fk = folderKeys(); if (fk) xhr.setRequestHeader('X-Folder-Key', fk);
    if (signal) {
      if (signal.aborted) { xhr.abort(); return reject(Object.assign(new Error('Abgebrochen'), { code: 'aborted' })); }
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(Object.assign(new Error(data.error || 'Upload failed'), { status: xhr.status, code: data.code }));
      } catch {
        reject(new Error('Upload failed (' + xhr.status + ')'));
      }
    };
    xhr.onabort = () => reject(Object.assign(new Error('Abgebrochen'), { code: 'aborted' }));
    xhr.onerror = () => reject(new Error('Network error'));
    stallGuard(xhr, reject)();
    xhr.send(fd);
  });
}

// XHR raw-body PUT/POST for a single chunk (Blob), with progress + Bearer.
function rawPut(path, blob, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url(path));
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    const fk = folderKeys(); if (fk) xhr.setRequestHeader('X-Folder-Key', fk);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (signal) {
      if (signal.aborted) { xhr.abort(); return reject(Object.assign(new Error('Abgebrochen'), { code: 'aborted' })); }
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(Object.assign(new Error(data.error || 'Chunk failed'), { status: xhr.status, code: data.code }));
      } catch { reject(new Error('Chunk failed (' + xhr.status + ')')); }
    };
    xhr.onabort = () => reject(Object.assign(new Error('Abgebrochen'), { code: 'aborted' }));
    xhr.onerror = () => reject(new Error('Network error'));
    stallGuard(xhr, reject)();
    xhr.send(blob);
  });
}

// Generic public-path POST with JSON body (no auth) — for client chunk flow.
function pub(path, body) {
  return request(path, { method: 'POST', body, skipAuth: true });
}
function pubRaw(path, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url(path));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(Object.assign(new Error(data.error || 'Chunk failed'), { status: xhr.status, code: data.code }));
      } catch { reject(new Error('Chunk failed (' + xhr.status + ')')); }
    };
    xhr.onerror = () => reject(new Error('Network error'));
    stallGuard(xhr, reject)();
    xhr.send(blob);
  });
}

export const API = {
  // Auth — single-user model. Registration happens once via the setup wizard.
  portalMailLink: (token) => request('/api/portal/' + token + '/mail-link', { method: 'POST', body: {}, skipAuth: true }),
  forgotPassword: (email) => request('/api/auth/forgot', { method: 'POST', body: { email }, skipAuth: true }),
  resetInfo:      (token) => request('/api/auth/reset/' + token, { skipAuth: true }),
  resetPassword:  (token, password) => request('/api/auth/reset', { method: 'POST', body: { token, password }, skipAuth: true }),
  adminInvite:    (id) => request('/api/admin/users/' + id + '/invite', { method: 'POST', body: {} }),
  login:          (body) => request('/api/auth/login', { method: 'POST', body, skipAuth: true }),
  me:             ()     => request('/api/auth/me'),
  changePassword: (body) => request('/api/auth/change-password', { method: 'POST', body }),
  twoFactorLogin:   (challenge, code) => request('/api/auth/2fa/login', { method: 'POST', body: { challenge, code }, skipAuth: true }),
  twoFactorSetup:   () => request('/api/auth/2fa/setup', { method: 'POST', body: {} }),
  twoFactorEnable:  (code) => request('/api/auth/2fa/enable', { method: 'POST', body: { code } }),
  twoFactorRecoveryCodes: () => request('/api/auth/2fa/recovery-codes', { method: 'POST', body: {} }),
  twoFactorDisable: (password, code) => request('/api/auth/2fa/disable', { method: 'POST', body: { password, code } }),
  loginHistory:     () => request('/api/auth/logins'),
  updateProfile:  (body) => request('/api/auth/profile', { method: 'PATCH', body }),
  uploadLogo:     (file) => upload('/api/auth/logo', file, {}),
  deleteLogo:     () => request('/api/auth/logo', { method: 'DELETE' }),
  branding:       (u) => request('/api/branding' + (u ? '?u=' + u : ''), { skipAuth: true }),
  brandMine:       () => request('/api/branding/mine'),
  brandWorkspaces: () => request('/api/branding/workspaces'),
  brandRename:     (id, brand_name) => request('/api/branding/ws/' + id, { method: 'PATCH', body: { brand_name } }),
  brandUpload:     (id, variant, file) => upload('/api/branding/ws/' + id + '/logo?variant=' + variant, file, {}),
  brandRemove:     (id, variant) => request('/api/branding/ws/' + id + '/logo?variant=' + variant, { method: 'DELETE' }),
  saveBranding:   (body) => request('/api/branding', { method: 'PUT', body }),
  uploadAppIcon:  (file) => upload('/api/branding/icon', file, {}),
  deleteAppIcon:  () => request('/api/branding/icon', { method: 'DELETE' }),
  appIconUrl:     (v) => url('/api/branding/icon') + (v ? '?v=' + encodeURIComponent(v) : ''),
  logoUrl:        (uid, v) => url('/api/branding/logo/' + uid) + (v ? '?v=' + encodeURIComponent(v) : ''),

  // Folders
  folders:      (parent) => request('/api/folders' + (parent ? '?parent_id=' + parent : '')),
  allFolders:   ()       => request('/api/folders?all=1'),
  folder:       (id)     => { let h; try { const p = sessionStorage.getItem('nyza.flock.' + id); if (p) h = { 'X-Folder-Pass': p }; } catch {} return request('/api/folders/' + id, h ? { headers: h } : {}); },
  newFolder:    (body)   => request('/api/folders', { method: 'POST', body }),
  renameFolder: (id, body) => request('/api/folders/' + id, { method: 'PATCH', body }),
  lockFolder:   (id, password) => request('/api/folders/' + id + '/lock', { method: 'POST', body: { password } }),
  unlockFolder: (id, password) => request('/api/folders/' + id + '/unlock', { method: 'POST', body: { password } }),
  moveFolder:   (id, parentId) => request('/api/folders/' + id, { method: 'PATCH', body: { parent_id: parentId } }),
  deleteFolder: (id)     => request('/api/folders/' + id, { method: 'DELETE' }),

  // Files
  rootFiles:   () => request('/api/files?root=1&limit=200'),
  files:       (folder) => request('/api/files' + (folder ? '?folder_id=' + folder : '')),
  starredFiles:() => request('/api/files?starred=1'),
  recentFiles: () => request('/api/files/recent'),
  starFile:    (id, starred) => request('/api/files/' + id + '/star', { method: 'POST', body: { starred } }),
  pinFile:     (id) => request('/api/files/' + id + '/pin', { method: 'POST', body: {} }),
  pinFolder:   (id) => request('/api/folders/' + id + '/pin', { method: 'POST', body: {} }),
  starFolder:  (id, starred) => request('/api/folders/' + id + '/star', { method: 'POST', body: { starred } }),
  starredFolders: () => request('/api/folders?starred=1'),
  labelFile:   (id, label) => request('/api/files/' + id + '/label', { method: 'POST', body: { label: label ?? null } }),
  shareSetLabel: (token, fileId, label, password) => request('/api/s/' + token + '/file/' + fileId + '/label' + (password ? '?p=' + encodeURIComponent(password) : ''), { method: 'POST', body: { label: label ?? null }, skipAuth: true }),
  uploadFile:  (file, folderId, onProgress, signal, mode) =>
    upload('/api/files', file, { folder_id: folderId, mode }, onProgress, signal),
  deleteFile:  (id) => request('/api/files/' + id, { method: 'DELETE' }),
  fileRawUrl:  (f) => url('/api/files/' + fid(f) + '/raw'),
  fileV:       (f) => (fv(f) ? '&' + fv(f) : ''),
  zipUrl:      (ids) => url('/api/zip/files') + '?ids=' + ids.join(',') + '&token=' + (getToken() || ''),
  folderZipUrl: (id) => url('/api/zip/files') + '?folder=' + id + '&token=' + (getToken() || ''),
  thumbUrl:    (f) => url('/api/files/' + fid(f) + '/thumb') + '?token=' + (getToken() || '') + ekParam() + (fv(f) ? '&' + fv(f) : ''),
  openEncFolder: (id, password) => request('/api/folders/' + id + '/open', { method: 'POST', body: { password } }),
  setPoster:   (id, blob) => { const fd = new FormData(); fd.append('poster', blob, 'poster.jpg'); return request('/api/files/' + id + '/poster', { method: 'POST', body: fd }); },
  unzipFile:   (id) => request('/api/files/' + id + '/unzip', { method: 'POST', body: {} }),
  createText:  (body) => request('/api/files/text', { method: 'POST', body }),
  saveContent: (id, content) => request('/api/files/' + id + '/content', { method: 'PUT', body: { content } }),
  versions:       (id) => request('/api/files/' + id + '/versions'),
  versionContent: (id, vid) => request('/api/files/' + id + '/versions/' + vid),
  versionRawUrl:  (id, vid) => url('/api/files/' + id + '/versions/' + vid + '/raw') + '?token=' + (getToken() || ''),
  restoreVersion: (id, vid) => request('/api/files/' + id + '/versions/' + vid + '/restore', { method: 'POST', body: {} }),
  searchFiles: (q) => request('/api/files/search?q=' + encodeURIComponent(q)),
  fileMeta:    (id) => request('/api/files/' + id + '/meta'),
  search:      (q) => request('/api/search?q=' + encodeURIComponent(q)),
  // ───── Tags / labels ─────
  tags:        () => request('/api/tags'),
  createTag:   (name, color) => request('/api/tags', { method: 'POST', body: { name, color } }),
  updateTag:   (id, body) => request('/api/tags/' + id, { method: 'PATCH', body }),
  deleteTag:   (id) => request('/api/tags/' + id, { method: 'DELETE' }),
  tagMap:      (type) => request('/api/tags/map?type=' + encodeURIComponent(type)),
  assignTag:   (id, type, entityId) => request('/api/tags/' + id + '/assign', { method: 'POST', body: { type, id: entityId } }),
  unassignTag: (id, type, entityId) => request('/api/tags/' + id + '/unassign', { method: 'POST', body: { type, id: entityId } }),
  moveFile:    (id, folderId) => request('/api/files/' + id, { method: 'PATCH', body: { folder_id: folderId } }),
  renameFile:  (id, name) => request('/api/files/' + id, { method: 'PATCH', body: { name } }),
  moveFiles:   (ids, folderId) => request('/api/files/move', { method: 'POST', body: { file_ids: ids, folder_id: folderId } }),
  copyFiles:   (ids, folderId) => request('/api/files/copy', { method: 'POST', body: { file_ids: ids, folder_id: folderId } }),
  copyFolder:  (id, parentId) => request('/api/folders/' + id + '/copy', { method: 'POST', body: { parent_id: parentId } }),
  fileComments:    (id) => request('/api/files/' + id + '/comments'),
  addFileComment:  (id, body, mentions) => request('/api/files/' + id + '/comments', { method: 'POST', body: { body, mentions } }),
  delFileComment:  (id, cid) => request('/api/files/' + id + '/comments/' + cid, { method: 'DELETE' }),
  mentionable:     () => request('/api/mentionable'),
  shareComments:   (token, fileId, password) => request('/api/s/' + token + '/file/' + fileId + '/comments' + (password ? '?p=' + encodeURIComponent(password) : ''), { skipAuth: true }),
  shareExtendRequest: (token, body) => request('/api/s/' + token + '/extend-request', { method: 'POST', body, skipAuth: true }),
  addShareComment: (token, fileId, body) => request('/api/s/' + token + '/file/' + fileId + '/comments', { method: 'POST', body, skipAuth: true }),
  zip: (body) => fetch(url('/api/files/zip'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + getToken() },
    body: JSON.stringify(body),
  }),
  // Owner chunked/resumable upload (large files)
  chunkInit:     (body) => request('/api/files/chunk/init', { method: 'POST', body }),
  chunkStatus:   (sid) => request('/api/files/chunk/' + sid),
  chunkAppend:   (sid, blob, onProgress, signal, offset) => rawPut('/api/files/chunk/' + sid + (offset != null ? '?offset=' + offset : ''), blob, onProgress, signal),
  chunkList:     (folderId) => request('/api/files/chunk?folder_id=' + (folderId ?? '')),
  chunkDelete:   (sid) => request('/api/files/chunk/' + sid, { method: 'DELETE' }),
  chunkFinalize: (sid, mode) => request('/api/files/chunk/' + sid + '/finalize', { method: 'POST', body: { mode } }),

  // Trash (soft delete)
  trash:        () => request('/api/trash'),
  restoreFile:  (id) => request('/api/files/' + id + '/restore', { method: 'POST', body: {} }),
  deleteForever:(id) => request('/api/files/' + id + '/permanent', { method: 'DELETE' }),
  emptyTrash:   () => request('/api/trash/empty', { method: 'POST', body: {} }),

  // Shares
  shares:      (q) => request('/api/shares' + (q ? '?' + new URLSearchParams(q) : '')), // q = { folder_id } / { file_id }: the team's links to it too
  newShare:    (body) => request('/api/shares', { method: 'POST', body }),
  updateShare: (id, body) => request('/api/shares/' + id, { method: 'PATCH', body }),
  deleteShare: (id) => request('/api/shares/' + id, { method: 'DELETE' }),
  migrateStatus:     () => request('/api/migrate/status'),
  migrateCode:       () => request('/api/migrate/code', { method: 'POST', body: {} }),
  migrateDeleteCode: () => request('/api/migrate/code', { method: 'DELETE' }),
  migrateStart:      (url, code) => request('/api/migrate/start', { method: 'POST', body: { url, code } }),
  migrateStep:       (stepKey) => request('/api/migrate/step', { method: 'POST', body: {}, headers: stepKey ? { 'X-Migrate-Step': stepKey } : {} }),
  migrateResync:     (stepKey) => request('/api/migrate/resync', { method: 'POST', body: {}, headers: stepKey ? { 'X-Migrate-Step': stepKey } : {} }),
  mailSettings:     () => request('/api/mail-settings'),
  saveMailSettings: (body) => request('/api/mail-settings', { method: 'PUT', body }),
  testMail:         () => request('/api/mail-settings/test', { method: 'POST', body: {} }),
  notifyShare:      (id, body) => request('/api/shares/' + id + '/notify', { method: 'POST', body }),
  docPreview:  (body) => request('/api/documents/preview', { method: 'POST', body }).then((r) => r.text()),
  shareEvents: (id) => request('/api/shares/' + id + '/events'),
  saveSelectionDone:    (id, sid, done_ids) => request('/api/shares/' + id + '/selections/' + sid, { method: 'PATCH', body: { done_ids } }),
  devices:        () => request('/api/auth/devices'),
  logoutOthers:   () => request('/api/auth/logout-others', { method: 'POST', body: {} }),
  shareSelections:      (id) => request('/api/shares/' + id + '/selections'),
  deleteShareSelection: (id, sid) => request('/api/shares/' + id + '/selections/' + sid, { method: 'DELETE' }),
  shareSelection:    (token, key, password) => request('/api/s/' + token + '/selection?key=' + encodeURIComponent(key) + (password ? '&p=' + encodeURIComponent(password) : ''), { skipAuth: true }),
  putShareSelection: (token, body) => request('/api/s/' + token + '/selection', { method: 'PUT', body, skipAuth: true }),
  publicShare: (token, password) =>
    request('/api/s/' + token + (password ? '?p=' + encodeURIComponent(password) : ''), { skipAuth: true }),
  shareBrowseFolder: (token, fid, password) =>
    request('/api/s/' + token + '/folder/' + fid + (password ? '?p=' + encodeURIComponent(password) : ''), { skipAuth: true }),
  // download=true forces an attachment (the explicit Download buttons);
  // omit it for inline preview in the MediaViewer.
  shareFileUrl: (token, f, password, download = false) => {
    const qs = [];
    if (password) qs.push('p=' + encodeURIComponent(password));
    if (download) qs.push('dl=1');
    if (fv(f)) qs.push(fv(f));
    return url('/api/s/' + token + '/file/' + fid(f) + (qs.length ? '?' + qs.join('&') : ''));
  },
  shareZipUrl: (token, password, ids, folderId) =>
    url('/api/s/' + token + '/zip') + '?' + [password ? 'p=' + encodeURIComponent(password) : '', (ids && ids.length) ? 'ids=' + ids.join(',') : '', folderId ? 'folder=' + folderId : ''].filter(Boolean).join('&'),
  shareThumbUrl: (token, f, password) => {
    const qs = [password ? 'p=' + encodeURIComponent(password) : '', fv(f)].filter(Boolean);
    return url('/api/s/' + token + '/file/' + fid(f) + '/thumb' + (qs.length ? '?' + qs.join('&') : ''));
  },

  // Upload links (owner)
  uploadLinks:      () => request('/api/upload-links'),
  newUploadLink:    (body) => request('/api/upload-links', { method: 'POST', body }),
  deleteUploadLink: (id) => request('/api/upload-links/' + id, { method: 'DELETE' }),

  // Public client upload
  publicUploadLink: (token) => request('/api/u/' + token, { skipAuth: true }),
  unlockUploadLink: (token, password) =>
    request('/api/u/' + token + '/unlock', { method: 'POST', body: { password }, skipAuth: true }),
  clientUpload: (token, file, opts = {}, onProgress) =>
    upload('/api/u/' + token + '/upload', file, {
      password: opts.password, uploader_name: opts.uploaderName, checklist_key: opts.checklistKey,
    }, onProgress),
  // Client chunked/resumable upload
  clientChunkInit:     (token, body) => pub('/api/u/' + token + '/chunk/init', body),
  clientChunkStatus:   (token, sid) => request('/api/u/' + token + '/chunk/' + sid, { skipAuth: true }),
  clientChunkAppend:   (token, sid, blob, onProgress) => pubRaw('/api/u/' + token + '/chunk/' + sid, blob, onProgress),
  clientChunkFinalize: (token, sid) => pub('/api/u/' + token + '/chunk/' + sid + '/finalize', {}),

  // Activity / stats
  activity: () => request('/api/activity'),
  stats:    () => request('/api/stats'),

  // Apps · Tasks
  tasks:         (opts = {}) => { const qs = []; if (opts.assignee) qs.push('assignee=' + opts.assignee); if (opts.owner) qs.push('owner=' + opts.owner); if (opts.mine) qs.push('mine=1'); return request('/api/tasks' + (qs.length ? '?' + qs.join('&') : '')); },
  users:         () => request('/api/users'),

  // Internal sharing between members
  internalShares:  (opts = {}) => request('/api/internal-shares' + (opts.folder_id ? '?folder_id=' + opts.folder_id : opts.file_id ? '?file_id=' + opts.file_id : '')),
  shareInternal:   (body) => request('/api/internal-shares', { method: 'POST', body }),
  unshareInternal: (id) => request('/api/internal-shares/' + id, { method: 'DELETE' }),
  sharedWithMe:    () => request('/api/shared-with-me'),
  tasksArchived: () => request('/api/tasks/archived'),
  newTask:       (body) => request('/api/tasks', { method: 'POST', body }),
  updateTask:    (id, body) => request('/api/tasks/' + id, { method: 'PATCH', body }),
  taskDone:      (id) => request('/api/tasks/' + id + '/done', { method: 'POST', body: {} }),
  tickTaskItem:  (id, itemId, done) => request('/api/tasks/' + id + '/items/' + itemId, { method: 'PATCH', body: { done } }),
  taskRestore:   (id) => request('/api/tasks/' + id + '/restore', { method: 'POST', body: {} }),
  deleteTask:    (id) => request('/api/tasks/' + id, { method: 'DELETE' }),

  // Apps · Kontakte (CRM)
  contacts:      (opts = {}) => request('/api/contacts' + (opts.customers ? '?customers=1' : '') + (opts.q ? (opts.customers ? '&' : '?') + 'q=' + encodeURIComponent(opts.q) : '')),
  newContact:    (body) => request('/api/contacts', { method: 'POST', body }),
  updateContact: (id, body) => request('/api/contacts/' + id, { method: 'PATCH', body }),
  contactOverview: (id) => request('/api/contacts/' + id + '/overview'),
  deleteContact: (id) => request('/api/contacts/' + id, { method: 'DELETE' }),
  contactsImportPreview: (file) => { const fd = new FormData(); fd.append('file', file); return request('/api/import/contacts/preview', { method: 'POST', body: fd }); },
  contactsImportCommit:  (file) => { const fd = new FormData(); fd.append('file', file); return request('/api/import/contacts/commit', { method: 'POST', body: fd }); },
  contactsImportWipe:    () => request('/api/import/contacts', { method: 'DELETE' }),

  // Apps · Content (TikTok/Reels/Shorts Planung)
  // ── Content Plan (per-client editorial calendar + monthly approval links) ──
  cpClients:        () => request('/api/content-plan/clients'),
  cpExportUrl:      (kind, clientId, year, month) => url('/api/content-plan/export/' + kind) + '?client_id=' + clientId + '&year=' + year + '&month=' + month + '&token=' + (getToken() || ''),
  cpCreateClient:   (body) => request('/api/content-plan/clients', { method: 'POST', body }),
  cpUpdateClient:   (id, body) => request('/api/content-plan/clients/' + id, { method: 'PATCH', body }),
  cpDeleteClient:   (id) => request('/api/content-plan/clients/' + id, { method: 'DELETE' }),
  cpItems:          (clientId, year, month) => request('/api/content-plan/items?client_id=' + clientId + '&year=' + year + '&month=' + month),
  cpItem:           (id) => request('/api/content-plan/items/' + id),
  cpCreateItem:     (body) => request('/api/content-plan/items', { method: 'POST', body }),
  cpUpdateItem:     (id, body) => request('/api/content-plan/items/' + id, { method: 'PATCH', body }),
  cpDeleteItem:     (id) => request('/api/content-plan/items/' + id, { method: 'DELETE' }),
  cpDuplicateItem:  (id, plan_date) => request('/api/content-plan/items/' + id + '/duplicate', { method: 'POST', body: { plan_date } }),
  cpUploadMedia:    (id, file, kind) => { const fd = new FormData(); fd.append('file', file); fd.append('kind', kind); return request('/api/content-plan/items/' + id + '/media', { method: 'POST', body: fd }); },
  cpDeleteMedia:    (mid) => request('/api/content-plan/media/' + mid, { method: 'DELETE' }),
  cpMediaUrl:       (mid, download) => url('/api/content-plan/media/' + mid + '/raw') + '?token=' + (getToken() || '') + (download ? '&download=1' : ''),
  cpAddComment:     (id, body) => request('/api/content-plan/items/' + id + '/comments', { method: 'POST', body: { body } }),
  cpShares:         (clientId) => request('/api/content-plan/shares?client_id=' + clientId),
  cpCreateShare:    (body) => request('/api/content-plan/shares', { method: 'POST', body }),
  cpUpdateShare:    (id, body) => request('/api/content-plan/shares/' + id, { method: 'PATCH', body }),
  cpDeleteShare:    (id) => request('/api/content-plan/shares/' + id, { method: 'DELETE' }),
  // public (customer side)
  cpPublic:         (token, pw) => request('/api/cp/' + token + (pw ? '?p=' + encodeURIComponent(pw) : ''), { skipAuth: true }),
  cpPublicUnlock:   (token, password) => request('/api/cp/' + token + '/unlock', { method: 'POST', body: { password }, skipAuth: true }),
  cpPublicMediaUrl: (token, mid, pw, download) => url('/api/cp/' + token + '/media/' + mid) + '?' + (pw ? 'p=' + encodeURIComponent(pw) + '&' : '') + (download ? 'download=1' : ''),
  cpPublicApproveAll: (token, body, pw) => request('/api/cp/' + token + '/approve-all' + (pw ? '?p=' + encodeURIComponent(pw) : ''), { method: 'POST', body, skipAuth: true }),
  cpPublicReview:   (token, id, body, pw) => request('/api/cp/' + token + '/items/' + id + '/review' + (pw ? '?p=' + encodeURIComponent(pw) : ''), { method: 'POST', body, skipAuth: true }),
  contentAccounts:      () => request('/api/content/accounts'),
  newContentAccount:    (name, seed) => request('/api/content/accounts', { method: 'POST', body: { name, seed: !!seed } }),
  renameContentAccount: (id, name) => request('/api/content/accounts/' + id, { method: 'PATCH', body: { name } }),
  deleteContentAccount: (id) => request('/api/content/accounts/' + id, { method: 'DELETE' }),
  contentMembers:       (id) => request('/api/content/accounts/' + id + '/members'),
  addContentMember:     (id, email) => request('/api/content/accounts/' + id + '/members', { method: 'POST', body: { email } }),
  removeContentMember:  (id, userId) => request('/api/content/accounts/' + id + '/members/' + userId, { method: 'DELETE' }),

  contentCategories:    (accountId) => request('/api/content/categories?account_id=' + accountId),
  newContentCategory:   (accountId, name) => request('/api/content/categories', { method: 'POST', body: { account_id: accountId, name } }),
  updateContentCategory:(id, body) => request('/api/content/categories/' + id, { method: 'PATCH', body }),
  deleteContentCategory:(id) => request('/api/content/categories/' + id, { method: 'DELETE' }),

  contentHashtags:      (accountId) => request('/api/content/hashtags?account_id=' + accountId),
  newContentHashtag:    (accountId, tag) => request('/api/content/hashtags', { method: 'POST', body: { account_id: accountId, tag } }),
  deleteContentHashtag: (id) => request('/api/content/hashtags/' + id, { method: 'DELETE' }),

  contentIdeas:         (accountId, opts = {}) => { const p = new URLSearchParams({ account_id: accountId, ...opts }); return request('/api/content/ideas?' + p.toString()); },
  newContentIdea:       (body) => request('/api/content/ideas', { method: 'POST', body }),
  contentIdea:          (id) => request('/api/content/ideas/' + id),
  updateContentIdea:    (id, body) => request('/api/content/ideas/' + id, { method: 'PATCH', body }),
  deleteContentIdea:    (id) => request('/api/content/ideas/' + id, { method: 'DELETE' }),
  duplicateContentIdea: (id) => request('/api/content/ideas/' + id + '/duplicate', { method: 'POST', body: {} }),
  uploadContentFile:    (ideaId, file) => { const fd = new FormData(); fd.append('file', file); return request('/api/content/ideas/' + ideaId + '/files', { method: 'POST', body: fd }); },
  contentFileUrl:       (fileId, download) => url('/api/content/files/' + fileId) + '?token=' + (getToken() || '') + (download ? '&download=1' : ''),
  deleteContentFile:    (fileId) => request('/api/content/files/' + fileId, { method: 'DELETE' }),
  contentMedia:         (accountId, type) => request('/api/content/media?account_id=' + accountId + (type ? '&type=' + type : '')),

  contentInspiration:      (accountId) => request('/api/content/inspiration?account_id=' + accountId),
  addContentInspLink:      (accountId, urlStr, note) => request('/api/content/inspiration', { method: 'POST', body: { account_id: accountId, url: urlStr, note } }),
  uploadContentInspImage:  (accountId, file, note) => { const fd = new FormData(); fd.append('account_id', accountId); fd.append('file', file); if (note) fd.append('note', note); return request('/api/content/inspiration/upload', { method: 'POST', body: fd }); },
  deleteContentInsp:       (id) => request('/api/content/inspiration/' + id, { method: 'DELETE' }),
  contentInspImageUrl:     (id) => url('/api/content/inspiration/' + id + '/image') + '?token=' + (getToken() || ''),

  // Apps · Zeiten (time tracking)
  timeEntries:   (opts = {}) => { const qs = []; if (opts.from) qs.push('from=' + opts.from); if (opts.to) qs.push('to=' + opts.to); if (opts.user_id) qs.push('user_id=' + opts.user_id); return request('/api/time' + (qs.length ? '?' + qs.join('&') : '')); },
  timeRunning:   () => request('/api/time/running'),
  timeStart:     (body) => request('/api/time/start', { method: 'POST', body }),
  timeStop:      (id) => request('/api/time/' + id + '/stop', { method: 'POST', body: {} }),
  newTimeEntry:  (body) => request('/api/time', { method: 'POST', body }),
  updateTimeEntry: (id, body) => request('/api/time/' + id, { method: 'PATCH', body }),
  deleteTimeEntry: (id) => request('/api/time/' + id, { method: 'DELETE' }),
  timeBillable:    (contactId) => request('/api/time/billable?contact_id=' + contactId),
  invoiceFromTime: (body) => request('/api/time/invoice', { method: 'POST', body }),


  // Push notifications
  pushKey:        () => request('/api/push/key'),
  pushSubscribe:  (body) => request('/api/push/subscribe', { method: 'POST', body }),
  pushUnsubscribe:(endpoint) => request('/api/push/unsubscribe', { method: 'POST', body: { endpoint } }),
  pushTest:       () => request('/api/push/test', { method: 'POST', body: {} }),

  // Admin · user management
  adminUsers:      () => request('/api/admin/users'),
  adminCreateUser: (body) => request('/api/admin/users', { method: 'POST', body }),
  adminUpdateUser: (id, body) => request('/api/admin/users/' + id, { method: 'PATCH', body }),
  adminDeleteUser: (id) => request('/api/admin/users/' + id, { method: 'DELETE' }),

  // Kontogruppen (workspaces) — Hauptadmin only.
  workspaces:       () => request('/api/workspaces'),
  createWorkspace:  (name) => request('/api/workspaces', { method: 'POST', body: { name } }),
  renameWorkspace:  (id, name) => request('/api/workspaces/' + id, { method: 'PATCH', body: { name } }),
  deleteWorkspace:  (id) => request('/api/workspaces/' + id, { method: 'DELETE' }),
  adminCron:       () => request('/api/admin/cron'),

  // Multi-company (Mandanten)
  companies:        () => request('/api/companies'),
  createCompany:    (name) => request('/api/companies', { method: 'POST', body: { name } }),
  renameCompany:    (id, name) => request('/api/companies/' + id, { method: 'PATCH', body: { name } }),
  deleteCompany:    (id) => request('/api/companies/' + id, { method: 'DELETE' }),
  companyProfile:   (id) => request('/api/companies/' + id + '/profile'),
  saveCompanyProfile:(id, profile) => request('/api/companies/' + id + '/profile', { method: 'PUT', body: profile }),
  uploadCompanyLogo: (id, file) => upload('/api/companies/' + id + '/logo', file, {}),
  deleteCompanyLogo: (id) => request('/api/companies/' + id + '/logo', { method: 'DELETE' }),
  companyLogoUrl:   (id, v) => url('/api/companies/' + id + '/logo') + '?token=' + encodeURIComponent(getToken() || '') + (v ? '&v=' + encodeURIComponent(v) : ''),
  companyMembers:   (id) => request('/api/companies/' + id + '/members'),
  addCompanyMember: (id, user_id) => request('/api/companies/' + id + '/members', { method: 'POST', body: { user_id } }),
  removeCompanyMember:(id, userId) => request('/api/companies/' + id + '/members/' + userId, { method: 'DELETE' }),

  // App settings (namespaced JSON store)

  getSettings:  (ns) => request('/api/settings/' + ns),
  saveSettings: (ns, body) => request('/api/settings/' + ns, { method: 'PUT', body }),

  // Apps · Buchhaltung — documents (Angebote/Rechnungen) + products
  documents:      (type) => request('/api/documents' + (type ? '?type=' + type : '')),
  document:       (id) => request('/api/documents/' + id),
  newDocument:    (body) => request('/api/documents', { method: 'POST', body }),
  updateDocument: (id, body) => request('/api/documents/' + id, { method: 'PATCH', body }),
  deleteDocument: (id) => request('/api/documents/' + id, { method: 'DELETE' }),
  finalizeDoc:    (id) => request('/api/documents/' + id + '/finalize', { method: 'POST', body: {} }),
  reopenDoc:      (id) => request('/api/documents/' + id + '/reopen', { method: 'POST', body: {} }),
  markDocPaid:    (id, paid_date) => request('/api/documents/' + id + '/mark-paid', { method: 'POST', body: { paid_date } }),
  unmarkDocPaid:  (id) => request('/api/documents/' + id + '/unmark-paid', { method: 'POST', body: {} }),
  convertDoc:     (id) => request('/api/documents/' + id + '/convert', { method: 'POST', body: {} }),
  partialInvoice: (id, body) => request('/api/documents/' + id + '/partial-invoice', { method: 'POST', body: body || {} }),
  docPdfUrl:      (id, download) => url('/api/documents/' + id + '/pdf') + '?token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : '') + (download ? '&download=1' : ''),
  archiveDocument: (id) => request('/api/documents/' + id + '/archive', { method: 'POST', body: {} }),
  documentReminders: (id) => request('/api/documents/' + id + '/reminders'),
  createReminder: (id) => request('/api/documents/' + id + '/reminders', { method: 'POST', body: {} }),
  deleteReminder: (id) => request('/api/reminders/' + id, { method: 'DELETE' }),
  reminderPdfUrl: (id, download) => url('/api/reminders/' + id + '/pdf') + '?token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : '') + (download ? '&download=1' : ''),
  products:       () => request('/api/products'),
  newProduct:     (body) => request('/api/products', { method: 'POST', body }),
  updateProduct:  (id, body) => request('/api/products/' + id, { method: 'PATCH', body }),
  deleteProduct:  (id) => request('/api/products/' + id, { method: 'DELETE' }),

  // Buchhaltung · wiederkehrend (Abos + Perioden)
  subscriptions:     () => request('/api/subscriptions'),
  newSubscription:   (body) => request('/api/subscriptions', { method: 'POST', body }),
  updateSubscription:(id, body) => request('/api/subscriptions/' + id, { method: 'PATCH', body }),
  deleteSubscription:(id) => request('/api/subscriptions/' + id, { method: 'DELETE' }),
  subscriptionPeriods:(id) => request('/api/subscriptions/' + id + '/periods'),

  // Buchhaltung · Ausgaben (expenses)
  expenses:        (opts = {}) => { const qs = []; if (opts.from) qs.push('from=' + opts.from); if (opts.to) qs.push('to=' + opts.to); if (opts.category) qs.push('category=' + encodeURIComponent(opts.category)); return request('/api/expenses' + (qs.length ? '?' + qs.join('&') : '')); },
  newExpense:      (body) => request('/api/expenses', { method: 'POST', body }),
  updateExpense:   (id, body) => request('/api/expenses/' + id, { method: 'PATCH', body }),
  deleteExpense:   (id) => request('/api/expenses/' + id, { method: 'DELETE' }),
  expenseMarkPaid: (id, paid_date) => request('/api/expenses/' + id + '/mark-paid', { method: 'POST', body: { paid_date } }),
  expenseUnmarkPaid:(id) => request('/api/expenses/' + id + '/unmark-paid', { method: 'POST', body: {} }),
  uploadExpenseReceipt: (id, file) => { const fd = new FormData(); fd.append('file', file); return request('/api/expenses/' + id + '/receipt', { method: 'POST', body: fd }); },
  deleteExpenseReceipt: (id) => request('/api/expenses/' + id + '/receipt', { method: 'DELETE' }),
  linkExpenseReceiptFile: (id, fileId) => request('/api/expenses/' + id + '/receipt-from-file', { method: 'POST', body: { file_id: fileId } }),
  ocrStatus: () => request('/api/ocr/status'),
  ocrReceipt: (file) => { const fd = new FormData(); fd.append('file', file); return request('/api/ocr/receipt', { method: 'POST', body: fd }); },
  ocrReceiptFile: (fileId) => request('/api/ocr/receipt-file', { method: 'POST', body: { file_id: fileId } }),
  // ───── E-signatures ─────
  signatures:      () => request('/api/signatures'),
  createSignature: (body) => request('/api/signatures', { method: 'POST', body }),
  deleteSignature: (id) => request('/api/signatures/' + id, { method: 'DELETE' }),
  remindSignature: (id) => request('/api/signatures/' + id + '/remind', { method: 'POST', body: {} }),
  signInfo:        (token) => request('/api/sign/' + token),
  signSubmit:      (token, body) => request('/api/sign/' + token, { method: 'POST', body }),
  signFileUrl:     (token) => url('/api/sign/' + token + '/file'),
  docSignUpload:   (id, file) => { const fd = new FormData(); fd.append('file', file); return request('/api/documents/' + id + '/sign-upload', { method: 'POST', body: fd }); },
  markDocSigned:   (id) => request('/api/documents/' + id + '/mark-signed', { method: 'POST', body: {} }),
  unmarkDocSigned: (id) => request('/api/documents/' + id + '/unmark-signed', { method: 'POST', body: {} }),
  docMailTemplates: () => request('/api/documents/mail-template'),
  saveDocMailTemplates: (body) => request('/api/documents/mail-template', { method: 'PUT', body }),
  emailDocument: (id, body) => request('/api/documents/' + id + '/email', { method: 'POST', body }),
  // ───── Forms ─────
  forms:          () => request('/api/forms'),
  createForm:     (body) => request('/api/forms', { method: 'POST', body }),
  getForm:        (id) => request('/api/forms/' + id),
  updateForm:     (id, body) => request('/api/forms/' + id, { method: 'PATCH', body }),
  deleteForm:     (id) => request('/api/forms/' + id, { method: 'DELETE' }),
  formSubmissions:(id) => request('/api/forms/' + id + '/submissions'),
  formFileUrl:    (fid, download) => url('/api/forms/files/' + fid) + '?token=' + (getToken() || '') + (download ? '&download=1' : ''),
  publicForm:     (token) => request('/api/form/' + token),
  formSettings:   () => request('/api/form-settings'),
  saveFormSettings: (body) => request('/api/form-settings', { method: 'PUT', body }),
  submitForm:     (token, formData) => request('/api/form/' + token, { method: 'POST', body: formData }),
  // ───── Vault (Zugänge) ─────
  vault:          () => request('/api/vault'),
  vaultEntry:     (id) => request('/api/vault/' + id),
  createVault:    (body) => request('/api/vault', { method: 'POST', body }),
  updateVault:    (id, body) => request('/api/vault/' + id, { method: 'PATCH', body }),
  deleteVault:    (id) => request('/api/vault/' + id, { method: 'DELETE' }),
  // ───── Mail ─────
  mailboxes:      () => request('/api/mail/mailboxes'),
  createMailbox:  (body) => request('/api/mail/mailboxes', { method: 'POST', body }),
  updateMailbox:  (id, body) => request('/api/mail/mailboxes/' + id, { method: 'PATCH', body }),
  deleteMailbox:  (id) => request('/api/mail/mailboxes/' + id, { method: 'DELETE' }),
  mailMessages:   (id) => request('/api/mail/mailboxes/' + id + '/messages'),
  mailRead:       (id, uid) => request('/api/mail/mailboxes/' + id + '/messages/' + uid),
  mailAttachmentUrl: (id, uid, part) => url('/api/mail/mailboxes/' + id + '/messages/' + uid + '/attachment') + '?part=' + encodeURIComponent(part) + '&token=' + (getToken() || ''),
  mailSend:       (id, body) => request('/api/mail/mailboxes/' + id + '/send', { method: 'POST', body }),
  mailFetchBelege:(id) => request('/api/mail/mailboxes/' + id + '/fetch-belege', { method: 'POST', body: {} }),
  // ───── Customer portals ─────
  portals:        () => request('/api/portals'),
  portal:         (id) => request('/api/portals/' + id),
  createPortal:   (body) => request('/api/portals', { method: 'POST', body }),
  updatePortal:   (id, body) => request('/api/portals/' + id, { method: 'PATCH', body }),
  deletePortal:   (id) => request('/api/portals/' + id, { method: 'DELETE' }),
  portalAddItem:  (id, body) => request('/api/portals/' + id + '/items', { method: 'POST', body }),
  portalRemoveItem: (id, itemId) => request('/api/portals/' + id + '/items/' + itemId, { method: 'DELETE' }),
  publicPortal:   (token, pw) => request('/api/portal/' + token + (pw ? '?p=' + encodeURIComponent(pw) : ''), { skipAuth: true }),
  portalUnlock:   (token, password) => request('/api/portal/' + token + '/unlock', { method: 'POST', body: { password }, skipAuth: true }),
  portalFileUrl:  (token, f, pw, dl) => url('/api/portal/' + token + '/file/' + fid(f)) + '?' + [pw ? 'p=' + encodeURIComponent(pw) : '', dl ? 'download=1' : '', fv(f)].filter(Boolean).join('&'),
  portalThumbUrl: (token, f, pw) => url('/api/portal/' + token + '/file/' + fid(f) + '/thumb') + '?' + [pw ? 'p=' + encodeURIComponent(pw) : '', fv(f)].filter(Boolean).join('&'),
  portalZipUrl:   (token, pw, ids) => url('/api/portal/' + token + '/zip') + '?' + [pw ? 'p=' + encodeURIComponent(pw) : '', (ids && ids.length) ? 'ids=' + ids.join(',') : ''].filter(Boolean).join('&'),
  portalDocUrl:   (token, docId, pw, dl) => url('/api/portal/' + token + '/doc/' + docId) + '?' + [pw ? 'p=' + encodeURIComponent(pw) : '', dl ? 'download=1' : ''].filter(Boolean).join('&'),
  // Embedded portal upload — separate password + folder allow-list from the portal's own view password.
  // Browsing granted folders only needs the portal's view password (if any);
  // the upload password only gates add-actions (upload / neuer Ordner).
  portalUploadFolders: (token, viewPw) =>
    request('/api/portal/' + token + '/upload-folders' + (viewPw ? '?p=' + encodeURIComponent(viewPw) : ''), { skipAuth: true }),
  portalUploadUnlock: (token, uploadPassword, viewPassword) =>
    request('/api/portal/' + token + '/upload-unlock', { method: 'POST', body: { upload_password: uploadPassword, password: viewPassword }, skipAuth: true }),
  portalUpload: (token, file, opts = {}, onProgress) =>
    upload('/api/portal/' + token + '/upload', file, {
      folder_id: opts.folderId, upload_password: opts.uploadPassword, password: opts.viewPassword, uploader_name: opts.uploaderName,
    }, onProgress),
  portalChunkInit:     (token, body) => pub('/api/portal/' + token + '/upload/chunk/init', body),
  portalChunkAppend:   (token, sid, blob, onProgress) => pubRaw('/api/portal/' + token + '/upload/chunk/' + sid, blob, onProgress),
  portalChunkFinalize: (token, sid) => pub('/api/portal/' + token + '/upload/chunk/' + sid + '/finalize', {}),
  // Read-only browsing of an allowed upload folder's existing contents.
  portalUploadFolderFiles: (token, folderId, uploadPw, viewPw) =>
    request('/api/portal/' + token + '/upload-folder/' + folderId + '?' + [viewPw ? 'p=' + encodeURIComponent(viewPw) : '', uploadPw ? 'up=' + encodeURIComponent(uploadPw) : ''].filter(Boolean).join('&'), { skipAuth: true }),
  portalUploadFolderFileUrl: (token, folderId, f, viewPw, uploadPw, dl) =>
    url('/api/portal/' + token + '/upload-folder/' + folderId + '/file/' + fid(f)) + '?' + [viewPw ? 'p=' + encodeURIComponent(viewPw) : '', uploadPw ? 'up=' + encodeURIComponent(uploadPw) : '', dl ? 'download=1' : '', fv(f)].filter(Boolean).join('&'),
  portalUploadFolderThumbUrl: (token, folderId, f, viewPw, uploadPw) =>
    url('/api/portal/' + token + '/upload-folder/' + folderId + '/file/' + fid(f) + '/thumb') + '?' + [viewPw ? 'p=' + encodeURIComponent(viewPw) : '', uploadPw ? 'up=' + encodeURIComponent(uploadPw) : '', fv(f)].filter(Boolean).join('&'),
  portalUploadFolderCreate: (token, folderId, name, uploadPw, viewPw) =>
    request('/api/portal/' + token + '/upload-folder/' + folderId + '/subfolder', { method: 'POST', body: { name, upload_password: uploadPw, password: viewPw }, skipAuth: true }),
  // ───── Textbausteine (snippets) ─────
  snippets:       (params = {}) => request('/api/snippets' + (Object.keys(params).length ? '?' + new URLSearchParams(params).toString() : '')),
  createSnippet:  (body) => request('/api/snippets', { method: 'POST', body }),
  updateSnippet:  (id, body) => request('/api/snippets/' + id, { method: 'PATCH', body }),
  deleteSnippet:  (id) => request('/api/snippets/' + id, { method: 'DELETE' }),
  useSnippet:     (id) => request('/api/snippets/' + id + '/use', { method: 'POST' }),
  // ───── PDF tools ─────
  pdfStatus:      () => request('/api/pdf/status'),
  pdfInfo:        (file) => { const fd = new FormData(); fd.append('file', file); return request('/api/pdf/info', { method: 'POST', body: fd }); },
  // Generic PDF operation. files = { file } or { files: [..] }. Returns { blob, filename }.
  pdfRun:         (path, files, fields = {}, onProgress) => new Promise((resolve, reject) => {
    const fd = new FormData();
    if (files.file) fd.append('file', files.file);
    if (files.files) files.files.forEach((f) => fd.append('files[]', f));
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v == null ? '' : String(v)));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url('/api/pdf/' + path));
    xhr.responseType = 'blob';
    xhr.setRequestHeader('Authorization', 'Bearer ' + (getToken() || ''));
    if (xhr.upload && onProgress) {
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress({ phase: 'upload', ratio: e.loaded / e.total }); };
      xhr.upload.onload = () => onProgress({ phase: 'convert', ratio: 1 });
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const cd = xhr.getResponseHeader('Content-Disposition') || '';
        const mm = /filename="?([^"]+)"?/.exec(cd);
        resolve({ blob: xhr.response, filename: mm ? mm[1] : 'export.pdf' });
        return;
      }
      let m = 'Vorgang fehlgeschlagen';
      const blob = xhr.response;
      if (blob && blob.text) { blob.text().then((t) => { try { m = JSON.parse(t).error || m; } catch {} reject(new Error(m)); }); }
      else reject(new Error(m));
    };
    xhr.onerror = () => reject(new Error('Netzwerkfehler'));
    xhr.send(fd);
  }),
  expenseReceiptUrl: (id, download) => url('/api/expenses/' + id + '/receipt') + '?token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : '') + (download ? '&download=1' : ''),

  // Buchhaltung · Auswertung
  report:    (year, opts = {}) => request('/api/reports?year=' + year + (opts.month ? '&month=' + opts.month : '') + (opts.quarter ? '&quarter=' + opts.quarter : '')),
  uvaXmlUrl: (year, opts = {}) => url('/api/reports/uva-xml') + '?year=' + year + (opts.month ? '&month=' + opts.month : '') + (opts.quarter ? '&quarter=' + opts.quarter : '') + '&token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : ''),
  datevUrl:  (year, opts = {}) => url('/api/reports/datev') + '?year=' + year + (opts.month ? '&month=' + opts.month : '') + (opts.quarter ? '&quarter=' + opts.quarter : '') + '&download=1&token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : ''),
  importParse:  (file) => { const fd = new FormData(); fd.append('file', file); return request('/api/import/parse', { method: 'POST', body: fd }); },
  importCommit: (records) => request('/api/import/commit', { method: 'POST', body: { records } }),
  // ───── Altdaten-Import (Rechnungen/Belege aus altem System) ─────
  legacyPreview: (kind, file) => { const fd = new FormData(); fd.append('file', file); return request('/api/import/legacy/' + kind + '/preview', { method: 'POST', body: fd }); },
  legacyCommit:  (kind, file, force) => { const fd = new FormData(); fd.append('file', file); if (force) fd.append('force', '1'); return request('/api/import/legacy/' + kind + '/commit', { method: 'POST', body: fd }); },
  legacyWipeInvoices: () => request('/api/import/legacy/invoices', { method: 'DELETE' }),
  legacyWipeExpenses: () => request('/api/import/legacy/expenses', { method: 'DELETE' }),

  // Buchhaltung · Doppik (double-entry / GmbH)
  ledgerAccounts:    () => request('/api/ledger/accounts'),
  newLedgerAccount:  (body) => request('/api/ledger/accounts', { method: 'POST', body }),
  deleteLedgerAccount: (number) => request('/api/ledger/accounts/' + number, { method: 'DELETE' }),
  ledgerJournal:     (year, opts = {}) => request('/api/ledger/journal' + ledgerQ(year, opts)),
  ledgerGuv:         (year, opts = {}) => request('/api/ledger/guv' + ledgerQ(year, opts)),
  ledgerBalances:    (year, opts = {}) => request('/api/ledger/balances' + ledgerQ(year, opts)),
  ledgerBalanceSheet:(year) => request('/api/ledger/balance-sheet?year=' + year),
  newLedgerEntry:    (body) => request('/api/ledger/entries', { method: 'POST', body }),
  deleteLedgerEntry: (id) => request('/api/ledger/entries/' + id, { method: 'DELETE' }),
  ledgerDatevUrl:    (year, opts = {}) => url('/api/ledger/datev') + ledgerQ(year, opts) + '&download=1&token=' + (getToken() || '') + (getCompany() ? '&company_id=' + getCompany() : ''),
  periodMarkPaid:    (id, paid_date) => request('/api/periods/' + id + '/mark-paid', { method: 'POST', body: { paid_date } }),
  periodUnmarkPaid:  (id) => request('/api/periods/' + id + '/unmark-paid', { method: 'POST', body: {} }),
  periodInvoice:     (id) => request('/api/periods/' + id + '/invoice', { method: 'POST', body: {} }),

  // Apps · Kalender
  calendarEvents: (from, to) => request('/api/calendar/events?from=' + from + '&to=' + to),
  newEvent:       (body) => request('/api/calendar/events', { method: 'POST', body }),
  updateEvent:    (id, body) => request('/api/calendar/events/' + id, { method: 'PATCH', body }),
  deleteEvent:    (id) => request('/api/calendar/events/' + id, { method: 'DELETE' }),
  notifications:     () => request('/api/notifications'),
  watchedFolders:    () => request('/api/watched-folders'),
  passkeys:          () => request('/api/passkeys'),
  passkeyRegOptions: () => request('/api/passkeys/register/options', { method: 'POST', body: {} }),
  passkeyRegister:   (body) => request('/api/passkeys/register', { method: 'POST', body }),
  deletePasskey:     (id) => request('/api/passkeys/' + id, { method: 'DELETE' }),
  passkeyLoginOptions: () => request('/api/passkeys/login/options', { method: 'POST', body: {}, skipAuth: true }),
  passkeyLogin:      (body) => request('/api/passkeys/login', { method: 'POST', body, skipAuth: true }),
  appPasswords:      () => request('/api/app-passwords'),
  newAppPassword:    (name) => request('/api/app-passwords', { method: 'POST', body: { name } }),
  deleteAppPassword: (id) => request('/api/app-passwords/' + id, { method: 'DELETE' }),
  watchFolder:       (id, on) => request('/api/folders/' + id + '/watch', { method: 'POST', body: { on } }),
  notificationsSeen: () => request('/api/notifications/seen', { method: 'POST', body: {} }),
  calendarFeedLink:  () => request('/api/calendar/feed-link'),
  calendarFeedReset: () => request('/api/calendar/feed-link/reset', { method: 'POST', body: {} }),
  eventComments:  (id) => request('/api/calendar/events/' + id + '/comments'),
  addEventComment:(id, body, mentions) => request('/api/calendar/events/' + id + '/comments', { method: 'POST', body: { body, mentions } }),
  delEventComment:(id, cid) => request('/api/calendar/events/' + id + '/comments/' + cid, { method: 'DELETE' }),
};

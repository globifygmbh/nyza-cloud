// Runs in the cloud page before its own scripts: signs it in with the app's token, tells the app which
// folder is open (a drop goes there) and shows the app's uploads the way the web shows its own: the same
// upload window, the same "Datei bereits vorhanden" dialog, the same drop overlay. Built from the web's
// components (app.jsx UploadProgress/UploadRow/UploadConflict/DropOverlay, overlays.jsx confirmDialog) with
// its classes and colours, so it follows the cloud's theme.
(function () {
  var C = __CFG__; // { origin, server, token, uid }
  if (location.origin !== C.origin) return;
  try { if (C.token) localStorage.setItem('nyza.token', C.token); } catch (e) {}

  var invoke = function (cmd, args) {
    var t = window.__TAURI_INTERNALS__;
    return t ? t.invoke(cmd, args || {}) : Promise.reject('no ipc');
  };

  // Stays signed in like any desktop app: a page that lost its sign-in (opened offline, token expired, an older
  // web that signs out when the network is gone) gets a fresh token from the app password as soon as the cloud
  // answers, and a page that has one gets a new one twice a day. "Abmelden" clicked in the page is meant: this
  // window stays signed out (switching in the app menu or a restart signs in again).
  var OUT = 'nyza.desk.out';
  var removeItem = Storage.prototype.removeItem;
  Storage.prototype.removeItem = function (k) {
    if (k === 'nyza.token' && navigator.userActivation && navigator.userActivation.isActive) {
      try { sessionStorage.setItem(OUT, '1'); } catch (e) {}
    }
    return removeItem.apply(this, arguments);
  };
  var renewed = C.token ? Date.now() : 0, asking = false, gone = false;
  setInterval(function () {
    var t = null, out = null;
    try { t = localStorage.getItem('nyza.token'); out = sessionStorage.getItem(OUT); } catch (e) { return; }
    if (t && out) { sessionStorage.removeItem(OUT); out = null; }
    var lost = !t && !out;
    if (lost && Date.now() - (+sessionStorage.getItem('nyza.desk.fix') || 0) < 60000) return; // no reload loop
    if (asking || gone || !(lost || (t && Date.now() - renewed > 12 * 3600e3))) return;
    asking = true;
    invoke('fresh_token').then(function (nt) {
      renewed = Date.now();
      localStorage.setItem('nyza.token', nt);
      if (lost) { sessionStorage.setItem('nyza.desk.fix', String(Date.now())); location.reload(); }
    }, function (e) {
      if (e === 'signed_out') gone = true; // the app password was deleted: only signing in again helps
    }).then(function () { asking = false; });
  }, 5000);
  // The web keeps the open view per user: {name:'folder', id} in a folder, else somewhere else (= top level).
  var folder = function () {
    try {
      var n = JSON.parse(localStorage.getItem('nyza.nav.' + C.uid) || 'null');
      return n && n.name === 'folder' && n.id ? Number(n.id) : null;
    } catch (e) { return null; }
  };
  var humanSize = function (b) {
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (b < 10 && i > 0 ? b.toFixed(1) : Math.round(b)) + ' ' + u[i];
  };
  var fmtEta = function (s) { s = Math.max(0, Math.round(s)); if (s < 60) return s + 's'; var m = Math.ceil(s / 60); return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var svg = function (s, body, opt) {
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" ' +
      (opt === 'fill' ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="' + (opt || 1.6) + '" stroke-linecap="round" stroke-linejoin="round"') + '>' + body + '</svg>';
  };
  var Ic = { // the web's icons (system.jsx)
    upload: function (s) { return svg(s, '<path d="M12 16V4M7 9l5-5 5 5M4 18v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1"/>'); },
    close: function (s) { return svg(s, '<path d="M6 6l12 12M18 6L6 18"/>', 1.8); },
    chevronD: function (s) { return svg(s, '<path d="m6 9 6 6 6-6"/>', 2); },
    chevronU: function (s) { return svg(s, '<path d="m6 15 6-6 6 6"/>', 2); },
    pause: function (s) { return svg(s, '<rect x="6" y="5" width="4" height="14" rx="1.2"/><rect x="14" y="5" width="4" height="14" rx="1.2"/>', 'fill'); },
    play: function (s) { return svg(s, '<path d="M7.5 5.2v13.6a1 1 0 0 0 1.5.86l11-6.8a1 1 0 0 0 0-1.72l-11-6.8a1 1 0 0 0-1.5.86Z"/>', 'fill'); },
    check: function (s) { return svg(s, '<path d="m5 12 5 5L20 7"/>', 2); },
    rotate: function (s) { return svg(s, '<path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5"/>'); },
    skip: function (s) { return svg(s, '<path d="M4 6v12l8-6-8-6ZM12 6v12l8-6-8-6Z"/>'); },
    layers: function (s) { return svg(s, '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>'); },
    trash: function (s) { return svg(s, '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14M10 11v6M14 11v6"/>'); },
    fileGen: function (s) { return svg(s, '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'); },
  };
  var GLASS = 'position:relative;background:var(--surface);backdrop-filter:blur(calc(var(--blur) * 1)) saturate(180%);-webkit-backdrop-filter:blur(calc(var(--blur) * 1)) saturate(180%);' +
    'border:1px solid var(--border);box-shadow:0 1px 0 var(--inner-hi) inset, 0 30px 60px -20px rgba(0,0,0,0.35), 0 8px 24px -12px rgba(0,0,0,0.25);';
  var BTN = 'display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 16px;gap:8px;border-radius:999px;font-family:var(--font-body);font-size:14px;font-weight:540;cursor:pointer;transition:all .18s;';
  var BTN_V = {
    primary: 'background:var(--accent-grad);color:#fff;border:1px solid rgba(255,255,255,0.14);box-shadow:0 1px 0 rgba(255,255,255,0.25) inset, 0 0 0 1px rgba(0,0,0,0.05), 0 8px 24px -8px var(--accent-glow), 0 18px 40px -16px var(--accent-glow);text-shadow:0 1px 0 rgba(0,0,0,0.15);',
    ghost: 'background:transparent;color:var(--fg);border:1px solid transparent;',
    glass: 'background:var(--surface-hi);color:var(--fg);border:1px solid var(--border);backdrop-filter:blur(20px) saturate(160%);-webkit-backdrop-filter:blur(20px) saturate(160%);box-shadow:0 1px 0 var(--inner-hi) inset;',
    danger: 'background:color-mix(in oklab, var(--danger) 15%, transparent);color:var(--danger);border:1px solid color-mix(in oklab, var(--danger) 30%, transparent);',
  };
  var btn = function (v, label, icon, attr) { return '<button type="button" ' + (attr || '') + ' style="' + BTN + BTN_V[v] + '">' + (icon || '') + esc(label) + '</button>'; };
  var iconBtn = function (title, icon, attr, color, size, radius) {
    size = size || 30;
    return '<button type="button" class="nyd-ib" title="' + title + '" aria-label="' + title + '" ' + (attr || '') + ' style="width:' + size + 'px;height:' + size + 'px;border-radius:' + (radius || 'var(--r-sm)') + ';' +
      'border:1px solid transparent;background:transparent;color:' + (color || 'var(--fg-2)') + ';display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:all .18s;padding:0;flex-shrink:0">' + icon + '</button>';
  };
  // Redraws a part only when it changed: the browser reads SVG back differently, so innerHTML can't be compared.
  var put = function (node, html) { if (node.__h !== html) { node.innerHTML = html; node.__h = html; } };
  var el = function (html) { var t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };

  // ───── confirm dialog (overlays.jsx) ─────
  function confirmDialog(o) {
    return new Promise(function (resolve) {
      var d = el('<div class="nyza-modal-backdrop" style="z-index:300"><div style="' + GLASS + 'width:100%;max-width:420px;border-radius:var(--r-xl);padding:26px 26px 22px;animation:slideUp .22s cubic-bezier(.2,.8,.2,1)">' +
        '<div style="display:flex;gap:16px"><div style="width:46px;height:46px;border-radius:var(--r-md);flex-shrink:0;display:flex;align-items:center;justify-content:center;background:color-mix(in oklab, var(--danger) 16%, transparent);color:var(--danger)">' + Ic.trash(22) + '</div>' +
        '<div style="flex:1;min-width:0"><h2 style="font-family:var(--font-display);font-size:18px;font-weight:600;margin:2px 0 6px;letter-spacing:-0.3px">' + esc(o.title) + '</h2>' +
        '<p style="font-size:13.5px;line-height:1.5;color:var(--fg-2);margin:0;white-space:pre-line">' + esc(o.message) + '</p></div></div>' +
        '<div style="display:flex;justify-content:flex-end;gap:10px;margin-top:24px">' + btn('glass', 'Abbrechen', '', 'data-v="0"') + btn('danger', o.confirmLabel, Ic.trash(15), 'data-v="1"') + '</div></div></div>');
      var key = function (e) {
        if (e.key === 'Escape' || e.key === 'Enter') { e.stopPropagation(); e.preventDefault(); done(e.key === 'Enter'); }
      };
      var done = function (v) { d.remove(); window.removeEventListener('keydown', key, true); resolve(v); };
      d.addEventListener('click', function (e) { var b = e.target.closest('[data-v]'); if (b) done(b.getAttribute('data-v') === '1'); else if (e.target === d) done(false); });
      window.addEventListener('keydown', key, true);
      document.body.appendChild(d);
    });
  }

  // ───── upload window (UploadProgress + UploadRow) ─────
  var W = null, min = false, rows = {}, eta = null, sample = null, live = { done: 0, total: 0, active: false };
  function ring(pct) {
    var r = 18.5, c = 2 * Math.PI * r; // CircularProgress size 42, thick 5
    return '<div style="position:relative;width:42px;height:42px;flex-shrink:0"><svg width="42" height="42">' +
      '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="var(--surface-hi)" stroke-width="5"/>' +
      '<circle cx="21" cy="21" r="' + r + '" fill="none" stroke="url(#nyd-pg)" stroke-width="5" stroke-linecap="round" stroke-dasharray="' + c + '" stroke-dashoffset="' + (c * (1 - pct / 100)) + '" transform="rotate(-90 21 21)"/>' +
      '<defs><linearGradient id="nyd-pg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent-from)"/><stop offset="1" stop-color="var(--accent-to)"/></linearGradient></defs></svg>' +
      '<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center"><div style="font-family:var(--font-display);font-size:11.76px;font-weight:600;letter-spacing:-0.6px;color:var(--fg)">' +
      Math.round(pct) + '<span style="font-size:5.04px;color:var(--fg-3);margin-left:1px">%</span></div></div></div>';
  }
  function thumb(name) {
    var dot = name.lastIndexOf('.'), ext = dot > 0 ? name.slice(dot + 1, dot + 5).toUpperCase() : '';
    return '<div style="width:24px;height:24px;border-radius:6px;flex-shrink:0;position:relative;background:linear-gradient(135deg, oklch(0.7 0.16 280), oklch(0.55 0.2 310));' +
      'color:#fff;display:flex;align-items:center;justify-content:center;font-size:' + (ext.length > 3 ? 7 : 8) + 'px;font-weight:700;letter-spacing:-0.2px">' + (esc(ext) || Ic.fileGen(12)) + '</div>';
  }
  var OPEN = ['waiting', 'running', 'paused', 'conflict'];
  function rowHtml(f) {
    var up = f.st === 'running', pct = f.size ? Math.round(f.sent * 100 / f.size) : 0, act = '';
    if (f.st === 'done') act += '<div style="width:18px;height:18px;border-radius:9px;flex-shrink:0;background:var(--success);color:#fff;display:flex;align-items:center;justify-content:center">' + Ic.check(11) + '</div>';
    else if (f.st === 'skipped') act += '<div style="font-size:11px;color:var(--fg-4)" title="Die gleiche Datei ist schon in der Cloud">übersprungen</div>';
    else if (f.st === 'failed') act += '<div style="font-size:11px;color:var(--danger)" title="' + esc(f.err) + '">Fehler</div>';
    else if (f.st === 'canceled') act += '<div style="font-size:11px;color:var(--fg-4)">Abgebrochen</div>';
    else if (up) act += '<div style="font-size:12px;color:var(--accent);font-weight:600">' + pct + '%</div>';
    else if (f.st === 'paused') act += '<span style="font-size:11px;color:var(--fg-3)">' + (pct > 0 ? pct + '% · ' : '') + 'pausiert</span>';
    else act += '<span style="font-size:11px;color:var(--fg-4)">wartet</span>';
    var icon = function (a, label, ic, color) { return '<span role="button" tabindex="0" data-job="' + f.id + '" data-act="' + a + '" aria-label="' + label + '" title="' + label + '" style="cursor:pointer;color:' + color + ';display:inline-flex">' + ic + '</span>'; };
    if (up || f.st === 'waiting') act += icon('pause', 'Pausieren', Ic.pause(13), 'var(--fg-3)');
    if (f.st === 'paused') act += icon('resume', 'Fortsetzen', Ic.play(13), 'var(--accent)');
    if (OPEN.indexOf(f.st) >= 0) act += icon('cancel', 'Upload abbrechen', Ic.close(14), 'var(--fg-4)');
    return (up ? '<div style="position:absolute;left:0;top:0;bottom:0;width:' + pct + '%;background:color-mix(in oklab, var(--accent) 14%, transparent);transition:width .2s"></div>' : '') +
      thumb(f.name) +
      '<div style="flex:1;min-width:0;position:relative;display:flex;align-items:baseline;gap:8px"><span data-name style="flex:1;min-width:0;font-size:12.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(f.name) + '</span>' +
      '<span style="font-size:10.5px;color:var(--fg-3);flex-shrink:0">' + humanSize(f.size) + '</span></div>' +
      '<div style="display:flex;align-items:center;gap:8px;position:relative">' + act + '</div>';
  }
  function rowStyle(f) {
    var up = f.st === 'running';
    return 'display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:var(--r-sm);flex-shrink:0;position:relative;overflow:hidden;' +
      'background:' + (up ? 'color-mix(in oklab, var(--accent) 6%, transparent)' : 'var(--surface-hi)') + ';border:1px solid ' + (up ? 'color-mix(in oklab, var(--accent) 25%, transparent)' : 'var(--border)');
  }
  function renderWindow(s) {
    if (!s.files) { if (W) { W.remove(); W = null; rows = {}; } return; }
    var busy = s.files - s.done - s.failed - s.paused - s.canceled - s.conflict > 0; // something going up or waiting to
    live = { done: s.sent, total: s.bytes, active: busy };
    if (!W) {
      W = el('<div class="nyza-upload-widget" style="z-index:96"><div style="' + GLASS + 'border-radius:var(--r-lg);overflow:hidden">' +
        '<div data-head style="display:flex;align-items:center;gap:12px;padding:10px 12px;cursor:pointer"><span data-ring style="display:contents"></span>' +
        '<div style="flex:1;min-width:0"><div data-title style="font-size:13px;font-weight:600;letter-spacing:-0.1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div>' +
        '<div data-sub style="font-size:11.5px;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis"></div></div>' +
        '<div data-btns style="display:flex;flex-shrink:0"></div></div>' +
        '<div data-list style="border-top:1px solid var(--border);padding:10px;display:flex;flex-direction:column;gap:8px;max-height:300px;overflow-y:auto"></div></div></div>');
      W.addEventListener('click', onWindowClick);
      document.body.appendChild(W);
    }
    var q = function (k) { return W.querySelector('[data-' + k + ']'); };
    var r = ring(s.bytes > 0 ? Math.round(s.sent * 100 / s.bytes) : 0);
    put(q('ring'), r);
    q('title').textContent = busy ? 'Wird hochgeladen…' : s.conflict ? (s.conflict === 1 ? 'Datei bereits vorhanden' : s.conflict + ' Dateien bereits vorhanden')
      : s.paused ? (s.paused === 1 ? '1 Upload pausiert' : s.paused + ' Uploads pausiert')
      : 'Upload fertig' + (s.failed ? ' · ' + s.failed + ' Fehler' : '') + (s.canceled ? ' · ' + s.canceled + ' abgebrochen' : '');
    var sub = s.done + ' von ' + s.files + ' · ' + humanSize(s.sent) + ' / ' + humanSize(s.bytes);
    if (s.note) sub = s.note; // no connection: say so instead of an estimate
    else if (busy && eta != null) sub += ' · noch ' + fmtEta(eta);
    q('sub').textContent = sub;
    q('sub').style.color = s.note ? 'var(--warning)' : 'var(--fg-3)';
    var b = iconBtn(min ? 'Aufklappen' : 'Minimieren', min ? Ic.chevronU(15) : Ic.chevronD(15), 'data-w="min"');
    if (busy) b += iconBtn('Alle pausieren', Ic.pause(14), 'data-w="pause"');
    if (!busy && s.paused > 0) b += iconBtn('Alle fortsetzen', Ic.play(14), 'data-w="resume"', 'var(--accent)');
    b += busy || s.paused || s.conflict ? iconBtn('Alle abbrechen', Ic.close(15), 'data-w="cancel"') : iconBtn('Schließen', Ic.close(15), 'data-w="close"');
    put(q('btns'), b);
    var list = q('list');
    list.style.display = min ? 'none' : 'flex';
    var keep = {};
    s.items.forEach(function (f, i) {
      keep[f.id] = 1;
      var row = rows[f.id] || (rows[f.id] = { node: document.createElement('div'), html: '' });
      var h = rowHtml(f), st = rowStyle(f);
      if (row.html !== h) { row.node.innerHTML = h; row.html = h; } // only what changed, so a click is never lost
      if (row.node.getAttribute('style') !== st) row.node.setAttribute('style', st);
      if (list.children[i] !== row.node) list.insertBefore(row.node, list.children[i] || null);
    });
    Object.keys(rows).forEach(function (id) { if (!keep[id]) { rows[id].node.remove(); delete rows[id]; } });
  }
  function onWindowClick(e) {
    var job = e.target.closest('[data-job]');
    if (job) {
      e.stopPropagation();
      var id = Number(job.getAttribute('data-job')), act = job.getAttribute('data-act');
      if (act !== 'cancel') return invoke('upload_job', { id: id, action: act }).then(tick);
      var n = rows[id] && rows[id].node.querySelector('[data-name]');
      return confirmDialog({ title: 'Upload abbrechen?', message: '„' + (n ? n.textContent : '') + '" wird nicht hochgeladen.', confirmLabel: 'Upload stoppen' })
        .then(function (ok) { if (ok) invoke('upload_job', { id: id, action: 'cancel' }).then(tick); });
    }
    var w = e.target.closest('[data-w]'), a = w ? w.getAttribute('data-w') : e.target.closest('[data-head]') ? 'min' : null;
    if (a === 'min') { min = !min; if (last) renderWindow(last); }
    if (a === 'pause' || a === 'resume') invoke('toggle_pause').then(tick);
    if (a === 'close') invoke('clear_list').then(tick);
    if (a === 'cancel') confirmDialog({ title: 'Alle Uploads abbrechen?', message: 'Laufende, wartende und pausierte Uploads werden gestoppt.', confirmLabel: 'Alle stoppen' })
      .then(function (ok) { if (ok) invoke('cancel_all').then(tick); });
  }
  // Live ETA from a rolling byte-rate sample, like the web's
  setInterval(function () {
    if (!live.active) { eta = null; sample = null; return; }
    var now = Date.now();
    if (sample) {
      var dt = (now - sample.t) / 1000;
      if (dt >= 0.7 && dt <= 10) { var sp = (live.done - sample.done) / dt; sample = { t: now, done: live.done }; if (sp > 1) eta = (live.total - live.done) / sp; }
      else if (dt > 10) sample = { t: now, done: live.done };
    } else sample = { t: now, done: live.done };
  }, 1000);

  // ───── "Datei bereits vorhanden" (UploadConflict) ─────
  var D = null, mode = 'replace', remember = false, memKey = '';
  function conflictDialog(s) {
    if (!s.conflict) { if (D) { D.remove(); D = null; } return; }
    var n = s.conflict;
    if (!D) {
      memKey = 'nyza.dupMode.' + (s.conflict_folder == null ? 'root' : s.conflict_folder); // the web's: one answer per folder
      var mem = null;
      try { mem = localStorage.getItem(memKey); } catch (e) {}
      mode = ['replace', 'skip', 'keep_both'].indexOf(mem) >= 0 ? mem : 'replace';
      remember = !!mem;
      D = el('<div class="nyza-modal-backdrop"><div role="dialog" aria-modal="true" class="nyza-dup" style="' + GLASS + 'width:100%;max-width:640px;border-radius:var(--r-xl);overflow:hidden;display:flex;flex-direction:column;max-height:calc(100dvh - 20px)">' +
        '<div class="nyza-dup-pad" style="padding:24px 24px 0;display:flex;align-items:flex-start;gap:16px">' +
        '<div class="nyza-dup-badge" style="width:48px;height:48px;border-radius:14px;background:var(--accent-grad);color:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 10px 24px -10px var(--accent-glow)">' + Ic.upload(22) + '</div>' +
        '<div style="flex:1;min-width:0"><h2 data-t style="font-family:var(--font-display);font-size:20px;font-weight:650;letter-spacing:-0.4px;margin:0"></h2>' +
        '<div data-d style="font-size:13.5px;color:var(--fg-3);margin-top:3px;line-height:1.45"></div></div>' +
        iconBtn('Schließen', Ic.close(17), 'data-c="cancel"', null, 34, '999px') + '</div>' +
        '<div style="overflow-y:auto;min-height:0"><div data-l class="nyza-dup-pad nyza-dup-list" style="padding:18px 24px 0;display:flex;flex-direction:column;gap:8px"></div>' +
        '<div data-o class="nyza-dup-opts nyza-dup-pad" role="radiogroup" aria-label="Bei gleichem Namen" style="padding:16px 24px 22px"></div></div>' +
        '<div class="nyza-dup-foot" style="padding:14px 24px;border-top:1px solid var(--border);display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
        '<label style="display:inline-flex;align-items:center;gap:10px;font-size:13px;color:var(--fg-2);cursor:pointer;flex:1 1 220px;min-width:0">' +
        '<input data-r type="checkbox" class="nyza-check"' + (remember ? ' checked' : '') + '/>Für diesen Ordner merken</label>' +
        '<div data-b class="nyza-dup-btns" style="display:flex;gap:8px;margin-left:auto"></div></div></div></div>');
      D.addEventListener('click', function (e) {
        var o = e.target.closest('[data-mode]');
        if (o) { mode = o.getAttribute('data-mode'); return conflictDialog(last); }
        var c = e.target.closest('[data-c]'), a = c && c.getAttribute('data-c');
        if (a === 'cancel' || e.target === D) return answer('cancel');
        if (a === 'ok') {
          try { if (remember) localStorage.setItem(memKey, mode); else localStorage.removeItem(memKey); } catch (er) {}
          answer(mode);
        }
      });
      D.querySelector('[data-r]').addEventListener('change', function (e) { remember = e.target.checked; });
      document.body.appendChild(D);
    }
    var q = function (k) { return D.querySelector('[data-' + k + ']'); };
    q('t').textContent = n === 1 ? 'Datei bereits vorhanden' : n + ' Dateien bereits vorhanden';
    q('d').textContent = (n === 1 ? 'Diese Datei gibt es schon' : 'Diese Dateien gibt es schon') + ' in „' + s.conflict_at + '“. Wie möchtest du fortfahren?';
    var l = s.conflicts.map(function (c) {
      return '<div class="nyza-dup-row" style="display:flex;align-items:center;gap:14px;padding:10px;border-radius:var(--r-md);background:var(--surface-hi);border:1px solid var(--border)">' +
        '<div class="nyza-dup-thumb" style="width:52px;height:52px;border-radius:10px;overflow:hidden;flex-shrink:0;background:var(--bg);display:flex;align-items:center;justify-content:center;color:var(--fg-3)">' + Ic.fileGen(20) + '</div>' +
        '<div style="flex:1;min-width:0"><div style="font-size:14.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(c[0]) + '</div>' +
        '<div style="font-size:12.5px;color:var(--fg-3);margin-top:2px">' + humanSize(c[1]) + '</div></div>' +
        '<span class="nyza-dup-chip" style="display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap;color:var(--accent);background:color-mix(in oklab, var(--accent) 14%, transparent)">' + Ic.layers(14) + '<span class="nyza-dup-chip-t">Bereits vorhanden</span></span></div>';
    }).join('');
    if (n > s.conflicts.length) l += '<div style="font-size:12.5px;color:var(--fg-3);padding:2px 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">+ ' + (n - s.conflicts.length) + ' weitere</div>';
    put(q('l'), l);
    var opts = [
      ['replace', Ic.rotate(20), n === 1 ? 'Datei ersetzen' : 'Dateien ersetzen', n === 1 ? 'Die neue Version ersetzt die vorhandene.' : 'Die neuen Versionen ersetzen die vorhandenen.'],
      ['skip', Ic.skip(20), 'Überspringen', n === 1 ? 'Nicht hochladen, die vorhandene Datei bleibt.' : 'Diese nicht hochladen, die vorhandenen bleiben.'],
      ['keep_both', Ic.layers(20), 'Beide behalten', 'Zusätzlich speichern, z. B. als „Name (2)“.'],
    ].map(function (o) {
      var on = mode === o[0];
      return '<button type="button" role="radio" aria-checked="' + on + '" data-mode="' + o[0] + '" class="nyza-dup-opt' + (on ? ' is-on' : '') + '">' +
        '<span class="nyza-dup-ic">' + o[1] + '</span><span class="nyza-dup-txt"><span style="display:block;font-size:15px;font-weight:650;letter-spacing:-0.2px">' + o[2] + '</span>' +
        '<span style="display:block;font-size:12.5px;color:' + (on ? 'var(--fg-2)' : 'var(--fg-3)') + ';margin-top:4px;line-height:1.45">' + o[3] + '</span></span>' +
        '<span class="nyza-dup-check" aria-hidden="true">' + Ic.check(13) + '</span></button>';
    }).join('');
    put(q('o'), opts);
    var count = mode === 'skip' ? s.conflict_files - n : s.conflict_files;
    var b = btn('ghost', 'Abbrechen', '', 'data-c="cancel"') + btn('primary', count > 0 ? 'Hochladen (' + count + ')' : 'Fertig', count > 0 ? Ic.upload(15) : Ic.check(15), 'data-c="ok"');
    put(q('b'), b);
  }
  function answer(m) { if (D) { D.remove(); D = null; } invoke('resolve_conflicts', { mode: m }).then(tick); }
  window.addEventListener('keydown', function (e) { if (D && e.key === 'Escape') { e.stopPropagation(); answer('cancel'); } }, true);

  // ───── drop overlay (DropOverlay) ─────
  var O = null, names = {};
  function target(cb) {
    var id = folder();
    if (id == null) return cb('Meine Dateien');
    if (names[id]) return cb(names[id]);
    fetch(C.server + '/api/folders/' + id, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('nyza.token') || '') } })
      .then(function (r) { return r.json(); }).then(function (d) { names[id] = d.folder && d.folder.name; cb(names[id]); }, function () { cb(null); });
  }
  function drag(on) {
    if (!on) { if (O) { O.remove(); O = null; } return; }
    if (O) return;
    O = el('<div aria-hidden="true" style="position:fixed;inset:8px;z-index:200;pointer-events:none;border-radius:var(--r-lg);' +
      'background:color-mix(in oklab, var(--accent) 16%, color-mix(in oklab, var(--bg) 55%, transparent));color:var(--fg);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);' +
      'border:2px solid color-mix(in oklab, var(--accent) 60%, transparent);box-shadow:inset 0 0 120px -30px var(--accent-glow);' +
      'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:24px;animation:fadeIn .2s ease">' +
      '<div style="width:60px;height:60px;border-radius:50%;background:var(--accent-grad);color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 10px 30px -8px var(--accent-glow)">' + Ic.upload(26) + '</div>' +
      '<div style="font-size:19px;font-weight:650;letter-spacing:-0.3px">Loslassen zum Hochladen</div><div data-to style="font-size:13.5px;color:var(--fg-2)"></div></div>');
    document.body.appendChild(O);
    var o = O;
    target(function (n) { if (n) o.querySelector('[data-to]').textContent = 'in „' + n + '“'; });
  }

  // New files show up by themselves: the web reloads its lists on 'nyza-refresh' (every 3 s while uploading, and at the end).
  var seen = null, pending = false, lastRefresh = 0, last = null;
  function refreshWeb(s) {
    if (seen === null) seen = s.seq;
    if (s.seq !== seen) { seen = s.seq; pending = true; }
    if (pending && (!s.active || Date.now() - lastRefresh > 3000)) {
      pending = false; lastRefresh = Date.now();
      window.dispatchEvent(new Event('nyza-refresh'));
    }
  }
  function render(s) {
    last = s;
    refreshWeb(s);
    if (!document.body) return;
    renderWindow(s);
    conflictDialog(s);
  }
  function tick() { return invoke('tick', { folder: folder() }).then(render, function () {}); }

  var style = document.createElement('style');
  style.textContent = '.nyd-ib:hover{background:var(--surface-hi)!important;color:var(--fg)!important}';
  (document.head || document.documentElement).appendChild(style);
  window.__nyzaDesk = { drag: drag };
  setInterval(tick, 800);
})();

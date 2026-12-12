// Authenticated app shell + screens.

import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import QRCode from 'qrcode';
import { API, BASE, getToken, setToken, getCompany, setCompany, reconcileCompany, ekParam } from './api.js';
import { ContentPlanApp } from './contentplan.jsx';
import {
  Ic, Glass, Btn, IconBtn, NyzaWordmark, BrandMark, FileIcon, PhotoPlaceholder,
  Toggle, CircularProgress, humanSize, timeAgo, ACCENTS, applyAccent, AppSideNav, loadMine, BrandLogo,
} from './system.jsx';
import { toast } from './toast.jsx';
import { confirmDialog, openContextMenu } from './overlays.jsx';
import { uploadOwner, withUploadLock } from './uploads.js';
import { posterFromUpload, ensurePoster, canBackfill, setPosterOwner } from './videoposter.js';
import { specialKind } from './specialpreview.js';

// Heavy CodeMirror editor — only fetched when a text file is actually opened.
// After an update the build's chunk files get new names and the old ones are
// deleted, so a tab still running the previous version can't load e.g. the
// PDF reader any more — it rendered nothing until a manual reload. Reload
// once by ourselves instead (guarded, so a real outage can't loop).
export function lazyReload(load) {
  return lazy(() => load().then((m) => {
    try { sessionStorage.removeItem('nyza.chunkReload'); } catch {}
    return m;
  }, (err) => {
    let again = false;
    try { again = sessionStorage.getItem('nyza.chunkReload') === '1'; sessionStorage.setItem('nyza.chunkReload', '1'); } catch {}
    if (!again) { location.reload(); return new Promise(() => {}); }
    throw err;
  }));
}
const CodeEditor = lazyReload(() => import('./editor.jsx'));
export const PdfViewer = lazyReload(() => import('./pdfviewer.jsx'));

// Track viewport for mobile-responsive chrome.
// Enter/Space on a role="button" element that can't be a real <button> (it holds other buttons, e.g. the ⋯ menu).
function pressKey(e) {
  if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); e.currentTarget.click(); }
}

// A failed list load used to look exactly like "nothing here yet". Say it failed;
// 401/403 stay quiet (feature not granted to this account is not an error to show).
function loadFail(set) {
  return (e) => {
    if (e?.status !== 401 && e?.status !== 403) toast('Konnte nicht geladen werden' + (e?.message ? ': ' + e.message : '') + ' — bitte neu laden', 'error');
    set([]);
  };
}

function useIsMobile() {
  const [m, setM] = useState(() => typeof window !== 'undefined' && window.innerWidth <= 760);
  useEffect(() => {
    const fn = () => setM(window.innerWidth <= 760);
    window.addEventListener('resize', fn);
    return () => window.removeEventListener('resize', fn);
  }, []);
  return m;
}

// True while the window is at least `px` wide (master–detail layouts switch on this).
function useMinWidth(px) {
  const [ok, setOk] = useState(() => typeof window !== 'undefined' && window.innerWidth >= px);
  useEffect(() => { const fn = () => setOk(window.innerWidth >= px); window.addEventListener('resize', fn); return () => window.removeEventListener('resize', fn); }, [px]);
  return ok;
}

// Authenticated media URL — <img>/<video>/<iframe> can't send an Authorization
// header, so the JWT rides along as ?token= (backend Auth::fromRequest accepts
// it as a fallback).
const fileSrc = (id) => API.fileRawUrl(id) + '?token=' + (getToken() || '') + ekParam();
const fileDownload = (id) => API.fileRawUrl(id) + '?token=' + (getToken() || '') + ekParam();

// Textual files the in-app viewer can show (and, for owners, edit).
const TEXT_EXT = ['txt','md','markdown','csv','tsv','log','json','xml','yml','yaml','ini','conf','cfg','env','js','jsx','ts','tsx','css','scss','less','html','htm','sql','py','rb','go','rs','java','c','cpp','h','hpp','sh','bash'];
function isTextFile(f) {
  const m = (f.mime_type || '').toLowerCase();
  if (m.startsWith('text/') || m === 'application/json' || m === 'application/xml') return true;
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  return TEXT_EXT.includes(ext);
}

// Minimal, XSS-safe markdown → HTML. Everything is HTML-escaped first, then a
// safe tag subset is applied; links are restricted to http(s)/mailto/relative.
function mdEscape(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function mdInline(s) {
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => {
    const safe = /^(https?:|mailto:|\/)/i.test(u) ? u : '#';
    return '<a href="' + safe + '" target="_blank" rel="noreferrer">' + t + '</a>';
  });
  return s;
}
function renderMarkdown(md) {
  const lines = String(md).replace(/\r\n/g, '\n').split('\n');
  let html = '', inCode = false, code = [], list = null, para = [];
  const flushP = () => { if (para.length) { html += '<p>' + mdInline(mdEscape(para.join(' '))) + '</p>'; para = []; } };
  const closeL = () => { if (list) { html += '</' + list + '>'; list = null; } };
  for (const raw of lines) {
    if (raw.trim().startsWith('```')) {
      if (inCode) { html += '<pre><code>' + mdEscape(code.join('\n')) + '</code></pre>'; code = []; inCode = false; }
      else { flushP(); closeL(); inCode = true; }
      continue;
    }
    if (inCode) { code.push(raw); continue; }
    const line = raw.trimEnd();
    let m;
    if (line.trim() === '') { flushP(); closeL(); continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flushP(); closeL(); const l = m[1].length; html += '<h' + l + '>' + mdInline(mdEscape(m[2])) + '</h' + l + '>'; continue; }
    if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { flushP(); if (list !== 'ul') { closeL(); html += '<ul>'; list = 'ul'; } html += '<li>' + mdInline(mdEscape(m[1])) + '</li>'; continue; }
    if ((m = line.match(/^\s*\d+\.\s+(.*)$/))) { flushP(); if (list !== 'ol') { closeL(); html += '<ol>'; list = 'ol'; } html += '<li>' + mdInline(mdEscape(m[1])) + '</li>'; continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { flushP(); closeL(); html += '<blockquote>' + mdInline(mdEscape(m[1])) + '</blockquote>'; continue; }
    para.push(line);
  }
  flushP(); closeL();
  if (inCode) html += '<pre><code>' + mdEscape(code.join('\n')) + '</code></pre>';
  return html;
}

// Fetches a text file and shows it in a monospace pane. Editable (owner) →
// adds a Save button wired to onSave(content). Markdown files get a preview
// toggle. Remount per file via key.
function TextPane({ fileId, src, name, editable, onSave }) {
  const [content, setContent] = useState(null);
  const [orig, setOrig] = useState('');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const [hist, setHist] = useState(null); // null=closed, []|[...] = open list
  const [histBusy, setHistBusy] = useState(false);
  const isMd = /\.(md|markdown)$/i.test(name);
  const loadContent = () => fetch(src).then((r) => r.text()).then((t) => { setContent(t); setOrig(t); }).catch(() => { setContent(''); setOrig(''); });
  useEffect(() => {
    let off = false;
    fetch(src).then((r) => r.text()).then((t) => { if (!off) { setContent(t); setOrig(t); } })
      .catch(() => { if (!off) { setContent(''); setOrig(''); } });
    return () => { off = true; };
  }, [src]);
  const openHist = async () => {
    setHist([]); setHistBusy(true);
    try { const d = await API.versions(fileId); setHist(d.versions || []); }
    catch (e) { toast(e.message, 'error'); setHist(null); }
    finally { setHistBusy(false); }
  };
  const restore = async (vid) => {
    if (!await confirmDialog({ title: 'Version wiederherstellen?', message: 'Die aktuelle Fassung wird vorher automatisch im Verlauf gesichert.', confirmLabel: 'Wiederherstellen', icon: Ic.rotate(22) })) return;
    try { await API.restoreVersion(fileId, vid); await loadContent(); setHist(null); toast('Version wiederhergestellt', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  };
  const dirty = content !== null && content !== orig;
  const save = async () => {
    setSaving(true);
    try { await onSave(content); setOrig(content); toast('Gespeichert', 'success'); }
    catch (e) { toast(e.message || 'Speichern fehlgeschlagen', 'error'); }
    finally { setSaving(false); }
  };
  return (
    <Glass style={{ width: '100%', maxWidth: 980, height: '100%', borderRadius: 'var(--r-lg)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
        <span style={{ color: 'var(--fg-3)' }}>{Ic.fileGen(15)}</span>
        <span style={{ flex: 1, fontSize: 12.5, fontFamily: 'var(--font-mono)', color: 'var(--fg-2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}{dirty ? ' •' : ''}</span>
        {isMd && (
          <div style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
            <button onClick={() => setPreview(false)} style={mdTabStyle(!preview)}>Code</button>
            <button onClick={() => setPreview(true)} style={mdTabStyle(preview)}>Vorschau</button>
          </div>
        )}
        {editable && <Btn variant="glass" size="sm" icon={Ic.clock(13)} onClick={openHist}>Verlauf</Btn>}
        {editable && <Btn variant="primary" size="sm" disabled={!dirty || saving} icon={saving ? Ic.loader(13) : Ic.check(13)} onClick={save}>{saving ? 'Speichert…' : 'Speichern'}</Btn>}
      </div>
      {content === null ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--fg-3)' }}>{Ic.loader(22)}</div>
      ) : (isMd && preview) ? (
        <div className="nyza-md" style={{ flex: 1, overflow: 'auto', padding: '20px 26px' }}
          dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }}/>
      ) : (
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <Suspense fallback={<div style={{ padding: 18, color: 'var(--fg-3)' }}>{Ic.loader(20)}</div>}>
            <CodeEditor value={content} name={name} editable={editable} onChange={(v) => setContent(v)}/>
          </Suspense>
        </div>
      )}
      {hist !== null && (
        <div className="nyza-modal-backdrop" onClick={() => setHist(null)} style={{ zIndex: 210 }}>
          <Glass style={{ width: '100%', maxWidth: 440, borderRadius: 'var(--r-xl)', overflow: 'hidden', display: 'flex', flexDirection: 'column', maxHeight: '70vh' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
              <span style={{ color: 'var(--accent)' }}>{Ic.clock(18)}</span>
              <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Versionsverlauf</h2>
              <IconBtn size={30} onClick={() => setHist(null)}>{Ic.close(16)}</IconBtn>
            </div>
            <div style={{ overflowY: 'auto', padding: 10 }}>
              {histBusy ? (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(20)}</div>
              ) : hist.length === 0 ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Noch keine früheren Versionen.<br/>Sie entstehen automatisch beim Speichern.</div>
              ) : hist.map((v, i) => (
                <div key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', marginBottom: 6 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 500 }}>{i === 0 ? 'Letzte Version' : 'Version'} · {humanSize(v.size)}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{timeAgo(v.created_at)}</div>
                  </div>
                  <Btn variant="glass" size="sm" icon={Ic.rotate(13)} onClick={() => restore(v.id)}>Wiederherstellen</Btn>
                </div>
              ))}
            </div>
          </Glass>
        </div>
      )}
    </Glass>
  );
}
function mdTabStyle(active) {
  return {
    height: 26, padding: '0 12px', borderRadius: 999, border: 'none', cursor: 'pointer',
    fontFamily: 'inherit', fontSize: 12, fontWeight: 540,
    background: active ? 'var(--accent-grad)' : 'transparent',
    color: active ? '#fff' : 'var(--fg-2)',
  };
}

// ───── MediaViewer — fullscreen modal for images / videos / PDFs / files ───
// Gallery-capable: pass items[] + startIndex + srcFor()/downloadFor() to enable
// ←/→ keys, on-screen arrows and touch-swipe between files. Single-file mode
// (file + src + downloadHref) still works.
const LABEL_DEFS = [['green', '#22c55e', 'Freigegeben', '1'], ['yellow', '#eab308', 'Auswahl', '2'], ['red', '#ef4444', 'Überarbeiten', '3']];
// Header buttons of the (always dark) media viewer.
const viewerBtn = (active, wide) => ({
  height: 36, minWidth: 36, padding: wide ? '0 12px' : 0, gap: 6, borderRadius: 'var(--r-sm)', flexShrink: 0,
  background: active ? 'var(--accent-grad)' : 'rgba(255,255,255,0.1)', border: 'none', cursor: 'pointer',
  color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 540,
});

export function MediaViewer({ file, src, downloadHref, items, startIndex = 0, srcFor, downloadFor, onSaveText, comments, info = true, metaFor, onLabel, favorite, onClose }) {
  const isMobile = useIsMobile();
  const gallery = Array.isArray(items) && items.length > 0;
  const [idx, setIdx] = useState(startIndex);
  const cur = gallery ? items[idx] : file;
  // RAW / PSD / HEIC: the browser can't show the original, so the viewer shows the stored preview (download stays the original).
  const curSrc = specialKind(cur.name) && cur.id && Number(cur.has_poster) && getToken() ? API.thumbUrl(cur.id) + '&p=1' : gallery ? srcFor(cur) : src;
  const curDl = gallery ? (downloadFor ? downloadFor(cur) : null) : downloadHref;
  const touch = useRef(null);
  const textual = isTextFile(cur);
  const [showComments, setShowComments] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [dims, setDims] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panRef = useRef(null);
  useEffect(() => { setDims(null); setZoom(1); setPan({ x: 0, y: 0 }); }, [cur && cur.id]);
  const zoomBy = (d) => setZoom((z) => { const n = Math.min(6, Math.max(1, Math.round((z + d) * 10) / 10)); if (n === 1) setPan({ x: 0, y: 0 }); return n; });
  const onImgPointerDown = (e) => { if (zoom <= 1) return; e.preventDefault(); panRef.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }; e.currentTarget.setPointerCapture?.(e.pointerId); };
  const onImgPointerMove = (e) => { if (!panRef.current) return; setPan({ x: panRef.current.px + (e.clientX - panRef.current.x), y: panRef.current.py + (e.clientY - panRef.current.y) }); };
  const onImgPointerUp = () => { panRef.current = null; };

  const go = useCallback((d) => {
    if (!gallery) return;
    setIdx((i) => (i + d + items.length) % items.length);
  }, [gallery, items]);

  const setLabel = useCallback((lbl) => { if (onLabel) onLabel(cur, cur.label === lbl ? null : lbl); }, [onLabel, cur]);

  useEffect(() => {
    const onKey = (e) => {
      const t = document.activeElement;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
      if (e.key === 'Escape') { onClose(); return; }
      if (typing) return; // don't hijack keys while writing a comment etc.
      if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (onLabel && (e.key === '1' || e.key === '2' || e.key === '3')) setLabel(LABEL_DEFS[Number(e.key) - 1][0]);
      else if (onLabel && e.key === '0') onLabel(cur, null);
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose, go, onLabel, setLabel, cur]);

  const kind = cur.kind || 'doc';
  // Recognise audio by kind OR extension, so files uploaded before the audio
  // kind existed (stored as 'doc') still get a player.
  const isAudio = kind === 'audio' || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)$/i.test(cur.name || '');
  const stop = (e) => e.stopPropagation();
  const onTouchStart = (e) => { if (zoom > 1) { touch.current = null; return; } touch.current = e.touches[0].clientX; };
  const onTouchEnd = (e) => {
    if (touch.current == null) return;
    const dx = e.changedTouches[0].clientX - touch.current;
    if (Math.abs(dx) > 50) go(dx < 0 ? -1 : 1);
    touch.current = null;
  };

  return (
    <div role="dialog" aria-modal="true" aria-label={cur.name} onClick={onClose} style={{
      position: 'fixed', inset: 0, zIndex: 200,
      background: 'rgba(0,0,0,0.85)', backdropFilter: 'blur(20px)',
      WebkitBackdropFilter: 'blur(20px)',
      display: 'flex', flexDirection: 'column',
      animation: 'fadeIn 0.2s ease',
    }}>
      <div onClick={stop} style={{
        minHeight: 60, padding: isMobile ? '10px 12px' : '0 24px', display: 'flex', flexWrap: 'wrap', alignItems: 'center',
        gap: isMobile ? 8 : 16, rowGap: 8, color: '#fff', flexShrink: 0,
      }}>
        <div style={{ flex: isMobile ? '1 1 100%' : 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{cur.name}</div>
          <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.55)' }}>
            {humanSize(cur.size)}{cur.mime_type ? ' · ' + cur.mime_type : ''}{gallery && items.length > 1 ? ' · ' + (idx + 1) + ' / ' + items.length : ''}
          </div>
        </div>
        {onLabel && (
          <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 4 : 6, padding: isMobile ? 3 : 4, borderRadius: 999, background: 'rgba(255,255,255,0.08)' }}>
            {LABEL_DEFS.map(([lbl, col, nm, key]) => (
              <button key={lbl} type="button" onClick={() => setLabel(lbl)} title={nm + ' (' + key + ')'}
                style={{ width: isMobile ? 18 : 24, height: isMobile ? 18 : 24, borderRadius: '50%', border: (isMobile ? '1.5px' : '2px') + ' solid ' + (cur.label === lbl ? '#fff' : 'rgba(255,255,255,0.35)'), background: col, cursor: 'pointer', padding: 0, flexShrink: 0 }}/>
            ))}
          </div>
        )}
        {/* Actions: own group pushed right (on phones it wraps under the
            name), styled for the always-dark viewer — not the theme's glass
            buttons, whose text turns dark in light mode. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
          {favorite && (
            <button onClick={() => favorite.toggle(cur)} title="Zur Auswahl" style={{ ...viewerBtn(favorite.on(cur), !isMobile), color: favorite.on(cur) ? '#ff4d6d' : '#fff' }}>
              {Ic.heart(15, favorite.on(cur))}{!isMobile && <span style={{ color: '#fff' }}>{favorite.on(cur) ? 'Ausgewählt' : 'Auswählen'}</span>}
            </button>
          )}
          {comments && (
            <button onClick={() => setShowComments((s) => !s)} title="Kommentare" style={viewerBtn(showComments, !isMobile)}>
              {Ic.comment(15)}{!isMobile && <span>Kommentare</span>}
            </button>
          )}
          {info && (
            <button onClick={() => setShowInfo((s) => !s)} title="Infos" style={{ ...viewerBtn(showInfo, false), fontWeight: 700, fontFamily: 'var(--font-display)' }}>i</button>
          )}
          {curDl && (
            <a href={curDl} download={cur.name} title="Download" style={{ ...viewerBtn(false, !isMobile), textDecoration: 'none' }}>
              {Ic.download(15)}{!isMobile && <span>Download</span>}
            </a>
          )}
          <button onClick={onClose} title="Schließen (Esc)" style={viewerBtn(false, false)}>{Ic.close(18)}</button>
        </div>
      </div>

      <div onClick={stop} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} style={{
        flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24, minHeight: 0, position: 'relative',
      }}>
        {gallery && items.length > 1 && (
          <button onClick={() => go(-1)} title="Zurück (←)" style={navArrow('left')}>{Ic.chevronL ? Ic.chevronL(22) : '‹'}</button>
        )}
        {kind === 'video' && (
          <video key={cur.id} controls autoPlay src={curSrc} onClick={stop} style={{
            maxWidth: '100%', maxHeight: '100%', borderRadius: 'var(--r-lg)',
            boxShadow: '0 30px 80px rgba(0,0,0,0.6)', background: '#000',
          }}>
            Dein Browser unterstützt das Format nicht. <a href={curDl}>Download</a>
          </video>
        )}
        {kind === 'image' && (
          <>
            <img key={cur.id} src={curSrc} alt={cur.name}
              onClick={(e) => { e.stopPropagation(); if (zoom === 1) zoomBy(1); }}
              onDoubleClick={(e) => { e.stopPropagation(); zoom > 1 ? (setZoom(1), setPan({ x: 0, y: 0 })) : zoomBy(1.5); }}
              onWheel={(e) => { e.stopPropagation(); zoomBy(e.deltaY < 0 ? 0.3 : -0.3); }}
              onPointerDown={onImgPointerDown} onPointerMove={onImgPointerMove} onPointerUp={onImgPointerUp} onPointerCancel={onImgPointerUp}
              onLoad={(e) => setDims({ w: e.target.naturalWidth, h: e.target.naturalHeight })} style={{
              maxWidth: '100%', maxHeight: '100%', borderRadius: 'var(--r-md)',
              boxShadow: '0 30px 80px rgba(0,0,0,0.6)', objectFit: 'contain',
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transition: panRef.current ? 'none' : 'transform .15s ease',
              cursor: zoom > 1 ? (panRef.current ? 'grabbing' : 'grab') : 'zoom-in', touchAction: 'none',
            }}/>
            <div onClick={stop} style={{ position: 'absolute', bottom: 18, left: '50%', transform: 'translateX(-50%)', display: 'flex', alignItems: 'center', gap: 4, padding: 4, borderRadius: 999, background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(10px)', zIndex: 3 }}>
              <IconBtn size={34} title="Verkleinern" onClick={() => zoomBy(-0.5)} style={{ color: '#fff' }}>{Ic.minus ? Ic.minus(18) : '−'}</IconBtn>
              <span onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }} title="Zurücksetzen" style={{ color: '#fff', fontSize: 12, minWidth: 44, textAlign: 'center', cursor: 'pointer', fontVariantNumeric: 'tabular-nums' }}>{Math.round(zoom * 100)}%</span>
              <IconBtn size={34} title="Vergrößern" onClick={() => zoomBy(0.5)} style={{ color: '#fff' }}>{Ic.plus(18)}</IconBtn>
            </div>
          </>
        )}
        {kind === 'pdf' && (
          // Touches stay inside the PDF (scroll / pinch / pan) instead of
          // reaching the swipe-to-next-file handler on the stage.
          <div onClick={stop} onTouchStart={stop} onTouchEnd={stop} style={{ width: '100%', height: '100%', maxWidth: 1100, display: 'flex' }}>
            <Suspense fallback={<div style={{ margin: 'auto', color: '#fff' }}>{Ic.loader(24)}</div>}>
              <PdfViewer key={cur.id} src={curSrc} name={cur.name} style={{ flex: 1 }}/>
            </Suspense>
          </div>
        )}
        {isAudio && kind !== 'video' && (
          <Glass onClick={stop} style={{ width: '100%', maxWidth: 460, padding: '34px 36px', borderRadius: 'var(--r-xl)', textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}>
              <div style={{ width: 96, height: 96, borderRadius: 'var(--r-lg)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 12px 40px -8px var(--accent-glow)' }}>{Ic.fileAudio(44)}</div>
            </div>
            <div style={{ fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, marginBottom: 16, wordBreak: 'break-word' }}>{cur.name}</div>
            <audio key={cur.id} controls autoPlay src={curSrc} style={{ width: '100%' }}>
              Dein Browser unterstützt das Format nicht.
            </audio>
          </Glass>
        )}
        {textual && (
          <TextPane key={cur.id} fileId={cur.id} src={curSrc} name={cur.name}
            editable={!!onSaveText} onSave={(content) => onSaveText(cur, content)}/>
        )}
        {!textual && !isAudio && kind !== 'video' && kind !== 'image' && kind !== 'pdf' && (
          <Glass style={{ padding: '40px 48px', borderRadius: 'var(--r-xl)', textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}>
              <FileIcon kind={kind} size={42} tint={cur.hue || 280}/>
            </div>
            <div style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
              Vorschau nicht verfügbar
            </div>
            <div style={{ fontSize: 13, color: 'var(--fg-3)', marginBottom: 20 }}>
              Dieser Dateityp kann nicht direkt im Browser angezeigt werden.
            </div>
            {curDl && (
              <a href={curDl} download={cur.name} style={{ textDecoration: 'none' }}>
                <Btn variant="primary" size="md" icon={Ic.download(15)}>Herunterladen</Btn>
              </a>
            )}
          </Glass>
        )}
        {gallery && items.length > 1 && (
          <button onClick={() => go(1)} title="Weiter (→)" style={navArrow('right')}>{Ic.chevronR(22)}</button>
        )}
      </div>

      {comments && showComments && (
        <CommentsPanel key={cur.id} file={cur} cfg={comments} onClose={() => setShowComments(false)}/>
      )}
      {info && showInfo && (
        <InfoPanel file={cur} dims={dims} metaFor={metaFor} onClose={() => setShowInfo(false)}/>
      )}
    </div>
  );
}

// File metadata window (floating card, right) shown inside the MediaViewer.
function InfoPanel({ file, dims, metaFor, onClose }) {
  const [meta, setMeta] = useState(null);
  useEffect(() => {
    setMeta(null);
    if (metaFor) Promise.resolve(metaFor(file)).then((d) => setMeta(d?.meta || d || {})).catch(() => setMeta({}));
  }, [file && file.id]);
  const fmt = (s) => { if (!s) return null; const d = new Date(String(s).replace(' ', 'T')); return isNaN(d) ? s : d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const ext = (file.name || '').includes('.') ? file.name.split('.').pop().toUpperCase() : '—';
  const dimStr = (meta && meta.width) ? (meta.width + ' × ' + meta.height + ' px') : (dims ? dims.w + ' × ' + dims.h + ' px' : null);
  const rows = [
    ['Name', file.name],
    ['Typ', file.mime_type || ext],
    ['Größe', humanSize(file.size || 0)],
    dimStr ? ['Abmessungen', dimStr] : null,
    file.taken_at ? ['Aufgenommen', fmt(file.taken_at)] : null,
    ['Hochgeladen', fmt(file.created_at)],
    file.uploader_name ? ['Von', file.uploader_name] : null,
  ].filter(Boolean);
  const exif = meta ? [
    meta.camera ? ['Kamera', meta.camera] : null,
    meta.lens ? ['Objektiv', meta.lens] : null,
    meta.aperture ? ['Blende', meta.aperture] : null,
    meta.exposure ? ['Belichtung', meta.exposure] : null,
    meta.iso ? ['ISO', meta.iso] : null,
    meta.focal ? ['Brennweite', meta.focal] : null,
  ].filter(Boolean) : [];
  const Row = ([k, v]) => (
    <div key={k} style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
      <div style={{ fontSize: 11, color: 'var(--fg-3)', marginBottom: 2 }}>{k}</div>
      <div style={{ fontSize: 13.5, color: 'var(--fg)', wordBreak: 'break-word' }}>{v}</div>
    </div>
  );
  return (
    <div onClick={(e) => e.stopPropagation()} style={{
      position: 'absolute', top: 72, right: 16, bottom: 16, width: 320, maxWidth: 'calc(100vw - 32px)', zIndex: 6,
      background: 'var(--surface)', border: '1px solid var(--border-hi)', borderRadius: 'var(--r-xl)',
      boxShadow: '0 24px 70px rgba(0,0,0,0.5)', overflow: 'hidden',
      backdropFilter: 'blur(30px) saturate(180%)', WebkitBackdropFilter: 'blur(30px) saturate(180%)',
      display: 'flex', flexDirection: 'column', animation: 'slideUp 0.2s ease',
    }}>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ color: 'var(--accent)', fontWeight: 700, fontFamily: 'var(--font-display)' }}>i</span>
        <span style={{ flex: 1, fontWeight: 600, fontSize: 14, color: 'var(--fg)' }}>Informationen</span>
        <IconBtn size={28} title="Schließen" onClick={onClose}>{Ic.close(15)}</IconBtn>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: '4px 16px 16px' }}>
        {rows.map(Row)}
        {exif.length > 0 && (
          <>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: 'var(--fg-3)', margin: '16px 0 4px' }}>Aufnahme</div>
            {exif.map(Row)}
          </>
        )}
      </div>
    </div>
  );
}

// ───── @-mentions ──────────────────────────────────────────────────────────
const _mentionCache = { users: null, p: null };
function useMentionables() {
  const [users, setUsers] = useState(_mentionCache.users || []);
  useEffect(() => {
    if (_mentionCache.users) { setUsers(_mentionCache.users); return; }
    if (!_mentionCache.p) _mentionCache.p = API.mentionable().then((d) => (_mentionCache.users = d.users || [])).catch(() => (_mentionCache.users = []));
    let off = false; _mentionCache.p.then((u) => { if (!off) setUsers(u); });
    return () => { off = true; };
  }, []);
  return users;
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function renderMentions(body, users) {
  const names = (users || []).map((u) => u.name).filter(Boolean).sort((a, b) => b.length - a.length).map(escRe);
  if (!names.length) return body;
  const re = new RegExp('@(' + names.join('|') + ')', 'g');
  const out = []; let last = 0; let m; let i = 0;
  while ((m = re.exec(body)) !== null) {
    if (m.index > last) out.push(body.slice(last, m.index));
    out.push(<span key={'m' + (i++)} style={{ color: 'var(--accent)', fontWeight: 600 }}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  if (last < body.length) out.push(body.slice(last));
  return out;
}

// Textarea with an @-autocomplete dropdown over mentionable users.
function MentionTextarea({ value, onChange, users, placeholder, rows = 2, style }) {
  const ref = useRef(null);
  const [menu, setMenu] = useState(null); // { query, start }
  const handle = (e) => {
    const v = e.target.value; onChange(v);
    const caret = e.target.selectionStart;
    const m = v.slice(0, caret).match(/@([\p{L}0-9._-]*)$/u);
    setMenu(m ? { query: m[1].toLowerCase(), start: caret - m[0].length } : null);
  };
  const pick = (u) => {
    const caret = ref.current.selectionStart;
    const before = value.slice(0, menu.start);
    const insert = '@' + u.name + ' ';
    const nv = before + insert + value.slice(caret);
    onChange(nv); setMenu(null);
    requestAnimationFrame(() => { if (ref.current) { const p = (before + insert).length; ref.current.focus(); ref.current.setSelectionRange(p, p); } });
  };
  const matches = menu ? (users || []).filter((u) => u.name.toLowerCase().includes(menu.query) || (u.email || '').toLowerCase().includes(menu.query)).slice(0, 6) : [];
  return (
    <div style={{ position: 'relative' }}>
      <textarea ref={ref} value={value} onChange={handle} onBlur={() => setTimeout(() => setMenu(null), 150)} placeholder={placeholder} rows={rows}
        style={style || { width: '100%', padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', resize: 'vertical', fontFamily: 'inherit', boxSizing: 'border-box' }}/>
      {menu && matches.length > 0 && (
        <div style={{ position: 'absolute', bottom: '100%', left: 0, marginBottom: 4, minWidth: 200, maxWidth: '100%', background: 'var(--surface)', border: '1px solid var(--border-hi)', borderRadius: 'var(--r-sm)', boxShadow: '0 8px 28px rgba(0,0,0,0.25)', zIndex: 20, overflow: 'hidden' }}>
          {matches.map((u) => (
            <div key={u.id} onMouseDown={(e) => { e.preventDefault(); pick(u); }}
              style={{ padding: '8px 12px', cursor: 'pointer', fontSize: 13, display: 'flex', alignItems: 'center', gap: 6 }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-hi)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}>
              <span style={{ color: 'var(--accent)' }}>@</span>
              <span style={{ fontWeight: 600 }}>{u.name}</span>
              {u.email && <span style={{ color: 'var(--fg-3)', fontSize: 11 }}>{u.email}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
const mentionIdsIn = (body, users) => (users || []).filter((u) => u.name && body.includes('@' + u.name)).map((u) => u.id);

// Comments drawer (right side) used inside the MediaViewer. cfg provides
// load/add (+ optional remove), askName (guest) and a default name.
function CommentsPanel({ file, cfg, onClose }) {
  const [items, setItems] = useState(null);
  const [body, setBody] = useState('');
  // Guests (askName) type their name once per browser session — persisted so it
  // survives switching images (this panel remounts per file) without retyping.
  const [name, setName] = useState(() => cfg.defaultName || (cfg.askName ? (sessionStorage.getItem('nyza.guestName') || '') : ''));
  const setNamePersist = (v) => { setName(v); if (cfg.askName) { try { sessionStorage.setItem('nyza.guestName', v); } catch {} } };
  const [busy, setBusy] = useState(false);
  const canMention = !cfg.askName;
  const users = useMentionables();
  useEffect(() => {
    let off = false;
    cfg.load(file).then((c) => { if (!off) setItems(c || []); }).catch(() => { if (!off) setItems([]); });
    return () => { off = true; };
  }, [file.id]);
  const send = async (e) => {
    e.preventDefault();
    if (!body.trim()) return;
    if (cfg.askName && !name.trim()) { toast('Bitte Namen eingeben', 'error'); return; }
    setBusy(true);
    try { const c = await cfg.add(file, { body: body.trim(), author_name: name.trim(), mentions: canMention ? mentionIdsIn(body, users) : [] }); setItems(c || []); setBody(''); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async (cid) => {
    try { const c = await cfg.remove(file, cid); setItems(c || []); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div onClick={(e) => e.stopPropagation()} className="nyza-comments" style={{
      position: 'absolute', top: 60, right: 0, bottom: 0, width: 340, maxWidth: '90vw', zIndex: 5,
      background: 'var(--surface)', borderLeft: '1px solid var(--border-hi)',
      backdropFilter: 'blur(30px) saturate(180%)', WebkitBackdropFilter: 'blur(30px) saturate(180%)',
      display: 'flex', flexDirection: 'column', animation: 'slideUp 0.2s ease',
    }}>
      <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <span style={{ color: 'var(--accent)' }}>{Ic.comment(16)}</span>
        <span style={{ flex: 1, fontWeight: 600, fontSize: 14, color: 'var(--fg)' }}>Kommentare{items ? ' · ' + items.length : ''}</span>
        <IconBtn size={28} title="Schließen" onClick={onClose}>{Ic.close(15)}</IconBtn>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
        {items === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>
          : items.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', padding: 20 }}>Noch keine Kommentare.</div>
          : items.map((c) => (
            <div key={c.id} style={{ background: 'var(--surface-hi)', borderRadius: 'var(--r-sm)', padding: '10px 12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: c.source === 'owner' ? 'var(--accent)' : 'var(--fg)' }}>{c.author_name}</span>
                {c.source === 'owner' && <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 4, background: 'var(--accent-grad)', color: '#fff' }}>OWNER</span>}
                <span style={{ flex: 1 }}/>
                <span style={{ fontSize: 10.5, color: 'var(--fg-4)' }}>{timeAgo(c.created_at)}</span>
                {cfg.remove && <span onClick={() => remove(c.id)} style={{ cursor: 'pointer', color: 'var(--fg-4)' }} title="Löschen">{Ic.trash(12)}</span>}
              </div>
              <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{canMention ? renderMentions(c.body, users) : c.body}</div>
            </div>
          ))}
      </div>
      <form onSubmit={send} style={{ padding: 12, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
        {cfg.askName && (
          <input value={name} onChange={(e) => setNamePersist(e.target.value)} aria-label="Dein Name" placeholder="Dein Name"
            style={{ height: 36, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)' }}/>
        )}
        {canMention
          ? <MentionTextarea value={body} onChange={setBody} users={users} placeholder="Kommentar… @ erwähnt Mitglieder"/>
          : <textarea value={body} onChange={(e) => setBody(e.target.value)} aria-label="Kommentar schreiben" placeholder="Kommentar schreiben…" rows={2}
              style={{ padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', resize: 'vertical', fontFamily: 'inherit' }}/>}
        <Btn variant="primary" size="sm" full type="submit" disabled={busy || !body.trim()} icon={busy ? Ic.loader(13) : Ic.comment(13)}>Senden</Btn>
      </form>
    </div>
  );
}

function navArrow(side) {
  return {
    position: 'absolute', top: '50%', [side]: 16, transform: 'translateY(-50%)',
    width: 48, height: 48, borderRadius: '50%', border: 'none', cursor: 'pointer',
    background: 'rgba(255,255,255,0.12)', color: '#fff', zIndex: 2,
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    backdropFilter: 'blur(8px)',
  };
}

// ───── Auth screen — login only (single-user model) ────────────────────────
export function AuthScreen({ onAuth }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState(null); // 2FA pending token
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [forgot, setForgot] = useState(null); // null | 'ask' | 'sent'

  const sendForgot = async (e) => {
    e.preventDefault();
    setBusy(true);
    try { await API.forgotPassword(email.trim()); setForgot('sent'); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const data = await API.login({ email, password });
      if (data.requires_2fa) { setChallenge(data.challenge); setBusy(false); return; }
      setToken(data.token);
      onAuth(data.user);
    } catch (err) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };

  const passkeyLogin = async () => {
    setBusy(true);
    try {
      const o = await API.passkeyLoginOptions();
      const c = await navigator.credentials.get({ publicKey: { challenge: unb64u(o.challenge), rpId: o.rpId, userVerification: 'preferred', timeout: 60000 } });
      const r = c.response;
      const data = await API.passkeyLogin({ challenge_id: o.challenge_id, credential: { id: c.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature) } });
      setToken(data.token);
      onAuth(data.user);
    } catch (err) {
      if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') toast(err.message, 'error'); // cancelled at the prompt: nothing to say
      setBusy(false);
    }
  };

  const submit2fa = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const data = await API.twoFactorLogin(challenge, code);
      setToken(data.token);
      onAuth(data.user);
    } catch (err) {
      toast(err.message, 'error');
      setBusy(false);
    }
  };

  return (
    <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 36 }}>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 28 }}>
          <BrandMark size={20}/>
        </div>
        {forgot ? (
          <>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 26, fontWeight: 600, letterSpacing: -0.6, margin: 0, textAlign: 'center' }}>Passwort vergessen</h1>
            {forgot === 'sent' ? (
              <p style={{ fontSize: 14, color: 'var(--fg-2)', textAlign: 'center', marginTop: 14, lineHeight: 1.55 }}>
                Wenn es ein Konto mit <b>{email}</b> gibt, ist jetzt eine Mail mit einem Link unterwegs. Er gilt 1 Stunde. Schau auch im Spam-Ordner nach.
              </p>
            ) : (
              <form onSubmit={sendForgot} style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 22 }}>
                <p style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', margin: 0 }}>Gib deine E-Mail ein, wir schicken dir einen Link zum Festlegen eines neuen Passworts.</p>
                <FieldInput label="E-Mail" type="email" value={email} onChange={setEmail} placeholder="du@beispiel.de"/>
                <Btn variant="primary" size="lg" full type="submit" disabled={busy || !email.includes('@')} icon={busy ? Ic.loader(16) : Ic.mail(16)}>Link schicken</Btn>
              </form>
            )}
            <Btn variant="ghost" size="md" full type="button" onClick={() => setForgot(null)} style={{ marginTop: 10 }}>Zurück zur Anmeldung</Btn>
          </>
        ) : !challenge ? (
          <>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 28, fontWeight: 600, letterSpacing: -0.8, margin: 0, textAlign: 'center', lineHeight: 1.1 }}>
              Willkommen zurück.
            </h1>
            <p style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', marginTop: 8 }}>
              Melde dich an, um deine Dateien zu sehen.
            </p>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 28 }}>
              <FieldInput label="E-Mail" type="email" value={email} onChange={setEmail} placeholder="du@beispiel.de"/>
              <FieldInput label="Passwort" type="password" value={password} onChange={setPassword}/>
              <Btn variant="primary" size="lg" full type="submit" disabled={busy} icon={busy ? Ic.loader(16) : null}>
                {busy ? 'Bitte warten…' : 'Anmelden'}
              </Btn>
              {passkeysSupported && <Btn variant="glass" size="lg" full type="button" disabled={busy} icon={Ic.shield(16)} onClick={passkeyLogin}>Mit Passkey anmelden</Btn>}
            </form>
            <div style={{ marginTop: 18, textAlign: 'center' }}>
              <button type="button" onClick={() => setForgot('ask')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: 'var(--accent)' }}>Passwort vergessen?</button>
            </div>
          </>
        ) : (
          <>
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}>
              <div style={{ width: 56, height: 56, borderRadius: 'var(--r-lg)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 12px 32px -8px var(--accent-glow)' }}>{Ic.lock(24)}</div>
            </div>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, letterSpacing: -0.6, margin: 0, textAlign: 'center' }}>Bestätigung</h1>
            <p style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', marginTop: 8 }}>{useRecovery ? 'Gib einen deiner Recovery-Codes ein.' : '6-stelliger Code aus deiner Authenticator-App.'}</p>
            <form onSubmit={submit2fa} style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 24 }}>
              {useRecovery
                ? <input autoFocus value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} aria-label="XXXX-XXXX" placeholder="XXXX-XXXX" autoCapitalize="characters"
                    style={{ height: 56, textAlign: 'center', letterSpacing: 4, fontSize: 20, fontFamily: 'var(--font-mono)', padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', color: 'var(--fg)' }}/>
                : <input autoFocus inputMode="numeric" maxLength={6} value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} aria-label="000000" placeholder="000000"
                    style={{ height: 56, textAlign: 'center', letterSpacing: 8, fontSize: 24, fontFamily: 'var(--font-mono)', padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', color: 'var(--fg)' }}/>}
              <Btn variant="primary" size="lg" full type="submit" disabled={busy || (useRecovery ? code.trim().length < 6 : code.length !== 6)} icon={busy ? Ic.loader(16) : null}>
                {busy ? 'Prüfe…' : 'Anmelden'}
              </Btn>
              <Btn variant="ghost" size="md" type="button" onClick={() => { setUseRecovery((v) => !v); setCode(''); }}>{useRecovery ? 'Authenticator-Code verwenden' : 'Authenticator verloren? Recovery-Code'}</Btn>
              <Btn variant="ghost" size="md" type="button" onClick={() => { setChallenge(null); setCode(''); setUseRecovery(false); }}>Zurück</Btn>
            </form>
          </>
        )}
      </Glass>
    </div>
  );
}

// ───── Security modal: 2FA (TOTP) + login history ───────────────────────────
// ───── Account sections (Sicherheit, Laufwerk, Updates) ─────────────────────
// Used both in the account window (sidebar menu) and in the Einstellungen app.
// WebAuthn needs raw bytes, the server speaks base64url.
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), (ch) => ch.charCodeAt(0));
const passkeysSupported = typeof window !== 'undefined' && !!window.PublicKeyCredential && window.isSecureContext;
const deviceName = () => /iPhone/.test(navigator.userAgent) ? 'iPhone' : /iPad/.test(navigator.userAgent) ? 'iPad' : /Mac/.test(navigator.userAgent) ? 'Mac' : /Android/.test(navigator.userAgent) ? 'Android' : /Windows/.test(navigator.userAgent) ? 'Windows-PC' : 'Gerät';

/** Passkeys: sign in with Face ID / Touch ID / a security key instead of password + code. */
function PasskeysCard() {
  const [list, setList] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { API.passkeys().then((d) => setList(d.passkeys || [])).catch(loadFail(setList)); }, []);
  const add = async () => {
    setBusy(true);
    try {
      const o = await API.passkeyRegOptions();
      const c = await navigator.credentials.create({ publicKey: {
        challenge: unb64u(o.challenge), rp: o.rp, user: { id: unb64u(o.user.id), name: o.user.name, displayName: o.user.displayName },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
        attestation: 'none', excludeCredentials: (o.exclude || []).map((id) => ({ type: 'public-key', id: unb64u(id) })), timeout: 60000,
      } });
      const r = c.response;
      if (!r.getPublicKey) throw new Error('Dieser Browser ist zu alt für Passkeys');
      const d = await API.passkeyRegister({ name: deviceName(), challenge_id: o.challenge_id, credential: {
        id: c.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.getAuthenticatorData()), publicKey: b64u(r.getPublicKey()), publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
      } });
      setList(d.passkeys || []);
      toast('Passkey gespeichert: beim nächsten Mal „Mit Passkey anmelden“', 'success');
    } catch (e) {
      if (e.name === 'InvalidStateError') toast('Auf diesem Gerät gibt es schon einen Passkey', 'error');
      else if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast(e.message, 'error');
    } finally { setBusy(false); }
  };
  const del = async (p) => {
    if (!await confirmDialog({ title: 'Passkey löschen?', message: '„' + p.name + '“ kann sich danach nicht mehr ohne Passwort anmelden. Lösche ihn auch in den Passwörtern des Geräts.', confirmLabel: 'Löschen', danger: true })) return;
    try { const d = await API.deletePasskey(p.id); setList(d.passkeys || []); } catch (e) { toast(e.message, 'error'); }
  };
  const when = (v) => v ? new Date(v.replace(' ', 'T') + 'Z').toLocaleString('de-AT', { dateStyle: 'short', timeStyle: 'short' }) : 'noch nie';
  return (
    <SettingsCard title="Passkeys" desc="Anmelden mit Face ID, Touch ID oder Windows Hello statt Passwort und Code. Der Passkey bleibt auf deinem Gerät bzw. im iCloud-Schlüsselbund.">
      {!passkeysSupported ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Dieser Browser oder diese Adresse unterstützt keine Passkeys (nur über https).</div> : <>
        {list && list.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
            {list.map((p) => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>{Ic.shield(15)}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 540 }}>{p.name}</div>
                  <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Zuletzt benutzt: {when(p.last_used_at)}</div>
                </div>
                <IconBtn size={30} title="Löschen" onClick={() => del(p)}>{Ic.trash(14)}</IconBtn>
              </div>
            ))}
          </div>
        )}
        <Btn variant="primary" size="sm" icon={busy ? Ic.loader(13) : Ic.plus(13)} disabled={busy} onClick={add}>Passkey für dieses Gerät anlegen</Btn>
      </>}
    </SettingsCard>
  );
}

function SecuritySection({ user, onChanged, onChangePassword }) {
  const [enabled, setEnabled] = useState(!!user.twofa);
  const [setup, setSetup] = useState(null); // { secret, uri, qr }
  const [code, setCode] = useState('');
  const [disablePw, setDisablePw] = useState('');
  const [busy, setBusy] = useState(false);
  const [logins, setLogins] = useState(null);
  const [recoveryCodes, setRecoveryCodes] = useState(null);

  useEffect(() => { API.loginHistory().then((d) => setLogins(d.logins || [])).catch(loadFail(setLogins)); }, []);

  const startSetup = async () => {
    setBusy(true);
    try {
      const d = await API.twoFactorSetup();
      const qr = await QRCode.toDataURL(d.uri, { margin: 1, width: 220 });
      setSetup({ secret: d.secret, uri: d.uri, qr });
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const enable = async () => {
    setBusy(true);
    try { const d = await API.twoFactorEnable(code); setEnabled(true); setSetup(null); setCode(''); if (d.recovery_codes) setRecoveryCodes(d.recovery_codes); toast('2FA aktiviert', 'success'); onChanged && onChanged(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const regenCodes = async () => {
    setBusy(true);
    try { const d = await API.twoFactorRecoveryCodes(); setRecoveryCodes(d.recovery_codes || []); toast('Neue Recovery-Codes erstellt', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const disable = async () => {
    setBusy(true);
    try { await API.twoFactorDisable(disablePw, code); setEnabled(false); setCode(''); setDisablePw(''); toast('2FA deaktiviert', 'success'); onChanged && onChanged(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const inp = { height: 40, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', color: 'var(--fg)', fontFamily: 'inherit' };

  return (
    <>
      <SectionHead title="Sicherheit" desc="Passwort, Zwei-Faktor-Anmeldung und wer sich wann angemeldet hat."/>
      <PasskeysCard/>
      <SettingsCard title="Zwei-Faktor-Authentifizierung" desc="Zusätzlich zum Passwort ein Code aus einer Authenticator-App (Google Authenticator, Authy, 1Password …)."
        right={<StatusPill on={enabled} onLabel="Aktiv" offLabel="Aus"/>}>
        {!enabled && !setup && (
          <Btn variant="primary" size="md" disabled={busy} icon={busy ? Ic.loader(15) : Ic.shield(15)} onClick={startSetup}>2FA einrichten</Btn>
        )}
        {!enabled && setup && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <p style={{ fontSize: 13, color: 'var(--fg-3)', margin: 0 }}>1. QR-Code in der App scannen. 2. Den 6-stelligen Code eingeben.</p>
            <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
              <img src={setup.qr} alt="QR" style={{ width: 160, height: 160, borderRadius: 'var(--r-sm)', background: '#fff', padding: 6 }}/>
              <div style={{ flex: 1, minWidth: 180 }}>
                <div style={{ fontSize: 11, color: 'var(--fg-3)', marginBottom: 4 }}>Oder manuell eintippen:</div>
                <code style={{ fontSize: 12, wordBreak: 'break-all', background: 'var(--surface-hi)', padding: '6px 8px', borderRadius: 6, display: 'block' }}>{setup.secret}</code>
              </div>
            </div>
            <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} aria-label="000000" placeholder="000000"
              style={{ ...inp, height: 48, textAlign: 'center', letterSpacing: 6, fontSize: 20, fontFamily: 'var(--font-mono)' }}/>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Btn variant="ghost" onClick={() => { setSetup(null); setCode(''); }}>Abbrechen</Btn>
              <Btn variant="primary" disabled={busy || code.length !== 6} onClick={enable} icon={busy ? Ic.loader(15) : null}>Aktivieren</Btn>
            </div>
          </div>
        )}
        {enabled && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p style={{ fontSize: 12.5, color: 'var(--fg-3)', margin: 0 }}>Zum Deaktivieren Passwort und aktuellen Code eingeben.</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input type="password" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} aria-label="Aktuelles Passwort" placeholder="Aktuelles Passwort" style={{ ...inp, flex: '2 1 180px' }}/>
              <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} aria-label="Code" placeholder="Code" style={{ ...inp, flex: '1 1 100px', fontFamily: 'var(--font-mono)' }}/>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <Btn variant="glass" size="sm" disabled={busy} icon={Ic.rotate(13)} onClick={regenCodes}>Recovery-Codes neu</Btn>
              <Btn variant="danger" size="sm" disabled={busy || code.length !== 6 || !disablePw} onClick={disable}>2FA deaktivieren</Btn>
            </div>
          </div>
        )}
        {recoveryCodes && (
          <div style={{ marginTop: 14, padding: '14px 16px', borderRadius: 'var(--r-md)', background: 'color-mix(in oklab, var(--accent) 8%, transparent)', border: '1px solid color-mix(in oklab, var(--accent) 30%, transparent)' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Recovery-Codes — jetzt sicher speichern!</div>
            <p style={{ fontSize: 12, color: 'var(--fg-3)', margin: '0 0 10px' }}>Falls du deinen Authenticator verlierst, kommst du mit einem dieser Codes rein. Jeder Code funktioniert einmal und wird nur jetzt angezeigt.</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 6, marginBottom: 10 }}>
              {recoveryCodes.map((c) => <code key={c} style={{ fontFamily: 'var(--font-mono)', fontSize: 13, textAlign: 'center', padding: '6px 4px', borderRadius: 6, background: 'var(--surface-hi)' }}>{c}</code>)}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(recoveryCodes.join('\n')); toast('Codes kopiert', 'success'); }}>Kopieren</Btn>
              <Btn variant="primary" size="sm" onClick={() => setRecoveryCodes(null)}>Gespeichert</Btn>
            </div>
          </div>
        )}
      </SettingsCard>

      <SettingsCard title="Passwort" desc="Mindestens 10 Zeichen." right={<Btn variant="glass" size="sm" icon={Ic.lock(13)} onClick={onChangePassword}>Ändern</Btn>}/>

      <DevicesCard/>

      <SettingsCard title="Login-Verlauf" desc="Die letzten Anmeldeversuche an deinem Konto.">
        {logins === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>
          : logins.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Noch keine Einträge.</div>
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflowY: 'auto' }}>
              {logins.map((l, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12.5, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
                  <span style={{ width: 7, height: 7, borderRadius: 4, background: l.ok ? 'var(--success)' : 'var(--danger)', flexShrink: 0 }}/>
                  <span style={{ flex: 1, minWidth: 0, color: 'var(--fg-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.ip || '—'} · {(l.user_agent || '').slice(0, 60)}</span>
                  <span style={{ color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>{timeAgo(l.created_at)}</span>
                </div>
              ))}
            </div>}
      </SettingsCard>
    </>
  );
}

// Browsers/devices that signed in (grouped), with approximate place; "Alle anderen abmelden" invalidates older tokens.
function DevicesCard() {
  const [list, setList] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { API.devices().then((d) => setList(d.devices || [])).catch(loadFail(setList)); }, []);
  const logoutOthers = async () => {
    if (!await confirmDialog({ title: 'Alle anderen Geräte abmelden?', message: 'Überall außer hier musst du dich danach neu anmelden. Homescreen-Apps auf anderen Geräten werden ebenfalls abgemeldet.', confirmLabel: 'Abmelden' })) return;
    setBusy(true);
    try { const d = await API.logoutOthers(); setToken(d.token); toast('Alle anderen Geräte sind abgemeldet', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <SettingsCard title="Geräte" desc="Wo dein Konto angemeldet wurde. Bei einem neuen Gerät bekommst du automatisch eine Mail."
      right={<Btn variant="glass" size="sm" disabled={busy} icon={busy ? Ic.loader(13) : Ic.logout(13)} onClick={logoutOthers}>Alle anderen abmelden</Btn>}>
      {list === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>
        : list.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Noch keine Anmeldungen erfasst.</div>
        : <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {list.map((d, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
                <span style={{ color: d.current ? 'var(--accent)' : 'var(--fg-3)', display: 'inline-flex' }}>{/iPhone|Android|iPad/.test(d.device) ? Ic.phone(17) : Ic.drive(17)}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 560 }}>{d.device}{d.current && <span style={{ marginLeft: 8, fontSize: 10.5, fontWeight: 700, color: 'var(--accent)' }}>DIESES GERÄT</span>}</div>
                  <div style={{ fontSize: 12, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[d.place, d.ip].filter(Boolean).join(' · ')} · zuletzt {timeAgo(d.last_login)} · {d.logins}× angemeldet</div>
                </div>
              </div>
            ))}
          </div>}
    </SettingsCard>
  );
}

function DriveSection() {
  const url = location.origin + (BASE || '') + '/webdav/';
  return (
    <>
      <SectionHead title="Als Laufwerk verbinden" desc="Deine Cloud direkt im Finder oder Windows-Explorer, wie eine Festplatte."/>
      <SettingsCard title="WebDAV-Adresse" desc="Mac: Finder → „Gehe zu“ → „Mit Server verbinden“ (⌘K). Windows: „Netzlaufwerk verbinden“. Anmelden mit deiner E-Mail und einem App-Passwort (unten) oder deinem Passwort.">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <code style={{ flex: '1 1 240px', fontSize: 12.5, wordBreak: 'break-all', background: 'var(--surface-hi)', padding: '10px 12px', borderRadius: 'var(--r-sm)', border: '1px solid var(--border)' }}>{url}</code>
          <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(url); toast('Adresse kopiert', 'success'); }}>Kopieren</Btn>
        </div>
      </SettingsCard>
      <AppPasswordsCard/>
    </>
  );
}

/** One password per device for Finder / Explorer / rclone: your real password stays out of their keychains, revoke one without touching the others. */
function AppPasswordsCard() {
  const [list, setList] = useState(null);
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState(null); // { name, password } — shown once
  const load = () => API.appPasswords().then((d) => setList(d.passwords || [])).catch(loadFail(setList));
  useEffect(() => { load(); }, []);
  const create = async () => {
    try { const d = await API.newAppPassword(name.trim()); setFresh(d); setName(''); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const del = async (p) => {
    if (!await confirmDialog({ title: 'App-Passwort löschen?', message: '„' + p.name + '“ kann sich danach nicht mehr verbinden.', confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteAppPassword(p.id); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const fld = { flex: 1, minWidth: 0, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' };
  const when = (v) => v ? new Date(v.replace(' ', 'T') + 'Z').toLocaleString('de-AT', { dateStyle: 'short', timeStyle: 'short' }) : 'noch nie';
  return (
    <SettingsCard title="App-Passwörter" desc="Für Finder, Explorer oder rclone ein eigenes Passwort pro Gerät statt deines Hauptpassworts. Anmelden mit deiner E-Mail und dem App-Passwort. Geht ein Gerät verloren, löschst du nur dessen Passwort.">
      {fresh && (
        <div style={{ padding: 12, borderRadius: 'var(--r-sm)', border: '1px solid color-mix(in oklab, var(--accent) 50%, transparent)', background: 'color-mix(in oklab, var(--accent) 10%, transparent)', marginBottom: 12 }}>
          <div style={{ fontSize: 12.5, color: 'var(--fg-2)', marginBottom: 6 }}>Passwort für „{fresh.name}“, wird nur jetzt angezeigt:</div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <code style={{ flex: '1 1 200px', fontSize: 16, letterSpacing: 1, fontWeight: 600 }}>{fresh.password}</code>
            <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(fresh.password); toast('Kopiert', 'success'); }}>Kopieren</Btn>
            <Btn variant="glass" size="sm" onClick={() => setFresh(null)}>Fertig</Btn>
          </div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && create()} placeholder="Gerät, z. B. MacBook Finder" aria-label="Name des Geräts" style={fld}/>
        <Btn variant="primary" size="sm" icon={Ic.plus(13)} disabled={!name.trim()} onClick={create}>Erstellen</Btn>
      </div>
      {list === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(16)}</div> : list.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Noch keine App-Passwörter.</div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {list.map((p) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
              <span style={{ color: 'var(--fg-3)', display: 'inline-flex' }}>{Ic.drive(15)}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 540 }}>{p.name}</div>
                <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Zuletzt benutzt: {when(p.last_used_at)}</div>
              </div>
              <IconBtn size={30} title="Löschen" onClick={() => del(p)}>{Ic.trash(14)}</IconBtn>
            </div>
          ))}
        </div>
      )}
    </SettingsCard>
  );
}

// One sender for the whole installation (Hauptadmin): share mails, invoices, reminders all go out via Resend.
function MailSection() {
  const [m, setM] = useState(null);
  const [key, setKey] = useState('');
  const [from, setFrom] = useState('');
  const [fromName, setFromName] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => API.mailSettings().then((d) => { setM(d); setFrom(d.from || ''); setFromName(d.from_name || ''); }).catch(loadFail(() => setM({})));
  useEffect(() => { load(); }, []);
  const save = async () => {
    setBusy(true);
    try { const d = await API.saveMailSettings({ from, from_name: fromName, app_url: location.origin + (BASE || ''), ...(key ? { resend_key: key } : {}) }); setM(d); setKey(''); toast('Gespeichert', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const test = async () => {
    setBusy(true);
    try { const d = await API.testMail(); toast('Testmail an ' + d.to + ' geschickt', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  if (!m) return <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>;
  return (
    <>
      <SectionHead title="Mail-Versand" desc="Alle Mails der Cloud (Freigaben, Rechnungen, Erinnerungen) gehen über diesen Absender raus. Gilt für alle Nutzer."
        right={<StatusPill on={m.active} onLabel="Resend aktiv" offLabel="Nicht eingerichtet"/>}/>
      <SettingsCard title="Resend" desc="API-Key aus resend.com → API Keys. Die Absender-Domain muss dort verifiziert sein.">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>API-Key {m.has_key && <span style={{ color: 'var(--fg-4)', fontWeight: 400 }}>· gespeichert ({m.key_hint}), leer lassen = unverändert</span>}</span>
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value.trim())} placeholder={m.has_key ? '••••••••' : 're_…'} aria-label="Resend API-Key" style={fld}/>
          </label>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ flex: '1 1 220px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Absender-Adresse</span>
              <input type="email" value={from} onChange={(e) => setFrom(e.target.value)} placeholder="cloud@deine-domain.at" aria-label="Absender-Adresse" style={fld}/>
            </label>
            <label style={{ flex: '1 1 180px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Absender-Name</span>
              <input value={fromName} onChange={(e) => setFromName(e.target.value)} placeholder="z. B. Nyza Studio" aria-label="Absender-Name" style={fld}/>
            </label>
          </div>
          {/* The address is taken from this browser on "Speichern"; mails need it for links and logos. */}
          {(() => { const here = location.origin + (BASE || ''); const same = (m.app_url || '') === here; return (
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)', lineHeight: 1.5 }}>
              Cloud-Adresse für Links und Logos in Mails: <b style={{ color: same ? 'var(--fg-2)' : 'var(--danger)' }}>{m.app_url || 'noch nicht gespeichert'}</b>
              {same ? ' · wird beim Speichern automatisch übernommen.' : <> · Einmal auf „Speichern“ drücken, dann wird <b style={{ color: 'var(--fg-2)' }}>{here}</b> übernommen.</>}
            </div>
          ); })()}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {m.has_key && <Btn variant="ghost" size="sm" disabled={busy} onClick={async () => { try { setM(await API.saveMailSettings({ clear_key: true })); } catch (e) { toast(e.message, 'error'); } }}>Key entfernen</Btn>}
            <Btn variant="glass" size="sm" disabled={busy || !m.active} icon={Ic.mail(13)} onClick={test}>Testmail an mich</Btn>
            <Btn variant="primary" size="sm" disabled={busy} icon={busy ? Ic.loader(13) : Ic.check(13)} onClick={save}>Speichern</Btn>
          </div>
        </div>
      </SettingsCard>
    </>
  );
}

// Server-to-server move: create a code here (old server) or pull everything in from another nyza (new, empty server).
function MigrateSection() {
  const [st, setSt] = useState(null);
  const [code, setCode] = useState(null); // freshly created code (shown once)
  const [url, setUrl] = useState('');
  const [inCode, setInCode] = useState('');
  const [job, setJob] = useState(null);
  const [running, setRunning] = useState(false);
  const stopRef = useRef(false);
  const load = () => API.migrateStatus().then((d) => { setSt(d); setJob(d.job); }).catch(loadFail(() => setSt({})));
  useEffect(() => { load(); return () => { stopRef.current = true; }; }, []);
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };

  // localStorage, not sessionStorage: the key must survive a closed tab, it is the only way to resume.
  const stepKey = () => { try { return localStorage.getItem('nyza.migrateStep'); } catch { return null; } };
  const resync = async () => {
    try { const d = await API.migrateResync(stepKey()); setJob(d.job); run(); } catch (e) { toast(e.message, 'error'); }
  };
  const run = async () => {
    setRunning(true); stopRef.current = false;
    const key = stepKey();
    try {
      for (;;) {
        if (stopRef.current) break;
        const d = await API.migrateStep(key);
        setJob(d.job);
        if (d.job.phase === 'done') { toast('Umzug abgeschlossen', 'success'); break; }
      }
    } catch (e) { toast(e.message + ' — mit „Weiter“ geht es an derselben Stelle weiter.', 'error'); }
    finally { setRunning(false); }
  };
  const start = async () => {
    if (!await confirmDialog({ title: 'Alle Daten hierher holen?', message: 'Alles auf diesem Server (Konten, Einstellungen) wird durch die Daten des alten Servers ersetzt. Danach meldest du dich mit deinen Zugangsdaten vom alten Server an.\n\nBitte den alten Server während des Umzugs nicht benutzen — was dort währenddessen hochgeladen wird, holst du am Ende mit „Neue Dateien nachholen“.', confirmLabel: 'Umzug starten', danger: true })) return;
    try {
      const d = await API.migrateStart(url.trim(), inCode.trim());
      try { localStorage.setItem('nyza.migrateStep', d.step_key); } catch {}
      setJob(d.job); run();
    } catch (e) { toast(e.message, 'error'); }
  };
  const pct = (a, b) => (b ? Math.min(100, Math.round((a / b) * 100)) : 100);
  const bar = (label, a, b, text) => (
    <div style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--fg-3)', marginBottom: 5 }}><span>{label}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{text}</span></div>
      <div style={{ height: 8, borderRadius: 4, background: 'var(--surface-hi)', overflow: 'hidden', border: '1px solid var(--border)' }}><div style={{ width: pct(a, b) + '%', height: '100%', background: 'var(--accent-grad)', transition: 'width .3s' }}/></div>
    </div>
  );
  if (!st) return <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>;
  const here = location.origin + (BASE || '');
  return (
    <>
      <SectionHead title="Umzug auf einen anderen Server" desc="Datenbank und alle Dateien von einem nyza auf einen anderen übertragen — ohne FTP, ohne Export-Dateien."/>
      <SettingsCard title="Von diesem Server wegziehen" desc="Erzeugt einen Code, mit dem der neue Server hier alles abholen darf. Gilt 24 Stunden und nur für den Umzug.">
        {code ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Am neuen Server unter Einstellungen → Umzug eintragen:</div>
            {[['Adresse', here], ['Umzugs-Code', code.code]].map(([l, v]) => (
              <div key={l} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ width: 96, fontSize: 12, color: 'var(--fg-3)' }}>{l}</span>
                <code style={{ flex: 1, fontSize: 13, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', wordBreak: 'break-all' }}>{v}</code>
                <IconBtn size={30} title="Kopieren" onClick={() => { navigator.clipboard?.writeText(v); toast('Kopiert', 'success'); }}>{Ic.copy(14)}</IconBtn>
              </div>
            ))}
            <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Gültig bis {code.expires}. Der Code wird nur jetzt angezeigt.</div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Btn variant="primary" size="sm" icon={Ic.shield(13)} onClick={async () => { try { setCode(await API.migrateCode()); } catch (e) { toast(e.message, 'error'); } }}>Umzugs-Code erzeugen</Btn>
            {st.code_active && <>
              <span style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Ein Code ist aktiv bis {st.code_expires}.</span>
              <Btn variant="ghost" size="sm" onClick={async () => { await API.migrateDeleteCode().catch(() => {}); load(); }}>Code löschen</Btn>
            </>}
          </div>
        )}
      </SettingsCard>
      <SettingsCard title="Hierher umziehen" desc="Nur auf einem frisch eingerichteten nyza. Beide Server müssen auf demselben Stand sein (vorher beide aktualisieren).">
        {job ? (
          <>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>{job.phase === 'done' ? 'Umzug abgeschlossen ✓' : running ? 'Umzug läuft … dieses Fenster offen lassen' : 'Umzug pausiert'}</div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>von {job.url}</div>
            {bar('Datenbank', job.phase === 'tables' ? job.table_i : job.tables_total, job.tables_total, (job.phase === 'tables' ? job.table_i : job.tables_total) + ' / ' + job.tables_total + ' Tabellen')}
            {bar('Dateien', job.bytes_done + (job.bytes_part || 0), job.bytes_total, job.file_i + ' / ' + job.files_total + ' · ' + humanSize(job.bytes_done + (job.bytes_part || 0)) + ' / ' + humanSize(job.bytes_total))}
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              {job.phase === 'done'
                ? <>
                    {stepKey() && <Btn variant="glass" size="sm" icon={Ic.rotate(13)} onClick={resync}>Neue Dateien nachholen</Btn>}
                    <Btn variant="primary" size="sm" onClick={() => { setToken(null); location.reload(); }}>Neu anmelden</Btn>
                  </>
                : running
                  ? <Btn variant="glass" size="sm" onClick={() => { stopRef.current = true; }}>Pausieren</Btn>
                  : <Btn variant="primary" size="sm" icon={Ic.rotate(13)} onClick={run}>Weiter</Btn>}
            </div>
            {job.phase === 'done' && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: 10, lineHeight: 1.5 }}>Melde dich jetzt mit deinen Zugangsdaten vom alten Server an. Danach einmal unter Mail-Versand speichern (neue Adresse für Mail-Links) und den Cronjob auf diesem Server einrichten. <b style={{ color: 'var(--fg-2)' }}>Wichtig: auf dem alten Server den Umzugs-Code löschen</b> (Einstellungen → Umzug → Code löschen) — sonst kann man damit noch bis zum Ablauf alles abholen.</div>}
          </>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://alte-adresse.at" aria-label="Adresse des alten Servers" style={fld}/>
            <input value={inCode} onChange={(e) => setInCode(e.target.value)} placeholder="Umzugs-Code vom alten Server" aria-label="Umzugs-Code" style={{ ...fld, fontFamily: 'var(--font-mono)' }}/>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <Btn variant="primary" size="sm" disabled={!url.trim() || !inCode.trim()} icon={Ic.download(13)} onClick={start}>Umzug starten</Btn>
            </div>
          </div>
        )}
      </SettingsCard>
    </>
  );
}

function UpdatesSection() {
  return (
    <>
      <SectionHead title="Updates" desc="Neueste Version aus GitHub installieren. Nur für den Hauptadmin."/>
      <SettingsCard title="Nach Updates suchen" desc="Öffnet den Updater in einem neuen Tab. Danach die Seite neu laden."
        right={<a href={(BASE || '') + '/?update=1&token=' + (getToken() || '')} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}><Btn variant="primary" size="sm" icon={Ic.rotate(13)}>Updater öffnen</Btn></a>}/>
    </>
  );
}

// ───── Change-password modal ───────────────────────────────────────────────
export function ChangePasswordModal({ onClose }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [next2, setNext2] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    if (next !== next2) { toast('Neue Passwörter stimmen nicht überein', 'error'); return; }
    if (next.length < 10) { toast('Mindestens 10 Zeichen', 'error'); return; }
    setBusy(true);
    try {
      await API.changePassword({ current_password: current, new_password: next });
      toast('Passwort geändert', 'success');
      onClose();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 28 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
          <div style={{
            width: 40, height: 40, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff',
            display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 16px var(--accent-glow)',
          }}>{Ic.lock(18)}</div>
          <div style={{ flex: 1 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>Passwort ändern</h2>
            <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Mindestens 10 Zeichen</div>
          </div>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <FieldInput label="Aktuelles Passwort" type="password" value={current} onChange={setCurrent}/>
          <FieldInput label="Neues Passwort" type="password" value={next} onChange={setNext}/>
          <FieldInput label="Neues Passwort wiederholen" type="password" value={next2} onChange={setNext2}/>
          <div style={{ display: 'flex', gap: 8, marginTop: 6, justifyContent: 'flex-end' }}>
            <Btn variant="ghost" onClick={onClose} type="button">Abbrechen</Btn>
            <Btn variant="primary" type="submit" disabled={busy} icon={busy ? Ic.loader(15) : null}>
              {busy ? 'Speichere…' : 'Passwort ändern'}
            </Btn>
          </div>
        </form>
      </Glass>
    </div>
  );
}

// ───── Profile & branding modal ─────────────────────────────────────────────
function FolderTemplateSettings() {
  const [templates, setTemplates] = useState(() => JSON.parse(localStorage.getItem('nyza.folderTemplates') || '[]'));
  const [editId, setEditId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editFolders, setEditFolders] = useState('');

  const save = () => {
    const updated = templates.map((t) => t.id === editId ? { ...t, name: editName.trim(), folders: editFolders.split(',').map((s) => s.trim()).filter(Boolean) } : t);
    setTemplates(updated);
    localStorage.setItem('nyza.folderTemplates', JSON.stringify(updated));
    setEditId(null);
  };
  const addNew = () => {
    const id = Date.now().toString();
    const updated = [...templates, { id, name: 'Neue Vorlage', folders: [] }];
    setTemplates(updated);
    localStorage.setItem('nyza.folderTemplates', JSON.stringify(updated));
    setEditId(id); setEditName('Neue Vorlage'); setEditFolders('');
  };
  const del = (id) => {
    const updated = templates.filter((t) => t.id !== id);
    setTemplates(updated);
    localStorage.setItem('nyza.folderTemplates', JSON.stringify(updated));
    if (editId === id) setEditId(null);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {templates.map((t) => (
        <div key={t.id} style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--border)', overflow: 'hidden' }}>
          {editId === t.id ? (
            <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input value={editName} onChange={(e) => setEditName(e.target.value)} aria-label="Vorlagenname" placeholder="Vorlagenname"
                style={{ height: 36, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)' }}/>
              <input value={editFolders} onChange={(e) => setEditFolders(e.target.value)} aria-label="Unterordner kommagetrennt: Planung, Assets, Deliverables" placeholder="Unterordner kommagetrennt: Planung, Assets, Deliverables"
                style={{ height: 36, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)' }}/>
              <div style={{ display: 'flex', gap: 6 }}>
                <Btn variant="primary" size="sm" onClick={save}>Speichern</Btn>
                <Btn variant="ghost" size="sm" onClick={() => setEditId(null)}>Abbrechen</Btn>
              </div>
            </div>
          ) : (
            <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 540 }}>{t.name}</div>
                <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 2 }}>{t.folders.length > 0 ? t.folders.join(', ') : 'Keine Unterordner'}</div>
              </div>
              <Btn variant="ghost" size="sm" onClick={() => { setEditId(t.id); setEditName(t.name); setEditFolders(t.folders.join(', ')); }}>Bearbeiten</Btn>
              <IconBtn size={28} title="Löschen" onClick={() => del(t.id)}>{Ic.trash(13)}</IconBtn>
            </div>
          )}
        </div>
      ))}
      <Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={addNew}>Vorlage hinzufügen</Btn>
    </div>
  );
}

// ───── Settings building blocks ────────────────────────────────────────────
// One long settings page: every section stacked, a left nav that scrolls to a
// section and highlights the one in view (pills on phones).
function SettingsLayout({ groups, initial, children }) {
  const isMobile = useIsMobile();
  const items = groups.flatMap((g) => g.items);
  const scrollRef = useRef(null);
  const [active, setActive] = useState(initial || items[0]?.key);
  const lock = useRef(null); // { top, until } while a nav click's smooth scroll is running
  const jump = useCallback((key, smooth = true) => {
    const box = scrollRef.current;
    const el = box && box.querySelector('[data-set="' + key + '"]');
    if (!el) return;
    const top = Math.min(el.offsetTop - 12, box.scrollHeight - box.clientHeight);
    setActive(key); lock.current = { top, until: Date.now() + 1500 };
    box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  // Deep link (profile menu, "Firmenprofil" in Buchhaltung): sections above and the target itself
  // load async, so re-aim whenever the content changes, until the user scrolls or 2.5 s pass.
  useEffect(() => {
    const box = scrollRef.current;
    if (!initial || !box) return;
    let done = false;
    const aim = () => { if (!done && box.querySelector('[data-set="' + initial + '"]')) jump(initial, false); };
    const mo = new MutationObserver(aim);
    mo.observe(box, { childList: true, subtree: true });
    const stop = () => { done = true; mo.disconnect(); };
    box.addEventListener('wheel', stop, { once: true }); box.addEventListener('touchstart', stop, { once: true });
    const t = setTimeout(stop, 2500);
    aim();
    return () => { stop(); clearTimeout(t); };
  }, [initial, jump]);
  const onScroll = () => {
    const box = scrollRef.current; if (!box) return;
    const l = lock.current;
    if (l) { // keep the clicked item highlighted until its scroll has arrived
      if (Math.abs(box.scrollTop - l.top) > 2 && Date.now() < l.until) return;
      lock.current = null;
      if (Math.abs(box.scrollTop - l.top) <= 2) return;
    }
    let cur = items[0]?.key;
    box.querySelectorAll('[data-set]').forEach((el) => { if (el.offsetTop - box.scrollTop <= 90) cur = el.getAttribute('data-set'); });
    if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) cur = items[items.length - 1]?.key;
    setActive(cur);
  };
  useEffect(() => { // keep the active pill in view on phones
    if (isMobile) document.querySelector('[data-pill="' + active + '"]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }, [active, isMobile]);
  const navBtn = (it) => {
    const on = it.key === active;
    return isMobile ? (
      <button key={it.key} data-pill={it.key} onClick={() => jump(it.key)} style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, height: 34, padding: '0 12px', borderRadius: 999,
        border: '1px solid ' + (on ? 'transparent' : 'var(--border)'), background: on ? 'var(--accent-grad)' : 'var(--surface-hi)',
        color: on ? '#fff' : 'var(--fg-2)', fontFamily: 'inherit', fontSize: 13, fontWeight: on ? 600 : 500, cursor: 'pointer',
      }}>{it.icon(14)}{it.label}</button>
    ) : (
      <button key={it.key} onClick={() => jump(it.key)} style={{
        display: 'flex', alignItems: 'center', gap: 10, width: '100%', height: 34, padding: '0 10px', marginBottom: 1,
        borderRadius: 'var(--r-sm)', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, textAlign: 'left',
        background: on ? 'color-mix(in oklab, var(--accent) 16%, transparent)' : 'transparent',
        color: on ? 'var(--fg)' : 'var(--fg-2)', fontWeight: on ? 600 : 450, transition: 'background .15s, color .15s',
      }}>
        <span style={{ color: on ? 'var(--accent)' : 'var(--fg-3)', display: 'inline-flex' }}>{it.icon(16)}</span>
        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.label}</span>
      </button>
    );
  };
  const nav = isMobile ? (
    <div style={{ display: 'flex', gap: 6, overflowX: 'auto', padding: '10px 14px', borderBottom: '1px solid var(--border)', flexShrink: 0, scrollbarWidth: 'none' }}>{items.map(navBtn)}</div>
  ) : (
    <nav style={{ width: 236, flexShrink: 0, borderRight: '1px solid var(--border)', padding: '20px 12px', overflowY: 'auto' }}>
      {groups.map((g) => (
        <div key={g.label} style={{ marginBottom: 18 }}>
          <div style={{ fontSize: 10.5, fontWeight: 650, letterSpacing: 1, textTransform: 'uppercase', color: 'var(--fg-4)', padding: '0 10px 6px' }}>{g.label}</div>
          {g.items.map(navBtn)}
        </div>
      ))}
    </nav>
  );
  return (
    <div style={{ display: 'flex', flexDirection: isMobile ? 'column' : 'row', flex: 1, minHeight: 0 }}>
      {nav}
      <div ref={scrollRef} onScroll={onScroll} data-scroll style={{ flex: 1, minWidth: 0, overflowY: 'auto', padding: isMobile ? '20px 16px 0' : '30px 44px 0', position: 'relative' }}>
        {/* Spacer, not padding: padding would also shift where sticky save bars stick. Lets the last section scroll to the top. */}
        <div style={{ maxWidth: 780 }}>{children}<div style={{ height: '60vh' }}/></div>
      </div>
    </div>
  );
}

// One block on the settings page; `k` is the nav key it belongs to.
function SettingsBlock({ k, children }) {
  return <section data-set={k} style={{ paddingBottom: 34, marginBottom: 34, borderBottom: '1px solid var(--border)' }}>{children}</section>;
}

function SectionHead({ title, desc, right }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 16, marginBottom: 20 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, letterSpacing: -0.5, margin: 0 }}>{title}</h2>
        {desc && <p style={{ fontSize: 13.5, color: 'var(--fg-3)', margin: '6px 0 0', lineHeight: 1.5 }}>{desc}</p>}
      </div>
      {right}
    </div>
  );
}

function SettingsCard({ title, desc, right, children }) {
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '18px 20px', marginBottom: 14 }}>
      {(title || right) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: children ? 14 : 0 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            {title && <div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div>}
            {desc && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: 3, lineHeight: 1.45 }}>{desc}</div>}
          </div>
          {right}
        </div>
      )}
      {children}
    </div>
  );
}

function StatusPill({ on, onLabel = 'An', offLabel = 'Aus' }) {
  return <span style={{ fontSize: 11, fontWeight: 700, padding: '4px 10px', borderRadius: 999, letterSpacing: 0.3, background: on ? 'color-mix(in oklab, var(--success) 18%, transparent)' : 'var(--surface-hi)', color: on ? 'var(--success)' : 'var(--fg-3)', flexShrink: 0 }}>{on ? onLabel : offLabel}</span>;
}

function Avatar({ user, size = 32 }) {
  return (
    <div style={{
      width: size, height: size, borderRadius: '50%', flexShrink: 0,
      background: 'linear-gradient(135deg, oklch(0.72 0.16 60), oklch(0.55 0.2 25))',
      display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 600, fontSize: Math.round(size * 0.38),
    }}>{(user?.name || '?').slice(0, 2).toUpperCase()}</div>
  );
}

// ───── Account sections (Profil, Darstellung, Speicher, Vorlagen) ──────────
const GB = 1024 * 1024 * 1024;

function ProfileSection({ user, onSaved }) {
  const [name, setName] = useState(user.name || '');
  const [email, setEmail] = useState(user.email || '');
  const [logoFile, setLogoFile] = useState(null);
  const [logoPreview, setLogoPreview] = useState(user.has_logo ? API.logoUrl(user.id, user.logo_v || Date.now()) : null);
  const [removeLogo, setRemoveLogo] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const dirty = name !== (user.name || '') || email !== (user.email || '') || !!logoFile || removeLogo;

  const save = async () => {
    setBusy(true);
    try {
      await API.updateProfile({ name: name.trim(), email: email.trim() });
      if (logoFile) await API.uploadLogo(logoFile);
      else if (removeLogo) await API.deleteLogo();
      const me = await API.me();
      setLogoFile(null); setRemoveLogo(false);
      toast('Profil gespeichert', 'success');
      onSaved && onSaved(me.user);
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  return (
    <>
      <SectionHead title="Profil" desc="Wie du in der Cloud und auf deinen Share-Seiten auftrittst."/>
      <SettingsCard>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 18 }}>
          <Avatar user={{ name }} size={52}/>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{name || 'Ohne Namen'}</div>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>{user.role === 'admin' ? (user.is_primary ? 'Hauptadmin' : 'Admin') : 'Mitglied'}</div>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <FieldInput label="Anzeigename" value={name} onChange={setName}/>
          <FieldInput label="E-Mail (Login)" type="email" value={email} onChange={setEmail}/>
        </div>
      </SettingsCard>
      <SettingsCard title="Logo" desc="Erscheint auf deinen Share-, Upload- und Portal-Seiten.">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <div style={{ width: 120, height: 64, borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', padding: 8, boxSizing: 'border-box' }}>
            {logoPreview && !removeLogo ? <img src={logoPreview} alt="Logo" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}/> : <span style={{ color: 'var(--fg-4)' }}>{Ic.fileImg(24)}</span>}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn variant="glass" size="sm" icon={Ic.upload(13)} onClick={() => fileRef.current?.click()}>{logoPreview && !removeLogo ? 'Ersetzen' : 'Logo wählen'}</Btn>
            {(logoPreview && !removeLogo) && <Btn variant="ghost" size="sm" icon={Ic.trash(13)} onClick={() => { setRemoveLogo(true); setLogoFile(null); setLogoPreview(null); }}>Entfernen</Btn>}
          </div>
          <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) { setLogoFile(f); setRemoveLogo(false); setLogoPreview(URL.createObjectURL(f)); } e.target.value = ''; }}/>
        </div>
      </SettingsCard>
      <SaveBar dirty={dirty} busy={busy} onSave={save}/>
    </>
  );
}

// Sticky save row at the bottom of a section; only lights up when something changed.
function SaveBar({ dirty, busy, onSave, label = 'Speichern' }) {
  return (
    <div className="nyza-savebar" style={{ position: 'sticky', bottom: 16, zIndex: 5, display: 'flex', justifyContent: 'flex-end', marginTop: 16, pointerEvents: 'none' }}>
      <div style={{ pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 12, padding: dirty ? '6px 6px 6px 16px' : 6, borderRadius: 999, background: 'linear-gradient(var(--surface-hi), var(--surface-hi)) var(--bg)', border: '1px solid var(--border-hi)', boxShadow: '0 10px 30px -10px rgba(0,0,0,0.45)' }}>
        {dirty && !busy && <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>Ungespeicherte Änderungen</span>}
        <Btn variant="primary" disabled={busy || dirty === false} onClick={onSave} icon={busy ? Ic.loader(15) : Ic.check(15)}>{label}</Btn>
      </div>
    </div>
  );
}

// Own name + logo (light/dark version) per Kontogruppe: mails to clients, share pages, app header.
function GroupBrandCard() {
  const [list, setList] = useState(null);
  const [sel, setSel] = useState(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => { API.brandWorkspaces().then((d) => { const l = d.workspaces || []; setList(l); const first = l.find((w) => w.id === d.mine) || l[0]; if (first) { setSel(first.id); setName(first.brand_name || ''); } }).catch(() => setList([])); }, []);
  if (!list || !list.length) return null;
  const ws = list.find((w) => w.id === sel) || list[0];
  const put = (w) => { setList((l) => l.map((x) => (x.id === w.id ? w : x))); loadMine(true).then(() => window.dispatchEvent(new Event('nyza-brand'))); };
  const saveName = async () => { setBusy('name'); try { const d = await API.brandRename(ws.id, name.trim()); put(d.workspace); toast('Name gespeichert', 'success'); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); } };
  const pick = (variant) => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp';
    inp.onchange = async () => { const f = inp.files && inp.files[0]; if (!f) return; setBusy(variant); try { const d = await API.brandUpload(ws.id, variant, f); put(d.workspace); toast('Logo gespeichert', 'success'); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); } };
    inp.click();
  };
  const remove = async (variant) => { setBusy(variant); try { const d = await API.brandRemove(ws.id, variant); put(d.workspace); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); } };
  const base = (window.NYZA_BASE || '');
  const src = (u) => (u && !/^https?:/.test(u) ? base + u : u);
  const slot = (variant, label, bg, fg) => {
    const url = variant === 'dark' ? ws.logo_dark : variant === 'icon' ? ws.icon : ws.logo;
    return (
      <div style={{ flex: '1 1 220px', minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{label}</div>
        <div style={{ height: 92, borderRadius: 'var(--r-md)', background: bg, border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 14 }}>
          {url ? <img src={src(url)} alt={label} style={{ maxHeight: 52, maxWidth: '100%', objectFit: 'contain', borderRadius: variant === 'icon' ? 12 : 0 }}/> : <span style={{ fontSize: 12.5, color: fg }}>{variant === 'icon' ? 'Kein Icon' : 'Noch kein Logo'}</span>}
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <Btn variant="glass" size="sm" icon={busy === variant ? Ic.loader(13) : Ic.upload(13)} disabled={!!busy} onClick={() => pick(variant)}>{url ? 'Ersetzen' : 'Hochladen'}</Btn>
          {url && <Btn variant="ghost" size="sm" disabled={!!busy} onClick={() => remove(variant)}>Entfernen</Btn>}
        </div>
      </div>
    );
  };
  return (
    <SettingsCard title="Logo & Name für Kunden" desc="Erscheint in allen Mails an Kunden, auf deinen Teilen-Seiten und oben in der Cloud. Mails zeigen automatisch die passende Version: helles Design bei Geräten im hellen Modus (und in Gmail), dunkles bei Geräten im dunklen Modus. Gibt es nur eine Version, wird sie für beide verwendet.">
      {list.length > 1 && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, fontSize: 13, color: 'var(--fg-2)' }}>
          Kontogruppe
          <select value={ws.id} onChange={(e) => { const w = list.find((x) => x.id === Number(e.target.value)); setSel(w.id); setName(w.brand_name || ''); }}
            style={{ height: 36, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg)', fontFamily: 'inherit', fontSize: 13.5 }}>
            {list.map((w) => <option key={w.id} value={w.id}>{w.group}</option>)}
          </select>
        </label>
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 18, flexWrap: 'wrap' }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, z. B. Nyza Studio" aria-label="Name für Kunden"
          style={{ flex: '1 1 220px', height: 40, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' }}/>
        <Btn variant="primary" size="sm" disabled={busy === 'name' || name.trim() === (ws.brand_name || '')} icon={busy === 'name' ? Ic.loader(13) : Ic.check(13)} onClick={saveName}>Speichern</Btn>
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        {slot('light', 'Logo für helles Design', '#ffffff', '#8b8f9c')}
        {slot('dark', 'Logo für dunkles Design', '#15161d', '#6f7384')}
        {slot('icon', 'Icon (optional, quadratisch)', 'var(--surface-hi)', 'var(--fg-3)')}
      </div>
      <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 12, lineHeight: 1.5 }}>PNG, JPG oder WebP, max. 2 MB, am besten mit transparentem Hintergrund. Das Icon ersetzt das „N“ oben in der Seitenleiste und wird am iPhone zum Homescreen-Symbol, wenn man die Cloud dort ablegt. Ohne Icon fällt das „N“ weg, sobald ein Logo da ist.</div>
    </SettingsCard>
  );
}

function AppearanceSection({ user, theme, onTheme, onSaved }) {
  const [accent, setAccent] = useState(user.accent || 'violet');
  const [showRecent, setShowRecent] = useState(() => { try { return localStorage.getItem('nyza.showRecent') !== '0'; } catch { return true; } });
  const pickAccent = (k) => {
    setAccent(k); applyAccent(k);
    API.updateProfile({ accent: k }).then((d) => onSaved && d?.user && onSaved({ ...user, ...d.user })).catch((e) => toast(e.message, 'error'));
  };
  const themeCard = (key, label, bg, fg) => {
    const on = theme === key;
    return (
      <button key={key} onClick={() => { if (!on) onTheme(); }} style={{ flex: '1 1 160px', padding: 10, borderRadius: 'var(--r-md)', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left', background: 'var(--surface-hi)', border: '2px solid ' + (on ? 'var(--accent)' : 'var(--border)') }}>
        <div style={{ height: 70, borderRadius: 'var(--r-sm)', background: bg, padding: 10, display: 'flex', gap: 6, boxSizing: 'border-box' }}>
          <div style={{ width: 28, borderRadius: 4, background: fg, opacity: 0.15 }}/>
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}>
            <div style={{ height: 8, width: '60%', borderRadius: 3, background: fg, opacity: 0.5 }}/>
            <div style={{ height: 6, width: '85%', borderRadius: 3, background: fg, opacity: 0.2 }}/>
            <div style={{ height: 6, width: '40%', borderRadius: 3, background: 'var(--accent)' }}/>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10, fontSize: 13, fontWeight: 600, color: 'var(--fg)' }}>
          {key === 'dark' ? Ic.moon(14) : Ic.sun(14)}{label}
          {on && <span style={{ marginLeft: 'auto', color: 'var(--accent)' }}>{Ic.check(14)}</span>}
        </div>
      </button>
    );
  };
  return (
    <>
      <SectionHead title="Darstellung" desc="Design und Akzentfarbe gelten sofort, auch für deine Share-Seiten."/>
      <SettingsCard title="Design">
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {themeCard('dark', 'Dunkel', '#111118', '#fff')}
          {themeCard('light', 'Hell', '#f4f4f7', '#111')}
        </div>
      </SettingsCard>
      <SettingsCard title="Akzentfarbe">
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {Object.keys(ACCENTS).map((k) => (
            <button key={k} onClick={() => pickAccent(k)} title={k} style={{
              width: 38, height: 38, borderRadius: '50%', cursor: 'pointer',
              background: `linear-gradient(135deg, ${ACCENTS[k].from}, ${ACCENTS[k].to})`,
              border: '2px solid ' + (accent === k ? 'var(--fg)' : 'transparent'),
              boxShadow: accent === k ? '0 0 0 2px var(--bg)' : 'none',
            }}/>
          ))}
        </div>
      </SettingsCard>
      <GroupBrandCard/>
      <SettingsCard title="„Zuletzt geöffnet“ auf der Startseite" desc="Zeigt deine zuletzt angesehenen Dateien oben auf „Meine Dateien“."
        right={<Toggle on={showRecent} onClick={() => { const v = !showRecent; setShowRecent(v); try { localStorage.setItem('nyza.showRecent', v ? '1' : '0'); } catch {} window.dispatchEvent(new Event('nyza.prefchange')); }}/>}/>
    </>
  );
}

function StorageSection({ user, onSaved }) {
  const [quotaGb, setQuotaGb] = useState(Math.round((user.storage_quota || 200 * GB) / GB));
  const [used, setUsed] = useState(user.storage_used || 0);
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState(null);
  useEffect(() => { API.me().then((d) => { setUsed(d.user.storage_used || 0); setQuotaGb(Math.round((d.user.storage_quota || 200 * GB) / GB)); }).catch(() => {}); }, []);
  useEffect(() => { API.stats().then(setStats).catch(() => {}); }, []);
  const pct = Math.min(100, Math.round((used / Math.max(1, quotaGb * GB)) * 100));
  const save = async () => {
    setBusy(true);
    try { const d = await API.updateProfile({ storage_quota: Math.max(1, Number(quotaGb) || 1) * GB }); toast('Gespeichert', 'success'); onSaved && d?.user && onSaved({ ...user, ...d.user }); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <>
      <SectionHead title="Speicher" desc="Wie viel Platz du belegst."/>
      <SettingsCard>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
          <span style={{ fontFamily: 'var(--font-display)', fontSize: 26, fontWeight: 600 }}>{humanSize(used)}</span>
          <span style={{ fontSize: 13, color: 'var(--fg-3)' }}>von {quotaGb} GB · {pct} %</span>
        </div>
        <div style={{ height: 8, borderRadius: 4, background: 'var(--surface-hi)', overflow: 'hidden', border: '1px solid var(--border)' }}>
          <div style={{ width: pct + '%', height: '100%', background: 'var(--accent-grad)' }}/>
        </div>
      </SettingsCard>
      {stats?.by_kind && stats.storage_used > 0 && <StorageBreakdown stats={stats}/>}
      <SettingsCard title="Kontingent" desc="Begrenzt nur die Anzeige. Der echte Platz ist die Festplatte des Servers.">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="number" min={1} value={quotaGb} onChange={(e) => setQuotaGb(e.target.value)}
            style={{ width: 120, height: 40, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' }}/>
          <span style={{ fontSize: 14, color: 'var(--fg-2)' }}>GB</span>
          <span style={{ flex: 1 }}/>
          <Btn variant="primary" size="sm" disabled={busy} icon={busy ? Ic.loader(13) : Ic.check(13)} onClick={save}>Speichern</Btn>
        </div>
      </SettingsCard>
    </>
  );
}

function TemplatesSection() {
  return (
    <>
      <SectionHead title="Ordnervorlagen" desc="Beim Anlegen eines Ordners gleich die passenden Unterordner mit erstellen, z. B. „Planung, Assets, Deliverables“."/>
      <SettingsCard><FolderTemplateSettings/></SettingsCard>
    </>
  );
}

// Popover above the sidebar's user row: who you are + the account shortcuts.
function AccountMenu({ user, theme, onTheme, onAccount, onOpenSettings, onLogout, onClose }) {
  useEffect(() => {
    const k = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const item = (icon, label, onClick, opts = {}) => (
    <button onClick={() => { onClick(); if (!opts.keepOpen) onClose(); }} className="nyza-menu-item" style={{
      display: 'flex', alignItems: 'center', gap: 11, width: '100%', height: 36, padding: '0 10px', borderRadius: 'var(--r-sm)',
      border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, textAlign: 'left',
      color: opts.danger ? 'var(--danger)' : 'var(--fg)',
    }}>
      <span style={{ color: opts.danger ? 'var(--danger)' : 'var(--fg-3)', display: 'inline-flex' }}>{icon}</span>
      <span style={{ flex: 1 }}>{label}</span>
      {opts.right}
    </button>
  );
  const sep = <div style={{ height: 1, background: 'var(--border)', margin: '6px 4px' }}/>;
  return (
    <>
      <div onClick={onClose} style={{ position: 'fixed', inset: 0, zIndex: 80 }}/>
      <div role="menu" style={{
        position: 'absolute', left: 0, width: 268, bottom: 'calc(100% + 8px)', zIndex: 81, padding: 6, borderRadius: 'var(--r-lg)',
        background: 'linear-gradient(var(--surface-hi), var(--surface-hi)) var(--bg)', border: '1px solid var(--border-hi)', boxShadow: '0 18px 50px -12px rgba(0,0,0,0.55)',
        backdropFilter: 'blur(24px)', WebkitBackdropFilter: 'blur(24px)', animation: 'nyzaMenuIn .14s ease-out',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px 10px' }}>
          <Avatar user={user} size={36}/>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user?.name}</div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user?.email}</div>
          </div>
        </div>
        {sep}
        {item(Ic.user(16), 'Profil', () => onAccount('profile'))}
        {item(Ic.shield(16), 'Sicherheit & 2FA', () => onAccount('security'))}
        {item(Ic.bell(16), 'Benachrichtigungen', () => onAccount('notifications'))}
        {item(Ic.drive(16), 'Als Laufwerk verbinden', () => onAccount('drive'))}
        {sep}
        {item(theme === 'dark' ? Ic.moon(16) : Ic.sun(16), 'Dunkles Design', onTheme, { keepOpen: true, right: <Toggle on={theme === 'dark'} onClick={(e) => { e?.stopPropagation?.(); onTheme(); }}/> })}
        {item(Ic.palette(16), 'Darstellung', () => onAccount('appearance'))}
        {item(Ic.cog(16), 'Alle Einstellungen', onOpenSettings)}
        {item(Ic.keyboard(16), 'Tastenkürzel', () => window.dispatchEvent(new Event('nyza-keys')), { right: <kbd className="nyza-kbd">?</kbd> })}
        {sep}
        {item(Ic.logout(16), 'Abmelden', onLogout, { danger: true })}
      </div>
    </>
  );
}

function FieldInput({ label, value, onChange, type = 'text', placeholder }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{label}</span>
      <input type={type} value={value} placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        style={{
          height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)',
          border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)',
          transition: 'border-color .18s, background .18s',
        }}
        onFocus={(e) => { e.target.style.borderColor = 'var(--accent)'; }}
        onBlur={(e) => { e.target.style.borderColor = 'var(--border)'; }}
      />
    </label>
  );
}

// ───── Sidebar: slim rail (areas, pinned apps, profile) + folder panel ───────
function usePinnedApps(user) {
  const isAdmin = user?.role === 'admin';
  const [pinned, setPinned] = useState([]);
  const [hasCompany, setHasCompany] = useState(isAdmin);
  const load = useCallback(() => {
    API.getSettings('apps').then((d) => setPinned(Array.isArray(d?.settings?.pinned) ? d.settings.pinned : [])).catch(() => {});
  }, []);
  useEffect(() => { load(); window.addEventListener('nyza.pins', load); return () => window.removeEventListener('nyza.pins', load); }, [load]);
  useEffect(() => { if (!isAdmin) API.companies().then((d) => setHasCompany((d.companies || []).length > 0)).catch(() => setHasCompany(false)); }, [isAdmin]);
  const allowed = APP_DEFS.filter((a) => !APP_GATED.has(a.id) || isAdmin || hasCompany);
  const save = (next) => {
    setPinned(next);
    API.saveSettings('apps', { pinned: next }).then(() => window.dispatchEvent(new Event('nyza.pins'))).catch((e) => toast(e.message, 'error'));
  };
  return { pinned, allowed, apps: pinned.map((id) => allowed.find((a) => a.id === id)).filter(Boolean), save };
}

function RailButton({ icon, label, active, badge, onClick, children }) {
  return (
    <button onClick={onClick} title={label} aria-label={label} aria-current={active ? 'page' : undefined} className="nyza-rail-btn" data-on={active ? '1' : undefined} style={{
      position: 'relative', width: 44, height: 44, borderRadius: 14, border: 'none', cursor: 'pointer', flexShrink: 0,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: active ? 'var(--accent-grad)' : 'transparent', color: active ? '#fff' : 'var(--fg-2)',
      boxShadow: active ? '0 8px 20px -8px var(--accent-glow)' : 'none',
    }}>
      {children || icon(19)}
      {badge ? <span style={{ position: 'absolute', top: 4, right: 4, minWidth: 16, height: 16, padding: '0 4px', borderRadius: 8, background: 'var(--danger)', color: '#fff', fontSize: 9.5, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{badge > 99 ? '99+' : badge}</span> : null}
    </button>
  );
}

function SidebarRail({ active, activeApp, user, theme, onTheme, onNavigate, onAccount, onLogout, onTogglePanel, panelOpen, showPanelToggle }) {
  const brand = useMyBrand();
  // iOS takes the home-screen icon from the page when you add it, so the group's icon wins there too.
  useEffect(() => {
    if (!brand?.icon) return;
    const el = document.querySelector('link[rel="apple-touch-icon"]');
    if (el) el.setAttribute('href', brandSrc(brand.icon));
  }, [brand?.icon]);
  // Own icon replaces the "N"; with only a logo (shown in the panel) the "N" goes, so no two marks sit side by side.
  const hideMark = !brand?.icon && !!(brand?.logo || brand?.logo_dark);
  const { pinned, allowed, apps, save } = usePinnedApps(user);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const areas = [
    { id: 'files', label: 'Meine Dateien', icon: Ic.home },
    { id: 'links', label: 'Links', icon: Ic.link },
    { id: 'apps', label: 'Alle Apps', icon: Ic.grid },
    { id: 'activity', label: 'Aktivität', icon: Ic.clock },
    { id: 'trash', label: 'Papierkorb', icon: Ic.trash },
  ];
  return (
    <div className="nyza-rail" style={{
      width: 68, height: '100%', flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
      padding: '16px 0 14px', borderRight: '1px solid var(--border)', background: 'var(--surface)', position: 'relative', zIndex: 3,
      backdropFilter: 'blur(var(--blur)) saturate(180%)', WebkitBackdropFilter: 'blur(var(--blur)) saturate(180%)',
    }}>
      {!hideMark && <button onClick={() => onNavigate({ name: 'files' })} title="Meine Dateien" aria-label="Startseite" style={{ width: 44, height: 44, border: 'none', background: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 6, padding: 0 }}>
        {brand?.icon
          ? <img src={brandSrc(brand.icon)} alt="" style={{ width: 38, height: 38, borderRadius: 12, objectFit: 'cover' }}/>
          : user?.has_logo
          ? <img src={API.logoUrl(user.id, user.logo_v)} alt="" style={{ maxWidth: 44, maxHeight: 40, objectFit: 'contain' }}/>
          : <span style={{ width: 38, height: 38, borderRadius: 12, background: 'var(--accent-grad)', color: '#fff', fontFamily: 'var(--font-display)', fontWeight: 800, fontSize: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 8px 20px -8px var(--accent-glow)' }}>N</span>}
      </button>}
      {showPanelToggle && (
        <button onClick={onTogglePanel} title={panelOpen ? 'Ordnerspalte ausblenden' : 'Ordnerspalte einblenden'} aria-label="Ordnerspalte umschalten" style={{ width: 28, height: 22, border: '1px solid var(--border)', borderRadius: 8, background: 'var(--surface-hi)', color: 'var(--fg-3)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 6 }}>
          {panelOpen ? Ic.chevronL(13) : Ic.chevronR(13)}
        </button>
      )}
      {areas.map((a) => <RailButton key={a.id} icon={a.icon} label={a.label} active={active === a.id && !(a.id === 'apps' && activeApp && pinned.includes(activeApp))} onClick={() => onNavigate({ name: a.id })}/>)}
      <div style={{ width: 28, height: 1, background: 'var(--border)', margin: '6px 0' }}/>
      <div className="nyza-rail-apps" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, minHeight: 0, overflowY: 'auto', scrollbarWidth: 'none', padding: '2px 0' }}>
        {apps.map((a) => (
          <RailButton key={a.id} label={a.label} active={activeApp === a.id} onClick={() => onNavigate({ name: 'app-' + a.id })}>
            <span style={{ width: 34, height: 34, borderRadius: 11, background: a.grad, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: activeApp === a.id ? '0 0 0 2px var(--bg), 0 0 0 4px var(--accent)' : 'none' }}>
              {React.cloneElement(a.icon, { width: 17, height: 17 })}
            </span>
          </RailButton>
        ))}
      </div>
      <div style={{ position: 'relative' }}>
        <button onClick={() => setPinOpen((o) => !o)} title="App anheften" aria-label="App anheften" style={{ width: 40, height: 40, borderRadius: 13, border: '1.5px dashed var(--border-hi)', background: 'transparent', color: 'var(--fg-3)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', marginTop: 2 }}>{Ic.plus(17)}</button>
        {pinOpen && (
          <>
            <div onClick={() => setPinOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 80 }}/>
            <div role="menu" style={{ position: 'absolute', left: 52, top: -10, zIndex: 81, width: 260, maxHeight: 420, overflowY: 'auto', padding: 8, borderRadius: 'var(--r-lg)', background: 'linear-gradient(var(--surface-hi), var(--surface-hi)) var(--bg)', border: '1px solid var(--border-hi)', boxShadow: '0 18px 50px -12px rgba(0,0,0,0.55)', animation: 'nyzaMenuIn .14s ease-out' }}>
              <div style={{ fontSize: 12, fontWeight: 650, color: 'var(--fg-3)', padding: '4px 8px 8px' }}>Apps in der Leiste</div>
              {allowed.map((a) => {
                const on = pinned.includes(a.id);
                return (
                  <button key={a.id} onClick={() => save(on ? pinned.filter((x) => x !== a.id) : [...pinned, a.id])} className="nyza-menu-item" style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '6px 8px', borderRadius: 'var(--r-sm)', border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, color: 'var(--fg)', textAlign: 'left' }}>
                    <span style={{ width: 28, height: 28, borderRadius: 9, background: a.grad, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{React.cloneElement(a.icon, { width: 14, height: 14 })}</span>
                    <span style={{ flex: 1 }}>{a.label}</span>
                    <span style={{ width: 18, height: 18, borderRadius: 6, border: '1.5px solid ' + (on ? 'transparent' : 'var(--border-hi)'), background: on ? 'var(--accent-grad)' : 'transparent', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{on && Ic.check(11)}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
      <div style={{ flex: 1 }}/>
      <RailButton icon={Ic.cog} label="Einstellungen" active={active === 'app-settings'} onClick={() => onAccount(null)}/>
      <div style={{ position: 'relative', marginTop: 4 }}>
        <button onClick={() => setMenuOpen((o) => !o)} aria-haspopup="menu" aria-expanded={menuOpen} title={user?.name || 'Profil'} style={{ border: 'none', background: 'none', padding: 0, cursor: 'pointer', borderRadius: '50%', boxShadow: menuOpen ? '0 0 0 2px var(--accent)' : 'none' }}>
          <Avatar user={user} size={36}/>
        </button>
        {menuOpen && <AccountMenu user={user} theme={theme} onTheme={onTheme} onAccount={onAccount}
          onOpenSettings={() => onAccount(null)} onLogout={onLogout} onClose={() => setMenuOpen(false)}/>}
      </div>
    </div>
  );
}

// Folder tree with connecting lines; expanded state remembered per browser.
// A folder-tree row (or "Meine Dateien") that accepts dragged tiles and folders.
function DropRow({ target, name, style, className, children, disabled }) {
  const [over, props] = useDropTarget(target, name);
  if (disabled) return <div className={className} style={style}>{children}</div>;
  return <div {...props} className={className} style={{ ...style, ...(over ? { background: 'color-mix(in oklab, var(--accent) 22%, transparent)', boxShadow: 'inset 0 0 0 1.5px var(--accent)' } : null) }}>{children}</div>;
}

// The own Kontogruppe's brand (logos + icon), refreshed when it is changed in the settings.
function useMyBrand() {
  const [b, setB] = useState(null);
  useEffect(() => {
    let alive = true;
    const load = () => loadMine().then((d) => { if (alive) setB(d); });
    load(); window.addEventListener('nyza-brand', load);
    return () => { alive = false; window.removeEventListener('nyza-brand', load); };
  }, []);
  return b;
}
const brandSrc = (u) => (u && !/^https?:/.test(u) ? (window.NYZA_BASE || '') + u : u);

// The own Kontogruppe's logo above the folder panel (only when one is set).
function MyBrandRow() {
  const b = useMyBrand();
  if (!b || !(b.logo || b.logo_dark)) return null;
  return <div style={{ padding: '2px 4px 16px', display: 'flex' }}><BrandLogo brand={b} height={28}/></div>;
}

function FolderPanel({ stats, allFolders, activeFolderId, active, onNavigate, onUpload, onSearch, onNewFolder }) {
  const [open, setOpen] = useState(() => { try { return new Set(JSON.parse(localStorage.getItem('nyza.tree') || '[]')); } catch { return new Set(); } });
  const byParent = useMemo(() => {
    const m = {};
    (allFolders || []).forEach((f) => { (m[f.parent_id || 0] ||= []).push(f); });
    Object.values(m).forEach((arr) => arr.sort((a, b) => a.name.localeCompare(b.name, 'de')));
    return m;
  }, [allFolders]);
  // Open the path to the folder you're in.
  useEffect(() => {
    if (!activeFolderId) return;
    const byId = Object.fromEntries((allFolders || []).map((f) => [f.id, f]));
    const next = new Set(open); let changed = false;
    for (let f = byId[byId[activeFolderId]?.parent_id]; f; f = byId[f.parent_id]) { if (!next.has(f.id)) { next.add(f.id); changed = true; } }
    if (changed) setOpen(next);
  }, [activeFolderId, allFolders]);
  const toggle = (id) => {
    const next = new Set(open); next.has(id) ? next.delete(id) : next.add(id);
    setOpen(next); try { localStorage.setItem('nyza.tree', JSON.stringify([...next])); } catch {}
  };
  const used = stats?.storage_used || 0;
  const quota = stats?.quota || 200 * 1024 * 1024 * 1024;
  const pct = Math.min(100, Math.round((used / quota) * 100));
  const quick = [
    { id: 'files', label: 'Meine Dateien', icon: Ic.home, count: stats?.files },
    { id: 'favorites', label: 'Favoriten', icon: Ic.star },
    { id: 'shared-with-me', label: 'Mit mir geteilt', icon: Ic.users },
  ];
  const row = (f, depth) => {
    const kids = byParent[f.id] || [];
    const isOpen = open.has(f.id);
    const on = f.id === activeFolderId;
    return (
      <div key={f.id}>
        <DropRow target={f.id} name={f.name} style={{ display: 'flex', alignItems: 'center', gap: 2, height: 32, borderRadius: 'var(--r-sm)', background: on ? 'color-mix(in oklab, var(--accent) 16%, transparent)' : 'transparent', color: on ? 'var(--fg)' : 'var(--fg-2)' }} className="nyza-tree-row">
          <button onClick={() => kids.length && toggle(f.id)} aria-label={'Unterordner von ' + f.name} aria-expanded={kids.length ? isOpen : undefined} aria-hidden={kids.length ? undefined : true} tabIndex={kids.length ? 0 : -1} style={{ width: 20, height: 20, flexShrink: 0, border: 'none', background: 'none', padding: 0, cursor: kids.length ? 'pointer' : 'default', color: 'var(--fg-4)', display: 'flex', alignItems: 'center', justifyContent: 'center', visibility: kids.length ? 'visible' : 'hidden' }}>
            {isOpen ? Ic.chevronD(12) : Ic.chevronR(12)}
          </button>
          <button onClick={() => onNavigate({ name: 'folder', id: f.id })} style={{ flex: 1, minWidth: 0, height: '100%', display: 'flex', alignItems: 'center', gap: 8, border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, fontWeight: on ? 600 : 450, color: 'inherit', textAlign: 'left', padding: '0 6px 0 0' }}>
            <span style={{ color: folderDot(f.tone), display: 'inline-flex', flexShrink: 0 }}>{f.kind === 'gallery' ? Ic.fileImg(15) : Ic.folder(15)}</span>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
          </button>
        </DropRow>
        {isOpen && kids.length > 0 && (
          <div style={{ marginLeft: 9, paddingLeft: 9, borderLeft: '1px solid var(--border-hi)' }}>{kids.map((k) => row(k, depth + 1))}</div>
        )}
      </div>
    );
  };
  return (
    <div className="nyza-folder-panel" style={{
      width: 256, height: '100%', flexShrink: 0, display: 'flex', flexDirection: 'column', padding: '18px 12px 14px',
      borderRight: '1px solid var(--border)', background: 'color-mix(in oklab, var(--surface) 60%, transparent)',
    }}>
      <MyBrandRow/>
      <Btn variant="primary" size="md" icon={Ic.upload(16)} full onClick={onUpload}>Hochladen</Btn>
      <button onClick={onSearch} style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', marginTop: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg-3)', fontSize: 13, cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit' }}>
        <span style={{ display: 'inline-flex' }}>{Ic.search(15)}</span><span style={{ flex: 1 }}>Suchen…</span>
        <kbd style={{ fontSize: 10, border: '1px solid var(--border)', borderRadius: 5, padding: '1px 5px' }}>⌘K</kbd>
      </button>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 14 }}>
        {quick.map((q) => {
          const on = active === q.id && !activeFolderId;
          return (
            <DropRow key={q.id} target={null} name="Meine Dateien" disabled={q.id !== 'files'} style={{ borderRadius: 'var(--r-sm)' }}>
            <button onClick={() => onNavigate({ name: q.id })} style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', height: 34, padding: '0 10px', borderRadius: 'var(--r-sm)', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, textAlign: 'left', background: on ? 'color-mix(in oklab, var(--accent) 16%, transparent)' : 'transparent', color: on ? 'var(--fg)' : 'var(--fg-2)', fontWeight: on ? 600 : 450 }}>
              <span style={{ color: on ? 'var(--accent)' : 'var(--fg-3)', display: 'inline-flex' }}>{q.icon(16)}</span>
              <span style={{ flex: 1 }}>{q.label}</span>
              {q.count != null && <span style={{ fontSize: 11.5, color: 'var(--fg-4)', fontVariantNumeric: 'tabular-nums' }}>{q.count}</span>}
            </button>
            </DropRow>
          );
        })}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', padding: '16px 10px 6px' }}>
        <span style={{ flex: 1, fontSize: 12, fontWeight: 650, color: 'var(--fg-3)' }}>Ordner</span>
        <button onClick={onNewFolder} title="Neuer Ordner" aria-label="Neuer Ordner" style={{ width: 24, height: 24, borderRadius: 7, border: 'none', background: 'var(--surface-hi)', color: 'var(--fg-2)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.plus(13)}</button>
      </div>
      <div className="nyza-tree" style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 2 }}>
        {(byParent[0] || []).map((f) => row(f, 0))}
        <button onClick={onNewFolder} style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', height: 36, marginTop: 8, padding: '0 12px', borderRadius: 'var(--r-sm)', border: '1.5px dashed var(--border-hi)', background: 'transparent', color: 'var(--fg-3)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13 }}>
          <span style={{ width: 20, height: 20, borderRadius: '50%', background: 'color-mix(in oklab, var(--accent) 18%, transparent)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.plus(12)}</span>
          Neuer Ordner
        </button>
      </div>
      <div style={{ marginTop: 12, padding: '12px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <span style={{ fontSize: 12, fontWeight: 560 }}>Speicher</span>
          <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>{humanSize(used)} / {humanSize(quota)}</span>
        </div>
        <div style={{ height: 5, borderRadius: 3, background: 'var(--border)', overflow: 'hidden' }}>
          <div style={{ width: pct + '%', height: '100%', background: 'var(--accent-grad)' }}/>
        </div>
      </div>
    </div>
  );
}

// ───── Mobile bottom nav + FAB + "more" sheet ──────────────────────────────
function MobileNav({ active, onNavigate, onUpload, onMore }) {
  const items = [
    { id: 'files', label: 'Dateien', icon: Ic.home },
    { id: 'links', label: 'Links', icon: Ic.link },
    { id: '__upload__' },
    { id: 'apps', label: 'Apps', icon: Ic.grid },
    { id: '__more__', label: 'Mehr', icon: Ic.more },
  ];
  return (
    <nav className="nyza-bottomnav" aria-label="Hauptnavigation" style={{
      position: 'fixed', left: 12, right: 12, bottom: 'calc(12px + env(safe-area-inset-bottom))', height: 64, zIndex: 80,
      borderRadius: 32, padding: '0 8px', display: 'flex', alignItems: 'center', justifyContent: 'space-around',
      background: 'var(--surface)', border: '1px solid var(--border-hi)',
      backdropFilter: 'blur(30px) saturate(180%)', WebkitBackdropFilter: 'blur(30px) saturate(180%)',
      boxShadow: '0 1px 0 var(--inner-hi) inset, 0 20px 40px -10px rgba(0,0,0,0.4)',
    }}>
      {items.map((it) => it.id === '__upload__' ? (
        <button key="up" onClick={onUpload} aria-label="Hinzufügen" className="nyza-bnav-fab" style={{
          width: 52, height: 52, borderRadius: 26, border: 'none', cursor: 'pointer',
          background: 'var(--accent-grad)', color: '#fff',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 1px 0 rgba(255,255,255,0.3) inset, 0 8px 24px -4px var(--accent-glow)',
        }}>{Ic.plus(24)}</button>
      ) : (
        <button key={it.id} onClick={() => it.id === '__more__' ? onMore() : onNavigate({ name: it.id })} aria-label={it.label} aria-current={active === it.id ? 'page' : undefined} className="nyza-bnav-item" style={{
          background: 'none', border: 'none', cursor: 'pointer', flex: 1,
          display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3,
          color: active === it.id ? 'var(--accent)' : 'var(--fg-3)', fontSize: 9.5, fontWeight: 540,
        }}>
          {it.icon(20)}<span className="nyza-bnav-label">{it.label}</span>
        </button>
      ))}
    </nav>
  );
}

// Phone pop-up card: centred, X top right, Escape/backdrop closes. Replaces the bottom sheets,
// which floated above Safari's toolbar and whose grab bar couldn't be swiped.
function PopCard({ title, header, onClose, children, maxWidth = 420 }) {
  useEffect(() => { const k = (e) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  return (
    <div className="nyza-modal-backdrop" onClick={onClose} style={{ zIndex: 90 }}>
      <Glass role="dialog" aria-modal="true" aria-label={title} className="nyza-popcard" style={{ width: '100%', maxWidth, borderRadius: 'var(--r-xl)', padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '16px 14px 12px 18px' }}>
          <div style={{ flex: 1, minWidth: 0 }}>{header || <div style={{ fontSize: 16, fontWeight: 650 }}>{title}</div>}</div>
          <IconBtn size={36} title="Schließen" onClick={onClose} style={{ borderRadius: 999, flexShrink: 0, border: '1px solid var(--border)' }}>{Ic.close(17)}</IconBtn>
        </div>
        <div style={{ overflowY: 'auto', minHeight: 0, padding: '0 12px 14px' }}>{children}</div>
      </Glass>
    </div>
  );
}

const MOD = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Strg';
const KEY_GROUPS = [
  ['Überall', [[[MOD, 'K', 'oder', '/'], 'Suche öffnen'], [['?'], 'Diese Übersicht']]],
  ['Dateien & Ordner', [
    [['N'], 'Neuer Ordner'], [['U'], 'Dateien hochladen'], [[MOD, 'A'], 'Alles auswählen'], [['Esc'], 'Auswahl aufheben'],
    [['Entf'], 'In den Papierkorb'], [[MOD, 'C'], 'Kopieren'], [[MOD, 'X'], 'Ausschneiden'], [[MOD, 'V'], 'Einfügen'],
    [['F2'], 'Umbenennen'], [['⇧', 'Aufziehen'], 'Zur Auswahl hinzufügen'],
  ]],
  ['Vorschau', [[['←', '→'], 'Vorherige / nächste Datei'], [['1', '2', '3'], 'Freigegeben / Auswahl / Überarbeiten'], [['0'], 'Markierung entfernen'], [['Esc'], 'Schließen']]],
];
function KeysHelp({ onClose }) {
  return (
    <PopCard title="Tastenkürzel" onClose={onClose} maxWidth={460}>
      {KEY_GROUPS.map(([group, rows]) => (
        <div key={group} style={{ padding: '4px 6px 10px' }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-3)', padding: '6px 0' }}>{group}</div>
          {rows.map(([keys, label]) => (
            <div key={group + label + keys.join()} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '6px 0', fontSize: 13.5 }}>
              <span style={{ flex: 1 }}>{label}</span>
              <span style={{ display: 'inline-flex', gap: 4 }}>{keys.map((k) => k === 'oder' ? <span key={k} style={{ fontSize: 12, color: 'var(--fg-4)', alignSelf: 'center' }}>oder</span> : <kbd key={k} className="nyza-kbd">{k}</kbd>)}</span>
            </div>
          ))}
        </div>
      ))}
    </PopCard>
  );
}

function MoreSheet({ user, theme, onTheme, onNavigate, onAccount, onLogout, onClose }) {
  const go = (fn) => () => { fn(); onClose(); };
  const tile = (icon, label, onClick) => (
    <button type="button" onClick={go(onClick)} className="nyza-pop-tile">
      <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>{icon}</span>
      <span>{label}</span>
    </button>
  );
  const row = (icon, label, onClick, danger) => (
    <button type="button" onClick={go(onClick)} className={'nyza-pop-row' + (danger ? ' is-danger' : '')}>
      <span className="nyza-pop-row-ic">{icon}</span>
      <span style={{ flex: 1 }}>{label}</span>
      {!danger && <span style={{ color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.chevronR(15)}</span>}
    </button>
  );
  return (
    <PopCard title="Menü" onClose={onClose} header={
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <div style={{ width: 40, height: 40, borderRadius: '50%', flexShrink: 0, background: 'linear-gradient(135deg, oklch(0.72 0.16 60), oklch(0.55 0.2 25))', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 600, fontSize: 14 }}>{(user?.name || '?').slice(0, 2).toUpperCase()}</div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 650, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{user?.name}</div>
          <div style={{ fontSize: 12.5, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{user?.email}</div>
        </div>
      </div>
    }>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 10 }}>
        {tile(Ic.users(18), 'Mit mir geteilt', () => onNavigate({ name: 'shared-with-me' }))}
        {tile(Ic.star(18), 'Favoriten', () => onNavigate({ name: 'favorites' }))}
        {tile(Ic.clock(18), 'Aktivität', () => onNavigate({ name: 'activity' }))}
        {tile(Ic.trash(18), 'Papierkorb', () => onNavigate({ name: 'trash' }))}
      </div>
      <div className="nyza-pop-group">
        {row(Ic.user(17), 'Profil', () => onAccount('profile'))}
        {row(Ic.shield(17), 'Sicherheit & 2FA', () => onAccount('security'))}
        {row(theme === 'dark' ? Ic.sun(17) : Ic.moon(17), theme === 'dark' ? 'Helles Design' : 'Dunkles Design', onTheme)}
        {row(Ic.cog(17), 'Alle Einstellungen', () => onAccount(null))}
      </div>
      <div className="nyza-pop-group" style={{ marginTop: 8 }}>
        {row(Ic.logout(17), 'Abmelden', onLogout, true)}
      </div>
    </PopCard>
  );
}

function FabSheet({ onCreateFolder, onUploadFiles, onUploadFolder, onClose }) {
  return (
    <PopCard title="Hinzufügen" onClose={onClose}>
      <div className="nyza-pop-group">
        {[
          { icon: Ic.upload(19), label: 'Dateien hochladen', sub: 'Fotos, Videos, Dokumente von diesem Gerät', onClick: onUploadFiles },
          { icon: Ic.folder(19), label: 'Ordner erstellen', sub: 'Neuen Ordner anlegen', onClick: onCreateFolder },
          { icon: Ic.folderUp(19), label: 'Ordner hochladen', sub: 'Ordner samt Unterordnern', onClick: onUploadFolder },
        ].map(({ icon, label, sub, onClick }) => (
          <button key={label} type="button" onClick={() => { onClick(); onClose(); }} className="nyza-pop-row" style={{ height: 'auto', padding: '12px' }}>
            <span className="nyza-pop-row-ic" style={{ width: 40, height: 40, borderRadius: 12, background: 'var(--surface-hi)', color: 'var(--accent)', justifyContent: 'center' }}>{icon}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 15, fontWeight: 600 }}>{label}</span>
              <span style={{ display: 'block', fontSize: 12.5, color: 'var(--fg-3)', marginTop: 1 }}>{sub}</span>
            </span>
          </button>
        ))}
      </div>
    </PopCard>
  );
}

// ───── Top bar ─────────────────────────────────────────────────────────────
/** Bell at the top right: first open / first download of a link, invoices due soon or overdue. */
function NotificationBell() {
  const [data, setData] = useState({ items: [], unread: 0 });
  const [open, setOpen] = useState(false);
  const load = () => API.notifications().then(setData).catch(() => {});
  useEffect(() => { load(); loadWatched(); const t = setInterval(load, 120000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!open) return;
    const k = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);
  const toggle = () => {
    setOpen(!open);
    // The badge clears; the dots in the list stay until the next load so you still see what was new.
    if (!open && data.unread) API.notificationsSeen().then(() => setData((d) => ({ ...d, unread: 0 }))).catch(() => {});
  };
  const go = (it) => {
    setOpen(false);
    window.dispatchEvent(new CustomEvent('nyza-go', { detail: it.link.type === 'invoice' ? { name: 'app-accounting', doc: it.link.id } : it.link.type === 'folder' ? { name: 'folder', id: it.link.id } : { name: 'links' } }));
  };
  const look = { watch: [Ic.bell, 'var(--accent)'], open: [Ic.eye, 'var(--accent)'], download: [Ic.download, 'var(--accent)'], due: [Ic.clock, '#eab308'], overdue: [Ic.clock, '#ef4444'], extend: [Ic.clock, 'var(--accent)'] };
  const extend = async (it) => { // one click: 14 more days from today
    const d = new Date(Date.now() + 14 * 86400000);
    try { await API.updateShare(it.link.id, { expires_at: d.toISOString().slice(0, 10) + ' 23:59:59' }); toast('Link bis ' + d.toLocaleDateString('de-AT') + ' verlängert', 'success'); load(); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div className="nyza-bell" style={{ position: 'relative', flexShrink: 0 }}>
      <IconBtn size={36} title="Mitteilungen" aria-expanded={open} onClick={toggle} style={{ borderRadius: 999, position: 'relative' }}>
        {Ic.bell(17)}
        {data.unread > 0 && <span className="nyza-bell-badge">{data.unread > 9 ? '9+' : data.unread}</span>}
      </IconBtn>
      {open && <>
        <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 80 }}/>
        <div role="dialog" aria-label="Mitteilungen" className="nyza-bell-panel">
          <div style={{ fontSize: 14, fontWeight: 650, padding: '6px 8px 8px' }}>Mitteilungen</div>
          {data.items.length === 0 ? (
            <div style={{ padding: '18px 8px 22px', textAlign: 'center', fontSize: 13, color: 'var(--fg-3)', lineHeight: 1.5 }}>
              Nichts Neues.<br/>Hier steht, wenn ein Kunde einen Link zum ersten Mal öffnet oder lädt und wenn Rechnungen fällig werden.
            </div>
          ) : data.items.map((it) => {
            const [icon, color] = look[it.kind] || look.open;
            return (
              <button key={it.kind + it.link.type + it.link.id} type="button" onClick={() => go(it)} className="nyza-bell-item">
                <span style={{ color, display: 'inline-flex', marginTop: 1 }}>{icon(16)}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 13.5, fontWeight: it.unread ? 600 : 450 }}>{it.title}</span>
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{it.detail || timeAgo(it.at.replace(' ', 'T'))}</span>
                  {it.kind === 'extend' && <span role="button" tabIndex={0} onKeyDown={pressKey} onClick={(e) => { e.stopPropagation(); extend(it); }} style={{ display: 'inline-block', marginTop: 6, padding: '4px 10px', borderRadius: 999, background: 'var(--accent-grad)', color: '#fff', fontSize: 12, fontWeight: 600 }}>+14 Tage verlängern</span>}
                </span>
                {it.unread && <span aria-label="neu" style={{ width: 8, height: 8, borderRadius: 999, background: 'var(--accent)', marginTop: 6, flexShrink: 0 }}/>}
              </button>
            );
          })}
        </div>
      </>}
    </div>
  );
}

function TopBar({ crumbs = ['Meine Dateien'], view, onView, onSearch, search, sort, onSort, selectMode, onSelectMode, right }) {
  // When the path is squeezed, keep its end (the folder you're in) in view, not the start.
  const crumbsRef = useRef(null);
  useEffect(() => { const el = crumbsRef.current; if (!el) return; el.scrollLeft = el.scrollWidth; el.classList.toggle('nyza-crumbs-cut', el.scrollLeft > 0); });
  return (
    <div className="nyza-topbar" style={{
      height: 64, padding: '0 28px', display: 'flex', alignItems: 'center', gap: 10,
      borderBottom: '1px solid var(--border)', flexShrink: 0,
      background: 'var(--surface-2)', backdropFilter: 'blur(20px)',
    }}>
      {crumbs.length > 1 && (
        <IconBtn size={34} title="Zurück" onClick={() => { try { history.back(); } catch {} }}
          style={{ flexShrink: 0, border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(17)}</IconBtn>
      )}
      <div className="nyza-brand-m" style={{ display: 'none', alignItems: 'center', minWidth: 0 }}>
        <BrandMark size={15}/>
      </div>
      <div ref={crumbsRef} className={'nyza-crumbs' + (crumbs.length <= 1 ? ' nyza-crumbs-single' : '')} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 14, minWidth: 0, overflowX: 'auto' }}>
        {crumbs.map((c, i) => {
          const isLast = i === crumbs.length - 1;
          const label = typeof c === 'string' ? c : c.label;
          const onClick = typeof c === 'object' ? c.onClick : null;
          return (
            <React.Fragment key={i}>
              {i > 0 && <span style={{ color: 'var(--fg-4)' }}>{Ic.chevronR(12)}</span>}
              {onClick
                ? <button type="button" onClick={onClick} style={{ color: 'var(--fg-3)', fontWeight: 440, whiteSpace: 'nowrap', background: 'none', border: 0, padding: 0, font: 'inherit', cursor: 'pointer' }}>{label}</button>
                : <span aria-current={isLast ? 'page' : undefined} style={{ color: isLast ? 'var(--fg)' : 'var(--fg-3)', fontWeight: isLast ? 540 : 440, whiteSpace: 'nowrap' }}>{label}</span>}
            </React.Fragment>
          );
        })}
      </div>
      <div className="nyza-tb-spacer" style={{ flex: 1 }}/>
      {onSearch && (
        <div className="nyza-search" style={{
          display: 'flex', alignItems: 'center', gap: 10, height: 38, padding: '0 14px',
          borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)',
          flex: '0 1 280px', minWidth: 150, color: 'var(--fg-3)',
        }}>
          <span>{Ic.search(15)}</span>
          <input value={search || ''} onChange={(e) => onSearch(e.target.value)} aria-label="Suchen" placeholder="Suchen…" style={{
            flex: 1, border: 0, outline: 0, background: 'transparent', color: 'var(--fg)', fontSize: 13.5, fontFamily: 'inherit',
          }}/>
        </div>
      )}
      {sort && <SortControl sort={sort} onSort={onSort}/>}
      {onSelectMode && (
        <IconBtn className="nyza-selectbtn" active={!!selectMode} onClick={() => onSelectMode(!selectMode)} size={38}
          title={selectMode ? 'Auswahl beenden' : 'Auswählen'}
          style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.checkSquare(16)}</IconBtn>
      )}
      {view !== undefined && (
        <div className="nyza-viewtoggle" style={{ display: 'flex', gap: 2, padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          <IconBtn active={view === 'grid'} onClick={() => onView('grid')} size={32} title="Raster" aria-pressed={view === 'grid'} style={{ borderRadius: 999 }}>{Ic.grid(15)}</IconBtn>
          <IconBtn active={view === 'list'} onClick={() => onView('list')} size={32} title="Liste" aria-pressed={view === 'list'} style={{ borderRadius: 999 }}>{Ic.list(15)}</IconBtn>
        </div>
      )}
      {right && <div className="nyza-topbar-right" style={{ display: 'contents' }}>{right}</div>}
      <NotificationBell/>
    </div>
  );
}

function SortControl({ sort, onSort }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', off);
    return () => document.removeEventListener('pointerdown', off);
  }, []);
  const opts = [
    { id: 'date', label: 'Datum' },
    { id: 'name', label: 'Name' },
    { id: 'size', label: 'Größe' },
  ];
  const cur = opts.find((o) => o.id === sort.by) || opts[0];
  return (
    <div className="nyza-sortctl" ref={ref} style={{ position: 'relative' }}>
      <button onClick={() => setOpen((o) => !o)} title="Sortieren" style={{
        height: 38, padding: '0 12px', display: 'inline-flex', alignItems: 'center', gap: 7,
        borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)',
        color: 'var(--fg-2)', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
      }}>
        <span className="nyza-sort-ic">{Ic.sort(14)}</span>
        <span className="nyza-sort-label">{cur.label}</span>
        <span style={{ color: 'var(--fg-3)' }}>{sort.dir === 'asc' ? '↑' : '↓'}</span>
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: '100%', right: 0, marginTop: 6, zIndex: 30,
          background: 'var(--surface)', backdropFilter: 'blur(30px) saturate(180%)',
          WebkitBackdropFilter: 'blur(30px) saturate(180%)',
          border: '1px solid var(--border-hi)', borderRadius: 'var(--r-md)',
          boxShadow: '0 1px 0 var(--inner-hi) inset, 0 16px 40px rgba(0,0,0,0.35)',
          padding: 6, minWidth: 160,
        }}>
          {opts.map((o) => (
            <button key={o.id} onClick={() => { onSort({ by: o.id, dir: sort.by === o.id ? (sort.dir === 'desc' ? 'asc' : 'desc') : (o.id === 'name' ? 'asc' : 'desc') }); setOpen(false); }}
              style={{
                display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '8px 10px',
                borderRadius: 'var(--r-sm)', border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                fontSize: 13, textAlign: 'left',
                background: sort.by === o.id ? 'var(--surface-hi)' : 'transparent',
                color: sort.by === o.id ? 'var(--fg)' : 'var(--fg-2)',
              }}>
              <span style={{ flex: 1 }}>{o.label}</span>
              {sort.by === o.id && <span style={{ color: 'var(--accent)' }}>{sort.dir === 'asc' ? '↑' : '↓'}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// Folder colour palette (Google-Drive-style tags). Each entry drives the card
// gradient, glow and the swatch dot. `h` = oklch hues, `c` = chroma factor
// (gray uses near-zero). Legacy tones (aurora/sunset/mono) stay mapped.
const FOLDER_TONES = {
  violet: { label: 'Violett', h: [282, 265], c: 1 },
  blue:   { label: 'Blau',    h: [245, 255], c: 1 },
  teal:   { label: 'Türkis',  h: [195, 205], c: 1 },
  green:  { label: 'Grün',    h: [150, 158], c: 1 },
  yellow: { label: 'Gelb',    h: [95, 88],  c: 1 },
  orange: { label: 'Orange',  h: [55, 38],  c: 1 },
  red:    { label: 'Rot',     h: [25, 18],  c: 1 },
  pink:   { label: 'Pink',    h: [350, 338], c: 1 },
  gray:   { label: 'Grau',    h: [260, 260], c: 0.06 },
  // legacy values kept for older folders
  aurora: { label: 'Aurora',  h: [168, 200], c: 1 },
  sunset: { label: 'Sunset',  h: [30, 360],  c: 1 },
  mono:   { label: 'Mono',    h: [240, 260], c: 0.15 },
};
// Order shown in the colour picker.
const FOLDER_COLOR_KEYS = ['violet', 'blue', 'teal', 'green', 'yellow', 'orange', 'red', 'pink', 'gray'];
export function folderTone(key) { return FOLDER_TONES[key] || FOLDER_TONES.violet; }
function folderDot(key) { const t = folderTone(key); return `oklch(0.68 ${0.2 * t.c} ${t.h[0]})`; }
const FOLDER_SWATCHES = FOLDER_COLOR_KEYS.map((k) => ({ key: k, label: FOLDER_TONES[k].label, dot: folderDot(k) }));

// ───── Tags / labels ───────────────────────────────────────────────────────
const TAG_COLORS = {
  violet: { label: 'Violett', fg: '#7c3aed', bg: 'rgba(124,58,237,0.14)' },
  blue:   { label: 'Blau',    fg: '#2563eb', bg: 'rgba(37,99,235,0.14)' },
  teal:   { label: 'Türkis',  fg: '#0d9488', bg: 'rgba(13,148,136,0.14)' },
  green:  { label: 'Grün',    fg: '#16a34a', bg: 'rgba(22,163,74,0.14)' },
  amber:  { label: 'Bernstein', fg: '#d97706', bg: 'rgba(217,119,6,0.16)' },
  red:    { label: 'Rot',     fg: '#dc2626', bg: 'rgba(220,38,38,0.14)' },
  pink:   { label: 'Pink',    fg: '#db2777', bg: 'rgba(219,39,119,0.14)' },
  slate:  { label: 'Grau',    fg: '#64748b', bg: 'rgba(100,116,139,0.16)' },
};
const TAG_COLOR_KEYS = Object.keys(TAG_COLORS);
const tagColor = (c) => TAG_COLORS[c] || TAG_COLORS.violet;

function TagChip({ tag, onRemove, small }) {
  const c = tagColor(tag.color);
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 4,
      padding: small ? '1px 7px' : '2px 9px', borderRadius: 999,
      fontSize: small ? 10.5 : 12, fontWeight: 600, lineHeight: 1.5,
      color: c.fg, background: c.bg, whiteSpace: 'nowrap',
    }}>
      {tag.name}
      {onRemove && (
        <span onClick={(e) => { e.stopPropagation(); onRemove(); }} style={{ cursor: 'pointer', display: 'inline-flex', opacity: 0.7 }}>{Ic.close(11)}</span>
      )}
    </span>
  );
}

// Small inline row of chips for cards/rows. `ids` → resolved against `tags`.
function TagChips({ ids, tags, max = 4, small }) {
  if (!ids || !ids.length || !tags) return null;
  const byId = {}; tags.forEach((t) => { byId[t.id] = t; });
  const list = ids.map((id) => byId[id]).filter(Boolean);
  if (!list.length) return null;
  const shown = list.slice(0, max);
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
      {shown.map((t) => <TagChip key={t.id} tag={t} small={small}/>)}
      {list.length > max && <span style={{ fontSize: small ? 10 : 11, color: 'var(--fg-3)' }}>+{list.length - max}</span>}
    </div>
  );
}

// Modal to add/remove/create tags for one entity. selectedIds is a Set.
function TagPickerModal({ title = 'Tags', tags, selectedIds, onToggle, onCreate, onDelete, onClose }) {
  const [name, setName] = useState('');
  const [color, setColor] = useState('violet');
  const [manage, setManage] = useState(false);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    try { await onCreate(n, color); setName(''); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 24 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{title}</h2>
          {onDelete && (tags || []).length > 0 && <button onClick={() => setManage((m) => !m)} style={{ fontSize: 12, color: manage ? 'var(--accent)' : 'var(--fg-3)', background: 'none', border: 'none', cursor: 'pointer' }}>{manage ? 'Fertig' : 'Verwalten'}</button>}
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 18, maxHeight: 180, overflowY: 'auto' }}>
          {(tags || []).length === 0 && <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Noch keine Tags — leg unten einen an.</div>}
          {(tags || []).map((t) => {
            const on = selectedIds.has(t.id);
            const c = tagColor(t.color);
            return (
              <span key={t.id} style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 11px', borderRadius: 999,
                fontSize: 12.5, fontWeight: 600, cursor: manage ? 'default' : 'pointer',
                color: c.fg, background: on && !manage ? c.bg : 'transparent',
                border: '1.5px solid ' + (on && !manage ? c.fg : 'var(--border)'),
              }} onClick={() => { if (!manage) onToggle(t, !on); }}>
                {on && !manage && Ic.check(12)}{t.name}
                {manage && <span onClick={async (e) => { e.stopPropagation(); if (await confirmDialog({ title: 'Tag löschen?', message: `„${t.name}" wird überall entfernt.`, confirmLabel: 'Löschen', danger: true })) onDelete(t.id); }} style={{ cursor: 'pointer', display: 'inline-flex', opacity: 0.7 }}>{Ic.close(12)}</span>}
              </span>
            );
          })}
        </div>
        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
          <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 8 }}>Neuen Tag anlegen</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} aria-label="Tag-Name" placeholder="Tag-Name"
              style={{ flex: 1, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)' }}/>
            <Btn variant="primary" size="md" disabled={busy || !name.trim()} onClick={create} icon={busy ? Ic.loader(14) : Ic.plus(14)}>Anlegen</Btn>
          </div>
          <div style={{ display: 'flex', gap: 7, marginTop: 10 }}>
            {TAG_COLOR_KEYS.map((k) => (
              <span key={k} onClick={() => setColor(k)} title={TAG_COLORS[k].label} style={{
                width: 22, height: 22, borderRadius: '50%', cursor: 'pointer', background: TAG_COLORS[k].fg,
                border: '2px solid ' + (color === k ? 'var(--fg)' : 'transparent'), boxShadow: color === k ? '0 0 0 2px var(--bg)' : 'none',
              }}/>
            ))}
          </div>
        </div>
      </Glass>
    </div>
  );
}

// Loads the tag palette + the {entityId:[tagId]} map for one entity type and
// exposes optimistic create/toggle helpers. Shared by DMS and accounting views.
function useEntityTags(type, refreshTick) {
  const [tags, setTags] = useState([]);
  const [map, setMap] = useState({});
  const reload = useCallback(() => {
    API.tags().then((d) => setTags(d.tags || [])).catch(() => {});
    API.tagMap(type).then((d) => setMap(d.map || {})).catch(() => {});
  }, [type]);
  useEffect(() => { reload(); }, [reload, refreshTick]);
  const createTag = async (name, color) => {
    const d = await API.createTag(name, color);
    setTags((ts) => ts.some((t) => t.id === d.tag.id) ? ts : [...ts, d.tag].sort((a, b) => a.name.localeCompare(b.name)));
    return d.tag;
  };
  const toggle = async (entityId, tag, on) => {
    setMap((m) => {
      const cur = new Set(m[entityId] || []);
      on ? cur.add(tag.id) : cur.delete(tag.id);
      return { ...m, [entityId]: [...cur] };
    });
    try { on ? await API.assignTag(tag.id, type, entityId) : await API.unassignTag(tag.id, type, entityId); }
    catch (e) { toast(e.message, 'error'); reload(); }
  };
  const removeTag = async (tagId) => {
    setTags((ts) => ts.filter((t) => t.id !== tagId));
    setMap((m) => { const n = {}; for (const k in m) n[k] = (m[k] || []).filter((id) => id !== tagId); return n; });
    try { await API.deleteTag(tagId); } catch (e) { toast(e.message, 'error'); reload(); }
  };
  const idsFor = (entityId) => map[String(entityId)] || [];
  return { tags, map, reload, createTag, toggle, removeTag, idsFor };
}

// ───── Kebab menu (reusable) ───────────────────────────────────────────────
function KebabMenu({ items }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', off);
    return () => document.removeEventListener('pointerdown', off);
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative' }} onClick={(e) => e.stopPropagation()}>
      <button type="button" onClick={() => setOpen((o) => !o)} title="Mehr" aria-label="Mehr" aria-expanded={open} style={{ color: 'inherit', cursor: 'pointer', display: 'inline-flex', background: 'none', border: 0, padding: 2 }}>{Ic.more(16)}</button>
      {open && (
        <div style={{
          position: 'absolute', top: '100%', right: 0, marginTop: 6, zIndex: 40, minWidth: 180,
          background: 'var(--surface)', backdropFilter: 'blur(30px) saturate(180%)',
          WebkitBackdropFilter: 'blur(30px) saturate(180%)',
          border: '1px solid var(--border-hi)', borderRadius: 'var(--r-md)',
          boxShadow: '0 1px 0 var(--inner-hi) inset, 0 16px 40px rgba(0,0,0,0.35)', padding: 6,
        }}>
          {items.map((it, i) => (
            <button key={i} onClick={() => { setOpen(false); it.onClick(); }} style={{
              display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '9px 10px',
              borderRadius: 'var(--r-sm)', border: 'none', cursor: 'pointer', fontFamily: 'inherit',
              fontSize: 13, textAlign: 'left', background: 'transparent',
              color: it.danger ? 'var(--danger)' : 'var(--fg)',
            }}
            onMouseEnter={(e) => e.currentTarget.style.background = 'var(--surface-hi)'}
            onMouseLeave={(e) => e.currentTarget.style.background = 'transparent'}>
              <span style={{ color: it.danger ? 'var(--danger)' : 'var(--fg-3)', display: 'inline-flex' }}>{it.icon}</span>{it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ───── Folder card ─────────────────────────────────────────────────────────
function FolderCard({ folder, onClick, onShare, onDelete, onRename, onMove, onDropFiles, onContext, sharedBy, selecting, selected, onToggleSelect, dragSel }) {
  const t = folderTone(folder.tone);
  const [h0, h1] = t.h;
  const cc = t.c;
  const [dropOver, setDropOver] = useState(false);
  const clip = useClip();
  const isCut = clip?.mode === 'cut' && clip.folders.includes(folder.id);
  const meta = ((folder.item_count || 0) === 1 ? '1 Datei' : (folder.item_count || 0) + ' Dateien') + (folder.total_size > 0 ? ' · ' + humanSize(folder.total_size) : '');
  const chip = { width: 24, height: 24, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(255,255,255,0.18)', color: '#fff', backdropFilter: 'blur(6px)', flexShrink: 0 };
  return (
    // A real folder shape: back tab + two sheets peeking out + the coloured front with the info on it.
    <div data-folder-card data-folder-id={sharedBy ? undefined : folder.id} role="button" tabIndex={0} onKeyDown={pressKey} aria-label={folder.name} title={folder.name + ' · ' + meta + ' · geändert ' + timeAgo(folder.updated_at)}
      onClick={selecting && onToggleSelect ? () => onToggleSelect(folder.id) : onClick}
      onContextMenu={onContext ? (e) => { e.preventDefault(); e.stopPropagation(); onContext(folder, e); } : undefined}
      className="nyza-folder" style={{
        position: 'relative', height: 132, cursor: 'pointer', borderRadius: 18, opacity: isCut ? 0.45 : 1,
        outline: selected ? '3px solid var(--accent)' : 'none', outlineOffset: 3,
        transition: 'transform .25s cubic-bezier(.2,.8,.2,1)',
      }}
      draggable={!!onDropFiles}
      onDragStart={onDropFiles ? (e) => {
        // a selected folder drags the whole selection (folders and files), otherwise just itself
        const sel = selected && dragSel ? dragSel() : null;
        const fos = sel ? sel.folders : [folder.id], fis = sel ? sel.files : [];
        e.dataTransfer.setData(DND_FOLDERS, JSON.stringify(fos));
        if (fis.length) e.dataTransfer.setData(DND_FILES, JSON.stringify(fis));
        e.dataTransfer.effectAllowed = 'move';
        if (fos.length + fis.length > 1) dragGhost(e, dragLabel(fis.length, fos.length));
      } : undefined}
      onDragOver={onDropFiles ? (e) => { if (dndHas(e)) { e.preventDefault(); setDropOver(true); } } : undefined}
      onDragLeave={onDropFiles ? () => setDropOver(false) : undefined}
      onDrop={onDropFiles ? (e) => { e.preventDefault(); e.stopPropagation(); setDropOver(false); moveDropped(folder.id, dndRead(e), folder.name); } : undefined}
      onMouseEnter={(e) => { e.currentTarget.style.transform = 'translateY(-3px)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.transform = 'translateY(0)'; }}>
      <div style={{ position: 'absolute', top: 0, left: 0, width: '46%', height: 28, borderRadius: '13px 13px 0 0', background: `oklch(0.42 ${0.13 * cc} ${h0} / 0.95)` }}/>
      <div className="nyza-folder-sheet" style={{ position: 'absolute', top: 9, left: '22%', right: '8%', height: 36, borderRadius: 10, background: `color-mix(in oklab, #fff 72%, oklch(0.7 ${0.15 * cc} ${h0}))`, transform: 'rotate(-3deg)', boxShadow: '0 2px 6px rgba(0,0,0,0.12)' }}/>
      <div className="nyza-folder-sheet" style={{ position: 'absolute', top: 14, left: '14%', right: '15%', height: 36, borderRadius: 10, background: '#fafafc', boxShadow: '0 2px 6px rgba(0,0,0,0.12)' }}/>
      <div style={{
        position: 'absolute', top: 22, left: 0, right: 0, bottom: 0, borderRadius: '0 16px 16px 16px', padding: '10px 12px 11px',
        display: 'flex', flexDirection: 'column', color: '#fff', overflow: 'hidden',
        background: `linear-gradient(150deg, oklch(0.6 ${0.17 * cc} ${h0} / 0.94), oklch(0.43 ${0.15 * cc} ${h1} / 0.97))`,
        boxShadow: dropOver ? '0 0 0 3px var(--accent), 0 14px 30px -14px rgba(0,0,0,0.5)' : '0 1px 0 rgba(255,255,255,0.28) inset, 0 14px 30px -16px rgba(0,0,0,0.45)',
        backdropFilter: 'blur(14px) saturate(150%)', WebkitBackdropFilter: 'blur(14px) saturate(150%)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {onToggleSelect && (selecting || selected) ? (
            <div onClick={(e) => { e.stopPropagation(); onToggleSelect(folder.id); }} title="Auswählen" style={{ ...chip, cursor: 'pointer', background: selected ? '#fff' : 'rgba(255,255,255,0.18)', color: selected ? 'var(--accent)' : '#fff', border: '2px solid rgba(255,255,255,0.85)' }}>{selected && Ic.check(14)}</div>
          ) : (
            <div style={chip}>{folder.kind === 'gallery' ? Ic.fileImg(14) : Ic.folder(14)}</div>
          )}
          {!!folder.pinned && !selecting && <div style={chip} title="Angepinnt">{Ic.pin(12)}</div>}
          {!!folder.locked && <div style={chip} title="Gesperrt">{Ic.lock(12)}</div>}
          {!!folder.encrypted && <div style={chip} title="Verschlüsselt">{Ic.shield(12)}</div>}
          <span style={{ flex: 1 }}/>
          {folder.kind === 'gallery' && <span style={{ fontSize: 10.5, fontWeight: 600, padding: '3px 8px', borderRadius: 999, background: 'rgba(255,255,255,0.2)' }}>Galerie</span>}
          {onContext ? (
            <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label={'Mehr zu ' + folder.name} title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); onContext(folder, { clientX: b.right, clientY: b.bottom, preventDefault() {}, stopPropagation() {} }); }}
              style={{ color: 'rgba(255,255,255,0.9)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0, padding: 2 }}>{Ic.more(16)}</span>
          ) : (onShare || onDelete || onRename || onMove) && (
            <span style={{ color: 'rgba(255,255,255,0.9)' }}><KebabMenu items={[
              ...(onRename ? [{ label: 'Umbenennen', icon: Ic.fileGen(15), onClick: onRename }] : []),
              ...(onMove ? [{ label: 'Verschieben', icon: Ic.folder(15), onClick: onMove }] : []),
              ...(onShare ? [{ label: 'Teilen', icon: Ic.share(15), onClick: onShare }] : []),
              ...(onDelete ? [{ label: 'Löschen', icon: Ic.trash(15), onClick: onDelete, danger: true }] : []),
            ]}/></span>
          )}
        </div>
        <div style={{ flex: 1 }}/>
        <div style={{ fontSize: 13.5, fontWeight: 650, lineHeight: 1.25, letterSpacing: -0.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textShadow: '0 1px 8px rgba(0,0,0,0.18)' }}>{folder.name}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: 'rgba(255,255,255,0.8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{meta}</span>
          {sharedBy && (
            <span title={'Geteilt von ' + sharedBy} style={{ width: 24, height: 24, borderRadius: '50%', flexShrink: 0, border: '2px solid rgba(255,255,255,0.9)', background: 'linear-gradient(135deg, oklch(0.72 0.16 60), oklch(0.55 0.2 25))', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 9, fontWeight: 700 }}>{sharedBy.slice(0, 2).toUpperCase()}</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ───── File tile (grid) with real thumbnail + selection ────────────────────
function FileTile({ file, selected, selecting, onActivate, onContext, onToggleSelect, onToggleStar, tagIds, tags }) {
  const [imgOk, setImgOk] = useState(true);
  const isImage = file.kind === 'image' && imgOk;
  const isNew = !!file.uploader_name;
  const starred = !!file.starred;
  const clip = useClip();
  const isCut = clip?.mode === 'cut' && clip.files.includes(file.id); // shown faded until it is pasted
  return (
    <div className="nyza-tile" role="button" tabIndex={0} onKeyDown={pressKey} aria-label={file.name} style={{
      opacity: isCut ? 0.45 : 1,
      borderRadius: 'var(--r-md)', background: 'var(--surface)',
      border: '1px solid ' + (selected ? 'var(--accent)' : 'var(--border)'),
      overflow: 'hidden', cursor: 'pointer', position: 'relative',
      boxShadow: selected ? '0 0 0 3px var(--accent-glow)' : '0 1px 0 var(--inner-hi) inset',
      transition: 'all .2s',
    }}
    onClick={(e) => onActivate(e)}
    onContextMenu={onContext ? (e) => onContext(e) : undefined}>
      <div style={{ aspectRatio: '4/3', position: 'relative', background: 'var(--surface-hi)' }}>
        {specialKind(file.name) && file.kind !== 'video' && file.kind !== 'pdf' ? (
          <PosterThumb file={file} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            placeholder={<FileIcon kind={file.kind} size={26} tint={file.hue}/>}
            fallback={<div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6 }}><FileIcon kind={file.kind} size={26} tint={file.hue}/><span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.6, color: 'var(--fg-3)' }}>{file.name.split('.').pop().toUpperCase()}</span></div>}/>
        ) : isImage ? (
          <img src={API.thumbUrl(file.id)} alt={file.name} loading="lazy"
            onError={() => setImgOk(false)}
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/>
        ) : file.kind === 'video' ? (
          <VideoThumb file={file} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/>
        ) : (
          file.kind === 'pdf' ? (
            <PdfThumb file={file} style={{ width: '100%', height: '100%', display: 'block' }}/>
          ) : (
            <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
              <FileIcon kind={file.kind} size={26} tint={file.hue}/>
              <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.6, color: 'var(--fg-3)' }}>{(file.name.includes('.') ? file.name.split('.').pop() : file.kind || '').toUpperCase().slice(0, 5)}</span>
            </div>
          )
        )}
        {file.kind === 'video' && (
          <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
            <div style={{ width: 40, height: 40, borderRadius: '50%', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <svg width="14" height="14" viewBox="0 0 14 14" fill="#fff"><path d="M3 1l9 6-9 6z"/></svg>
            </div>
          </div>
        )}
        {file.label && (
          <div style={{ position: 'absolute', bottom: 8, left: 8, width: 12, height: 12, borderRadius: '50%', background: file.label === 'red' ? '#ef4444' : file.label === 'yellow' ? '#eab308' : '#22c55e', boxShadow: '0 1px 4px rgba(0,0,0,0.5)', border: '1.5px solid rgba(255,255,255,0.7)' }}/>
        )}
        {/* selection checkbox */}
        <div onClick={(e) => { e.stopPropagation(); onToggleSelect(); }}
          style={{
            position: 'absolute', top: 8, left: 8, width: 22, height: 22, borderRadius: 6,
            border: '2px solid ' + (selected ? 'transparent' : 'rgba(255,255,255,0.7)'),
            background: selected ? 'var(--accent-grad)' : 'rgba(0,0,0,0.35)',
            display: (selected || selecting) ? 'flex' : 'none',
            alignItems: 'center', justifyContent: 'center', color: '#fff',
            boxShadow: selected ? '0 2px 8px var(--accent-glow)' : 'none',
          }}
          className="file-checkbox">
          {selected && Ic.check(13)}
        </div>
        {!!file.pinned && !selected && (
          <div style={{ position: 'absolute', top: 8, left: 8, color: 'var(--accent)', background: 'rgba(0,0,0,0.45)', borderRadius: 999, width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center', backdropFilter: 'blur(6px)' }}
            title="Angepinnt">{Ic.pin(11)}</div>
        )}
        {isNew && !selected && (
          <div style={{
            position: 'absolute', top: 8, right: 8, padding: '2px 7px', borderRadius: 999,
            fontSize: 9, fontWeight: 700, letterSpacing: 0.4, background: 'var(--accent-grad)', color: '#fff',
            textTransform: 'uppercase', boxShadow: '0 2px 8px var(--accent-glow)',
          }}>Neu</div>
        )}
        {onToggleStar && !isNew && (
          <div className="file-star" onClick={(e) => { e.stopPropagation(); onToggleStar(); }}
            title={starred ? 'Favorit entfernen' : 'Zu Favoriten'}
            style={{
              position: 'absolute', top: 6, right: 6, width: 26, height: 26, borderRadius: 999,
              display: 'flex', opacity: starred ? 1 : 0, alignItems: 'center', justifyContent: 'center',
              background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(8px)',
              color: starred ? 'oklch(0.82 0.16 85)' : '#fff', cursor: 'pointer',
            }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill={starred ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"><path d="m12 3 2.7 6.1 6.6.6-5 4.4 1.5 6.5L12 17.3 6.2 20.6l1.5-6.5-5-4.4 6.6-.6L12 3z"/></svg>
          </div>
        )}
      </div>
      <div style={{ padding: '8px 10px 9px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ flex: 1, fontSize: 12.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</div>
          {onContext && (
            <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label={'Mehr zu ' + file.name} className="file-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); onContext({ clientX: b.right, clientY: b.bottom, preventDefault() {}, stopPropagation() {} }); }}
              style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
          )}
        </div>
        <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 2, display: 'flex', justifyContent: 'space-between' }}>
          <span>{humanSize(file.size)}</span>
          <span>{timeAgo(file.created_at)}</span>
        </div>
        {file.uploader_name && (
          <div style={{ fontSize: 10.5, color: 'var(--accent)', marginTop: 3, display: 'flex', alignItems: 'center', gap: 4 }}>
            {Ic.inbox(11)} von {file.uploader_name}
          </div>
        )}
        {tagIds && tagIds.length > 0 && (
          <div style={{ marginTop: 6 }}><TagChips ids={tagIds} tags={tags} max={3} small/></div>
        )}
      </div>
    </div>
  );
}

// ───── File grid + list (reusable) ─────────────────────────────────────────
function FileGrid({ files, selected, onOpen, onToggleSelect, onDragSelect, onToggleStar, onDragFiles, onContext, selectMode, tagLookup, tags, lasso = true, selectedFolders }) {
  const selecting = selected.size > 0 || !!selectMode;
  const wrapRef = useRef(null);
  const lastIdx = useRef(null);

  // Click handling: plain = open; cmd/ctrl = toggle one; shift = range from the
  // last clicked; in select-mode any tap toggles. Mirrors desktop file managers.
  const activate = (f, idx, e) => {
    if (e.metaKey || e.ctrlKey) {
      onToggleSelect(f.id); lastIdx.current = idx; return;
    }
    if (e.shiftKey && lastIdx.current != null && onDragSelect) {
      const [a, b] = [lastIdx.current, idx].sort((x, y) => x - y);
      const range = new Set(selected);
      for (let i = a; i <= b; i++) range.add(files[i].id);
      onDragSelect(range); return;
    }
    if (selecting) { onToggleSelect(f.id); lastIdx.current = idx; return; }
    onOpen(f);
  };
  const context = (f, idx, e) => {
    e.preventDefault(); e.stopPropagation();
    // Right-clicking a file outside the current selection selects just it.
    if (onContext) onContext(f, e, () => { if (!selected.has(f.id)) { onDragSelect ? onDragSelect(new Set([f.id])) : onToggleSelect(f.id); } });
  };
  const [rect, setRect] = useState(null); // rubber-band {l,t,w,h} in container coords
  const drag = useRef(null);

  // The rubber band also starts on the empty page around the grid (the scroll area),
  // not just in the thin gaps between tiles. Controls, tiles and folders keep their own clicks.
  useEffect(() => {
    const root = wrapRef.current && wrapRef.current.closest('[data-scroll]');
    if (!root || !onDragSelect || !lasso) return; // pages with useLasso handle folders + files themselves
    const fn = (e) => { if (!wrapRef.current.contains(e.target)) onPointerDown(e); };
    root.addEventListener('pointerdown', fn);
    return () => root.removeEventListener('pointerdown', fn);
  });
  const onPointerDown = (e) => {
    if (e.button !== 0 || !onDragSelect || !lasso || e.pointerType === 'touch') return;
    if (e.target.closest('[data-fid], [data-folder-card], button, a, input, select, textarea, label, [role="button"], [contenteditable="true"]')) return;
    e.preventDefault();
    document.body.style.userSelect = 'none';
    const box = wrapRef.current.getBoundingClientRect();
    drag.current = { ox: box.left, oy: box.top, sx: e.clientX, sy: e.clientY, base: new Set(selected) };
    setRect({ l: e.clientX - box.left, t: e.clientY - box.top, w: 0, h: 0 });
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const onMove = (e) => {
    const d = drag.current; if (!d) return;
    const l = Math.min(d.sx, e.clientX), t = Math.min(d.sy, e.clientY);
    const r = Math.max(d.sx, e.clientX), b = Math.max(d.sy, e.clientY);
    setRect({ l: l - d.ox, t: t - d.oy, w: r - l, h: b - t });
    const ids = new Set(d.base);
    wrapRef.current.querySelectorAll('[data-fid]').forEach((el) => {
      const bb = el.getBoundingClientRect();
      const hit = bb.right >= l && bb.left <= r && bb.bottom >= t && bb.top <= b;
      if (hit) ids.add(Number(el.dataset.fid));
    });
    onDragSelect(ids);
  };
  const onUp = () => {
    drag.current = null; setRect(null); document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
  };

  return (
    <div ref={wrapRef} onPointerDown={onPointerDown} style={{ position: 'relative' }}>
      <div className="file-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)' }}>
        {files.map((f, idx) => (
          <div data-fid={f.id} key={f.id}
            draggable={!!onDragFiles}
            onDragStart={(e) => {
              if (!onDragFiles) return;
              // drag the whole selection if this file is part of it, else just this one
              const inSel = selected.has(f.id);
              const ids = inSel && selected.size > 1 ? [...selected] : [f.id];
              const fos = inSel && selectedFolders ? [...selectedFolders] : [];
              e.dataTransfer.setData(DND_FILES, JSON.stringify(ids));
              if (fos.length) e.dataTransfer.setData(DND_FOLDERS, JSON.stringify(fos));
              e.dataTransfer.effectAllowed = 'move';
              if (ids.length + fos.length > 1) dragGhost(e, dragLabel(ids.length, fos.length));
              onDragFiles(ids);
            }}>
            <FileTile file={f}
              selected={selected.has(f.id)} selecting={selecting}
              tagIds={tagLookup ? tagLookup(f.id) : null} tags={tags}
              onActivate={(e) => activate(f, idx, e)}
              onContext={onContext ? (e) => context(f, idx, e) : null}
              onToggleSelect={() => onToggleSelect(f.id)}
              onToggleStar={onToggleStar ? () => onToggleStar(f) : null}/>
          </div>
        ))}
      </div>
      {rect && rect.w > 3 && rect.h > 3 && (
        <div style={{
          position: 'absolute', left: rect.l, top: rect.t, width: rect.w, height: rect.h,
          background: 'color-mix(in oklab, var(--accent) 18%, transparent)',
          border: '1px solid var(--accent)', borderRadius: 6, pointerEvents: 'none', zIndex: 5,
        }}/>
      )}
    </div>
  );
}

const KIND_META = {
  image: { label: 'Bilder', color: 'oklch(0.70 0.17 280)' },
  video: { label: 'Videos', color: 'oklch(0.72 0.16 30)' },
  pdf:   { label: 'PDFs',   color: 'oklch(0.70 0.17 25)' },
  audio: { label: 'Audio',  color: 'oklch(0.74 0.16 145)' },
  doc:   { label: 'Dokumente', color: 'oklch(0.72 0.14 220)' },
};
function StorageBreakdown({ stats }) {
  const total = stats.storage_used || 1;
  const kinds = Object.keys(KIND_META).filter((k) => stats.by_kind[k]?.size > 0);
  if (kinds.length === 0) return null;
  return (
    <div style={{ marginBottom: 28, padding: '16px 18px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 540 }}>Speicher-Aufschlüsselung</span>
        <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{humanSize(stats.storage_used)} belegt</span>
      </div>
      <div style={{ display: 'flex', height: 12, borderRadius: 6, overflow: 'hidden', background: 'var(--surface-hi)' }}>
        {kinds.map((k) => (
          <div key={k} title={KIND_META[k].label} style={{ width: (stats.by_kind[k].size / total * 100) + '%', background: KIND_META[k].color }}/>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', marginTop: 12 }}>
        {kinds.map((k) => (
          <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--fg-2)' }}>
            <span style={{ width: 10, height: 10, borderRadius: 3, background: KIND_META[k].color }}/>
            {KIND_META[k].label}
            <span style={{ color: 'var(--fg-3)' }}>{humanSize(stats.by_kind[k].size)} · {stats.by_kind[k].count}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// A standalone file list view (Favoriten) — fetches via `fetcher`, supports
// open + star, no folder chrome.
function SimpleFileView({ title, fetcher, refreshTick, onOpenFile, onToggleStar, emptyIcon, emptyTitle, emptyDesc }) {
  const [files, setFiles] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const load = useCallback(() => { fetcher().then((d) => setFiles(d.files || [])).catch(loadFail(setFiles)); }, [fetcher]);
  useEffect(() => { load(); }, [refreshTick]);
  const toggleSelect = (id) => {
    if (id === '__all__') { setSelected((s) => s.size === (files?.length || 0) ? new Set() : new Set((files || []).map((f) => f.id))); return; }
    setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  };
  const star = async (f) => { await onToggleStar(f); load(); };
  return (
    <>
      <TopBar crumbs={[title]}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 80px' }}>
        <SectionHeader title={title} count={files === null ? null : files.length}/>
        {files === null ? <SkeletonGrid count={6}/>
          : files.length === 0 ? <EmptyHint icon={emptyIcon} title={emptyTitle} desc={emptyDesc}/>
          : <FileGrid files={files} selected={selected} onOpen={(f) => onOpenFile(f, files)} onToggleSelect={toggleSelect} onDragSelect={setSelected} onToggleStar={star} onDragFiles={() => {}}/>}
      </div>
    </>
  );
}

function SkeletonGrid({ count = 10 }) {
  return (
    <div className="file-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)' }}>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} style={{ borderRadius: 'var(--r-md)', overflow: 'hidden', background: 'var(--surface)', border: '1px solid var(--border)' }}>
          <div className="nyza-skeleton" style={{ aspectRatio: '4/3' }}/>
          <div style={{ padding: '10px 12px' }}>
            <div className="nyza-skeleton" style={{ height: 11, borderRadius: 4, width: '70%' }}/>
            <div className="nyza-skeleton" style={{ height: 9, borderRadius: 4, width: '40%', marginTop: 7 }}/>
          </div>
        </div>
      ))}
    </div>
  );
}

function FileList({ files, selected, onOpen, onToggleSelect, onDragSelect, onShareFile, onDeleteFile, onToggleStar, onContext, selectMode, tagLookup, tags }) {
  const allSel = files.length > 0 && files.every((f) => selected.has(f.id));
  const selecting = selected.size > 0 || !!selectMode;
  const lastIdx = useRef(null);
  const activate = (f, idx, e) => {
    if (e.metaKey || e.ctrlKey) { onToggleSelect(f.id); lastIdx.current = idx; return; }
    if (e.shiftKey && lastIdx.current != null && onDragSelect) {
      const [a, b] = [lastIdx.current, idx].sort((x, y) => x - y);
      const range = new Set(selected);
      for (let i = a; i <= b; i++) range.add(files[i].id);
      onDragSelect(range); return;
    }
    if (selecting) { onToggleSelect(f.id); lastIdx.current = idx; return; }
    onOpen(f);
  };
  // Rubber-band drag-select (mouse) over the list rows.
  const wrapRef = useRef(null);
  const dragRef = useRef(null);
  const [rect, setRect] = useState(null);
  const rbMove = (e) => {
    const dr = dragRef.current; if (!dr) return;
    const box = wrapRef.current.getBoundingClientRect();
    const l = Math.min(dr.sx, e.clientX), t = Math.min(dr.sy, e.clientY), r = Math.max(dr.sx, e.clientX), b = Math.max(dr.sy, e.clientY);
    setRect({ l: l - box.left, t: t - box.top, w: r - l, h: b - t });
    const next = new Set(dr.base);
    wrapRef.current.querySelectorAll('[data-fid]').forEach((el) => { const c = el.getBoundingClientRect(); if (c.bottom >= t && c.top <= b) next.add(Number(el.getAttribute('data-fid'))); });
    onDragSelect && onDragSelect(next);
  };
  const rbUp = () => { dragRef.current = null; setRect(null); document.body.style.userSelect = ''; window.removeEventListener('pointermove', rbMove); window.removeEventListener('pointerup', rbUp); };
  const rbDown = (e) => {
    if (e.button !== 0 || !onDragSelect) return;
    if (e.target.closest('[data-fid]') || e.target.closest('button') || e.target.closest('a')) return;
    e.preventDefault();
    document.body.style.userSelect = 'none';
    dragRef.current = { sx: e.clientX, sy: e.clientY, base: new Set(selected || []) };
    window.addEventListener('pointermove', rbMove); window.addEventListener('pointerup', rbUp);
  };
  return (
    <div ref={wrapRef} onPointerDown={rbDown} style={{ position: 'relative', borderRadius: 'var(--r-md)', overflow: 'hidden', background: 'var(--surface)', border: '1px solid var(--border)' }}>
      <div style={{
        display: 'grid', gridTemplateColumns: '32px 1fr 90px 120px 120px 92px', alignItems: 'center', gap: 16,
        padding: '10px 16px', fontSize: 11, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5,
        borderBottom: '1px solid var(--border)', background: 'var(--surface-hi)',
      }}>
        <span onClick={() => onToggleSelect('__all__')} style={{ cursor: 'pointer' }}>
          <span style={{
            width: 18, height: 18, borderRadius: 4, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            border: '1.5px solid ' + (allSel ? 'transparent' : 'var(--border-hi)'),
            background: allSel ? 'var(--accent-grad)' : 'transparent', color: '#fff',
          }}>{allSel && Ic.check(11)}</span>
        </span>
        <span>Name</span><span>Typ</span><span>Größe</span><span>Geändert</span><span style={{ textAlign: 'right' }}>Aktionen</span>
      </div>
      {files.map((r, i) => {
        const sel = selected.has(r.id);
        return (
          <div key={r.id} data-fid={r.id} style={{
            display: 'grid', gridTemplateColumns: '32px 1fr 90px 120px 120px 92px', alignItems: 'center', gap: 16,
            padding: '10px 16px', borderBottom: i < files.length - 1 ? '1px solid var(--border)' : 'none',
            fontSize: 13, transition: 'background .15s', cursor: 'pointer',
            background: sel ? 'color-mix(in oklab, var(--accent) 10%, transparent)' : 'transparent',
          }}
          onContextMenu={onContext ? (e) => { e.preventDefault(); e.stopPropagation(); onContext(r, e, () => { if (!sel) { onDragSelect ? onDragSelect(new Set([r.id])) : onToggleSelect(r.id); } }); } : undefined}
          onMouseEnter={(e) => { if (!sel) e.currentTarget.style.background = 'var(--surface-hi)'; }}
          onMouseLeave={(e) => { if (!sel) e.currentTarget.style.background = 'transparent'; }}>
            <span onClick={() => onToggleSelect(r.id)} style={{ cursor: 'pointer' }}>
              <span style={{
                width: 18, height: 18, borderRadius: 4, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                border: '1.5px solid ' + (sel ? 'transparent' : 'var(--border-hi)'),
                background: sel ? 'var(--accent-grad)' : 'transparent', color: '#fff',
              }}>{sel && Ic.check(11)}</span>
            </span>
            <div role="button" tabIndex={0} onKeyDown={pressKey} onClick={(e) => activate(r, i, e)} style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              <FileIcon kind={r.kind} size={15} tint={r.hue}/>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
              {r.uploader_name && <span style={{ fontSize: 10.5, color: 'var(--accent)', flexShrink: 0 }}>· {r.uploader_name}</span>}
              {tagLookup && <TagChips ids={tagLookup(r.id)} tags={tags} max={3} small/>}
            </div>
            <span style={{ fontSize: 11.5, color: 'var(--fg-3)', textTransform: 'uppercase', fontFamily: 'var(--font-mono)' }}>{r.kind}</span>
            <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>{humanSize(r.size)}</span>
            <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>{timeAgo(r.created_at)}</span>
            <div style={{ display: 'flex', gap: 2, justifyContent: 'flex-end' }}>
              {onToggleStar && <IconBtn size={28} title={r.starred ? 'Favorit entfernen' : 'Zu Favoriten'} onClick={() => onToggleStar(r)} style={{ color: r.starred ? 'oklch(0.82 0.16 85)' : undefined }}>{Ic.star(14)}</IconBtn>}
              <IconBtn size={28} title="Vorschau" onClick={() => onOpen(r)}>{Ic.eye(14)}</IconBtn>
              <IconBtn size={28} title="Teilen" onClick={() => onShareFile(r)}>{Ic.share(13)}</IconBtn>
              {onContext
                ? <IconBtn size={28} title="Mehr" onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); onContext(r, { clientX: b.left, clientY: b.bottom, preventDefault() {}, stopPropagation() {} }, () => {}); }}>{Ic.more(15)}</IconBtn>
                : <IconBtn size={28} title="Löschen" onClick={() => onDeleteFile(r)}>{Ic.trash(13)}</IconBtn>}
            </div>
          </div>
        );
      })}
      {rect && rect.h > 3 && (
        <div style={{ position: 'absolute', left: rect.l, top: rect.t, width: rect.w, height: rect.h, background: 'color-mix(in oklab, var(--accent) 16%, transparent)', border: '1px solid var(--accent)', borderRadius: 4, pointerEvents: 'none', zIndex: 5 }}/>
      )}
    </div>
  );
}

// ───── Selection action bar ────────────────────────────────────────────────
// Label for a mixed selection, e.g. "2 Ordner · 3 Dateien".
function selectionLabel(folders, files) {
  const parts = [];
  if (folders) parts.push(folders + ' Ordner');
  if (files) parts.push(files + (files === 1 ? ' Datei' : ' Dateien'));
  return parts.join(' · ') + ' ausgewählt';
}

function SelectionBar({ count, label, onZip, onMove, onDelete, onClear, busy }) {
  return (
    <div className="nyza-selectionbar" style={{
      position: 'fixed', bottom: 28, left: '50%', transform: 'translateX(-50%)', zIndex: 90,
      display: 'flex', alignItems: 'center', gap: 14, padding: '10px 14px 10px 18px',
      borderRadius: 999, background: 'var(--surface)', border: '1px solid var(--border-hi)',
      backdropFilter: 'blur(30px) saturate(180%)', WebkitBackdropFilter: 'blur(30px) saturate(180%)',
      boxShadow: '0 1px 0 var(--inner-hi) inset, 0 20px 50px -10px rgba(0,0,0,0.5)',
      animation: 'slideUp 0.25s cubic-bezier(0.2,0.8,0.2,1)',
    }}>
      <span style={{ fontSize: 13, fontWeight: 540 }}>{label || (count + ' ausgewählt')}</span>
      <div style={{ width: 1, height: 22, background: 'var(--border)' }}/>
      {onZip && <Btn variant="glass" size="sm" icon={busy ? Ic.loader(13) : Ic.download(13)} disabled={busy} onClick={onZip}>ZIP</Btn>}
      {onMove && <Btn variant="glass" size="sm" icon={Ic.folder(13)} onClick={onMove}>Verschieben</Btn>}
      <Btn variant="glass" size="sm" icon={Ic.trash(13)} onClick={onDelete}>Löschen</Btn>
      <IconBtn size={30} title="Auswahl aufheben" onClick={onClear}>{Ic.close(15)}</IconBtn>
    </div>
  );
}

// Drag-and-drop of an OS folder only exposes its contents via the
// DataTransferItem FileSystemEntry API (dataTransfer.files just contains an
// unreadable, unopenable stand-in "file" for it). We walk any dropped
// directories recursively and stamp webkitRelativePath onto each File so the
// result looks exactly like what a native <input webkitdirectory> picker
// produces — runFolderUpload() already knows how to recreate that structure.
async function readDataTransferFiles(dataTransfer) {
  const items = dataTransfer && dataTransfer.items;
  if (!items || !items.length || typeof items[0].webkitGetAsEntry !== 'function') {
    return Array.from((dataTransfer && dataTransfer.files) || []);
  }
  const topEntries = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind !== 'file') continue;
    const entry = it.webkitGetAsEntry();
    if (entry) topEntries.push(entry);
    else { const f = it.getAsFile(); if (f) topEntries.push(f); }
  }
  const readDir = (dirEntry) => new Promise((resolve, reject) => {
    const reader = dirEntry.createReader();
    const all = [];
    // readEntries() only returns a batch at a time — must keep calling until empty.
    const readBatch = () => reader.readEntries((batch) => {
      if (!batch.length) { resolve(all); return; }
      all.push(...batch);
      readBatch();
    }, reject);
    readBatch();
  });
  const fileFromEntry = (fileEntry) => new Promise((resolve, reject) => fileEntry.file(resolve, reject));
  const out = [];
  const walk = async (entry, path) => {
    if (entry instanceof File) { out.push(entry); return; }
    if (entry.isFile) {
      const file = await fileFromEntry(entry);
      const relPath = path + entry.name;
      if (relPath.includes('/')) {
        try { Object.defineProperty(file, 'webkitRelativePath', { value: relPath, configurable: true }); } catch {}
      }
      out.push(file);
    } else if (entry.isDirectory) {
      const children = await readDir(entry);
      for (const child of children) await walk(child, path + entry.name + '/');
    }
  };
  for (const e of topEntries) await walk(e, '');
  return out;
}

// Tile image for videos and PDFs: the stored poster (video still / first
// page) when there is one. Otherwise a fallback — the <video> itself, or the
// file icon for a PDF — while a poster is captured in the background once
// the tile scrolls into view (owner only; see videoposter.js).
function PosterThumb({ file, style, fallback, placeholder }) {
  const [poster, setPoster] = useState(!!Number(file.has_poster));
  // No capture possible here (Safari video, someone else's file) → fallback straight away.
  const initial = () => (canBackfill(file) ? 'idle' : 'failed');
  const [state, setState] = useState(initial); // idle | pending | failed
  const ref = useRef(null);
  useEffect(() => { setPoster(!!Number(file.has_poster)); setState(initial()); }, [file.id, file.has_poster]);
  useEffect(() => {
    if (poster || !ref.current) return;
    let off = false;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      setState('pending');
      ensurePoster(file).then((ok) => {
        if (off) return;
        if (ok) setPoster(true); else setState('failed');
      });
    }, { rootMargin: '300px' });
    io.observe(ref.current);
    return () => { off = true; io.disconnect(); };
    // `state` is deliberately not a dependency: flipping it to 'pending'
    // must not tear down this effect and drop the capture's result.
  }, [file.id, poster]);
  if (poster) {
    // A 404 here means the server dropped a blank poster: capture a new one.
    return <img src={API.thumbUrl(file.id) + '&p=1'} alt={file.name} loading="lazy" onError={() => { setPoster(false); setState(initial()); }} style={style}/>;
  }
  if (state === 'failed') return fallback;
  return <div ref={ref} style={{ ...style, minHeight: style?.height ? undefined : 140, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--surface-hi)' }}>{placeholder}</div>;
}

export function VideoThumb({ file, style }) {
  return <PosterThumb file={file} style={style}
    fallback={<video src={`${API.fileRawUrl(file.id)}?token=${getToken()}#t=0.1`} muted playsInline preload="metadata" style={{ ...style, pointerEvents: 'none' }}/>}/>;
}

export function PdfThumb({ file, style, iconSize = 32 }) {
  const icon = <FileIcon kind="pdf" size={iconSize} tint={file.hue}/>;
  return <PosterThumb file={file} style={{ ...style, objectFit: 'cover', objectPosition: 'top' }} placeholder={icon}
    fallback={<div style={{ ...style, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{icon}</div>}/>;
}

// ───── Dropzone ────────────────────────────────────────────────────────────
export function Dropzone({ onFiles, label = 'Dateien hierher ziehen', sub = 'oder klicken zum Auswählen', children, big = false }) {
  const [over, setOver] = useState(false);
  const inputRef = useRef(null);
  const onDrop = (e) => {
    e.preventDefault(); setOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) onFiles(files);
  };
  return (
    <div className={'dropzone' + (over ? ' is-dragover' : '')}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)} onDrop={onDrop}
      onClick={() => inputRef.current?.click()}
      style={{
        padding: 4, borderRadius: 'var(--r-xl)', background: 'var(--accent-grad)', position: 'relative',
        boxShadow: '0 30px 80px -30px var(--accent-glow), 0 8px 32px -8px rgba(0,0,0,0.3)',
        cursor: 'pointer', transition: 'transform .2s',
      }}>
      <div style={{
        background: 'var(--bg)', borderRadius: 'calc(var(--r-xl) - 4px)', padding: big ? '52px 32px' : '32px 24px',
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 18, position: 'relative', overflow: 'hidden',
      }}>
        <div style={{ position: 'absolute', inset: 12, borderRadius: 'var(--r-lg)', border: '2px dashed color-mix(in oklab, var(--accent) 50%, transparent)', pointerEvents: 'none' }}/>
        <div style={{
          width: big ? 88 : 64, height: big ? 88 : 64, borderRadius: 'var(--r-xl)', background: 'var(--accent-grad)', color: '#fff',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: '0 1px 0 rgba(255,255,255,0.3) inset, 0 12px 32px -8px var(--accent-glow)', position: 'relative', zIndex: 1,
        }}>{Ic.upload(big ? 40 : 28)}</div>
        <div style={{ textAlign: 'center', position: 'relative', zIndex: 1 }}>
          <div style={{ fontFamily: 'var(--font-display)', fontSize: big ? 22 : 17, fontWeight: 600, letterSpacing: -0.4 }}>{label}</div>
          <div style={{ fontSize: 13, color: 'var(--fg-3)', marginTop: 4 }}>{sub}</div>
        </div>
        {children}
      </div>
      <input ref={inputRef} type="file" multiple onChange={(e) => {
        const files = Array.from(e.target.files || []);
        if (files.length) onFiles(files);
        e.target.value = '';
      }} style={{ display: 'none' }}/>
    </div>
  );
}

// ───── Upload progress ─────────────────────────────────────────────────────
// Pre-upload review: thumbnails of selected files, remove individual ones,
// total size, then confirm. Used by owner upload + public client upload.
export function UploadReview({ files: initial, title = 'Diese Dateien hochladen?', confirmLabel = 'Hochladen', maxFileSize, conflictChoice = true, onConfirm, onCancel }) {
  const [list, setList] = useState(() => initial.map((f, i) => ({
    key: i + '·' + f.name + '·' + f.size, file: f,
    url: f.type.startsWith('image/') ? URL.createObjectURL(f) : null,
    kind: f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type === 'application/pdf' ? 'pdf' : 'doc',
  })));
  const [mode, setMode] = useState('replace'); // replace = versionieren · keep_both = umbenennen
  useEffect(() => () => { list.forEach((x) => x.url && URL.revokeObjectURL(x.url)); }, []);
  const remove = (key) => setList((l) => l.filter((x) => x.key !== key));
  const total = list.reduce((s, x) => s + x.file.size, 0);
  const oversize = maxFileSize ? list.filter((x) => x.file.size > maxFileSize) : [];

  return (
    <div className="nyza-modal-backdrop" onClick={onCancel}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', display: 'flex', flexDirection: 'column', maxHeight: '85vh' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.upload(18)}</div>
          <div style={{ flex: 1 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{title}</h2>
            <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>{list.length} {list.length === 1 ? 'Datei' : 'Dateien'} · {humanSize(total)}</div>
          </div>
          <IconBtn size={32} onClick={onCancel}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {list.map((x) => {
            const big = maxFileSize && x.file.size > maxFileSize;
            return (
              <div key={x.key} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid ' + (big ? 'color-mix(in oklab, var(--danger) 40%, transparent)' : 'var(--border)') }}>
                <div style={{ width: 44, height: 44, borderRadius: 8, overflow: 'hidden', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg)' }}>
                  {x.url ? <img src={x.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }}/> : <FileIcon kind={x.kind} size={18}/>}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{x.file.name}</div>
                  <div style={{ fontSize: 11.5, color: big ? 'var(--danger)' : 'var(--fg-3)' }}>{humanSize(x.file.size)}{big ? ' · zu groß' : ''}</div>
                </div>
                <IconBtn size={30} title="Entfernen" onClick={() => remove(x.key)}>{Ic.close(15)}</IconBtn>
              </div>
            );
          })}
        </div>
        {conflictChoice && (
          <div style={{ padding: '0 24px 4px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>Bei gleichem Namen:</span>
            {[['replace', 'Ersetzen (mit Version)'], ['skip', 'Überspringen'], ['keep_both', 'Beide behalten']].map(([k, l]) => (
              <button key={k} type="button" onClick={() => setMode(k)} style={{ height: 28, padding: '0 12px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12, border: '1px solid ' + (mode === k ? 'transparent' : 'var(--border)'), background: mode === k ? 'var(--accent-grad)' : 'var(--surface-hi)', color: mode === k ? '#fff' : 'var(--fg-2)' }}>{l}</button>
            ))}
          </div>
        )}
        <div style={{ padding: '14px 24px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          {oversize.length > 0 && <span style={{ fontSize: 12, color: 'var(--danger)', flex: 1 }}>{oversize.length} Datei(en) über dem Limit ({humanSize(maxFileSize)})</span>}
          <span style={{ flex: oversize.length ? 0 : 1 }}/>
          <Btn variant="ghost" onClick={onCancel}>Abbrechen</Btn>
          <Btn variant="primary" disabled={list.length === 0 || oversize.length > 0} icon={Ic.upload(15)}
            onClick={() => onConfirm(list.map((x) => x.file), mode)}>{confirmLabel} ({list.length})</Btn>
        </div>
      </Glass>
    </div>
  );
}

// Only shown when names already exist in the target folder; otherwise uploads start right away.
// One click on an option is the decision — no second "Hochladen" button.
function UploadConflict({ files, dupes, folderName, folderKey, onChoose, onCancel }) {
  const memKey = 'nyza.dupMode.' + folderKey;
  const remembered = (() => { try { return localStorage.getItem(memKey); } catch { return null; } })();
  const [mode, setMode] = useState(['replace', 'skip', 'keep_both'].includes(remembered) ? remembered : 'replace');
  const [remember, setRemember] = useState(!!remembered);
  const [thumbs] = useState(() => dupes.map((f) => (f.type.startsWith('image/') ? URL.createObjectURL(f) : null)));
  useEffect(() => () => thumbs.forEach((u) => u && URL.revokeObjectURL(u)), []);
  useEffect(() => { const k = (e) => { if (e.key === 'Escape') onCancel(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  const n = dupes.length;
  const count = mode === 'skip' ? files.length - n : files.length;
  // No scrolling list (it got cut mid-row): a few rows, the rest as one line.
  const [phone] = useState(() => { try { return window.matchMedia('(max-width: 600px)').matches; } catch { return false; } });
  const shown = dupes.slice(0, phone ? 2 : 3);
  const rest = dupes.slice(shown.length);
  const confirm = () => {
    try { if (remember) localStorage.setItem(memKey, mode); else localStorage.removeItem(memKey); } catch {}
    onChoose(mode);
  };
  const opts = [
    { mode: 'replace', icon: Ic.rotate(20), title: n === 1 ? 'Datei ersetzen' : 'Dateien ersetzen', desc: n === 1 ? 'Die neue Version ersetzt die vorhandene.' : 'Die neuen Versionen ersetzen die vorhandenen.' },
    { mode: 'skip', icon: Ic.skip(20), title: 'Überspringen', desc: n === 1 ? 'Nicht hochladen, die vorhandene Datei bleibt.' : 'Diese nicht hochladen, die vorhandenen bleiben.' },
    { mode: 'keep_both', icon: Ic.layers(20), title: 'Beide behalten', desc: 'Zusätzlich speichern, z. B. als „Name (2)“.' },
  ];
  return (
    <div className="nyza-modal-backdrop" onClick={onCancel}>
      <Glass role="dialog" aria-modal="true" aria-labelledby="upc-title" className="nyza-dup" style={{ width: '100%', maxWidth: 640, borderRadius: 'var(--r-xl)', overflow: 'hidden', display: 'flex', flexDirection: 'column', maxHeight: 'calc(100dvh - 20px)' }} onClick={(e) => e.stopPropagation()}>
        <div className="nyza-dup-pad" style={{ padding: '24px 24px 0', display: 'flex', alignItems: 'flex-start', gap: 16 }}>
          <div className="nyza-dup-badge" style={{ width: 48, height: 48, borderRadius: 14, background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, boxShadow: '0 10px 24px -10px var(--accent-glow)' }}>{Ic.upload(22)}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 id="upc-title" style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 650, letterSpacing: -0.4, margin: 0 }}>{n === 1 ? 'Datei bereits vorhanden' : n + ' Dateien bereits vorhanden'}</h2>
            <div style={{ fontSize: 13.5, color: 'var(--fg-3)', marginTop: 3, lineHeight: 1.45 }}>
              {n === 1 ? 'Diese Datei gibt es schon' : 'Diese Dateien gibt es schon'} in „{folderName}“. Wie möchtest du fortfahren?
            </div>
          </div>
          <IconBtn size={34} title="Schließen" onClick={onCancel} style={{ borderRadius: 999, flexShrink: 0 }}>{Ic.close(17)}</IconBtn>
        </div>

        <div style={{ overflowY: 'auto', minHeight: 0 }}>
          <div className="nyza-dup-pad nyza-dup-list" style={{ padding: '18px 24px 0', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {shown.map((f, i) => (
              <div key={i} className="nyza-dup-row" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 10, borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                <div className="nyza-dup-thumb" style={{ width: 52, height: 52, borderRadius: 10, overflow: 'hidden', flexShrink: 0, background: 'var(--bg)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {thumbs[i] ? <img src={thumbs[i]} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} style={{ width: '100%', height: '100%', objectFit: 'cover' }}/> : <FileIcon kind={f.type.startsWith('video/') ? 'video' : f.type === 'application/pdf' ? 'pdf' : f.type.startsWith('audio/') ? 'audio' : 'doc'} size={20}/>}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                  <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: 2 }}>{humanSize(f.size)}</div>
                </div>
                <span className="nyza-dup-chip" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 11px', borderRadius: 999, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', color: 'var(--accent)', background: 'color-mix(in oklab, var(--accent) 14%, transparent)' }}>{Ic.layers(14)}<span className="nyza-dup-chip-t">Bereits vorhanden</span></span>
              </div>
            ))}
            {rest.length > 0 && (
              <div style={{ fontSize: 12.5, color: 'var(--fg-3)', padding: '2px 4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                + {rest.length} weitere: {rest.map((f) => f.name).join(', ')}
              </div>
            )}
          </div>

          <div className="nyza-dup-opts nyza-dup-pad" role="radiogroup" aria-label="Bei gleichem Namen" style={{ padding: '16px 24px 22px' }}>
            {opts.map((o) => {
              const on = mode === o.mode;
              return (
                <button key={o.mode} type="button" role="radio" aria-checked={on} onClick={() => setMode(o.mode)} className={'nyza-dup-opt' + (on ? ' is-on' : '')}>
                  <span className="nyza-dup-ic">{o.icon}</span>
                  <span className="nyza-dup-txt">
                    <span style={{ display: 'block', fontSize: 15, fontWeight: 650, letterSpacing: -0.2 }}>{o.title}</span>
                    <span style={{ display: 'block', fontSize: 12.5, color: on ? 'var(--fg-2)' : 'var(--fg-3)', marginTop: 4, lineHeight: 1.45 }}>{o.desc}</span>
                  </span>
                  <span className="nyza-dup-check" aria-hidden="true">{Ic.check(13)}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="nyza-dup-foot" style={{ padding: '14px 24px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--fg-2)', cursor: 'pointer', flex: '1 1 220px', minWidth: 0 }}>
            <input type="checkbox" className="nyza-check" checked={remember} onChange={(e) => setRemember(e.target.checked)}/>
            Für diesen Ordner merken
          </label>
          <div className="nyza-dup-btns" style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
            <Btn variant="ghost" onClick={onCancel}>Abbrechen</Btn>
            <Btn variant="primary" icon={count > 0 ? Ic.upload(15) : Ic.check(15)} autoFocus onClick={confirm}>{count > 0 ? 'Hochladen (' + count + ')' : 'Fertig'}</Btn>
          </div>
        </div>
      </Glass>
    </div>
  );
}

// Non-blocking, minimizable upload widget — bottom-right on desktop (Google-
// Drive style), above the bottom nav on mobile. The actual upload runs in the
// Dashboard, so you can switch views / navigate freely while it continues.
function fmtEta(s) { s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); const ss = s % 60; return m > 0 ? m + 'm ' + String(ss).padStart(2, '0') + 's' : ss + 's'; }

export function UploadProgress({ items, onClose, onCancel }) {
  const [min, setMin] = useState(false);
  const total = items.reduce((s, x) => s + x.size, 0);
  const done = items.reduce((s, x) => s + (x.status === 'done' ? x.size : x.status === 'canceled' ? 0 : x.size * (x.pct || 0)), 0);
  const active = items.some((x) => x.status === 'uploading' || x.status === 'queued');
  const errors = items.filter((x) => x.status === 'error').length;
  const canceled = items.filter((x) => x.status === 'canceled').length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const doneCount = items.filter((x) => x.status === 'done').length;

  // Live ETA from a rolling byte-rate sample (survives tab switches; XHR keeps
  // running in the background so progress continues either way).
  const liveRef = useRef({ done: 0, total: 0, active: false });
  liveRef.current = { done, total, active };
  const [eta, setEta] = useState(null);
  const sampleRef = useRef(null);
  useEffect(() => {
    const id = setInterval(() => {
      const L = liveRef.current;
      if (!L.active) { setEta(null); sampleRef.current = null; return; }
      const now = Date.now();
      if (sampleRef.current) {
        const dt = (now - sampleRef.current.t) / 1000;
        // A large gap means this tick itself got throttled/delayed (e.g. tab
        // was hidden) — averaging speed across it would produce a bogus
        // near-zero rate and an ETA in the hours. Just resync instead.
        if (dt >= 0.7 && dt <= 10) { const sp = (L.done - sampleRef.current.done) / dt; sampleRef.current = { t: now, done: L.done }; if (sp > 1) setEta((L.total - L.done) / sp); }
        else if (dt > 10) sampleRef.current = { t: now, done: L.done };
      } else sampleRef.current = { t: now, done: L.done };
    }, 1000);
    return () => clearInterval(id);
  }, []);

  let subtitle = `${doneCount} von ${items.length} · ${humanSize(done)} / ${humanSize(total)}`;
  if (active && eta != null) subtitle += ` · noch ${fmtEta(eta)}`;
  const title = active ? 'Wird hochgeladen…' : ('Upload fertig' + (errors ? ` · ${errors} Fehler` : '') + (canceled ? ` · ${canceled} abgebrochen` : ''));
  return (
    <div className="nyza-upload-widget">
      <Glass style={{ borderRadius: 'var(--r-lg)', overflow: 'hidden' }}>
        <div onClick={() => setMin((m) => !m)} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', cursor: 'pointer' }}>
          <CircularProgress pct={pct} size={42} thick={5}/>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, letterSpacing: -0.1 }}>{title}</div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-3)', lineHeight: 1.35 }}>{subtitle}</div>
          </div>
          <IconBtn size={30} title={min ? 'Aufklappen' : 'Minimieren'} onClick={(e) => { e.stopPropagation(); setMin((m) => !m); }}>
            {min ? Ic.chevronU(15) : Ic.chevronD(15)}
          </IconBtn>
          {active
            ? <IconBtn size={30} title="Alle abbrechen" onClick={async (e) => { e.stopPropagation(); if (await confirmDialog({ title: 'Alle Uploads abbrechen?', message: 'Laufende und wartende Uploads werden gestoppt.', confirmLabel: 'Alle stoppen', danger: true })) { items.forEach((it) => { if (it.status === 'uploading' || it.status === 'queued') onCancel && onCancel(it.id); }); } }}>{Ic.close(15)}</IconBtn>
            : <IconBtn size={30} title="Schließen" onClick={(e) => { e.stopPropagation(); onClose(); }}>{Ic.close(15)}</IconBtn>}
        </div>
        {!min && (
          <div style={{ borderTop: '1px solid var(--border)', padding: 10, display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 300, overflowY: 'auto' }}>
            {items.map((f) => <UploadRow key={f.id ?? f.name} file={f} onCancel={onCancel}/>)}
          </div>
        )}
      </Glass>
    </div>
  );
}

export function UploadRow({ file, onCancel }) {
  const isDone = file.status === 'done';
  const isError = file.status === 'error';
  const isUp = file.status === 'uploading';
  const isCanceled = file.status === 'canceled';
  const pct = Math.round((file.pct || 0) * 100);
  const doCancel = async (e) => {
    e.stopPropagation();
    if (await confirmDialog({ title: 'Upload abbrechen?', message: `„${file.name}" wird nicht hochgeladen.`, confirmLabel: 'Upload stoppen', danger: true })) onCancel && onCancel(file.id);
  };
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 'var(--r-sm)',
      background: isUp ? 'color-mix(in oklab, var(--accent) 6%, transparent)' : 'var(--surface-hi)',
      border: '1px solid ' + (isUp ? 'color-mix(in oklab, var(--accent) 25%, transparent)' : 'var(--border)'),
      position: 'relative', overflow: 'hidden',
    }}>
      {isUp && <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: pct + '%', background: 'color-mix(in oklab, var(--accent) 14%, transparent)', transition: 'width .2s' }}/>}
      <FileIcon kind={file.kind || 'doc'} size={14} tint={file.hue || 280}/>
      <div style={{ flex: 1, minWidth: 0, position: 'relative', display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</span>
        <span style={{ fontSize: 10.5, color: 'var(--fg-3)', flexShrink: 0 }}>{humanSize(file.size)}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {isDone && <div style={{ width: 22, height: 22, borderRadius: 11, background: 'var(--success)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.check(13)}</div>}
        {isError && <div style={{ fontSize: 11, color: 'var(--danger)' }}>Fehler</div>}
        {isCanceled && <div style={{ fontSize: 11, color: 'var(--fg-4)' }}>Abgebrochen</div>}
        {isUp && <div style={{ fontSize: 12, color: 'var(--accent)', fontWeight: 600 }}>{pct}%</div>}
        {!isDone && !isError && !isUp && !isCanceled && <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>wartet</span>}
        {(isUp || (!isDone && !isError && !isCanceled)) && onCancel && (
          <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Upload abbrechen" title="Upload abbrechen" onClick={doCancel} style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.close(14)}</span>
        )}
      </div>
    </div>
  );
}

// ───── Share + Upload-Link modals ──────────────────────────────────────────
function ShareToggleRow({ icon, title, desc, on, onToggle }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{
        width: 32, height: 32, borderRadius: 'var(--r-sm)',
        background: on ? 'color-mix(in oklab, var(--accent) 18%, transparent)' : 'var(--surface-hi)',
        color: on ? 'var(--accent)' : 'var(--fg-3)', display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}>{icon(15)}</div>
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 13.5, fontWeight: 500 }}>{title}</div>
        <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 1 }}>{desc}</div>
      </div>
      <Toggle on={on} onClick={onToggle}/>
    </div>
  );
}

function InternalShareModal({ folder, file, onClose }) {
  const [users, setUsers] = useState([]);
  const [shares, setShares] = useState(null);
  const [sel, setSel] = useState('');
  const opts = folder ? { folder_id: folder.id } : { file_id: file.id };
  const load = () => API.internalShares(opts).then((d) => setShares(d.shares || [])).catch(loadFail(setShares));
  useEffect(() => { API.users().then((d) => setUsers(d.users || [])).catch(() => {}); load(); }, []);
  const add = async () => { if (!sel) return; try { await API.shareInternal({ ...opts, target_user_id: Number(sel) }); setSel(''); load(); } catch (e) { toast(e.message, 'error'); } };
  const rm = async (id) => { try { await API.unshareInternal(id); load(); } catch (e) { toast(e.message, 'error'); } };
  const sharedIds = new Set((shares || []).map((s) => s.target_user_id));
  const avail = users.filter((u) => !sharedIds.has(u.id));
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 440, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.users(18)}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Intern teilen</h2>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{folder?.name || file?.name}</div>
          </div>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select value={sel} onChange={(e) => setSel(e.target.value)} style={{ ...fld, flex: 1, cursor: 'pointer' }}>
              <option value="">Mitglied wählen…</option>
              {avail.map((u) => <option key={u.id} value={String(u.id)}>{u.name || u.email}</option>)}
            </select>
            <Btn variant="primary" size="md" disabled={!sel} icon={Ic.plus(14)} onClick={add}>Teilen</Btn>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {shares === null ? <div style={{ color: 'var(--fg-3)', fontSize: 13 }}>{Ic.loader(16)}</div>
              : shares.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Noch mit niemandem geteilt.</div>
              : shares.map((s) => (
                  <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
                    <span style={{ width: 26, height: 26, borderRadius: '50%', background: 'var(--accent-grad)', color: '#fff', fontSize: 11, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{(s.target_name || '?').slice(0, 1).toUpperCase()}</span>
                    <span style={{ flex: 1, fontSize: 13 }}>{s.target_name}</span>
                    <span onClick={() => rm(s.id)} title="Entfernen" style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.close(14)}</span>
                  </div>
                ))}
          </div>
          <div style={{ fontSize: 11, color: 'var(--fg-4)' }}>Geteilte Mitglieder können den Inhalt ansehen und herunterladen (nur lesen).</div>
        </div>
      </Glass>
    </div>
  );
}

function SharedWithMeView({ onOpenFolder, onOpenFile }) {
  const [data, setData] = useState(null);
  useEffect(() => { API.sharedWithMe().then(setData).catch((e) => { setData({ folders: [], files: [] }); toast((e && e.message) || 'Konnte nicht geladen werden', 'error'); }); }, []);
  const folders = data?.folders || [];
  const files = data?.files || [];
  return (
    <>
      <TopBar crumbs={['Mit mir geteilt']}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 60px' }}>
        {data === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : (folders.length === 0 && files.length === 0) ? <EmptyHint icon={Ic.users(40)} title="Nichts geteilt" desc="Hier erscheinen Ordner und Dateien, die andere Mitglieder mit dir teilen."/>
          : (
            <>
              {folders.length > 0 && <><SectionHeader title="Ordner" count={folders.length}/>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, marginBottom: 28 }}>
                  {folders.map((f) => (
                    <div key={'f' + f.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => onOpenFolder(f)} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                      <span style={{ color: 'var(--accent)' }}>{Ic.folder(18)}</span>
                      <span style={{ flex: 1, fontSize: 14, fontWeight: 540 }}>{f.name}</span>
                      <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>von {f.owner_name || '—'}</span>
                    </div>
                  ))}
                </div></>}
              {files.length > 0 && <><SectionHeader title="Dateien" count={files.length}/>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  {files.map((f) => (
                    <div key={'x' + f.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => onOpenFile(f, files)} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                      <FileIcon kind={(f.mime_type || '').startsWith('image/') ? 'image' : (f.mime_type || '').startsWith('video/') ? 'video' : (f.mime_type === 'application/pdf') ? 'pdf' : 'doc'} size={16}/>
                      <span style={{ flex: 1, fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</span>
                      <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{humanSize(f.size)} · von {f.owner_name || '—'}</span>
                    </div>
                  ))}
                </div></>}
            </>
          )}
      </div>
    </>
  );
}

export function ShareModal({ folder, file, onClose, onCreated, basePath }) {
  const [withPassword, setWithPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [allowDownload, setAllowDownload] = useState(true);
  const [galleryMode, setGalleryMode] = useState(folder?.kind === 'gallery');
  const [showInfo, setShowInfo] = useState(false);
  const [english, setEnglish] = useState(false); // share page + mails in English
  const [showLabels, setShowLabels] = useState(true);
  const [coverId, setCoverId] = useState(null);
  const [selection, setSelection] = useState(false);
  const [selMax, setSelMax] = useState('');
  const [folderImages, setFolderImages] = useState([]);
  const [stats, setStats] = useState(null);
  useEffect(() => {
    if (folder?.id) API.folder(folder.id).then((d) => setFolderImages((d.files || []).filter((f) => f.kind === 'image'))).catch(() => {});
  }, [folder?.id]);
  const [withExpiry, setWithExpiry] = useState(false);
  const [expiresAt, setExpiresAt] = useState(() => { const d = new Date(); d.setDate(d.getDate() + 14); return d.toISOString().slice(0, 10); });
  const [withInvite, setWithInvite] = useState(false);
  const [emails, setEmails] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  const create = async () => {
    setBusy(true);
    try {
      const body = { folder_id: folder?.id, file_id: file?.id, allow_download: allowDownload, lang: english ? 'en' : '', show_info: showInfo, show_labels: showLabels, cover_file_id: (galleryMode && coverId) ? coverId : null, selection: galleryMode && selection, selection_max: selMax || null };
      if (folder && galleryMode) body.gallery = true;
      if (withPassword && password) body.password = password;
      if (withExpiry && expiresAt) body.expires_at = expiresAt + ' 23:59:59';
      if (withInvite) {
        const list = emails.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean);
        if (list.length) {
          body.emails = list;
          body.message = message;
          body.share_base = location.origin + (basePath || '');
        }
      }
      const data = await API.newShare(body);
      setCreated(data.share);
      if (data.share?.invited) toast(data.share.invited + ' Einladung(en) gesendet', 'success');
      onCreated && onCreated();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };

  // Re-opening share on already-shared content shows the existing link.
  useEffect(() => {
    API.shares().then((d) => {
      const m = (d.shares || []).find((s) => (folder && String(s.folder_id) === String(folder.id)) || (file && String(s.file_id) === String(file.id)));
      if (m) { setCreated(m); initFromShare(m); }
    }).catch(() => {});
  }, []);
  useEffect(() => { if (created?.id) API.shareEvents(created.id).then(setStats).catch(() => {}); }, [created?.id]);
  const initFromShare = (m) => {
    setAllowDownload(m.allow_download !== 0 && m.allow_download !== false);
    setGalleryMode(!!m.gallery);
    setShowInfo(!!m.show_info && m.show_info !== 0);
    setEnglish(m.lang === 'en');
    setShowLabels(m.show_labels === undefined ? true : (!!m.show_labels && m.show_labels !== 0));
    setCoverId(m.cover_file_id ? Number(m.cover_file_id) : null);
    setSelection(!!Number(m.selection));
    setSelMax(m.selection_max ? String(m.selection_max) : '');
    setWithPassword(!!(m.has_password || m.password_hash));
    setWithExpiry(!!m.expires_at);
    if (m.expires_at) setExpiresAt(String(m.expires_at).slice(0, 10));
  };
  const editShare = async () => {
    setBusy(true);
    try {
      const body = { allow_download: allowDownload, lang: english ? 'en' : '', gallery: galleryMode, show_info: showInfo, show_labels: showLabels, cover_file_id: (galleryMode && coverId) ? coverId : null, selection: galleryMode && selection, selection_max: selMax || null, expires_at: withExpiry && expiresAt ? expiresAt + ' 23:59:59' : '' };
      if (!withPassword) body.clear_password = true;
      else if (password) body.password = password;
      const d = await API.updateShare(created.id, body);
      setCreated(d.share); setPassword('');
      toast('Gespeichert', 'success'); onCreated && onCreated();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const coverPicker = (galleryMode && folder && folderImages.length > 0) ? (
    <div style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{ fontSize: 13.5, fontWeight: 500, marginBottom: 8 }}>Titelbild (optional)</div>
      <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4 }}>
        <button type="button" onClick={() => setCoverId(null)} style={{ flexShrink: 0, width: 56, height: 56, borderRadius: 'var(--r-sm)', cursor: 'pointer', fontSize: 11, color: 'var(--fg-3)', background: 'var(--surface-hi)', border: '2px solid ' + (!coverId ? 'var(--accent)' : 'var(--border)') }}>Kein</button>
        {folderImages.map((im) => (
          <img key={im.id} src={API.thumbUrl(im.id)} alt="" onClick={() => setCoverId(im.id)}
            style={{ flexShrink: 0, width: 56, height: 56, objectFit: 'cover', borderRadius: 'var(--r-sm)', cursor: 'pointer', border: '2px solid ' + (coverId === im.id ? 'var(--accent)' : 'var(--border)') }}/>
        ))}
      </div>
    </div>
  ) : null;
  const selectionToggle = (folder && galleryMode) ? (<>
    <ShareToggleRow icon={Ic.heart} title="Kunde wählt aus" desc={selection ? (selMax ? 'Herz pro Bild, max. ' + selMax : 'Herz pro Bild, beliebig viele') : 'Kunde markiert Favoriten und schickt sie ab'} on={selection} onToggle={() => setSelection(!selection)}/>
    {selection && <input type="number" min="1" value={selMax} onChange={(e) => setSelMax(e.target.value.replace(/\D/g, ''))} aria-label="Maximale Anzahl (leer = unbegrenzt)" placeholder="Maximale Anzahl (leer = unbegrenzt)" style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', marginTop: 8, fontFamily: 'inherit' }}/>}
  </>) : null;
  const url = created ? location.origin + (basePath || '') + '/s/' + created.token : '';
  // Mail the link (again). "Update" lists what was added since the last mail.
  const [mailTo, setMailTo] = useState('');
  const [mailMsg, setMailMsg] = useState('');
  const [mailBusy, setMailBusy] = useState(false);
  useEffect(() => { if (created?.notify_emails) setMailTo(created.notify_emails); }, [created?.id]);
  const sendMail = async (update) => {
    const list = mailTo.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean);
    if (!list.length) { toast('Bitte eine E-Mail-Adresse eingeben', 'error'); return; }
    setMailBusy(true);
    try {
      const d = await API.notifyShare(created.id, { emails: list, message: mailMsg, update, share_base: location.origin + (basePath || '') });
      if (d.sent) { toast(d.sent + (d.sent === 1 ? ' Mail' : ' Mails') + ' verschickt', 'success'); setMailMsg(''); setCreated((c) => ({ ...c, notified_at: new Date().toISOString(), notify_emails: list.join(', '), new_since_mail: 0 })); onCreated && onCreated(); }
      else toast(d.mail_configured ? 'Mail konnte nicht verschickt werden' : 'Mailversand ist noch nicht eingerichtet (Einstellungen → Mail-Versand)', 'error');
    } catch (e) { toast(e.message, 'error'); } finally { setMailBusy(false); }
  };
  const delShare = async () => {
    if (!created?.id) { setCreated(null); return; }
    try { await API.deleteShare(created.id); toast('Link gelöscht', 'success'); setCreated(null); onCreated && onCreated(); }
    catch (e) { toast(e.message, 'error'); }
  };

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 540, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '24px 28px 0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
            <div style={{ width: 40, height: 40, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', boxShadow: '0 4px 16px var(--accent-glow)' }}>{Ic.share(18)}</div>
            <div style={{ flex: 1 }}>
              <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>{(folder?.name || file?.name) + ' teilen'}</h2>
              <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{folder ? `${folder.item_count || 0} Dateien · ${humanSize(folder.total_size || 0)}` : humanSize(file?.size)}</div>
            </div>
            <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
          </div>
          {created ? (
            <div style={{ paddingBottom: 24 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 8px 8px 16px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', marginBottom: 16 }}>
                <span style={{ color: 'var(--fg-3)' }}>{Ic.link(14)}</span>
                <span style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{url}</span>
                <Btn variant="primary" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(url); toast('Link kopiert', 'success'); }}>Kopieren</Btn>
              </div>
              {stats && (
                <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
                  {[['Aufrufe', (stats.summary?.views ?? stats.views) || 0, Ic.eye], ['Downloads', (stats.summary?.downloads ?? stats.downloads) || 0, Ic.download]].map(([l, v, ic]) => (
                    <div key={l} style={{ flex: 1, padding: '10px 12px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                      <div style={{ fontSize: 11, color: 'var(--fg-3)', display: 'flex', alignItems: 'center', gap: 5 }}>{ic(12)} {l}</div>
                      <div style={{ fontSize: 20, fontFamily: 'var(--font-display)', fontWeight: 600 }}>{v}</div>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ padding: '12px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', marginBottom: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>{Ic.mail(15)}</span>
                  <span style={{ fontSize: 13.5, fontWeight: 600, flex: 1 }}>Per Mail senden</span>
                  {created.notified_at && <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>zuletzt {timeAgo(String(created.notified_at).replace('T', ' ').slice(0, 19))}</span>}
                </div>
                <input value={mailTo} onChange={(e) => setMailTo(e.target.value)} placeholder="kunde@firma.at, zweite@firma.at" aria-label="Empfänger" style={{ width: '100%', height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit' }}/>
                <textarea value={mailMsg} onChange={(e) => setMailMsg(e.target.value)} rows={2} placeholder="Nachricht (optional)" aria-label="Nachricht" style={{ width: '100%', marginTop: 8, padding: '8px 12px', borderRadius: 'var(--r-sm)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', resize: 'vertical' }}/>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8, flexWrap: 'wrap' }}>
                  {created.notified_at && folder && (
                    <Btn variant="glass" size="sm" disabled={mailBusy} icon={Ic.rotate(13)} onClick={() => sendMail(true)}>
                      Update senden{Number(created.new_since_mail) ? ' · ' + created.new_since_mail + ' neu' : ''}
                    </Btn>
                  )}
                  <Btn variant="primary" size="sm" disabled={mailBusy} icon={mailBusy ? Ic.loader(13) : Ic.mail(13)} onClick={() => sendMail(false)}>{created.notified_at ? 'Link erneut senden' : 'Link senden'}</Btn>
                </div>
              </div>
              <ShareToggleRow icon={Ic.bell} title="Mich benachrichtigen" desc="Mail, wenn der Link geöffnet oder etwas heruntergeladen wird (gebündelt)" on={created.notify_owner === undefined ? true : !!Number(created.notify_owner)}
                onToggle={async () => { const v = !(created.notify_owner === undefined ? true : !!Number(created.notify_owner)); try { const d = await API.updateShare(created.id, { notify_owner: v ? 1 : 0 }); setCreated((c) => ({ ...c, notify_owner: d.share?.notify_owner ?? (v ? 1 : 0) })); } catch (e) { toast(e.message, 'error'); } }}/>
              {/* Edit existing link settings in place */}
              <ShareToggleRow icon={Ic.download} title="Download erlauben" desc="ZIP & Einzeldownload" on={allowDownload} onToggle={() => setAllowDownload(!allowDownload)}/>
              {folder && <ShareToggleRow icon={Ic.fileImg} title="Galerie-Ansicht" desc={galleryMode ? 'Bilder schön als Galerie' : 'Normale Dateiliste'} on={galleryMode} onToggle={() => setGalleryMode(!galleryMode)}/>}
              <ShareToggleRow icon={Ic.eye} title="Datei-Infos anzeigen" desc="Größe, Dateiname, Datum im Viewer" on={showInfo} onToggle={() => setShowInfo(!showInfo)}/>
              <ShareToggleRow icon={Ic.mail} title="Auf Englisch" desc={english ? 'Seite und Mails für diesen Link auf Englisch' : 'Seite und Mails auf Deutsch'} on={english} onToggle={() => setEnglish(!english)}/>
              {folder && <ShareToggleRow icon={Ic.star} title="Bewertungs-Punkte" desc="Rot/Gelb/Grün markieren erlauben" on={showLabels} onToggle={() => setShowLabels(!showLabels)}/>}
              {coverPicker}
              {selectionToggle}
              <ShareToggleRow icon={Ic.lock} title="Mit Passwort schützen" desc={withPassword ? (created.has_password || created.password_hash ? 'Aktiv — leer lassen = unverändert' : 'Neues Passwort setzen') : 'Kein Schutz'} on={withPassword} onToggle={() => setWithPassword(!withPassword)}/>
              {withPassword && <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={created.has_password || created.password_hash ? 'Neues Passwort (leer = unverändert)' : 'Passwort eingeben'} style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', marginTop: 8 }}/>}
              <ShareToggleRow icon={Ic.clock} title="Ablaufdatum" desc={withExpiry ? expiresAt : 'Nie'} on={withExpiry} onToggle={() => setWithExpiry(!withExpiry)}/>
              {withExpiry && <input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', marginTop: 8 }}/>}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
                <Btn variant="ghost" size="sm" icon={Ic.trash(13)} onClick={delShare}>Löschen</Btn>
                <Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={() => { setCreated(null); }}>Neuer Link</Btn>
                <span style={{ flex: 1 }}/>
                <Btn variant="primary" size="sm" disabled={busy} icon={busy ? Ic.loader(13) : Ic.check(13)} onClick={editShare}>Speichern</Btn>
              </div>
            </div>
          ) : (
            <>
              <ShareToggleRow icon={Ic.download} title="Download erlauben" desc="ZIP & Einzeldownload" on={allowDownload} onToggle={() => setAllowDownload(!allowDownload)}/>
              {folder && <ShareToggleRow icon={Ic.fileImg} title="Galerie-Ansicht" desc={galleryMode ? 'Bilder schön als Galerie' : 'Normale Dateiliste'} on={galleryMode} onToggle={() => setGalleryMode(!galleryMode)}/>}
              <ShareToggleRow icon={Ic.eye} title="Datei-Infos anzeigen" desc="Größe, Dateiname, Datum im Viewer" on={showInfo} onToggle={() => setShowInfo(!showInfo)}/>
              <ShareToggleRow icon={Ic.mail} title="Auf Englisch" desc={english ? 'Seite und Mails für diesen Link auf Englisch' : 'Seite und Mails auf Deutsch'} on={english} onToggle={() => setEnglish(!english)}/>
              {folder && <ShareToggleRow icon={Ic.star} title="Bewertungs-Punkte" desc="Rot/Gelb/Grün markieren erlauben" on={showLabels} onToggle={() => setShowLabels(!showLabels)}/>}
              {coverPicker}
              {selectionToggle}
              <ShareToggleRow icon={Ic.lock} title="Mit Passwort schützen" desc={withPassword ? 'Aktiv' : 'Kein Schutz'} on={withPassword} onToggle={() => setWithPassword(!withPassword)}/>
              {withPassword && <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Passwort eingeben" placeholder="Passwort eingeben" style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', marginTop: 8 }}/>}
              <ShareToggleRow icon={Ic.clock} title="Ablaufdatum" desc={withExpiry ? expiresAt : 'Nie'} on={withExpiry} onToggle={() => setWithExpiry(!withExpiry)}/>
              {withExpiry && (
                <div style={{ marginTop: 8 }}>
                  <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                    {[{ l: '1 Tag', d: 1 }, { l: '7 Tage', d: 7 }, { l: '14 Tage', d: 14 }, { l: '30 Tage', d: 30 }].map((p) => {
                      const dt = (() => { const x = new Date(); x.setDate(x.getDate() + p.d); return x.toISOString().slice(0, 10); })();
                      const active = expiresAt === dt;
                      return (
                        <button key={p.d} type="button" onClick={() => setExpiresAt(dt)} style={{
                          height: 30, padding: '0 12px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5,
                          border: '1px solid ' + (active ? 'transparent' : 'var(--border)'),
                          background: active ? 'var(--accent-grad)' : 'var(--surface-hi)', color: active ? '#fff' : 'var(--fg-2)',
                        }}>{p.l}</button>
                      );
                    })}
                  </div>
                  <input type="date" value={expiresAt} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setExpiresAt(e.target.value)} style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit' }}/>
                </div>
              )}
              <ShareToggleRow icon={Ic.users} title="Per E-Mail einladen" desc={withInvite ? 'Empfänger bekommen den Link' : 'Nur Link erstellen'} on={withInvite} onToggle={() => setWithInvite(!withInvite)}/>
              {withInvite && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                  <input value={emails} onChange={(e) => setEmails(e.target.value)} aria-label="E-Mails, durch Komma getrennt" placeholder="E-Mails, durch Komma getrennt"
                    style={{ width: '100%', height: 38, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)' }}/>
                  <textarea value={message} onChange={(e) => setMessage(e.target.value)} aria-label="Nachricht (optional)" placeholder="Nachricht (optional)"
                    style={{ width: '100%', minHeight: 56, padding: '10px 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg-2)', resize: 'vertical' }}/>
                </div>
              )}
            </>
          )}
        </div>
        {!created && (
          <div style={{ marginTop: 20, padding: '14px 28px', background: 'var(--surface-hi)', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'flex-end' }}>
            <Btn variant="ghost" size="md" onClick={onClose}>Abbrechen</Btn>
            <Btn variant="primary" size="md" disabled={busy} onClick={create} icon={busy ? Ic.loader(15) : Ic.link(15)}>{busy ? 'Erstelle…' : 'Link erstellen'}</Btn>
          </div>
        )}
      </Glass>
    </div>
  );
}

function Field({ label, hint, children }) {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <label style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{label}</label>
        {hint && <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>· {hint}</span>}
      </div>
      {children}
    </div>
  );
}

function ConstraintBox({ icon, title, enabled, onToggle, children }) {
  return (
    <div style={{
      padding: '12px 14px', borderRadius: 'var(--r-sm)',
      background: enabled ? 'color-mix(in oklab, var(--accent) 8%, var(--surface-hi))' : 'var(--surface-hi)',
      border: '1px solid ' + (enabled ? 'color-mix(in oklab, var(--accent) 30%, transparent)' : 'var(--border)'),
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ width: 30, height: 30, borderRadius: 'var(--r-xs)', background: enabled ? 'var(--accent-grad)' : 'var(--surface-hi)', color: enabled ? '#fff' : 'var(--fg-3)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{icon(14)}</div>
        <div style={{ flex: 1, fontSize: 13, fontWeight: 540 }}>{title}</div>
        <Toggle on={enabled} onClick={onToggle}/>
      </div>
      {children}
    </div>
  );
}

export function UploadLinkModal({ allFolders, defaultFolderId, onClose, onCreated, basePath }) {
  const [folderId, setFolderId] = useState(defaultFolderId || null);
  const [title, setTitle] = useState('Dateien hochladen');
  const [description, setDescription] = useState('');
  const [withPassword, setWithPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [withExpiry, setWithExpiry] = useState(false);
  const [expiresAt, setExpiresAt] = useState(() => { const d = new Date(); d.setDate(d.getDate() + 14); return d.toISOString().slice(0, 10); });
  const [maxFiles, setMaxFiles] = useState(20);
  const [maxFileSizeGb, setMaxFileSizeGb] = useState(2);
  const [withMaxFiles, setWithMaxFiles] = useState(true);
  const [withMaxFileSize, setWithMaxFileSize] = useState(true);
  const [reqName, setReqName] = useState(false);
  const [checklistMode, setChecklistMode] = useState(false);
  const [checklist, setChecklist] = useState(['']);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  const create = async () => {
    if (!folderId) { toast('Zielordner wählen', 'error'); return; }
    const items = checklist.map((x) => x.trim()).filter(Boolean);
    if (checklistMode && !items.length) { toast('Mindestens einen Checklisten-Punkt angeben', 'error'); return; }
    setBusy(true);
    try {
      const body = { folder_id: folderId, title, description: description || null, require_uploader_name: reqName };
      if (checklistMode && items.length) body.checklist = items.map((label) => ({ label }));
      if (withPassword && password) body.password = password;
      if (withExpiry && expiresAt) body.expires_at = expiresAt + ' 23:59:59';
      if (withMaxFiles) body.max_files = Number(maxFiles);
      if (withMaxFileSize) body.max_file_size = Math.round(Number(maxFileSizeGb) * 1024 * 1024 * 1024);
      const data = await API.newUploadLink(body);
      setCreated(data.upload_link);
      onCreated && onCreated();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };

  const url = created ? location.origin + (basePath || '') + '/u/' + created.token : '';

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 600, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '22px 28px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 40, height: 40, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 16px var(--accent-glow)' }}>{Ic.inbox(18)}</div>
          <div style={{ flex: 1 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>Upload-Link erstellen</h2>
            <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Externe können Dateien hochladen — ohne Anmeldung</div>
          </div>
          <IconBtn onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        {created ? (
          <div style={{ padding: '24px 28px' }}>
            <div style={{ marginBottom: 14, fontSize: 14, fontWeight: 540 }}>Upload-Link ist bereit:</div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 8px 8px 16px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', marginBottom: 16 }}>
              <span style={{ color: 'var(--fg-3)' }}>{Ic.link(14)}</span>
              <span style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{url}</span>
              <Btn variant="primary" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(url); toast('Link kopiert', 'success'); }}>Kopieren</Btn>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)', textAlign: 'center', padding: '8px 0 16px' }}>Diesen Link an deinen Kunden senden. Er kann sofort hochladen — ohne Account.</div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Btn variant="primary" onClick={onClose}>Fertig</Btn></div>
          </div>
        ) : (
          <>
            <div style={{ padding: '20px 28px', display: 'flex', flexDirection: 'column', gap: 16 }}>
              <Field label="Titel" hint="Wird auf der Upload-Seite groß angezeigt">
                <input value={title} onChange={(e) => setTitle(e.target.value)} style={{ width: '100%', height: 40, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
              </Field>
              <Field label="Beschreibung (optional)">
                <textarea value={description} onChange={(e) => setDescription(e.target.value)} aria-label="Hi! Bitte alle Rohdaten hier ablegen" placeholder="Hi! Bitte alle Rohdaten hier ablegen." style={{ width: '100%', minHeight: 64, padding: '12px 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5, resize: 'vertical' }}/>
              </Field>
              {allFolders && allFolders.length > 0 && (
                <Field label="Zielordner" hint="Ordner, in den hochgeladene Dateien landen">
                  <FolderTreePicker allFolders={allFolders} value={folderId} onChange={setFolderId}/>
                </Field>
              )}
              <div>
                <div style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                  {[['simple', 'Einfacher Upload'], ['checklist', 'Checkliste']].map(([k, l]) => {
                    const on = (k === 'checklist') === checklistMode;
                    return <button key={k} type="button" onClick={() => setChecklistMode(k === 'checklist')} style={{ height: 30, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540, background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)' }}>{l}</button>;
                  })}
                </div>
                {checklistMode && (
                  <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Punkte, die der Kunde abarbeitet — pro Punkt kann er mehrere Dateien hochladen, danach ist der Punkt erledigt.</div>
                    {checklist.map((item, i) => (
                      <div key={i} style={{ display: 'flex', gap: 8 }}>
                        <input value={item} onChange={(e) => setChecklist((s) => s.map((x, idx) => idx === i ? e.target.value : x))} placeholder={'z. B. ' + (i === 0 ? 'Personalausweis' : i === 1 ? 'Gewerbeschein' : 'Dokument')} style={{ flex: 1, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)' }}/>
                        <IconBtn size={38} title="Entfernen" onClick={() => setChecklist((s) => s.length > 1 ? s.filter((_, idx) => idx !== i) : [''])} style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>{Ic.trash(14)}</IconBtn>
                      </div>
                    ))}
                    <Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={() => setChecklist((s) => [...s, ''])} style={{ alignSelf: 'flex-start' }}>Punkt hinzufügen</Btn>
                  </div>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <ConstraintBox icon={Ic.lock} title="Passwort" enabled={withPassword} onToggle={() => setWithPassword(!withPassword)}>
                  {withPassword && <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="••••••••" placeholder="••••••••" style={{ width: '100%', marginTop: 6, height: 32, padding: '0 10px', borderRadius: 'var(--r-xs)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 12, color: 'var(--fg)' }}/>}
                </ConstraintBox>
                <ConstraintBox icon={Ic.clock} title="Ablauf" enabled={withExpiry} onToggle={() => setWithExpiry(!withExpiry)}>
                  {withExpiry && <input type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} style={{ width: '100%', marginTop: 6, height: 32, padding: '0 10px', borderRadius: 'var(--r-xs)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 12, color: 'var(--fg)', fontFamily: 'inherit' }}/>}
                </ConstraintBox>
                <ConstraintBox icon={Ic.fileGen} title="Max. pro Datei" enabled={withMaxFileSize} onToggle={() => setWithMaxFileSize(!withMaxFileSize)}>
                  {withMaxFileSize && <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6 }}><input type="number" min={1} value={maxFileSizeGb} onChange={(e) => setMaxFileSizeGb(e.target.value)} style={{ width: 60, height: 32, padding: '0 10px', borderRadius: 'var(--r-xs)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 12, color: 'var(--fg)' }}/><span style={{ fontSize: 12, color: 'var(--fg-3)' }}>GB</span></div>}
                </ConstraintBox>
                <ConstraintBox icon={Ic.bolt} title="Max. Anzahl" enabled={withMaxFiles} onToggle={() => setWithMaxFiles(!withMaxFiles)}>
                  {withMaxFiles && <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6 }}><input type="number" min={1} value={maxFiles} onChange={(e) => setMaxFiles(e.target.value)} style={{ width: 60, height: 32, padding: '0 10px', borderRadius: 'var(--r-xs)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 12, color: 'var(--fg)' }}/><span style={{ fontSize: 12, color: 'var(--fg-3)' }}>Dateien</span></div>}
                </ConstraintBox>
              </div>
              <ShareToggleRow icon={Ic.users} title="Name des Uploaders abfragen" desc={reqName ? 'Pflichtfeld' : 'Optional'} on={reqName} onToggle={() => setReqName(!reqName)}/>
            </div>
            <div className="nyza-modal-foot" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '16px 28px', borderTop: '1px solid var(--border)', background: 'var(--surface-hi)' }}>
              <span className="foot-note" style={{ fontSize: 12, color: 'var(--fg-3)', flex: 1 }}>Sicherer Upload · 256-bit Verschlüsselung</span>
              <Btn variant="ghost" size="md" onClick={onClose}>Abbrechen</Btn>
              <Btn variant="primary" size="md" disabled={busy} onClick={create} icon={busy ? Ic.loader(15) : Ic.link(15)}>{busy ? 'Erstelle…' : 'Link erstellen'}</Btn>
            </div>
          </>
        )}
      </Glass>
    </div>
  );
}

// ───── Rename folder modal ─────────────────────────────────────────────────
export function RenameFolderModal({ folder, onClose, onSaved }) {
  const [name, setName] = useState(folder.name);
  const [kind, setKind] = useState(folder.kind || 'normal');
  const [tone, setTone] = useState(folder.tone || 'violet');
  const [autoRename, setAutoRename] = useState(!!folder.auto_rename);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try { await API.renameFolder(folder.id, { name: name.trim(), kind, tone, auto_rename: autoRename ? 1 : 0 }); toast('Gespeichert', 'success'); onSaved && onSaved(); onClose(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 440, borderRadius: 'var(--r-xl)', padding: 28 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
          <div style={{ width: 40, height: 40, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 16px var(--accent-glow)' }}>{Ic.folder(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>Ordner bearbeiten</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') onClose(); }}
            style={{ height: 42, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
          <div style={{ display: 'flex', gap: 10 }}>
            <select value={kind} onChange={(e) => setKind(e.target.value)} style={{ flex: 1, height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg)' }}>
              <option value="normal">Dateien</option><option value="gallery">Galerie</option>
            </select>
            <select value={tone} onChange={(e) => setTone(e.target.value)} style={{ flex: 1, height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg)' }}>
              {FOLDER_COLOR_KEYS.map((k) => <option key={k} value={k}>{FOLDER_TONES[k].label}</option>)}
            </select>
          </div>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 13, color: 'var(--fg-2)', padding: '4px 2px' }}>
            <input type="checkbox" checked={autoRename} onChange={(e) => setAutoRename(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
            <span>Belege automatisch umbenennen (OCR)<br/><span style={{ fontSize: 11, color: 'var(--fg-4)' }}>Neue Fotos/PDFs werden zu „Datum_Lieferant_Betrag" umbenannt.</span></span>
          </label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
            <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
            <Btn variant="primary" disabled={busy || !name.trim()} onClick={save} icon={busy ? Ic.loader(15) : null}>Speichern</Btn>
          </div>
        </div>
      </Glass>
    </div>
  );
}

export function RenameFileModal({ file, onClose, onSaved }) {
  const [name, setName] = useState(file.name);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  // Pre-select the name up to the last dot so typing over it doesn't touch
  // the extension — matches Finder/Explorer rename behavior.
  useEffect(() => {
    const el = inputRef.current; if (!el) return;
    const dot = file.name.lastIndexOf('.');
    el.focus(); el.setSelectionRange(0, dot > 0 ? dot : file.name.length);
  }, []);
  const save = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try { await API.renameFile(file.id, name.trim()); toast('Gespeichert', 'success'); onSaved && onSaved(); onClose(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 440, borderRadius: 'var(--r-xl)', padding: 28 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
          <div style={{ width: 40, height: 40, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 4px 16px var(--accent-glow)' }}><FileIcon kind={file.kind || 'doc'} size={18} tint={file.hue}/></div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>Datei umbenennen</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <input ref={inputRef} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') onClose(); }}
          style={{ width: '100%', height: 42, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy || !name.trim()} onClick={save} icon={busy ? Ic.loader(15) : null}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// Set or remove a folder's vault password.
function FolderLockModal({ folder, mode, onClose, onDone }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const remove = mode === 'remove';
  const submit = async () => {
    if (!pw) return;
    if (!remove && pw !== pw2) { toast('Passwörter stimmen nicht überein', 'error'); return; }
    setBusy(true);
    try {
      if (remove) { await API.unlockFolder(folder.id, pw); try { sessionStorage.removeItem('nyza.flock.' + folder.id); } catch {} toast('Sperre entfernt', 'success'); }
      else { await API.lockFolder(folder.id, pw); try { sessionStorage.setItem('nyza.flock.' + folder.id, pw); } catch {} toast('Ordner gesperrt', 'success'); }
      onDone && onDone(); onClose();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 42, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 400, borderRadius: 'var(--r-xl)', padding: 26 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.lock(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{remove ? 'Sperre entfernen' : 'Ordner sperren'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginBottom: 14 }}>{remove ? 'Aktuelles Passwort eingeben, um die Sperre zu entfernen.' : `„${folder.name}" verlangt künftig dieses Passwort, bevor der Inhalt sichtbar wird.`}</div>
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} placeholder={remove ? 'Passwort' : 'Neues Passwort'} style={fld}/>
          {!remove && <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} aria-label="Passwort wiederholen" placeholder="Passwort wiederholen" style={fld}/>}
          <Btn variant="primary" full type="submit" disabled={busy || !pw} icon={busy ? Ic.loader(15) : Ic.lock(15)}>{remove ? 'Entfernen' : 'Sperren'}</Btn>
        </form>
      </Glass>
    </div>
  );
}

// ───── Move modal (folder picker) ───────────────────────────────────────────
// `excludeId` removes a folder + its descendants from the targets (moving a
// folder into its own subtree is invalid). `allowRoot` adds a top-level target.
export function MoveModal({ title = 'Verschieben nach', allFolders, excludeId, allowRoot = true, startId = null, onMove, onClose }) {
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  // Allowed targets: everything except the moved folders and their subtrees.
  const allowed = useMemo(() => folderTreeRows(allFolders, excludeId).map((r) => r.f), [allFolders, excludeId]);
  const byId = useMemo(() => Object.fromEntries(allowed.map((f) => [f.id, f])), [allowed]);
  const [cur, setCur] = useState(() => (startId && byId[startId] ? startId : null));
  const subCount = useMemo(() => { const c = {}; allowed.forEach((f) => { if (f.parent_id) c[f.parent_id] = (c[f.parent_id] || 0) + 1; }); return c; }, [allowed]);
  const pathOf = (id) => { const p = []; for (let f = byId[id]; f; f = byId[f.parent_id]) p.unshift(f); return p; };
  const crumbs = cur ? pathOf(cur) : [];
  const needle = q.trim().toLowerCase();
  const list = needle
    ? allowed.filter((f) => f.name.toLowerCase().includes(needle)).slice(0, 60)
    : allowed.filter((f) => (f.parent_id || null) === cur);
  const canPick = cur != null || allowRoot;

  const pick = async (target) => {
    setBusy(true);
    try { await onMove(target); } finally { setBusy(false); }
  };
  const open = (id) => { setCur(id); setQ(''); };

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 620, borderRadius: 'var(--r-xl)', padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', height: 'min(640px, 85vh)' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 20px 12px', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 34, height: 34, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.folder(16)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{title}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '0 20px 10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', height: 38, borderRadius: 'var(--r-sm)', border: '1px solid var(--border)', background: 'var(--surface-hi)', color: 'var(--fg-3)' }}>
            {Ic.search(15)}
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label="Ordner suchen" placeholder="Ordner suchen …"
              style={{ flex: 1, border: 'none', outline: 'none', background: 'transparent', color: 'var(--fg)', fontFamily: 'inherit', fontSize: 14 }}/>
            {q && <IconBtn size={24} onClick={() => setQ('')}>{Ic.close(12)}</IconBtn>}
          </div>
        </div>
        {!needle && (
          <div style={{ padding: '0 20px 10px', display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 13 }}>
            <button onClick={() => open(null)} style={crumbStyle(cur == null)}>{Ic.home(13)} Hauptebene</button>
            {crumbs.map((f) => (
              <React.Fragment key={f.id}>
                <span style={{ color: 'var(--fg-4)' }}>{Ic.chevronR(12)}</span>
                <button onClick={() => open(f.id)} style={crumbStyle(f.id === cur)}>{f.name}</button>
              </React.Fragment>
            ))}
          </div>
        )}
        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 20px 16px', borderTop: '1px solid var(--border)' }}>
          {needle ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 8 }}>
              {list.map((f) => (
                <button key={f.id} onClick={() => open(f.id)} style={{ ...moveRowStyle(0), alignItems: 'center' }}>
                  <span style={{ color: 'var(--accent)' }}>{f.kind === 'gallery' ? Ic.fileImg(16) : Ic.folder(16)}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-4)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {['Hauptebene', ...pathOf(f.parent_id).map((p) => p.name)].join(' › ')}
                    </div>
                  </span>
                  <span style={{ color: 'var(--fg-4)' }}>{Ic.chevronR(13)}</span>
                </button>
              ))}
              {list.length === 0 && <div style={{ padding: 24, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Kein Ordner gefunden.</div>}
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 10, paddingTop: 12 }}>
              {list.map((f) => (
                <button key={f.id} onClick={() => open(f.id)} title={f.name} style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: '14px 8px 10px',
                  borderRadius: 'var(--r-md)', border: '1px solid var(--border)', background: 'var(--surface-hi)',
                  color: 'var(--fg)', cursor: 'pointer', fontFamily: 'inherit', minWidth: 0,
                }}>
                  <span style={{ color: 'var(--accent)' }}>{f.kind === 'gallery' ? Ic.fileImg(34) : Ic.folder(34)}</span>
                  <span style={{ fontSize: 12.5, fontWeight: 500, width: '100%', textAlign: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                  <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>{subCount[f.id] ? subCount[f.id] + ' Unterordner' : 'keine Unterordner'}</span>
                </button>
              ))}
              {list.length === 0 && <div style={{ gridColumn: '1 / -1', padding: 24, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Keine Unterordner – du kannst hierher verschieben.</div>}
            </div>
          )}
        </div>
        <div style={{ padding: '12px 20px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            Ziel: <b style={{ color: 'var(--fg)' }}>{cur ? byId[cur]?.name : 'Hauptebene'}</b>
          </div>
          <Btn variant="glass" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy || !canPick} icon={busy ? Ic.loader(14) : Ic.folder(14)} onClick={() => pick(cur)}>Hierher verschieben</Btn>
        </div>
      </Glass>
    </div>
  );
}
function crumbStyle(active) {
  return {
    display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', borderRadius: 'var(--r-xs)',
    border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
    background: active ? 'var(--surface-hi)' : 'transparent', color: active ? 'var(--fg)' : 'var(--fg-3)', fontWeight: active ? 600 : 400,
  };
}
function moveRowStyle(depth) {
  return {
    display: 'flex', alignItems: 'center', gap: 10, width: '100%',
    padding: '10px 12px', paddingLeft: 12 + depth * 18,
    borderRadius: 'var(--r-sm)', border: 'none', cursor: 'pointer',
    fontFamily: 'inherit', fontSize: 13.5, textAlign: 'left',
    background: 'transparent', color: 'var(--fg)',
  };
}

// Flatten a folder list into a depth-ordered [{f, depth}] tree for nested
// pickers (Verschieben, Upload-Link Zielordner, Portal-Freigaben) — shared so
// every "pick a folder" UI in the app looks/behaves the same.
function folderTreeRows(allFolders, excludeId) {
  const byParent = {};
  allFolders.forEach((f) => { (byParent[f.parent_id || 0] ||= []).push(f); });
  const excluded = new Set();
  if (excludeId) {
    const walk = (id) => { excluded.add(id); (byParent[id] || []).forEach((c) => walk(c.id)); };
    (Array.isArray(excludeId) ? excludeId : [excludeId]).forEach(walk);
  }
  const rows = [];
  const visit = (parentId, depth) => {
    (byParent[parentId] || []).forEach((f) => {
      if (excluded.has(f.id)) return;
      rows.push({ f, depth });
      visit(f.id, depth + 1);
    });
  };
  visit(0, 0);
  return rows;
}

// Inline (non-modal) nested folder tree picker — single-select (value is a
// folder id) or multi-select (value is a Set of ids).
function FolderTreePicker({ allFolders, value, onChange, multi = false, excludeId, maxHeight = 220 }) {
  const rows = folderTreeRows(allFolders, excludeId);
  const isSel = (id) => multi ? value.has(id) : value === id;
  const toggle = (id) => {
    if (multi) { const next = new Set(value); next.has(id) ? next.delete(id) : next.add(id); onChange(next); }
    else onChange(id);
  };
  return (
    <div style={{ maxHeight, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 1, border: '1px solid var(--border)', borderRadius: 'var(--r-sm)', padding: 4, background: 'var(--surface-hi)' }}>
      {rows.map(({ f, depth }) => {
        const sel = isSel(f.id);
        return (
          <button key={f.id} type="button" onClick={() => toggle(f.id)} style={{
            display: 'flex', alignItems: 'center', gap: 8, width: '100%',
            padding: '7px 10px', paddingLeft: 10 + depth * 18,
            borderRadius: 'var(--r-xs)', border: 'none', cursor: 'pointer',
            fontFamily: 'inherit', fontSize: 13, textAlign: 'left',
            background: sel ? 'var(--accent)' : 'transparent', color: sel ? '#fff' : 'var(--fg)',
          }}>
            {multi && (
              <span style={{ width: 14, height: 14, borderRadius: 4, border: '1.5px solid ' + (sel ? '#fff' : 'var(--border-hi)'), display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, background: sel ? 'rgba(255,255,255,0.2)' : 'transparent' }}>{sel && Ic.check(10)}</span>
            )}
            <span style={{ color: sel ? '#fff' : 'var(--accent)', flexShrink: 0 }}>{f.kind === 'gallery' ? Ic.fileImg(14) : Ic.folder(14)}</span>
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
          </button>
        );
      })}
      {rows.length === 0 && <div style={{ padding: 14, textAlign: 'center', color: 'var(--fg-3)', fontSize: 12.5 }}>Keine Ordner vorhanden.</div>}
    </div>
  );
}

// ───── small shared bits ───────────────────────────────────────────────────
function greeting() {
  const h = new Date().getHours();
  if (h < 11) return 'Guten Morgen';
  if (h < 18) return 'Hallo';
  return 'Guten Abend';
}

function SectionHeader({ title, count, action }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, letterSpacing: -0.4, margin: 0 }}>{title}</h2>
        {count != null && <span style={{ fontSize: 12, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums' }}>{count}</span>}
      </div>
      {action}
    </div>
  );
}

// Standalone version history for ANY file (not just text). Lists snapshots with
// restore + download — the binary-aware counterpart to the editor's history.
function VersionHistoryModal({ file, onClose, onChanged }) {
  const [list, setList] = useState(null);
  const load = useCallback(() => { API.versions(file.id).then((d) => setList(d.versions || [])).catch((e) => { toast(e.message, 'error'); setList([]); }); }, [file.id]);
  useEffect(() => { load(); }, [load]);
  const restore = async (v) => {
    if (!await confirmDialog({ title: 'Version wiederherstellen?', message: 'Die aktuelle Fassung wird vorher automatisch im Verlauf gesichert.', confirmLabel: 'Wiederherstellen', icon: Ic.rotate(22) })) return;
    try { await API.restoreVersion(file.id, v.id); toast('Version wiederhergestellt', 'success'); load(); onChanged && onChanged(); }
    catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', overflow: 'hidden', display: 'flex', flexDirection: 'column', maxHeight: '74vh' }}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ color: 'var(--accent)' }}>{Ic.clock(18)}</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Versionsverlauf</h2>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</div>
          </div>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ overflowY: 'auto', padding: 10 }}>
          {list === null ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(20)}</div>
          ) : list.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Noch keine früheren Versionen.<br/>Sie entstehen automatisch, wenn du eine Datei gleichen Namens erneut hochlädst oder speicherst.</div>
          ) : list.map((v, i) => (
            <div key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', marginBottom: 6 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 500 }}>{i === 0 ? 'Neueste Version' : 'Version ' + (list.length - i)} · {humanSize(v.size)}</div>
                <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{timeAgo(v.created_at)}</div>
              </div>
              <a href={API.versionRawUrl(file.id, v.id)} download style={{ textDecoration: 'none' }}>
                <IconBtn size={30} title="Diese Version herunterladen">{Ic.download(14)}</IconBtn>
              </a>
              <Btn variant="glass" size="sm" icon={Ic.rotate(13)} onClick={() => restore(v)}>Wiederherstellen</Btn>
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}

function NewFolderModal({ title = 'Neuer Ordner', onCreate, onCancel, onClose, allowEncrypt = false }) {
  const [name, setName] = useState('');
  const [encrypt, setEncrypt] = useState(false);
  const [encPw, setEncPw] = useState('');
  const [encPw2, setEncPw2] = useState('');
  const [kind, setKind] = useState('normal');
  const [tone, setTone] = useState('violet');
  const [templateId, setTemplateId] = useState('');
  const [templates, setTemplates] = useState(() => JSON.parse(localStorage.getItem('nyza.folderTemplates') || '[]'));
  const inputRef = useRef(null);
  useEffect(() => { setTimeout(() => inputRef.current?.focus(), 60); }, []);
  const handleCancel = onCancel || onClose;
  const submit = () => {
    if (!name.trim()) return;
    if (encrypt) {
      if (encPw.length < 8) { toast('Das Passwort braucht mindestens 8 Zeichen', 'error'); return; }
      if (encPw !== encPw2) { toast('Die Passwörter stimmen nicht überein', 'error'); return; }
    }
    onCreate(name.trim(), kind, tone, encrypt ? null : (templateId || null), encrypt ? encPw : null);
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onCancel}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '22px 24px 0' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
            <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff' }}>{Ic.folder(18)}</div>
            <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{title}</h2>
            <IconBtn size={30} onClick={onCancel}>{Ic.close(16)}</IconBtn>
          </div>
          <input ref={inputRef} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') submit(); if (e.key === 'Escape') onCancel(); }}
            aria-label="Ordnername" placeholder="Ordnername"
            style={{ width: '100%', height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', marginBottom: 18 }}
            onFocus={(e) => { e.target.style.borderColor = 'var(--accent)'; }} onBlur={(e) => { e.target.style.borderColor = 'var(--border)'; }}
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 18 }}>
            {[
              { k: 'normal', icon: Ic.folder(28), label: 'Dateien', desc: 'Normale Datei- und Ordnerverwaltung' },
              { k: 'gallery', icon: Ic.fileImg(28), label: 'Galerie', desc: 'Bilder & Videos in chronologischer Ansicht mit Markierungsfunktion' },
            ].map(({ k, icon, label, desc }) => (
              <button key={k} type="button" onClick={() => setKind(k)} style={{
                padding: '14px 12px', borderRadius: 'var(--r-md)', cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
                border: '2px solid ' + (kind === k ? 'var(--accent)' : 'var(--border)'),
                background: kind === k ? 'color-mix(in oklab, var(--accent) 10%, var(--surface))' : 'var(--surface-hi)',
                boxShadow: kind === k ? '0 0 0 3px var(--accent-glow)' : 'none',
                transition: 'all .15s',
              }}>
                <div style={{ color: kind === k ? 'var(--accent)' : 'var(--fg-3)', marginBottom: 8 }}>{icon}</div>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)', marginBottom: 4 }}>{label}</div>
                <div style={{ fontSize: 11.5, color: 'var(--fg-3)', lineHeight: 1.4 }}>{desc}</div>
              </button>
            ))}
          </div>
          <div style={{ marginBottom: templates.length > 0 ? 16 : 20 }}>
            <div style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-3)', marginBottom: 8 }}>Farbe</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {FOLDER_COLOR_KEYS.map((k) => (
                <button key={k} type="button" onClick={() => setTone(k)} title={FOLDER_TONES[k].label} style={{
                  width: 28, height: 28, borderRadius: '50%', cursor: 'pointer', border: 'none', padding: 0,
                  background: folderDot(k),
                  outline: tone === k ? '2px solid var(--fg)' : '2px solid transparent',
                  outlineOffset: 2,
                }}/>
              ))}
            </div>
          </div>
          {allowEncrypt && (
            <div style={{ marginBottom: 18, padding: '12px 14px', borderRadius: 'var(--r-md)', border: '1px solid ' + (encrypt ? 'var(--accent)' : 'var(--border)'), background: encrypt ? 'color-mix(in oklab, var(--accent) 8%, var(--surface))' : 'var(--surface-hi)' }}>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
                <input type="checkbox" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
                <span>
                  <span style={{ fontSize: 13.5, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>{Ic.shield(14)} Verschlüsselt mit eigenem Passwort</span>
                  <span style={{ display: 'block', fontSize: 11.5, color: 'var(--fg-3)', marginTop: 3, lineHeight: 1.45 }}>Inhalte und Dateinamen liegen am Server und im Backup nur verschlüsselt. Nicht teilbar, nicht im Finder, keine Unterordner.</span>
                </span>
              </label>
              {encrypt && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}>
                  <input type="password" autoComplete="new-password" value={encPw} onChange={(e) => setEncPw(e.target.value)} placeholder="Ordner-Passwort (min. 8 Zeichen)" aria-label="Ordner-Passwort" style={{ height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' }}/>
                  <input type="password" autoComplete="new-password" value={encPw2} onChange={(e) => setEncPw2(e.target.value)} placeholder="Passwort wiederholen" aria-label="Passwort wiederholen" style={{ height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--bg)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' }}/>
                  <div style={{ fontSize: 12, color: 'var(--danger)', lineHeight: 1.45 }}>Passwort vergessen = Dateien weg. Niemand kann es zurücksetzen, auch kein Admin und kein Backup.</div>
                </div>
              )}
            </div>
          )}
          {templates.length > 0 && !encrypt && (
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-3)', marginBottom: 8 }}>Vorlage (optional)</div>
              <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={{
                width: '100%', height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)',
                background: 'var(--surface-hi)', border: '1px solid var(--border)',
                color: 'var(--fg)', fontSize: 13, fontFamily: 'inherit', outline: 'none',
              }}>
                <option value="">Keine Vorlage</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>{t.name} ({t.folders.length} Unterordner)</option>
                ))}
              </select>
              {templateId && (
                <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 5 }}>
                  Erstellt: {templates.find((t) => t.id === templateId)?.folders.join(', ')}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="nyza-modal-foot" style={{ padding: '14px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onCancel}>Abbrechen</Btn>
          <Btn variant="primary" disabled={!name.trim()} onClick={submit} icon={Ic.plus(15)}>Erstellen</Btn>
        </div>
      </Glass>
    </div>
  );
}

// Drag & drop of files from the computer: the whole area gets an overlay in the
// brand colour (follows the CI colour set in Darstellung) instead of a dashed frame.
// Internal drags (moving tiles onto folders) are ignored, so they never see it.
function useFileDrop(onFiles) {
  const [over, setOver] = useState(false);
  const external = (e) => { const t = [...(e.dataTransfer?.types || [])]; return t.includes('Files') && !t.includes('application/x-nyza-files'); };
  return [over, {
    onDragOver: (e) => { if (!external(e)) return; e.preventDefault(); if (!over) setOver(true); },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); },
    onDrop: (e) => { if (!external(e)) return; e.preventDefault(); setOver(false); readDataTransferFiles(e.dataTransfer).then((fs) => { if (fs.length) onFiles(fs); }); },
  }];
}

function DropOverlay({ show, target }) {
  if (!show) return null;
  return (
    <div className="nyza-drop-overlay" aria-hidden="true" style={{
      position: 'absolute', inset: 8, zIndex: 40, pointerEvents: 'none', borderRadius: 'var(--r-lg)',
      background: 'color-mix(in oklab, var(--accent) 16%, color-mix(in oklab, var(--bg) 55%, transparent))', color: 'var(--fg)',
      backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)',
      border: '2px solid color-mix(in oklab, var(--accent) 60%, transparent)',
      boxShadow: 'inset 0 0 120px -30px var(--accent-glow)',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, textAlign: 'center', padding: 24,
    }}>
      <div style={{ width: 60, height: 60, borderRadius: '50%', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 10px 30px -8px var(--accent-glow)' }}>{Ic.upload(26)}</div>
      <div style={{ fontSize: 19, fontWeight: 650, letterSpacing: -0.3 }}>Loslassen zum Hochladen</div>
      {target && <div style={{ fontSize: 13.5, color: 'var(--fg-2)' }}>in „{target}“</div>}
    </div>
  );
}

// Empty states: no box, just centred in the free space — the page itself is the drop target.
function EmptyHint({ icon, title, desc, actions }) {
  return (
    <div style={{ minHeight: 'min(46vh, 420px)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '32px 16px' }}>
      {icon && <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16, color: 'var(--fg-4)' }}>{icon}</div>}
      <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 6 }}>{title}</div>
      {desc && <div style={{ fontSize: 13.5, color: 'var(--fg-3)', maxWidth: 380, lineHeight: 1.5 }}>{desc}</div>}
      {actions && <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 20 }}>{actions}</div>}
    </div>
  );
}

// Apply client-side sort (Name / Größe / Datum) to files or folders. Pinned
// items stay on top, as the server lists them.
function sortItems(items, sort, sizeOf, dateOf) {
  const dir = sort.dir === 'asc' ? 1 : -1;
  const copy = [...items];
  copy.sort((a, b) => {
    const p = (Number(b.pinned) || 0) - (Number(a.pinned) || 0);
    if (p) return p;
    let r = 0;
    if (sort.by === 'name') r = String(a.name || '').localeCompare(String(b.name || ''), 'de', { numeric: true, sensitivity: 'base' });
    else if (sort.by === 'size') r = (sizeOf(a) || 0) - (sizeOf(b) || 0);
    else r = String(dateOf(a) || '').localeCompare(String(dateOf(b) || ''));
    return r * dir;
  });
  return copy;
}
function sortFiles(files, sort) {
  return sortItems(files, sort, (f) => f.size, (f) => f.created_at);
}
function sortFolders(folders, sort) {
  return sortItems(folders, sort, (f) => f.total_size, (f) => f.updated_at || f.created_at);
}

// ───── Global search (⌘K / Ctrl+K palette) ─────────────────────────────────
const eur = (n) => Number(n || 0).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

function GlobalSearch({ onClose, onPickFile, onPickFolder, onGoto }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState(null);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setRes(null); setLoading(false); return; }
    let off = false; setLoading(true);
    const t = setTimeout(() => {
      API.search(term)
        .then((d) => { if (!off) setRes(d); })
        .catch(() => { if (!off) setRes(null); })
        .finally(() => { if (!off) setLoading(false); });
    }, 220);
    return () => { off = true; clearTimeout(t); };
  }, [q]);

  const groups = res ? [
    { key: 'folders',   label: 'Ordner',     icon: Ic.folder,  items: (res.folders || []).map((f) => ({ id: 'fo' + f.id, icon: Ic.folder, title: f.name, sub: 'Ordner', onPick: () => onPickFolder(f) })) },
    { key: 'files',     label: 'Dateien',    icon: Ic.fileGen, items: (res.files || []).map((f) => ({ id: 'fi' + f.id, icon: f.kind === 'image' ? Ic.fileImg : Ic.fileGen, title: f.name, sub: humanSize(f.size || 0), onPick: () => onPickFile(f) })) },
    { key: 'documents', label: 'Rechnungen & Angebote', icon: Ic.filePdf, items: (res.documents || []).map((d) => ({ id: 'do' + d.id, icon: Ic.filePdf, title: (d.type === 'offer' ? 'Angebot ' : 'Rechnung ') + d.number, sub: [d.client, eur(d.gross), d.paid ? 'bezahlt' : 'offen'].filter(Boolean).join(' · '), onPick: () => onGoto('accounting', { type: d.type, id: d.id }) })) },
    { key: 'expenses',  label: 'Ausgaben',   icon: Ic.archive, items: (res.expenses || []).map((e) => ({ id: 'ex' + e.id, icon: Ic.archive, title: e.vendor || e.description || 'Ausgabe', sub: [e.category, eur(e.gross)].filter(Boolean).join(' · '), onPick: () => onGoto('accounting', { type: 'expense', id: e.id }) })) },
    { key: 'contacts',  label: 'Kontakte',   icon: Ic.users,   items: (res.contacts || []).map((c) => ({ id: 'co' + c.id, icon: Ic.users, title: c.name, sub: [c.email, c.city].filter(Boolean).join(' · ') || (c.is_customer ? 'Kunde' : 'Kontakt'), onPick: () => onGoto('contacts', { id: c.id }) })) },
  ].filter((g) => g.items.length) : [];
  const total = groups.reduce((n, g) => n + g.items.length, 0);

  return (
    <div className="nyza-modal-backdrop nyza-modal-top" onClick={onClose} style={{ alignItems: 'flex-start', paddingTop: '10vh' }}>
      <Glass style={{ width: '100%', maxWidth: 620, borderRadius: 'var(--r-xl)', padding: 0, overflow: 'hidden', maxHeight: '76vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '16px 18px', borderBottom: '1px solid var(--border)' }}>
          <span style={{ color: 'var(--fg-3)', display: 'flex' }}>{loading ? Ic.loader(18) : Ic.search(18)}</span>
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onClose()}
            aria-label="Dateien, Rechnungen, Ausgaben, Kontakte" placeholder="Dateien, Rechnungen, Ausgaben, Kontakte…"
            style={{ flex: 1, height: 32, border: 'none', outline: 'none', background: 'transparent', fontSize: 16, color: 'var(--fg)' }}/>
          <kbd style={{ fontSize: 11, color: 'var(--fg-3)', border: '1px solid var(--border)', borderRadius: 6, padding: '2px 6px' }}>Esc</kbd>
        </div>
        <div style={{ overflowY: 'auto', padding: 8 }}>
          {q.trim().length < 2 && (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Mindestens 2 Zeichen eingeben…</div>
          )}
          {q.trim().length >= 2 && !loading && total === 0 && (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Nichts gefunden zu „{q.trim()}".</div>
          )}
          {groups.map((g) => (
            <div key={g.key} style={{ marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 10px 4px', fontSize: 11, fontWeight: 600, letterSpacing: 0.4, textTransform: 'uppercase', color: 'var(--fg-3)' }}>
                <span style={{ display: 'flex' }}>{g.icon(13)}</span>{g.label}
              </div>
              {g.items.map((it) => (
                <button key={it.id} onClick={() => { it.onPick(); onClose(); }}
                  style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left', padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--fg)' }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-hi)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}>
                  <span style={{ color: 'var(--fg-2)', display: 'flex', flexShrink: 0 }}>{it.icon(17)}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.title}</span>
                    {it.sub && <span style={{ display: 'block', fontSize: 12, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.sub}</span>}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}

// ───── Dashboard (router shell) ────────────────────────────────────────────
export function Dashboard({ user, onUserChange, theme, onTheme, basePath }) {
  setPosterOwner(user?.id);
  const [view, setView] = useState('grid');
  const [sort, setSort] = useState({ by: 'date', dir: 'desc' });
  const [search, setSearch] = useState('');
  // The last view is remembered per account: a browser shared by two accounts
  // (or one that used to be signed in as someone else) otherwise reopened the
  // other account's folder on every start — "Not found", over and over.
  const navKey = 'nyza.nav.' + (user?.id ?? '');
  const [nav, setNav] = useState(() => { try { localStorage.removeItem('nyza.nav'); const s = JSON.parse(localStorage.getItem(navKey) || 'null'); if (s && s.name) return s; } catch {} return { name: 'files' }; }); // {name:'files'|'shared'|'links'|'activity'|'folder'|'apps'|'app-*', id?}
  useEffect(() => { try { localStorage.setItem(navKey, JSON.stringify({ ...nav, section: undefined, t: undefined, doc: undefined })); } catch {} }, [nav, navKey]); // one-off jumps (settings section, invoice from the bell) shouldn't replay on every reload
  // Browser-history integration: every in-app navigation pushes a history
  // entry, so the browser/phone back button steps through views (folder →
  // parent → … → dashboard) instead of jumping straight out.
  const navMounted = useRef(false);
  const navPopping = useRef(false);
  useEffect(() => {
    if (!navMounted.current) { navMounted.current = true; try { history.replaceState({ nyzaNav: nav }, ''); } catch {} return; }
    if (navPopping.current) { navPopping.current = false; return; }
    try { history.pushState({ nyzaNav: nav }, ''); } catch {}
  }, [nav]);
  useEffect(() => {
    const onPop = (e) => {
      // Back while a file is open closes the file — it doesn't also step
      // the folder view back underneath it.
      if (viewingRef.current) { viewingRef.current = false; setViewing(null); return; }
      const n = e.state && e.state.nyzaNav; if (n && n.name) { navPopping.current = true; setNav(n); setSearch(''); }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // Global shortcuts: ⌘K or / search, ? overview, and in the file views N new folder, U upload.
  const [showKeys, setShowKeys] = useState(false);
  const navNow = useRef(null); navNow.current = nav;
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); setSearchOpen((v) => !v); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || keysBlocked(e)) return;
      const n = navNow.current || {};
      const inFiles = n.name === 'files' || n.name === 'folder';
      const k = e.key.toLowerCase();
      if (e.key === '?') { e.preventDefault(); setShowKeys(true); }
      else if (e.key === '/') { e.preventDefault(); setSearchOpen(true); }
      else if (inFiles && k === 'n') { e.preventDefault(); setShowNewFolderMobile(true); }
      else if (inFiles && k === 'u') { e.preventDefault(); triggerUpload(n.name === 'folder' ? n.id : null); }
    };
    const open = () => setShowKeys(true);
    const go = (e) => setNav(e.detail); // the bell (and other parts outside the views) navigate this way
    window.addEventListener('keydown', onKey);
    window.addEventListener('nyza-keys', open);
    window.addEventListener('nyza-go', go);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('nyza-keys', open); window.removeEventListener('nyza-go', go); };
  }, []);
  const [stats, setStats] = useState(null);
  const [folders, setFolders] = useState([]);

  // modals / overlays
  const [shareTarget, setShareTarget] = useState(null);     // {folder} | {file}
  const [internalTarget, setInternalTarget] = useState(null); // {folder} | {file}
  const [showUploadLinkModal, setShowUploadLinkModal] = useState(false);
  const [uploadLinkFolder, setUploadLinkFolder] = useState(null);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  // Profile menu / Einstellungen app → the one settings page, optionally at a section.
  const openSettings = (section) => { setNav({ name: 'app-settings', section: section || undefined, t: Date.now() }); setSearch(''); };
  const [renameFolderTarget, setRenameFolderTarget] = useState(null);
  const [renameFileTarget, setRenameFileTarget] = useState(null);
  const [lockTarget, setLockTarget] = useState(null); // { folder, mode }
  const [moveTarget, setMoveTarget] = useState(null); // { kind:'folder'|'files', folder?, ids? }
  const [allFolders, setAllFolders] = useState([]);
  const [viewing, setViewing] = useState(null); // { items, index }
  // The open viewer gets its own history entry, so the browser / phone back
  // button closes it; closing it otherwise pops that entry again.
  const viewingRef = useRef(false);
  const openViewer = (f, list) => {
    const items = (list && list.length) ? list : [f];
    if (!viewingRef.current) { try { history.pushState({ nyzaNav: nav, nyzaViewer: true }, ''); } catch {} }
    viewingRef.current = true;
    setViewing({ items, index: Math.max(0, items.findIndex((x) => x.id === f.id)) });
  };
  const closeViewer = () => {
    if (viewingRef.current && history.state && history.state.nyzaViewer) { history.back(); return; } // onPop closes it
    viewingRef.current = false;
    setViewing(null);
  };
  const [uploads, setUploads] = useState([]);
  const [showUploadProgress, setShowUploadProgress] = useState(false);
  const [conflict, setConflict] = useState(null); // { files, dupes, fid, folderName }
  // Upload straight away; ask only when names already exist in the target folder.
  const startUpload = async (files) => {
    const fid = uploadTargetFolder.current;
    let names = new Set(); let folderName = 'Meine Dateien';
    try {
      // shortcut: the top level is checked against the newest 200 files; the server's own same-name handling covers the rest.
      const d = fid ? await API.folder(fid) : await API.rootFiles();
      if (fid) folderName = d.folder?.name || 'Ordner';
      names = new Set((d.files || []).map((f) => String(f.name).toLowerCase())); // the DB compares names case-insensitively
    } catch {}
    const dupes = files.filter((f) => names.has(f.name.toLowerCase()));
    if (!dupes.length) { enqueueUploads(files.map((f) => ({ file: f, folderId: fid, mode: 'replace' }))); return; }
    setConflict({ files, dupes, fid, folderName });
  };
  const resolveConflict = (mode) => {
    const { files, dupes, fid } = conflict; setConflict(null);
    const list = mode === 'skip' ? files.filter((f) => !dupes.includes(f)) : files;
    if (mode === 'skip') toast(dupes.length === 1 ? '1 Datei übersprungen' : dupes.length + ' Dateien übersprungen', 'success');
    enqueueUploads(list.map((f) => ({ file: f, folderId: fid, mode })));
  };
  const [showMore, setShowMore] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showFab, setShowFab] = useState(false);
  const [showNewFolderMobile, setShowNewFolderMobile] = useState(false);
  const isMobile = useIsMobile();

  const uploadInputRef = useRef(null);
  const uploadTargetFolder = useRef(null);
  const folderUploadInputRef = useRef(null);
  const folderUploadTargetRef = useRef(null);
  // Upload queue: uploadsRef is the SYNCHRONOUS source of truth (mutated
  // immediately); the React state is just a mirror for rendering. (Using the
  // state updater to set the ref was async → the worker read a stale empty list
  // and uploads stuck at 0%.)
  const uploadsRef = useRef([]);
  const uploadWorking = useRef(false);
  const uploadCtrls = useRef({});
  const uploadIdRef = useRef(0);
  const syncUploadsUI = () => setUploads(uploadsRef.current.slice());
  const patchUpload = (id, patch) => { uploadsRef.current = uploadsRef.current.map((x) => x.id === id ? { ...x, ...patch } : x); syncUploadsUI(); };
  // While files are uploading, closing or reloading the tab asks first (dropping the file again later resumes it anyway).
  const uploadingNow = uploads.some((u) => u.status === 'queued' || u.status === 'uploading');
  useEffect(() => {
    if (!uploadingNow) return;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploadingNow]);
  // A file dropped next to a drop zone would make the browser open it and leave the cloud.
  useEffect(() => {
    const isFiles = (e) => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
    const over = (e) => { if (isFiles(e) && !e.defaultPrevented) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } };
    const drop = (e) => { if (isFiles(e) && !e.defaultPrevented) e.preventDefault(); };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => { window.removeEventListener('dragover', over); window.removeEventListener('drop', drop); };
  }, []);
  const fileKind = (f) => f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : f.type === 'application/pdf' ? 'pdf' : 'doc';

  const loadStats = useCallback(() => { API.stats().then(setStats).catch(() => {}); }, []);
  // Until the first answer arrives the home view shows a skeleton — not
  // "Noch keine Ordner", which on a slow phone connection looked like
  // everything was gone until a reload.
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  const loadFolders = useCallback(() => {
    API.folders().then((d) => { setFolders(d.folders || []); setFoldersLoaded(true); })
      .catch((e) => { setFoldersLoaded(true); toast(e.message || 'Ordner konnten nicht geladen werden', 'error'); });
  }, []);
  // Full (nested) folder tree — needed up-front by the Verschieben-, Upload-Link-
  // and Portal-Ordner-Picker, not just lazily when Verschieben is opened.
  const loadAllFolders = useCallback(() => { API.allFolders().then((d) => setAllFolders(d.folders || [])).catch(() => {}); }, []);
  useEffect(() => { loadStats(); loadFolders(); loadAllFolders(); }, [loadStats, loadFolders, loadAllFolders]);

  // a token bumped to force child views to reload after uploads/changes
  const [refreshTick, setRefreshTick] = useState(0);
  const refreshAll = () => { loadStats(); loadFolders(); loadAllFolders(); setRefreshTick((t) => t + 1); };
  useEffect(() => { const fn = () => refreshAll(); window.addEventListener('nyza-refresh', fn); return () => window.removeEventListener('nyza-refresh', fn); });

  const onLabelFile = async (f, label) => {
    try {
      await API.labelFile(f.id, label);
      refreshAll();
    } catch (e) { toast(e.message, 'error'); }
  };

  const onPinFile = async (f) => {
    try { await API.pinFile(f.id); refreshAll(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const onPinFolder = async (f) => {
    try { await API.pinFolder(f.id); refreshAll(); }
    catch (e) { toast(e.message, 'error'); }
  };

  // Append jobs to the queue and ensure the single worker is running.
  const enqueueUploads = (jobs) => {
    // iPhone photo pickers can hand over several files with the same name ("image.jpg");
    // the server would turn each into a new version of the previous one, so number them.
    const seen = {};
    jobs = jobs.map((j) => {
      if (!j.file) return j;
      const k = (j.folderId ?? 'root') + '/' + j.file.name.toLowerCase();
      seen[k] = (seen[k] || 0) + 1;
      if (seen[k] === 1) return j;
      const dot = j.file.name.lastIndexOf('.');
      const nm = dot > 0 ? j.file.name.slice(0, dot) + ' (' + seen[k] + ')' + j.file.name.slice(dot) : j.file.name + ' (' + seen[k] + ')';
      return { ...j, file: new File([j.file], nm, { type: j.file.type, lastModified: j.file.lastModified }) };
    });
    const items = jobs.filter((j) => j.file).map((j) => ({
      id: ++uploadIdRef.current, name: j.file.name, size: j.file.size, status: 'queued', pct: 0,
      kind: fileKind(j.file), file: j.file, folderId: j.folderId ?? null, mode: j.mode || null,
    }));
    if (!items.length) return;
    uploadsRef.current = [...uploadsRef.current, ...items];
    syncUploadsUI();
    setShowUploadProgress(true);
    pumpUploads();
  };

  const pumpUploads = async () => {
    if (uploadWorking.current) return;
    uploadWorking.current = true;
    // Held for the whole run so the tab doesn't get frozen/throttled if the
    // user switches away mid-upload (see withUploadLock).
    await withUploadLock(async () => {
      try {
        for (;;) {
          const next = uploadsRef.current.find((x) => x.status === 'queued');
          if (!next) break;
          const ctrl = new AbortController();
          uploadCtrls.current[next.id] = ctrl;
          patchUpload(next.id, { status: 'uploading' });
          try {
            const res = await uploadOwner(next.file, next.folderId, (p) => patchUpload(next.id, { pct: p }), ctrl.signal, next.mode);
            // Videos/PDFs: capture the poster from the local file before the tile
            // renders (refreshAll below), so it doesn't start its own backfill.
            const pk = next.kind === 'video' || next.kind === 'pdf' ? next.kind : specialKind(next.file.name); // RAW, PSD, HEIC, AI too
            if (pk && res?.file?.id && !res.skipped) posterFromUpload(res.file.id, next.file, pk)?.then((ok) => { if (ok) refreshAll(); });
            patchUpload(next.id, { status: 'done', pct: 1, file: null });
            refreshAll();
          } catch (err) {
            if (err && err.code === 'aborted') patchUpload(next.id, { status: 'canceled', file: null });
            else { patchUpload(next.id, { status: 'error', file: null }); toast(err.message, 'error'); }
          } finally { delete uploadCtrls.current[next.id]; }
        }
      } finally { uploadWorking.current = false; }
    });
  };

  const cancelUpload = (id) => {
    const it = uploadsRef.current.find((x) => x.id === id);
    if (!it) return;
    if (it.status === 'queued') patchUpload(id, { status: 'canceled', file: null });
    else if (it.status === 'uploading' && uploadCtrls.current[id]) uploadCtrls.current[id].abort();
  };
  const clearUploads = () => { uploadsRef.current = []; syncUploadsUI(); };

  // Back-compat shim for existing callers.
  const runUpload = (filesArr, folderId = null) => enqueueUploads(filesArr.map((f) => ({ file: f, folderId })));

  const triggerUpload = (folderId = null) => { uploadTargetFolder.current = folderId; uploadInputRef.current?.click(); };
  // Unified upload entry: with dropped files → review+enqueue; without → picker.
  const handleUpload = (folderId = null, filesArr = null) => {
    // Guard: some callers wire onClick={onUpload}, passing a MouseEvent — never
    // treat that as a folder id.
    const fid = (typeof folderId === 'number' || (typeof folderId === 'string' && folderId !== '')) ? folderId : null;
    const files = filesArr && (filesArr instanceof FileList || Array.isArray(filesArr)) && filesArr.length ? Array.from(filesArr) : null;
    uploadTargetFolder.current = fid;
    if (files) {
      // Dropped/selected folders carry webkitRelativePath ("Sub/foo.png") —
      // recreate the folder structure instead of uploading the loose files.
      if (files.some((f) => f.webkitRelativePath)) runFolderUpload(files, fid);
      else startUpload(files);
    }
    else triggerUpload(fid);
  };

  const runFolderUpload = async (filesArr, targetFolderId = null) => {
    // New subfolders inherit the tone of the folder they're uploaded into,
    // so a dropped tree doesn't come out looking randomly/inconsistently
    // colored — falls back to the app default when uploading at the root.
    let parentTone = 'violet';
    if (targetFolderId) {
      try { const d = await API.folder(targetFolderId); parentTone = d.folder?.tone || 'violet'; } catch {}
    }
    const folderMap = {};
    const sorted = [...filesArr].sort((a, b) => (a.webkitRelativePath || '').localeCompare(b.webkitRelativePath || ''));
    const dirPaths = new Set();
    for (const f of sorted) {
      const parts = (f.webkitRelativePath || '').split('/');
      for (let i = 1; i < parts.length; i++) {
        dirPaths.add(parts.slice(0, i).join('/'));
      }
    }
    const sortedDirs = [...dirPaths].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    if (sortedDirs.length) toast('Erstelle Ordnerstruktur…', 'info');
    for (const dirPath of sortedDirs) {
      const parts = dirPath.split('/');
      const name = parts[parts.length - 1];
      const parentPath = parts.slice(0, -1).join('/');
      const parentId = parentPath ? folderMap[parentPath] : targetFolderId;
      try {
        const d = await API.newFolder({ name, parent_id: parentId, kind: 'normal', tone: parentTone });
        folderMap[dirPath] = d.folder.id;
      } catch (e) {
        toast(`Ordner „${name}" konnte nicht erstellt werden`, 'error');
      }
    }
    // Show the new structure right away, not only once the first file lands.
    if (sortedDirs.length) refreshAll();
    enqueueUploads(sorted.map((f) => {
      const parts = (f.webkitRelativePath || '').split('/');
      const dirPath = parts.slice(0, -1).join('/');
      return { file: f, folderId: dirPath ? folderMap[dirPath] : targetFolderId };
    }));
  };

  const triggerFolderUpload = (folderId = null) => {
    folderUploadTargetRef.current = folderId;
    folderUploadInputRef.current?.click();
  };

  const openMove = async (target) => {
    try { const d = await API.allFolders(); setAllFolders(d.folders || []); } catch { setAllFolders([]); }
    setMoveTarget(target);
  };
  const doMove = async (destFolderId) => {
    try {
      if (moveTarget.kind === 'folder') await API.moveFolder(moveTarget.folder.id, destFolderId);
      else if (moveTarget.kind === 'mixed') {
        for (const id of moveTarget.folderIds) await API.moveFolder(id, destFolderId);
        if (moveTarget.fileIds.length) await API.moveFiles(moveTarget.fileIds, destFolderId);
        moveTarget.onDone && moveTarget.onDone();
      }
      else await API.moveFiles(moveTarget.ids, destFolderId);
      toast('Verschoben', 'success');
      setMoveTarget(null);
    } catch (e) { toast(e.message, 'error'); }
    finally { refreshAll(); } // a half-done batch move must still show what did move
  };

  const newText = async (folderId = null) => {
    try {
      const d = await API.createText({ folder_id: folderId, name: 'Neue Notiz.txt', content: '' });
      refreshAll();
      openViewer(d.file, [d.file]); // opens straight into the editor
    } catch (e) { toast(e.message, 'error'); }
  };

  const toggleStar = async (f) => {
    try { await API.starFile(f.id, !f.starred); refreshAll(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const [versionsTarget, setVersionsTarget] = useState(null);
  const doUnzip = async (f) => {
    if (!await confirmDialog({ title: 'ZIP entpacken?', message: `Der Inhalt von „${f.name}" wird in einen neuen Ordner entpackt.`, confirmLabel: 'Entpacken', icon: Ic.archive(22) })) return;
    toast('Entpacke …', 'info');
    try { const d = await API.unzipFile(f.id); toast(`Entpackt · ${d.extracted} Dateien${d.skipped ? `, ${d.skipped} übersprungen` : ''}`, 'success'); refreshAll(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const downloadOne = (f) => { window.location.href = API.fileRawUrl(f.id) + '?token=' + (getToken() || '') + '&dl=1'; };
  const setFolderColor = async (folder, tone) => {
    try { await API.renameFolder(folder.id, { tone }); refreshAll(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const dropToFolder = moveDropped; // FolderCard drops move files and folders directly (no extra confirm)

  // Folder panel next to the rail: only in the file areas (apps get the full width), collapsible.
  const fileArea = ['files', 'folder', 'favorites', 'shared-with-me', 'links', 'shared', 'activity', 'trash'].includes(nav.name);
  const [panelOpen, setPanelOpen] = useState(() => { try { return localStorage.getItem('nyza.panel') !== '0'; } catch { return true; } });
  const togglePanel = () => setPanelOpen((v) => { try { localStorage.setItem('nyza.panel', v ? '0' : '1'); } catch {} return !v; });
  const activeNav = nav.name === 'folder' ? 'files'
    : nav.name === 'shared' ? 'links'
    : nav.name.startsWith('app-') ? 'apps'
    : nav.name;

  return (
    <div style={{ display: 'flex', height: '100%', position: 'relative', zIndex: 1 }}>
      {!isMobile && (
        <>
          <SidebarRail active={nav.name === 'app-settings' ? 'app-settings' : activeNav} activeApp={nav.name.startsWith('app-') ? nav.name.slice(4) : null}
            user={user} theme={theme} onTheme={onTheme}
            onNavigate={(n) => { setNav(n); setSearch(''); }}
            onAccount={openSettings}
            onLogout={() => { setToken(null); location.reload(); }}
            showPanelToggle={fileArea} panelOpen={panelOpen} onTogglePanel={togglePanel}/>
          {fileArea && panelOpen && (
            <FolderPanel stats={stats} allFolders={allFolders} active={activeNav} activeFolderId={nav.name === 'folder' ? nav.id : null}
              onNavigate={(n) => { setNav(n); setSearch(''); }}
              onUpload={() => triggerUpload(nav.name === 'folder' ? nav.id : null)}
              onSearch={() => setSearchOpen(true)}
              onNewFolder={() => setShowNewFolderMobile(true)}/>
          )}
        </>
      )}

      {/* Desktop: the area you're in sits in a rounded frame next to the navigation. */}
      <div className={isMobile ? 'nyza-mobile-content' : 'nyza-main-frame'} style={isMobile ? { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 } : {
        flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, margin: '10px 10px 10px 0', borderRadius: 22, overflow: 'hidden',
        border: '1px solid var(--border)', background: 'color-mix(in oklab, var(--surface) 55%, transparent)', boxShadow: '0 20px 60px -30px rgba(0,0,0,0.35)',
      }}>
        {nav.name === 'files' && (
          <FilesView
            onMoveSelection={(sel) => openMove({ kind: 'mixed', ...sel })} onBulkChanged={refreshAll} foldersLoading={!foldersLoaded}
            user={user} stats={stats} folders={folders} view={view} setView={setView}
            sort={sort} setSort={setSort} search={search} setSearch={setSearch}
            refreshTick={refreshTick}
            onOpenFolder={(f) => setNav({ name: 'folder', id: f.id })}
            onShareFolder={(f) => setShareTarget({ folder: f })}
            onRenameFolder={(f) => setRenameFolderTarget(f)}
            onRenameFile={(f) => setRenameFileTarget(f)}
            onMoveFolder={(f) => openMove({ kind: 'folder', folder: f })}
            onFolderColor={setFolderColor}
            onLockFolder={(f) => setLockTarget({ folder: f, mode: 'set' })}
            onUnlockFolder={(f) => setLockTarget({ folder: f, mode: 'remove' })}
            onMoveFiles={(ids) => openMove({ kind: 'files', ids })}
            onDeleteFolder={async (f) => { if (!await confirmDialog({ title: 'Ordner in den Papierkorb?', message: `„${f.name}" und alle enthaltenen Dateien werden in den Papierkorb verschoben. Du kannst sie dort wiederherstellen.`, confirmLabel: 'In Papierkorb', danger: true })) return; try { await API.deleteFolder(f.id); toast('Ordner in den Papierkorb', 'success'); refreshAll(); } catch (e) { toast(e.message, 'error'); } }}
            onNewFolder={async (name, kind, tone, templateId, encPw) => { try { const d = await API.newFolder({ name, kind, tone, ...(encPw ? { encrypt_password: encPw } : {}) }); if (templateId) { const tpls = JSON.parse(localStorage.getItem('nyza.folderTemplates') || '[]'); const tpl = tpls.find((t) => t.id === templateId); if (tpl) { for (const sub of (tpl.folders || [])) { await API.newFolder({ name: sub, kind: 'normal', tone, parent_id: d.folder.id }).catch(() => {}); } } } toast('Ordner erstellt', 'success'); refreshAll(); } catch (e) { toast(e.message, 'error'); } }}
            onUpload={(fid, fs) => handleUpload(fid, fs)}
            onNewText={() => newText(null)}
            onUploadLink={() => { setUploadLinkFolder(null); setShowUploadLinkModal(true); }}
            onOpenFile={openViewer}
            onShareFile={(f) => setShareTarget({ file: f })}
            onShareInternalFile={(f) => setInternalTarget({ file: f })}
            onShareInternalFolder={(f) => setInternalTarget({ folder: f })}
            onToggleStar={toggleStar}
            onDropFiles={dropToFolder}
            onUnzip={doUnzip}
            onVersions={(f) => setVersionsTarget(f)}
            onDownloadFile={downloadOne}
            onDeleteFile={async (f) => { if (!await confirmDialog({ title: 'In den Papierkorb?', message: `„${f.name}" wird in den Papierkorb verschoben. Du kannst sie dort wiederherstellen.`, confirmLabel: 'In Papierkorb', danger: true })) return; try { await API.deleteFile(f.id); toast('In den Papierkorb', 'success'); refreshAll(); } catch (e) { toast(e.message, 'error'); } }}
            onPinFile={onPinFile}
            onPinFolder={onPinFolder}
          />
        )}
        {nav.name === 'favorites' && (
          <SimpleFileView title="Favoriten" emptyIcon={Ic.star(40)} emptyTitle="Keine Favoriten"
            emptyDesc="Markiere Dateien mit dem Stern, dann erscheinen sie hier."
            fetcher={() => API.starredFiles()} refreshTick={refreshTick}
            onOpenFile={openViewer} onToggleStar={toggleStar}/>
        )}
        {nav.name === 'shared-with-me' && (
          <SharedWithMeView onOpenFolder={(f) => setNav({ name: 'folder', id: f.id })} onOpenFile={openViewer}/>
        )}
        {nav.name === 'folder' && (
          <FolderView
            key={nav.id}
            folderId={nav.id}
            onMoveSelection={(sel) => openMove({ kind: 'mixed', ...sel })} view={view} setView={setView} sort={sort} setSort={setSort}
            search={search} setSearch={setSearch} refreshTick={refreshTick}
            onBack={() => setNav({ name: 'files' })}
            onGone={() => { try { history.replaceState({ nyzaNav: { name: 'files' } }, ''); } catch {} navPopping.current = true; setNav({ name: 'files' }); }}
            onOpenFolder={(f) => setNav({ name: 'folder', id: f.id })}
            onUpload={(fid, fs) => handleUpload(fid, fs)}
            onNewText={(fid) => newText(fid)}
            onShareFolder={(f) => setShareTarget({ folder: f })}
            onMoveFiles={(ids) => openMove({ kind: 'files', ids })}
            onUploadLink={(f) => { setUploadLinkFolder(f.id); setShowUploadLinkModal(true); }}
            onOpenFile={openViewer}
            onShareFile={(f) => setShareTarget({ file: f })}
            onShareInternalFile={(f) => setInternalTarget({ file: f })}
            onShareInternalFolder={(f) => setInternalTarget({ folder: f })}
            onToggleStar={toggleStar}
            onDropFiles={dropToFolder}
            onUnzip={doUnzip}
            onVersions={(f) => setVersionsTarget(f)}
            onDownloadFile={downloadOne}
            onMoveFolder={(f) => openMove({ kind: 'folder', folder: f })}
            onRenameFolder={(f) => setRenameFolderTarget(f)}
            onRenameFile={(f) => setRenameFileTarget(f)}
            onLockFolder={(f) => setLockTarget({ folder: f, mode: 'set' })}
            onUnlockFolder={(f) => setLockTarget({ folder: f, mode: 'remove' })}
            onShareFolderItem={(f) => setShareTarget({ folder: f })}
            onFolderColor={setFolderColor}
            onDeleteFolder={async (f) => { if (!await confirmDialog({ title: 'Ordner in den Papierkorb?', message: `„${f.name}" und alle enthaltenen Dateien werden in den Papierkorb verschoben.`, confirmLabel: 'In Papierkorb', danger: true })) return; try { await API.deleteFolder(f.id); toast('Ordner in den Papierkorb', 'success'); refreshAll(); } catch (e) { toast(e.message, 'error'); } }}
            onDeleteFile={async (f) => { if (!await confirmDialog({ title: 'In den Papierkorb?', message: `„${f.name}" wird in den Papierkorb verschoben. Du kannst sie dort wiederherstellen.`, confirmLabel: 'In Papierkorb', danger: true })) return; try { await API.deleteFile(f.id); toast('In den Papierkorb', 'success'); refreshAll(); } catch (e) { toast(e.message, 'error'); } }}
            afterChange={refreshAll}
            onLabelFile={onLabelFile}
            onPinFile={onPinFile}
            onPinFolder={onPinFolder}
          />
        )}
        {(nav.name === 'links' || nav.name === 'shared') && (
          <LinksHub refreshTick={refreshTick} basePath={basePath}
            initialTab={nav.name === 'shared' ? 'shared' : 'shared'}
            onCreate={() => { setUploadLinkFolder(null); setShowUploadLinkModal(true); }}
            afterChange={refreshAll}/>
        )}
        {nav.name === 'apps' && (
          <AppsView user={user} onOpenApp={(id) => setNav({ name: 'app-' + id })}/>
        )}
        {nav.name === 'app-tasks' && (
          <TasksApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-contacts' && (
          <ContactsApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-times' && (
          <ZeitenApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-roadmap' && ( // Roadmap and Listen live in Tasks now
          <TasksApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-settings' && (
          <SettingsApp key={nav.t || 0} user={user} initialSection={nav.section} onBack={() => setNav({ name: 'apps' })}
            theme={theme} onTheme={onTheme} onUserChange={onUserChange} onChangePassword={() => setShowPasswordModal(true)}/>
        )}
        {nav.name === 'app-accounting' && (
          <BuchhaltungApp openDocId={nav.doc} onBack={() => setNav({ name: 'apps' })} onOpenSettings={() => openSettings('company')}/>
        )}
        {nav.name === 'app-calendar' && (
          <KalenderApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-signatures' && (
          <PdfApp initialTool="sign" onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-forms' && (
          <FormsApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-vault' && (
          <VaultApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-mail' && (
          <MailApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-portal' && (
          <ContactsApp initialFilter="portals" onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-pdf' && (
          <PdfApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-snippets' && (
          <SnippetsApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-content' && (
          <ContentApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-contentplan' && (
          <ContentPlanApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'app-lists' && (
          <TasksApp onBack={() => setNav({ name: 'apps' })}/>
        )}
        {nav.name === 'activity' && (
          <ActivityView refreshTick={refreshTick}/>
        )}
        {nav.name === 'trash' && (
          <TrashView refreshTick={refreshTick} onOpenFile={openViewer} afterChange={refreshAll}/>
        )}
      </div>

      {shareTarget && (
        <ShareModal folder={shareTarget.folder} file={shareTarget.file} basePath={basePath}
          onClose={() => setShareTarget(null)} onCreated={refreshAll}/>
      )}
      {internalTarget && (
        <InternalShareModal folder={internalTarget.folder} file={internalTarget.file}
          onClose={() => setInternalTarget(null)}/>
      )}
      {showUploadLinkModal && (
        <UploadLinkModal allFolders={allFolders} defaultFolderId={uploadLinkFolder} basePath={basePath}
          onClose={() => setShowUploadLinkModal(false)} onCreated={refreshAll}/>
      )}
      {showUploadProgress && (
        <UploadProgress items={uploads} onCancel={cancelUpload} onClose={() => { setShowUploadProgress(false); clearUploads(); }}/>
      )}
      {showPasswordModal && <ChangePasswordModal onClose={() => setShowPasswordModal(false)}/>}
      {renameFolderTarget && (
        <RenameFolderModal folder={renameFolderTarget} onClose={() => setRenameFolderTarget(null)} onSaved={refreshAll}/>
      )}
      {renameFileTarget && (
        <RenameFileModal file={renameFileTarget} onClose={() => setRenameFileTarget(null)} onSaved={refreshAll}/>
      )}
      {lockTarget && (
        <FolderLockModal folder={lockTarget.folder} mode={lockTarget.mode} onClose={() => setLockTarget(null)} onDone={refreshAll}/>
      )}
      {versionsTarget && (
        <VersionHistoryModal file={versionsTarget} onClose={() => setVersionsTarget(null)} onChanged={refreshAll}/>
      )}
      {moveTarget && (
        <MoveModal
          title={moveTarget.kind === 'folder' ? 'Ordner verschieben nach' : moveTarget.kind === 'mixed' ? 'Auswahl verschieben nach' : 'Dateien verschieben nach'}
          allFolders={allFolders}
          excludeId={moveTarget.kind === 'folder' ? moveTarget.folder.id : moveTarget.kind === 'mixed' ? moveTarget.folderIds : null}
          startId={nav.name === 'folder' ? nav.id : null}
          onMove={doMove} onClose={() => setMoveTarget(null)}/>
      )}
      {searchOpen && (
        <GlobalSearch
          onClose={() => setSearchOpen(false)}
          onPickFile={(f) => openViewer(f)}
          onPickFolder={(f) => { setNav({ name: 'folder', id: f.id }); setSearch(''); }}
          onGoto={(app) => { setNav({ name: 'app-' + app }); setSearch(''); }}/>
      )}
      {viewing && (
        <MediaViewer items={viewing.items} startIndex={viewing.index}
          srcFor={(f) => fileSrc(f.id)} downloadFor={(f) => fileDownload(f.id)}
          metaFor={(f) => API.fileMeta(f.id)}
          onSaveText={async (f, content) => { await API.saveContent(f.id, content); refreshAll(); }}
          onLabel={(f, label) => {
            setViewing((v) => v ? { ...v, items: v.items.map((x) => x.id === f.id ? { ...x, label } : x) } : v);
            onLabelFile(f, label);
          }}
          comments={{
            load: (f) => API.fileComments(f.id).then((d) => d.comments || []),
            add: (f, { body, mentions }) => API.addFileComment(f.id, body, mentions).then((d) => d.comments || []),
            remove: async (f, cid) => { await API.delFileComment(f.id, cid); return (await API.fileComments(f.id)).comments || []; },
            askName: false, defaultName: user?.name || '',
          }}
          onClose={closeViewer}/>
      )}

      {isMobile && (
        <MobileNav active={['favorites', 'shared-with-me', 'activity', 'trash', 'app-settings', 'settings'].includes(nav.name) ? '__more__' : activeNav} onNavigate={(n) => { setNav(n); setSearch(''); }}
          onUpload={() => setShowFab(true)} onMore={() => setShowMore(true)}/>
      )}
      {showMore && (
        <MoreSheet user={user} theme={theme} onTheme={onTheme}
          onNavigate={(n) => { setNav(n); setSearch(''); }}
          onAccount={openSettings}
          onLogout={() => { setToken(null); location.reload(); }}
          onClose={() => setShowMore(false)}/>
      )}
      {showFab && (
        <FabSheet
          onCreateFolder={() => setShowNewFolderMobile(true)}
          onUploadFiles={() => triggerUpload(nav.name === 'folder' ? nav.id : null)}
          onUploadFolder={() => triggerFolderUpload(nav.name === 'folder' ? nav.id : null)}
          onClose={() => setShowFab(false)}/>
      )}
      {showNewFolderMobile && (
        <NewFolderModal allowEncrypt={nav.name !== 'folder'}
          onClose={() => setShowNewFolderMobile(false)}
          onCancel={() => setShowNewFolderMobile(false)}
          onCreate={async (name, kind, tone, templateId, encPw) => {
            const fid = nav.name === 'folder' ? nav.id : null;
            try {
              const d = await API.newFolder({ name, kind, tone, parent_id: fid, ...(encPw ? { encrypt_password: encPw } : {}) });
              if (templateId) {
                const templates = JSON.parse(localStorage.getItem('nyza.folderTemplates') || '[]');
                const tmpl = templates.find((t) => t.id === templateId);
                if (tmpl) {
                  for (const sub of tmpl.folders) {
                    try { await API.newFolder({ name: sub, kind: 'normal', tone, parent_id: d.folder.id }); } catch {}
                  }
                }
              }
              toast('Ordner erstellt', 'success'); refreshAll(); setShowNewFolderMobile(false);
            } catch (e) { toast(e.message, 'error'); }
          }}
        />
      )}

      {showKeys && <KeysHelp onClose={() => setShowKeys(false)}/>}
      {conflict && <UploadConflict files={conflict.files} dupes={conflict.dupes} folderName={conflict.folderName} folderKey={conflict.fid ?? 'root'} onChoose={resolveConflict} onCancel={() => setConflict(null)}/>}

      <input ref={uploadInputRef} type="file" multiple style={{ display: 'none' }} onChange={(e) => {
        const filesArr = Array.from(e.target.files || []);
        if (filesArr.length) startUpload(filesArr);
        e.target.value = '';
      }}/>
      <input ref={folderUploadInputRef} type="file" multiple webkitdirectory="" style={{ display: 'none' }} onChange={(e) => {
        const filesArr = Array.from(e.target.files || []);
        if (filesArr.length) runFolderUpload(filesArr, folderUploadTargetRef.current);
        e.target.value = '';
      }}/>
    </div>
  );
}

// Context-menu item builders — shared by the grid, list and folder cards.
// ───── Clipboard: Rechtsklick → Kopieren/Ausschneiden, then Einfügen in a folder ─────────
// Copy stays in the clipboard (paste as often as you like), cut is cleared after the move.
let _clip = null; // { mode: 'copy'|'cut', files: [ids], folders: [ids] }
const _clipSubs = new Set();
function setClip(c) { _clip = c && (c.files.length || c.folders.length) ? c : null; _clipSubs.forEach((f) => f(_clip)); }
function useClip() {
  const [c, set] = useState(_clip);
  useEffect(() => { _clipSubs.add(set); return () => _clipSubs.delete(set); }, []);
  return c;
}
const clipCount = (c) => (c ? c.files.length + c.folders.length : 0);
const clipItems = (n) => n + (n === 1 ? ' Element' : ' Elemente');
function clipTake(mode, files, folders) {
  setClip({ mode, files: files || [], folders: folders || [] });
  const n = (files || []).length + (folders || []).length;
  toast(clipItems(n) + (mode === 'cut' ? ' ausgeschnitten' : ' kopiert') + ' · Rechtsklick → Einfügen', 'success');
}
async function pasteClip(target) {
  const c = _clip;
  if (!c) return;
  const n = clipCount(c);
  try {
    if (c.mode === 'cut') {
      if (c.files.length) await API.moveFiles(c.files, target);
      for (const id of c.folders) if (id !== target) await API.moveFolder(id, target);
      setClip(null);
      toast(clipItems(n) + ' verschoben', 'success');
    } else {
      if (c.files.length) await API.copyFiles(c.files, target);
      for (const id of c.folders) await API.copyFolder(id, target);
      toast(clipItems(n) + ' kopiert', 'success');
    }
  } catch (e) { toast(e.message, 'error'); }
  window.dispatchEvent(new Event('nyza-refresh'));
}
async function duplicate(kind, item) {
  try {
    if (kind === 'file') await API.copyFiles([item.id], item.folder_id ?? null);
    else await API.copyFolder(item.id, item.parent_id ?? null);
    toast('Kopie erstellt', 'success');
  } catch (e) { toast(e.message, 'error'); }
  window.dispatchEvent(new Event('nyza-refresh'));
}
// ───── Drag & drop inside the cloud: tiles and folders onto folders, the folder tree, "Meine Dateien" ─────
const DND_FILES = 'application/x-nyza-files';
const DND_FOLDERS = 'application/x-nyza-folders';
const dndHas = (e) => { const t = [...(e.dataTransfer?.types || [])]; return t.includes(DND_FILES) || t.includes(DND_FOLDERS); };
const dndRead = (e) => { const p = (k) => { try { return JSON.parse(e.dataTransfer.getData(k) || '[]'); } catch { return []; } }; return { files: p(DND_FILES), folders: p(DND_FOLDERS) }; };
async function moveDropped(target, { files, folders }, targetName) {
  const fo = (folders || []).filter((id) => id !== target);
  const fi = files || [];
  if (!fi.length && !fo.length) return;
  try {
    if (fi.length) await API.moveFiles(fi, target);
    for (const id of fo) await API.moveFolder(id, target);
    toast(clipItems(fi.length + fo.length) + ' nach „' + (targetName || 'Meine Dateien') + '“ verschoben', 'success');
  } catch (e) { toast(e.message, 'error'); }
  window.dispatchEvent(new Event('nyza-dropped')); // the moved items left this page: drop the selection
  window.dispatchEvent(new Event('nyza-refresh'));
}
/**
 * Rubber-band selection over the whole page (like Google Drive): starts on any empty spot of the
 * scroll area and picks folder cards and file tiles alike. Shift/⌘ add to the current selection.
 * onChange(fileIds:Set, folderIds:Set). anchorRef = any element inside the page's [data-scroll].
 */
function useLasso(anchorRef, current, onChange) {
  const cur = useRef(current); cur.current = current;
  const cb = useRef(onChange); cb.current = onChange;
  const attached = useRef(null); // { root, detach } — re-attached when the page's scroll area appears/changes
  useEffect(() => () => { if (attached.current) attached.current.detach(); }, []);
  useEffect(() => { const clear = () => cb.current(new Set(), new Set()); window.addEventListener('nyza-dropped', clear); return () => window.removeEventListener('nyza-dropped', clear); }, []);
  useEffect(() => {
    const root = anchorRef.current && anchorRef.current.closest('[data-scroll]');
    if (attached.current && attached.current.root === root) return;
    if (attached.current) { attached.current.detach(); attached.current = null; }
    if (!root) return;
    let st = null, box = null;
    const move = (e) => {
      if (!st) return;
      const l = Math.min(st.x, e.clientX), t = Math.min(st.y, e.clientY), r = Math.max(st.x, e.clientX), b = Math.max(st.y, e.clientY);
      if (!box && r - l < 4 && b - t < 4) return; // a plain click, not a drag
      if (!box) {
        box = document.createElement('div');
        box.style.cssText = 'position:fixed;z-index:60;pointer-events:none;border:1px solid var(--accent);background:color-mix(in oklab, var(--accent) 14%, transparent);border-radius:4px';
        document.body.appendChild(box);
      }
      Object.assign(box.style, { left: l + 'px', top: t + 'px', width: r - l + 'px', height: b - t + 'px' });
      const fi = new Set(st.files), fo = new Set(st.folders);
      const hit = (el) => { const q = el.getBoundingClientRect(); return q.right >= l && q.left <= r && q.bottom >= t && q.top <= b; };
      root.querySelectorAll('[data-fid]').forEach((el) => { if (hit(el)) fi.add(Number(el.dataset.fid)); });
      root.querySelectorAll('[data-folder-id]').forEach((el) => { if (hit(el)) fo.add(Number(el.dataset.folderId)); });
      cb.current(fi, fo);
    };
    const up = () => {
      st = null; document.body.style.userSelect = '';
      if (box) { box.remove(); box = null; }
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
    };
    const down = (e) => {
      if (e.button !== 0 || e.pointerType === 'touch') return;
      if (e.target.closest('[data-fid], [data-folder-id], button, a, input, select, textarea, label, [role="button"], [contenteditable="true"], .nyza-selectionbar')) return;
      const add = e.shiftKey || e.metaKey || e.ctrlKey;
      st = { x: e.clientX, y: e.clientY, files: add ? [...cur.current.files] : [], folders: add ? [...cur.current.folders] : [] };
      document.body.style.userSelect = 'none';
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    };
    root.addEventListener('pointerdown', down);
    attached.current = { root, detach: () => { root.removeEventListener('pointerdown', down); up(); } };
  });
}

/** Uploads that stopped half-way in this folder: drop the file again to continue, or delete the part. Gone by themselves after 24 h. */
function PartialUploads({ folderId, tick }) {
  const [list, setList] = useState([]);
  const load = () => API.chunkList(folderId).then((d) => setList(d.uploads || [])).catch(() => {});
  useEffect(() => { load(); }, [folderId, tick]);
  if (!list.length) return null;
  const del = async (u) => { try { await API.chunkDelete(u.id); load(); } catch (e) { toast(e.message, 'error'); } };
  return (
    <div style={{ marginBottom: 20 }}>
      <SectionHeader title="Unvollständige Uploads" count={list.length}/>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {list.map((u) => (
          <div key={u.id} className="nyza-listrow" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px dashed var(--border-hi)' }}>
            <span style={{ color: 'var(--fg-3)', display: 'inline-flex' }}>{Ic.upload(16)}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.file_name}</div>
              <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{Math.floor(u.received / u.total * 100)} % · {humanSize(u.received)} von {humanSize(u.total)} · Datei nochmal hineinziehen, um weiterzumachen</div>
            </div>
            <IconBtn size={32} title="Unfertigen Upload löschen" onClick={() => del(u)}>{Ic.trash(15)}</IconBtn>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Keyboard shortcuts stay quiet while typing or while a dialog / the viewer is open. */
const keysBlocked = (e) => e.defaultPrevented || !!(e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) || !!document.querySelector('[aria-modal="true"], .nyza-modal-backdrop');
/**
 * File-view shortcuts on the current selection: ⌘A, Esc, Entf/⌫, ⌘C / ⌘X / ⌘V, F2.
 * ref.current = { all: {files, folders} shown on the page, selected, selectedFolders, setSelected, setSelectedFolders, clearSel, onDelete, target, onRenameFile, onRenameFolder }
 */
function useSelectionKeys(ref) { // ref.current is filled during render, after the page's lists exist
  useEffect(() => {
    const onKey = (e) => {
      const c = ref.current;
      if (!c || keysBlocked(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const fi = [...c.selected], fo = [...c.selectedFolders];
      const any = fi.length + fo.length > 0;
      if (mod && k === 'a') { e.preventDefault(); c.setSelected(new Set(c.all.files.map((f) => f.id))); c.setSelectedFolders(new Set(c.all.folders.map((f) => f.id))); }
      else if (k === 'Escape' && any) c.clearSel();
      else if ((k === 'Delete' || k === 'Backspace') && any) { e.preventDefault(); c.onDelete(); }
      else if (mod && (k === 'c' || k === 'x') && any && !String(window.getSelection() || '')) { e.preventDefault(); clipTake(k === 'x' ? 'cut' : 'copy', fi, fo); }
      else if (mod && k === 'v' && _clip) { e.preventDefault(); pasteClip(c.target); }
      else if (k === 'F2' && fi.length + fo.length === 1) {
        e.preventDefault();
        const f = fi.length ? c.all.files.find((x) => x.id === fi[0]) : c.all.folders.find((x) => x.id === fo[0]);
        if (f) (fi.length ? c.onRenameFile : c.onRenameFolder)(f);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** Small "8 Dateien" pill as the drag image when more than one item moves. */
const dragLabel = (fi, fo) => [fo ? fo + ' Ordner' : '', fi ? fi + (fi === 1 ? ' Datei' : ' Dateien') : ''].filter(Boolean).join(' · ');
function dragGhost(e, label) {
  const el = document.createElement('div');
  el.textContent = label;
  el.style.cssText = 'position:fixed;top:-100px;left:-100px;padding:8px 14px;border-radius:999px;background:#6a5cff;color:#fff;font:600 13px -apple-system,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)';
  document.body.appendChild(el);
  e.dataTransfer.setDragImage(el, 18, 18);
  setTimeout(() => el.remove(), 0);
}
/** Props that make an element a drop target for dragged tiles/folders (with highlight state). */
function useDropTarget(target, name) {
  const [over, setOver] = useState(false);
  return [over, {
    onDragOver: (e) => { if (!dndHas(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (!over) setOver(true); },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOver(false); },
    onDrop: (e) => { if (!dndHas(e)) return; e.preventDefault(); e.stopPropagation(); setOver(false); moveDropped(target, dndRead(e), name); },
  }];
}

/** "Einfügen" entry for a background or folder menu; null when the clipboard is empty. */
const pasteItem = (target, label = 'Einfügen') => (_clip ? { label: label + ' (' + clipItems(clipCount(_clip)) + ')', icon: Ic.copy(15), onClick: () => pasteClip(target) } : null);

function fileMenuItems(file, o) {
  if (o.multi) {
    return [
      { header: o.count + ' ausgewählt' },
      { label: 'Als ZIP herunterladen', icon: Ic.download(15), onClick: o.onZip },
      o.onMoveMany && { label: 'Verschieben', icon: Ic.folder(15), onClick: o.onMoveMany },
      o.ids && { label: 'Kopieren', icon: Ic.copy(15), onClick: () => clipTake('copy', o.ids, o.folderIds) },
      o.ids && { label: 'Ausschneiden', icon: Ic.folderUp(15), onClick: () => clipTake('cut', o.ids, o.folderIds) },
      { separator: true },
      { label: 'In den Papierkorb', icon: Ic.trash(15), danger: true, onClick: o.onDeleteMany },
    ];
  }
  const isZip = /\.zip$/i.test(file.name);
  const f = file;
  return [
    { label: 'Öffnen', icon: Ic.eye(15), onClick: () => o.onOpen(file) },
    { label: 'Herunterladen', icon: Ic.download(15), onClick: () => o.onDownload(file) },
    o.onRename && { label: 'Umbenennen', icon: Ic.fileGen(15), onClick: () => o.onRename(file) },
    isZip && o.onUnzip && { label: 'Entpacken', icon: Ic.archive(15), onClick: () => o.onUnzip(file) },
    o.onToggleStar && { label: file.starred ? 'Aus Favoriten entfernen' : 'Zu Favoriten', icon: Ic.star(15), onClick: () => o.onToggleStar(file) },
    o.onPin && { label: file.pinned ? 'Lösen' : 'Anpinnen', icon: Ic.pin(15), onClick: () => o.onPin(file) },
    { separator: true },
    { header: 'Markieren' },
    { label: 'Rot – Überarbeiten',  icon: <span style={{display:'inline-block',width:10,height:10,borderRadius:'50%',background:'#ef4444',marginRight:2}}/>, onClick: () => o.onLabel && o.onLabel(f, 'red') },
    { label: 'Gelb – Auswahl',      icon: <span style={{display:'inline-block',width:10,height:10,borderRadius:'50%',background:'#eab308',marginRight:2}}/>, onClick: () => o.onLabel && o.onLabel(f, 'yellow') },
    { label: 'Grün – Freigegeben',  icon: <span style={{display:'inline-block',width:10,height:10,borderRadius:'50%',background:'#22c55e',marginRight:2}}/>, onClick: () => o.onLabel && o.onLabel(f, 'green') },
    ...(f.label ? [{ label: 'Markierung entfernen', icon: Ic.close(14), onClick: () => o.onLabel && o.onLabel(f, null) }] : []),
    { separator: true },
    o.onShare && { label: 'Teilen (Link)', icon: Ic.share(15), onClick: () => o.onShare(file) },
    o.onShareInternal && { label: 'Intern teilen (Mitglieder)', icon: Ic.users(15), onClick: () => o.onShareInternal(file) },
    o.onMove && { label: 'Verschieben', icon: Ic.folder(15), onClick: () => o.onMove(file) },
    !file.encrypted && { label: 'Kopieren', icon: Ic.copy(15), onClick: () => clipTake('copy', [file.id], []) },
    !file.encrypted && { label: 'Ausschneiden', icon: Ic.folderUp(15), onClick: () => clipTake('cut', [file.id], []) },
    !file.encrypted && { label: 'Duplizieren', icon: Ic.copy(15), onClick: () => duplicate('file', file) },
    o.onTags && { label: 'Tags…', icon: Ic.bolt(15), onClick: () => o.onTags(file) },
    o.onVersions && { label: 'Versionsverlauf', icon: Ic.clock(15), onClick: () => o.onVersions(file) },
    { separator: true },
    o.onDelete && { label: 'In den Papierkorb', icon: Ic.trash(15), danger: true, onClick: () => o.onDelete(file) },
  ];
}
// Folders the user watches ("Ordner beobachten"); loaded once, kept in step by the menu.
const _watched = new Set();
const loadWatched = () => API.watchedFolders().then((d) => { _watched.clear(); (d.ids || []).forEach((id) => _watched.add(id)); }).catch(() => {});
async function toggleWatch(folder) {
  const on = !_watched.has(folder.id);
  try {
    await API.watchFolder(folder.id, on);
    if (on) _watched.add(folder.id); else _watched.delete(folder.id);
    toast(on ? 'Du bekommst eine Mitteilung, wenn in „' + folder.name + '“ neue Dateien landen' : 'Ordner wird nicht mehr beobachtet', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function folderMenuItems(folder, o) {
  return [
    { label: 'Öffnen', icon: Ic.folder(15), onClick: () => o.onOpen(folder) },
    o.onPin && { label: folder.pinned ? 'Lösen' : 'Anpinnen', icon: Ic.pin(15), onClick: () => o.onPin(folder) },
    o.onRename && { label: 'Umbenennen', icon: Ic.fileGen(15), onClick: () => o.onRename(folder) },
    o.onMove && { label: 'Verschieben', icon: Ic.folder(15), onClick: () => o.onMove(folder) },
    !folder.encrypted && { label: 'Kopieren', icon: Ic.copy(15), onClick: () => clipTake('copy', [], [folder.id]) },
    { label: 'Ausschneiden', icon: Ic.folderUp(15), onClick: () => clipTake('cut', [], [folder.id]) },
    !folder.encrypted && { label: 'Duplizieren', icon: Ic.copy(15), onClick: () => duplicate('folder', folder) },
    !folder.encrypted && pasteItem(folder.id, 'Hier einfügen'),
    o.onShare && { label: 'Teilen (Link)', icon: Ic.share(15), onClick: () => o.onShare(folder) },
    o.onShareInternal && { label: 'Intern teilen (Mitglieder)', icon: Ic.users(15), onClick: () => o.onShareInternal(folder) },
    { label: _watched.has(folder.id) ? 'Nicht mehr beobachten' : 'Ordner beobachten', icon: Ic.bell(15), onClick: () => toggleWatch(folder) },
    o.onLock && (folder.locked
      ? { label: 'Sperre entfernen', icon: Ic.lock(15), onClick: () => o.onUnlock(folder) }
      : { label: 'Sperren (Passwort)…', icon: Ic.lock(15), onClick: () => o.onLock(folder) }),
    o.onColor && { separator: true },
    o.onColor && { header: 'Farbe' },
    o.onColor && { swatches: FOLDER_SWATCHES, current: folder.tone || 'violet', onPick: (key) => o.onColor(folder, key) },
    { separator: true },
    o.onDelete && { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => o.onDelete(folder) },
  ];
}

// ───── Files (home) view ───────────────────────────────────────────────────
function FilesView({
  user, stats, folders, view, setView, sort, setSort, search, setSearch, refreshTick,
  onOpenFolder, onShareFolder, onRenameFolder, onRenameFile, onMoveFolder, onFolderColor, onMoveFiles, onDeleteFolder, onNewFolder, onUpload, onNewText, onUploadLink,
  onOpenFile, onShareFile, onShareInternalFile, onShareInternalFolder, onDeleteFile, onToggleStar, onDropFiles, onUnzip, onVersions, onDownloadFile,
  onPinFile, onPinFolder, onLockFolder, onUnlockFolder, onMoveSelection, onBulkChanged, foldersLoading,
}) {
  const [recent, setRecent] = useState([]);
  const [over, dropProps] = useFileDrop((fs) => onUpload(null, fs));
  const lassoRef = useRef(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [results, setResults] = useState(null); // server search results when searching
  const [showRecentPref, setShowRecentPref] = useState(() => localStorage.getItem('nyza.showRecent') !== '0');
  const [selected, setSelected] = useState(new Set());
  const [selectedFolders, setSelectedFolders] = useState(new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);

  useEffect(() => {
    API.recentFiles().then((d) => setRecent(d.files || [])).catch(loadFail(setRecent));
  }, [refreshTick]);
  // Files on the top level (uploaded without a folder). They weren't shown anywhere before,
  // so uploads to "Meine Dateien" looked like they vanished.
  const [rootFiles, setRootFiles] = useState([]);
  useEffect(() => { API.rootFiles().then((d) => setRootFiles(d.files || [])).catch(loadFail(setRootFiles)); }, [refreshTick]);

  // Folders other members shared with me — shown alongside my own so they
  // don't hide behind the separate "Mit mir geteilt" page.
  const [sharedFolders, setSharedFolders] = useState([]);
  useEffect(() => {
    API.sharedWithMe().then((d) => setSharedFolders(d.folders || [])).catch(loadFail(setSharedFolders));
  }, [refreshTick]);

  // Listen for preference changes from ProfileModal
  useEffect(() => {
    const handler = () => setShowRecentPref(localStorage.getItem('nyza.showRecent') !== '0');
    window.addEventListener('nyza.prefchange', handler);
    return () => window.removeEventListener('nyza.prefchange', handler);
  }, []);

  // Server-side search across ALL files/folders (debounced).
  const searching = search.trim().length >= 2;
  useEffect(() => {
    if (!searching) { setResults(null); return; }
    let off = false;
    const t = setTimeout(() => {
      API.searchFiles(search.trim()).then((d) => { if (!off) setResults({ files: d.files || [], folders: d.folders || [] }); }).catch(() => { if (!off) setResults({ files: [], folders: [] }); });
    }, 250);
    return () => { off = true; clearTimeout(t); };
  }, [search, searching, refreshTick]);

  const fFolders = sortFolders(folders, sort);
  const selecting = selectMode || selected.size > 0 || selectedFolders.size > 0;
  const toggleFolderSelect = (id) => setSelectedFolders((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  useLasso(lassoRef, { files: selected, folders: selectedFolders }, (fi, fo) => { setSelected(fi); setSelectedFolders(fo); });
  const clearSel = () => { setSelected(new Set()); setSelectedFolders(new Set()); setSelectMode(false); };
  const keysRef = useRef(null);
  useSelectionKeys(keysRef);
  keysRef.current = { all: searching ? (results || { files: [], folders: [] }) : { files: rootFiles, folders: fFolders }, selected, selectedFolders, setSelected, setSelectedFolders, clearSel, onDelete: () => doBulkDelete(), target: null, onRenameFile, onRenameFolder };
  const doBulkDelete = async () => {
    const nf = selectedFolders.size, nd = selected.size;
    const what = [nf ? nf + ' Ordner (mit Inhalt)' : '', nd ? nd + (nd === 1 ? ' Datei' : ' Dateien') : ''].filter(Boolean).join(' und ');
    if (!await confirmDialog({ title: 'In den Papierkorb?', message: `${what} ${nf + nd === 1 ? 'wird' : 'werden'} in den Papierkorb verschoben.`, confirmLabel: 'In Papierkorb', danger: true })) return;
    for (const id of selected) { try { await API.deleteFile(id); } catch {} }
    for (const id of selectedFolders) { try { await API.deleteFolder(id); } catch {} }
    toast('In den Papierkorb', 'success'); clearSel(); onBulkChanged && onBulkChanged();
  };
  const doBulkMove = () => onMoveSelection && onMoveSelection({ fileIds: [...selected], folderIds: [...selectedFolders], onDone: clearSel });

  const toggleSelect = (id) => {
    const list = results?.files || [];
    if (id === '__all__') { setSelected((s) => s.size === list.length ? new Set() : new Set(list.map((f) => f.id))); return; }
    setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  };
  const fileCtx = (f, e) => openContextMenu(e.clientX, e.clientY, fileMenuItems(f, {
    onOpen: (x) => onOpenFile(x, results?.files || []),
    onDownload: onDownloadFile, onToggleStar, onShare: onShareFile, onShareInternal: onShareInternalFile,
    onDelete: onDeleteFile, onVersions, onUnzip, onPin: onPinFile, onRename: onRenameFile,
  }));

  const folderCtx = (f, e) => openContextMenu(e.clientX, e.clientY, folderMenuItems(f, {
    onOpen: onOpenFolder, onRename: onRenameFolder, onMove: onMoveFolder, onShare: onShareFolder, onShareInternal: onShareInternalFolder, onColor: onFolderColor, onDelete: onDeleteFolder, onPin: onPinFolder,
    onLock: onLockFolder, onUnlock: onUnlockFolder,
  }));
  const bgCtx = (e) => {
    if (e.target.closest('[data-fid]') || e.target.closest('[data-folder-card]')) return;
    e.preventDefault();
    openContextMenu(e.clientX, e.clientY, [
      pasteItem(null),
      _clip && { separator: true },
      { label: 'Neuer Ordner', icon: Ic.plus(15), onClick: () => setCreatingFolder(true) },
      { label: 'Notiz erstellen', icon: Ic.fileGen(15), onClick: onNewText },
      { label: 'Hochladen', icon: Ic.upload(15), onClick: onUpload },
      { separator: true },
      { label: selectMode ? 'Auswahl beenden' : 'Auswählen', icon: Ic.checkSquare(15), onClick: () => setSelectMode((s) => !s) },
    ]);
  };

  return (
    <>
      <TopBar crumbs={['Meine Dateien']} view={view} onView={setView} search={search} onSearch={setSearch} sort={sort} onSort={setSort}
        selectMode={selectMode} onSelectMode={(v) => { setSelectMode(v); if (!v) { setSelected(new Set()); setSelectedFolders(new Set()); } }}/>
      <div {...dropProps} style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
      <DropOverlay show={over} target="Meine Dateien"/>
      <div data-scroll ref={lassoRef} onContextMenu={bgCtx} style={{ flex: 1, overflow: 'auto', padding: '28px 32px 80px' }}>
        {/* Upload lives in the sidebar (desktop) and the + button (phone); the numbers are one quiet line, so files start right away. */}
        <div className="nyza-hero-actions" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 22 }}>
          <div style={{ flex: '1 1 260px', fontSize: 12.5, color: 'var(--fg-3)', minWidth: 0 }}>
            {stats ? <>{stats.files || 0} Dateien · {stats.folders || 0} Ordner · {humanSize(stats.storage_used || 0)} belegt{stats.week_uploads ? ' · +' + stats.week_uploads + ' diese Woche' : ''}{(stats.shares || stats.upload_links) ? ' · ' + ((stats.shares || 0) + (stats.upload_links || 0)) + ' aktive Links' : ''}</> : null}
          </div>
          <Btn variant="glass" size="md" icon={Ic.fileGen(15)} onClick={onNewText}>Notiz</Btn>
          <Btn variant="glass" size="md" icon={Ic.link(15)} onClick={onUploadLink}>Upload-Link</Btn>
        </div>

        {!searching && showRecentPref && recent.length > 0 && (
          <>
            <SectionHeader title="Zuletzt geöffnet"/>
            <div style={{ display: 'flex', gap: 12, overflowX: 'auto', paddingBottom: 8, marginBottom: 28 }}>
              {recent.map((f) => (
                <div key={f.id} onClick={() => onOpenFile(f, recent)} style={{ flexShrink: 0, width: 130, cursor: 'pointer' }}>
                  <div style={{ width: 130, height: 96, borderRadius: 'var(--r-sm)', overflow: 'hidden', background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    {f.kind === 'image'
                      ? <img src={API.thumbUrl(f.id)} alt={f.name} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }}/>
                      : f.kind === 'video'
                      ? <VideoThumb file={f} style={{ width: '100%', height: '100%', objectFit: 'cover' }}/>
                      : f.kind === 'pdf'
                      ? <PdfThumb file={f} iconSize={26} style={{ width: '100%', height: '100%' }}/>
                      : <FileIcon kind={f.kind} size={26} tint={f.hue}/>}
                  </div>
                  <div style={{ fontSize: 11.5, fontWeight: 500, marginTop: 6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                </div>
              ))}
            </div>
          </>
        )}

        {searching ? (
          <>
            <SectionHeader title={'Suchergebnisse für „' + search.trim() + '"'} count={results ? (results.files.length + results.folders.length) : null}/>
            {results === null ? <SkeletonGrid count={5}/> : (results.files.length + results.folders.length) === 0 ? (
              <EmptyHint icon={Ic.search(40)} title="Nichts gefunden" desc={'Keine Dateien oder Ordner zu „' + search.trim() + '".'}/>
            ) : (
              <>
                {results.folders.length > 0 && (
                  <div className="nyza-folder-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)', marginBottom: 28 }}>
                    {sortFolders(results.folders, sort).map((f) => <FolderCard key={f.id} folder={f} onClick={() => onOpenFolder(f)}
                      selecting={selecting} selected={selectedFolders.has(f.id)} onToggleSelect={toggleFolderSelect}/>)}
                  </div>
                )}
                {results.files.length > 0 && (
                  <FileGrid files={sortFiles(results.files, sort)} selected={selected} onOpen={(f) => onOpenFile(f, results.files)} onToggleSelect={toggleSelect} onDragSelect={setSelected} onToggleStar={onToggleStar} onContext={fileCtx} selectMode={selectMode}/>
                )}
              </>
            )}
          </>
        ) : (
          <>
            <SectionHeader title="Ordner" count={fFolders.length} action={<Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={() => setCreatingFolder(true)}>Neuer Ordner</Btn>}/>
            {creatingFolder && <NewFolderModal allowEncrypt onCreate={(n, k, t, tid, pw) => { onNewFolder(n, k, t, tid, pw); setCreatingFolder(false); }} onCancel={() => setCreatingFolder(false)}/>}
            {foldersLoading ? (
              <SkeletonGrid count={4}/>
            ) : fFolders.length > 0 ? (
              <div className="nyza-folder-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)', marginBottom: 36 }}>
                {fFolders.map((f) => <FolderCard key={f.id} folder={f}
                  onClick={() => onOpenFolder(f)} onShare={() => onShareFolder(f)}
                  onRename={() => onRenameFolder(f)} onMove={() => onMoveFolder(f)}
                  onDropFiles={onDropFiles} onContext={folderCtx}
                  onDelete={() => onDeleteFolder(f)} dragSel={() => ({ files: [...selected], folders: [...selectedFolders] })}
                  selecting={selecting} selected={selectedFolders.has(f.id)} onToggleSelect={toggleFolderSelect}/>)}
              </div>
            ) : !creatingFolder && (
              <EmptyHint icon={Ic.folder(40)} title="Noch keine Ordner" desc="Lege einen Ordner an oder lade direkt Dateien hoch."
                actions={<><Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setCreatingFolder(true)}>Neuer Ordner</Btn><Btn variant="glass" size="md" icon={Ic.upload(14)} onClick={onUpload}>Hochladen</Btn></>}/>
            )}

            {sharedFolders.length > 0 && (
              <>
                <SectionHeader title="Mit mir geteilt" count={sharedFolders.length}/>
                <div className="nyza-folder-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)', marginBottom: 36 }}>
                  {sharedFolders.map((f) => <FolderCard key={'s' + f.id} folder={f} sharedBy={f.owner_name || '—'}
                    onClick={() => onOpenFolder(f)}/>)}
                </div>
              </>
            )}

            <PartialUploads folderId={null} tick={refreshTick}/>
            {rootFiles.length > 0 && (
              <>
                <SectionHeader title="Dateien" count={rootFiles.length}/>
                <FileGrid files={sortFiles(rootFiles, sort)} selected={selected} selectedFolders={selectedFolders} lasso={false} onOpen={(f) => onOpenFile(f, rootFiles)} onToggleSelect={toggleSelect} onDragSelect={setSelected} onToggleStar={onToggleStar} onDragFiles={() => {}} onContext={fileCtx} selectMode={selectMode}/>
              </>
            )}
          </>
        )}
      </div>
      </div>
      {(selected.size > 0 || selectedFolders.size > 0) && (
        <SelectionBar count={selected.size + selectedFolders.size} label={selectionLabel(selectedFolders.size, selected.size)} busy={zipBusy}
          onZip={selectedFolders.size ? null : () => downloadZip([...selected], setZipBusy, clearSel)} onMove={doBulkMove} onDelete={doBulkDelete} onClear={clearSel}/>
      )}
    </>
  );
}

// ───── Gallery owner view ──────────────────────────────────────────────────
const LABEL_COLORS = { red: '#ef4444', yellow: '#eab308', green: '#22c55e' };
const LABEL_NAMES  = { red: 'Überarbeiten', yellow: 'Auswahl', green: 'Freigegeben' };

// Parse a MySQL 'Y-m-d H:i:s' (or ISO) string into a Date safely across browsers.
function parsePhotoDate(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T'));
  return isNaN(d.getTime()) ? null : d;
}

function GalleryOwnerView({ files, onOpen, onLabel, onContext, selected, selectMode, onToggleSelect, onDragSelect, tagLookup, tags }) {
  const selecting = (selected && selected.size > 0) || !!selectMode;
  const media = files.filter((f) => f.kind === 'image' || f.kind === 'video');
  const others = files.filter((f) => f.kind !== 'image' && f.kind !== 'video');
  const [cols, setCols] = useState(() => (typeof window !== 'undefined' && window.innerWidth <= 600) ? 2 : (typeof window !== 'undefined' && window.innerWidth <= 1100) ? 3 : 4);
  useEffect(() => {
    const h = () => setCols(window.innerWidth <= 600 ? 2 : window.innerWidth <= 1100 ? 3 : 4);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);

  // Group by capture month/year — prefer the photo's EXIF date (taken_at),
  // fall back to the upload date. Chronological (oldest first).
  const dateOf = (f) => parsePhotoDate(f.taken_at) || parsePhotoDate(f.created_at) || new Date(0);
  const sorted = [...media].sort((a, b) => dateOf(a).getTime() - dateOf(b).getTime());
  const groups = [];
  const seen = {};
  for (const f of sorted) {
    const d = dateOf(f);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    if (!seen[key]) { seen[key] = groups.length; groups.push({ label: d.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }), files: [] }); }
    groups[seen[key]].files.push(f);
  }

  // Rubber-band selection: drag a box over the photos to multi-select (enters
  // selection mode automatically — the bottom toolbar shows once >0 selected).
  const wrapRef = useRef(null);
  const dragRef = useRef(null);
  const [rect, setRect] = useState(null);
  const onMove = (e) => {
    const dr = dragRef.current; if (!dr) return;
    const box = wrapRef.current.getBoundingClientRect();
    const l = Math.min(dr.sx, e.clientX), t = Math.min(dr.sy, e.clientY);
    const r = Math.max(dr.sx, e.clientX), b = Math.max(dr.sy, e.clientY);
    setRect({ l: l - box.left, t: t - box.top + wrapRef.current.scrollTop, w: r - l, h: b - t });
    const next = new Set(dr.base);
    wrapRef.current.querySelectorAll('[data-fid]').forEach((el) => {
      const c = el.getBoundingClientRect();
      if (c.right >= l && c.left <= r && c.bottom >= t && c.top <= b) next.add(Number(el.getAttribute('data-fid')));
    });
    onDragSelect && onDragSelect(next);
  };
  const onUp = () => { dragRef.current = null; setRect(null); document.body.style.userSelect = ''; window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
  const onDown = (e) => {
    if (e.button !== 0 || !onDragSelect) return;
    if (e.target.closest('[data-fid]') || e.target.closest('button') || e.target.closest('a')) return;
    e.preventDefault();
    document.body.style.userSelect = 'none';
    dragRef.current = { sx: e.clientX, sy: e.clientY, base: new Set(selected || []) };
    setRect({ l: 0, t: 0, w: 0, h: 0 });
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div ref={wrapRef} onPointerDown={onDown} style={{ position: 'relative' }}>
      {groups.map((g) => (
        <div key={g.label} style={{ marginBottom: 36 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', letterSpacing: 0.5, textTransform: 'uppercase', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>{g.label}</span>
            <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>{g.files.length}</span>
            <div style={{ flex: 1, height: 1, background: 'var(--border)' }}/>
          </div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
           {Array.from({ length: cols }, (_, ci) => g.files.filter((_, i) => i % cols === ci)).map((col, ci) => (
            <div key={ci} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {col.map((f) => {
              const sel = selected ? selected.has(f.id) : false;
              return (
              <div key={f.id} data-fid={f.id} onClick={(e) => { if (selecting && onToggleSelect) { e.stopPropagation(); onToggleSelect(f.id); } else { onOpen(f); } }}
                onContextMenu={onContext ? (e) => { e.preventDefault(); e.stopPropagation(); onContext(f, e); } : undefined}
                style={{ cursor: 'pointer', position: 'relative', outline: sel ? '3px solid var(--accent)' : 'none', outlineOffset: -3, borderRadius: 'var(--r-md)' }}>
                {f.kind === 'image'
                  ? <img src={API.thumbUrl(f.id)} alt={f.name} loading="lazy" style={{ width: '100%', display: 'block', borderRadius: 'var(--r-md)' }}/>
                  : <VideoThumb file={f} style={{ width: '100%', display: 'block', borderRadius: 'var(--r-md)' }}/>
                }
                {onToggleSelect && (
                  <div onClick={(e) => { e.stopPropagation(); onToggleSelect(f.id); }} style={{
                    position: 'absolute', top: 8, right: 8, width: 24, height: 24, borderRadius: 7,
                    display: (sel || selecting) ? 'flex' : 'none', alignItems: 'center', justifyContent: 'center',
                    border: '2px solid ' + (sel ? 'transparent' : 'rgba(255,255,255,0.8)'),
                    background: sel ? 'var(--accent-grad)' : 'rgba(0,0,0,0.4)', color: '#fff', backdropFilter: 'blur(6px)',
                  }}>{sel && Ic.check(13)}</div>
                )}
                {onContext && (
                  <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="gallery-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); onContext(f, { clientX: b.right, clientY: b.bottom, preventDefault() {}, stopPropagation() {} }); }}
                    style={{ position: 'absolute', top: 8, left: 8, width: 28, height: 28, borderRadius: 999, background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(8px)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.more(16)}</span>
                )}
                {!!f.pinned && (
                  <span style={{ position: 'absolute', bottom: 8, left: 8, width: 24, height: 24, borderRadius: 999, background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(8px)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }} title="Angepinnt">{Ic.pin(12)}</span>
                )}
                {f.kind === 'video' && (
                  <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none', borderRadius: 'var(--r-md)' }}>
                    <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <svg width="12" height="12" viewBox="0 0 14 14" fill="#fff"><path d="M3 1l9 6-9 6z"/></svg>
                    </div>
                  </div>
                )}
                {f.label && (
                  <div style={{ position: 'absolute', top: 8, right: 8, width: 14, height: 14, borderRadius: '50%', background: LABEL_COLORS[f.label], border: '2px solid rgba(255,255,255,0.8)', boxShadow: '0 1px 4px rgba(0,0,0,0.4)' }}
                    title={LABEL_NAMES[f.label]}/>
                )}
                {onLabel && (
                  <div style={{ position: 'absolute', bottom: 8, right: 8, display: 'flex', gap: 4, opacity: 0 }} className="gallery-label-btns">
                    {Object.entries(LABEL_COLORS).map(([lbl, col]) => (
                      <button key={lbl} type="button" onClick={(e) => { e.stopPropagation(); onLabel(f, f.label === lbl ? null : lbl); }}
                        title={LABEL_NAMES[lbl]}
                        style={{ width: 22, height: 22, borderRadius: '50%', border: '2px solid ' + (f.label === lbl ? '#fff' : 'rgba(255,255,255,0.5)'), background: col, cursor: 'pointer', padding: 0 }}/>
                    ))}
                  </div>
                )}
              </div>
              );
            })}
            </div>
           ))}
          </div>
        </div>
      ))}
      {others.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', marginBottom: 12 }}>Andere Dateien</div>
          <FileGrid files={others} selected={selected || new Set()} onOpen={onOpen} onToggleSelect={onToggleSelect || (() => {})} onDragSelect={() => {}} onToggleStar={() => {}} onDragFiles={() => {}} onContext={onContext} selectMode={selectMode}/>
        </div>
      )}
      {media.length === 0 && others.length === 0 && (
        <EmptyHint icon={Ic.images(40)} title="Noch keine Bilder in dieser Galerie" desc="Zieh Fotos und Videos hierher oder lade welche hoch."/>
      )}
      {rect && rect.w > 3 && rect.h > 3 && (
        <div style={{ position: 'absolute', left: rect.l, top: rect.t, width: rect.w, height: rect.h, background: 'color-mix(in oklab, var(--accent) 18%, transparent)', border: '1px solid var(--accent)', borderRadius: 4, pointerEvents: 'none', zIndex: 10 }}/>
      )}
    </div>
  );
}

// ───── Folder detail view ──────────────────────────────────────────────────
function FolderView({
  folderId, view, setView, sort, setSort, search, setSearch, refreshTick,
  onBack, onOpenFolder, onUpload, onNewText, onShareFolder, onMoveFiles, onUploadLink, onOpenFile, onShareFile, onDeleteFile, onToggleStar, onDropFiles, afterChange,
  onUnzip, onVersions, onDownloadFile, onMoveFolder, onRenameFolder, onRenameFile, onShareFolderItem, onShareInternalFile, onShareInternalFolder, onDeleteFolder, onFolderColor, onLabelFile,
  onPinFile, onPinFolder, onLockFolder, onUnlockFolder, onMoveSelection, onGone,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(new Set());
  const [selectedFolders, setSelectedFolders] = useState(new Set());
  const [selectMode, setSelectMode] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [over, dropProps] = useFileDrop((fs) => onUpload(folderId, fs));
  const lassoRef = useRef(null);
  const [creatingSubfolder, setCreatingSubfolder] = useState(false);
  const { tags, idsFor, createTag, toggle: toggleTag, removeTag } = useEntityTags('file', refreshTick);
  const [tagFilter, setTagFilter] = useState(null);   // tagId | null
  const [labelFilter, setLabelFilter] = useState(null); // 'red'|'yellow'|'green' | null
  const [tagTarget, setTagTarget] = useState(null);   // file being tagged
  const [locked, setLocked] = useState(false); // false | 'pass' (Zugriffssperre) | 'encrypted'
  const [pin, setPin] = useState('');

  // Only the newest request may update the view: on a slow connection an
  // older reply (e.g. from before a refresh) must not overwrite a newer one.
  const loadSeq = useRef(0);
  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    setLoading(true);
    API.folder(folderId)
      .then((d) => { if (seq !== loadSeq.current) return; setData(d); setLocked(false); setLoading(false); })
      .catch((e) => { if (seq !== loadSeq.current) return; if (e.status === 423 || e.code === 'locked') { setLocked(e.code === 'encrypted' ? 'encrypted' : 'pass'); setData(null); }
        // Deleted, no longer shared, or someone else's: go home instead of
        // leaving the user stuck on an error.
        else if (e.status === 404 && onGone) { toast('Dieser Ordner existiert nicht mehr oder ist nicht mehr für dich freigegeben', 'error'); onGone(); return; }
        else { toast(e.message, 'error'); }
        setLoading(false); });
  }, [folderId]);
  useEffect(() => { load(); setSelected(new Set()); setSelectedFolders(new Set()); }, [load, refreshTick]);
  // Hooks stay above the early returns below (locked / loading).
  useLasso(lassoRef, { files: selected, folders: selectedFolders }, (fi, fo) => { setSelected(fi); setSelectedFolders(fo); });
  const keysRef = useRef(null);
  useSelectionKeys(keysRef);

  const submitPin = async () => {
    if (!pin) return;
    if (locked === 'encrypted') { // the server checks the password and returns a 12 h unlock token
      try { const d = await API.openEncFolder(folderId, pin); sessionStorage.setItem('nyza.fkey.' + folderId, d.token); setPin(''); load(); }
      catch (e) { toast(e.message, 'error'); }
      return;
    }
    try { sessionStorage.setItem('nyza.flock.' + folderId, pin); } catch {}
    setPin(''); load();
  };
  const lockEncrypted = () => { try { sessionStorage.removeItem('nyza.fkey.' + folderId); } catch {} setData(null); setLocked('encrypted'); };

  if (locked) {
    return (
      <>
        <TopBar crumbs={[{ label: 'Meine Dateien', onClick: onBack }, '🔒 Gesperrt']}/>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <Glass style={{ width: '100%', maxWidth: 380, borderRadius: 'var(--r-xl)', padding: 32, textAlign: 'center' }}>
            <div style={{ width: 56, height: 56, borderRadius: 'var(--r-lg)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 18px', boxShadow: '0 12px 32px -8px var(--accent-glow)' }}>{Ic.lock(24)}</div>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 600, margin: 0 }}>{locked === 'encrypted' ? 'Verschlüsselter Ordner' : 'Gesperrter Ordner'}</h2>
            <p style={{ fontSize: 13, color: 'var(--fg-3)', marginTop: 8 }}>{locked === 'encrypted' ? 'Die Dateien sind verschlüsselt. Mit dem Ordner-Passwort werden sie für 12 Stunden in diesem Tab lesbar.' : 'Bitte Ordner-Passwort eingeben.'}</p>
            <form onSubmit={(e) => { e.preventDefault(); submitPin(); }} style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input type="password" autoFocus value={pin} onChange={(e) => setPin(e.target.value)} aria-label="Passwort" placeholder="Passwort"
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', textAlign: 'center' }}/>
              <Btn variant="primary" size="lg" full type="submit" disabled={!pin} icon={Ic.lock(15)}>Entsperren</Btn>
              <Btn variant="ghost" size="sm" onClick={onBack}>Zurück</Btn>
            </form>
          </Glass>
        </div>
      </>
    );
  }

  if (loading && !data) {
    return (<><TopBar crumbs={[{ label: 'Meine Dateien', onClick: onBack }, '…']}/><div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px' }}><SkeletonGrid/></div></>);
  }
  if (!data) return null;

  const folder = data.folder;
  const q = search.toLowerCase();
  const subfolders = sortFolders((data.subfolders || []).filter((f) => !q || f.name.toLowerCase().includes(q)), sort);
  const folderEmpty = !(data.subfolders || []).length && !(data.files || []).length;
  const files = sortFiles((data.files || [])
    .filter((f) => !q || f.name.toLowerCase().includes(q))
    .filter((f) => !tagFilter || idsFor(f.id).includes(tagFilter))
    .filter((f) => !labelFilter || f.label === labelFilter), sort);
  const labelCount = {};
  (data.files || []).forEach((f) => { if (f.label) labelCount[f.label] = (labelCount[f.label] || 0) + 1; });

  // Tag filter shows only tags actually used in THIS folder (with local counts).
  const folderTagCount = {};
  (data.files || []).forEach((f) => idsFor(f.id).forEach((id) => { folderTagCount[id] = (folderTagCount[id] || 0) + 1; }));
  const folderTags = tags.filter((t) => folderTagCount[t.id]);

  const toggleSelect = (id) => {
    if (id === '__all__') { setSelected((s) => s.size === files.length ? new Set() : new Set(files.map((f) => f.id))); return; }
    setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  };
  const toggleFolderSelect = (id) => setSelectedFolders((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const clearSel = () => { setSelected(new Set()); setSelectedFolders(new Set()); setSelectMode(false); };
  keysRef.current = { all: { files, folders: subfolders }, selected, selectedFolders, setSelected, setSelectedFolders, clearSel, onDelete: () => doBulkDelete(), target: folderId, onRenameFile, onRenameFolder };
  const doZip = () => downloadZip([...selected], setZipBusy, clearSel);
  const doBulkDelete = async () => {
    const nf = selectedFolders.size, nd = selected.size;
    const what = [nf ? nf + ' Ordner (mit Inhalt)' : '', nd ? nd + (nd === 1 ? ' Datei' : ' Dateien') : ''].filter(Boolean).join(' und ');
    if (!await confirmDialog({ title: 'In den Papierkorb?', message: `${what} ${nf + nd === 1 ? 'wird' : 'werden'} in den Papierkorb verschoben.`, confirmLabel: 'In Papierkorb', danger: true })) return;
    for (const id of selected) { try { await API.deleteFile(id); } catch {} }
    for (const id of selectedFolders) { try { await API.deleteFolder(id); } catch {} }
    toast('In den Papierkorb', 'success'); clearSel(); load(); afterChange && afterChange();
  };
  const doBulkMove = () => {
    if (!selectedFolders.size) { onMoveFiles([...selected]); return; }
    onMoveSelection && onMoveSelection({ fileIds: [...selected], folderIds: [...selectedFolders], onDone: clearSel });
  };
  const fileCtx = (f, e, selectThis) => {
    const multi = selected.has(f.id) && selected.size > 1;
    if (!multi) selectThis && selectThis();
    openContextMenu(e.clientX, e.clientY, fileMenuItems(f, {
      multi, count: selected.size, ids: [...selected], folderIds: [...selectedFolders],
      onOpen: (x) => onOpenFile(x, files), onDownload: onDownloadFile, onUnzip,
      onToggleStar, onShare: onShareFile, onShareInternal: onShareInternalFile, onMove: (x) => onMoveFiles([x.id]),
      onVersions, onDelete: onDeleteFile, onLabel: onLabelFile, onTags: (x) => setTagTarget(x),
      onZip: doZip, onMoveMany: () => onMoveFiles([...selected]), onDeleteMany: doBulkDelete,
      onPin: onPinFile, onRename: onRenameFile,
    }));
  };
  const folderCtx = (f, e) => openContextMenu(e.clientX, e.clientY, folderMenuItems(f, {
    onOpen: onOpenFolder, onRename: onRenameFolder, onMove: onMoveFolder, onShare: onShareFolderItem, onShareInternal: onShareInternalFolder, onColor: onFolderColor, onDelete: onDeleteFolder, onPin: onPinFolder,
    onLock: onLockFolder, onUnlock: onUnlockFolder,
  }));
  const bgCtx = (e) => {
    if (e.target.closest('[data-fid]')) return;
    e.preventDefault();
    openContextMenu(e.clientX, e.clientY, [
      !folder.encrypted && pasteItem(folder.id),
      !folder.encrypted && _clip && { separator: true },
      !folder.encrypted && { label: folder.kind === 'gallery' ? 'Neuer Abschnitt' : 'Neuer Unterordner', icon: Ic.folder(15), onClick: () => setCreatingSubfolder(true) },
      { label: 'Notiz erstellen', icon: Ic.fileGen(15), onClick: () => onNewText(folder.id) },
      { label: 'Hochladen', icon: Ic.upload(15), onClick: () => onUpload(folder.id) },
      { separator: true },
      { label: selectMode ? 'Auswahl beenden' : 'Auswählen', icon: Ic.checkSquare(15), onClick: () => setSelectMode((s) => !s) },
    ]);
  };

  return (
    <>
      <TopBar
        crumbs={[{ label: 'Meine Dateien', onClick: onBack }, ...((data.path || []).map((a) => ({ label: a.name, onClick: () => onOpenFolder({ id: a.id }) }))), folder.name]}
        view={view} onView={setView} search={search} onSearch={setSearch} sort={sort} onSort={setSort}
        selectMode={selectMode} onSelectMode={(v) => { setSelectMode(v); if (!v) { setSelected(new Set()); setSelectedFolders(new Set()); } }}
        right={
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            {folder.encrypted ? (
              <Btn variant="glass" size="sm" icon={Ic.lock(14)} onClick={lockEncrypted} title="Verschlüsselt — jetzt wieder sperren">Sperren</Btn>
            ) : (<>
              <Btn variant="glass" size="sm" icon={Ic.fileGen(14)} onClick={() => onNewText(folder.id)} aria-label="Notiz" title="Notiz"><span className="nyza-tb-label">Notiz</span></Btn>
              <Btn variant="glass" size="sm" icon={Ic.link(14)} onClick={() => onUploadLink(folder)} aria-label="Upload-Link" title="Upload-Link"><span className="nyza-tb-label">Upload-Link</span></Btn>
              <Btn variant="glass" size="sm" icon={Ic.share(14)} onClick={() => onShareFolder(folder)} aria-label="Teilen" title="Teilen"><span className="nyza-tb-label">Teilen</span></Btn>
            </>)}
            <Btn variant="primary" size="sm" icon={Ic.upload(14)} onClick={() => onUpload(folder.id)}>Hochladen</Btn>
          </div>
        }
      />
      <div {...dropProps} style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
      <DropOverlay show={over} target={folder.name}/>
      <div onContextMenu={bgCtx} data-scroll ref={lassoRef} style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px', position: 'relative' }}>
        <div style={{ marginBottom: 22 }}>
          <div style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600, letterSpacing: 1, textTransform: 'uppercase', marginBottom: 6 }}>
            {folder.kind === 'gallery' ? '◇ Galerie' : '◇ Ordner'} · {files.length} Dateien · {humanSize((data.files || []).reduce((s, f) => s + (f.size || 0), 0))}
          </div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 32, fontWeight: 600, letterSpacing: -0.8, margin: 0 }}>{folder.name}</h1>
        </div>

        {/* In a gallery the subfolders are its sections (Getting Ready, Trauung …): tabs on the share page. */}
        {!folder.encrypted && !folderEmpty && <SectionHeader title={folder.kind === 'gallery' ? 'Abschnitte' : 'Unterordner'} count={subfolders.length} action={<Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={() => setCreatingSubfolder(true)}>{folder.kind === 'gallery' ? 'Neuer Abschnitt' : 'Neuer Unterordner'}</Btn>}/>}
        {creatingSubfolder && <NewFolderModal title={folder.kind === 'gallery' ? 'Neuer Abschnitt' : 'Neuer Unterordner'} onCreate={async (n, k, t) => { try { await API.newFolder({ name: n, kind: k, tone: t, parent_id: folderId }); toast('Unterordner erstellt', 'success'); setCreatingSubfolder(false); load(); } catch (e) { toast(e.message, 'error'); } }} onCancel={() => setCreatingSubfolder(false)}/>}
        {subfolders.length > 0 && (
          <div className="nyza-folder-grid" style={{ display: 'grid', gridTemplateColumns: 'var(--tile-cols)', gap: 'var(--tile-gap)', marginBottom: 32 }}>
            {subfolders.map((f) => <FolderCard key={f.id} folder={f} onClick={() => onOpenFolder(f)} onDropFiles={onDropFiles} onContext={folderCtx}
              dragSel={() => ({ files: [...selected], folders: [...selectedFolders] })}
              selecting={selectMode || selected.size > 0 || selectedFolders.size > 0} selected={selectedFolders.has(f.id)} onToggleSelect={toggleFolderSelect}/>)}
          </div>
        )}

        {folderTags.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
            <span style={{ fontSize: 12, color: 'var(--fg-3)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>{Ic.bolt(13)} Tags:</span>
            {folderTags.map((t) => {
              const on = tagFilter === t.id; const c = tagColor(t.color);
              return (
                <button key={t.id} onClick={() => setTagFilter(on ? null : t.id)} style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 10px', borderRadius: 999,
                  fontSize: 12, fontWeight: 600, cursor: 'pointer', color: c.fg,
                  background: on ? c.bg : 'transparent', border: '1.5px solid ' + (on ? c.fg : 'var(--border)'),
                }}>{on && Ic.check(11)}{t.name}<span style={{ opacity: 0.6, fontWeight: 500 }}>{folderTagCount[t.id]}</span></button>
              );
            })}
            {tagFilter && <button onClick={() => setTagFilter(null)} style={{ fontSize: 12, color: 'var(--fg-3)', background: 'none', border: 'none', cursor: 'pointer' }}>Filter aufheben</button>}
          </div>
        )}

        {folder.kind === 'gallery' && (labelCount.red || labelCount.yellow || labelCount.green) && (
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
            <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>Markierung:</span>
            {[['green', '#22c55e', 'Freigegeben'], ['yellow', '#eab308', 'Auswahl'], ['red', '#ef4444', 'Überarbeiten']].filter(([lbl]) => labelCount[lbl]).map(([lbl, col, nm]) => {
              const on = labelFilter === lbl;
              return (
                <button key={lbl} onClick={() => setLabelFilter(on ? null : lbl)} style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999,
                  fontSize: 12, fontWeight: 600, cursor: 'pointer', color: on ? '#fff' : col,
                  background: on ? col : 'color-mix(in oklab, ' + col + ' 14%, transparent)', border: '1.5px solid ' + col,
                }}><span style={{ width: 8, height: 8, borderRadius: '50%', background: on ? '#fff' : col }}/>{nm}<span style={{ opacity: 0.75, fontWeight: 500 }}>{labelCount[lbl]}</span></button>
              );
            })}
            {labelFilter && <button onClick={() => setLabelFilter(null)} style={{ fontSize: 12, color: 'var(--fg-3)', background: 'none', border: 'none', cursor: 'pointer' }}>Filter aufheben</button>}
          </div>
        )}

        <PartialUploads folderId={folderId} tick={refreshTick}/>
        {folder.kind === 'gallery' ? (
          <GalleryOwnerView files={files} token={null} onOpen={(f) => onOpenFile(f, files)} onLabel={onLabelFile} onContext={(f, e) => fileCtx(f, e)}
            selected={selected} selectMode={selectMode} onToggleSelect={toggleSelect} onDragSelect={setSelected}/>
        ) : files.length > 0 ? (
          view === 'grid'
            ? <FileGrid files={files} selected={selected} selectedFolders={selectedFolders} lasso={false} onOpen={(f) => onOpenFile(f, files)} onToggleSelect={toggleSelect} onDragSelect={setSelected} onToggleStar={onToggleStar} onDragFiles={() => {}} onContext={fileCtx} selectMode={selectMode} tagLookup={idsFor} tags={tags}/>
            : <FileList files={files} selected={selected} onOpen={(f) => onOpenFile(f, files)} onToggleSelect={toggleSelect} onDragSelect={setSelected} onShareFile={onShareFile} onToggleStar={onToggleStar} onDeleteFile={(f) => { onDeleteFile(f); }} onContext={fileCtx} selectMode={selectMode} tagLookup={idsFor} tags={tags}/>
        ) : folderEmpty ? (
          <EmptyHint icon={Ic.upload(40)} title="Dieser Ordner ist leer" desc="Zieh Dateien hierher oder lade welche hoch."
            actions={<>
              <Btn variant="primary" size="md" icon={Ic.upload(14)} onClick={() => onUpload(folder.id)}>Hochladen</Btn>
              {!folder.encrypted && <Btn variant="glass" size="md" icon={Ic.plus(14)} onClick={() => setCreatingSubfolder(true)}>Neuer Unterordner</Btn>}
            </>}/>
        ) : !subfolders.length ? (
          <EmptyHint icon={Ic.search(40)} title="Nichts gefunden" desc="Kein Treffer für diese Suche oder diesen Filter."/>
        ) : null}
      </div>
      </div>

      {(selected.size > 0 || selectedFolders.size > 0) && (
        <SelectionBar count={selected.size + selectedFolders.size} label={selectionLabel(selectedFolders.size, selected.size)} busy={zipBusy}
          onZip={selectedFolders.size ? null : doZip} onMove={doBulkMove} onDelete={doBulkDelete} onClear={clearSel}/>
      )}
      {tagTarget && (
        <TagPickerModal title={'Tags · ' + tagTarget.name} tags={tags}
          selectedIds={new Set(idsFor(tagTarget.id))}
          onToggle={(t, on) => toggleTag(tagTarget.id, t, on)}
          onCreate={createTag} onDelete={removeTag}
          onClose={() => setTagTarget(null)}/>
      )}
    </>
  );
}

// ───── Shares view ─────────────────────────────────────────────────────────
// Owner view of a link's client picks: who chose what, copy the file names
// (paste into Lightroom's Text filter) or grab the picked files as a ZIP.
function SharePicksPanel({ shareId, onChange }) {
  const [list, setList] = useState(null);
  const load = useCallback(() => { API.shareSelections(shareId).then((d) => setList(d.selections || [])).catch((e) => { toast(e.message, 'error'); setList([]); }); }, [shareId]);
  useEffect(() => { load(); }, [load]);
  const [openId, setOpenId] = useState(null); // selection whose checklist is expanded
  const toggleDone = async (sl, fid) => {
    const done = new Set(sl.done_ids || []);
    done.has(fid) ? done.delete(fid) : done.add(fid);
    const ids = [...done];
    setList((l) => l.map((x) => x.id === sl.id ? { ...x, done_ids: ids } : x));
    try { await API.saveSelectionDone(shareId, sl.id, ids); } catch (e) { toast(e.message, 'error'); }
  };
  const copyNames = (sl) => {
    const names = sl.files.map((f) => f.name.replace(/\.[^.]+$/, '')).join(', ');
    navigator.clipboard?.writeText(names); toast(sl.files.length + ' Dateinamen kopiert', 'success');
  };
  const del = async (sl) => {
    if (!await confirmDialog({ title: 'Auswahl löschen?', message: 'Die Auswahl von ' + (sl.name || 'Gast') + ' wird entfernt.', confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteShareSelection(shareId, sl.id); load(); onChange && onChange(); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div style={{ borderTop: '1px solid var(--border)', padding: '10px 16px 14px', background: 'var(--surface-hi)' }}>
      {list === null ? <div style={{ color: 'var(--fg-3)', padding: 8 }}>{Ic.loader(16)}</div>
        : list.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)', padding: 6 }}>Noch keine Auswahl. Sobald der Kunde Herzen setzt, erscheint sie hier.</div>
        : <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {list.map((sl) => (
              <div key={sl.id} style={{ padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ color: '#ff4d6d', display: 'inline-flex' }}>{Ic.heart(14, true)}</span>
                  <div style={{ flex: 1, minWidth: 160 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{sl.name || 'Gast (noch nicht abgeschickt)'} · {sl.files.length} {sl.files.length === 1 ? 'Datei' : 'Dateien'}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>
                      {sl.submitted_at ? 'abgeschickt ' + timeAgo(sl.submitted_at) : 'in Arbeit · zuletzt ' + timeAgo(sl.updated_at)}
                      {sl.email && <> · <a href={'mailto:' + sl.email} style={{ color: 'var(--accent)' }}>{sl.email}</a></>}
                    </div>
                  </div>
                  <Btn variant="glass" size="sm" icon={Ic.copy(13)} disabled={!sl.files.length} onClick={() => copyNames(sl)}>Dateinamen</Btn>
                  <Btn variant="glass" size="sm" icon={Ic.download(13)} disabled={!sl.files.length} onClick={() => { location.href = API.zipUrl(sl.files.map((f) => f.id)); }}>ZIP</Btn>
                  <IconBtn size={30} title="Löschen" onClick={() => del(sl)}>{Ic.trash(13)}</IconBtn>
                </div>
                {sl.note && <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--fg-2)', whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: 'var(--r-xs)', background: 'var(--surface-hi)' }}>{sl.note}</div>}
                {(() => {
                  const done = new Set(sl.done_ids || []);
                  const n = sl.files.filter((f) => done.has(f.id)).length;
                  const pct = sl.files.length ? Math.round((n / sl.files.length) * 100) : 0;
                  const open = openId === sl.id;
                  return (<>
                    <button type="button" onClick={() => setOpenId(open ? null : sl.id)} style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', marginTop: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', border: '1px solid var(--border)', background: 'var(--surface-hi)', cursor: 'pointer', fontFamily: 'inherit', color: 'var(--fg)', textAlign: 'left' }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600, flex: 1 }}>{open ? 'Zusammenfassung ausblenden' : 'Zusammenfassung & Abhakliste'}</span>
                      <span style={{ fontSize: 12, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums' }}>{n}/{sl.files.length} erledigt</span>
                      <span style={{ width: 70, height: 6, borderRadius: 3, background: 'var(--border)', overflow: 'hidden' }}><span style={{ display: 'block', width: pct + '%', height: '100%', background: 'var(--success)' }}/></span>
                      {open ? Ic.chevronU(14) : Ic.chevronD(14)}
                    </button>
                    {open ? (
                      <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 420, overflowY: 'auto' }}>
                        {sl.files.map((f, i) => {
                          const isDone = done.has(f.id);
                          const cm = (sl.comments && sl.comments[f.id]) || [];
                          return (
                            <label key={f.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '7px 8px', borderRadius: 'var(--r-sm)', cursor: 'pointer', background: isDone ? 'color-mix(in oklab, var(--success) 8%, transparent)' : 'transparent' }}>
                              <input type="checkbox" checked={isDone} onChange={() => toggleDone(sl, f.id)} style={{ width: 17, height: 17, accentColor: 'var(--success)', marginTop: 2, flexShrink: 0 }}/>
                              <span style={{ fontSize: 11.5, color: 'var(--fg-4)', width: 26, textAlign: 'right', fontVariantNumeric: 'tabular-nums', marginTop: 2, flexShrink: 0 }}>{i + 1}.</span>
                              {f.kind === 'image' && <img src={API.thumbUrl(f.id)} alt="" loading="lazy" style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 6, flexShrink: 0 }}/>}
                              <span style={{ flex: 1, minWidth: 0 }}>
                                <span style={{ fontSize: 13, fontWeight: 540, textDecoration: isDone ? 'line-through' : 'none', color: isDone ? 'var(--fg-3)' : 'var(--fg)', wordBreak: 'break-all' }}>{f.name}</span>
                                {cm.map((c, j) => <span key={j} style={{ display: 'block', fontSize: 12, color: 'var(--fg-2)', marginTop: 3 }}>{Ic.comment(11)} „{c.body}“ <span style={{ color: 'var(--fg-4)' }}>— {c.author}</span></span>)}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--fg-3)', lineHeight: 1.6, maxHeight: 72, overflowY: 'auto' }}>{sl.files.map((f) => f.name).join(' · ')}</div>
                    )}
                  </>);
                })()}
              </div>
            ))}
          </div>}
    </div>
  );
}

function SharesView({ refreshTick, basePath, afterChange, embedded }) {
  const [shares, setShares] = useState(null);
  const [editTarget, setEditTarget] = useState(null);
  const [histId, setHistId] = useState(null);
  const [histData, setHistData] = useState(null);
  const load = useCallback(() => { API.shares().then((d) => setShares(d.shares || [])).catch(loadFail(setShares)); }, []);
  useEffect(() => { load(); }, [load, refreshTick]);
  const toggleHist = async (id) => {
    if (histId === id) { setHistId(null); setHistData(null); return; }
    setHistId(id); setHistData(null);
    try { setHistData(await API.shareEvents(id)); } catch (e) { toast(e.message, 'error'); setHistData({ events: [] }); }
  };
  const evLabel = (e) => e.type === 'download' ? 'Heruntergeladen: ' + (e.file_name || 'Datei') : e.type === 'zip' ? 'Alles als ZIP heruntergeladen' : e.type === 'selection' ? 'Auswahl abgeschickt: ' + (e.file_name || '') : e.type === 'extend_req' ? 'Verlängerung angefragt von ' + (e.file_name || 'Gast') : 'Link geöffnet';
  const [picksId, setPicksId] = useState(null);

  const del = async (id) => { if (!await confirmDialog({ title: 'Share-Link löschen?', message: 'Der Link wird sofort ungültig — niemand kann ihn mehr öffnen.', confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteShare(id); toast('Gelöscht', 'success'); load(); afterChange && afterChange(); } catch (e) { toast(e.message, 'error'); } };
  const copy = (token) => { navigator.clipboard?.writeText(location.origin + (basePath || '') + '/s/' + token); toast('Link kopiert', 'success'); };
  const edit = (s) => setEditTarget(s.folder_id ? { folder: { id: s.folder_id, name: s.folder_name || 'Ordner', kind: s.gallery ? 'gallery' : 'normal' } } : { file: { id: s.file_id, name: s.file_name || 'Datei' } });
  const isMobile = useIsMobile(); // phones: one compact line per link, the rest in a "…" menu
  const openLink = (token) => window.open((basePath || '') + '/s/' + token, '_blank', 'noopener');

  const body = (
      <>
        <SectionHeader title="Geteilte Links" count={shares ? shares.length : null}/>
        {shares === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : shares.length === 0 ? (
          <EmptyHint icon={Ic.share(40)} title="Noch nichts geteilt" desc="Teile einen Ordner oder eine Datei — der Link erscheint hier."/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }}>
            {shares.map((s) => (
              <div key={s.id} style={{ borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', overflow: 'hidden' }}>
              <div className="nyza-listrow" style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 10 : 14, padding: isMobile ? '10px 8px 10px 12px' : '14px 16px', flexWrap: isMobile ? 'nowrap' : 'wrap' }}>
                <div style={{ width: isMobile ? 32 : 38, height: isMobile ? 32 : 38, borderRadius: 'var(--r-sm)', background: 'color-mix(in oklab, var(--accent) 16%, transparent)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{s.folder_id ? Ic.folder(18) : Ic.fileGen(18)}</div>
                <div className="nyza-listrow-main" style={{ flex: isMobile ? 1 : '1 1 220px', minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.folder_name || s.file_name || (s.folder_id ? 'Ordner' : 'Datei')}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {[s.folder_id ? (s.gallery ? 'Galerie' : 'Ordner') : 'Datei', (s.view_count || 0) + ' Aufrufe', s.password_hash && 'Passwort', !s.allow_download && 'kein Download',
                      s.expires_at && 'läuft ab ' + new Date(s.expires_at).toLocaleDateString('de-DE'), 'erstellt ' + timeAgo(s.created_at)].filter(Boolean).join(' · ')}
                  </div>
                </div>
                {isMobile ? (<>
                  <IconBtn size={36} title="Link kopieren" onClick={() => copy(s.token)}>{Ic.copy(16)}</IconBtn>
                  <IconBtn size={36} title={'Mehr zu ' + (s.folder_name || s.file_name || 'Link')} onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                    ...(Number(s.selection) ? [{ label: 'Auswahlen' + (Number(s.selection_count) ? ' (' + s.selection_count + ')' : ''), icon: Ic.heart(15), onClick: () => { setPicksId(picksId === s.id ? null : s.id); setHistId(null); } }] : []),
                    { label: 'Verlauf', icon: Ic.clock(15), onClick: () => { toggleHist(s.id); setPicksId(null); } },
                    { label: 'Bearbeiten', icon: Ic.cog(15), onClick: () => edit(s) },
                    { label: 'Öffnen', icon: Ic.eye(15), onClick: () => openLink(s.token) },
                    { separator: true },
                    { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => del(s.id) },
                  ]); }}>{Ic.more(17)}</IconBtn>
                </>) : (<>
                {!!Number(s.selection) && <Btn variant={picksId === s.id ? 'primary' : 'glass'} size="sm" icon={Ic.heart(13)} onClick={() => { setPicksId(picksId === s.id ? null : s.id); setHistId(null); }}>Auswahlen{Number(s.selection_count) ? ' (' + s.selection_count + ')' : ''}</Btn>}
                <Btn variant="glass" size="sm" icon={Ic.clock(13)} onClick={() => { toggleHist(s.id); setPicksId(null); }}>Verlauf</Btn>
                <Btn variant="glass" size="sm" icon={Ic.cog(13)} onClick={() => edit(s)}>Bearbeiten</Btn>
                <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => copy(s.token)}>Kopieren</Btn>
                <Btn variant="glass" size="sm" icon={Ic.eye(13)} onClick={() => openLink(s.token)}>Öffnen</Btn>
                <IconBtn size={32} title="Löschen" onClick={() => del(s.id)}>{Ic.trash(14)}</IconBtn>
                </>)}
              </div>
              {picksId === s.id && <SharePicksPanel shareId={s.id} onChange={load}/>}
              {histId === s.id && (
                <div style={{ borderTop: '1px solid var(--border)', padding: '10px 16px 14px', background: 'var(--surface-hi)' }}>
                  {histData === null ? <div style={{ color: 'var(--fg-3)', fontSize: 12, padding: 8 }}>{Ic.loader(16)}</div>
                    : (histData.events || []).length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)', padding: 6 }}>Noch keine Aktivität.</div>
                    : (<>
                        <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 8 }}>{(histData.summary?.views ?? histData.views) || 0} Aufrufe · {(histData.summary?.downloads ?? histData.downloads) || 0} Downloads</div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
                          {histData.events.map((e) => (
                            <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                              <span style={{ color: e.type === 'view' ? 'var(--fg-3)' : 'var(--accent)', display: 'inline-flex' }}>{e.type === 'view' ? Ic.eye(13) : Ic.download(13)}</span>
                              <span style={{ flex: 1, color: 'var(--fg-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{evLabel(e)}</span>
                              {e.ip && <span style={{ color: 'var(--fg-4)' }}>{e.ip}</span>}
                              <span style={{ color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>{timeAgo(e.created_at)}</span>
                            </div>
                          ))}
                        </div>
                      </>)}
                </div>
              )}
              </div>
            ))}
          </div>
        )}
        {editTarget && <ShareModal folder={editTarget.folder} file={editTarget.file} basePath={basePath} onClose={() => setEditTarget(null)} onCreated={() => { load(); afterChange && afterChange(); }}/>}
      </>
  );

  if (embedded) return body;
  return (
    <>
      <TopBar crumbs={['Geteilt']}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 60px' }}>{body}</div>
    </>
  );
}

// ───── Upload-Links view ───────────────────────────────────────────────────
function LinksView({ refreshTick, basePath, onCreate, afterChange, embedded }) {
  const [links, setLinks] = useState(null);
  const load = useCallback(() => { API.uploadLinks().then((d) => setLinks(d.upload_links || [])).catch(loadFail(setLinks)); }, []);
  useEffect(() => { load(); }, [load, refreshTick]);

  const del = async (id) => { if (!await confirmDialog({ title: 'Upload-Link löschen?', message: 'Externe können über diesen Link dann keine Dateien mehr hochladen.', confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteUploadLink(id); toast('Gelöscht', 'success'); load(); afterChange && afterChange(); } catch (e) { toast(e.message, 'error'); } };
  const copy = (token) => { navigator.clipboard?.writeText(location.origin + (basePath || '') + '/u/' + token); toast('Link kopiert', 'success'); };
  const isMobile = useIsMobile();
  const openLink = (token) => window.open((basePath || '') + '/u/' + token, '_blank', 'noopener');

  const body = (
      <>
        <SectionHeader title="Upload-Links" count={links ? links.length : null}/>
        {links === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : links.length === 0 ? (
          <EmptyHint icon={Ic.inbox(40)} title="Noch keine Upload-Links" desc="Erstelle einen Link, über den Externe ohne Login Dateien zu dir hochladen."
            actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={onCreate}>Upload-Link erstellen</Btn>}/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }}>
            {links.map((l) => (
              <div key={l.id} className="nyza-listrow" style={{ display: 'flex', alignItems: 'center', gap: isMobile ? 10 : 14, padding: isMobile ? '10px 8px 10px 12px' : '14px 16px', flexWrap: 'nowrap', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <div style={{ width: isMobile ? 32 : 38, height: isMobile ? 32 : 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, boxShadow: '0 4px 12px -4px var(--accent-glow)' }}>{Ic.inbox(18)}</div>
                <div className="nyza-listrow-main" style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.title}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {['→ ' + (l.folder_name || 'Ordner'), (l.upload_count || 0) + (l.max_files ? '/' + l.max_files : '') + ' Uploads', l.has_password && 'Passwort',
                      l.max_file_size && 'max ' + humanSize(l.max_file_size), l.expires_at && 'läuft ab ' + new Date(l.expires_at).toLocaleDateString('de-DE')].filter(Boolean).join(' · ')}
                  </div>
                </div>
                {isMobile ? (<>
                  <IconBtn size={36} title="Link kopieren" onClick={() => copy(l.token)}>{Ic.copy(16)}</IconBtn>
                  <IconBtn size={36} title={'Mehr zu ' + l.title} onClick={(e) => { const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                    { label: 'Öffnen', icon: Ic.eye(15), onClick: () => openLink(l.token) },
                    { separator: true },
                    { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => del(l.id) },
                  ]); }}>{Ic.more(17)}</IconBtn>
                </>) : (<>
                <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => copy(l.token)}>Kopieren</Btn>
                <Btn variant="glass" size="sm" icon={Ic.eye(13)} onClick={() => openLink(l.token)}>Öffnen</Btn>
                <IconBtn size={32} title="Löschen" onClick={() => del(l.id)}>{Ic.trash(14)}</IconBtn>
                </>)}
              </div>
            ))}
          </div>
        )}
      </>
  );

  if (embedded) return body;
  return (
    <>
      <TopBar crumbs={['Upload-Links']} right={<Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={onCreate}>Neuer Upload-Link</Btn>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 60px' }}>{body}</div>
    </>
  );
}

// ───── Links hub — Geteilt + Upload-Links unter einem Menüpunkt ─────────────
function LinksHub({ refreshTick, basePath, onCreate, afterChange, initialTab = 'shared' }) {
  const [tab, setTab] = useState(initialTab);
  const tabs = [
    { id: 'shared', label: 'Geteilt', icon: Ic.share },
    { id: 'links',  label: 'Upload-Links', icon: Ic.inbox },
  ];
  return (
    <>
      <TopBar crumbs={['Links']}
        right={tab === 'links'
          ? <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={onCreate}>Neuer Upload-Link</Btn>
          : null}
      />
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 60px' }}>
        <div style={{ display: 'inline-flex', gap: 4, padding: 4, marginBottom: 22, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          {tabs.map((t) => {
            const on = tab === t.id;
            return (
              <button key={t.id} onClick={() => setTab(t.id)} style={{
                display: 'inline-flex', alignItems: 'center', gap: 7, height: 34, padding: '0 16px',
                borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 540,
                background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)',
                boxShadow: on ? '0 4px 12px -4px var(--accent-glow)' : 'none', transition: 'all .18s',
              }}>{t.icon(14)}{t.label}</button>
            );
          })}
        </div>
        {tab === 'shared'
          ? <SharesView embedded refreshTick={refreshTick} basePath={basePath} afterChange={afterChange}/>
          : <LinksView embedded refreshTick={refreshTick} basePath={basePath} onCreate={onCreate} afterChange={afterChange}/>}
      </div>
    </>
  );
}

// ───── Apps launcher — Handy-Style Kacheln ──────────────────────────────────
// All apps (launcher + pinned apps in the sidebar rail).
const APP_DEFS = [
    { id: 'tasks', cat: 'work',    label: 'Tasks',    desc: 'Aufgaben, Listen & Roadmaps', icon: Ic.checkSquare(26), grad: 'linear-gradient(135deg, oklch(0.72 0.18 282), oklch(0.64 0.17 248))' },
    { id: 'contacts', cat: 'clients', label: 'Kontakte', desc: 'Kunden & Adressen',  icon: Ic.users(26),      grad: 'linear-gradient(135deg, oklch(0.7 0.16 240), oklch(0.66 0.16 210))' },
    { id: 'times', cat: 'work',    label: 'Zeiten',   desc: 'Zeiterfassung',      icon: Ic.clock(26),      grad: 'linear-gradient(135deg, oklch(0.74 0.16 200), oklch(0.66 0.16 230))' },
    { id: 'settings', cat: 'tools', label: 'Einstellungen', desc: 'Konfiguration',     icon: Ic.cog(26),    grad: 'linear-gradient(135deg, oklch(0.6 0.02 260), oklch(0.5 0.02 260))' },
    { id: 'accounting', cat: 'clients', label: 'Buchhaltung', desc: 'Rechnungen & Angebote', icon: Ic.archive(26), grad: 'linear-gradient(135deg, oklch(0.74 0.17 155), oklch(0.68 0.15 175))' },
    { id: 'calendar', cat: 'work',   label: 'Kalender',     desc: 'Termine & Events',       icon: Ic.clock(26),   grad: 'linear-gradient(135deg, oklch(0.72 0.2 350), oklch(0.66 0.2 320))' },
    { id: 'forms', cat: 'clients',      label: 'Formulare',    desc: 'Intake-Formulare',        icon: Ic.list(26),    grad: 'linear-gradient(135deg, oklch(0.72 0.16 210), oklch(0.66 0.17 185))' },
    { id: 'vault', cat: 'tools',      label: 'Zugänge',      desc: 'Passwörter & Logins',     icon: Ic.lock(26),    grad: 'linear-gradient(135deg, oklch(0.66 0.13 280), oklch(0.56 0.1 250))' },
    { id: 'mail', cat: 'content',       label: 'Mail',         desc: 'Postfächer & Belege',     icon: Ic.inbox(26),   grad: 'linear-gradient(135deg, oklch(0.7 0.16 30), oklch(0.62 0.19 12))' },
    { id: 'pdf', cat: 'tools',        label: 'PDF-Tools',    desc: 'Signieren, Format, Zusammenführen',           icon: Ic.filePdf(26), grad: 'linear-gradient(135deg, oklch(0.66 0.2 20), oklch(0.58 0.19 8))' },
    { id: 'snippets', cat: 'content',   label: 'Textbausteine', desc: 'Vorlagen für Mails',     icon: Ic.fileGen(26), grad: 'linear-gradient(135deg, oklch(0.7 0.14 235), oklch(0.6 0.13 260))' },
    { id: 'content', cat: 'content',    label: 'Content',      desc: 'TikTok & Reels planen',   icon: Ic.camera(26),  grad: 'linear-gradient(135deg, oklch(0.68 0.2 350), oklch(0.6 0.2 300))' },
    { id: 'contentplan', cat: 'content', label: 'Content Plan', desc: 'Redaktionsplan & Freigabe', icon: Ic.calendar(26), grad: 'linear-gradient(135deg, oklch(0.7 0.17 60), oklch(0.62 0.19 25))' },
];
// Buchhaltung/Kontakte only for admins or members of a company.
const APP_GATED = new Set(['accounting', 'contacts']);

function AppsView({ user, onOpenApp }) {
  const isAdmin = user?.role === 'admin';
  // Non-admins only see Buchhaltung/Kontakte once the owner has granted them
  // membership in at least one company (see CompanyContext/company_members) —
  // otherwise those tiles would just open to an empty, confusing view.
  const [hasCompany, setHasCompany] = useState(isAdmin);
  useEffect(() => {
    if (isAdmin) return;
    API.companies().then((d) => setHasCompany((d.companies || []).length > 0)).catch(() => setHasCompany(false));
  }, [isAdmin]);
  // Pins are per ACCOUNT (app_settings ns='apps'), not per browser, so they
  // follow the user to another device and don't leak between colleagues
  // sharing a machine.
  const [pinned, setPinned] = useState([]);
  const [pinsLoaded, setPinsLoaded] = useState(false);
  useEffect(() => {
    API.getSettings('apps')
      .then((d) => setPinned(Array.isArray(d?.settings?.pinned) ? d.settings.pinned : []))
      .catch(() => {})
      .finally(() => setPinsLoaded(true));
  }, []);
  const savePins = (next) => {
    setPinned(next);                                  // optimistic
    API.saveSettings('apps', { pinned: next }).then(() => window.dispatchEvent(new Event('nyza.pins'))).catch((e) => toast(e.message, 'error'));
  };
  const togglePin = (id) => {
    const next = pinned.includes(id) ? pinned.filter((x) => x !== id) : [...pinned, id];
    savePins(next);
    toast(pinned.includes(id) ? 'Losgelöst' : 'Angepinnt', 'success');
  };
  const movePin = (id, dir) => {
    const i = pinned.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= pinned.length) return;
    const next = [...pinned];
    [next[i], next[j]] = [next[j], next[i]];
    savePins(next);
  };

  const gatedIds = new Set(['accounting', 'contacts']);
  const live = APP_DEFS.filter((a) => !gatedIds.has(a.id) || isAdmin || hasCompany);
  // Pinned first, in the order the user arranged them; everything else keeps
  // the natural order. Ids of apps that no longer exist are simply ignored.
  const pinnedApps = pinned.map((id) => live.find((a) => a.id === id)).filter(Boolean);
  const restApps = live.filter((a) => !pinned.includes(a.id));
  const Tile = ({ a, disabled, isPinned, rank }) => (
    <button disabled={disabled} onClick={disabled ? undefined : () => onOpenApp(a.id)}
      onContextMenu={(e) => {
        if (disabled) return;
        e.preventDefault();
        openContextMenu(e.clientX, e.clientY, [
          { label: 'Öffnen', icon: Ic.eye(15), onClick: () => onOpenApp(a.id) },
          { separator: true },
          isPinned
            ? { label: 'Nicht mehr anpinnen', icon: Ic.pin(15), onClick: () => togglePin(a.id) }
            : { label: 'Anpinnen', icon: Ic.pin(15), onClick: () => togglePin(a.id) },
          ...(isPinned && rank > 0 ? [{ label: 'Nach vorne', icon: Ic.chevronU(15), onClick: () => movePin(a.id, -1) }] : []),
          ...(isPinned && rank < pinned.length - 1 ? [{ label: 'Nach hinten', icon: Ic.chevronD(15), onClick: () => movePin(a.id, 1) }] : []),
        ]);
      }}
      style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, padding: '6px 4px',
      background: 'none', border: 'none', cursor: disabled ? 'default' : 'pointer', fontFamily: 'inherit',
      opacity: disabled ? 0.5 : 1, position: 'relative',
    }}
    onMouseEnter={(e) => { if (!disabled) e.currentTarget.firstChild.style.transform = 'translateY(-3px)'; }}
    onMouseLeave={(e) => { e.currentTarget.firstChild.style.transform = 'translateY(0)'; }}>
      <div style={{
        width: 68, height: 68, borderRadius: 20, background: a.grad, color: '#fff',
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
        boxShadow: '0 1px 0 rgba(255,255,255,0.3) inset, 0 10px 24px -8px rgba(0,0,0,0.4)',
        transition: 'transform .22s cubic-bezier(.2,.8,.2,1)', position: 'relative',
      }}>
        {a.icon}
        {isPinned && (
          <span title="Angepinnt" style={{ position: 'absolute', top: -5, right: -5, width: 20, height: 20, borderRadius: '50%', background: 'var(--surface)', border: '1px solid var(--border-hi)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.pin(11)}</span>
        )}
        {disabled && (
          <span style={{ position: 'absolute', top: -6, right: -6, fontSize: 8.5, fontWeight: 700, letterSpacing: 0.4, padding: '2px 6px', borderRadius: 999, background: 'var(--surface)', color: 'var(--fg-3)', border: '1px solid var(--border-hi)', textTransform: 'uppercase' }}>Bald</span>
        )}
      </div>
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 13, fontWeight: 540, color: 'var(--fg)' }}>{a.label}</div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 2 }}>{a.desc}</div>
      </div>
    </button>
  );
  const [q, setQ] = useState('');
  const CATS = [['work', 'Arbeit & Planung'], ['clients', 'Kunden & Verkauf'], ['content', 'Content & Kommunikation'], ['tools', 'Werkzeuge']];
  const needle = q.trim().toLowerCase();
  const found = needle ? live.filter((a) => (a.label + ' ' + a.desc).toLowerCase().includes(needle)) : [];
  const grid = (apps, pinnedRow) => (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))', gap: 22, marginBottom: 34 }}>
      {apps.map((a, i) => <Tile key={a.id} a={a} isPinned={!!pinnedRow} rank={i}/>)}
    </div>
  );
  return (
    <>
      <TopBar crumbs={['Apps']}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, maxWidth: 420, height: 42, padding: '0 14px', marginBottom: 26, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg-3)' }}>
          {Ic.search(16)}
          <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="App suchen" placeholder="App suchen …" onKeyDown={(e) => { if (e.key === 'Enter' && found[0]) onOpenApp(found[0].id); }}
            style={{ flex: 1, border: 'none', outline: 'none', background: 'transparent', color: 'var(--fg)', fontFamily: 'inherit', fontSize: 14 }}/>
          {q && <IconBtn size={26} onClick={() => setQ('')}>{Ic.close(12)}</IconBtn>}
        </div>
        {needle ? (found.length ? grid(found) : <div style={{ color: 'var(--fg-3)', fontSize: 13.5 }}>Keine App gefunden.</div>) : (<>
          {pinnedApps.length > 0 && <>
            <SectionHeader title="Angepinnt"/>
            {grid(pinnedApps, true)}
          </>}
          {pinsLoaded && pinnedApps.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--fg-4)', marginTop: -10, marginBottom: 20 }}>
              Tipp: Rechtsklick auf eine App → „Anpinnen“, dann steht sie ganz oben.
            </div>
          )}
          {CATS.map(([k, title]) => {
            const apps = restApps.filter((a) => a.cat === k);
            return apps.length ? <React.Fragment key={k}><SectionHeader title={title} count={apps.length}/>{grid(apps)}</React.Fragment> : null;
          })}
        </>)}
      </div>
    </>
  );
}

// ───── PDF app — toolbox ─────────────────────────────────────────────────────
const PDF_INFO = {
  A0: '841 × 1189 mm', A1: '594 × 841 mm', A2: '420 × 594 mm', A3: '297 × 420 mm',
  A4: '210 × 297 mm', A5: '148 × 210 mm', A6: '105 × 148 mm',
};
const PDF_FMT_OPTS = Object.keys(PDF_INFO).map((f) => ({ v: f, l: f }));
const PDF_COLOR_OPTS = [{ v: 'grau', l: 'Grau' }, { v: 'rot', l: 'Rot' }, { v: 'blau', l: 'Blau' }, { v: 'gruen', l: 'Grün' }, { v: 'schwarz', l: 'Schwarz' }];
const PDF_POS_OPTS = [
  { v: 'oben-links', l: 'Oben links' }, { v: 'oben-mitte', l: 'Oben mitte' }, { v: 'oben-rechts', l: 'Oben rechts' },
  { v: 'unten-links', l: 'Unten links' }, { v: 'unten-mitte', l: 'Unten mitte' }, { v: 'unten-rechts', l: 'Unten rechts' },
];
const PDF_TOOLS = [
  { id: 'sign', label: 'Unterschreiben lassen', desc: 'Feld setzen, per Link signieren', icon: Ic.check, grad: 'linear-gradient(135deg, oklch(0.7 0.17 300), oklch(0.64 0.16 265))', kind: 'sign' },
  { id: 'resize', label: 'Format ändern', desc: 'A0–A6 skalieren', icon: Ic.filePdf, grad: 'linear-gradient(135deg, oklch(0.66 0.2 20), oklch(0.58 0.19 8))', kind: 'resize' },
  { id: 'merge', label: 'Zusammenführen', desc: 'PDFs & Bilder zu einer', icon: Ic.copy, grad: 'linear-gradient(135deg, oklch(0.7 0.16 250), oklch(0.62 0.16 275))', kind: 'multi', endpoint: 'merge', accept: 'application/pdf,.pdf,image/png,.png,image/jpeg,.jpg,.jpeg,image/gif,.gif', min: 2, run: 'Zusammenführen', hint: 'PDFs, PNG und JPG mischbar — Bilder werden als eigene Seite eingefügt. Reihenfolge = Upload-Reihenfolge. Mit den Pfeilen umsortieren.' },
  { id: 'split', label: 'Teilen', desc: 'in mehrere PDFs', icon: Ic.grid, grad: 'linear-gradient(135deg, oklch(0.72 0.16 200), oklch(0.64 0.16 225))', kind: 'single', endpoint: 'split', run: 'Teilen', fields: [
    { key: 'mode', label: 'Modus', type: 'select', def: 'pages', options: [{ v: 'pages', l: 'Jede Seite einzeln (ZIP)' }, { v: 'ranges', l: 'Nach Bereichen (ZIP)' }] },
    { key: 'ranges', label: 'Bereiche', type: 'text', def: '', ph: '1-3, 4-6, 7', help: 'Je Komma-Gruppe eine Datei.', showIf: (v) => v.mode === 'ranges' },
  ] },
  { id: 'organize', label: 'Seiten bearbeiten', desc: 'sortieren · drehen · löschen', icon: Ic.rotate, grad: 'linear-gradient(135deg, oklch(0.72 0.18 300), oklch(0.64 0.17 268))', kind: 'organize' },
  { id: 'extract', label: 'Extrahieren', desc: 'einzelne Seiten', icon: Ic.fileGen, grad: 'linear-gradient(135deg, oklch(0.7 0.15 175), oklch(0.62 0.15 195))', kind: 'single', endpoint: 'extract', run: 'Extrahieren', fields: [
    { key: 'pages', label: 'Seiten', type: 'text', def: '', ph: '1,3,5-7', help: 'Kommagetrennt, Bereiche mit „-".' },
  ] },
  { id: 'nup', label: 'Mehrere pro Blatt', desc: '2-up / 4-up sparen', icon: Ic.grid, grad: 'linear-gradient(135deg, oklch(0.7 0.16 145), oklch(0.62 0.15 165))', kind: 'single', endpoint: 'nup', run: 'Erstellen', fields: [
    { key: 'n', label: 'Seiten pro Blatt', type: 'select', def: '2', options: [{ v: '2', l: '2 pro Blatt' }, { v: '4', l: '4 pro Blatt' }] },
    { key: 'format', label: 'Zielformat', type: 'select', def: 'A4', options: PDF_FMT_OPTS },
  ] },
  { id: 'booklet', label: 'Broschüre', desc: 'Falzreihenfolge', icon: Ic.archive, grad: 'linear-gradient(135deg, oklch(0.7 0.15 40), oklch(0.62 0.17 25))', kind: 'single', endpoint: 'booklet', run: 'Broschüre erstellen', hint: 'Ordnet Seiten für den A4-Broschürendruck (2-up, beidseitig) an.' },
  { id: 'margin', label: 'Rand hinzufügen', desc: 'weißer Rand', icon: Ic.fileGen, grad: 'linear-gradient(135deg, oklch(0.66 0.05 255), oklch(0.56 0.04 255))', kind: 'single', endpoint: 'margin', run: 'Anwenden', fields: [
    { key: 'mm', label: 'Rand (mm)', type: 'number', def: 10, min: 0, max: 80 },
  ] },
  { id: 'watermark', label: 'Wasserzeichen', desc: 'Text quer über Seiten', icon: Ic.star, grad: 'linear-gradient(135deg, oklch(0.72 0.17 320), oklch(0.64 0.18 300))', kind: 'single', endpoint: 'watermark', run: 'Anwenden', fields: [
    { key: 'text', label: 'Text', type: 'text', def: 'ENTWURF' },
    { key: 'color', label: 'Farbe', type: 'select', def: 'grau', options: PDF_COLOR_OPTS },
    { key: 'size', label: 'Größe', type: 'number', def: 60, min: 8, max: 200 },
    { key: 'angle', label: 'Winkel °', type: 'number', def: 45, min: -90, max: 90 },
  ] },
  { id: 'pagenumbers', label: 'Seitenzahlen', desc: '+ Kopfzeile', icon: Ic.list, grad: 'linear-gradient(135deg, oklch(0.7 0.16 210), oklch(0.63 0.16 235))', kind: 'single', endpoint: 'pagenumbers', run: 'Anwenden', fields: [
    { key: 'position', label: 'Position', type: 'select', def: 'unten-mitte', options: PDF_POS_OPTS },
    { key: 'format', label: 'Format', type: 'text', def: '{n} / {N}', help: '{n} = Seite, {N} = Gesamt' },
    { key: 'start', label: 'Startnummer', type: 'number', def: 1, min: 0 },
    { key: 'header', label: 'Kopfzeile (optional)', type: 'text', def: '' },
  ] },
  { id: 'stamp', label: 'Stempel', desc: 'z. B. BEZAHLT', icon: Ic.check, grad: 'linear-gradient(135deg, oklch(0.68 0.19 20), oklch(0.6 0.2 10))', kind: 'single', endpoint: 'stamp', run: 'Stempeln', fields: [
    { key: 'text', label: 'Text', type: 'text', def: 'BEZAHLT' },
    { key: 'position', label: 'Position', type: 'select', def: 'oben-rechts', options: PDF_POS_OPTS },
    { key: 'color', label: 'Farbe', type: 'select', def: 'rot', options: PDF_COLOR_OPTS },
    { key: 'date', label: 'Datum anhängen', type: 'checkbox', def: false },
  ] },
  { id: 'bates', label: 'Bates-Nummern', desc: 'fortlaufend nummerieren', icon: Ic.list, grad: 'linear-gradient(135deg, oklch(0.64 0.13 285), oklch(0.55 0.11 258))', kind: 'single', endpoint: 'bates', run: 'Nummerieren', fields: [
    { key: 'prefix', label: 'Präfix', type: 'text', def: '', ph: 'AKTE-' },
    { key: 'start', label: 'Start', type: 'number', def: 1, min: 0 },
    { key: 'digits', label: 'Stellen', type: 'number', def: 6, min: 1, max: 10 },
    { key: 'position', label: 'Position', type: 'select', def: 'unten-rechts', options: PDF_POS_OPTS },
  ] },
  { id: 'images', label: 'Bilder → PDF', desc: 'JPG/PNG zu PDF', icon: Ic.fileImg, grad: 'linear-gradient(135deg, oklch(0.72 0.16 155), oklch(0.64 0.16 185))', kind: 'multi', endpoint: 'images', accept: 'image/*', min: 1, run: 'PDF erstellen', fields: [
    { key: 'fit', label: 'Seiten', type: 'select', def: 'a4', options: [{ v: 'a4', l: 'Auf A4 einpassen' }, { v: 'image', l: 'Bildgröße als Seite' }] },
  ] },
];

function pdfDownload(res) {
  const u = URL.createObjectURL(res.blob);
  const a = document.createElement('a');
  a.href = u; a.download = res.filename || 'export.pdf';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 4000);
}
function PdfProgress({ prog, busy }) {
  if (!busy) return null;
  const uploading = prog?.phase === 'upload';
  const pct = uploading ? Math.round((prog?.ratio || 0) * 100) : 100;
  return (
    <div style={{ margin: '4px 0 16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--fg-2)', marginBottom: 6 }}>
        <span>{uploading ? `Wird hochgeladen… ${pct}%` : 'Wird verarbeitet…'}</span>
      </div>
      <div style={{ height: 8, borderRadius: 999, background: 'var(--surface-hi)', overflow: 'hidden', position: 'relative' }}>
        {uploading
          ? <div style={{ height: '100%', width: pct + '%', background: 'var(--accent)', borderRadius: 999, transition: 'width .15s ease' }}/>
          : <div className="nyza-pdf-indet" style={{ height: '100%', width: '40%', background: 'var(--accent)', borderRadius: 999 }}/>}
      </div>
    </div>
  );
}

// Drop-zone + selected-files list, single or multi.
function PdfDrop({ multi, accept, files, onFiles, label }) {
  const ref = useRef(null);
  const add = (list) => {
    const arr = Array.from(list || []);
    if (!arr.length) return;
    onFiles(multi ? [...files, ...arr] : [arr[0]]);
  };
  return (
    <>
      <div onClick={() => ref.current?.click()} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); add(e.dataTransfer.files); }}
        style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '34px 24px', borderRadius: 16, border: '2px dashed var(--border-hi)', background: 'var(--surface)', cursor: 'pointer', textAlign: 'center', color: 'var(--fg-3)' }}>
        <div style={{ color: 'var(--accent)' }}>{Ic.upload(30)}</div>
        <div style={{ fontSize: 13.5, fontWeight: 540, color: 'var(--fg)' }}>{label || (multi ? 'Dateien ablegen oder klicken' : 'PDF ablegen oder klicken')}</div>
        <div style={{ fontSize: 11.5 }}>max. 80 MB{multi ? ' · mehrere möglich' : ''}</div>
      </div>
      {files.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 }}>
          {files.map((f, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 11, background: 'var(--surface)', border: '1px solid var(--border)' }}>
              <span style={{ color: 'var(--accent)', flexShrink: 0 }}>{(f.type || '').startsWith('image/') ? Ic.fileImg(18) : Ic.filePdf(18)}</span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 12.5, color: 'var(--fg)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</div>
                <div style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>{(f.size / 1024 / 1024).toFixed(1)} MB</div>
              </div>
              {multi && files.length > 1 && (
                <>
                  <IconBtn size={28} title="Nach oben" onClick={() => { if (i === 0) return; const a = [...files]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; onFiles(a); }}>{Ic.chevronU(14)}</IconBtn>
                  <IconBtn size={28} title="Nach unten" onClick={() => { if (i === files.length - 1) return; const a = [...files]; [a[i + 1], a[i]] = [a[i], a[i + 1]]; onFiles(a); }}>{Ic.chevronD(14)}</IconBtn>
                </>
              )}
              <IconBtn size={28} title="Entfernen" onClick={() => onFiles(files.filter((_, j) => j !== i))}>{Ic.close(14)}</IconBtn>
            </div>
          ))}
        </div>
      )}
      <input ref={ref} type="file" accept={accept} multiple={!!multi} style={{ display: 'none' }} onChange={(e) => { add(e.target.files); e.target.value = ''; }}/>
    </>
  );
}

function PdfField({ f, value, onChange }) {
  const base = { width: '100%', padding: '9px 11px', borderRadius: 10, border: '1px solid var(--border-hi)', background: 'var(--surface)', color: 'var(--fg)', fontSize: 13.5, fontFamily: 'inherit', outline: 'none' };
  return (
    <label style={{ display: 'block' }}>
      <div style={{ fontSize: 12, color: 'var(--fg-2)', marginBottom: 5, fontWeight: 540 }}>{f.label}</div>
      {f.type === 'select' ? (
        <select value={value} onChange={(e) => onChange(e.target.value)} style={base}>
          {f.options.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
        </select>
      ) : f.type === 'checkbox' ? (
        <button type="button" onClick={() => onChange(!value)} style={{ ...base, display: 'flex', alignItems: 'center', gap: 9, cursor: 'pointer', textAlign: 'left' }}>
          <span style={{ width: 18, height: 18, borderRadius: 5, border: '1px solid var(--border-hi)', background: value ? 'var(--accent)' : 'transparent', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{value ? Ic.check(12) : null}</span>
          <span style={{ color: 'var(--fg-2)', fontSize: 12.5 }}>{value ? 'Ja' : 'Nein'}</span>
        </button>
      ) : (
        <input type={f.type === 'number' ? 'number' : 'text'} value={value} placeholder={f.ph || ''} min={f.min} max={f.max}
          onChange={(e) => onChange(e.target.value)} style={base}/>
      )}
      {f.help && <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 4 }}>{f.help}</div>}
    </label>
  );
}

// Generic single/multi-file tool driven by a field spec.
function PdfGenericTool({ def }) {
  const [files, setFiles] = useState([]);
  const [vals, setVals] = useState(() => Object.fromEntries((def.fields || []).map((f) => [f.key, f.def])));
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(null);
  const min = def.min || 1;
  const ready = files.length >= min;

  const run = async () => {
    if (!ready || busy) return;
    setBusy(true); setProg({ phase: 'upload', ratio: 0 });
    try {
      const arg = def.kind === 'multi' ? { files } : { file: files[0] };
      const res = await API.pdfRun(def.endpoint, arg, vals, (p) => setProg(p));
      pdfDownload(res);
      toast('Fertig – Download gestartet', 'success');
    } catch (e) { toast(e.message || 'Fehlgeschlagen', 'error'); }
    finally { setBusy(false); setProg(null); }
  };

  return (
    <>
      <SectionHeader title={def.label}/>
      {def.hint && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: -6, marginBottom: 16, lineHeight: 1.5 }}>{def.hint}</div>}
      <PdfDrop multi={def.kind === 'multi'} accept={def.accept || 'application/pdf,.pdf'} files={files} onFiles={setFiles}/>
      {(def.fields || []).length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 14, marginTop: 20 }}>
          {def.fields.filter((f) => !f.showIf || f.showIf(vals)).map((f) => (
            <PdfField key={f.key} f={f} value={vals[f.key]} onChange={(v) => setVals((s) => ({ ...s, [f.key]: v }))}/>
          ))}
        </div>
      )}
      <div style={{ marginTop: 22 }}>
        <PdfProgress prog={prog} busy={busy}/>
        <button onClick={run} disabled={!ready || busy}
          style={{ padding: '11px 22px', borderRadius: 11, border: 'none', background: ready && !busy ? 'var(--accent)' : 'var(--surface-hi)', color: ready && !busy ? '#fff' : 'var(--fg-3)', fontSize: 14, fontWeight: 600, cursor: ready && !busy ? 'pointer' : 'default', fontFamily: 'inherit' }}>
          {busy ? 'Bitte warten…' : (def.run || 'Ausführen')}
        </button>
      </div>
    </>
  );
}

// Format change — file stays loaded so you can export several sizes.
function PdfResizeTool() {
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState('');
  const [prog, setProg] = useState(null);
  const exportAs = async (fmt) => {
    if (!file || busy) return;
    setBusy(fmt); setProg({ phase: 'upload', ratio: 0 });
    try { pdfDownload(await API.pdfRun('resize', { file }, { format: fmt }, (p) => setProg(p))); toast(`Als ${fmt} exportiert`, 'success'); }
    catch (e) { toast(e.message || 'Konvertierung fehlgeschlagen', 'error'); }
    finally { setBusy(''); setProg(null); }
  };
  return (
    <>
      <SectionHeader title="Format ändern"/>
      <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: -6, marginBottom: 16, lineHeight: 1.5 }}>
        Die Datei bleibt geladen – du kannst sie mehrfach in verschiedenen Formaten herunterladen, ohne sie neu hochzuladen.
      </div>
      <PdfDrop files={file ? [file] : []} onFiles={(a) => setFile(a[0] || null)}/>
      {file && (
        <>
          <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg-2)', margin: '20px 0 12px', letterSpacing: 0.2 }}>Als Format exportieren</div>
          <PdfProgress prog={prog} busy={busy}/>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12 }}>
            {Object.keys(PDF_INFO).map((fmt) => (
              <button key={fmt} onClick={() => exportAs(fmt)} disabled={!!busy}
                style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 4, padding: '14px 16px', borderRadius: 14, border: '1px solid var(--border-hi)', background: busy === fmt ? 'var(--accent)' : 'var(--surface)', color: busy === fmt ? '#fff' : 'var(--fg)', cursor: busy ? 'default' : 'pointer', fontFamily: 'inherit', textAlign: 'left', opacity: busy && busy !== fmt ? 0.45 : 1, transition: 'opacity .15s, background .15s' }}>
                <span style={{ fontSize: 16, fontWeight: 640 }}>{busy === fmt ? 'Export…' : fmt}</span>
                <span style={{ fontSize: 11, color: busy === fmt ? 'rgba(255,255,255,0.85)' : 'var(--fg-3)' }}>{PDF_INFO[fmt]}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

// Page editor — drag to reorder, rotate, delete.
function PdfOrganizeTool() {
  const [file, setFile] = useState(null);
  const [pages, setPages] = useState([]);   // { p, r, del, land }
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState(null);
  const dragI = useRef(null);

  const load = async (f) => {
    setFile(f); setPages([]);
    if (!f) return;
    setLoading(true);
    try { const info = await API.pdfInfo(f); setPages((info.pages || []).map((pg) => ({ p: pg.n, r: 0, del: false, land: pg.landscape }))); }
    catch (e) { toast(e.message || 'PDF konnte nicht gelesen werden', 'error'); setFile(null); }
    finally { setLoading(false); }
  };
  const move = (from, to) => { if (to < 0 || to >= pages.length) return; const a = [...pages]; const [x] = a.splice(from, 1); a.splice(to, 0, x); setPages(a); };
  const rot = (i) => setPages((s) => s.map((pg, j) => j === i ? { ...pg, r: (pg.r + 90) % 360 } : pg));
  const del = (i) => setPages((s) => s.map((pg, j) => j === i ? { ...pg, del: !pg.del } : pg));

  const apply = async () => {
    const spec = pages.filter((pg) => !pg.del).map((pg) => ({ p: pg.p, r: pg.r }));
    if (!spec.length) { toast('Alle Seiten entfernt', 'error'); return; }
    setBusy(true); setProg({ phase: 'upload', ratio: 0 });
    try { pdfDownload(await API.pdfRun('organize', { file }, { pages: JSON.stringify(spec) }, (p) => setProg(p))); toast('Fertig – Download gestartet', 'success'); }
    catch (e) { toast(e.message || 'Fehlgeschlagen', 'error'); }
    finally { setBusy(false); setProg(null); }
  };

  const kept = pages.filter((p) => !p.del).length;
  return (
    <>
      <SectionHeader title="Seiten bearbeiten"/>
      <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: -6, marginBottom: 16, lineHeight: 1.5 }}>
        Seiten per Ziehen umsortieren, drehen (↻) oder löschen. Danach als neue PDF exportieren.
      </div>
      {!file ? (
        <PdfDrop files={[]} onFiles={(a) => load(a[0] || null)}/>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <span style={{ color: 'var(--accent)' }}>{Ic.filePdf(20)}</span>
            <div style={{ fontSize: 13, color: 'var(--fg)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file.name}</div>
            <button onClick={() => { setFile(null); setPages([]); }} style={{ background: 'none', border: '1px solid var(--border-hi)', borderRadius: 9, padding: '6px 12px', fontSize: 12, color: 'var(--fg-2)', cursor: 'pointer', fontFamily: 'inherit' }}>Andere PDF</button>
          </div>
          {loading ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Seiten werden gelesen…</div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 12 }}>
                {pages.map((pg, i) => (
                  <div key={pg.p} draggable onDragStart={() => { dragI.current = i; }} onDragOver={(e) => e.preventDefault()}
                    onDrop={() => { if (dragI.current !== null) move(dragI.current, i); dragI.current = null; }}
                    style={{ position: 'relative', border: '1px solid var(--border-hi)', borderRadius: 12, background: 'var(--surface)', padding: 8, opacity: pg.del ? 0.4 : 1, cursor: 'grab' }}>
                    <div style={{ height: 84, borderRadius: 7, background: 'var(--surface-hi)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--fg-3)', overflow: 'hidden' }}>
                      <div style={{ transform: `rotate(${pg.r}deg)`, transition: 'transform .2s', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
                        {Ic.fileGen(24)}
                        <span style={{ fontSize: 10 }}>{pg.land ? 'quer' : 'hoch'}</span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 }}>
                      <span style={{ fontSize: 11, color: 'var(--fg-2)', fontWeight: 600 }}>S. {pg.p}</span>
                      <div style={{ display: 'flex', gap: 2 }}>
                        <IconBtn size={24} title="Drehen" onClick={() => rot(i)}>{Ic.rotate(13)}</IconBtn>
                        <IconBtn size={24} title={pg.del ? 'Behalten' : 'Löschen'} onClick={() => del(i)}>{pg.del ? Ic.plus(13) : Ic.trash(13)}</IconBtn>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 22 }}>
                <PdfProgress prog={prog} busy={busy}/>
                <button onClick={apply} disabled={busy || !kept}
                  style={{ padding: '11px 22px', borderRadius: 11, border: 'none', background: !busy && kept ? 'var(--accent)' : 'var(--surface-hi)', color: !busy && kept ? '#fff' : 'var(--fg-3)', fontSize: 14, fontWeight: 600, cursor: !busy && kept ? 'pointer' : 'default', fontFamily: 'inherit' }}>
                  {busy ? 'Bitte warten…' : `Exportieren (${kept} Seite${kept === 1 ? '' : 'n'})`}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}

function PdfApp({ onBack, initialTool = null }) {
  // Wide screens: tools on the left, the open tool on the right (first tool open right away).
  // Narrow screens: the card grid, then the tool, back via the breadcrumb.
  const [tool, setTool] = useState(() => initialTool || (window.innerWidth >= 1000 ? PDF_TOOLS[0].id : null));
  const def = PDF_TOOLS.find((t) => t.id === tool);
  const crumbs = def
    ? [{ label: 'Apps', onClick: onBack }, { label: 'PDF-Tools', onClick: () => setTool(null) }, def.label]
    : [{ label: 'Apps', onClick: onBack }, 'PDF-Tools'];
  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
      <AppSideNav title="PDF-Tools" icon={Ic.filePdf(16)} active={tool} onSelect={setTool}
        items={PDF_TOOLS.map((t) => ({ id: t.id, label: t.label, icon: t.icon(16) }))}>
        <div style={{ fontSize: 11.5, color: 'var(--fg-4)', lineHeight: 1.5, padding: '0 10px' }}>Alles läuft direkt auf dem Server, nichts zu installieren.</div>
      </AppSideNav>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <TopBar crumbs={crumbs}/>
        <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 80px' }}>
          {!def ? (
            <>
              <SectionHeader title="PDF-Tools"/>
              <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: -6, marginBottom: 22 }}>Alles läuft direkt auf dem Server, nichts zu installieren.</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 14 }}>
                {PDF_TOOLS.map((t) => (
                  <button key={t.id} onClick={() => setTool(t.id)} className="nyza-pdf-card"
                    style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16, borderRadius: 16, border: '1px solid var(--border)', background: 'var(--surface)', cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>
                    <div style={{ width: 46, height: 46, borderRadius: 13, background: t.grad, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 1px 0 rgba(255,255,255,0.3) inset, 0 8px 18px -8px rgba(0,0,0,0.5)' }}>{t.icon(22)}</div>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--fg)' }}>{t.label}</div>
                      <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 2 }}>{t.desc}</div>
                    </div>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div style={{ maxWidth: 820 }}>
              {/* key: switching tools must start fresh (files, field values) */}
              {def.kind === 'sign' ? <SignPdfTool key={def.id}/>
                : def.kind === 'resize' ? <PdfResizeTool key={def.id}/>
                : def.kind === 'organize' ? <PdfOrganizeTool key={def.id}/>
                : <PdfGenericTool key={def.id} def={def}/>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ───── Textbausteine — reusable snippets for mails/offers ───────────────────
const snippetCopyText = (v) => { if (!v) return; navigator.clipboard?.writeText(String(v)); toast('Kopiert', 'success'); };

function SnippetsApp({ onBack }) {
  const [items, setItems] = useState(null);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [editing, setEditing] = useState(null);
  // shortcut: all snippets load at once and filter in the browser (counts stay right while searching); fine for a few hundred.
  const load = useCallback(() => { API.snippets({}).then((d) => setItems(d.snippets || [])).catch(loadFail(setItems)); }, []);
  useEffect(() => { load(); }, [load]);
  const categories = useMemo(() => {
    const m = {};
    (items || []).forEach((i) => { if (i.category) m[i.category] = (m[i.category] || 0) + 1; });
    return Object.keys(m).sort((a, b) => a.localeCompare(b, 'de')).map((c) => ({ name: c, count: m[c] }));
  }, [items]);
  const needle = q.trim().toLowerCase();
  const shown = (items || []).filter((i) => (!cat || i.category === cat) && (!needle || [i.title, i.body, i.category].some((v) => v && String(v).toLowerCase().includes(needle))));

  const del = async (s) => {
    if (!await confirmDialog({ title: 'Textbaustein löschen?', message: `„${s.title}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteSnippet(s.id); load(); } catch (e) { toast(e.message, 'error'); }
  };

  const catItems = [{ id: '', label: 'Alle', icon: Ic.fileGen(16), count: (items || []).length }, ...categories.map((c) => ({ id: c.name, label: c.name, icon: Ic.bolt(16), count: c.count }))];
  const isPhone = useIsMobile();
  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
      <AppSideNav title="Textbausteine" icon={Ic.fileGen(16)} items={catItems} active={cat} onSelect={setCat}/>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Textbausteine']} {...(isPhone ? {} : { search: q, onSearch: setQ })} right={<Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({})}>Neuer Baustein</Btn>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {items && items.length > 0 && <PhoneSectionBar items={catItems.map((c) => ({ id: c.id, label: c.label, count: c.count }))} active={cat} onSelect={setCat} search={q} onSearch={setQ} placeholder="Bausteine suchen…"/>}
        <div className="nyza-app-tabs nyza-hide-phone" style={{ display: 'flex', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
          {categories.length > 0 && (
            <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Kategorie" style={{ height: 38, padding: '0 12px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg)', fontSize: 13, fontFamily: 'inherit', cursor: 'pointer' }}>
              <option value="">Alle Kategorien</option>
              {categories.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count})</option>)}
            </select>
          )}
        </div>

        {items === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : items.length > 0 && shown.length === 0 ? <EmptyHint icon={Ic.search(40)} title="Keine Treffer" desc="Kein Textbaustein passt zu dieser Suche oder Kategorie."/>
          : items.length === 0 ? <EmptyHint icon={Ic.fileGen(40)} title="Keine Textbausteine" desc="Lege wiederkehrende Formulierungen an — Begrüßung, Zahlungsbedingungen, Verabschiedung — und füge sie beim Mail-Schreiben mit einem Klick ein."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({})}>Neuer Baustein</Btn>}/>
          : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 440px), 1fr))', gap: 8 }}>
              {shown.map((s) => (
                <div key={s.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setEditing(s)} style={{ display: 'flex', alignItems: 'flex-start', gap: 14, padding: '13px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ width: 34, height: 34, borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{Ic.fileGen(15)}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 14, fontWeight: 540 }}>{s.title}</span>
                      {s.category && <span style={{ fontSize: 10.5, fontWeight: 600, padding: '2px 8px', borderRadius: 999, background: 'var(--surface-hi)', color: 'var(--fg-3)' }}>{s.category}</span>}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.body}</div>
                  </div>
                  <IconBtn size={30} title="Kopieren" onClick={(e) => { e.stopPropagation(); snippetCopyText(s.body); }}>{Ic.copy(14)}</IconBtn>
                  <IconBtn size={30} title="Löschen" onClick={(e) => { e.stopPropagation(); del(s); }}>{Ic.trash(14)}</IconBtn>
                </div>
              ))}
            </div>
          )}
      </div>
      </div>
      {editing && <SnippetEditModal snippet={editing} onSaved={() => { setEditing(null); load(); }} onClose={() => setEditing(null)}/>}
    </div>
  );
}

function SnippetEditModal({ snippet, onSaved, onClose }) {
  const [title, setTitle] = useState(snippet.title || '');
  const [category, setCategory] = useState(snippet.category || '');
  const [body, setBody] = useState(snippet.body || '');
  const [busy, setBusy] = useState(false);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const save = async () => {
    if (!title.trim() || !body.trim()) { toast('Titel und Text erforderlich', 'error'); return; }
    setBusy(true);
    const payload = { title: title.trim(), category: category.trim(), body: body.trim() };
    try { if (snippet.id) await API.updateSnippet(snippet.id, payload); else await API.createSnippet(payload); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.fileGen(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{snippet.id ? 'Baustein bearbeiten' : 'Neuer Baustein'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 2, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Titel</span><input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="z. B. Zahlungsbedingungen" placeholder="z. B. Zahlungsbedingungen" style={fld}/></label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kategorie</span><input value={category} onChange={(e) => setCategory(e.target.value)} aria-label="optional" placeholder="optional" style={fld}/></label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Text</span>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={8} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
          </label>
          <div style={{ fontSize: 11, color: 'var(--fg-4)' }}>Platzhalter (beim Einfügen in Rechnungs-/Angebots-Mails automatisch ersetzt): {'{number} {kunde} {betrag} {datum} {faellig} {firma}'}</div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={save} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// Drop-in "insert snippet" button + popover for any textarea. Pass a ref to the
// textarea; insertion happens at the current cursor position (or the end).
function SnippetPicker({ textareaRef, onInsert, fillFn }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState(null);
  const [q, setQ] = useState('');
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    API.snippets().then((d) => setItems(d.snippets || [])).catch(loadFail(setItems));
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', off);
    return () => document.removeEventListener('pointerdown', off);
  }, [open]);

  const insert = (s) => {
    const text = fillFn ? fillFn(s.body) : s.body;
    const el = textareaRef?.current;
    if (el) {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      const next = el.value.slice(0, start) + text + el.value.slice(end);
      onInsert(next);
      requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = start + text.length; });
    } else {
      onInsert((prev) => (prev ? prev + '\n' : '') + text);
    }
    API.useSnippet(s.id).catch(() => {});
    setOpen(false);
  };

  const filtered = (items || []).filter((s) => !q.trim() || (s.title + ' ' + s.body).toLowerCase().includes(q.trim().toLowerCase()));

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-block' }}>
      <IconBtn size={42} title="Textbaustein einfügen" onClick={() => setOpen((o) => !o)} style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>{Ic.fileGen(15)}</IconBtn>
      {open && (
        <div style={{ position: 'absolute', top: '110%', right: 0, zIndex: 50, width: 320, maxHeight: 360, display: 'flex', flexDirection: 'column', borderRadius: 14, border: '1px solid var(--border-hi)', background: 'var(--surface-2)', boxShadow: '0 20px 44px -14px rgba(0,0,0,0.5)', overflow: 'hidden' }}>
          <div style={{ padding: 10, borderBottom: '1px solid var(--border)' }}>
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label="Textbaustein suchen" placeholder="Textbaustein suchen…" style={{ width: '100%', height: 34, padding: '0 10px', borderRadius: 9, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', boxSizing: 'border-box' }}/>
          </div>
          <div style={{ overflowY: 'auto', flex: 1 }}>
            {items === null ? <div style={{ padding: 16, textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>
              : filtered.length === 0 ? <div style={{ padding: 16, fontSize: 12.5, color: 'var(--fg-3)', textAlign: 'center' }}>Keine Bausteine. Lege sie in der App „Textbausteine" an.</div>
              : filtered.map((s) => (
                <button key={s.id} onClick={() => insert(s)} style={{ display: 'block', width: '100%', textAlign: 'left', padding: '9px 12px', background: 'none', border: 'none', borderBottom: '1px solid var(--border)', cursor: 'pointer', fontFamily: 'inherit' }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hi)'; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}>
                  <div style={{ fontSize: 13, fontWeight: 540, color: 'var(--fg)' }}>{s.title}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.body}</div>
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ───── Tasks app — Asana-style sections ─────────────────────────────────────
const REPEAT_LABEL = { daily: 'Täglich', weekly: 'Wöchentlich', monthly: 'Monatlich', yearly: 'Jährlich' };
const TASK_PRIO = {
  0: { label: 'Niedrig', color: 'var(--fg-3)', dot: 'oklch(0.6 0.02 260)' },
  1: { label: 'Normal',  color: 'var(--accent)', dot: 'oklch(0.66 0.18 250)' },
  2: { label: 'Hoch',    color: '#ef4444', dot: '#ef4444' },
};
function taskDayDiff(due) {
  if (!due) return null;
  const d = new Date(due + 'T00:00:00');
  const now = new Date(); now.setHours(0, 0, 0, 0);
  return Math.round((d.getTime() - now.getTime()) / 86400000);
}
// Full due moment (date + optional time). Time defaults to end-of-day so a
// date-only task only goes overdue once the day is actually over.
function taskDueAt(t) {
  if (!t.due_date) return null;
  const time = t.due_time ? (t.due_time.length === 5 ? t.due_time + ':00' : t.due_time) : '23:59:59';
  return new Date(t.due_date + 'T' + time);
}
function taskIsOverdue(t) {
  const at = taskDueAt(t);
  return at ? at.getTime() < Date.now() : false;
}
function fmtDue(t) {
  if (!t.due_date) return null;
  const diff = taskDayDiff(t.due_date);
  const time = t.due_time ? ' · ' + t.due_time.slice(0, 5) : '';
  if (diff === 0) return 'Heute' + time;
  if (diff === 1) return 'Morgen' + time;
  if (diff === -1) return 'Gestern' + time;
  const d = new Date(t.due_date + 'T00:00:00');
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: 'short', year: d.getFullYear() !== new Date().getFullYear() ? '2-digit' : undefined }) + time;
}

function TasksApp({ onBack }) {
  const [tasks, setTasks] = useState(null);
  const [archived, setArchived] = useState(null);
  const [showArchive, setShowArchive] = useState(false);
  const [editing, setEditing] = useState(null); // task object or {} for new
  const [users, setUsers] = useState([]);
  const [filter, setFilter] = useState('all'); // all | mine | <userId>
  const [open, setOpen] = useState({}); // task id → its sub-items are unfolded

  useEffect(() => { API.users().then((d) => setUsers(d.users || [])).catch(() => {}); }, []);
  const load = useCallback(() => {
    const opts = filter === 'mine' ? { mine: 1 } : (filter !== 'all' ? { assignee: filter } : {});
    API.tasks(opts).then((d) => setTasks(d.tasks || [])).catch(loadFail(setTasks));
  }, [filter]);
  const loadArchive = useCallback(() => {
    API.tasksArchived().then((d) => setArchived(d.tasks || [])).catch(loadFail(setArchived));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (showArchive) loadArchive(); }, [showArchive, loadArchive]);

  const complete = async (t) => { try { await API.taskDone(t.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const restore = async (t) => { try { await API.taskRestore(t.id); loadArchive(); load(); } catch (e) { toast(e.message, 'error'); } };
  const del = async (t) => {
    if (!await confirmDialog({ title: 'Aufgabe löschen?', message: `„${t.title}" wird endgültig gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteTask(t.id); load(); if (showArchive) loadArchive(); } catch (e) { toast(e.message, 'error'); }
  };
  const save = async ({ id, ...body }) => {
    try {
      if (id) await API.updateTask(id, body); else await API.newTask(body);
      setEditing(null); load();
    } catch (e) { toast(e.message, 'error'); }
  };
  // Tick one sub-item right in the list (optimistic; reload on failure).
  const tick = async (t, it) => {
    setTasks((ts) => ts.map((x) => x.id === t.id ? { ...x, items: x.items.map((i) => i.id === it.id ? { ...i, done: !it.done } : i) } : x));
    try { await API.tickTaskItem(t.id, it.id, !it.done); } catch (e) { toast(e.message, 'error'); load(); }
  };

  // Bucket active tasks into the Asana-style sections.
  const buckets = { overdue: [], today: [], week: [], later: [], none: [] };
  for (const t of (tasks || [])) {
    const diff = taskDayDiff(t.due_date);
    if (diff === null) buckets.none.push(t);
    else if (diff < 0 || (diff === 0 && taskIsOverdue(t))) buckets.overdue.push(t);
    else if (diff === 0) buckets.today.push(t);
    else if (diff <= 7) buckets.week.push(t);
    else buckets.later.push(t);
  }
  const sections = [
    { id: 'overdue', label: 'Überfällig', color: '#ef4444', items: buckets.overdue },
    { id: 'today',   label: 'Heute fällig', color: 'var(--accent)', items: buckets.today },
    { id: 'week',    label: 'Nächste 7 Tage', color: 'var(--fg-2)', items: buckets.week },
    { id: 'later',   label: 'Später', color: 'var(--fg-2)', items: buckets.later },
    { id: 'none',    label: 'Ohne Fälligkeit', color: 'var(--fg-3)', items: buckets.none },
  ].filter((s) => s.items.length > 0);

  const Row = ({ t, archivedRow }) => {
    const prio = TASK_PRIO[t.priority] || TASK_PRIO[1];
    const overdue = !archivedRow && taskIsOverdue(t);
    const items = t.items || [];
    const doneCount = items.filter((i) => i.done).length;
    const unfolded = !archivedRow && open[t.id];
    return (<div>
      <div className="nyza-listrow" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: archivedRow ? 'default' : 'pointer' }}
        {...(archivedRow ? {} : { role: 'button', tabIndex: 0, onKeyDown: pressKey })}
        onClick={() => !archivedRow && setEditing(t)}>
        {archivedRow ? (
          <div style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--success)', flexShrink: 0 }}>{Ic.check(13)}</div>
        ) : (
          <button onClick={(e) => { e.stopPropagation(); complete(t); }} title="Erledigt"
            style={{ width: 22, height: 22, borderRadius: '50%', border: '2px solid var(--border-hi)', background: 'transparent', cursor: 'pointer', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'transparent', transition: 'all .15s' }}
            onMouseEnter={(e) => { e.currentTarget.style.borderColor = 'var(--accent)'; e.currentTarget.style.color = 'var(--accent)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--border-hi)'; e.currentTarget.style.color = 'transparent'; }}>
            {Ic.check(12)}
          </button>
        )}
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: prio.dot, flexShrink: 0 }} title={'Priorität: ' + prio.label}/>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textDecoration: archivedRow ? 'line-through' : 'none', color: archivedRow ? 'var(--fg-3)' : 'var(--fg)' }}>{t.title}</div>
          {(t.contact_name || t.notes) && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{[t.contact_name, t.notes].filter(Boolean).join(' · ')}</div>}
        </div>
        {t.repeat_rule && <span title={'Wiederholt sich ' + (REPEAT_LABEL[t.repeat_rule] || '').toLowerCase()} style={{ color: 'var(--fg-3)', display: 'inline-flex', flexShrink: 0 }}>{Ic.rotate(13)}</span>}
        {items.length > 0 && (
          <button type="button" aria-expanded={!!unfolded} title={unfolded ? 'Unterpunkte zuklappen' : 'Unterpunkte zeigen'}
            onClick={(e) => { e.stopPropagation(); if (!archivedRow) setOpen((o) => ({ ...o, [t.id]: !o[t.id] })); }}
            style={{ height: 24, padding: '0 9px', borderRadius: 999, border: '1px solid var(--border)', background: doneCount === items.length ? 'color-mix(in oklab, var(--success) 15%, transparent)' : 'var(--surface-hi)', color: 'var(--fg-2)', fontSize: 11.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums', cursor: archivedRow ? 'default' : 'pointer', flexShrink: 0, fontFamily: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {Ic.checkSquare(11)} {doneCount}/{items.length}
          </button>
        )}
        {t.assignee_name && <span title={'Zugewiesen: ' + t.assignee_name} style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--accent-grad)', color: '#fff', fontSize: 10, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{(t.assignee_name || '?').slice(0, 1).toUpperCase()}</span>}
        {t.due_date && (
          <span style={{ fontSize: 12, fontWeight: 500, color: overdue ? '#ef4444' : 'var(--fg-3)', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            {Ic.clock(12)}{fmtDue(t)}
          </span>
        )}
        {archivedRow ? (
          <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
            <IconBtn size={30} title="Wiederherstellen" onClick={(e) => { e.stopPropagation?.(); restore(t); }}>{Ic.rotate(14)}</IconBtn>
            <IconBtn size={30} title="Löschen" onClick={(e) => { e.stopPropagation?.(); del(t); }}>{Ic.trash(14)}</IconBtn>
          </div>
        ) : (
          <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
            { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: () => setEditing(t) },
            { label: 'Erledigt', icon: Ic.check(15), onClick: () => complete(t) },
            { separator: true },
            { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => del(t) },
          ]); }}
            style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
        )}
      </div>
      {unfolded && (
        <div style={{ margin: '4px 0 6px 52px', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {items.map((it) => (
            <label key={it.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '5px 8px', borderRadius: 'var(--r-sm)', cursor: 'pointer', fontSize: 13.5, color: it.done ? 'var(--fg-3)' : 'var(--fg)' }}>
              <input type="checkbox" checked={it.done} onChange={() => tick(t, it)} style={{ width: 16, height: 16, accentColor: 'var(--accent)', marginTop: 1, flexShrink: 0 }}/>
              <span style={{ textDecoration: it.done ? 'line-through' : 'none', whiteSpace: 'pre-wrap', minWidth: 0 }}>{it.text}</span>
            </label>
          ))}
        </div>
      )}
    </div>);
  };

  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Tasks']}
        right={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {!showArchive && users.length > 0 && (
              <select value={filter} onChange={(e) => setFilter(e.target.value)} title="Filter" style={{ height: 32, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 12.5, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                <option value="all">Alle</option>
                <option value="mine">Meine</option>
                {users.map((u) => <option key={u.id} value={String(u.id)}>{u.name || u.email}</option>)}
              </select>
            )}
            <Btn variant="glass" size="sm" icon={Ic.archive(14)} onClick={() => setShowArchive((s) => !s)}>{showArchive ? 'Aktuelle' : 'Archiv'}</Btn>
            <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ priority: 1 })}>Neue Aufgabe</Btn>
          </div>
        }
      />
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {showArchive ? (
          <>
            <SectionHeader title="Archiv" count={archived ? archived.length : null}/>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 16, marginTop: -8 }}>Erledigte Aufgaben werden nach 7 Tagen automatisch gelöscht.</div>
            {archived === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
              : archived.length === 0 ? <EmptyHint icon={Ic.archive(40)} title="Archiv ist leer" desc="Abgehakte Aufgaben landen hier."/>
              : <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>{archived.map((t) => <Row key={t.id} t={t} archivedRow/>)}</div>}
          </>
        ) : tasks === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : tasks.length === 0 ? (
          <EmptyHint icon={Ic.checkSquare(40)} title="Keine Aufgaben" desc="Lege deine erste Aufgabe an und behalte den Überblick."
            actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({ priority: 1 })}>Neue Aufgabe</Btn>}/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 380px), 1fr))', columnGap: 28, alignItems: 'start' }}>
            {sections.map((s) => (
              <div key={s.id} style={{ marginBottom: 28 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.color }}/>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)' }}>{s.label}</span>
                  <span style={{ fontSize: 12, color: 'var(--fg-4)' }}>{s.items.length}</span>
                  <div style={{ flex: 1, height: 1, background: 'var(--border)' }}/>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  {s.items.map((t) => <Row key={t.id} t={t}/>)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {editing && <TaskEditModal task={editing} users={users} onSave={save} onClose={() => setEditing(null)}/>}
    </>
  );
}

function TaskEditModal({ task, users = [], onSave, onClose }) {
  const [title, setTitle] = useState(task.title || '');
  const [notes, setNotes] = useState(task.notes || '');
  const [due, setDue] = useState(task.due_date || '');
  const [time, setTime] = useState(task.due_time ? task.due_time.slice(0, 5) : '');
  const [priority, setPriority] = useState(task.priority ?? 1);
  const [assignee, setAssignee] = useState(task.assignee_id ? String(task.assignee_id) : '');
  const [contactId, setContactId] = useState(task.contact_id ? String(task.contact_id) : '');
  const [contacts, setContacts] = useState([]);
  useEffect(() => { API.contacts().then((d) => setContacts(d.contacts || [])).catch(() => {}); }, []);
  // Sub-items: a task with them is a checklist (what Listen was) or a step with sub-tasks (what Roadmap was).
  const [items, setItems] = useState(() => (task.items || []).map((i) => ({ text: i.text, done: i.done })));
  const [newItem, setNewItem] = useState('');
  const [repeat, setRepeat] = useState(task.repeat_rule || '');
  const addItem = () => { const v = newItem.trim(); if (v) { setItems((a) => [...a, { text: v, done: false }]); setNewItem(''); } };
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!title.trim()) { toast('Titel erforderlich', 'error'); return; }
    setBusy(true);
    const all = newItem.trim() ? [...items, { text: newItem.trim(), done: false }] : items; // a typed but not yet added point counts
    await onSave({ id: task.id, title: title.trim(), notes: notes.trim() || null, due_date: due || null, due_time: due ? (time || null) : null, priority, assignee_id: assignee || null, contact_id: contactId || null, items: all, repeat_rule: repeat || null });
    setBusy(false);
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.checkSquare(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{task.id ? 'Aufgabe bearbeiten' : 'Neue Aufgabe'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 16, maxHeight: 'calc(100dvh - 190px)', overflowY: 'auto' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Titel</span>
            <input value={title} autoFocus onChange={(e) => setTitle(e.target.value)} aria-label="Was ist zu tun?" placeholder="Was ist zu tun?"
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) submit(); }}
              style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notiz</span>
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} aria-label="Details (optional)" placeholder="Details (optional)" rows={3}
              style={{ padding: '10px 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', resize: 'vertical' }}/>
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Unterpunkte{items.length ? ' · ' + items.filter((x) => x.done).length + '/' + items.length : ''}</span>
            {items.map((it, k) => (
              <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input type="checkbox" checked={it.done} aria-label="Erledigt" onChange={(e) => setItems((a) => a.map((x, m) => m === k ? { ...x, done: e.target.checked } : x))} style={{ width: 16, height: 16, accentColor: 'var(--accent)', flexShrink: 0 }}/>
                <input value={it.text} aria-label="Unterpunkt" onChange={(e) => setItems((a) => a.map((x, m) => m === k ? { ...x, text: e.target.value } : x))}
                  style={{ flex: 1, minWidth: 0, height: 34, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', textDecoration: it.done ? 'line-through' : 'none' }}/>
                <IconBtn size={28} title="Unterpunkt entfernen" onClick={() => setItems((a) => a.filter((_, m) => m !== k))}>{Ic.close(13)}</IconBtn>
              </div>
            ))}
            <input value={newItem} onChange={(e) => setNewItem(e.target.value)} aria-label="Unterpunkt hinzufügen" placeholder="+ Unterpunkt (Enter)"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addItem(); } }}
              style={{ height: 34, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'transparent', border: '1px dashed var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)' }}/>
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Fälligkeit</span>
              <input type="date" value={due} onChange={(e) => setDue(e.target.value)}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' }}/>
            </label>
            <label style={{ flex: '1 1 110px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Uhrzeit</span>
              <input type="time" value={time} disabled={!due} onChange={(e) => setTime(e.target.value)}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', opacity: due ? 1 : 0.5 }}/>
            </label>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Priorität</span>
              <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                <option value={0}>Niedrig</option>
                <option value={1}>Normal</option>
                <option value={2}>Hoch</option>
              </select>
            </label>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Wiederholen</span>
              <select value={repeat} onChange={(e) => setRepeat(e.target.value)}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                <option value="">Nie</option>
                {Object.entries(REPEAT_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </label>
          </div>
          {users.length > 0 && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Zugewiesen an</span>
              <select value={assignee} onChange={(e) => setAssignee(e.target.value)}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                <option value="">— niemand —</option>
                {users.map((u) => <option key={u.id} value={String(u.id)}>{u.name || u.email}</option>)}
              </select>
            </label>
          )}
          {contacts.length > 0 && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
              <select value={contactId} onChange={(e) => setContactId(e.target.value)}
                style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                <option value="">— keiner —</option>
                {contacts.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
              </select>
            </label>
          )}
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Kontakte app (CRM) ───────────────────────────────────────────────────
/** Customer page: money, hours, tasks and portals of one contact, before every client call. */
function ContactDetail({ contact: c, onApps, onBack, onEdit }) {
  const [d, setD] = useState(null);
  const [newPortal, setNewPortal] = useState(false);
  const load = () => API.contactOverview(c.id).then(setD).catch((e) => { toast(e.message, 'error'); setD({ documents: [], times: [], tasks: [], portals: [], totals: {} }); });
  useEffect(() => { setD(null); load(); }, [c.id]);
  const go = (detail) => window.dispatchEvent(new CustomEvent('nyza-go', { detail }));
  const t = (d && d.totals) || {};
  const hours = (m) => (Number(m || 0) / 60).toLocaleString('de-AT', { maximumFractionDigits: 1 }) + ' h';
  const dur = (m) => m == null ? 'läuft' : Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ' h';
  const day = (v, utc) => v ? new Date(v.slice(0, 19).replace(' ', 'T') + (utc ? 'Z' : '')).toLocaleDateString('de-AT') : '';
  const STATE = { paid: ['Bezahlt', '#22c55e'], open: ['Offen', 'var(--fg-3)'], overdue: ['Überfällig', '#ef4444'], draft: ['Entwurf', '#a78bfa'] };
  const kpi = (label, value, sub, color) => (
    <div className="nyza-kpi">
      <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--fg-3)' }}>{color && <span style={{ width: 7, height: 7, borderRadius: '50%', background: color }}/>}{label}</span>
      <span style={{ fontSize: 22, fontWeight: 650, fontFamily: 'var(--font-display)', fontVariantNumeric: 'tabular-nums', letterSpacing: -0.4, marginTop: 4 }}>{value}</span>
      <span style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{sub}</span>
    </div>
  );
  const row = { display: 'flex', alignItems: 'center', gap: 12, padding: '11px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', fontSize: 13.5, width: '100%', textAlign: 'left', color: 'var(--fg)', fontFamily: 'inherit' };
  const meta = { fontSize: 12, color: 'var(--fg-3)', whiteSpace: 'nowrap' };
  const section = (title, count, empty, children) => (
    <section style={{ marginTop: 26 }}>
      <SectionHeader title={title} count={count}/>
      {count ? <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>{children}</div> : <div style={{ fontSize: 13, color: 'var(--fg-3)', padding: '2px 2px' }}>{empty}</div>}
    </section>
  );
  const openTasks = d ? d.tasks.filter((x) => !x.done).length : 0;
  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onApps }, { label: 'Kontakte', onClick: onBack }, c.name]}
        right={<Btn variant="glass" size="sm" icon={Ic.fileGen(14)} onClick={onEdit}>Bearbeiten</Btn>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 26, fontWeight: 650, margin: 0, flex: '1 1 auto', minWidth: 0 }}>{c.name}</h1>
          {c.email && <Btn variant="glass" size="sm" icon={Ic.mail(14)} onClick={() => { window.location.href = 'mailto:' + c.email; }}>Mail</Btn>}
          {c.phone && <Btn variant="glass" size="sm" icon={Ic.phone(14)} onClick={() => { window.location.href = 'tel:' + c.phone.replace(/\s+/g, ''); }}>Anrufen</Btn>}
        </div>
        <div style={{ fontSize: 13, color: 'var(--fg-3)', marginTop: 4 }}>{[c.contact_person, c.email, c.phone, c.city].filter(Boolean).join(' · ')}</div>
        {!d ? <div style={{ padding: 40, display: 'flex', justifyContent: 'center', color: 'var(--fg-3)' }}>{Ic.loader(22)}</div> : <>
          <div className="nyza-kpis" style={{ marginTop: 20 }}>
            {kpi('Bezahlt', fmtEUR(t.paid), d.documents.filter((x) => x.state === 'paid').length + ' Rechnungen', '#22c55e')}
            {kpi('Offen', fmtEUR(t.open), t.overdue ? fmtEUR(t.overdue) + ' überfällig' : 'nichts überfällig', t.overdue ? '#ef4444' : 'var(--fg-3)')}
            {kpi('Stunden', hours(t.minutes), hours(t.minutes_unbilled) + ' noch nicht abgerechnet', 'var(--accent)')}
            {kpi('Aufgaben', String(openTasks), 'offen', '#eab308')}
          </div>
          {section('Rechnungen & Angebote', d.documents.length, 'Noch keine Rechnungen oder Angebote.', d.documents.map((x) => {
            const [label, color] = x.type === 'offer' ? ['Angebot', 'var(--fg-3)'] : (STATE[x.state] || STATE.open);
            return (
              <button key={x.id} type="button" className="nyza-listrow" style={{ ...row, cursor: 'pointer' }} onClick={() => go({ name: 'app-accounting', doc: x.id })}>
                <span style={{ fontWeight: 560, minWidth: 90 }}>{x.number || 'Entwurf'}</span>
                <span style={{ ...meta, flex: 1 }}>{day(x.doc_date)}</span>
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(x.gross)}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--fg-2)', minWidth: 88 }}><span style={{ width: 7, height: 7, borderRadius: '50%', background: color }}/>{label}</span>
              </button>
            );
          }))}
          {section('Zeiten', d.times.length, 'Noch keine Zeiten für diesen Kunden.', d.times.map((x) => (
            <div key={x.id} className="nyza-listrow" style={row}>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.task || 'Ohne Beschreibung'}</span>
              <span style={meta}>{[x.user_name, day(x.started_at, true)].filter(Boolean).join(' · ')}</span>
              <span style={{ fontVariantNumeric: 'tabular-nums', minWidth: 64, textAlign: 'right' }}>{dur(x.minutes)}</span>
              <span style={{ ...meta, minWidth: 82, textAlign: 'right' }}>{x.billed ? 'abgerechnet' : 'offen'}</span>
            </div>
          )))}
          {section('Aufgaben', d.tasks.length, 'Keine Aufgaben. Beim Anlegen einer Aufgabe kannst du den Kunden wählen.', d.tasks.map((x) => (
            <button key={x.id} type="button" className="nyza-listrow" style={{ ...row, cursor: 'pointer' }} onClick={() => go({ name: 'app-tasks' })}>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: x.done ? 'line-through' : 'none', color: x.done ? 'var(--fg-3)' : 'var(--fg)' }}>{x.title}</span>
              <span style={meta}>{x.done ? 'erledigt' : x.due_date ? 'fällig ' + day(x.due_date) : ''}</span>
            </button>
          )))}
          {section('Kundenportale', d.portals.length, <span>Kein Portal für diesen Kunden. <button type="button" onClick={() => setNewPortal(true)} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 'inherit' }}>Portal anlegen</button></span>, d.portals.map((x) => (
            <div key={x.id} className="nyza-listrow" style={row}>
              <span style={{ flex: 1, minWidth: 0, fontWeight: 540 }}>{x.name}</span>
              <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => { if (navigator.clipboard) navigator.clipboard.writeText(portalLink(x.token)).then(() => toast('Link kopiert', 'success')).catch(() => {}); }}>Link</Btn>
              <Btn variant="glass" size="sm" icon={Ic.link(13)} onClick={() => window.open(portalLink(x.token), '_blank', 'noopener')}>Öffnen</Btn>
            </div>
          )))}
        </>}
      </div>
      {newPortal && <PortalEditModal portal={{ _new: true, name: c.name, contact_id: c.id }} onSaved={load} onClose={() => setNewPortal(false)}/>}
    </>
  );
}

function ContactsApp({ onBack, initialFilter = 'all' }) {
  const [detail, setDetail] = useState(null);
  const [contacts, setContacts] = useState(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState(initialFilter); // all | customers | portals
  const [editing, setEditing] = useState(null);
  const [importOpen, setImportOpen] = useState(false);

  // All contacts load at once; "Kunden" filters in the browser so both counts stay visible.
  const [all, setAll] = useState(null);
  const load = useCallback(() => {
    API.contacts({ q: search.trim() || undefined })
      .then((d) => setAll(d.contacts || [])).catch(loadFail(setAll));
  }, [search]);
  useEffect(() => { setContacts(all === null ? null : filter === 'customers' ? all.filter((c) => c.is_customer) : all); }, [all, filter]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  const save = async (data) => {
    try {
      if (data.id) await API.updateContact(data.id, data);
      else await API.newContact(data);
      if (detail && data.id === detail.id) setDetail({ ...detail, ...data });
      setEditing(null); load();
    } catch (e) { toast(e.message, 'error'); }
  };
  const del = async (c) => {
    if (!await confirmDialog({ title: 'Kontakt löschen?', message: `„${c.name}" wird endgültig gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteContact(c.id); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const toggleCustomer = async (c) => {
    try { await API.updateContact(c.id, { is_customer: c.is_customer ? 0 : 1 }); load(); }
    catch (e) { toast(e.message, 'error'); }
  };

  const initials = (n) => (n || '?').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const sub = (c) => [c.contact_person, c.email, c.phone].filter(Boolean)[0] || (c.city ? c.city : '');

  const customers = (all || []).filter((c) => c.is_customer).length;
  const isPhone = useIsMobile();
  return (
    <>
      <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
      <AppSideNav title="Kontakte" icon={Ic.users(16)} active={filter} onSelect={setFilter}
        items={[{ id: 'all', label: 'Alle', icon: Ic.users(16), count: all ? all.length : undefined }, { id: 'customers', label: 'Kunden', icon: Ic.star(16), count: all ? customers : undefined }, { id: 'portals', label: 'Kundenportale', icon: Ic.link(16) }]}>
        <button type="button" className="nyza-sidenav-item" onClick={() => setImportOpen(true)}><span className="nyza-sidenav-ic">{Ic.archive(16)}</span><span style={{ flex: 1 }}>Altdaten-Import</span></button>
      </AppSideNav>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      {filter === 'portals' ? <KundenportalApp onBack={onBack} crumbs={[{ label: 'Apps', onClick: onBack }, { label: 'Kontakte', onClick: () => setFilter('all') }, 'Kundenportale']}
        header={<PhoneSectionBar items={[{ id: 'all', label: 'Alle' }, { id: 'customers', label: 'Kunden' }, { id: 'portals', label: 'Kundenportale' }]} active="portals" onSelect={setFilter}/>}/>
      : detail ? <ContactDetail contact={detail} onApps={onBack} onBack={() => setDetail(null)} onEdit={() => setEditing(detail)}/> : <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Kontakte']}
        {...(isPhone ? {} : { search, onSearch: setSearch })}
        right={<div style={{ display: 'flex', gap: 8 }}>
          <Btn variant="glass" size="sm" icon={Ic.archive(14)} className="nyza-app-tabs" aria-label="Altdaten-Import" title="Altdaten-Import" onClick={() => setImportOpen(true)}><span className="nyza-tb-label">Altdaten-Import</span></Btn>
          <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ kind: 'person' })}>Neuer Kontakt</Btn>
        </div>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        <PhoneSectionBar items={[{ id: 'all', label: 'Alle', count: all ? all.length : undefined }, { id: 'customers', label: 'Kunden', count: all ? customers : undefined }, { id: 'portals', label: 'Kundenportale' }]} active={filter} onSelect={setFilter} search={search} onSearch={setSearch} placeholder="Kontakte suchen…"/>
        <div className="nyza-app-tabs nyza-hide-phone" style={{ display: 'inline-flex', gap: 4, padding: 4, marginBottom: 22, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          {[{ id: 'all', label: 'Alle' }, { id: 'customers', label: 'Kunden' }, { id: 'portals', label: 'Kundenportale' }].map((t) => {
            const on = filter === t.id;
            return (
              <button key={t.id} onClick={() => setFilter(t.id)} style={{
                height: 34, padding: '0 18px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 540,
                background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)',
                boxShadow: on ? '0 4px 12px -4px var(--accent-glow)' : 'none', transition: 'all .18s',
              }}>{t.label}</button>
            );
          })}
        </div>

        {contacts === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : contacts.length === 0 ? (
          <EmptyHint icon={Ic.users(40)} title={search ? 'Nichts gefunden' : 'Noch keine Kontakte'}
            desc={search ? 'Keine Kontakte zu deiner Suche.' : 'Lege Kontakte an und markiere sie bei Bedarf als Kunde.'}
            actions={!search && <Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({ kind: 'person' })}>Neuer Kontakt</Btn>}/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 420px), 1fr))', gap: 8 }}>
            {contacts.map((c) => (
              <div key={c.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setDetail(c)}
                style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                <div style={{ width: 40, height: 40, borderRadius: c.kind === 'company' ? 'var(--r-sm)' : '50%', flexShrink: 0, background: c.is_customer ? 'var(--accent-grad)' : 'var(--surface-hi)', color: c.is_customer ? '#fff' : 'var(--fg-2)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 600, border: c.is_customer ? 'none' : '1px solid var(--border)' }}>
                  {c.kind === 'company' ? Ic.folder(18) : initials(c.name)}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.name}</span>
                    {!!c.is_customer && <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '2px 7px', borderRadius: 999, background: 'color-mix(in oklab, var(--accent) 18%, transparent)', color: 'var(--accent)', textTransform: 'uppercase', flexShrink: 0 }}>Kunde</span>}
                  </div>
                  {sub(c) && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{sub(c)}</div>}
                </div>
                <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label={'Mehr zu ' + c.name} className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                  { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: () => setEditing(c) },
                  { label: c.is_customer ? 'Kundenstatus entfernen' : 'Als Kunde markieren', icon: Ic.star(15), onClick: () => toggleCustomer(c) },
                  { separator: true },
                  { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => del(c) },
                ]); }}
                  style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      </>}
      </div>
      </div>
      {editing && <ContactEditModal contact={editing} onSave={save} onClose={() => setEditing(null)}/>}
      {importOpen && <ContactImportModal onClose={() => setImportOpen(false)} onDone={load}/>}
    </>
  );
}

function ContactImportModal({ onClose, onDone }) {
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState('');       // 'preview' | 'commit' | 'wipe' | ''
  const [result, setResult] = useState(null);
  const inputRef = useRef(null);

  const pick = (f) => { if (!f) return; setFile(f); setPreview(null); setResult(null); };

  const loadPreview = async () => {
    if (!file || busy) return;
    setBusy('preview');
    try { setPreview(await API.contactsImportPreview(file)); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const commit = async () => {
    if (!file || !preview || busy) return;
    if (!await confirmDialog({
      title: 'Kontakte importieren?',
      message: `${preview.new} neue Kontakt(e) werden angelegt und als Kunde markiert. Bereits vorhandene Namen werden übersprungen.`,
      confirmLabel: 'Importieren', danger: true,
    })) return;
    setBusy('commit');
    try { setResult(await API.contactsImportCommit(file)); toast('Import abgeschlossen', 'success'); onDone(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const wipe = async () => {
    if (busy) return;
    if (!await confirmDialog({
      title: 'ALLE Kontakte löschen?',
      message: 'Das löscht wirklich jeden Kontakt unwiderruflich — nicht nur importierte. Nutze das nur für einen sauberen Neustart vor einem Re-Import.',
      confirmLabel: 'Endgültig löschen', danger: true,
    })) return;
    setBusy('wipe');
    try { const d = await API.contactsImportWipe(); toast(`${d.deleted} Kontakt(e) gelöscht`, 'success'); setPreview(null); setResult(null); onDone(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const Stat = ({ label, value }) => (
    <div style={{ padding: '10px 12px', borderRadius: 12, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
      <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontSize: 15, fontWeight: 600, marginTop: 2 }}>{value}</div>
    </div>
  );

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.archive(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Altdaten-Import · Kontakte</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>

        <div style={{ padding: '16px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <div style={{ fontSize: 12.5, color: 'var(--fg-3)', lineHeight: 1.5 }}>
            CSV-Export deiner Kunden (Organisation/Name, Adresse, USt-ID, E-Mail …). Alle importierten
            Kontakte werden automatisch als <strong>Kunde</strong> markiert. Namen, die schon existieren, werden übersprungen.
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button onClick={() => inputRef.current?.click()} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: 12, border: '1px dashed var(--border-hi)', background: 'var(--surface)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: 'var(--fg-2)', flex: 1, minWidth: 0 }}>
              {Ic.upload(15)}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file ? file.name : 'CSV-Datei wählen…'}</span>
            </button>
            <Btn variant="glass" size="sm" disabled={!file || busy} onClick={loadPreview} icon={busy === 'preview' ? Ic.loader(14) : Ic.eye(14)}>Vorschau</Btn>
          </div>
          <input ref={inputRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={(e) => pick(e.target.files?.[0])}/>

          {preview && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
                <Stat label="Zeilen gesamt" value={preview.count}/>
                <Stat label="Neu" value={preview.new}/>
                <Stat label="Schon vorhanden" value={preview.existing}/>
                <Stat label="Firmen" value={preview.companies}/>
                <Stat label="Personen" value={preview.persons}/>
              </div>
              {!!preview.warnings?.length && (
                <div style={{ padding: '10px 12px', borderRadius: 12, background: 'oklch(0.72 0.18 30 / 0.1)', border: '1px solid oklch(0.72 0.18 30 / 0.3)' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{preview.warnings.length} Hinweis(e)</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 120, overflowY: 'auto' }}>
                    {preview.warnings.map((w, i) => <div key={i} style={{ fontSize: 11.5, color: 'var(--fg-2)' }}>{w}</div>)}
                  </div>
                </div>
              )}
            </>
          )}

          {result && (
            <div style={{ padding: '12px 14px', borderRadius: 12, background: 'oklch(0.7 0.15 165 / 0.12)', border: '1px solid oklch(0.7 0.15 165 / 0.3)', fontSize: 13 }}>
              {result.imported} Kontakt(e) importiert, {result.skipped} übersprungen (bereits vorhanden).
            </div>
          )}
        </div>

        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <Btn variant="danger" size="md" disabled={busy} onClick={wipe} icon={busy === 'wipe' ? Ic.loader(15) : Ic.trash(15)}>Alle Kontakte löschen</Btn>
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn variant="ghost" onClick={onClose}>Schließen</Btn>
            <Btn variant="primary" disabled={!preview || busy} onClick={commit} icon={busy === 'commit' ? Ic.loader(15) : Ic.check(15)}>Jetzt importieren</Btn>
          </div>
        </div>
      </Glass>
    </div>
  );
}

function ContactEditModal({ contact, onSave, onClose }) {
  const [f, setF] = useState({
    kind: contact.kind || 'person', name: contact.name || '', contact_person: contact.contact_person || '',
    email: contact.email || '', phone: contact.phone || '', street: contact.street || '',
    zip: contact.zip || '', city: contact.city || '', country: contact.country || '',
    vat_id: contact.vat_id || '', notes: contact.notes || '', is_customer: !!contact.is_customer,
  });
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const input = (k, ph, type = 'text') => (
    <input type={type} value={f[k]} onChange={(e) => set(k, e.target.value)} placeholder={ph}
      style={{ height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' }}/>
  );
  const submit = async () => {
    if (!f.name.trim()) { toast('Name erforderlich', 'error'); return; }
    setBusy(true);
    await onSave({ id: contact.id, ...f, name: f.name.trim(), is_customer: f.is_customer ? 1 : 0 });
    setBusy(false);
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 520, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.users(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{contact.id ? 'Kontakt bearbeiten' : 'Neuer Kontakt'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 8 }}>
            {[{ id: 'person', label: 'Person' }, { id: 'company', label: 'Firma' }].map((k) => (
              <button key={k.id} onClick={() => set('kind', k.id)} style={{
                flex: 1, height: 36, borderRadius: 'var(--r-sm)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 540,
                border: '1px solid ' + (f.kind === k.id ? 'var(--accent)' : 'var(--border)'),
                background: f.kind === k.id ? 'color-mix(in oklab, var(--accent) 12%, transparent)' : 'transparent',
                color: f.kind === k.id ? 'var(--accent)' : 'var(--fg-2)',
              }}>{k.label}</button>
            ))}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{f.kind === 'company' ? 'Firmenname' : 'Name'}</span>
            {input('name', f.kind === 'company' ? 'Firma GmbH' : 'Max Mustermann')}
          </div>
          {f.kind === 'company' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Ansprechpartner</span>
              {input('contact_person', 'Vor- und Nachname')}
            </div>
          )}
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>E-Mail</span>{input('email', 'mail@beispiel.at', 'email')}</div>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Telefon</span>{input('phone', '+43 …')}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Straße</span>{input('street', 'Straße 1')}</div>
          <div style={{ display: 'flex', gap: 12 }}>
            <div style={{ width: 110, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>PLZ</span>{input('zip', '1010')}</div>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Ort</span>{input('city', 'Wien')}</div>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Land</span>{input('country', 'Österreich')}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>USt-IdNr / UID</span>{input('vat_id', 'ATU…')}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notiz</span>
            <textarea value={f.notes} onChange={(e) => set('notes', e.target.value)} rows={2} aria-label="Notiz (optional)" placeholder="Notiz (optional)"
              style={{ padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', resize: 'vertical' }}/>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
            <input type="checkbox" checked={f.is_customer} onChange={(e) => set('is_customer', e.target.checked)} style={{ width: 16, height: 16, accentColor: 'var(--accent)', cursor: 'pointer' }}/>
            <span style={{ fontSize: 14, color: 'var(--fg-2)' }}>Als Kunde markieren</span>
          </label>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Content app (TikTok/Reels/Shorts Planung) ────────────────────────────
const CONTENT_STATUSES = [
  { id: 'idee', label: 'Idee', color: 'oklch(0.6 0.02 260)' },
  { id: 'script', label: 'Script', color: 'oklch(0.68 0.15 250)' },
  { id: 'filmen', label: 'Filmen', color: 'oklch(0.7 0.17 30)' },
  { id: 'schneiden', label: 'Schneiden', color: 'oklch(0.72 0.16 70)' },
  { id: 'bereit', label: 'Bereit', color: 'oklch(0.72 0.16 200)' },
  { id: 'geplant', label: 'Geplant', color: 'oklch(0.7 0.17 300)' },
  { id: 'veroeffentlicht', label: 'Veröffentlicht', color: 'oklch(0.7 0.16 155)' },
  { id: 'archiv', label: 'Archiv', color: 'oklch(0.55 0.02 260)' },
];
const CONTENT_PLATFORMS = [
  { id: 'tiktok', label: 'TikTok' }, { id: 'instagram', label: 'Instagram' }, { id: 'youtube', label: 'YouTube Shorts' },
  { id: 'facebook', label: 'Facebook' }, { id: 'threads', label: 'Threads' },
];
const CONTENT_STYLES = ['ASMR', 'Story', 'Voiceover', 'Talking Head', 'Cinematic', 'POV', 'Comedy', 'Trend', 'Review', 'Community'];
const CONTENT_DURATIONS = ['10', '15', '20', '30', '60', '90'];
const CONTENT_PRIO = { 0: { label: 'Niedrig', color: 'var(--fg-3)' }, 1: { label: 'Normal', color: 'var(--accent)' }, 2: { label: 'Hoch', color: '#ef4444' } };
const statusMeta = (id) => CONTENT_STATUSES.find((s) => s.id === id) || CONTENT_STATUSES[0];
const platformLabel = (id) => CONTENT_PLATFORMS.find((p) => p.id === id)?.label || id;

function ContentApp({ onBack }) {
  const [accounts, setAccounts] = useState(null);
  const [accountId, setAccountId] = useState('');
  const [view, setView] = useState('table'); // table | kanban
  const [ideas, setIdeas] = useState(null);
  const [categories, setCategories] = useState([]);
  const [hashtags, setHashtags] = useState([]);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const [sort, setSort] = useState({ by: 'status', dir: 'asc' });
  const [editing, setEditing] = useState(null); // idea object, or {} for new
  const [newAccountOpen, setNewAccountOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(null); // 'categories' | 'hashtags' | 'members'
  const dragId = useRef(null);

  useEffect(() => {
    API.contentAccounts().then((d) => {
      setAccounts(d.accounts || []);
      if (!accountId && d.accounts?.[0]) setAccountId(String(d.accounts[0].id));
    }).catch(loadFail(setAccounts));
  }, []);

  const loadIdeas = useCallback(() => {
    if (!accountId) { setIdeas([]); return; }
    const opts = {}; if (statusFilter) opts.status = statusFilter; if (catFilter) opts.category_id = catFilter; if (q.trim()) opts.q = q.trim();
    API.contentIdeas(accountId, opts).then((d) => setIdeas(d.ideas || [])).catch(loadFail(setIdeas));
  }, [accountId, statusFilter, catFilter, q]);
  useEffect(() => { const t = setTimeout(loadIdeas, 150); return () => clearTimeout(t); }, [loadIdeas]);
  useEffect(() => {
    if (!accountId) return;
    API.contentCategories(accountId).then((d) => setCategories(d.categories || [])).catch(loadFail(setCategories));
    API.contentHashtags(accountId).then((d) => setHashtags(d.hashtags || [])).catch(loadFail(setHashtags));
  }, [accountId]);

  const activeAccount = (accounts || []).find((a) => String(a.id) === String(accountId));

  const createAccount = async (name, seed) => {
    try {
      const d = await API.newContentAccount(name, seed);
      const next = [...(accounts || []), d.account];
      setAccounts(next); setAccountId(String(d.account.id)); setNewAccountOpen(false);
      toast('Account angelegt', 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  const quickCreate = async () => {
    try { const d = await API.newContentIdea({ account_id: accountId, title: 'Neue Idee' }); setEditing(d.idea); loadIdeas(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const duplicate = async (idea) => {
    try { await API.duplicateContentIdea(idea.id); toast('Dupliziert', 'success'); loadIdeas(); } catch (e) { toast(e.message, 'error'); }
  };
  const remove = async (idea) => {
    if (!await confirmDialog({ title: 'Idee löschen?', message: `„${idea.title}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteContentIdea(idea.id); toast('Gelöscht', 'success'); loadIdeas(); } catch (e) { toast(e.message, 'error'); }
  };
  const setStatus = async (idea, status) => {
    try { await API.updateContentIdea(idea.id, { status }); loadIdeas(); } catch (e) { toast(e.message, 'error'); }
  };
  const reschedule = async (idea, dateStr) => {
    try { await API.updateContentIdea(idea.id, { scheduled_at: dateStr }); loadIdeas(); } catch (e) { toast(e.message, 'error'); }
  };
  const openIdeaById = async (id) => {
    try { const d = await API.contentIdea(id); setEditing(d.idea); } catch (e) { toast(e.message, 'error'); }
  };

  const sortRows = (rows) => {
    const dir = sort.dir === 'asc' ? 1 : -1;
    const idx = (id) => CONTENT_STATUSES.findIndex((s) => s.id === id);
    return [...rows].sort((a, b) => {
      let r = 0;
      if (sort.by === 'status') r = idx(a.status) - idx(b.status);
      else if (sort.by === 'priority') r = a.priority - b.priority;
      else if (sort.by === 'scheduled_at') r = (a.scheduled_at || '9999').localeCompare(b.scheduled_at || '9999');
      else if (sort.by === 'category') r = (a.category_name || '').localeCompare(b.category_name || '', 'de');
      else r = (a.title || '').localeCompare(b.title || '', 'de');
      return r * dir;
    });
  };
  const rows = ideas ? sortRows(ideas) : [];
  const toggleSort = (by) => setSort((s) => s.by === by ? { by, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { by, dir: 'asc' });
  const sortIcon = (by) => sort.by === by ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '';

  const th = { textAlign: 'left', fontWeight: 500, padding: '8px 10px', cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' };

  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Content']}
        search={q} onSearch={setQ}
        right={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
              <IconBtn active={view === 'table'} onClick={() => setView('table')} size={32} title="Tabelle">{Ic.list(14)}</IconBtn>
              <IconBtn active={view === 'kanban'} onClick={() => setView('kanban')} size={32} title="Board">{Ic.grid(14)}</IconBtn>
              <IconBtn active={view === 'calendar'} onClick={() => setView('calendar')} size={32} title="Kalender">{Ic.calendar(14)}</IconBtn>
              <IconBtn active={view === 'media'} onClick={() => setView('media')} size={32} title="Medienbibliothek">{Ic.images(14)}</IconBtn>
              <IconBtn active={view === 'inspiration'} onClick={() => setView('inspiration')} size={32} title="Inspiration">{Ic.sparkle(14)}</IconBtn>
            </div>
            <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={quickCreate} disabled={!accountId}>Neue Idee</Btn>
          </div>
        }/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '20px 32px 80px' }}>
        {/* Account switcher */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 18, flexWrap: 'wrap' }}>
          {(accounts || []).map((a) => (
            <button key={a.id} onClick={() => setAccountId(String(a.id))} style={{
              height: 34, padding: '0 16px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 540,
              background: String(a.id) === String(accountId) ? 'var(--accent-grad)' : 'var(--surface-hi)',
              color: String(a.id) === String(accountId) ? '#fff' : 'var(--fg-2)',
              boxShadow: String(a.id) === String(accountId) ? '0 4px 12px -4px var(--accent-glow)' : 'none',
              border: '1px solid ' + (String(a.id) === String(accountId) ? 'transparent' : 'var(--border)'),
            }}>{a.name}</button>
          ))}
          <IconBtn size={34} title="Neuer Account" onClick={() => setNewAccountOpen(true)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.plus(15)}</IconBtn>
          {accountId && (
            <>
              <div style={{ width: 1, height: 20, background: 'var(--border)', margin: '0 4px' }}/>
              <IconBtn size={34} title="Kategorien" onClick={() => setManageOpen('categories')} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.folder(14)}</IconBtn>
              <IconBtn size={34} title="Hashtag-Bibliothek" onClick={() => setManageOpen('hashtags')} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>#</IconBtn>
              <IconBtn size={34} title="Teilen / Mitglieder" onClick={() => setManageOpen('members')} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.users(14)}</IconBtn>
            </>
          )}
        </div>

        {!accountId ? (
          <EmptyHint icon={Ic.camera(40)} title="Noch kein Content-Account" desc="Lege einen Account an (z. B. für einen Kunden oder eine eigene Marke) und plane Kurzvideos für TikTok, Reels & Shorts."
            actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setNewAccountOpen(true)}>Neuer Account</Btn>}/>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ height: 34, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 12.5, color: 'var(--fg)', cursor: 'pointer', fontFamily: 'inherit' }}>
                <option value="">Alle Status</option>
                {CONTENT_STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
              <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} style={{ height: 34, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 12.5, color: 'var(--fg)', cursor: 'pointer', fontFamily: 'inherit' }}>
                <option value="">Alle Kategorien</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{rows.length} Idee{rows.length === 1 ? '' : 'n'}</span>
            </div>

            {view === 'media' ? (
              <ContentMediaView accountId={accountId} onOpenIdea={openIdeaById}/>
            ) : view === 'inspiration' ? (
              <ContentInspirationView accountId={accountId}/>
            ) : ideas === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
              : view === 'calendar' ? (
                <ContentCalendarView ideas={rows} onOpenIdea={setEditing} onReschedule={reschedule}/>
              )
              : rows.length === 0 ? <EmptyHint icon={Ic.camera(40)} title="Keine Ideen" desc="Leg deine erste Content-Idee an."
                  actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={quickCreate}>Neue Idee</Btn>}/>
              : view === 'table' ? (
                <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--r-lg)' }}>
                  <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse', minWidth: 960 }}>
                    <thead>
                      <tr style={{ background: 'var(--surface)', color: 'var(--fg-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.3 }}>
                        <th style={th} onClick={() => toggleSort('title')}>Titel{sortIcon('title')}</th>
                        <th style={th} onClick={() => toggleSort('category')}>Kategorie{sortIcon('category')}</th>
                        <th style={th} onClick={() => toggleSort('status')}>Status{sortIcon('status')}</th>
                        <th style={th}>Plattform</th>
                        <th style={th} onClick={() => toggleSort('priority')}>Priorität{sortIcon('priority')}</th>
                        <th style={th}>Typ</th>
                        <th style={th}>Aufnahme</th>
                        <th style={th}>Hashtags</th>
                        <th style={th} onClick={() => toggleSort('scheduled_at')}>Geplant für{sortIcon('scheduled_at')}</th>
                        <th style={th}>Notizen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((idea) => {
                        const sm = statusMeta(idea.status);
                        return (
                          <tr key={idea.id} onClick={() => setEditing(idea)} className="nyza-listrow"
                            onContextMenu={(e) => { e.preventDefault(); openContextMenu(e.clientX, e.clientY, [
                              { label: 'Öffnen', icon: Ic.fileGen(15), onClick: () => setEditing(idea) },
                              { label: 'Duplizieren', icon: Ic.copy(15), onClick: () => duplicate(idea) },
                              { separator: true },
                              { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => remove(idea) },
                            ]); }}
                            style={{ borderTop: '1px solid var(--border)', cursor: 'pointer' }}>
                            <td style={{ padding: '9px 10px', fontWeight: 540, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{idea.title}{idea.file_count > 0 && <span style={{ marginLeft: 6, color: 'var(--fg-4)' }}>{Ic.camera(11)}</span>}</td>
                            <td style={{ padding: '9px 10px', color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>{idea.category_name || '—'}</td>
                            <td style={{ padding: '9px 10px' }} onClick={(e) => e.stopPropagation()}>
                              <select value={idea.status} onChange={(e) => setStatus(idea, e.target.value)} style={{ fontSize: 11.5, fontWeight: 700, padding: '3px 8px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', background: 'color-mix(in oklab, ' + sm.color + ' 20%, transparent)', color: sm.color }}>
                                {CONTENT_STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                              </select>
                            </td>
                            <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>{(idea.platforms || []).map(platformLabel).join(', ') || '—'}</td>
                            <td style={{ padding: '9px 10px', color: CONTENT_PRIO[idea.priority]?.color }}>{CONTENT_PRIO[idea.priority]?.label}</td>
                            <td style={{ padding: '9px 10px', color: 'var(--fg-2)' }}>{idea.content_type || '—'}</td>
                            <td style={{ padding: '9px 10px', color: 'var(--fg-2)' }}>{idea.capture_device === 'kamera' ? 'Kamera' : idea.capture_device === 'handy' ? 'Handy' : '—'}</td>
                            <td style={{ padding: '9px 10px', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg-3)' }}>{idea.hashtags || '—'}</td>
                            <td style={{ padding: '9px 10px', whiteSpace: 'nowrap' }}>{idea.scheduled_at ? fmtDateShort(idea.scheduled_at) : '—'}</td>
                            <td style={{ padding: '9px 10px', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--fg-3)' }}>{idea.notes || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 12, overflowX: 'auto', paddingBottom: 12 }}>
                  {CONTENT_STATUSES.map((s) => (
                    <div key={s.id} onDragOver={(e) => e.preventDefault()}
                      onDrop={() => { if (dragId.current) { setStatus({ id: dragId.current }, s.id); dragId.current = null; } }}
                      style={{ width: 250, flexShrink: 0, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r-lg)', padding: 10, minHeight: 200 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, padding: '2px 4px' }}>
                        <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.color, flexShrink: 0 }}/>
                        <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg-2)' }}>{s.label}</span>
                        <span style={{ fontSize: 11, color: 'var(--fg-4)', marginLeft: 'auto' }}>{rows.filter((r) => r.status === s.id).length}</span>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {rows.filter((r) => r.status === s.id).map((idea) => (
                          <div key={idea.id} draggable onDragStart={() => { dragId.current = idea.id; }} onClick={() => setEditing(idea)}
                            style={{ padding: '10px 12px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', cursor: 'grab', fontSize: 12.5 }}>
                            <div style={{ fontWeight: 540, marginBottom: 4 }}>{idea.title}</div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              {idea.category_name && <span style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>{idea.category_name}</span>}
                              {(idea.platforms || []).map((p) => <span key={p} style={{ fontSize: 9.5, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: 'var(--surface)', color: 'var(--fg-3)' }}>{platformLabel(p)}</span>)}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
          </>
        )}
      </div>

      {editing && (
        <ContentIdeaModal idea={editing} accountId={accountId} categories={categories} hashtags={hashtags}
          onClose={() => setEditing(null)} onChanged={loadIdeas} onDuplicate={duplicate} onDelete={remove}
          onCategoriesChanged={() => API.contentCategories(accountId).then((d) => setCategories(d.categories || []))}/>
      )}
      {newAccountOpen && <ContentAccountModal onCreate={createAccount} onClose={() => setNewAccountOpen(false)}/>}
      {manageOpen === 'categories' && (
        <ContentCategoriesModal accountId={accountId} categories={categories} onClose={() => setManageOpen(null)}
          onChanged={() => API.contentCategories(accountId).then((d) => setCategories(d.categories || []))}/>
      )}
      {manageOpen === 'hashtags' && (
        <ContentHashtagsModal accountId={accountId} hashtags={hashtags} onClose={() => setManageOpen(null)}
          onChanged={() => API.contentHashtags(accountId).then((d) => setHashtags(d.hashtags || []))}/>
      )}
      {manageOpen === 'members' && <ContentMembersModal accountId={accountId} accountName={activeAccount?.name} onClose={() => setManageOpen(null)}/>}
    </>
  );
}

function ContentAccountModal({ onCreate, onClose }) {
  const [name, setName] = useState('');
  const [seed, setSeed] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) { toast('Name erforderlich', 'error'); return; }
    setBusy(true);
    try { await onCreate(name.trim(), seed); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 24 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.camera(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>Neuer Content-Account</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-label="z. B. Arcade Room" placeholder="z. B. Arcade Room" onKeyDown={(e) => e.key === 'Enter' && submit()}
          style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box', marginBottom: 12 }}/>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', marginBottom: 18 }}>
          <input type="checkbox" checked={seed} onChange={(e) => setSeed(e.target.checked)} style={{ width: 16, height: 16, marginTop: 2, accentColor: 'var(--accent)', cursor: 'pointer' }}/>
          <span style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.4 }}>Mit 50 Beispiel-Content-Ideen starten (Arcade-/Retro-Room-Vorlage, 8 Kategorien) — guter Startpunkt zum Ausprobieren, danach frei anpassbar.</span>
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Anlegen</Btn>
        </div>
      </Glass>
    </div>
  );
}

function ContentCategoriesModal({ accountId, categories, onClose, onChanged }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try { await API.newContentCategory(accountId, name.trim()); setName(''); onChanged(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const del = async (c) => {
    if (!await confirmDialog({ title: 'Kategorie löschen?', message: `„${c.name}" wird entfernt (Ideen bleiben, ohne Kategorie).`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteContentCategory(c.id); onChanged(); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '80vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Kategorien</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '16px 24px', display: 'flex', gap: 8 }}>
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Neue Kategorie" placeholder="Neue Kategorie" onKeyDown={(e) => e.key === 'Enter' && add()}
            style={{ flex: 1, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit' }}/>
          <Btn variant="primary" size="sm" disabled={busy} onClick={add} icon={Ic.plus(13)}>Add</Btn>
        </div>
        <div style={{ padding: '0 24px 20px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {categories.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Keine Kategorien.</div> : categories.map((c) => (
            <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
              <span style={{ flex: 1, fontSize: 13 }}>{c.name}</span>
              <IconBtn size={26} title="Löschen" onClick={() => del(c)}>{Ic.trash(13)}</IconBtn>
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}

function ContentHashtagsModal({ accountId, hashtags, onClose, onChanged }) {
  const [tag, setTag] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!tag.trim()) return;
    setBusy(true);
    try { await API.newContentHashtag(accountId, tag.trim()); setTag(''); onChanged(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const del = async (h) => { try { await API.deleteContentHashtag(h.id); onChanged(); } catch (e) { toast(e.message, 'error'); } };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '80vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Hashtag-Bibliothek</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '16px 24px', display: 'flex', gap: 8 }}>
          <input value={tag} onChange={(e) => setTag(e.target.value)} aria-label="z. B. arcaderoom" placeholder="z. B. arcaderoom" onKeyDown={(e) => e.key === 'Enter' && add()}
            style={{ flex: 1, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit' }}/>
          <Btn variant="primary" size="sm" disabled={busy} onClick={add} icon={Ic.plus(13)}>Add</Btn>
        </div>
        <div style={{ padding: '0 24px 20px', overflowY: 'auto', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {hashtags.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Noch keine Hashtags gespeichert.</div> : hashtags.map((h) => (
            <span key={h.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 6px 5px 12px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 12.5 }}>
              #{h.tag}
              <span onClick={() => del(h)} style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex', padding: 3 }}>{Ic.close(11)}</span>
            </span>
          ))}
        </div>
      </Glass>
    </div>
  );
}

function ContentMembersModal({ accountId, accountName, onClose }) {
  const [members, setMembers] = useState(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => API.contentMembers(accountId).then((d) => setMembers(d.members || [])).catch(loadFail(setMembers));
  useEffect(() => { load(); }, [accountId]);
  const add = async () => {
    if (!email.trim()) return;
    setBusy(true);
    try { await API.addContentMember(accountId, email.trim()); setEmail(''); toast('Hinzugefügt', 'success'); load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async (m) => {
    if (!await confirmDialog({ title: 'Entfernen?', message: `„${m.name}" verliert den Zugriff auf „${accountName}".`, confirmLabel: 'Entfernen', danger: true })) return;
    try { await API.removeContentMember(accountId, m.user_id); load(); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '80vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>„{accountName}" teilen</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '16px 24px 8px' }}>
          <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 10 }}>Andere Nyza-Cloud-Nutzer per E-Mail einladen — sie sehen dann diesen Account mit allen Ideen, Kategorien und Dateien.</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input value={email} onChange={(e) => setEmail(e.target.value)} aria-label="mail@beispiel.at" placeholder="mail@beispiel.at" onKeyDown={(e) => e.key === 'Enter' && add()}
              style={{ flex: 1, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit' }}/>
            <Btn variant="primary" size="sm" disabled={busy} onClick={add} icon={Ic.plus(13)}>Einladen</Btn>
          </div>
        </div>
        <div style={{ padding: '12px 24px 20px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {members === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div> : members.map((m) => (
            <div key={m.user_id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
              <div style={{ width: 30, height: 30, borderRadius: '50%', background: 'var(--surface-hi)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11.5, fontWeight: 600, flexShrink: 0 }}>{(m.name || '?')[0]?.toUpperCase()}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.name}{m.is_owner && <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--fg-3)', fontWeight: 400 }}>Ersteller</span>}</div>
                <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>{m.email}</div>
              </div>
              {!m.is_owner && <IconBtn size={26} title="Entfernen" onClick={() => remove(m)}>{Ic.close(13)}</IconBtn>}
            </div>
          ))}
        </div>
      </Glass>
    </div>
  );
}

function ContentIdeaModal({ idea, accountId, categories, hashtags, onClose, onChanged, onDuplicate, onDelete, onCategoriesChanged }) {
  const [full, setFull] = useState(null);
  const [f, setF] = useState(null);
  const [busy, setBusy] = useState(false);
  const [newCat, setNewCat] = useState('');
  const fileRef = useRef(null);
  const [uploading, setUploading] = useState(false);

  const load = useCallback(() => {
    if (!idea.id) { setFull(idea); setF(shapeForm(idea)); return; }
    API.contentIdea(idea.id).then((d) => { setFull(d.idea); setF(shapeForm(d.idea)); }).catch((e) => toast(e.message, 'error'));
  }, [idea.id]);
  useEffect(() => { load(); }, [load]);

  function shapeForm(i) {
    return {
      title: i.title || '', description: i.description || '', category_id: i.category_id ? String(i.category_id) : '',
      status: i.status || 'idee', platforms: i.platforms || [], priority: i.priority ?? 1, content_type: i.content_type || '',
      capture_device: i.capture_device || '', duration: i.duration || '', hook: i.hook || '', script: i.script || '',
      shotlist: i.shotlist || '', hashtags: i.hashtags || '', music: i.music || '', sound_ideas: i.sound_ideas || '',
      notes: i.notes || '', scheduled_at: i.scheduled_at || '',
    };
  }
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const togglePlatform = (p) => setF((s) => ({ ...s, platforms: s.platforms.includes(p) ? s.platforms.filter((x) => x !== p) : [...s.platforms, p] }));
  const addHashtagFromLib = (tag) => setF((s) => ({ ...s, hashtags: (s.hashtags ? s.hashtags.trim() + ' ' : '') + '#' + tag }));

  const save = async (silent) => {
    if (!f.title.trim()) { toast('Titel erforderlich', 'error'); return; }
    setBusy(true);
    const body = { ...f, title: f.title.trim(), category_id: f.category_id || null, scheduled_at: f.scheduled_at || null };
    try {
      if (full?.id) { await API.updateContentIdea(full.id, body); if (!silent) toast('Gespeichert', 'success'); }
      else { const d = await API.newContentIdea({ account_id: accountId, ...body }); setFull(d.idea); }
      onChanged();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const addCategory = async () => {
    if (!newCat.trim()) return;
    try { const d = await API.newContentCategory(accountId, newCat.trim()); set('category_id', String(d.category.id)); setNewCat(''); onCategoriesChanged(); }
    catch (e) { toast(e.message, 'error'); }
  };

  const onUpload = async (files) => {
    if (!full?.id) { toast('Erst speichern, dann Dateien hochladen', 'error'); return; }
    setUploading(true);
    try {
      for (const file of Array.from(files)) await API.uploadContentFile(full.id, file);
      load();
    } catch (e) { toast(e.message, 'error'); } finally { setUploading(false); }
  };
  const delFile = async (file) => {
    if (!await confirmDialog({ title: 'Datei löschen?', message: `„${file.name}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteContentFile(file.id); load(); } catch (e) { toast(e.message, 'error'); }
  };

  if (!f) return null;
  const fld = { padding: '0 10px', height: 38, borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const ta = { ...fld, height: 'auto', padding: '8px 10px', resize: 'vertical' };
  const lbl = { fontSize: 11.5, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.3, marginBottom: 5, display: 'block' };
  const field = (label, node) => <label style={{ display: 'flex', flexDirection: 'column', gap: 0 }}><span style={lbl}>{label}</span>{node}</label>;

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 820, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <input value={f.title} onChange={(e) => set('title', e.target.value)} aria-label="Titel der Idee" placeholder="Titel der Idee"
            style={{ flex: 1, height: 38, padding: '0 4px', border: 'none', outline: 'none', background: 'none', fontSize: 18, fontWeight: 600, fontFamily: 'var(--font-display)', color: 'var(--fg)' }}/>
          {full?.id && <IconBtn size={32} title="Duplizieren" onClick={() => { onDuplicate(full); onClose(); }}>{Ic.copy(15)}</IconBtn>}
          {full?.id && <IconBtn size={32} title="Löschen" onClick={() => { onDelete(full); onClose(); }}>{Ic.trash(15)}</IconBtn>}
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>

        <div style={{ padding: '18px 22px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Allgemein */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
            {field('Status', <select value={f.status} onChange={(e) => set('status', e.target.value)} style={{ ...fld, cursor: 'pointer' }}>{CONTENT_STATUSES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select>)}
            {field('Priorität', <select value={f.priority} onChange={(e) => set('priority', Number(e.target.value))} style={{ ...fld, cursor: 'pointer' }}>{[0, 1, 2].map((p) => <option key={p} value={p}>{CONTENT_PRIO[p].label}</option>)}</select>)}
            {field('Content-Typ (Stil)', <select value={f.content_type} onChange={(e) => set('content_type', e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">—</option>{CONTENT_STYLES.map((s) => <option key={s} value={s}>{s}</option>)}</select>)}
            {field('Dauer', <select value={f.duration} onChange={(e) => set('duration', e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">—</option>{CONTENT_DURATIONS.map((d) => <option key={d} value={d}>{d}s</option>)}</select>)}
            {field('Aufnahme', <select value={f.capture_device} onChange={(e) => set('capture_device', e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">—</option><option value="handy">Handy</option><option value="kamera">Kamera</option></select>)}
            {field('Geplant für', <input type="date" value={f.scheduled_at} onChange={(e) => set('scheduled_at', e.target.value)} style={fld}/>)}
          </div>

          {field('Kategorie', (
            <div style={{ display: 'flex', gap: 8 }}>
              <select value={f.category_id} onChange={(e) => set('category_id', e.target.value)} style={{ ...fld, flex: 1, cursor: 'pointer' }}>
                <option value="">— keine —</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <input value={newCat} onChange={(e) => setNewCat(e.target.value)} aria-label="+ neue Kategorie" placeholder="+ neue Kategorie" onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addCategory())} style={{ ...fld, width: 150 }}/>
            </div>
          ))}

          {field('Plattform', (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {CONTENT_PLATFORMS.map((p) => {
                const on = f.platforms.includes(p.id);
                return <button key={p.id} type="button" onClick={() => togglePlatform(p.id)} style={{
                  padding: '6px 12px', borderRadius: 999, fontSize: 12.5, fontFamily: 'inherit', cursor: 'pointer',
                  border: '1px solid ' + (on ? 'var(--accent)' : 'var(--border)'),
                  background: on ? 'color-mix(in oklab, var(--accent) 15%, transparent)' : 'var(--surface-hi)',
                  color: on ? 'var(--accent)' : 'var(--fg-2)',
                }}>{p.label}</button>;
              })}
            </div>
          ))}

          {field('Beschreibung', <textarea value={f.description} onChange={(e) => set('description', e.target.value)} rows={2} aria-label="Worum geht's?" placeholder="Worum geht's?" style={ta}/>)}
          {field('Hook (erste 3 Sekunden)', <textarea value={f.hook} onChange={(e) => set('hook', e.target.value)} rows={2} aria-label="Wie startet das Video?" placeholder="Wie startet das Video?" style={ta}/>)}
          {field('Script', <textarea value={f.script} onChange={(e) => set('script', e.target.value)} rows={4} aria-label="Kompletter Sprechertext" placeholder="Kompletter Sprechertext" style={ta}/>)}
          {field('Shotlist', <textarea value={f.shotlist} onChange={(e) => set('shotlist', e.target.value)} rows={3} placeholder={'Shot 1: …\nShot 2: …'} style={ta}/>)}

          {field('Hashtags', (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea value={f.hashtags} onChange={(e) => set('hashtags', e.target.value)} rows={2} aria-label="#tag1 #tag2" placeholder="#tag1 #tag2 …" style={ta}/>
              {hashtags.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {hashtags.map((h) => <span key={h.id} onClick={() => addHashtagFromLib(h.tag)} style={{ cursor: 'pointer', fontSize: 11.5, padding: '3px 9px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg-2)' }}>#{h.tag}</span>)}
                </div>
              )}
            </div>
          ))}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            {field('Musik', <input value={f.music} onChange={(e) => set('music', e.target.value)} aria-label="Songtitel / Sound-Link (optional)" placeholder="Songtitel / Sound-Link (optional)" style={fld}/>)}
            {field('Soundideen', <input value={f.sound_ideas} onChange={(e) => set('sound_ideas', e.target.value)} aria-label="natürliche Sounds, Voiceover, Trend, eigene Musik" placeholder="natürliche Sounds, Voiceover, Trend, eigene Musik" style={fld}/>)}
          </div>
          {field('Notizen', <textarea value={f.notes} onChange={(e) => set('notes', e.target.value)} rows={2} aria-label="Freitext" placeholder="Freitext" style={ta}/>)}

          {/* Dateien */}
          <div>
            <span style={lbl}>Dateien</span>
            <div onClick={() => fileRef.current?.click()} onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files?.length) onUpload(e.dataTransfer.files); }}
              style={{ padding: '16px', borderRadius: 12, border: '1px dashed var(--border-hi)', background: 'var(--surface)', cursor: full?.id ? 'pointer' : 'default', textAlign: 'center', color: 'var(--fg-3)', fontSize: 12.5, opacity: full?.id ? 1 : 0.5 }}>
              {uploading ? <>{Ic.loader(16)} Lädt hoch…</> : full?.id ? 'Videos/Fotos hierher ziehen oder klicken' : 'Erst speichern, dann Dateien hochladen'}
            </div>
            <input ref={fileRef} type="file" multiple accept="video/*,image/*,.raw,.cr2,.nef,.arw" style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.length) onUpload(e.target.files); e.target.value = ''; }}/>
            {!!full?.files?.length && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 10, marginTop: 12 }}>
                {full.files.map((file) => (
                  <div key={file.id} style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface)' }}>
                    {(file.mime || '').startsWith('image/') ? (
                      <img src={API.contentFileUrl(file.id)} alt={file.name} style={{ width: '100%', height: 80, objectFit: 'cover', display: 'block' }}/>
                    ) : (file.mime || '').startsWith('video/') ? (
                      <video src={API.contentFileUrl(file.id)} style={{ width: '100%', height: 80, objectFit: 'cover', display: 'block' }} muted/>
                    ) : (
                      <div style={{ height: 80, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--fg-3)' }}>{Ic.fileGen(24)}</div>
                    )}
                    <div style={{ fontSize: 10, padding: '4px 6px', color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{file.name}</div>
                    <span onClick={() => delFile(file)} title="Löschen" style={{ position: 'absolute', top: 4, right: 4, background: 'rgba(0,0,0,0.55)', color: '#fff', borderRadius: '50%', width: 20, height: 20, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>{Ic.close(11)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Schließen</Btn>
          <Btn variant="primary" disabled={busy} onClick={() => save(false)} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Content: Kalender-Monatsansicht (Drag & Drop) ────────────────────────
const WEEKDAYS_DE = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
function ContentCalendarView({ ideas, onOpenIdea, onReschedule }) {
  const [cursor, setCursor] = useState(() => { const d = new Date(); d.setDate(1); return d; });
  const dragId = useRef(null);

  const byDate = useMemo(() => {
    const m = {};
    for (const i of ideas) { if (i.scheduled_at) (m[i.scheduled_at] = m[i.scheduled_at] || []).push(i); }
    return m;
  }, [ideas]);
  const unplanned = ideas.filter((i) => !i.scheduled_at);

  const year = cursor.getFullYear(), month = cursor.getMonth();
  const first = new Date(year, month, 1);
  const startOffset = (first.getDay() + 6) % 7; // Monday = 0
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < startOffset; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);
  const todayStr = new Date().toISOString().slice(0, 10);
  const dateStr = (d) => `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <IconBtn size={30} title="Vormonat" onClick={() => setCursor(new Date(year, month - 1, 1))} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(14)}</IconBtn>
          <div style={{ fontSize: 14, fontWeight: 600, minWidth: 150, textAlign: 'center' }}>{cursor.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' })}</div>
          <IconBtn size={30} title="Folgemonat" onClick={() => setCursor(new Date(year, month + 1, 1))} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronR(14)}</IconBtn>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 1, background: 'var(--border)', border: '1px solid var(--border)', borderRadius: 'var(--r-lg)', overflow: 'hidden' }}>
          {WEEKDAYS_DE.map((w) => <div key={w} style={{ background: 'var(--surface)', padding: '6px 8px', fontSize: 10.5, fontWeight: 700, color: 'var(--fg-3)', textTransform: 'uppercase' }}>{w}</div>)}
          {cells.map((d, i) => {
            const ds = d ? dateStr(d) : null;
            const dayIdeas = ds ? (byDate[ds] || []) : [];
            return (
              <div key={i} onDragOver={(e) => d && e.preventDefault()}
                onDrop={() => { if (d && dragId.current) { onReschedule({ id: dragId.current }, ds); dragId.current = null; } }}
                style={{ background: 'var(--surface)', minHeight: 92, padding: 6, opacity: d ? 1 : 0.4 }}>
                {d && <div style={{ fontSize: 11, fontWeight: ds === todayStr ? 700 : 500, color: ds === todayStr ? 'var(--accent)' : 'var(--fg-3)', marginBottom: 4 }}>{d}</div>}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {dayIdeas.map((idea) => {
                    const sm = statusMeta(idea.status);
                    return (
                      <div key={idea.id} draggable onDragStart={() => { dragId.current = idea.id; }} onClick={() => onOpenIdea(idea)}
                        title={idea.title}
                        style={{ fontSize: 10.5, padding: '2px 6px', borderRadius: 6, background: 'color-mix(in oklab, ' + sm.color + ' 18%, transparent)', color: sm.color, cursor: 'grab', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {idea.title}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div style={{ width: 220, flexShrink: 0, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r-lg)', padding: 12 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Nicht geplant ({unplanned.length})</div>
        <div onDragOver={(e) => e.preventDefault()} onDrop={() => { if (dragId.current) { onReschedule({ id: dragId.current }, null); dragId.current = null; } }}
          style={{ display: 'flex', flexDirection: 'column', gap: 6, minHeight: 60 }}>
          {unplanned.length === 0 ? <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Alle Ideen sind geplant.</div> : unplanned.map((idea) => (
            <div key={idea.id} draggable onDragStart={() => { dragId.current = idea.id; }} onClick={() => onOpenIdea(idea)}
              style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 11.5, cursor: 'grab' }}>
              {idea.title}
            </div>
          ))}
        </div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-4)', marginTop: 10, lineHeight: 1.4 }}>Idee auf einen Tag ziehen, um sie zu planen. Zurück hierher ziehen, um die Planung aufzuheben.</div>
      </div>
    </div>
  );
}

// ───── Content: Medienbibliothek ─────────────────────────────────────────────
function ContentMediaView({ accountId, onOpenIdea }) {
  const [files, setFiles] = useState(null);
  const [type, setType] = useState('');
  useEffect(() => { setFiles(null); API.contentMedia(accountId, type).then((d) => setFiles(d.files || [])).catch(loadFail(setFiles)); }, [accountId, type]);
  const fmtSize = (n) => n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        {[{ id: '', label: 'Alle' }, { id: 'video', label: 'Videos' }, { id: 'image', label: 'Fotos' }, { id: 'other', label: 'Sonstige' }].map((t) => (
          <button key={t.id} onClick={() => setType(t.id)} style={{
            height: 32, padding: '0 14px', borderRadius: 999, border: '1px solid ' + (type === t.id ? 'transparent' : 'var(--border)'), cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540,
            background: type === t.id ? 'var(--accent-grad)' : 'var(--surface-hi)', color: type === t.id ? '#fff' : 'var(--fg-2)',
          }}>{t.label}</button>
        ))}
      </div>
      {files === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        : files.length === 0 ? <EmptyHint icon={Ic.images(40)} title="Keine Dateien" desc="Dateien, die du an Ideen anhängst, erscheinen hier gesammelt."/>
        : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 12 }}>
            {files.map((f) => (
              <div key={f.id} onClick={() => onOpenIdea(f.idea_id)} title={f.name} style={{ cursor: 'pointer', borderRadius: 10, overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface)' }}>
                {(f.mime || '').startsWith('image/') ? (
                  <img src={API.contentFileUrl(f.id)} alt={f.name} style={{ width: '100%', height: 110, objectFit: 'cover', display: 'block' }}/>
                ) : (f.mime || '').startsWith('video/') ? (
                  <video src={API.contentFileUrl(f.id)} style={{ width: '100%', height: 110, objectFit: 'cover', display: 'block' }} muted/>
                ) : (
                  <div style={{ height: 110, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--fg-3)' }}>{Ic.fileGen(28)}</div>
                )}
                <div style={{ padding: '6px 8px' }}>
                  <div style={{ fontSize: 11, fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</div>
                  <div style={{ fontSize: 10, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.idea_title} · {fmtSize(f.size)}</div>
                </div>
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

// ───── Content: Inspiration-Board ────────────────────────────────────────────
function ContentInspirationView({ accountId }) {
  const [items, setItems] = useState(null);
  const [urlInput, setUrlInput] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const fileRef = useRef(null);
  const load = () => API.contentInspiration(accountId).then((d) => setItems(d.items || [])).catch(loadFail(setItems));
  useEffect(() => { load(); }, [accountId]);

  const addLink = async () => {
    if (!urlInput.trim()) return;
    setBusy(true);
    try { await API.addContentInspLink(accountId, urlInput.trim(), note.trim() || undefined); setUrlInput(''); setNote(''); load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const upload = async (files) => {
    setBusy(true);
    try { for (const f of Array.from(files)) await API.uploadContentInspImage(accountId, f); load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const del = async (item) => {
    if (!await confirmDialog({ title: 'Löschen?', message: 'Dieser Inspiration-Eintrag wird entfernt.', confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteContentInsp(item.id); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const hostOf = (u) => { try { return new URL(u).hostname.replace('www.', ''); } catch { return u; } };

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <input value={urlInput} onChange={(e) => setUrlInput(e.target.value)} aria-label="TikTok-/Reels-/YouTube-/Pinterest-Link einfügen" placeholder="TikTok-/Reels-/YouTube-/Pinterest-Link einfügen…" onKeyDown={(e) => e.key === 'Enter' && addLink()}
          style={{ flex: '2 1 260px', height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit' }}/>
        <input value={note} onChange={(e) => setNote(e.target.value)} aria-label="Notiz (optional)" placeholder="Notiz (optional)" onKeyDown={(e) => e.key === 'Enter' && addLink()}
          style={{ flex: '1 1 160px', height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit' }}/>
        <Btn variant="primary" size="sm" disabled={busy} onClick={addLink} icon={Ic.link(13)}>Link speichern</Btn>
      </div>
      <div onClick={() => fileRef.current?.click()} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files?.length) upload(e.dataTransfer.files); }}
        style={{ padding: '14px', borderRadius: 12, border: '1px dashed ' + (over ? 'var(--accent)' : 'var(--border-hi)'), background: over ? 'color-mix(in oklab, var(--accent) 8%, transparent)' : 'var(--surface)', cursor: 'pointer', textAlign: 'center', color: 'var(--fg-3)', fontSize: 12.5, marginBottom: 18 }}>
        Screenshot hierher ziehen oder klicken
      </div>
      <input ref={fileRef} type="file" multiple accept="image/*" style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = ''; }}/>

      {items === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        : items.length === 0 ? <EmptyHint icon={Ic.sparkle(40)} title="Noch keine Inspiration" desc="Sammle Links und Screenshots, die dich zu neuen Videos inspirieren."/>
        : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
            {items.map((item) => (
              <div key={item.id} style={{ position: 'relative', borderRadius: 12, overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface)' }}>
                <span onClick={() => del(item)} title="Löschen" style={{ position: 'absolute', top: 6, right: 6, background: 'rgba(0,0,0,0.55)', color: '#fff', borderRadius: '50%', width: 22, height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', zIndex: 1 }}>{Ic.close(12)}</span>
                {item.kind === 'image' ? (
                  <img src={API.contentInspImageUrl(item.id)} alt={item.file_name} style={{ width: '100%', height: 140, objectFit: 'cover', display: 'block' }}/>
                ) : item.thumb_url ? (
                  <a href={item.url} target="_blank" rel="noreferrer" style={{ display: 'block', position: 'relative', height: 140 }}>
                    <img src={item.thumb_url} alt={item.title || hostOf(item.url)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}/>
                    <span style={{ position: 'absolute', bottom: 6, left: 6, fontSize: 9.5, fontWeight: 700, letterSpacing: 0.3, padding: '2px 7px', borderRadius: 999, background: 'rgba(0,0,0,0.6)', color: '#fff', textTransform: 'uppercase' }}>{hostOf(item.url)}</span>
                  </a>
                ) : (
                  <a href={item.url} target="_blank" rel="noreferrer" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, height: 140, color: 'var(--accent)', textDecoration: 'none', padding: 12, textAlign: 'center' }}>
                    {Ic.link(24)}
                    <span style={{ fontSize: 11.5, fontWeight: 600 }}>{hostOf(item.url)}</span>
                  </a>
                )}
                {(item.title || item.note || item.kind === 'link') && (
                  <div style={{ padding: '8px 10px' }}>
                    {item.title && <div style={{ fontSize: 11.5, fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>{item.title}</div>}
                    {item.author_name && <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 2 }}>@{item.author_name}</div>}
                    <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: item.title ? 4 : 0 }}>
                      {item.note || (!item.title && item.kind === 'link' ? item.url : '')}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
    </div>
  );
}

// ───── Zeiten app (time tracking) ───────────────────────────────────────────
function fmtDur(sec) {
  if (sec == null) return '–';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (h > 0) return h + 'h ' + String(m).padStart(2, '0') + 'm';
  if (m > 0) return m + 'm';
  return (sec % 60) + 's';
}
function fmtClock(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return [h, m, s].map((x) => String(x).padStart(2, '0')).join(':');
}
// Server stores datetimes in UTC (like the rest of the app); append 'Z' so the
// browser converts to local time for display and elapsed math.
function dtParse(s) { return s ? new Date(String(s).replace(' ', 'T') + 'Z') : null; }
function fmtHM(s) { const d = dtParse(s); return d ? d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : ''; }
function localDateKey(s) { const d = dtParse(s); if (!d) return ''; const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function todayKeyLocal() { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function ymdOf(d) { const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function mondayOf(date) { const x = new Date(date); x.setHours(0, 0, 0, 0); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); return x; }
function addDays(date, n) { const x = new Date(date); x.setDate(x.getDate() + n); return x; }
function dayLabel(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const now = new Date(); now.setHours(0, 0, 0, 0);
  const diff = Math.round((d.getTime() - now.getTime()) / 86400000);
  if (diff === 0) return 'Heute';
  if (diff === -1) return 'Gestern';
  return d.toLocaleDateString('de-DE', { weekday: 'long', day: '2-digit', month: 'long', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined });
}

function ZeitenApp({ onBack }) {
  const [entries, setEntries] = useState(null);
  const [running, setRunning] = useState(null);
  const [contacts, setContacts] = useState([]);
  const [now, setNow] = useState(Date.now());
  const [task, setTask] = useState('');
  const [contactId, setContactId] = useState('');
  const [modal, setModal] = useState(null); // {} new | entry edit
  const [invoiceModal, setInvoiceModal] = useState(false);
  const [weekStart, setWeekStart] = useState(() => mondayOf(new Date()));
  const [users, setUsers] = useState([]);
  const [viewUser, setViewUser] = useState(''); // '' = own; else another member's id (read-only)
  const readOnly = viewUser !== '';

  const load = useCallback(() => {
    const from = ymdOf(weekStart), to = ymdOf(addDays(weekStart, 6));
    API.timeEntries({ from, to, user_id: viewUser || undefined }).then((d) => setEntries(d.entries || [])).catch(loadFail(setEntries));
    if (viewUser) { setRunning(null); return; }
    API.timeRunning().then((d) => setRunning(d.entry || null)).catch(() => {});
  }, [weekStart, viewUser]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { API.contacts({}).then((d) => setContacts(d.contacts || [])).catch(() => {}); API.users().then((d) => setUsers(d.users || [])).catch(() => {}); }, []);
  // Tick once a second while a timer runs so the elapsed display stays live.
  useEffect(() => { if (!running) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [running]);

  const start = async () => {
    try { await API.timeStart({ task: task.trim() || null, contact_id: contactId || null }); setTask(''); setContactId(''); load(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const stop = async () => { if (!running) return; try { await API.timeStop(running.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const save = async (data) => {
    try {
      if (data.id) await API.updateTimeEntry(data.id, data);
      else await API.newTimeEntry(data);
      setModal(null); load();
    } catch (e) { toast(e.message, 'error'); }
  };
  const del = async (en) => {
    if (!await confirmDialog({ title: 'Eintrag löschen?', message: 'Dieser Zeiteintrag wird gelöscht.', confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteTimeEntry(en.id); load(); } catch (e) { toast(e.message, 'error'); }
  };

  const liveElapsed = running ? Math.max(0, Math.floor((now - dtParse(running.started_at).getTime()) / 1000)) : 0;

  // Group completed entries by calendar day (newest first) with per-day totals.
  const done = (entries || []).filter((e) => !e.running);
  const groups = [];
  const idx = {};
  for (const e of done) {
    const key = localDateKey(e.started_at);
    if (!(key in idx)) { idx[key] = groups.length; groups.push({ key, total: 0, items: [] }); }
    groups[idx[key]].items.push(e);
    groups[idx[key]].total += e.duration || 0;
  }
  const todayKey = todayKeyLocal();
  const todayTotal = (groups.find((g) => g.key === todayKey)?.total || 0) + (running ? liveElapsed : 0);
  const weekEnd = addDays(weekStart, 6);
  const weekLabel = `${weekStart.toLocaleDateString('de-DE', { day: 'numeric', month: 'long' })} – ${weekEnd.toLocaleDateString('de-DE', { day: 'numeric', month: 'long', year: 'numeric' })}`;
  const weekTotal = groups.reduce((a, g) => a + g.total, 0);

  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Zeiten']}
        right={<div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {users.length > 0 && (
            <select value={viewUser} onChange={(e) => setViewUser(e.target.value)} title="Wessen Zeiten" style={{ height: 32, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 12.5, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
              <option value="">Meine Zeiten</option>
              {users.map((u) => <option key={u.id} value={String(u.id)}>{u.name || u.email}</option>)}
            </select>
          )}
          {!readOnly && <Btn variant="glass" size="sm" icon={Ic.fileGen(14)} onClick={() => setInvoiceModal(true)}>Rechnung</Btn>}
          {!readOnly && <Btn variant="glass" size="sm" icon={Ic.plus(14)} onClick={() => setModal({})}>Manuell</Btn>}
        </div>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {readOnly && <div style={{ maxWidth: 860, marginBottom: 14, padding: '10px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 13, color: 'var(--fg-2)' }}>Ansicht der Zeiten von <strong>{(users.find((u) => String(u.id) === viewUser) || {}).name || 'Mitglied'}</strong> — nur lesen.</div>}
        {/* Live tracker */}
        {!readOnly && <Glass style={{ borderRadius: 'var(--r-lg)', padding: 18, marginBottom: 8 }}>
          {running ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
              <div style={{ fontFamily: 'var(--font-display)', fontSize: 34, fontWeight: 600, letterSpacing: -1, fontVariantNumeric: 'tabular-nums', color: 'var(--accent)', minWidth: 150 }}>{fmtClock(liveElapsed)}</div>
              <div style={{ flex: 1, minWidth: 160 }}>
                <div style={{ fontSize: 14, fontWeight: 540 }}>{running.task || 'Ohne Aufgabe'}</div>
                <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{running.contact_name ? running.contact_name + ' · ' : ''}seit {fmtHM(running.started_at)}</div>
              </div>
              <Btn variant="danger" size="lg" icon={<span style={{ width: 12, height: 12, borderRadius: 3, background: 'currentColor', display: 'inline-block' }}/>} onClick={stop}>Stopp</Btn>
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <input value={task} onChange={(e) => setTask(e.target.value)} aria-label="Woran arbeitest du?" placeholder="Woran arbeitest du?"
                onKeyDown={(e) => { if (e.key === 'Enter') start(); }}
                style={{ flex: 1, minWidth: 180, height: 48, padding: '0 16px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 15, color: 'var(--fg)', fontFamily: 'inherit' }}/>
              <select value={contactId} onChange={(e) => setContactId(e.target.value)}
                style={{ height: 48, padding: '0 12px', borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer', maxWidth: 200 }}>
                <option value="">— Kunde —</option>
                {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <Btn variant="primary" size="lg" icon={<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><path d="M3 1l9 6-9 6z"/></svg>} onClick={start}>Start</Btn>
            </div>
          )}
        </Glass>}
        <div style={{ fontSize: 12, color: 'var(--fg-3)', margin: '0 0 14px' }}>{readOnly ? 'Heute' : 'Heute erfasst'}: <strong style={{ color: 'var(--fg-2)' }}>{fmtDur(todayTotal)}</strong></div>

        {/* Week switcher */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <IconBtn size={34} title="Vorige Woche" onClick={() => setWeekStart((w) => addDays(w, -7))} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(16)}</IconBtn>
            <IconBtn size={34} title="Nächste Woche" onClick={() => setWeekStart((w) => addDays(w, 7))} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronR(16)}</IconBtn>
          </div>
          <div style={{ fontSize: 14, fontWeight: 540, display: 'flex', alignItems: 'center', gap: 8 }}>{Ic.clock(14)}{weekLabel}</div>
          {ymdOf(weekStart) !== ymdOf(mondayOf(new Date())) && (
            <Btn variant="glass" size="sm" onClick={() => setWeekStart(mondayOf(new Date()))}>Heute</Btn>
          )}
          <div style={{ flex: 1 }}/>
          <span style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Woche: <strong style={{ color: 'var(--accent)', fontVariantNumeric: 'tabular-nums' }}>{fmtDur(weekTotal)}</strong></span>
        </div>

        {entries === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : done.length === 0 ? (
          <EmptyHint icon={Ic.clock(40)} title="Keine Zeiten in dieser Woche" desc="Starte den Timer, wechsle die Woche oder trage eine Zeit manuell ein."/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 380px), 1fr))', columnGap: 28, alignItems: 'start' }}>
            {groups.map((g) => (
              <div key={g.key} style={{ marginBottom: 26 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)' }}>{dayLabel(g.key)}</span>
                  <div style={{ flex: 1, height: 1, background: 'var(--border)' }}/>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', fontVariantNumeric: 'tabular-nums' }}>{fmtDur(g.total)}</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
                  {g.items.map((en) => (
                    <div key={en.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => { if (!readOnly) setModal(en); }}
                      style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: readOnly ? 'default' : 'pointer' }}>
                      <div style={{ fontSize: 12, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flexShrink: 0, width: 96 }}>{fmtHM(en.started_at)}–{fmtHM(en.ended_at)}</div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{en.task || 'Ohne Aufgabe'}</div>
                        {(en.contact_name || en.note) && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{[en.contact_name, en.note].filter(Boolean).join(' · ')}</div>}
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{fmtDur(en.duration)}</div>
                      {!readOnly && <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                        { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: () => setModal(en) },
                        { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => del(en) },
                      ]); }}
                        style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {modal && <TimeEntryModal entry={modal} contacts={contacts} onSave={save} onClose={() => setModal(null)}/>}
      {invoiceModal && <TimeInvoiceModal contacts={contacts} onClose={() => setInvoiceModal(false)} onDone={() => { setInvoiceModal(false); load(); }}/>}
    </>
  );
}

function TimeInvoiceModal({ contacts, onClose, onDone }) {
  const [contactId, setContactId] = useState('');
  const [entries, setEntries] = useState(null);
  const [sel, setSel] = useState(() => new Set());
  const [rate, setRate] = useState(80);
  const [taxRate, setTaxRate] = useState(20);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!contactId) { setEntries(null); setSel(new Set()); return; }
    setEntries(null); setSel(new Set());
    API.timeBillable(contactId).then((d) => setEntries(d.entries || [])).catch(loadFail(setEntries));
  }, [contactId]);

  const toggle = (id) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const open = (entries || []).filter((e) => !e.invoice_id);
  const allSel = open.length > 0 && open.every((e) => sel.has(e.id));
  const toggleAll = () => setSel(() => allSel ? new Set() : new Set(open.map((e) => e.id)));

  const selHours = (entries || []).filter((e) => sel.has(e.id)).reduce((a, e) => a + (e.duration || 0) / 3600, 0);
  const net = Math.round(selHours * (Number(rate) || 0) * 100) / 100;
  const gross = Math.round(net * (1 + (Number(taxRate) || 0) / 100) * 100) / 100;

  const create = async () => {
    if (sel.size === 0) { toast('Keine Einträge gewählt', 'error'); return; }
    setBusy(true);
    try {
      const r = await API.invoiceFromTime({ contact_id: Number(contactId), entry_ids: [...sel], hourly_rate: Number(rate) || 0, tax_rate: Number(taxRate) || 0 });
      toast('Rechnung ' + (r.number || '') + ' erstellt', 'success');
      if (r.invoice_id) window.open(API.docPdfUrl(r.invoice_id, false), '_blank', 'noopener');
      onDone();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 640, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.fileGen(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>Rechnung aus Zeiten</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
            <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer', width: '100%' }}>
              <option value="">— Kunde wählen —</option>
              {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>

          {!contactId ? (
            <div style={{ color: 'var(--fg-3)', fontSize: 13, padding: '20px 0', textAlign: 'center' }}>Wähle einen Kunden, um abrechenbare Zeiten zu sehen.</div>
          ) : entries === null ? (
            <div style={{ color: 'var(--fg-3)', padding: 16 }}>{Ic.loader(20)}</div>
          ) : entries.length === 0 ? (
            <div style={{ color: 'var(--fg-3)', fontSize: 13, padding: '20px 0', textAlign: 'center' }}>Keine erfassten Zeiten für diesen Kunden.</div>
          ) : (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--fg-2)', cursor: 'pointer' }}>
                  <input type="checkbox" checked={allSel} onChange={toggleAll} style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}/>
                  Alle offenen wählen
                </label>
                <div style={{ flex: 1 }}/>
                <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{open.length} offen · {entries.length - open.length} verrechnet</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {entries.map((e) => {
                  const billed = !!e.invoice_id;
                  const checked = sel.has(e.id);
                  return (
                    <div key={e.id} onClick={() => !billed && toggle(e.id)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface)', border: '1px solid ' + (checked ? 'var(--accent)' : 'var(--border)'), cursor: billed ? 'default' : 'pointer', opacity: billed ? 0.45 : 1 }}>
                      <input type="checkbox" disabled={billed} checked={checked} onChange={() => toggle(e.id)} onClick={(ev) => ev.stopPropagation()} style={{ width: 16, height: 16, accentColor: 'var(--accent)', flexShrink: 0 }}/>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.task || 'Ohne Aufgabe'}</div>
                        <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 1 }}>{localDateKey(e.started_at) && new Date(dtParse(e.started_at)).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })} · {fmtHM(e.started_at)}–{fmtHM(e.ended_at)}{billed ? ` · ${e.invoice_number || 'verrechnet'}` : ''}</div>
                      </div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{fmtDur(e.duration)}</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        <div style={{ padding: '14px 24px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--fg-2)' }}>Std-Satz €<input type="number" step="0.01" value={rate} onChange={(e) => setRate(e.target.value)} style={{ ...fld, width: 84, textAlign: 'right' }}/></label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--fg-2)' }}>USt
            <select value={taxRate} onChange={(e) => setTaxRate(e.target.value)} style={{ ...fld, width: 70, cursor: 'pointer' }}><option value={20}>20%</option><option value={13}>13%</option><option value={10}>10%</option><option value={0}>0%</option></select>
          </label>
          <div style={{ flex: 1, minWidth: 120, textAlign: 'right', fontSize: 12.5, color: 'var(--fg-3)' }}>
            {selHours.toFixed(2).replace('.', ',')} h · Netto <strong style={{ color: 'var(--fg-2)' }}>{fmtEUR(net)}</strong> · Brutto <strong style={{ color: 'var(--accent)' }}>{fmtEUR(gross)}</strong>
          </div>
          <Btn variant="primary" disabled={busy || sel.size === 0} onClick={create} icon={busy ? Ic.loader(15) : Ic.check(15)}>Rechnung erstellen</Btn>
        </div>
      </Glass>
    </div>
  );
}

function TimeEntryModal({ entry, contacts, onSave, onClose }) {
  const startD = dtParse(entry.started_at);
  const endD = dtParse(entry.ended_at);
  const pad = (n) => String(n).padStart(2, '0');
  const toDate = (d) => d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : new Date().toISOString().slice(0, 10);
  const toTime = (d) => d ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : '';
  const [date, setDate] = useState(toDate(startD));
  const [start, setStart] = useState(toTime(startD) || '09:00');
  const [end, setEnd] = useState(toTime(endD) || '10:00');
  const [task, setTask] = useState(entry.task || '');
  const [contactId, setContactId] = useState(entry.contact_id ? String(entry.contact_id) : '');
  const [note, setNote] = useState(entry.note || '');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!date || !start || !end) { toast('Datum, Start und Ende erforderlich', 'error'); return; }
    if (end <= start) { toast('Ende muss nach dem Start liegen', 'error'); return; }
    setBusy(true);
    await onSave({ id: entry.id, task: task.trim() || null, note: note.trim() || null, contact_id: contactId || null, started_at: new Date(`${date}T${start}`).toISOString(), ended_at: new Date(`${date}T${end}`).toISOString() });
    setBusy(false);
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.clock(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{entry.id ? 'Zeit bearbeiten' : 'Zeit eintragen'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Aufgabe</span>
            <input value={task} autoFocus onChange={(e) => setTask(e.target.value)} aria-label="Woran gearbeitet?" placeholder="Woran gearbeitet?" style={fld}/>
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 140px', display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Tag</span><input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={fld}/></div>
            <div style={{ flex: '1 1 90px', display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Start</span><input type="time" value={start} onChange={(e) => setStart(e.target.value)} style={fld}/></div>
            <div style={{ flex: '1 1 90px', display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Ende</span><input type="time" value={end} onChange={(e) => setEnd(e.target.value)} style={fld}/></div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
            <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
              <option value="">— Kein Kunde —</option>
              {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notiz</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} aria-label="Notiz (optional)" placeholder="Notiz (optional)" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Einstellungen app ────────────────────────────────────────────────────
const LEGAL_FORMS = ['Einzelunternehmen', 'GmbH', 'OG', 'KG', 'AG', 'Sonstige'];

function urlB64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const NOTIF_TYPES = [
  { k: 'calendar', label: 'Kalender-Erinnerungen', desc: 'Kurz bevor ein Termin beginnt' },
  { k: 'task_due', label: 'Aufgaben fällig', desc: 'Wenn eine Aufgabe fällig wird' },
  { k: 'invoices', label: 'Offene Rechnungen', desc: 'Überfällige Rechnungen' },
  { k: 'expenses', label: 'Offene Belege', desc: 'Unbezahlte Ausgaben' },
];

function NotificationsSection() {
  const [perm, setPerm] = useState(() => (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'));
  const [subscribed, setSubscribed] = useState(false);
  const [prefs, setPrefs] = useState(null);
  const [busy, setBusy] = useState(false);
  const supported = typeof Notification !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window;

  useEffect(() => {
    API.getSettings('notifications').then((d) => setPrefs(d.settings || {})).catch(() => setPrefs({}));
    if (supported) navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then((s) => setSubscribed(!!s)).catch(() => {});
  }, []);

  const enable = async () => {
    setBusy(true);
    try {
      const p = await Notification.requestPermission();
      setPerm(p);
      if (p !== 'granted') { toast('Benachrichtigungen nicht erlaubt', 'error'); return; }
      const reg = await navigator.serviceWorker.ready;
      const { public_key } = await API.pushKey();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(public_key) });
      const j = sub.toJSON();
      await API.pushSubscribe({ endpoint: j.endpoint, keys: j.keys });
      setSubscribed(true);
      // sensible defaults on first enable
      if (prefs && Object.keys(prefs).length === 0) { const d = { calendar: true, task_due: true, invoices: true, expenses: false }; setPrefs(d); await API.saveSettings('notifications', d); }
      toast('Benachrichtigungen aktiviert', 'success');
    } catch (e) { toast(e.message || 'Fehlgeschlagen', 'error'); } finally { setBusy(false); }
  };
  const disable = async () => {
    setBusy(true);
    try { const reg = await navigator.serviceWorker.ready; const s = await reg.pushManager.getSubscription(); if (s) { await API.pushUnsubscribe(s.endpoint).catch(() => {}); await s.unsubscribe(); } setSubscribed(false); toast('Deaktiviert', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const togglePref = async (k) => { const next = { ...prefs, [k]: !prefs[k] }; setPrefs(next); try { await API.saveSettings('notifications', next); } catch (e) { toast(e.message, 'error'); } };

  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px' }}>
      {!supported ? (
        <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Dieses Gerät/dieser Browser unterstützt keine Push-Benachrichtigungen. Auf dem iPhone: Seite über „Teilen → Zum Home-Bildschirm" installieren, dann hier aktivieren (iOS 16.4+).</div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: subscribed ? 14 : 0 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 14, fontWeight: 600 }}>Push-Benachrichtigungen</div>
              <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{subscribed ? 'Auf diesem Gerät aktiv' : 'Auf diesem Gerät aktivieren (auch iOS-Homescreen-App)'}</div>
            </div>
            {subscribed
              ? <div style={{ display: 'flex', gap: 8 }}><Btn variant="glass" size="sm" disabled={busy} onClick={() => API.pushTest().then(() => toast('Test gesendet', 'success')).catch((e) => toast(e.message, 'error'))}>Test</Btn><Btn variant="ghost" size="sm" disabled={busy} onClick={disable}>Aus</Btn></div>
              : <Btn variant="primary" size="sm" disabled={busy} icon={busy ? Ic.loader(14) : Ic.bolt(14)} onClick={enable}>Aktivieren</Btn>}
          </div>
          {subscribed && prefs && (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {NOTIF_TYPES.map((t) => <ShareToggleRow key={t.k} icon={Ic.bolt} title={t.label} desc={t.desc} on={!!prefs[t.k]} onToggle={() => togglePref(t.k)}/>)}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CronSection() {
  const [token, setToken] = useState(null);
  useEffect(() => { API.adminCron().then((d) => setToken(d.token || '')).catch(() => setToken('')); }, []);
  const url = location.origin + (BASE || '') + '/api/cron?token=' + (token || 'DEIN_TOKEN');
  const cron = `*/5 * * * * curl -fsS "${url}" >/dev/null 2>&1`;
  const copy = (t) => { navigator.clipboard?.writeText(t); toast('Kopiert', 'success'); };
  const codeBox = (label, value) => (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)', marginBottom: 6 }}>{label}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
        <code style={{ flex: 1, fontSize: 11.5, fontFamily: 'var(--font-mono)', background: 'var(--surface-hi)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px', wordBreak: 'break-all', color: 'var(--fg)' }}>{value}</code>
        <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => copy(value)}>Kopieren</Btn>
      </div>
    </div>
  );
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px' }}>
      <p style={{ fontSize: 12.5, color: 'var(--fg-3)', margin: '0 0 14px' }}>
        Lege diesen Cronjob bei deinem Hosting an (alle 5 Minuten). Er prüft fällige Termine, Aufgaben, Rechnungen und Belege und sendet die Push-Benachrichtigungen.
      </p>
      {token === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div> : (
        <>
          {codeBox('Cronjob (crontab -e)', cron)}
          {codeBox('Nur die URL', url)}
          <div style={{ fontSize: 11.5, color: 'var(--fg-4)', marginTop: 4 }}>Tipp: Eigenen Token in <code>config.php</code> via <code>'cron_token' =&gt; '…'</code> setzen — dann hier sichtbar. Token geheim halten.</div>
        </>
      )}
    </div>
  );
}

function CompaniesAdminSection({ onChanged }) {
  const [list, setList] = useState(null);
  const [name, setName] = useState('');
  const [membersFor, setMembersFor] = useState(null);
  const load = () => API.companies().then((d) => setList(d.companies || [])).catch(loadFail(setList));
  useEffect(() => { load(); }, []);
  const create = async () => { if (!name.trim()) return; try { await API.createCompany(name.trim()); setName(''); load(); onChanged && onChanged(); } catch (e) { toast(e.message, 'error'); } };
  const rename = async (co) => { const n = window.prompt('Firma umbenennen', co.name); if (!n || !n.trim()) return; try { await API.renameCompany(co.id, n.trim()); load(); onChanged && onChanged(); } catch (e) { toast(e.message, 'error'); } };
  const del = async (co) => { if (!await confirmDialog({ title: 'Firma löschen?', message: `„${co.name}" wird gelöscht. Geht nur, wenn keine Buchungen mehr dran hängen.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteCompany(co.id); load(); onChanged && onChanged(); } catch (e) { toast(e.message, 'error'); } };
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', flex: 1 };
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px' }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Neue Firma (z. B. Globify GmbH)" placeholder="Neue Firma (z. B. Globify GmbH)" onKeyDown={(e) => { if (e.key === 'Enter') create(); }} style={fld}/>
        <Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={create}>Anlegen</Btn>
      </div>
      {list === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 }}>
          {list.map((co) => (
            <div key={co.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
              <span style={{ flex: 1, fontSize: 13.5, fontWeight: 540 }}>{co.name}</span>
              <Btn variant="glass" size="sm" icon={Ic.users(13)} onClick={() => setMembersFor(co)}>Mitglieder</Btn>
              <span onClick={() => rename(co)} title="Umbenennen" style={{ cursor: 'pointer', color: 'var(--fg-3)', display: 'inline-flex' }}>{Ic.fileGen(15)}</span>
              <span onClick={() => del(co)} title="Löschen" style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.trash(15)}</span>
            </div>
          ))}
        </div>
      )}
      {membersFor && <CompanyMembersModal company={membersFor} onClose={() => setMembersFor(null)}/>}
    </div>
  );
}

function CompanyMembersModal({ company, onClose }) {
  const [members, setMembers] = useState(null);
  const [users, setUsers] = useState([]);
  const [sel, setSel] = useState('');
  const load = () => API.companyMembers(company.id).then((d) => setMembers(d.members || [])).catch(loadFail(setMembers));
  useEffect(() => { load(); API.users().then((d) => setUsers(d.users || [])).catch(() => {}); }, []);
  const add = async () => { if (!sel) return; try { await API.addCompanyMember(company.id, Number(sel)); setSel(''); load(); } catch (e) { toast(e.message, 'error'); } };
  const rm = async (uid) => { try { await API.removeCompanyMember(company.id, uid); load(); } catch (e) { toast(e.message, 'error'); } };
  const memberIds = new Set((members || []).map((m) => m.user_id));
  const avail = users.filter((u) => !memberIds.has(u.id));
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', flex: 1, cursor: 'pointer' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Mitglieder · {company.name}</h2>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select value={sel} onChange={(e) => setSel(e.target.value)} style={fld}><option value="">Mitglied hinzufügen…</option>{avail.map((u) => <option key={u.id} value={String(u.id)}>{u.name || u.email}</option>)}</select>
            <Btn variant="primary" size="md" disabled={!sel} icon={Ic.plus(14)} onClick={add}>Hinzu</Btn>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {members === null ? <div style={{ color: 'var(--fg-3)', fontSize: 13 }}>{Ic.loader(16)}</div>
              : members.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Noch keine Mitglieder.</div>
              : members.map((m) => (
                  <div key={m.user_id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
                    <span style={{ flex: 1, fontSize: 13 }}>{m.name || m.email}</span>
                    <span onClick={() => rm(m.user_id)} title="Entfernen" style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.close(14)}</span>
                  </div>
                ))}
          </div>
        </div>
      </Glass>
    </div>
  );
}

/**
 * Kontogruppen — the isolation boundary above companies. Each group owns its
 * users AND its companies; members of one group never see another group's
 * tasks, times, contacts, employees or Buchhaltung. Hauptadmin only.
 */
function WorkspacesAdminSection({ onChanged }) {
  const [list, setList] = useState(null);
  const [name, setName] = useState('');
  const load = () => API.workspaces().then((d) => setList(d.workspaces || [])).catch(loadFail(setList));
  useEffect(() => { load(); }, []);
  const create = async () => {
    if (!name.trim()) return;
    try { await API.createWorkspace(name.trim()); setName(''); load(); onChanged && onChanged(); toast('Kontogruppe angelegt', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  };
  const rename = async (w) => {
    const n = window.prompt('Kontogruppe umbenennen', w.name);
    if (!n || !n.trim()) return;
    try { await API.renameWorkspace(w.id, n.trim()); load(); onChanged && onChanged(); } catch (e) { toast(e.message, 'error'); }
  };
  const del = async (w) => {
    if (!await confirmDialog({ title: 'Kontogruppe löschen?', message: `„${w.name}" wird gelöscht. Geht nur, wenn keine Benutzer und Firmen mehr zugewiesen sind.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.deleteWorkspace(w.id); load(); onChanged && onChanged(); } catch (e) { toast(e.message, 'error'); }
  };
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', flex: 1 };
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px' }}>
      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 12, lineHeight: 1.5 }}>
        Eine Kontogruppe kapselt Benutzer <em>und</em> Firmen komplett ab: Aufgaben, Kalender, Zeiten,
        Kontakte, Mitarbeiterlisten und Buchhaltung sind nur innerhalb der eigenen Gruppe sichtbar.
        Die Gruppe eines Benutzers legst du unten in der Benutzerverwaltung fest.
      </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Neue Kontogruppe (z. B. Team Müller)" placeholder="Neue Kontogruppe (z. B. Team Müller)" onKeyDown={(e) => { if (e.key === 'Enter') create(); }} style={fld}/>
        <Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={create}>Anlegen</Btn>
      </div>
      {list === null ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 }}>
          {list.map((w) => (
            <div key={w.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{w.name}</div>
                <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>{w.user_count} {w.user_count === 1 ? 'Benutzer' : 'Benutzer'} · {w.company_count} {w.company_count === 1 ? 'Firma' : 'Firmen'}</div>
              </div>
              <span onClick={() => rename(w)} title="Umbenennen" style={{ cursor: 'pointer', color: 'var(--fg-3)', display: 'inline-flex' }}>{Ic.fileGen(15)}</span>
              <span onClick={() => del(w)} title="Löschen" style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.trash(15)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Green dot = active in the last 10 minutes; otherwise when they were last
// active (any request) and when they last logged in.
function LastSeen({ u }) {
  const ts = (v) => (v ? new Date(String(v).replace(' ', 'T') + 'Z').getTime() : 0); // DB time is UTC, like timeAgo()
  const seen = ts(u.last_seen_at), login = ts(u.last_login_at);
  const last = Math.max(seen, login);
  const lastRaw = seen >= login ? u.last_seen_at : u.last_login_at;
  const online = seen && Date.now() - seen < 10 * 60 * 1000;
  const stale = !last || Date.now() - last > 30 * 24 * 3600 * 1000;
  return (
    <div title={(u.last_seen_at ? 'Zuletzt aktiv: ' + new Date(seen).toLocaleString('de-DE') : 'Noch nie aktiv erfasst') + (u.last_login_at ? '\nLetzter Login: ' + new Date(login).toLocaleString('de-DE') : '')}
      style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: stale ? 'var(--fg-4)' : 'var(--fg-3)', whiteSpace: 'nowrap', flexShrink: 0 }}>
      <span style={{ width: 7, height: 7, borderRadius: 4, background: online ? 'var(--success)' : stale ? 'var(--fg-4)' : 'var(--border-hi)' }}/>
      {online ? 'online' : last ? 'aktiv ' + timeAgo(lastRaw) : 'nie eingeloggt'}
    </div>
  );
}
function groupUsers(users, workspaces) {
  if (workspaces.length < 2) return users.map((u) => ({ u }));
  const name = (id) => (workspaces.find((w) => w.id === id) || {}).name || 'Ohne Gruppe';
  const sorted = [...users].sort((a, b) => name(a.workspace_id).localeCompare(name(b.workspace_id)) || a.id - b.id);
  const out = []; let cur = null;
  sorted.forEach((u) => { const n = name(u.workspace_id); if (n !== cur) { out.push({ head: n }); cur = n; } out.push({ u }); });
  return out;
}

function UserAdminSection({ currentUser }) {
  const [users, setUsers] = useState(null);
  const [editing, setEditing] = useState(null);
  const [workspaces, setWorkspaces] = useState([]);
  const load = () => API.adminUsers().then((d) => setUsers(d.users || [])).catch((e) => { toast(e.message, 'error'); setUsers([]); });
  useEffect(() => { load(); }, []);
  // Only the Hauptadmin may see/assign groups; for everyone else this 403s and
  // the picker simply stays hidden.
  useEffect(() => {
    if (!currentUser?.is_primary) return;
    API.workspaces().then((d) => setWorkspaces(d.workspaces || [])).catch(() => {});
  }, [currentUser?.is_primary]);
  const save = async (data) => {
    try {
      if (data.id) await API.adminUpdateUser(data.id, data);
      else { const r = await API.adminCreateUser(data); if (data.invite) toast(r?.invited ? 'Einladung an ' + data.email + ' verschickt' : 'Konto angelegt, aber die Einladung konnte nicht verschickt werden', r?.invited ? 'success' : 'error'); }
      setEditing(null); load(); if (data.id || !data.invite) toast('Gespeichert', 'success');
    }
    catch (e) { toast(e.message, 'error'); }
  };
  const del = async (u) => {
    if (!await confirmDialog({ title: 'Benutzer löschen?', message: `„${u.name || u.email}" und alle seine Daten werden gelöscht.`, confirmLabel: 'Löschen', danger: true })) return;
    try { await API.adminDeleteUser(u.id); load(); } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
        <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ role: 'user' })}>Benutzer anlegen</Btn>
      </div>
      {users === null ? <div style={{ color: 'var(--fg-3)', padding: 12 }}>{Ic.loader(20)}</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
          {groupUsers(users, workspaces).map(({ head, u }) => head ? (
            <div key={'h' + head} style={{ fontSize: 11, fontWeight: 650, letterSpacing: 0.8, textTransform: 'uppercase', color: 'var(--fg-4)', margin: '10px 4px 0' }}>{head}</div>
          ) : (
            <div key={u.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setEditing(u)} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer', opacity: u.active ? 1 : 0.55 }}>
              <div style={{ width: 34, height: 34, borderRadius: '50%', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 600, flexShrink: 0 }}>{(u.name || u.email || '?').slice(0, 1).toUpperCase()}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.name || u.email}{u.id === currentUser?.id ? ' (du)' : ''}</div>
                <div style={{ fontSize: 11.5, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.email}</div>
              </div>
              <LastSeen u={u}/>
              {u.is_primary && <span title="Kann nicht gelöscht oder herabgestuft werden" style={{ fontSize: 9.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'color-mix(in oklab, #eab308 20%, transparent)', color: '#eab308' }}>HAUPTADMIN</span>}
              {u.role === 'admin' && <span style={{ fontSize: 9.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'color-mix(in oklab, var(--accent) 18%, transparent)', color: 'var(--accent)' }}>ADMIN</span>}
              {!u.active && <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--fg-4)' }}>GESPERRT</span>}
              {u.id !== currentUser?.id && !u.is_primary && <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Löschen" className="task-kebab" title="Löschen" onClick={(e) => { e.stopPropagation(); del(u); }} style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex' }}>{Ic.trash(15)}</span>}
            </div>
          ))}
        </div>
      )}
      {editing && <UserModal u={editing} self={editing.id === currentUser?.id} workspaces={workspaces} onSave={save} onClose={() => setEditing(null)}/>}
    </div>
  );
}

function UserModal({ u, self, workspaces = [], onSave, onClose }) {
  const [name, setName] = useState(u.name || '');
  const [email, setEmail] = useState(u.email || '');
  const [role, setRole] = useState(u.role || 'user');
  const [workspaceId, setWorkspaceId] = useState(u.workspace_id ? String(u.workspace_id) : '');
  const [active, setActive] = useState(u.active != null ? !!u.active : true);
  const [password, setPassword] = useState('');
  const [invite, setInvite] = useState(!u.id); // new accounts: the person sets their own password via mail
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!email.trim()) { toast('E-Mail erforderlich', 'error'); return; }
    if (!u.id && !invite && password.length < 8) { toast('Passwort min. 8 Zeichen', 'error'); return; }
    if (password && password.length < 8) { toast('Passwort min. 8 Zeichen', 'error'); return; }
    setBusy(true);
    const body = { id: u.id, name: name.trim() || null, role, active: active ? 1 : 0 };
    // Only sent when the Hauptadmin actually has the picker (others 403 on it).
    if (workspaces.length > 0 && workspaceId) body.workspace_id = Number(workspaceId);
    if (!u.id) body.email = email.trim();
    if (!u.id && invite) body.invite = true;
    else if (password) body.password = password;
    await onSave(body);
    setBusy(false);
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  const locked = self || u.is_primary;
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{u.id ? 'Benutzer bearbeiten' : 'Neuer Benutzer'}</h2>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Name</span><input value={name} onChange={(e) => setName(e.target.value)} aria-label="Voller Name" placeholder="Voller Name" style={fld}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>E-Mail {u.id && <span style={{ color: 'var(--fg-4)' }}>(nicht änderbar)</span>}</span><input type="email" value={email} disabled={!!u.id} onChange={(e) => setEmail(e.target.value)} aria-label="name@firma.at" placeholder="name@firma.at" style={{ ...fld, opacity: u.id ? 0.6 : 1 }}/></label>
          {!u.id && (
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
              <input type="checkbox" checked={invite} onChange={(e) => setInvite(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
              <span>Einladung per Mail schicken<br/><span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>Die Person bekommt einen Link und legt ihr Passwort selbst fest (7 Tage gültig).</span></span>
            </label>
          )}
          {(u.id || !invite) && <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{u.id ? 'Neues Passwort (optional)' : 'Passwort'}</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Passwort" placeholder={u.id ? 'leer = unverändert' : 'min. 8 Zeichen'} style={fld}/></label>}
          {u.id && !self && (
            <Btn variant="glass" size="sm" icon={Ic.mail(13)} onClick={async () => { try { await API.adminInvite(u.id); toast('Link zum Passwort-Festlegen an ' + u.email + ' geschickt', 'success'); } catch (e) { toast(e.message, 'error'); } }}>Passwort-Link per Mail schicken</Btn>
          )}
          {workspaces.length > 0 && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kontogruppe</span>
              <select value={workspaceId} disabled={u.is_primary} onChange={(e) => setWorkspaceId(e.target.value)}
                style={{ ...fld, cursor: u.is_primary ? 'not-allowed' : 'pointer', opacity: u.is_primary ? 0.6 : 1 }}>
                <option value="">— Gruppe wählen —</option>
                {workspaces.map((w) => <option key={w.id} value={String(w.id)}>{w.name}</option>)}
              </select>
              <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>
                {u.is_primary
                  ? 'Der Hauptadmin sieht alle Gruppen und kann nicht zugewiesen werden.'
                  : 'Der Benutzer sieht ausschließlich Aufgaben, Zeiten, Kontakte und Buchhaltung dieser Gruppe.'}
              </span>
            </label>
          )}
          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Rolle</span>
              <select value={role} onChange={(e) => setRole(e.target.value)} disabled={locked} style={{ ...fld, cursor: locked ? 'not-allowed' : 'pointer', opacity: locked ? 0.6 : 1 }}><option value="user">Benutzer</option><option value="admin">Admin</option></select>
            </label>
            <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, marginTop: 22, cursor: locked ? 'not-allowed' : 'pointer', fontSize: 13.5, opacity: locked ? 0.6 : 1 }}>
              <input type="checkbox" checked={active} disabled={locked} onChange={(e) => setActive(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Aktiv
            </label>
          </div>
          {self && <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Eigene Rolle/Sperre kann nicht geändert werden.</div>}
          {!self && u.is_primary && <div style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Rolle/Sperre des Hauptadmins kann nicht geändert werden.</div>}
        </div>
        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

const TEXT_SUGGESTIONS = {
  offer_intro: 'Sehr geehrte Damen und Herren,\n\nvielen Dank für Ihre Anfrage. Gerne unterbreiten wir Ihnen folgendes Angebot:',
  invoice_intro: 'Sehr geehrte Damen und Herren,\n\nfür die von uns erbrachten Leistungen erlauben wir uns, wie folgt zu berechnen:',
  offer_footer: 'Dieses Angebot ist freibleibend und bis 30 Tage ab Angebotsdatum gültig. Änderungen und Irrtümer vorbehalten.', // payment terms: the offer's own "Zahlung nach Annahme"
  invoice_footer: 'Bitte überweisen Sie den Rechnungsbetrag unter Angabe der Rechnungsnummer innerhalb der angegebenen Zahlungsfrist auf das oben genannte Konto. Bei Fragen stehen wir Ihnen gerne zur Verfügung.',
};


/**
 * Installation-wide brand: the name a WhatsApp/Signal link preview shows, the
 * browser tab title and the PWA manifest. Hauptadmin only — it applies to every
 * Kontogruppe on this domain, not just the current one.
 */
function BrandingSection() {
  const [siteName, setSiteName] = useState('');
  const [shortName, setShortName] = useState('');
  const [desc, setDesc] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [icon, setIcon] = useState(null);
  const [iconBusy, setIconBusy] = useState(false);
  const iconRef = useRef(null);
  const reload = () => API.branding().then((d) => {
    setSiteName(d.is_default ? '' : (d.site_name || ''));
    setShortName(d.short_name || '');
    setDesc(d.description || '');
    setIcon(d.icon || null);
    setLoaded(true);
  }).catch(() => setLoaded(true));
  useEffect(() => { reload(); }, []);

  const pickIcon = async (f) => {
    if (!f) return;
    setIconBusy(true);
    try { await API.uploadAppIcon(f); await reload(); toast('App-Icon gespeichert', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setIconBusy(false); }
  };
  const dropIcon = async () => {
    setIconBusy(true);
    try { await API.deleteAppIcon(); await reload(); toast('Wieder das Standard-Icon', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setIconBusy(false); }
  };
  const save = async () => {
    setBusy(true);
    try {
      await API.saveBranding({ site_name: siteName.trim(), short_name: shortName.trim(), description: desc.trim() });
      toast('Gespeichert — neue Links zeigen sofort den neuen Namen', 'success');
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const f = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '18px 20px' }}>
      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 14, lineHeight: 1.5 }}>
        Dieser Name erscheint in der Vorschau, wenn jemand einen Link von dir in WhatsApp, Signal oder
        einer E-Mail teilt — und im Browser-Tab. Leer lassen für „Nyza Cloud".
      </div>
      {!loaded ? <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(18)}</div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ flex: '2 1 220px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Name</span>
              <input value={siteName} onChange={(e) => setSiteName(e.target.value)} aria-label="Nyza Cloud" placeholder="Nyza Cloud" style={f}/>
            </label>
            <label style={{ flex: '1 1 140px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kurzname (Handy-Icon)</span>
              <input value={shortName} onChange={(e) => setShortName(e.target.value)} aria-label="automatisch" placeholder="automatisch" style={f}/>
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Beschreibung</span>
            <input value={desc} onChange={(e) => setDesc(e.target.value)} aria-label="Kurzer Satz unter dem Namen in der Vorschau" placeholder="Kurzer Satz unter dem Namen in der Vorschau" style={f}/>
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>App-Icon (Startbildschirm am Handy)</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div style={{ width: 60, height: 60, borderRadius: 14, overflow: 'hidden', flexShrink: 0, background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {icon
                  ? <img src={API.appIconUrl(icon.v)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }}/>
                  : <span style={{ color: 'var(--fg-4)', fontSize: 11 }}>Standard</span>}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Btn variant="glass" size="sm" disabled={iconBusy} icon={iconBusy ? Ic.loader(13) : Ic.upload(13)} onClick={() => iconRef.current?.click()}>
                  {icon ? 'Icon ersetzen' : 'Icon hochladen'}
                </Btn>
                {icon && <Btn variant="ghost" size="sm" disabled={iconBusy} onClick={dropIcon}>Entfernen</Btn>}
                <input ref={iconRef} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" style={{ display: 'none' }}
                  onChange={(e) => { pickIcon(e.target.files?.[0]); e.target.value = ''; }}/>
              </div>
            </div>
            <span style={{ fontSize: 11, color: 'var(--fg-4)', lineHeight: 1.5 }}>
              Am besten ein quadratisches <b>PNG mit 512 × 512</b> Pixeln — iPhones zeigen SVG-Icons auf dem
              Startbildschirm nicht an. Wichtiges nicht ganz an den Rand legen, Android schneidet das Icon rund zu.
            </span>
          </div>

          <div style={{ padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
            <div style={{ fontSize: 10.5, color: 'var(--fg-4)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>Vorschau</div>
            <div style={{ fontSize: 13.5, fontWeight: 600 }}>Beispiel-Ordner · {siteName.trim() || 'Nyza Cloud'}</div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>Geteilt über {siteName.trim() || 'Nyza Cloud'}</div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Btn variant="primary" disabled={busy} icon={busy ? Ic.loader(15) : Ic.check(15)} onClick={save}>Speichern</Btn>
          </div>
        </div>
      )}
    </div>
  );
}

function SettingsApp({ user, initialSection, theme, onTheme, onUserChange, onChangePassword }) {
  const [c, setC] = useState(null);
  const [busy, setBusy] = useState(false);
  const isAdmin = user?.role === 'admin';
  const [companies, setCompanies] = useState([]);
  const [profileCompany, setProfileCompany] = useState(() => getCompany());
  const [logoV, setLogoV] = useState(null); // Rechnungs-Logo version, null = none
  const [agbSlug, setAgbSlug] = useState(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const logoRef = useRef(null);

  useEffect(() => {
    API.companies().then((d) => {
      setCompanies(d.companies || []);
      // Never keep an id this account can't actually open — that 404'd on save.
      setProfileCompany(reconcileCompany(d.companies, d.active));
    }).catch(() => {});
  }, []);
  useEffect(() => {
    if (!profileCompany) { setC({}); return; }
    setC(null); setLogoV(null);
    API.companyProfile(profileCompany).then((d) => {
      const p = d.profile || {};
      setLogoV(d.logo_v || null);
      setAgbSlug(d.agb_slug || null);
      // Seed sensible default texts for any of these fields that were never filled in,
      // so the field shows a ready-to-use draft instead of an empty box. Not saved
      // until the user hits "Speichern".
      setC({ ...p, ...Object.fromEntries(Object.entries(TEXT_SUGGESTIONS).filter(([k]) => !p[k]).map(([k, v]) => [k, v])) });
    }).catch(() => setC({}));
  }, [profileCompany]);
  const set = (k, v) => setC((s) => ({ ...s, [k]: v }));
  const accountingMode = (c?.legal_form === 'GmbH' || c?.legal_form === 'AG') ? 'double_entry' : 'single_entry';

  const pickLogo = async (file) => {
    if (!file || !profileCompany) return;
    setLogoBusy(true);
    try { const r = await API.uploadCompanyLogo(profileCompany, file); setLogoV(r.logo_v || String(Date.now())); toast('Rechnungs-Logo gespeichert', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setLogoBusy(false); }
  };
  const removeLogo = async () => {
    setLogoBusy(true);
    try { await API.deleteCompanyLogo(profileCompany); setLogoV(null); }
    catch (e) { toast(e.message, 'error'); } finally { setLogoBusy(false); }
  };

  const save = async () => {
    if (!profileCompany) { toast('Keine Firma gewählt', 'error'); return; }
    setBusy(true);
    try {
      const r = await API.saveCompanyProfile(profileCompany, { ...c, accounting_mode: accountingMode });
      if (r?.agb_slug !== undefined) setAgbSlug(r.agb_slug || null);
      toast('Gespeichert', 'success');
    }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  // Plain render helpers (NOT components) so inputs keep focus across keystrokes.
  const field = (label, k, opts = {}) => (
    <label key={k} style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: '1 1 200px', minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{label}</span>
        {TEXT_SUGGESTIONS[k] && (
          <button type="button" onClick={() => set(k, TEXT_SUGGESTIONS[k])} title="Vorschlagstext einfügen"
            style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 11, color: 'var(--accent)', padding: 0, flexShrink: 0 }}>
            {Ic.bolt(10)} Vorschlag
          </button>
        )}
      </div>
      {opts.area
        ? <textarea value={c[k] || ''} onChange={(e) => set(k, e.target.value)} placeholder={opts.ph} rows={2} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
        : <input type={opts.type || 'text'} value={c[k] || ''} onChange={(e) => set(k, e.target.value)} placeholder={opts.ph} style={fld}/>}
    </label>
  );
  const row = (...kids) => <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>{kids}</div>;
  const card = (title, kids) => (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '18px 20px', marginBottom: 16 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 14 }}>{title}</div>
      {kids}
    </div>
  );

  const saved = (u) => onUserChange && onUserChange(u);
  const refetchMe = async () => { try { const d = await API.me(); saved(d.user); } catch {} };
  const hasCompany = companies.length > 0;
  // Who sees what: everyone their own account; Firmenprofil if they belong to a
  // company; Verwaltung for admins; installation-wide bits for the Hauptadmin only.
  const groups = [
    { label: 'Konto', items: [
      { key: 'profile', label: 'Profil', icon: Ic.user },
      { key: 'appearance', label: 'Darstellung', icon: Ic.palette },
      { key: 'security', label: 'Sicherheit', icon: Ic.shield },
      { key: 'notifications', label: 'Benachrichtigungen', icon: Ic.bell },
    ] },
    { label: 'Dateien', items: [
      { key: 'storage', label: 'Speicher', icon: Ic.archive },
      { key: 'drive', label: 'Als Laufwerk', icon: Ic.drive },
      { key: 'templates', label: 'Ordnervorlagen', icon: Ic.folder },
    ] },
    ...(hasCompany ? [{ label: 'Firma & Rechnungen', items: [
      { key: 'company', label: 'Unternehmen', icon: Ic.building },
      { key: 'invoice_logo', label: 'Rechnungs-Logo', icon: Ic.fileImg },
      { key: 'address', label: 'Adresse & Kontakt', icon: Ic.mail },
      { key: 'bank', label: 'Bankverbindung', icon: Ic.card },
      { key: 'docs', label: 'Rechnungen & Angebote', icon: Ic.doc },
      { key: 'agb', label: 'AGB', icon: Ic.doc },
      { key: 'dunning', label: 'Mahnwesen', icon: Ic.bell },
    ] }] : []),
    ...(isAdmin ? [{ label: 'Verwaltung', items: [
      { key: 'users', label: 'Benutzer', icon: Ic.users },
      { key: 'companies', label: 'Firmen', icon: Ic.building },
      ...(user?.is_primary ? [
        { key: 'workspaces', label: 'Kontogruppen', icon: Ic.grid },
        { key: 'mail', label: 'Mail-Versand', icon: Ic.mail },
        { key: 'migrate', label: 'Umzug', icon: Ic.drive },
        { key: 'branding', label: 'Marke & Vorschau', icon: Ic.sparkle },
      ] : []),
      { key: 'cron', label: 'Cron-Jobs', icon: Ic.clock },
      ...(user?.is_primary ? [{ key: 'updates', label: 'Updates', icon: Ic.rotate }] : []),
    ] }] : []),
  ];
  const adminBlock = (k, title, desc, body) => <SettingsBlock k={k}><SectionHead title={title} desc={desc}/>{body}</SettingsBlock>;

  return (
    <>
      <TopBar crumbs={['Einstellungen']}/>
      <SettingsLayout groups={groups} initial={initialSection}>
        <SettingsBlock k="profile"><ProfileSection key={user.id} user={user} onSaved={saved}/></SettingsBlock>
        <SettingsBlock k="appearance"><AppearanceSection user={user} theme={theme} onTheme={onTheme} onSaved={saved}/></SettingsBlock>
        <SettingsBlock k="security"><SecuritySection user={user} onChanged={refetchMe} onChangePassword={onChangePassword}/></SettingsBlock>
        {adminBlock('notifications', 'Benachrichtigungen', 'Push-Mitteilungen auf diesem Gerät und worüber du informiert wirst.', <NotificationsSection/>)}
        <SettingsBlock k="storage"><StorageSection user={user} onSaved={saved}/></SettingsBlock>
        <SettingsBlock k="drive"><DriveSection/></SettingsBlock>
        <SettingsBlock k="templates"><TemplatesSection/></SettingsBlock>

        {hasCompany && (
          <section style={{ paddingBottom: 34, marginBottom: 34, borderBottom: '1px solid var(--border)' }}>
            <SectionHead title="Firma & Rechnungen" desc="Firmenprofil für Angebote, Rechnungen und die öffentliche AGB-Seite."
              right={companies.length > 1 ? (
                <select value={profileCompany} onChange={(e) => setProfileCompany(e.target.value)} style={{ height: 34, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
                  {companies.map((co) => <option key={co.id} value={String(co.id)}>{co.name}</option>)}
                </select>) : null}/>
            {c === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div> : (<>
              <div data-set="company" style={{ scrollMarginTop: 12 }}>
              {card('Unternehmen', <>
                {row(
                  <label key="lf" style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 160 }}>
                    <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Rechtsform</span>
                    <select value={c.legal_form || 'Einzelunternehmen'} onChange={(e) => set('legal_form', e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
                      {LEGAL_FORMS.map((lf) => <option key={lf} value={lf}>{lf}</option>)}
                    </select>
                  </label>,
                  field('Geschäftsjahr-Beginn', 'fiscal_year_start', { ph: '01-01' })
                )}
                <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 12, marginTop: -4 }}>
                  Buchhaltungsmodus: <strong style={{ color: 'var(--fg-2)' }}>{accountingMode === 'double_entry' ? 'Doppelte Buchhaltung (EKR07)' : 'Einnahmen-Ausgaben-Rechnung'}</strong> — automatisch aus der Rechtsform.
                </div>
                {row(
                  <label key="ustm" style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 160 }}>
                    <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Umsatzsteuer-Methode</span>
                    <select value={c.ust_method || 'soll'} onChange={(e) => set('ust_method', e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
                      <option value="soll">Soll-Versteuerung (Rechnungs-/Leistungsdatum)</option>
                      <option value="ist">Ist-Versteuerung (Zahlungseingang)</option>
                    </select>
                  </label>
                )}
                <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 12, marginTop: -4 }}>
                  Bestimmt, wann eine Rechnung in der Umsatzsteuer-Auswertung (Zahllast) zählt: bei Soll sobald
                  ausgestellt (Leistungsdatum, sonst Rechnungsdatum) — auch wenn noch offen. Bei Ist erst bei Zahlungseingang.
                  Der Gewinn (EÜR) bleibt immer nach Zahlungseingang.
                </div>
                {row(field('Firmenname (rechtlich)', 'legal_name', { ph: 'Globify GmbH' }), field('Markenname', 'brand_name', { ph: 'Nyza' }))}
                {row(field('Inhaber / Geschäftsführer', 'owner', { ph: 'Vor- und Nachname' }), field('Firmenbuchgericht', 'commercial_court', { ph: 'Handelsgericht Wien' }))}
                {row(field('UID / USt-IdNr.', 'uid', { ph: 'ATU…' }), field('Steuernummer', 'tax_number', {}), field('Firmenbuchnr.', 'firmenbuch_nr', { ph: 'FN …' }))}
              </>)}

              </div>
              <div data-set="invoice_logo" style={{ scrollMarginTop: 12 }}>
              {card('Logo auf Rechnungen & Angeboten', <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                  {/* White preview box = the PDF page, so a white logo shows up as the problem it is. */}
                  <div style={{ width: 200, height: 80, borderRadius: 'var(--r-sm)', background: '#fff', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 10, boxSizing: 'border-box', flexShrink: 0 }}>
                    {logoV
                      ? <img src={API.companyLogoUrl(profileCompany, logoV)} alt="Rechnungs-Logo" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}/>
                      : <span style={{ fontSize: 11.5, color: '#888', textAlign: 'center' }}>Branding-Logo<br/>(aus Profil)</span>}
                  </div>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 10, lineHeight: 1.45 }}>
                      Eigenes Logo nur für die PDFs, z. B. eine dunkle Version, wenn dein Branding-Logo weiß ist. Ohne eigenes Logo wird das Logo aus „Profil &amp; Branding“ verwendet. PNG, JPG oder WebP, max. 2 MB.
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <Btn variant="glass" size="sm" disabled={logoBusy} icon={logoBusy ? Ic.loader(13) : Ic.upload(13)} onClick={() => logoRef.current?.click()}>{logoV ? 'Ersetzen' : 'Logo hochladen'}</Btn>
                      {logoV && <Btn variant="glass" size="sm" disabled={logoBusy} icon={Ic.trash(13)} onClick={removeLogo}>Entfernen</Btn>}
                    </div>
                    <input ref={logoRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" style={{ display: 'none' }}
                      onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; pickLogo(f); }}/>
                  </div>
                </div>
              </>)}

              </div>
              <div data-set="address" style={{ scrollMarginTop: 12 }}>
              {card('Adresse & Kontakt', <>
                {row(field('Straße', 'street', { ph: 'Straße 1' }))}
                {row(field('PLZ', 'zip', { ph: '1010' }), field('Ort', 'city', { ph: 'Wien' }), field('Land', 'country', { ph: 'Österreich' }))}
                {row(field('E-Mail', 'email', { type: 'email', ph: 'office@…' }), field('Telefon', 'phone', { ph: '+43 …' }), field('Website', 'website', { ph: 'www…' }))}
              </>)}

              </div>
              <div data-set="bank" style={{ scrollMarginTop: 12 }}>
              {card('Bankverbindung', <>
                {row(field('Bank', 'bank_name', { ph: 'Bankname' }), field('Kontoinhaber', 'account_holder', {}))}
                {row(field('IBAN', 'iban', { ph: 'AT…' }), field('BIC', 'bic', {}))}
              </>)}

              </div>
              <div data-set="docs" style={{ scrollMarginTop: 12 }}>
              {card('Rechnungen & Angebote', <>
                {row(field('Zahlungsziel (Tage)', 'payment_term_days', { type: 'number', ph: '14' }), field('Unterschrift / Name', 'signature_name', { ph: 'z. B. Geschäftsführer' }))}
                {row(field('Einleitung Angebot', 'offer_intro', { ph: 'Sehr geehrte…', area: true }), field('Einleitung Rechnung', 'invoice_intro', { ph: 'Sehr geehrte…', area: true }))}
                {row(field('Fußtext Angebot', 'offer_footer', { ph: 'Gültigkeitshinweis', area: true }), field('Fußtext Rechnung', 'invoice_footer', { ph: 'Zahlungshinweis', area: true }))}
                {row(field('Grußformel', 'closing', { ph: 'Mit freundlichen Grüßen', area: true }))}
              </>)}

              </div>
              <div data-set="agb" style={{ scrollMarginTop: 12 }}>
              {card('AGB', <>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Allgemeine Geschäftsbedingungen</span>
                  <textarea value={c.agb_text || ''} onChange={(e) => set('agb_text', e.target.value)} rows={10}
                    placeholder={'§ 1 Geltungsbereich\n…'} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical', lineHeight: 1.5 }}/>
                </label>
                {(() => {
                  const href = agbSlug ? location.origin + BASE + '/agbs/' + agbSlug : null;
                  if (!href) return <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 10 }}>Nach dem Speichern bekommst du hier einen öffentlichen Link zu den AGB.</div>;
                  const live = (c.agb_text || '').trim() !== '';
                  return (
                    <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12, color: 'var(--fg-2)', fontWeight: 540 }}>Öffentlicher Link:</span>
                      <a href={href} target="_blank" rel="noopener" style={{ fontSize: 12.5, color: 'var(--accent)', wordBreak: 'break-all' }}>{href}</a>
                      <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => {
                        navigator.clipboard?.writeText(href).then(() => toast('Link kopiert', 'success'), () => toast(href));
                      }}>Kopieren</Btn>
                      {!live && <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>(ohne Text nicht erreichbar)</span>}
                    </div>
                  );
                })()}
              </>)}

              </div>
              <div data-set="dunning" style={{ scrollMarginTop: 12 }}>
              {card('Mahnwesen', <>
                {row(field('Gebühr 1. Mahnung (€)', 'reminder_fee_1', { type: 'number', ph: '0' }), field('Gebühr 2. Mahnung (€)', 'reminder_fee_2', { type: 'number', ph: '10' }), field('Gebühr 3. Mahnung (€)', 'reminder_fee_3', { type: 'number', ph: '20' }))}
              </>)}

              </div>
              <SaveBar busy={busy} onSave={save} label="Firmenprofil speichern"/>
            </>)}
          </section>
        )}

        {isAdmin && (<>
          {adminBlock('users', 'Benutzer', 'Konten anlegen, Rollen und Rechte vergeben.', <UserAdminSection currentUser={user}/>)}
          {adminBlock('companies', 'Firmen', 'Mandanten für die Buchhaltung und wer darauf zugreifen darf.', <CompaniesAdminSection onChanged={() => API.companies().then((d) => setCompanies(d.companies || [])).catch(() => {})}/>)}
          {user?.is_primary && adminBlock('workspaces', 'Kontogruppen', 'Teams voneinander trennen. Nur Hauptadmin.', <WorkspacesAdminSection/>)}
          {user?.is_primary && <SettingsBlock k="mail"><MailSection/></SettingsBlock>}
          {user?.is_primary && <SettingsBlock k="migrate"><MigrateSection/></SettingsBlock>}
          {user?.is_primary && adminBlock('branding', 'Marke & Link-Vorschau', 'Name der Installation, App-Icon und Vorschau beim Teilen von Links. Nur Hauptadmin.', <BrandingSection/>)}
          {adminBlock('cron', 'Cron-Jobs', 'Hintergrund-Aufgaben wie Erinnerungen und Aufräumen.', <CronSection/>)}
          {user?.is_primary && <SettingsBlock k="updates"><UpdatesSection/></SettingsBlock>}
        </>)}
      </SettingsLayout>
    </>
  );
}

// ───── Buchhaltung app (Phase 1: Angebote/Rechnungen + Produkte) ─────────────
export const DOC_STATUS = {
  draft:    { label: 'Entwurf',     color: '#a78bfa' },
  paid:     { label: 'Bezahlt',     color: '#22c55e' },
  overdue:  { label: 'Überfällig',  color: '#ef4444' },
  due_soon: { label: 'Bald fällig', color: '#eab308' },
  open:     { label: 'Offen',       color: 'var(--fg-3)' },
  upcoming: { label: 'Geplant',     color: 'var(--fg-3)' },
  accepted: { label: 'Angenommen',  color: '#22c55e' },
};
export function fmtEUR(n) { return (Number(n) || 0).toLocaleString('de-AT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €'; }
function fmtDateShort(s) { return s ? new Date(s + 'T00:00:00').toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—'; }

// Phones: one compact row instead of section pills + filter pills (which took almost half the screen):
// a section menu ("Rechnungen ▾"), the search field and a small filter button with a dot when active.
function PhoneSectionBar({ items, active, onSelect, search, onSearch, placeholder = 'Suchen…', filters, filter, onFilter }) {
  const cur = items.find((i) => i.id === active) || items[0];
  const pick = (e, list, current, onPick) => {
    const b = e.currentTarget.getBoundingClientRect();
    openContextMenu(b.left, b.bottom + 6, list.map((x) => ({ label: x.label + (x.count != null ? ' (' + x.count + ')' : ''), icon: x.id === current ? Ic.check(15) : (x.icon || <span style={{ width: 15 }}/>), onClick: () => onPick(x.id) })));
  };
  const filtered = filters && filter !== filters[0].id;
  return (
    <div className="nyza-phonebar">
      {items.length > 1 && (
        <button type="button" className="nyza-phonebar-sec" aria-haspopup="menu" aria-label={'Bereich: ' + cur.label} onClick={(e) => pick(e, items, active, onSelect)}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{cur.label}</span>{Ic.chevronD(14)}
        </button>
      )}
      {onSearch && (
        <label className="nyza-phonebar-search">
          <span style={{ display: 'inline-flex', color: 'var(--fg-3)' }}>{Ic.search(15)}</span>
          <input value={search || ''} onChange={(e) => onSearch(e.target.value)} placeholder={placeholder} aria-label={placeholder}/>
        </label>
      )}
      {filters && (
        <button type="button" className={'nyza-phonebar-filter' + (filtered ? ' is-on' : '')} aria-haspopup="menu" aria-label={'Filter: ' + (filters.find((f) => f.id === filter) || filters[0]).label} onClick={(e) => pick(e, filters, filter, onFilter)}>
          {Ic.filter(17)}{filtered && <span className="nyza-phonebar-dot"/>}
        </button>
      )}
    </div>
  );
}

function BuchhaltungApp({ onBack, onOpenSettings, openDocId }) {
  const isMobile = useIsMobile();
  const [tab, setTab] = useState('invoice');
  const [docs, setDocs] = useState(null);
  const [docQ, setDocQ] = useState('');
  const [docStatus, setDocStatus] = useState('all'); // all | open | overdue | paid
  const [subs, setSubs] = useState(null);
  const [products, setProducts] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [exps, setExps] = useState(null);
  const [batch, setBatch] = useState(null); // File[] of the receipt batch
  const batchInput = useRef(null);
  const startBatch = (fs) => { const ok = [...fs].filter(isReceiptFile); if (ok.length) setBatch(ok); else toast('Nur PDFs und Bilder', 'error'); };
  const [batchOver, batchDrop] = useFileDrop(startBatch);
  const [rep, setRep] = useState(null);
  const [repYear, setRepYear] = useState(() => new Date().getFullYear());
  const [repPeriod, setRepPeriod] = useState('year');
  const [importOpen, setImportOpen] = useState(false);
  const [legacyImportOpen, setLegacyImportOpen] = useState(false);
  const [doubleEntry, setDoubleEntry] = useState(false);
  const [editing, setEditing] = useState(null);
  const [prodEditing, setProdEditing] = useState(null);
  const [subEditing, setSubEditing] = useState(null);
  const [expEditing, setExpEditing] = useState(null);
  const [companies, setCompanies] = useState([]);
  const [activeCompany, setActiveCompany] = useState(() => getCompany());
  const docTags = useEntityTags('document', activeCompany);
  const expTags = useEntityTags('expense', activeCompany);
  const [tagTarget, setTagTarget] = useState(null); // { type, id, name }
  const [signDoc, setSignDoc] = useState(null);     // document to send for signature
  const [emailDoc, setEmailDoc] = useState(null);   // document to email
  const signUpRef = useRef(null);
  const signUpDocId = useRef(null);

  const load = useCallback(() => {
    if (tab === 'products') { API.products().then((d) => setProducts(d.products || [])).catch(loadFail(setProducts)); return; }
    if (tab === 'subscriptions') { setSubs(null); API.subscriptions().then((d) => setSubs(d.subscriptions || [])).catch(loadFail(setSubs)); return; }
    if (tab === 'expenses') { setExps(null); API.expenses().then((d) => setExps(d.expenses || [])).catch(loadFail(setExps)); return; }
    if (tab === 'reports') { setRep(null); API.report(repYear, periodOpts(repPeriod)).then((d) => setRep(d)).catch((e) => { setRep(null); toast(e.message || 'Auswertung konnte nicht geladen werden', 'error'); }); return; }
    setDocs(null);
    API.documents(tab).then((d) => setDocs(d.documents || [])).catch(loadFail(setDocs));
  }, [tab, repYear, repPeriod, activeCompany]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    API.companies().then((d) => {
      setCompanies(d.companies || []);
      const a = reconcileCompany(d.companies, d.active);
      if (a) { setCompany(a); setActiveCompany((prev) => prev !== a ? a : prev); }
    }).catch(() => {});
  }, []);
  useEffect(() => {
    API.contacts({}).then((d) => setContacts(d.contacts || [])).catch(() => {});
    API.products().then((d) => setProducts(d.products || [])).catch(() => {});
    if (activeCompany) API.companyProfile(activeCompany).then((d) => { const p = d.profile || {}; setDoubleEntry(p.accounting_mode === 'double_entry' || p.legal_form === 'GmbH' || p.legal_form === 'AG'); }).catch(() => {});
  }, [activeCompany]);
  const switchCompany = (id) => { setCompany(id); setActiveCompany(id); };

  const openDoc = async (id) => { try { const d = await API.document(id); setEditing(d.document); } catch (e) { toast(e.message, 'error'); } };
  useEffect(() => { if (openDocId) openDoc(openDocId); }, [openDocId]);
  const saveDoc = async (data, finish) => {
    try {
      let r; if (data.id) r = await API.updateDocument(data.id, data); else r = await API.newDocument(data);
      if (finish && r?.document?.id) { const f = await API.finalizeDoc(r.document.id); toast((f.document.type === 'offer' ? 'Angebot ' : 'Rechnung ') + f.document.number + ' fertiggestellt', 'success'); }
      setEditing(null); load(); return r;
    } catch (e) { toast(e.message, 'error'); }
  };
  const finalizeDoc = async (d) => {
    if (!await confirmDialog({ title: 'Fertigstellen?', message: 'Das Dokument bekommt jetzt seine endgültige Nummer und wird gesperrt. Ändern geht danach nur über „Wieder bearbeiten“.', confirmLabel: 'Fertigstellen' })) return;
    try { const f = await API.finalizeDoc(d.id); toast(f.document.number + ' fertiggestellt', 'success'); load(); } catch (e) { toast(e.message, 'error'); }
  };
  // Sending/signing a draft finishes it first, so the customer gets the real number.
  const finalizeThen = async (d, next) => {
    if (d.status !== 'draft') { next(d); return; }
    if (!await confirmDialog({ title: 'Erst fertigstellen', message: 'Zum Versenden bekommt der Entwurf jetzt seine endgültige Nummer und wird gesperrt.', confirmLabel: 'Fertigstellen & weiter' })) return;
    try { const f = await API.finalizeDoc(d.id); load(); next(f.document); } catch (e) { toast(e.message, 'error'); }
  };
  const reopenDoc = async (doc) => {
    if (!await confirmDialog({ title: 'Wieder bearbeiten?', message: (doc.number || 'Das Dokument') + ' wird entsperrt und behält seine Nummer. Wurde es schon verschickt, schick die geänderte Fassung am besten noch einmal. Das Entsperren wird im Verlauf protokolliert.', confirmLabel: 'Entsperren' })) return null;
    try { const r = await API.reopenDoc(doc.id); load(); return r.document; } catch (e) { toast(e.message, 'error'); return null; }
  };
  const delDoc = async (doc) => { if (!await confirmDialog({ title: 'Löschen?', message: `${doc.number} wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteDocument(doc.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const togglePaid = async (doc) => { try { if (doc.paid_at) await API.unmarkDocPaid(doc.id); else await API.markDocPaid(doc.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const convert = async (doc) => { try { const d = await API.convertDoc(doc.id); toast('Rechnung ' + (d.document?.number || '') + ' erstellt', 'success'); setTab('invoice'); } catch (e) { toast(e.message, 'error'); } };
  const partialInv = async (doc, body) => { try { const d = await API.partialInvoice(doc.id, body); toast('Rechnung ' + (d.document?.number || '') + ' erstellt', 'success'); setTab('invoice'); } catch (e) { toast(e.message, 'error'); } };
  const createReminder = async (doc) => { try { const r = await API.createReminder(doc.id); toast(r.stage + '. Mahnung erstellt', 'success'); load(); if (r.reminder && r.reminder.id) window.open(API.reminderPdfUrl(r.reminder.id, false), '_blank', 'noopener'); } catch (e) { toast(e.message, 'error'); } };
  const lastReminderPdf = async (doc) => { try { const d = await API.documentReminders(doc.id); const last = (d.reminders || []).slice(-1)[0]; if (last) window.open(API.reminderPdfUrl(last.id, false), '_blank', 'noopener'); } catch (e) { toast(e.message, 'error'); } };
  const removeLastReminder = async (doc) => { try { const d = await API.documentReminders(doc.id); const last = (d.reminders || []).slice(-1)[0]; if (last) { await API.deleteReminder(last.id); toast('Mahnung entfernt', 'success'); load(); } } catch (e) { toast(e.message, 'error'); } };
  const archiveDoc = async (doc) => { try { await API.archiveDocument(doc.id); toast('PDF im DMS archiviert', 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  const markSigned = async (doc) => { try { await API.markDocSigned(doc.id); toast('Als unterschrieben markiert', 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  const unmarkSigned = async (doc) => { try { await API.unmarkDocSigned(doc.id); toast('Zurückgesetzt', 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  const uploadSignedFor = (doc) => { signUpDocId.current = doc.id; signUpRef.current && signUpRef.current.click(); };
  const onSignUpload = async (e) => { const f = e.target.files && e.target.files[0]; const id = signUpDocId.current; e.target.value = ''; if (!f || !id) return; try { await API.docSignUpload(id, f); toast('Signiertes PDF angehängt', 'success'); load(); } catch (err) { toast(err.message, 'error'); } };
  const delProduct = async (p) => { if (!await confirmDialog({ title: 'Produkt löschen?', message: `„${p.name}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteProduct(p.id); API.products().then((d) => setProducts(d.products || [])); } catch (e) { toast(e.message, 'error'); } };
  const saveProduct = async (data) => { try { if (data.id) await API.updateProduct(data.id, data); else await API.newProduct(data); setProdEditing(null); API.products().then((d) => setProducts(d.products || [])); } catch (e) { toast(e.message, 'error'); } };
  const saveSub = async (data) => { try { if (data.id) await API.updateSubscription(data.id, data); else await API.newSubscription(data); setSubEditing(null); load(); } catch (e) { toast(e.message, 'error'); } };
  const delSub = async (s) => { if (!await confirmDialog({ title: 'Abo löschen?', message: `„${s.name}" inkl. Perioden wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteSubscription(s.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const toggleActive = async (s) => { try { await API.updateSubscription(s.id, { active: s.active ? 0 : 1 }); load(); } catch (e) { toast(e.message, 'error'); } };
  const payPeriod = async (s) => { if (!s.current_period) return; try { await API.periodMarkPaid(s.current_period.id); toast('Periode bezahlt', 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  const invoicePeriod = async (s) => { if (!s.current_period) return; try { const r = await API.periodInvoice(s.current_period.id); toast('Rechnung erstellt', 'success'); load(); if (r.invoice_id) window.open(API.docPdfUrl(r.invoice_id, false), '_blank', 'noopener'); } catch (e) { toast(e.message, 'error'); } };
  const saveExp = async (data) => { try { const r = data.id ? await API.updateExpense(data.id, data) : await API.newExpense(data); load(); return r; } catch (e) { toast(e.message, 'error'); throw e; } };
  const delExp = async (x) => { if (!await confirmDialog({ title: 'Ausgabe löschen?', message: `${x.vendor || x.category} wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteExpense(x.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const toggleExpPaid = async (x) => { try { if (x.paid_at) await API.expenseUnmarkPaid(x.id); else await API.expenseMarkPaid(x.id); load(); } catch (e) { toast(e.message, 'error'); } };

  const tabs = [{ id: 'invoice', label: 'Rechnungen' }, { id: 'offer', label: 'Angebote' }, { id: 'subscriptions', label: 'Abos' }, { id: 'expenses', label: 'Ausgaben' }, { id: 'reports', label: 'Auswertung' }, ...(doubleEntry ? [{ id: 'ledger', label: 'Doppik' }] : []), { id: 'products', label: 'Produkte' }];
  const tabIcons = { invoice: Ic.fileGen(16), offer: Ic.doc(16), subscriptions: Ic.rotate(16), expenses: Ic.card(16), reports: Ic.chart(16), ledger: Ic.copy(16), products: Ic.archive(16) };
  // "Offen" = issued and not paid yet; drafts aren't sent, so they only count under "Alle".
  const inDocStatus = (d, k) => k === 'all' || (k === 'paid' ? d.payment_status === 'paid' : k === 'overdue' ? d.payment_status === 'overdue' : d.status !== 'draft' && !['paid', 'overdue', 'accepted'].includes(d.payment_status));
  const statusCount = (k) => (docs || []).filter((d) => inDocStatus(d, k)).length;
  const STATUS_FILTERS = [['all', 'Alle', null], ['open', 'Offen', 'var(--fg-3)'], ['overdue', 'Überfällig', '#ef4444'], ['paid', 'Bezahlt', '#22c55e']];
  const sideItems = tabs.map((t) => ({
    id: t.id, label: t.label, icon: tabIcons[t.id],
    count: t.id === tab && (t.id === 'invoice' || t.id === 'offer') && docs ? docs.length : undefined,
    sub: t.id === 'invoice' && docs ? STATUS_FILTERS.map(([k, l, c]) => ({ id: k, label: l, color: c, count: statusCount(k), on: docStatus === k, onClick: () => setDocStatus(k) })) : null,
  }));
  const newBtn = tab === 'products' ? <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setProdEditing({})}>Produkt</Btn>
    : tab === 'subscriptions' ? <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setSubEditing({ interval_unit: 'monthly', tax_rate: 20, active: 1 })}>Neues Abo</Btn>
    : tab === 'expenses' ? <div style={{ display: 'flex', gap: 8 }}><Btn variant="glass" size="sm" icon={Ic.layers(14)} onClick={() => batchInput.current && batchInput.current.click()}>Belege-Stapel</Btn><Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setExpEditing({ category: 'Sonstiges', tax_rate: 20, deductible: 1 })}>Neue Ausgabe</Btn></div>
    : tab === 'reports' ? <div style={{ display: 'flex', gap: 8 }}><Btn variant="glass" size="sm" icon={Ic.fileGen(14)} onClick={() => setImportOpen(true)}>CSV-Import</Btn><Btn variant="glass" size="sm" icon={Ic.archive(14)} onClick={() => setLegacyImportOpen(true)}>Altdaten-Import</Btn><Btn variant="glass" size="sm" icon={Ic.download(14)} onClick={() => { window.location.href = API.datevUrl(repYear, periodOpts(repPeriod)); }}>DATEV-CSV</Btn></div>
    : <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ type: tab })}>{tab === 'offer' ? 'Neues Angebot' : 'Neue Rechnung'}</Btn>;

  return (
    <>
      <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
      <AppSideNav title="Buchhaltung" icon={Ic.fileGen(16)} items={sideItems} active={tab} onSelect={(id) => { setTab(id); setDocStatus('all'); }}>
        <button type="button" className="nyza-sidenav-item" onClick={onOpenSettings}><span className="nyza-sidenav-ic">{Ic.cog(16)}</span><span style={{ flex: 1 }}>Firmenprofil</span></button>
      </AppSideNav>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Buchhaltung']}
        {...(!isMobile && (tab === 'invoice' || tab === 'offer') && docs && docs.length ? { search: docQ, onSearch: setDocQ } : {})}
        right={<div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        {companies.length > 1 && (
          <select value={activeCompany} onChange={(e) => switchCompany(e.target.value)} title="Firma" style={{ height: 32, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 12.5, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer', maxWidth: 180 }}>
            {companies.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}
          </select>
        )}
        {newBtn}
      </div>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        <PhoneSectionBar items={tabs.map((t) => ({ id: t.id, label: t.label }))} active={tab} onSelect={(id) => { setTab(id); setDocStatus('all'); }}
          {...((tab === 'invoice' || tab === 'offer') ? { search: docQ, onSearch: setDocQ, placeholder: 'Kunde, Nummer, Betrag…' } : {})}
          {...(tab === 'invoice' && docs ? { filters: STATUS_FILTERS.map(([k, l]) => ({ id: k, label: l, count: statusCount(k) })), filter: docStatus, onFilter: setDocStatus } : {})}/>
        <div className="no-scrollbar nyza-app-tabs nyza-hide-phone" style={{ overflowX: 'auto', marginBottom: 22, maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}>
          <div style={{ display: 'inline-flex', gap: 4, padding: 4, width: 'max-content', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
            {tabs.map((t) => {
              const on = tab === t.id;
              return <button key={t.id} onClick={() => setTab(t.id)} style={{ height: 34, padding: '0 16px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 540, whiteSpace: 'nowrap', background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)', boxShadow: on ? '0 4px 12px -4px var(--accent-glow)' : 'none' }}>{t.label}</button>;
            })}
          </div>
        </div>

        {tab === 'products' ? (
          products.length === 0 ? (
            <EmptyHint icon={Ic.archive(40)} title="Keine Produkte" desc="Lege wiederverwendbare Leistungen mit Preis & USt-Satz an."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setProdEditing({})}>Produkt</Btn>}/>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {products.map((p) => (
                <div key={p.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setProdEditing(p)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 540 }}>{p.name}</div>
                    {p.description && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.description}</div>}
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{fmtEUR(p.unit_price_net)}<span style={{ fontSize: 11, color: 'var(--fg-3)', fontWeight: 400 }}> /{p.unit} · {p.tax_rate}%</span></div>
                  <span className="task-kebab" onClick={(e) => { e.stopPropagation(); delProduct(p); }} title="Löschen" style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex' }}>{Ic.trash(15)}</span>
                </div>
              ))}
            </div>
          )
        ) : tab === 'reports' ? (
          <AuswertungView data={rep} year={repYear} onYear={(dy) => setRepYear((y) => y + dy)} period={repPeriod} onPeriod={setRepPeriod}/>
        ) : tab === 'ledger' ? (
          <DoppikView/>
        ) : tab === 'expenses' ? (<div {...batchDrop} style={{ position: 'relative', minHeight: 200 }}>
          <DropOverlay show={batchOver} target="Belege-Stapel"/>
          {exps === null ? (
            <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          ) : exps.length === 0 ? (
            <EmptyHint icon={Ic.archive(40)} title="Keine Ausgaben" desc="Erfasse Kosten mit USt/Vorsteuer und hänge optional einen Beleg an."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setExpEditing({ category: 'Sonstiges', tax_rate: 20, deductible: 1 })}>Neue Ausgabe</Btn>}/>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {exps.map((x) => (
                <div key={x.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setExpEditing(x)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ fontSize: 12, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums', width: 78, flexShrink: 0 }}>{fmtDateShort(x.exp_date)}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{x.vendor || x.description || x.category}</span>
                      {x.has_receipt && <span title="Beleg vorhanden" style={{ color: 'var(--fg-3)', display: 'inline-flex' }}>{Ic.paperclip ? Ic.paperclip(13) : Ic.fileGen(13)}</span>}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{x.category}{x.contact_name ? ' · ' + x.contact_name : ''}{x.paid_at && x.paid_with ? ' · ' + paidWithLabel(x.paid_with) : ''}{!x.deductible ? ' · keine Vorsteuer' : ''}</div>
                    {expTags.idsFor(x.id).length > 0 && <div style={{ marginTop: 5 }}><TagChips ids={expTags.idsFor(x.id)} tags={expTags.tags} small/></div>}
                  </div>
                  <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: x.paid_at ? 'color-mix(in oklab, #22c55e 18%, transparent)' : 'var(--surface-hi)', color: x.paid_at ? '#22c55e' : 'var(--fg-3)', textTransform: 'uppercase', flexShrink: 0 }}>{x.paid_at ? (x.paid_with === 'private' ? 'Zu erstatten' : 'Bezahlt') : 'Offen'}</span>
                  <div style={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', width: 110, textAlign: 'right', flexShrink: 0 }}>{fmtEUR(x.gross)}</div>
                  <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                    ...(x.has_receipt ? [{ label: 'Beleg ansehen', icon: Ic.eye(15), onClick: () => window.open(API.expenseReceiptUrl(x.id, false), '_blank', 'noopener') }] : []),
                    { label: x.paid_at ? 'Als offen markieren' : 'Als bezahlt markieren', icon: Ic.check(15), onClick: () => toggleExpPaid(x) },
                    { label: 'Tags…', icon: Ic.bolt(15), onClick: () => setTagTarget({ type: 'expense', id: x.id, name: x.vendor || x.category }) },
                    { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: () => setExpEditing(x) },
                    { separator: true },
                    { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => delExp(x) },
                  ]); }}
                    style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
                </div>
              ))}
            </div>
          )}
        </div>) : tab === 'subscriptions' ? (
          subs === null ? (
            <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          ) : subs.length === 0 ? (
            <EmptyHint icon={Ic.copy(40)} title="Keine Abos" desc="Lege wiederkehrende Leistungen an — das System erzeugt automatisch fällige Perioden."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setSubEditing({ interval_unit: 'monthly', tax_rate: 20, active: 1 })}>Neues Abo</Btn>}/>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {(() => { // recurring revenue: active Abos normalized to a year
                const perYear = { monthly: 12, quarterly: 4, yearly: 1 };
                const act = subs.filter((x) => x.active);
                const net = act.reduce((a, x) => a + x.net_price * (perYear[x.interval_unit] || 12), 0);
                const gross = act.reduce((a, x) => a + x.gross_price * (perYear[x.interval_unit] || 12), 0);
                const next = act.filter((x) => x.current_period && !x.current_period.invoice_id).sort((a, b) => String(a.current_period.due_date).localeCompare(String(b.current_period.due_date)))[0];
                const tile = (label, value, sub) => (
                  <div style={{ flex: '1 1 180px', padding: '14px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{label}</div>
                    <div style={{ fontSize: 22, fontWeight: 650, fontFamily: 'var(--font-display)', fontVariantNumeric: 'tabular-nums', marginTop: 2 }}>{value}</div>
                    {sub && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{sub}</div>}
                  </div>
                );
                return (
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
                    {tile('Wiederkehrend pro Jahr', fmtEUR(net), fmtEUR(gross) + ' brutto · ' + act.length + ' aktive Abos')}
                    {tile('Pro Monat (Schnitt)', fmtEUR(net / 12), 'netto')}
                    {tile('Nächste Abrechnung', next ? fmtDateShort(next.current_period.due_date) : '—', next ? next.name + (next.contact_name ? ' · ' + next.contact_name : '') : 'nichts offen')}
                  </div>
                );
              })()}
              {subs.map((s) => {
                const iv = (SUB_INTERVALS[s.interval_unit] || s.interval_unit) + (s.max_periods ? ' · ' + (s.active ? 'Rate ' + Math.min(s.periods_done + 1, s.max_periods) + ' von ' + s.max_periods : s.max_periods + ' Raten, abgeschlossen') : s.end_date ? ' · bis ' + new Date(s.end_date + 'T00:00').toLocaleDateString('de-AT') : '');
                const cp = s.current_period;
                const pst = cp ? (DOC_STATUS[cp.status] || { label: cp.status, color: 'var(--fg-3)' }) : null;
                return (
                  <div key={s.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => setSubEditing(s)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer', opacity: s.active ? 1 : 0.55 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name}</span>
                        <span style={{ fontSize: 9.5, fontWeight: 600, padding: '2px 7px', borderRadius: 999, background: 'var(--surface-hi)', color: 'var(--fg-3)' }}>{iv}</span>
                        {!s.active && <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--fg-4)', textTransform: 'uppercase' }}>pausiert</span>}
                        {!!Number(s.auto_invoice) && s.active && <span title={Number(s.auto_send) ? 'Rechnung wird automatisch erstellt und verschickt' : 'Rechnung wird automatisch erstellt'} style={{ fontSize: 9.5, fontWeight: 600, padding: '2px 7px', borderRadius: 999, background: 'color-mix(in oklab, var(--accent) 16%, transparent)', color: 'var(--accent)' }}>{Number(s.auto_send) ? 'auto + Mail' : 'automatisch'}</span>}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>
                        {s.contact_name || 'Ohne Kunde'}{cp ? ` · nächste Periode ${fmtDateShort(cp.due_date)}` : ''}
                      </div>
                    </div>
                    {pst && <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, ' + pst.color + ' 18%, transparent)', color: pst.color, textTransform: 'uppercase', flexShrink: 0 }}>{pst.label}</span>}
                    <div style={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', width: 120, textAlign: 'right', flexShrink: 0 }}>{fmtEUR(s.gross_price)}<span style={{ fontSize: 10.5, color: 'var(--fg-3)', fontWeight: 400 }}> brutto</span></div>
                    <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                      ...(cp ? [{ label: 'Periode als bezahlt', icon: Ic.check(15), onClick: () => payPeriod(s) }, { label: 'Rechnung erstellen', icon: Ic.fileGen(15), onClick: () => invoicePeriod(s) }] : []),
                      { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: () => setSubEditing(s) },
                      { label: s.active ? 'Pausieren' : 'Aktivieren', icon: Ic.clock(15), onClick: () => toggleActive(s) },
                      { separator: true },
                      { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => delSub(s) },
                    ]); }}
                      style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
                  </div>
                );
              })}
            </div>
          )
        ) : docs === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : docs.length === 0 ? (
          <EmptyHint icon={Ic.fileGen(40)} title={tab === 'offer' ? 'Keine Angebote' : 'Keine Rechnungen'} desc="Erstelle dein erstes Dokument. Tipp: Firmenprofil in den Einstellungen ausfüllen."
            actions={<><Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({ type: tab })}>{tab === 'offer' ? 'Neues Angebot' : 'Neue Rechnung'}</Btn><Btn variant="glass" size="md" icon={Ic.cog(14)} onClick={onOpenSettings}>Firmenprofil</Btn></>}/>
        ) : (() => {
          // Search by customer, number, amount or text; status tabs with the sum of what's shown.
          const q = docQ.trim().toLowerCase();
          const qNum = q.replace(/[€\s.]/g, '').replace(',', '.');
          const inStatus = (d) => inDocStatus(d, docStatus);
          const hit = (d) => !q || [d.number, d.contact_name, d.client_snapshot?.name, d.attn_name, d.intro_text, d.notes].some((v) => v && String(v).toLowerCase().includes(q))
            || (qNum && /^[0-9.]+$/.test(qNum) && String(d.gross.toFixed(2)).includes(qNum));
          const shown = docs.filter((d) => inStatus(d) && hit(d));
          const count = statusCount;
          const sum = (k) => docs.filter((d) => inDocStatus(d, k)).reduce((a, d) => a + (Number(d.gross) || 0), 0);
          const drafts = docs.filter((d) => d.status === 'draft');
          const kpi = (label, value, sub, color, k) => (
            <button type="button" onClick={k ? () => setDocStatus(k) : undefined} className={'nyza-kpi' + (k && docStatus === k ? ' is-on' : '')} style={{ cursor: k ? 'pointer' : 'default' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, color: 'var(--fg-3)' }}>{color && <span style={{ width: 7, height: 7, borderRadius: '50%', background: color }}/>}{label}</span>
              <span style={{ fontSize: 22, fontWeight: 650, fontFamily: 'var(--font-display)', fontVariantNumeric: 'tabular-nums', letterSpacing: -0.4, marginTop: 4 }}>{value}</span>
              <span style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 2 }}>{sub}</span>
            </button>
          );
          return (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
            {tab === 'invoice' && (
              <div className="nyza-kpis">
                {kpi('Offen', fmtEUR(sum('open')), count('open') + (count('open') === 1 ? ' Rechnung' : ' Rechnungen'), 'var(--fg-3)', 'open')}
                {kpi('Überfällig', fmtEUR(sum('overdue')), count('overdue') + (count('overdue') === 1 ? ' Rechnung' : ' Rechnungen'), '#ef4444', 'overdue')}
                {kpi('Bezahlt', fmtEUR(sum('paid')), count('paid') + (count('paid') === 1 ? ' Rechnung' : ' Rechnungen'), '#22c55e', 'paid')}
                {kpi('Entwürfe', String(drafts.length), drafts.length ? fmtEUR(drafts.reduce((a, d) => a + (Number(d.gross) || 0), 0)) + ' noch nicht fertig' : 'alles fertiggestellt', '#a78bfa')}
              </div>
            )}
            <div className="nyza-app-tabs nyza-hide-phone" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 6 }}>
              {tab === 'invoice' && (
                <div className="nyza-app-tabs" style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', overflowX: 'auto' }}>
                  {[['all', 'Alle'], ['open', 'Offen'], ['overdue', 'Überfällig'], ['paid', 'Bezahlt']].map(([k, l]) => (
                    <button key={k} onClick={() => setDocStatus(k)} style={{ height: 32, padding: '0 12px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 560, whiteSpace: 'nowrap', background: docStatus === k ? 'var(--accent-grad)' : 'transparent', color: docStatus === k ? '#fff' : 'var(--fg-2)' }}>
                      {l} <span style={{ opacity: 0.7, fontWeight: 500 }}>{count(k)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)', margin: '0 4px 2px' }}>
              {shown.length} {shown.length === 1 ? 'Dokument' : 'Dokumente'} · Summe <b style={{ color: 'var(--fg-2)', fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(shown.reduce((a, d) => a + (Number(d.gross) || 0), 0))}</b> brutto
            </div>
            {shown.length === 0 && <div style={{ padding: 24, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13.5 }}>Nichts gefunden.</div>}
            {shown.map((d) => {
              const st = DOC_STATUS[d.payment_status] || DOC_STATUS.open;
              const docKebabItems = () => [
                { label: 'PDF öffnen', icon: Ic.eye(15), onClick: () => window.open(API.docPdfUrl(d.id, false), '_blank', 'noopener') },
                { label: 'PDF herunterladen', icon: Ic.download(15), onClick: () => { window.location.href = API.docPdfUrl(d.id, true); } },
                { label: 'Per E-Mail senden', icon: Ic.inbox(15), onClick: () => finalizeThen(d, setEmailDoc) },
                { label: d.archived_file_id ? 'Erneut im DMS archivieren' : 'Im DMS archivieren', icon: Ic.archive(15), onClick: () => archiveDoc(d) },
                { label: 'Tags…', icon: Ic.bolt(15), onClick: () => setTagTarget({ type: 'document', id: d.id, name: d.number }) },
                { separator: true },
                { label: 'Zur Unterschrift senden', icon: Ic.check(15), onClick: () => finalizeThen(d, setSignDoc) },
                { label: 'Signiertes PDF hochladen', icon: Ic.upload(15), onClick: () => uploadSignedFor(d) },
                ...(d.signed_file_id ? [{ label: 'Signiertes PDF öffnen', icon: Ic.eye(15), onClick: () => window.open(API.fileRawUrl(d.signed_file_id) + '?token=' + (getToken() || ''), '_blank', 'noopener') }] : []),
                d.signed_at
                  ? { label: 'Signatur zurücksetzen', icon: Ic.rotate(15), onClick: () => unmarkSigned(d) }
                  : { label: 'Als unterschrieben markieren', icon: Ic.check(15), onClick: () => markSigned(d) },
                { separator: true },
                { label: d.status === 'draft' ? 'Bearbeiten' : 'Ansehen / Wieder bearbeiten', icon: Ic.fileGen(15), onClick: () => openDoc(d.id) },
                ...(d.status === 'draft' ? [{ label: 'Fertigstellen (Nummer vergeben)', icon: Ic.check(15), onClick: () => finalizeDoc(d) }] : []),
                ...(d.type === 'invoice' ? [{ label: d.paid_at ? 'Als offen markieren' : 'Als bezahlt markieren', icon: Ic.check(15), onClick: () => togglePaid(d) }] : []),
                ...(d.type === 'invoice' && !d.paid_at && (d.reminder_stage || 0) < 3 ? [{ label: (d.reminder_stage || 0) + 1 + '. Mahnung erstellen', icon: Ic.clock(15), onClick: () => createReminder(d) }] : []),
                ...(d.type === 'invoice' && (d.reminder_stage || 0) > 0 ? [{ label: 'Letzte Mahnung (PDF)', icon: Ic.eye(15), onClick: () => lastReminderPdf(d) }, { label: 'Mahnung zurücksetzen', icon: Ic.rotate(15), onClick: () => removeLastReminder(d) }] : []),
                ...(d.type === 'offer' ? [
                  { label: 'In Rechnung umwandeln', icon: Ic.copy(15), onClick: () => convert(d) },
                  { label: 'Anzahlungsrechnung (' + String(d.deposit_pct || 50).replace('.', ',') + ' %)', icon: Ic.fileGen(15), onClick: () => partialInv(d, { percent: d.deposit_pct || 50 }) },
                  { label: 'Schlussrechnung (Restbetrag)', icon: Ic.fileGen(15), onClick: () => partialInv(d, { final: true }) },
                ] : []),
                { separator: true },
                { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => delDoc(d) },
              ];
              const kebab = (
                <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="Mehr" className="task-kebab" title="Mehr" onClick={(e) => { e.stopPropagation(); const b = e.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, docKebabItems()); }}
                  style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.more(16)}</span>
              );
              const badges = (
                <>
                  <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, ' + st.color + ' 18%, transparent)', color: st.color, textTransform: 'uppercase', flexShrink: 0 }}>{st.label}</span>
                  {d.signed_at && <span title="Unterschrieben" style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, #7c3aed 20%, transparent)', color: '#7c3aed', textTransform: 'uppercase', flexShrink: 0 }}>✓ Signiert</span>}
                  {d.reminder_stage > 0 && <span title="Mahnstufe" style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, #ef4444 18%, transparent)', color: '#ef4444', flexShrink: 0 }}>{d.reminder_stage}. MAHN.</span>}
                  {d.archived_file_id ? <span title="Im DMS archiviert" style={{ color: '#22c55e', display: 'inline-flex', flexShrink: 0 }}>{Ic.archive(14)}</span> : null}
                </>
              );
              if (isMobile) {
                return (
                  <div key={d.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => openDoc(d.id)} style={{ padding: '10px 12px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                    {/* compact: status sits in the second line instead of its own row */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.contact_name || d.client_snapshot?.name || 'Ohne Kunde'}</div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, minWidth: 0, overflow: 'hidden' }}>
                          <span style={{ fontSize: 11.5, color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>{d.number ? d.number + ' · ' : ''}{fmtDateShort(d.doc_date)}</span>
                          {badges}
                        </div>
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{fmtEUR(d.gross)}</div>
                      {kebab}
                    </div>
                    {docTags.idsFor(d.id).length > 0 && <div style={{ marginTop: 6 }}><TagChips ids={docTags.idsFor(d.id)} tags={docTags.tags} small/></div>}
                  </div>
                );
              }
              return (
                <div key={d.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => openDoc(d.id)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums', width: 92, flexShrink: 0, color: d.number ? 'inherit' : 'var(--fg-3)' }}>{d.number || 'Entwurf'}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.contact_name || d.client_snapshot?.name || 'Ohne Kunde'}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{fmtDateShort(d.doc_date)}</div>
                    {docTags.idsFor(d.id).length > 0 && <div style={{ marginTop: 5 }}><TagChips ids={docTags.idsFor(d.id)} tags={docTags.tags} small/></div>}
                  </div>
                  {badges}
                  <div style={{ fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums', width: 110, textAlign: 'right', flexShrink: 0 }}>{fmtEUR(d.gross)}</div>
                  <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="PDF öffnen" title="PDF öffnen" onClick={(e) => { e.stopPropagation(); window.open(API.docPdfUrl(d.id, false), '_blank', 'noopener'); }} style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.eye(16)}</span>
                  <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label="PDF herunterladen" title="PDF herunterladen" onClick={(e) => { e.stopPropagation(); window.location.href = API.docPdfUrl(d.id, true); }} style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex', flexShrink: 0 }}>{Ic.download(16)}</span>
                  {kebab}
                </div>
              );
            })}
          </div>
          );
        })()}
      </div>
      </div>
      </div>
      {editing && <DocumentEditor key={editing.id + ':' + (editing.status || '')} doc={editing} contacts={contacts} products={products} activeCompany={activeCompany} onSave={saveDoc} onClose={() => setEditing(null)}
        onReopen={async () => { const d = await reopenDoc(editing); if (d) setEditing(d); }}
        onOpenPdf={(id) => window.open(API.docPdfUrl(id, false), '_blank', 'noopener')}/>}
      {prodEditing && <ProductModal product={prodEditing} onSave={saveProduct} onClose={() => setProdEditing(null)}/>}
      {subEditing && <SubscriptionModal sub={subEditing} contacts={contacts} onSave={saveSub} onClose={() => setSubEditing(null)}/>}
      {expEditing && <ExpenseModal exp={expEditing} contacts={contacts} onSave={saveExp} onClose={() => setExpEditing(null)} onChanged={load}/>}
      <input ref={batchInput} type="file" multiple accept="application/pdf,image/*" style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.length) startBatch(e.target.files); e.target.value = ''; }}/>
      {batch && <ReceiptBatch files={batch} existing={exps || []} onClose={() => setBatch(null)} onSaved={load}/>}
      {importOpen && <ImportModal onClose={() => setImportOpen(false)} onDone={() => { setImportOpen(false); load(); }}/>}
      {legacyImportOpen && <LegacyImportModal onClose={() => setLegacyImportOpen(false)} onDone={() => load()}/>}
      {tagTarget && (() => {
        const h = tagTarget.type === 'expense' ? expTags : docTags;
        return <TagPickerModal title={'Tags · ' + tagTarget.name} tags={h.tags}
          selectedIds={new Set(h.idsFor(tagTarget.id))}
          onToggle={(t, on) => h.toggle(tagTarget.id, t, on)} onCreate={h.createTag} onDelete={h.removeTag}
          onClose={() => setTagTarget(null)}/>;
      })()}
      {signDoc && <SignatureCreateModal documentId={signDoc.id} documentLabel={(signDoc.type === 'offer' ? 'Angebot ' : 'Rechnung ') + signDoc.number} onClose={() => setSignDoc(null)}/>}
      {emailDoc && <DocEmailModal doc={emailDoc} companyName={(companies.find((c) => String(c.id) === String(activeCompany))?.name) || ''} onClose={() => setEmailDoc(null)}/>}
      <input ref={signUpRef} type="file" accept="application/pdf,image/*" onChange={onSignUpload} style={{ display: 'none' }}/>
    </>
  );
}

function DocEmailModal({ doc, companyName, onClose }) {
  const [boxes, setBoxes] = useState([]);
  const [mbId, setMbId] = useState('');
  const [to, setTo] = useState(doc.client_snapshot?.email || '');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [tpl, setTpl] = useState(null);
  const [saveTpl, setSaveTpl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cloudMail, setCloudMail] = useState(false); // Resend set up → send as a designed mail with the PDF
  const bodyRef = useRef(null);
  const isOffer = doc.type === 'offer';
  const fill = (s) => String(s || '')
    .replaceAll('{number}', doc.number || '')
    .replaceAll('{kunde}', doc.contact_name || doc.client_snapshot?.name || '')
    .replaceAll('{betrag}', fmtEUR(doc.gross || 0))
    .replaceAll('{datum}', fmtDateShort(doc.doc_date) || '')
    .replaceAll('{faellig}', (() => { if (!doc.doc_date) return ''; const d = new Date(doc.doc_date); d.setDate(d.getDate() + 14); return d.toLocaleDateString('de-DE'); })())
    .replaceAll('{firma}', companyName || '');
  useEffect(() => {
    API.mailboxes().then((d) => { setBoxes(d.mailboxes || []); if (d.mailboxes?.[0]) setMbId((m) => m || String(d.mailboxes[0].id)); }).catch(() => {});
    API.docMailTemplates().then((d) => { const t = d.templates?.[doc.type] || {}; setTpl(d.templates); setSubject(fill(t.subject)); setBody(fill(t.body)); if (d.cloud_mail) { setCloudMail(true); setMbId('0'); } }).catch(() => {});
  }, []);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const send = async () => {
    if (!to.trim()) { toast('Empfänger fehlt', 'error'); return; }
    if (!mbId) { toast('Postfach wählen', 'error'); return; }
    setBusy(true);
    try {
      await API.emailDocument(doc.id, { mailbox_id: Number(mbId), to: to.trim(), cc: cc.trim(), subject, body });
      if (saveTpl) { const next = { ...(tpl || {}), [doc.type]: { subject, body } }; await API.saveDocMailTemplates(next).catch(() => {}); }
      toast('E-Mail gesendet', 'success'); onClose();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.inbox(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{(isOffer ? 'Angebot' : 'Rechnung')} {doc.number} senden</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto' }}>
          {boxes.length === 0 && !cloudMail
            ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Kein Absender eingerichtet. Richte unter Einstellungen → Mail-Versand Resend ein oder lege in der Mail-App ein Postfach an.</div>
            : <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Senden über</span>
                <select value={mbId} onChange={(e) => setMbId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
                  {cloudMail && <option value="0">Cloud-Mail (gestaltete Mail mit PDF)</option>}
                  {boxes.map((b) => <option key={b.id} value={b.id}>{b.name} · {b.email}</option>)}
                </select>
              </label>}
          <input value={to} onChange={(e) => setTo(e.target.value)} aria-label="An (E-Mail)" placeholder="An (E-Mail)" style={fld}/>
          <input value={cc} onChange={(e) => setCc(e.target.value)} aria-label="Cc (optional)" placeholder="Cc (optional)" style={fld}/>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} aria-label="Betreff" placeholder="Betreff" style={fld}/>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <textarea ref={bodyRef} value={body} onChange={(e) => setBody(e.target.value)} rows={7} aria-label="Nachricht" placeholder="Nachricht…" style={{ ...fld, flex: 1, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
            <SnippetPicker textareaRef={bodyRef} onInsert={setBody} fillFn={fill}/>
          </div>
          <div style={{ fontSize: 11, color: 'var(--fg-4)' }}>Das PDF wird automatisch angehängt. Platzhalter: {'{number} {kunde} {betrag} {datum} {faellig} {firma}'}</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}><input type="checkbox" checked={saveTpl} onChange={(e) => setSaveTpl(e.target.checked)} style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}/> Als Vorlage für {isOffer ? 'Angebote' : 'Rechnungen'} speichern</label>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy || boxes.length === 0} onClick={send} icon={busy ? Ic.loader(15) : Ic.upload(15)}>Senden</Btn>
        </div>
      </Glass>
    </div>
  );
}

function parseNum(s) {
  if (s == null) return 0;
  let t = String(s).trim().replace(/[^\d.,\-]/g, '');
  if (t === '' || t === '-') return 0;
  const hasC = t.includes(','), hasD = t.includes('.');
  if (hasC && hasD) { if (t.lastIndexOf(',') > t.lastIndexOf('.')) t = t.replace(/\./g, '').replace(',', '.'); else t = t.replace(/,/g, ''); }
  else if (hasC) t = t.replace(/\./g, '').replace(',', '.');
  const n = parseFloat(t);
  return isNaN(n) ? 0 : n;
}

// One-off migration import for the two known legacy exports (Rechnungen /
// Belege). Unlike ImportModal there is no column-mapping step — the format is
// fixed and known, so it's upload → server-side preview → confirm → commit.
const LEGACY_KINDS = [
  { id: 'invoices', label: 'Rechnungen', desc: 'CSV-Export deiner Rechnungen (Nummer, Datum, Bezahlt-Datum, Beträge, Empfänger).' },
  { id: 'vouchers', label: 'Belege', desc: 'CSV-Export deiner Belege/Ausgaben (Lieferant, Kategorie, Beträge, USt-Satz).' },
];
function LegacyImportModal({ onClose, onDone }) {
  const [kind, setKind] = useState('invoices');
  const [files, setFiles] = useState({});     // { invoices: File, vouchers: File }
  const [previews, setPreviews] = useState({}); // { invoices: {...}, vouchers: {...} }
  const [busy, setBusy] = useState('');       // 'preview' | 'commit' | 'wipe' | ''
  const [results, setResults] = useState({}); // { invoices: {...}, vouchers: {...} }
  const [force, setForce] = useState(false);
  const inputRef = useRef(null);
  const file = files[kind] || null;
  const preview = previews[kind] || null;
  const result = results[kind] || null;

  const pick = (f) => {
    if (!f) return;
    setFiles((s) => ({ ...s, [kind]: f }));
    setPreviews((s) => ({ ...s, [kind]: null }));
    setResults((s) => ({ ...s, [kind]: null }));
  };

  const loadPreview = async () => {
    if (!file || busy) return;
    setBusy('preview');
    try { const d = await API.legacyPreview(kind, file); setPreviews((s) => ({ ...s, [kind]: d })); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const commit = async () => {
    if (!file || !preview || busy) return;
    const n = kind === 'invoices' ? preview.new : (preview.expenses.new + preview.income.new);
    const skipMsg = force ? 'Duplikat-Prüfung ist AUS — wirklich jede Zeile wird importiert, auch mögliche Dubletten.'
      : 'Bereits vorhandene Nummern/Beträge werden übersprungen.';
    if (!await confirmDialog({
      title: 'Altdaten importieren?',
      message: `${n} neue ${kind === 'invoices' ? 'Rechnung(en)' : 'Beleg-Position(en)'} werden in dein System übernommen. ${skipMsg} Dieser Vorgang lässt sich nicht automatisch rückgängig machen.`,
      confirmLabel: 'Importieren', danger: true,
    })) return;
    setBusy('commit');
    try {
      const d = await API.legacyCommit(kind, file, force);
      setResults((s) => ({ ...s, [kind]: d }));
      toast('Import abgeschlossen', 'success');
      onDone();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const wipe = async () => {
    if (busy) return;
    const label = kind === 'invoices' ? 'ALLE Rechnungen' : 'ALLE Belege/Ausgaben';
    if (!await confirmDialog({
      title: `${label} löschen?`,
      message: `Das löscht wirklich JEDE Rechnung${kind === 'vouchers' ? '/Ausgabe' : ''} dieser Firma unwiderruflich — nicht nur importierte. Nutze das nur für einen sauberen Neustart vor einem Re-Import. Es gibt kein Zurück.`,
      confirmLabel: 'Endgültig löschen', danger: true,
    })) return;
    setBusy('wipe');
    try {
      if (kind === 'invoices') {
        const d = await API.legacyWipeInvoices();
        toast(`${d.deleted} Rechnung(en) gelöscht`, 'success');
      } else {
        const d = await API.legacyWipeExpenses();
        toast(`${d.deleted_expenses} Ausgabe(n) und ${d.deleted_income} Einnahme(n) gelöscht`, 'success');
      }
      setPreviews((s) => ({ ...s, [kind]: null }));
      setResults((s) => ({ ...s, [kind]: null }));
      onDone();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  };

  const Stat = ({ label, value }) => (
    <div style={{ padding: '10px 12px', borderRadius: 12, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
      <div style={{ fontSize: 10.5, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</div>
      <div style={{ fontSize: 15, fontWeight: 600, marginTop: 2 }}>{value}</div>
    </div>
  );

  const Warnings = ({ list }) => !list || !list.length ? null : (
    <div style={{ marginTop: 14, padding: '10px 12px', borderRadius: 12, background: 'oklch(0.72 0.18 30 / 0.1)', border: '1px solid oklch(0.72 0.18 30 / 0.3)' }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{list.length} Hinweis(e)</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 140, overflowY: 'auto' }}>
        {list.map((w, i) => <div key={i} style={{ fontSize: 11.5, color: 'var(--fg-2)' }}>{w}</div>)}
      </div>
    </div>
  );

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 640, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.archive(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Altdaten-Import</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>

        <div style={{ display: 'flex', gap: 6, padding: '12px 24px 0' }}>
          {LEGACY_KINDS.map((k) => (
            <button key={k.id} onClick={() => setKind(k.id)} style={{
              padding: '8px 14px', borderRadius: 999, border: '1px solid var(--border)', fontFamily: 'inherit', fontSize: 13, cursor: 'pointer',
              background: kind === k.id ? 'var(--accent)' : 'var(--surface-hi)', color: kind === k.id ? '#fff' : 'var(--fg)',
            }}>{k.label}</button>
          ))}
        </div>

        <div style={{ padding: '16px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <div style={{ fontSize: 12.5, color: 'var(--fg-3)', lineHeight: 1.5 }}>{LEGACY_KINDS.find((k) => k.id === kind)?.desc}</div>

          <div style={{ padding: '10px 12px', borderRadius: 12, background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', alignItems: 'flex-start', gap: 10 }}>
            <span style={{ color: 'var(--fg-3)', flexShrink: 0, marginTop: 1 }}>{Ic.bolt(14)}</span>
            <div style={{ fontSize: 11.5, color: 'var(--fg-3)', lineHeight: 1.5 }}>
              „Schon vorhanden"/übersprungen kann zwei Gründe haben: (1) die Quelldatei enthält dieselbe Zeile
              wirklich doppelt (kommt in Altsystem-Exporten vor), oder (2) es liegen schon Ausgaben/Rechnungen
              im System (z. B. durch den automatischen Mail-Belege-Import). Für einen wirklich sauberen Neustart
              erst unten „Alles löschen", dann neu importieren.
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button onClick={() => inputRef.current?.click()} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: 12, border: '1px dashed var(--border-hi)', background: 'var(--surface)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, color: 'var(--fg-2)', flex: 1, minWidth: 0 }}>
              {Ic.upload(15)}
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{file ? file.name : 'CSV-Datei wählen…'}</span>
            </button>
            <Btn variant="glass" size="sm" disabled={!file || busy} onClick={loadPreview} icon={busy === 'preview' ? Ic.loader(14) : Ic.eye(14)}>Vorschau</Btn>
          </div>
          <input ref={inputRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={(e) => pick(e.target.files?.[0])}/>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--fg-2)', cursor: 'pointer' }}>
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}/>
            Duplikat-Prüfung überspringen (jede Zeile importieren, auch mögliche Dubletten)
          </label>

          {preview && kind === 'invoices' && (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
                <Stat label="Zeilen gesamt" value={preview.count}/>
                <Stat label="Neu" value={preview.new}/>
                <Stat label="Schon vorhanden" value={preview.existing}/>
                <Stat label="Bezahlt" value={preview.paid}/>
                <Stat label="Offen" value={preview.open}/>
                <Stat label="Summe (Brutto)" value={fmtEUR(preview.sum_gross)}/>
                <Stat label="Zeitraum" value={preview.min_date ? fmtDateShort(preview.min_date) + ' – ' + fmtDateShort(preview.max_date) : '—'}/>
              </div>
              <Warnings list={preview.warnings}/>
            </>
          )}

          {preview && kind === 'vouchers' && (
            <>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)' }}>Ausgaben</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
                <Stat label="Zeilen gesamt" value={preview.expenses.count}/>
                <Stat label="Neu" value={preview.expenses.new}/>
                <Stat label="Schon vorhanden" value={preview.expenses.existing}/>
                <Stat label="Bezahlt" value={preview.expenses.paid}/>
                <Stat label="Offen" value={preview.expenses.open}/>
                <Stat label="Summe (Brutto)" value={fmtEUR(preview.expenses.sum_gross)}/>
              </div>
              {preview.income.count > 0 && (
                <>
                  <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', marginTop: 4 }}>Als Einnahmen erkannt (Kategorie „Einnahmen/Erlöse")</div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8 }}>
                    <Stat label="Zeilen gesamt" value={preview.income.count}/>
                    <Stat label="Neu" value={preview.income.new}/>
                    <Stat label="Summe (Brutto)" value={fmtEUR(preview.income.sum_gross)}/>
                  </div>
                </>
              )}
              <Warnings list={preview.warnings}/>
            </>
          )}

          {result && (
            <div style={{ padding: '12px 14px', borderRadius: 12, background: 'oklch(0.7 0.15 165 / 0.12)', border: '1px solid oklch(0.7 0.15 165 / 0.3)', fontSize: 13 }}>
              {kind === 'invoices'
                ? <>{result.imported} Rechnung(en) importiert, {result.skipped} übersprungen (bereits vorhanden).</>
                : <>{result.imported_expenses} Ausgabe(n) und {result.imported_income} Einnahme(n) importiert, {result.skipped_expenses + result.skipped_income} übersprungen (bereits vorhanden).</>}
            </div>
          )}
        </div>

        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <Btn variant="danger" size="md" disabled={busy} onClick={wipe} icon={busy === 'wipe' ? Ic.loader(15) : Ic.trash(15)}>
            {kind === 'invoices' ? 'Alle Rechnungen löschen' : 'Alle Belege/Ausgaben löschen'}
          </Btn>
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn variant="ghost" onClick={onClose}>Schließen</Btn>
            <Btn variant="primary" disabled={!preview || busy} onClick={commit} icon={busy === 'commit' ? Ic.loader(15) : Ic.check(15)}>Jetzt importieren</Btn>
          </div>
        </div>
      </Glass>
    </div>
  );
}

function ImportModal({ onClose, onDone }) {
  const [step, setStep] = useState('file');
  const [columns, setColumns] = useState([]);
  const [rows, setRows] = useState([]);
  const [map, setMap] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const guess = (cols) => {
    const find = (...keys) => { for (let i = 0; i < cols.length; i++) { const h = cols[i].toLowerCase(); if (keys.some((k) => h.includes(k))) return String(i); } return ''; };
    const amtGross = find('brutto', 'gross', 'gesamt', 'summe', 'total');
    const amtNet = find('netto', 'net ');
    const kindCol = find('typ', 'art', 'type');
    return {
      kind: kindCol ? 'column' : 'expense', kindCol, incomeMatch: 'einnahme',
      date: find('datum', 'date'),
      amount: amtGross || amtNet || find('betrag', 'amount'),
      amountMode: amtNet && !amtGross ? 'net' : 'gross',
      rateCol: find('ust', 'mwst', 'steuer', 'satz', 'vat', '%'),
      rateDefault: 20,
      desc: find('beschreibung', 'text', 'bezeichnung', 'description', 'verwendung', 'zweck'),
      category: find('kategorie', 'category', 'konto'),
      categoryDefault: 'Import',
      partner: find('partner', 'kunde', 'lieferant', 'name', 'firma', 'empf'),
      number: find('belegnummer', 'rechnungsnummer', 'nummer', 'beleg', 'nr'),
    };
  };

  const onFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setBusy(true);
    try { const d = await API.importParse(file); setColumns(d.columns || []); setRows(d.rows || []); setMap(guess(d.columns || [])); setStep('map'); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(false); e.target.value = ''; }
  };

  const col = (i, row) => (i === '' || i == null) ? '' : (row[Number(i)] ?? '');
  const buildRecord = (row) => {
    let kind = 'expense';
    if (map.kind === 'income') kind = 'income';
    else if (map.kind === 'expense') kind = 'expense';
    else if (map.kind === 'column') { const v = col(map.kindCol, row).toLowerCase(); kind = (map.incomeMatch && v.includes(map.incomeMatch.toLowerCase())) ? 'income' : 'expense'; }
    const amount = parseNum(col(map.amount, row));
    const rate = map.rateCol !== '' ? parseNum(col(map.rateCol, row)) : Number(map.rateDefault) || 0;
    let net, gross;
    if (map.amountMode === 'net') { net = amount; gross = Math.round(net * (1 + rate / 100) * 100) / 100; }
    else { gross = amount; net = rate > 0 ? Math.round(gross / (1 + rate / 100) * 100) / 100 : gross; }
    return {
      kind, date: col(map.date, row),
      net, tax_rate: rate, gross,
      partner: col(map.partner, row) || null,
      description: col(map.desc, row) || null,
      category: col(map.category, row) || map.categoryDefault || 'Import',
      number: col(map.number, row) || null,
    };
  };

  const records = map ? rows.map(buildRecord) : [];
  const valid = records.filter((r) => r.gross > 0 || r.net > 0);
  const incomeN = valid.filter((r) => r.kind === 'income').length;
  const expenseN = valid.length - incomeN;

  const doImport = async () => {
    if (!valid.length) { toast('Keine gültigen Zeilen', 'error'); return; }
    setBusy(true);
    try { const r = await API.importCommit(valid); toast(`${r.imported} importiert (${r.income} Einnahmen, ${r.expense} Ausgaben)`, 'success'); onDone(); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };

  const sel = { height: 38, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer', width: '100%' };
  const colSelect = (key, label, opt = {}) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: opt.flex || 1, minWidth: opt.min || 130 }}>
      <span style={{ fontSize: 11.5, fontWeight: 540, color: 'var(--fg-2)' }}>{label}</span>
      <select value={map[key]} onChange={(e) => setMap({ ...map, [key]: e.target.value })} style={sel}>
        <option value="">{opt.none || '— keine —'}</option>
        {columns.map((c, i) => <option key={i} value={i}>{c || ('Spalte ' + (i + 1))}</option>)}
      </select>
    </label>
  );

  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: step === 'map' ? 820 : 460, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.fileGen(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>Alte Buchhaltung importieren</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>

        {step === 'file' ? (
          <div style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p style={{ fontSize: 13.5, color: 'var(--fg-2)', lineHeight: 1.6, margin: 0 }}>
              Lade deine CSV (z. B. DATEV-Liste oder Excel-Export). Im nächsten Schritt ordnest du die Spalten zu und siehst eine Vorschau, bevor importiert wird.
              Belegdateien legst du separat im DMS ab.
            </p>
            <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" onChange={onFile} style={{ display: 'none' }}/>
            <Btn variant="primary" size="lg" disabled={busy} icon={busy ? Ic.loader(15) : Ic.plus(15)} onClick={() => fileRef.current && fileRef.current.click()}>CSV auswählen</Btn>
          </div>
        ) : (
          <>
            <div style={{ padding: '16px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', letterSpacing: 0.5, textTransform: 'uppercase' }}>Spalten zuordnen</div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 150 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 540, color: 'var(--fg-2)' }}>Buchungstyp</span>
                  <select value={map.kind} onChange={(e) => setMap({ ...map, kind: e.target.value })} style={sel}>
                    <option value="expense">Alle als Ausgaben</option>
                    <option value="income">Alle als Einnahmen</option>
                    <option value="column">Aus Spalte bestimmen</option>
                  </select>
                </label>
                {map.kind === 'column' && colSelect('kindCol', 'Typ-Spalte')}
                {map.kind === 'column' && (
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 130 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 540, color: 'var(--fg-2)' }}>= Einnahme, wenn enthält</span>
                    <input value={map.incomeMatch} onChange={(e) => setMap({ ...map, incomeMatch: e.target.value })} aria-label="einnahme" placeholder="einnahme" style={{ ...sel, cursor: 'text' }}/>
                  </label>
                )}
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                {colSelect('date', 'Datum')}
                {colSelect('amount', 'Betrag')}
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, width: 120 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 540, color: 'var(--fg-2)' }}>Betrag ist</span>
                  <select value={map.amountMode} onChange={(e) => setMap({ ...map, amountMode: e.target.value })} style={sel}><option value="gross">brutto</option><option value="net">netto</option></select>
                </label>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                {colSelect('rateCol', 'USt-Satz (Spalte)')}
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, width: 130 }}>
                  <span style={{ fontSize: 11.5, fontWeight: 540, color: 'var(--fg-2)' }}>USt-Satz Standard</span>
                  <select value={map.rateDefault} onChange={(e) => setMap({ ...map, rateDefault: Number(e.target.value) })} style={sel}><option value={20}>20%</option><option value={13}>13%</option><option value={10}>10%</option><option value={0}>0%</option></select>
                </label>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                {colSelect('partner', 'Partner / Kunde')}
                {colSelect('desc', 'Beschreibung')}
                {colSelect('category', 'Kategorie')}
                {colSelect('number', 'Belegnummer')}
              </div>

              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)', letterSpacing: 0.5, textTransform: 'uppercase', marginTop: 4 }}>Vorschau ({valid.length} gültige Zeilen)</div>
              <div style={{ maxHeight: 240, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>
                <table style={{ width: '100%', fontSize: 11.5, borderCollapse: 'collapse' }}>
                  <thead><tr style={{ color: 'var(--fg-3)', textAlign: 'right', position: 'sticky', top: 0, background: 'var(--surface)' }}>
                    <th style={{ textAlign: 'left', fontWeight: 500, padding: '6px 8px' }}>Typ</th><th style={{ textAlign: 'left', fontWeight: 500 }}>Datum</th><th style={{ textAlign: 'left', fontWeight: 500 }}>Partner</th><th style={{ fontWeight: 500 }}>Satz</th><th style={{ fontWeight: 500 }}>Netto</th><th style={{ fontWeight: 500, padding: '6px 8px' }}>Brutto</th>
                  </tr></thead>
                  <tbody>{records.slice(0, 12).map((r, i) => (
                    <tr key={i} style={{ borderTop: '1px solid var(--border)', fontVariantNumeric: 'tabular-nums', opacity: (r.gross > 0 || r.net > 0) ? 1 : 0.4 }}>
                      <td style={{ padding: '5px 8px', color: r.kind === 'income' ? '#22c55e' : 'var(--fg-2)' }}>{r.kind === 'income' ? 'Einn.' : 'Ausg.'}</td>
                      <td>{r.date || '—'}</td><td style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.partner || '—'}</td>
                      <td style={{ textAlign: 'right', color: 'var(--fg-3)' }}>{r.tax_rate}%</td><td style={{ textAlign: 'right' }}>{fmtEUR(r.net)}</td><td style={{ textAlign: 'right', fontWeight: 600, padding: '5px 8px' }}>{fmtEUR(r.gross)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              {records.length > 12 && <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>… und {records.length - 12} weitere Zeilen</div>}
            </div>
            <div style={{ padding: '14px 24px', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{incomeN} Einnahmen · {expenseN} Ausgaben</span>
              <div style={{ flex: 1 }}/>
              <Btn variant="ghost" onClick={() => setStep('file')}>Zurück</Btn>
              <Btn variant="primary" disabled={busy || !valid.length} onClick={doImport} icon={busy ? Ic.loader(15) : Ic.check(15)}>{valid.length} importieren</Btn>
            </div>
          </>
        )}
      </Glass>
    </div>
  );
}

const MONTH_ABBR = ['Jän', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
const MONTH_FULL = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
function periodOpts(p) {
  if (!p || p === 'year') return {};
  if (p[0] === 'q') return { quarter: Number(p.slice(1)) };
  if (p[0] === 'm') return { month: Number(p.slice(1)) };
  return {};
}

// Maps the cash-basis report onto the Austrian UVA (U30) Kennzahlen so the
// figures can be typed straight into FinanzOnline. Click any amount to copy it.
/** Downloads the U30 file; errors (e.g. no Steuernummer) come back as JSON and are shown instead. */
async function downloadUvaXml(href) {
  try {
    const r = await fetch(href);
    if ((r.headers.get('Content-Type') || '').includes('json')) { const d = await r.json(); toast(d.error || 'Fehler', 'error'); return; }
    const hint = decodeURIComponent(r.headers.get('X-Uva-Hinweis') || '');
    const name = ((r.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/) || [])[1] || 'U30.xml';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob()); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(hint || 'Datei gespeichert: in FinanzOnline unter Eingaben → Erklärungen → Übermittlung hochladen', hint ? 'error' : 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function UvaPreview({ data, onDrilldown, xmlUrl }) {
  const KZ_BASE = { 20: '022', 10: '029', 13: '006' }; // Bemessungsgrundlage per rate
  const copy = (n) => {
    const s = Number(n || 0).toFixed(2).replace('.', ',');
    if (navigator.clipboard) navigator.clipboard.writeText(s).then(() => toast('Kopiert: ' + s, 'success')).catch(() => {});
  };
  const amount = (n, bold) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontVariantNumeric: 'tabular-nums', fontWeight: bold ? 700 : 500 }}>
      {fmtEUR(n)}
      <button onClick={(e) => { e.stopPropagation(); copy(n); }} title="Zum Abtippen kopieren" style={{ display: 'inline-flex', padding: 2, border: 'none', background: 'none', color: 'var(--fg-4)', cursor: 'pointer' }}>{Ic.copy(11)}</button>
    </span>
  );
  const kz = (code) => <span style={{ display: 'inline-block', minWidth: 42, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--accent)', fontWeight: 700 }}>KZ {code}</span>;
  const rows = (data.income_by_rate || []).filter((r) => r.net > 0 || r.tax > 0);
  const incUst = data.income_ust || data.income;
  const ustTotal = incUst.tax;
  const vst = data.expense.vst;
  const zahllast = data.ust_zahllast;
  const soll = data.ust_method !== 'ist';
  const r = (label, code, base, ust, bold, onClick) => (
    <tr onClick={onClick} style={{ borderTop: '1px solid var(--border)', cursor: onClick ? 'pointer' : 'default' }}
      onMouseEnter={onClick ? (e) => { e.currentTarget.style.background = 'var(--surface-hi)'; } : undefined}
      onMouseLeave={onClick ? (e) => { e.currentTarget.style.background = 'none'; } : undefined}>
      <td style={{ padding: '7px 0' }}>{code ? kz(code) : <span style={{ display: 'inline-block', minWidth: 42 }}/>}<span style={{ fontWeight: bold ? 700 : 500 }}>{label}</span></td>
      <td style={{ textAlign: 'right' }}>{base != null ? amount(base, bold) : ''}</td>
      <td style={{ textAlign: 'right' }}>{ust != null ? amount(ust, bold) : ''}</td>
    </tr>
  );
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px', marginBottom: 28 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <div style={{ fontSize: 14, fontWeight: 700, fontFamily: 'var(--font-display)' }}>UVA-Vorschau (FinanzOnline)</div>
        <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, padding: '2px 7px', borderRadius: 999, background: 'var(--accent-grad)', color: '#fff' }}>AT · U30</span>
        <span style={{ flex: 1 }}/>
        {xmlUrl ? <Btn variant="glass" size="sm" icon={Ic.download(13)} onClick={() => downloadUvaXml(xmlUrl)}>XML für FinanzOnline</Btn>
          : <span style={{ fontSize: 11.5, color: 'var(--fg-4)' }}>Für die XML-Datei einen Monat oder ein Quartal wählen</span>}
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 14 }}>
        Umsatzsteuervoranmeldung {data.period ? '· ' + data.period.label : ''} · Basis: {soll ? 'Soll (Rechnungs-/Leistungsdatum)' : 'Ist (Zahldatum)'} · Zeile anklicken für die einzelnen Rechnungen/Belege, {Ic.copy(10)} zum Kopieren
      </div>
      <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
        <thead>
          <tr style={{ color: 'var(--fg-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
            <th style={{ textAlign: 'left', fontWeight: 500, paddingBottom: 6 }}>Kennzahl</th>
            <th style={{ textAlign: 'right', fontWeight: 500 }}>Bemessungsgrundlage</th>
            <th style={{ textAlign: 'right', fontWeight: 500 }}>Umsatzsteuer</th>
          </tr>
        </thead>
        <tbody>
          {r('Gesamtbetrag Bemessungsgrundlage', '000', incUst.net, null, true)}
          {rows.map((x) => r((x.rate === 20 ? 'Normalsteuersatz' : x.rate === 10 ? 'Ermäßigt' : x.rate === 13 ? 'Ermäßigt' : 'Sonstiger Satz') + ' ' + x.rate + ' %', KZ_BASE[x.rate], x.net, x.tax, false, onDrilldown && (() => onDrilldown(x.rate, false, x.tax))))}
          {r('Summe Umsatzsteuer', null, null, ustTotal, true)}
          {r('Gesamtbetrag der Vorsteuern', '060', null, vst, false, onDrilldown && (() => onDrilldown(null, true, vst)))}
          <tr style={{ borderTop: '2px solid var(--border-hi)' }}>
            <td style={{ padding: '9px 0' }}>{kz('095')}<span style={{ fontWeight: 700 }}>{zahllast >= 0 ? 'Vorauszahlung (Zahllast)' : 'Überschuss (Gutschrift)'}</span></td>
            <td/>
            <td style={{ textAlign: 'right' }}>{amount(Math.abs(zahllast), true)}</td>
          </tr>
        </tbody>
      </table>
      <div style={{ fontSize: 10.5, color: 'var(--fg-4)', marginTop: 10 }}>
        Hinweis: Vorschau auf {soll ? 'Soll' : 'Ist'}-Basis. Reverse-Charge, ig. Erwerbe/Lieferungen und steuerfreie Umsätze sind nicht berücksichtigt — bei Bedarf manuell ergänzen.
      </div>
    </div>
  );
}

// Jährliche Ausgaben-Kennzahlen für die Beilage E1a (Einkommensteuererklärung).
// Kategorie → Kennzahl ist ein Transkriptions-Hinweis, keine geprüfte Steuerberatung.
function E1aPreview({ data, onDrilldown }) {
  const copy = (n) => {
    const s = Number(n || 0).toFixed(2).replace('.', ',');
    if (navigator.clipboard) navigator.clipboard.writeText(s).then(() => toast('Kopiert: ' + s, 'success')).catch(() => {});
  };
  const rows = (data.expense_by_kz || []).filter((r) => r.net !== 0);
  const total = rows.reduce((a, r) => a + r.net, 0);
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '16px 18px', marginBottom: 28 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <div style={{ fontSize: 14, fontWeight: 700, fontFamily: 'var(--font-display)' }}>E1a-Vorschau (Einkommensteuer)</div>
        <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.4, padding: '2px 7px', borderRadius: 999, background: 'var(--accent-grad)', color: '#fff' }}>AT · E1a</span>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 14 }}>
        Betriebsausgaben {data.period ? '· ' + data.period.label : ''} nach Kennzahl (netto, Zahldatum) · Zeile anklicken für die einzelnen Belege
      </div>
      {rows.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Keine Ausgaben im Zeitraum.</div> : (
        <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ color: 'var(--fg-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
              <th style={{ textAlign: 'left', fontWeight: 500, paddingBottom: 6 }}>Kennzahl</th>
              <th style={{ textAlign: 'right', fontWeight: 500 }}>Betrag (netto)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.kz} onClick={() => onDrilldown && onDrilldown(r.kz, r.label, r.net)} style={{ borderTop: '1px solid var(--border)', cursor: onDrilldown ? 'pointer' : 'default' }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hi)'; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}>
                <td style={{ padding: '7px 0' }}>
                  <span style={{ display: 'inline-block', minWidth: 46, fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--accent)', fontWeight: 700 }}>KZ {r.kz}</span>
                  <span>{r.label}</span>
                </td>
                <td style={{ textAlign: 'right' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontVariantNumeric: 'tabular-nums' }}>
                    {fmtEUR(r.net)}
                    <button onClick={(e) => { e.stopPropagation(); copy(r.net); }} title="Zum Abtippen kopieren" style={{ display: 'inline-flex', padding: 2, border: 'none', background: 'none', color: 'var(--fg-4)', cursor: 'pointer' }}>{Ic.copy(11)}</button>
                  </span>
                </td>
              </tr>
            ))}
            <tr style={{ borderTop: '2px solid var(--border-hi)' }}>
              <td style={{ padding: '9px 0', fontWeight: 700 }}>Summe Betriebsausgaben</td>
              <td style={{ textAlign: 'right', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(total)}</td>
            </tr>
          </tbody>
        </table>
      )}
      <div style={{ fontSize: 10.5, color: 'var(--fg-4)', marginTop: 10 }}>
        Hinweis: Kategorie-zu-Kennzahl-Zuordnung ist ein Ausfüll-Hinweis, keine geprüfte Steuerberatung — bitte vor dem Absenden mit dem aktuellen Formular/Steuerberater abgleichen.
        Einnahmenseitige Kennzahlen (Betriebseinnahmen) sind hier nicht abgebildet.
      </div>
    </div>
  );
}

function AuswertungView({ data, year, onYear, period, onPeriod }) {
  const card = (label, value, sub, accent) => (
    <div style={{ padding: '14px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', position: 'relative', overflow: 'hidden' }}>
      {accent && <div style={{ position: 'absolute', inset: 0, background: 'var(--accent-grad)', opacity: 0.08 }}/>}
      <div style={{ fontSize: 11, color: 'var(--fg-3)', marginBottom: 4, position: 'relative' }}>{label}</div>
      <div style={{ fontSize: 20, fontFamily: 'var(--font-display)', fontWeight: 600, letterSpacing: -0.5, position: 'relative' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 2, position: 'relative' }}>{sub}</div>}
    </div>
  );
  const pct = (r) => r + ' %';
  const [drill, setDrill] = useState(null); // { title, sumLabel, sumValue, rows, isExpense }

  // Quarter sums from monthly.
  const quarters = [0, 0, 0, 0];
  if (data) data.monthly.forEach((m) => { quarters[Math.floor((m.month - 1) / 3)] += m.profit; });
  const maxCust = data && data.by_customer.length ? Math.max(...data.by_customer.map((c) => c.net), 1) : 1;
  const maxMonth = data ? Math.max(1, ...data.monthly.map((m) => Math.max(m.income_net, m.expense_net))) : 1;

  const openRateDrilldown = (rate, isExpense, sumValue) => {
    const src = isExpense ? (data.expense_tx || []) : (data.income_tx || []);
    const rows = rate == null ? src : src.filter((r) => Math.round(r.rate) === Math.round(rate));
    setDrill({
      title: rate == null ? `Alle ${isExpense ? 'Belege (Vorsteuer)' : 'Rechnungen (Umsatzsteuer)'}` : `Mit ${rate} % ${isExpense ? 'Vorsteuer' : 'Umsatzsteuer'}`,
      sumLabel: isExpense ? 'eine Vorsteuer' : 'eine Umsatzsteuer',
      sumValue, rows, isExpense,
    });
  };

  const openKzDrilldown = (kz, label, sumValue) => {
    const rows = (data.expense_tx || []).filter((r) => r.kz === kz);
    setDrill({ title: `KZ ${kz} · ${label}`, sumLabel: 'eine Ausgabensumme', sumValue, rows, isExpense: true });
  };

  return (
    <div style={{ maxWidth: 900 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 20, flexWrap: 'wrap' }}>
        <IconBtn size={34} title="Vorjahr" onClick={() => onYear(-1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(16)}</IconBtn>
        <div style={{ fontSize: 18, fontWeight: 600, fontFamily: 'var(--font-display)', minWidth: 64, textAlign: 'center' }}>{year}</div>
        <IconBtn size={34} title="Folgejahr" onClick={() => onYear(1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronR(16)}</IconBtn>
        <select value={period} onChange={(e) => onPeriod(e.target.value)} style={{ height: 34, padding: '0 12px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' }}>
          <option value="year">Gesamtes Jahr</option>
          <optgroup label="Quartal">{[1, 2, 3, 4].map((q) => <option key={'q' + q} value={'q' + q}>Q{q}</option>)}</optgroup>
          <optgroup label="Monat">{MONTH_FULL.map((m, i) => <option key={'m' + (i + 1)} value={'m' + (i + 1)}>{m}</option>)}</optgroup>
        </select>
        <span style={{ fontSize: 11.5, color: 'var(--fg-3)', marginLeft: 6 }}>Basis: Zahldatum (EÜR){data && data.period ? ' · ' + data.period.label : ''}</span>
      </div>

      {!data ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div> : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 14 }}>
            {card('Einnahmen (netto)', fmtEUR(data.income.net), data.income.count + ' Rechnungen')}
            {card('Ausgaben (netto)', fmtEUR(data.expense.net), data.expense.count + ' Belege')}
            {card('Gewinn', fmtEUR(data.profit), 'vor Steuern', true)}
            {card('USt-Zahllast', fmtEUR(data.ust_zahllast), 'USt − Vorsteuer')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 28 }}>
            {card('Offen', fmtEUR(data.open.total), data.open.count + ' Rechnungen')}
            {card('Überfällig', fmtEUR(data.overdue.total), data.overdue.count + ' Rechnungen')}
            {card('MRR', fmtEUR(data.recurring.mrr), data.recurring.active + ' aktive Abos')}
            {card('ARR', fmtEUR(data.recurring.arr), 'hochgerechnet')}
          </div>

          {/* Gegenrechnung */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16, marginBottom: 28 }}>
            <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 18px' }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Ergebnis {data.period ? '· ' + data.period.label : ''}</div>
              {[['Einnahmen (netto)', data.income.net], ['− Ausgaben (netto)', -data.expense.net]].map((r, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '3px 0', color: 'var(--fg-2)' }}><span>{r[0]}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(r[1])}</span></div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 700, marginTop: 6, paddingTop: 8, borderTop: '1px solid var(--border)' }}><span>= Gewinn</span><span style={{ fontVariantNumeric: 'tabular-nums', color: data.profit < 0 ? '#ef4444' : 'var(--fg)' }}>{fmtEUR(data.profit)}</span></div>
            </div>
            <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 18px' }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Umsatzsteuer-Zahllast <span style={{ fontWeight: 400, color: 'var(--fg-3)', fontSize: 11 }}>({data.ust_method === 'ist' ? 'Ist' : 'Soll'})</span></div>
              {[['Umsatzsteuer (Einnahmen)', (data.income_ust || data.income).tax], ['− Vorsteuer (Ausgaben)', -data.expense.vst]].map((r, i) => (
                <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '3px 0', color: 'var(--fg-2)' }}><span>{r[0]}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(r[1])}</span></div>
              ))}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 700, marginTop: 6, paddingTop: 8, borderTop: '1px solid var(--border)' }}><span>= Zahllast</span><span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--accent)' }}>{fmtEUR(data.ust_zahllast)}</span></div>
            </div>
          </div>

          {/* USt / Vorsteuer per rate — click a row for the underlying documents */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginBottom: 28 }}>
            <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px' }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Umsatzsteuer (Einnahmen)</div>
              {data.income_by_rate.length === 0 ? <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Keine Daten</div> : (
                <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse' }}>
                  <thead><tr style={{ color: 'var(--fg-3)', textAlign: 'right' }}><th style={{ textAlign: 'left', fontWeight: 500, paddingBottom: 6 }}>Satz</th><th style={{ fontWeight: 500 }}>Netto</th><th style={{ fontWeight: 500 }}>Brutto</th><th style={{ fontWeight: 500 }}>USt</th><th/></tr></thead>
                  <tbody>{data.income_by_rate.map((r) => (
                    <tr key={r.rate} onClick={() => openRateDrilldown(r.rate, false, r.tax)} style={{ fontVariantNumeric: 'tabular-nums', cursor: 'pointer' }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hi)'; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}>
                      <td style={{ padding: '5px 0' }}>{pct(r.rate)}</td><td style={{ textAlign: 'right' }}>{fmtEUR(r.net)}</td><td style={{ textAlign: 'right', color: 'var(--fg-3)' }}>{fmtEUR(r.gross)}</td><td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtEUR(r.tax)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--fg-4)', paddingLeft: 6 }}>{Ic.chevronR(11)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
            </div>
            <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px' }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Vorsteuer (Ausgaben)</div>
              {data.expense_by_rate.length === 0 ? <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Keine Daten</div> : (
                <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse' }}>
                  <thead><tr style={{ color: 'var(--fg-3)', textAlign: 'right' }}><th style={{ textAlign: 'left', fontWeight: 500, paddingBottom: 6 }}>Satz</th><th style={{ fontWeight: 500 }}>Netto</th><th style={{ fontWeight: 500 }}>Brutto</th><th style={{ fontWeight: 500 }}>Vorsteuer</th><th/></tr></thead>
                  <tbody>{data.expense_by_rate.map((r) => (
                    <tr key={r.rate} onClick={() => openRateDrilldown(r.rate, true, r.vst)} style={{ fontVariantNumeric: 'tabular-nums', cursor: 'pointer' }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hi)'; }} onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}>
                      <td style={{ padding: '5px 0' }}>{pct(r.rate)}{r.tax_nondeduct > 0 ? ' *' : ''}</td><td style={{ textAlign: 'right' }}>{fmtEUR(r.net)}</td><td style={{ textAlign: 'right', color: 'var(--fg-3)' }}>{fmtEUR(r.gross)}</td><td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtEUR(r.vst)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--fg-4)', paddingLeft: 6 }}>{Ic.chevronR(11)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
              {data.expense_by_rate.some((r) => r.tax_nondeduct > 0) && <div style={{ fontSize: 10.5, color: 'var(--fg-4)', marginTop: 8 }}>* enthält nicht abzugsfähige Beträge (nicht in Vorsteuer)</div>}
            </div>
          </div>

          {/* UVA-Vorschau (FinanzOnline, AT) */}
          <UvaPreview data={data} onDrilldown={openRateDrilldown} xmlUrl={(period && period !== 'year') ? API.uvaXmlUrl(year, periodOpts(period)) : null}/>

          {/* E1a-Vorschau (Einkommensteuererklärung) — nur bei ganzjähriger Ansicht sinnvoll */}
          {!data.period.month && !data.period.quarter && (
            <E1aPreview data={data} onDrilldown={openKzDrilldown}/>
          )}

          {/* Quarters */}
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>Gewinn pro Quartal</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginBottom: 28 }}>
            {quarters.map((q, i) => (
              <div key={i} style={{ padding: '12px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>Q{i + 1}</div>
                <div style={{ fontSize: 16, fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: q < 0 ? '#ef4444' : 'var(--fg)' }}>{fmtEUR(q)}</div>
              </div>
            ))}
          </div>

          {/* Monthly bars */}
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 12 }}>Monatsverlauf (netto)</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 130, marginBottom: 6 }}>
            {data.monthly.map((m) => (
              <div key={m.month} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, height: '100%', justifyContent: 'flex-end' }} title={`${MONTH_ABBR[m.month - 1]}: +${fmtEUR(m.income_net)} / −${fmtEUR(m.expense_net)}`}>
                <div style={{ width: '100%', display: 'flex', gap: 2, alignItems: 'flex-end', height: '100%' }}>
                  <div style={{ flex: 1, height: (m.income_net / maxMonth * 100) + '%', background: 'var(--accent)', borderRadius: '3px 3px 0 0', minHeight: m.income_net > 0 ? 2 : 0 }}/>
                  <div style={{ flex: 1, height: (m.expense_net / maxMonth * 100) + '%', background: 'var(--fg-4)', borderRadius: '3px 3px 0 0', minHeight: m.expense_net > 0 ? 2 : 0 }}/>
                </div>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 28 }}>
            {data.monthly.map((m) => <div key={m.month} style={{ flex: 1, textAlign: 'center', fontSize: 9.5, color: 'var(--fg-4)' }}>{MONTH_ABBR[m.month - 1]}</div>)}
          </div>

          {/* Revenue per customer */}
          <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 12 }}>Umsatz pro Kunde (netto, bezahlt)</div>
          {data.by_customer.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Keine bezahlten Rechnungen in {year}.</div> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {data.by_customer.map((c, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{ width: 150, fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 0 }}>{c.name}</div>
                  <div style={{ flex: 1, height: 18, borderRadius: 5, background: 'var(--surface-hi)', overflow: 'hidden' }}>
                    <div style={{ width: (c.net / maxCust * 100) + '%', height: '100%', background: 'var(--accent-grad)', minWidth: 2 }}/>
                  </div>
                  <div style={{ width: 100, textAlign: 'right', fontSize: 12.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>{fmtEUR(c.net)}</div>
                </div>
              ))}
            </div>
          )}

          {/* Individual bookings */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16, marginTop: 28 }}>
            {txTable('Einnahmen', data.income_tx, false)}
            {txTable('Ausgaben', data.expense_tx, true)}
          </div>
        </>
      )}
      {drill && <RateDrilldownModal {...drill} onClose={() => setDrill(null)}/>}
    </div>
  );
}

function txTable(title, rows, isExpense) {
  const total = (rows || []).reduce((a, r) => a + r.net, 0);
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)' }}>{title}</span>
        <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{(rows || []).length} · netto <strong style={{ color: 'var(--fg-2)', fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(total)}</strong></span>
      </div>
      {(!rows || rows.length === 0) ? <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Keine Buchungen im Zeitraum.</div> : (
        <div style={{ maxHeight: 320, overflowY: 'auto' }}>
          <table style={{ width: '100%', fontSize: 11.5, borderCollapse: 'collapse' }}>
            <thead><tr style={{ color: 'var(--fg-3)', textAlign: 'right', position: 'sticky', top: 0, background: 'var(--surface)' }}>
              <th style={{ textAlign: 'left', fontWeight: 500, padding: '0 0 6px' }}>Datum</th>
              <th style={{ textAlign: 'left', fontWeight: 500 }}>Beleg / Partner</th>
              <th style={{ fontWeight: 500 }}>Satz</th>
              <th style={{ fontWeight: 500 }}>Netto</th>
              <th style={{ fontWeight: 500 }}>{isExpense ? 'VSt' : 'USt'}</th>
              <th style={{ fontWeight: 500 }}>Brutto</th>
            </tr></thead>
            <tbody>{rows.map((r, i) => (
              <tr key={i} style={{ fontVariantNumeric: 'tabular-nums', borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: '4px 0', color: 'var(--fg-3)', whiteSpace: 'nowrap' }}>{fmtDateShort(r.date)}</td>
                <td style={{ maxWidth: 130, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(r.ref ? r.ref + ' · ' : '') + (r.partner || '')}{isExpense && r.deductible === 0 ? ' (o. VSt)' : ''}</td>
                <td style={{ textAlign: 'right', color: 'var(--fg-3)' }}>{r.rate}%</td>
                <td style={{ textAlign: 'right' }}>{fmtEUR(r.net)}</td>
                <td style={{ textAlign: 'right', color: 'var(--fg-3)' }}>{fmtEUR(r.tax)}</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtEUR(r.gross)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// Click-through detail, SevDesk-style: "Mit X% Umsatzsteuer" → every underlying document.
function RateDrilldownModal({ title, sumLabel, sumValue, rows, isExpense, onClose }) {
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '86vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>{title}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '14px 24px', borderBottom: '1px solid var(--border)', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
          Folgende {isExpense ? 'Belege' : 'Rechnungen'} beinhalten Positionen mit dieser Besteuerung.
          In Summe ergibt sich dadurch {sumLabel} von <strong>{fmtEUR(sumValue)}</strong>.
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 24px 18px' }}>
          {(!rows || rows.length === 0) ? <div style={{ padding: '20px 0', color: 'var(--fg-3)', fontSize: 13 }}>Keine Buchungen.</div> : (
            <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
              <thead><tr style={{ color: 'var(--fg-3)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                <th style={{ textAlign: 'left', fontWeight: 500, padding: '10px 0 8px' }}>Dokument</th>
                <th style={{ textAlign: 'left', fontWeight: 500 }}>Datum</th>
                <th style={{ textAlign: 'right', fontWeight: 500 }}>Netto</th>
                <th style={{ textAlign: 'right', fontWeight: 500 }}>Brutto</th>
                <th style={{ textAlign: 'right', fontWeight: 500 }}>{isExpense ? 'Vorsteuer' : 'Steuer'}</th>
              </tr></thead>
              <tbody>{rows.map((r, i) => (
                <tr key={i} style={{ borderTop: '1px solid var(--border)', fontVariantNumeric: 'tabular-nums' }}>
                  <td style={{ padding: '9px 0', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {(isExpense ? 'Beleg ' : 'Rechnung ') + (r.ref || '')}
                    {r.partner ? <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>{r.partner}</div> : null}
                  </td>
                  <td style={{ color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>{fmtDateShort(r.date)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtEUR(r.net)}</td>
                  <td style={{ textAlign: 'right' }}>{fmtEUR(r.gross)}</td>
                  <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtEUR(r.tax)}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      </Glass>
    </div>
  );
}

function DoppikView() {
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [period, setPeriod] = useState('year');
  const [sub, setSub] = useState('journal');
  const [data, setData] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [entryModal, setEntryModal] = useState(false);

  useEffect(() => { API.ledgerAccounts().then((d) => setAccounts(d.accounts || [])).catch(() => {}); }, []);
  const load = useCallback(() => {
    setData(null);
    const o = periodOpts(period);
    const p = sub === 'journal' ? API.ledgerJournal(year, o)
      : sub === 'guv' ? API.ledgerGuv(year, o)
      : sub === 'salden' ? API.ledgerBalances(year, o)
      : sub === 'balance' ? API.ledgerBalanceSheet(year)
      : API.ledgerAccounts();
    p.then((d) => setData(d)).catch((e) => { toast(e.message, 'error'); setData({}); });
  }, [sub, year, period]);
  useEffect(() => { load(); }, [load]);

  const subs = [{ id: 'journal', label: 'Journal' }, { id: 'guv', label: 'GuV' }, { id: 'balance', label: 'Bilanz' }, { id: 'salden', label: 'Saldenliste' }, { id: 'accounts', label: 'Konten' }];
  const reloadAccounts = () => API.ledgerAccounts().then((d) => setAccounts(d.accounts || []));

  const sel = { height: 32, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer' };
  return (
    <div style={{ maxWidth: 900 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        <IconBtn size={32} onClick={() => setYear((y) => y - 1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(15)}</IconBtn>
        <div style={{ fontSize: 16, fontWeight: 600, fontFamily: 'var(--font-display)', minWidth: 52, textAlign: 'center' }}>{year}</div>
        <IconBtn size={32} onClick={() => setYear((y) => y + 1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronR(15)}</IconBtn>
        {sub !== 'balance' && sub !== 'accounts' && (
          <select value={period} onChange={(e) => setPeriod(e.target.value)} style={sel}>
            <option value="year">Ganzes Jahr</option>
            <optgroup label="Quartal">{[1, 2, 3, 4].map((q) => <option key={'q' + q} value={'q' + q}>Q{q}</option>)}</optgroup>
            <optgroup label="Monat">{MONTH_FULL.map((m, i) => <option key={'m' + (i + 1)} value={'m' + (i + 1)}>{m}</option>)}</optgroup>
          </select>
        )}
        <div style={{ flex: 1 }}/>
        {sub === 'journal' && <Btn variant="glass" size="sm" icon={Ic.download(13)} onClick={() => { window.location.href = API.ledgerDatevUrl(year, periodOpts(period)); }}>DATEV</Btn>}
        {sub === 'journal' && <Btn variant="primary" size="sm" icon={Ic.plus(13)} onClick={() => setEntryModal(true)}>Buchung</Btn>}
        {sub === 'accounts' && <Btn variant="primary" size="sm" icon={Ic.plus(13)} onClick={() => setEntryModal('account')}>Konto</Btn>}
      </div>

      <div className="no-scrollbar" style={{ overflowX: 'auto', marginBottom: 18 }}>
        <div style={{ display: 'inline-flex', gap: 4, padding: 4, width: 'max-content', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          {subs.map((s) => { const on = sub === s.id; return <button key={s.id} onClick={() => setSub(s.id)} style={{ height: 30, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540, whiteSpace: 'nowrap', background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)' }}>{s.label}</button>; })}
        </div>
      </div>

      {data === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div> : (
        <>
          {sub === 'journal' && <LedgerJournal data={data}/>}
          {sub === 'guv' && <LedgerGuv data={data}/>}
          {sub === 'balance' && <LedgerBalanceSheet data={data}/>}
          {sub === 'salden' && <LedgerSalden data={data}/>}
          {sub === 'accounts' && <LedgerAccounts accounts={accounts} onReload={reloadAccounts}/>}
        </>
      )}

      {entryModal === true && <LedgerEntryModal accounts={accounts} onClose={() => setEntryModal(false)} onSaved={() => { setEntryModal(false); load(); }}/>}
      {entryModal === 'account' && <LedgerAccountModal onClose={() => setEntryModal(false)} onSaved={() => { setEntryModal(false); reloadAccounts(); }}/>}
    </div>
  );
}

function LedgerJournal({ data }) {
  const entries = data.entries || [];
  if (!entries.length) return <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Keine Buchungen im Zeitraum.</div>;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {entries.map((e, i) => (
        <div key={i} style={{ borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '10px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <span style={{ fontSize: 11.5, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums' }}>{fmtDateShort(e.date)}</span>
            <span style={{ fontSize: 13, fontWeight: 540, flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.description || e.ref}</span>
            {e.ref && <span style={{ fontSize: 10.5, color: 'var(--fg-4)' }}>{e.ref}</span>}
          </div>
          <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }}>
            <tbody>{e.lines.map((l, j) => (
              <tr key={j}>
                <td style={{ width: 56, color: 'var(--fg-3)' }}>{l.account}</td>
                <td style={{ color: 'var(--fg-2)' }}>{l.name}</td>
                <td style={{ textAlign: 'right', width: 100, color: l.debit > 0 ? 'var(--fg)' : 'var(--fg-4)' }}>{l.debit > 0 ? fmtEUR(l.debit) : '—'}</td>
                <td style={{ textAlign: 'right', width: 100, color: l.credit > 0 ? 'var(--fg)' : 'var(--fg-4)' }}>{l.credit > 0 ? fmtEUR(l.credit) : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ))}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 24, padding: '8px 14px', fontSize: 12.5, color: 'var(--fg-2)', fontVariantNumeric: 'tabular-nums' }}>
        <span>Soll: <strong>{fmtEUR(data.totals?.debit || 0)}</strong></span>
        <span>Haben: <strong>{fmtEUR(data.totals?.credit || 0)}</strong></span>
      </div>
    </div>
  );
}

function LedgerGuv({ data }) {
  const blk = (title, rows) => (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px' }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>{title}</div>
      {rows.length === 0 ? <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>—</div> : rows.map((r) => (
        <div key={r.account} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '3px 0', fontVariantNumeric: 'tabular-nums' }}>
          <span style={{ color: 'var(--fg-2)' }}><span style={{ color: 'var(--fg-4)' }}>{r.account}</span> {r.name}</span><span>{fmtEUR(r.amount)}</span>
        </div>
      ))}
    </div>
  );
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16, marginBottom: 16 }}>
        {blk('Erlöse', data.income || [])}
        {blk('Aufwände', data.expense || [])}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 24, fontSize: 14, fontVariantNumeric: 'tabular-nums' }}>
        <span style={{ color: 'var(--fg-3)' }}>Erlöse {fmtEUR(data.total_income || 0)} − Aufwand {fmtEUR(data.total_expense || 0)} =</span>
        <strong style={{ color: (data.result || 0) < 0 ? '#ef4444' : 'var(--accent)' }}>Ergebnis {fmtEUR(data.result || 0)}</strong>
      </div>
    </div>
  );
}

function LedgerBalanceSheet({ data }) {
  const side = (title, rows, total) => (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px' }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10 }}>{title}</div>
      {rows.map((r) => (
        <div key={r.account} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '3px 0', fontVariantNumeric: 'tabular-nums' }}>
          <span style={{ color: 'var(--fg-2)' }}><span style={{ color: 'var(--fg-4)' }}>{r.account}</span> {r.name}</span><span>{fmtEUR(r.amount)}</span>
        </div>
      ))}
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, fontWeight: 700, marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', fontVariantNumeric: 'tabular-nums' }}><span>Summe</span><span>{fmtEUR(total)}</span></div>
    </div>
  );
  const passiva = [...(data.liabilities || []), ...(data.equity || [])];
  return (
    <div>
      <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 12 }}>Stichtag {fmtDateShort(data.as_of)} · Jahresergebnis {fmtEUR(data.result || 0)}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 16 }}>
        {side('Aktiva', data.assets || [], data.total_assets || 0)}
        {side('Passiva (Verbindl. + Eigenkapital)', passiva, data.total_equity_liabilities || 0)}
      </div>
    </div>
  );
}

function LedgerSalden({ data }) {
  const rows = data.accounts || data.rows || [];
  return (
    <div style={{ borderRadius: 'var(--r-lg)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '14px 16px', overflowX: 'auto' }}>
      <table style={{ width: '100%', fontSize: 12.5, borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums', minWidth: 460 }}>
        <thead><tr style={{ color: 'var(--fg-3)', textAlign: 'right' }}>
          <th style={{ textAlign: 'left', fontWeight: 500, padding: '0 0 8px' }}>Konto</th><th style={{ textAlign: 'left', fontWeight: 500 }}>Bezeichnung</th><th style={{ fontWeight: 500 }}>Soll</th><th style={{ fontWeight: 500 }}>Haben</th><th style={{ fontWeight: 500 }}>Saldo</th>
        </tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.account} style={{ borderTop: '1px solid var(--border)' }}>
            <td style={{ color: 'var(--fg-3)', padding: '4px 0' }}>{r.account}</td><td>{r.name}</td>
            <td style={{ textAlign: 'right' }}>{fmtEUR(r.debit)}</td><td style={{ textAlign: 'right' }}>{fmtEUR(r.credit)}</td>
            <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtEUR(r.balance)}</td>
          </tr>
        ))}</tbody>
        <tfoot><tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700 }}>
          <td colSpan={2} style={{ padding: '6px 0' }}>Summe</td><td style={{ textAlign: 'right' }}>{fmtEUR(data.totals?.debit || 0)}</td><td style={{ textAlign: 'right' }}>{fmtEUR(data.totals?.credit || 0)}</td><td/>
        </tr></tfoot>
      </table>
    </div>
  );
}

function LedgerAccounts({ accounts, onReload }) {
  const TYPE_DE = { asset: 'Aktiva', liability: 'Passiva', equity: 'Eigenkapital', income: 'Erlös', expense: 'Aufwand' };
  const del = async (a) => { try { await API.deleteLedgerAccount(a.number); onReload(); } catch (e) { toast(e.message, 'error'); } };
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 }}>
      {accounts.map((a) => (
        <div key={a.number} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '9px 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
          <span style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: 'var(--fg-3)', width: 44 }}>{a.number}</span>
          <span style={{ flex: 1, fontSize: 13 }}>{a.name}</span>
          <span style={{ fontSize: 10.5, color: 'var(--fg-3)', padding: '2px 7px', borderRadius: 999, background: 'var(--surface-hi)' }}>{TYPE_DE[a.type] || a.type}</span>
          <span onClick={() => del(a)} title="Entfernen" style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.close(13)}</span>
        </div>
      ))}
    </div>
  );
}

function LedgerAccountModal({ onClose, onSaved }) {
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState('expense');
  const [busy, setBusy] = useState(false);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  const submit = async () => {
    if (!number.trim() || !name.trim()) { toast('Nummer und Name nötig', 'error'); return; }
    setBusy(true);
    try { await API.newLedgerAccount({ number: number.trim(), name: name.trim(), type }); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 400, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Neues Konto</h2>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <input value={number} onChange={(e) => setNumber(e.target.value)} aria-label="Nr. (z. B. 7500)" placeholder="Nr. (z. B. 7500)" style={{ ...fld, width: 130 }}/>
            <select value={type} onChange={(e) => setType(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
              <option value="asset">Aktiva</option><option value="liability">Passiva</option><option value="equity">Eigenkapital</option><option value="income">Erlös</option><option value="expense">Aufwand</option>
            </select>
          </div>
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Bezeichnung" placeholder="Bezeichnung" style={fld}/>
        </div>
        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

function LedgerEntryModal({ accounts, onClose, onSaved }) {
  const [date, setDate] = useState(todayKeyLocal());
  const [desc, setDesc] = useState('');
  const [lines, setLines] = useState([{ account: '', debit: '', credit: '' }, { account: '', debit: '', credit: '' }]);
  const [busy, setBusy] = useState(false);
  const setLine = (i, k, v) => setLines((a) => a.map((l, j) => j === i ? { ...l, [k]: v } : l));
  const addLine = () => setLines((a) => [...a, { account: '', debit: '', credit: '' }]);
  const rmLine = (i) => setLines((a) => a.length > 2 ? a.filter((_, j) => j !== i) : a);
  const sumD = lines.reduce((a, l) => a + (Number(l.debit) || 0), 0);
  const sumC = lines.reduce((a, l) => a + (Number(l.credit) || 0), 0);
  const balanced = Math.abs(sumD - sumC) < 0.005 && sumD > 0;
  const submit = async () => {
    if (!balanced) { toast('Soll und Haben müssen gleich sein', 'error'); return; }
    const ls = lines.filter((l) => l.account && ((Number(l.debit) || 0) > 0 || (Number(l.credit) || 0) > 0))
      .map((l) => ({ account: l.account, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 }));
    if (ls.length < 2) { toast('Mind. zwei Zeilen', 'error'); return; }
    setBusy(true);
    try { await API.newLedgerEntry({ entry_date: date, description: desc.trim() || null, lines: ls }); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 36, padding: '0 8px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)', fontFamily: 'inherit' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 22px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Manuelle Buchung</h2>
          <IconBtn size={30} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ ...fld, height: 42, width: 160 }}/>
            <input value={desc} onChange={(e) => setDesc(e.target.value)} aria-label="Buchungstext" placeholder="Buchungstext" style={{ ...fld, height: 42, flex: 1 }}/>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {lines.map((l, i) => (
              <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <select value={l.account} onChange={(e) => setLine(i, 'account', e.target.value)} style={{ ...fld, flex: 1, minWidth: 0, cursor: 'pointer' }}>
                  <option value="">Konto…</option>
                  {accounts.map((a) => <option key={a.number} value={a.number}>{a.number} {a.name}</option>)}
                </select>
                <input type="number" step="0.01" value={l.debit} onChange={(e) => setLine(i, 'debit', e.target.value)} aria-label="Soll" placeholder="Soll" style={{ ...fld, width: 90, textAlign: 'right' }}/>
                <input type="number" step="0.01" value={l.credit} onChange={(e) => setLine(i, 'credit', e.target.value)} aria-label="Haben" placeholder="Haben" style={{ ...fld, width: 90, textAlign: 'right' }}/>
                <span onClick={() => rmLine(i)} style={{ cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex' }}>{Ic.close(13)}</span>
              </div>
            ))}
            <button onClick={addLine} style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, color: 'var(--fg-3)' }}>{Ic.plus(12)} Zeile</button>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 18, fontSize: 12.5, fontVariantNumeric: 'tabular-nums', color: balanced ? 'var(--fg-2)' : '#ef4444' }}>
            <span>Soll {fmtEUR(sumD)}</span><span>Haben {fmtEUR(sumC)}</span><span>{balanced ? '✓ ausgeglichen' : 'Differenz ' + fmtEUR(sumD - sumC)}</span>
          </div>
        </div>
        <div style={{ padding: '14px 22px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy || !balanced} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Buchen</Btn>
        </div>
      </Glass>
    </div>
  );
}

const SUB_INTERVALS = { monthly: 'monatlich', quarterly: 'quartalsweise', yearly: 'jährlich' };
// Aligned with the E1a-Kennzahlen (Einkommensteuererklärung) so the jährliche
// Auswertung sie automatisch richtig gruppieren kann — siehe ReportRoutes::kzForCategory.
const EXP_CATEGORIES = ['Wareneinkauf/Material', 'Büro/Software/Telefon', 'Werbung/Marketing', 'Reisekosten/Kfz', 'Beratung/Recht', 'Miete/Pacht', 'Versicherungen', 'Zinsen/Bankspesen', 'Fortbildung', 'Sonstiges'];

// Pick an existing DMS file (search + recent) — used to link a receipt.
function DmsFilePicker({ onPick, onClose }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState(null);
  useEffect(() => {
    let off = false;
    const term = q.trim();
    if (term.length < 2) { API.recentFiles().then((d) => { if (!off) setItems(d.files || []); }).catch(() => { if (!off) setItems([]); }); return () => { off = true; }; }
    const t = setTimeout(() => { API.searchFiles(term).then((d) => { if (!off) setItems(d.files || []); }).catch(() => { if (!off) setItems([]); }); }, 220);
    return () => { off = true; clearTimeout(t); };
  }, [q]);
  return (
    <div className="nyza-modal-backdrop" onClick={onClose} style={{ zIndex: 60 }}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', padding: 0, overflow: 'hidden', maxHeight: '76vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
          <span style={{ color: 'var(--fg-3)', display: 'flex' }}>{Ic.search(16)}</span>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} aria-label="DMS-Datei suchen" placeholder="DMS-Datei suchen…"
            style={{ flex: 1, height: 30, border: 'none', outline: 'none', background: 'transparent', fontSize: 14, color: 'var(--fg)' }}/>
          <IconBtn size={28} title="Schließen" onClick={onClose}>{Ic.close(15)}</IconBtn>
        </div>
        <div style={{ overflowY: 'auto', padding: 8 }}>
          {q.trim().length < 2 && <div style={{ fontSize: 11, color: 'var(--fg-3)', padding: '6px 10px' }}>Zuletzt verwendet</div>}
          {items === null ? <div style={{ padding: 20, color: 'var(--fg-3)' }}>{Ic.loader(18)}</div>
            : items.length === 0 ? <div style={{ padding: 20, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13 }}>Nichts gefunden.</div>
            : items.map((f) => (
              <button key={f.id} onClick={() => onPick(f)} style={{ display: 'flex', alignItems: 'center', gap: 11, width: '100%', textAlign: 'left', padding: '9px 12px', borderRadius: 'var(--r-sm)', background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--fg)' }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-hi)')} onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}>
                <FileIcon kind={f.kind} size={16} tint={f.hue}/>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</span>
                <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>{humanSize(f.size || 0)}</span>
              </button>
            ))}
        </div>
      </Glass>
    </div>
  );
}

/** Many receipts at once: text recognition fills each one (no AI), flip with ← →, save one by one or all together. */
const isReceiptFile = (f) => /^image\//.test(f.type) || f.type === 'application/pdf' || /\.(pdf|jpe?g|png|heic|webp)$/i.test(f.name);
function ReceiptBatch({ files, existing = [], onClose, onSaved }) {
  const [items, setItems] = useState(() => files.map((f, i) => ({
    key: i + ':' + f.name, file: f, url: URL.createObjectURL(f), state: 'ocr', touched: false,
    exp_date: todayKeyLocal(), vendor: '', gross: '', tax_rate: 20, category: 'Sonstiges', description: '', paid: true, deductible: true,
  })));
  const [idx, setIdx] = useState(0);
  const itemsRef = useRef(items); itemsRef.current = items;
  const patch = (i, p) => setItems((prev) => prev.map((x, j) => (j === i ? { ...x, ...p } : x)));
  useEffect(() => () => itemsRef.current.forEach((x) => URL.revokeObjectURL(x.url)), []);
  // One after the other: the server runs tesseract, parallel requests would only queue there.
  useEffect(() => {
    let stop = false;
    (async () => {
      for (let i = 0; i < files.length && !stop; i++) {
        let found = {}, err = null;
        try {
          const s = (await API.ocrReceipt(files[i])).suggestion || {};
          if (s.date) found.exp_date = s.date;
          if (s.gross != null) found.gross = Number(s.gross).toFixed(2).replace('.', ',');
          if (s.tax_rate != null) found.tax_rate = s.tax_rate;
          if (s.vendor) found.vendor = s.vendor;
        } catch (e) { err = e.message; }
        if (stop) return;
        // Never overwrite what was typed while the recognition was still running.
        setItems((prev) => prev.map((x, j) => (j !== i ? x : { ...x, ...(x.touched ? {} : found), state: x.state === 'ocr' ? 'ready' : x.state, ocrError: err })));
      }
    })();
    return () => { stop = true; };
  }, []);
  const it = items[idx];
  const edit = (p) => patch(idx, { ...p, touched: true });
  const g = Number(String(it.gross).replace(',', '.')) || 0, r = Number(it.tax_rate) || 0;
  const net = r > 0 ? Math.round((g / (1 + r / 100)) * 100) / 100 : g;
  const dupe = g > 0 && existing.find((x) => Math.abs((Number(x.gross) || 0) - g) < 0.005 && (x.exp_date || '').slice(0, 10) === it.exp_date);
  const left = items.filter((x) => x.state !== 'saved').length;
  const nextOpen = (from) => { for (let k = 1; k <= items.length; k++) { const j = (from + k) % items.length; if (itemsRef.current[j].state !== 'saved') return j; } return from; };
  const saveOne = async (i) => {
    const x = itemsRef.current[i];
    if (x.state === 'saved' || x.state === 'saving') return true;
    const gross = Number(String(x.gross).replace(',', '.')) || 0;
    patch(i, { state: 'saving' });
    try {
      const res = await API.newExpense({ exp_date: x.exp_date || null, vendor: x.vendor.trim() || null, category: x.category, description: x.description.trim() || null, gross, tax_rate: Number(x.tax_rate) || 0, deductible: x.deductible ? 1 : 0, paid_at: x.paid ? (x.exp_date || todayKeyLocal()) : '', paid_with: x.paid ? x.paid_with || null : null });
      if (res && res.expense) await API.uploadExpenseReceipt(res.expense.id, x.file);
      patch(i, { state: 'saved' });
      return true;
    } catch (e) { patch(i, { state: 'ready' }); toast(e.message, 'error'); return false; }
  };
  const allDone = () => itemsRef.current.every((x) => x.state === 'saved');
  const saveAndNext = async () => {
    if (!await saveOne(idx)) return;
    onSaved();
    if (allDone()) { toast(items.length === 1 ? 'Beleg gespeichert' : 'Alle ' + items.length + ' Belege gespeichert', 'success'); onClose(); } else setIdx(nextOpen(idx));
  };
  const saveAll = async () => {
    let ok = 0;
    for (let i = 0; i < itemsRef.current.length; i++) if (itemsRef.current[i].state !== 'saved' && await saveOne(i)) ok++;
    onSaved();
    if (ok) toast(ok + (ok === 1 ? ' Beleg' : ' Belege') + ' gespeichert', 'success');
    if (allDone()) onClose();
  };
  useEffect(() => {
    const k = (e) => {
      if (e.key === 'Escape') { onClose(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); saveAndNext(); return; }
      if (e.target.closest && e.target.closest('input, textarea, select')) return;
      if (e.key === 'ArrowRight') setIdx((i) => Math.min(items.length - 1, i + 1));
      if (e.key === 'ArrowLeft') setIdx((i) => Math.max(0, i - 1));
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  });
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const lbl = (t, el) => <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{t}</span>{el}</label>;
  const dot = { ocr: 'var(--fg-4)', ready: 'var(--accent)', saving: 'var(--accent)', saved: '#22c55e' };
  const isPdf = it.file.type === 'application/pdf' || /\.pdf$/i.test(it.file.name);
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass role="dialog" aria-modal="true" aria-label="Belege-Stapel" className="nyza-batch" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 16px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 650 }}>Belege-Stapel</div>
            <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Beleg {idx + 1} von {items.length} · {left ? left + ' offen' : 'alle gespeichert'}</div>
          </div>
          <IconBtn size={34} title="Vorheriger Beleg (←)" disabled={idx === 0} onClick={() => setIdx(idx - 1)} style={{ borderRadius: 999, border: '1px solid var(--border)' }}>{Ic.chevronL(16)}</IconBtn>
          <IconBtn size={34} title="Nächster Beleg (→)" disabled={idx === items.length - 1} onClick={() => setIdx(idx + 1)} style={{ borderRadius: 999, border: '1px solid var(--border)' }}>{Ic.chevronR(16)}</IconBtn>
          <IconBtn size={34} title="Schließen" onClick={onClose} style={{ borderRadius: 999, border: '1px solid var(--border)' }}>{Ic.close(16)}</IconBtn>
        </div>
        <div className="nyza-batch-body">
          <div className="nyza-batch-preview">
            {isPdf ? <iframe title={it.file.name} src={it.url} style={{ width: '100%', height: '100%', border: 0, background: '#fff' }}/>
              : <img src={it.url} alt={it.file.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}/>}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16, overflowY: 'auto', minHeight: 0 }}>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={it.file.name}>{it.file.name}</div>
            {it.state === 'ocr' && <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--fg-2)' }}>{Ic.loader(14)} Texterkennung läuft …</div>}
            {it.ocrError && <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Nichts erkannt ({it.ocrError}). Bitte selbst ausfüllen.</div>}
            {it.state === 'saved' && <div style={{ fontSize: 13, color: '#22c55e', fontWeight: 600 }}>Gespeichert</div>}
            {lbl('Lieferant', <input value={it.vendor} onChange={(e) => edit({ vendor: e.target.value })} style={fld} disabled={it.state === 'saved'}/>)}
            <div style={{ display: 'flex', gap: 10 }}>
              {lbl('Datum', <input type="date" value={it.exp_date} onChange={(e) => edit({ exp_date: e.target.value })} style={fld} disabled={it.state === 'saved'}/>)}
              {lbl('Brutto €', <input inputMode="decimal" value={it.gross} onChange={(e) => edit({ gross: e.target.value })} style={fld} disabled={it.state === 'saved'}/>)}
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              {lbl('USt %', <select value={it.tax_rate} onChange={(e) => edit({ tax_rate: Number(e.target.value) })} style={{ ...fld, cursor: 'pointer' }} disabled={it.state === 'saved'}>{[20, 13, 10, 19, 7, 0].map((v) => <option key={v} value={v}>{v}</option>)}</select>)}
              {lbl('Kategorie', <select value={it.category} onChange={(e) => edit({ category: e.target.value })} style={{ ...fld, cursor: 'pointer' }} disabled={it.state === 'saved'}>{EXP_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>)}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums' }}>Netto {fmtEUR(net)} · USt {fmtEUR(g - net)}</div>
            {lbl('Notiz', <input value={it.description} onChange={(e) => edit({ description: e.target.value })} style={fld} disabled={it.state === 'saved'}/>)}
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" className="nyza-check" checked={it.paid} onChange={(e) => edit({ paid: e.target.checked })} disabled={it.state === 'saved'}/>Schon bezahlt</label>
            {it.paid && lbl('Bezahlt mit (optional)', <select value={it.paid_with || ''} onChange={(e) => edit({ paid_with: e.target.value })} style={{ ...fld, cursor: 'pointer' }} disabled={it.state === 'saved'}>{PAID_WITH.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>)}
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" className="nyza-check" checked={it.deductible} onChange={(e) => edit({ deductible: e.target.checked })} disabled={it.state === 'saved'}/>Vorsteuer abziehbar</label>
            {dupe && it.state !== 'saved' && <div style={{ fontSize: 12.5, color: '#eab308' }}>Achtung: Es gibt schon eine Ausgabe über {fmtEUR(g)} am selben Tag{dupe.vendor ? ' (' + dupe.vendor + ')' : ''}.</div>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 4 }}>
              {items.map((x, j) => <button key={x.key} type="button" title={x.file.name} onClick={() => setIdx(j)} style={{ width: 26, height: 26, borderRadius: 7, border: '1.5px solid ' + (j === idx ? 'var(--fg)' : 'var(--border)'), background: 'var(--surface-hi)', color: dot[x.state], fontSize: 11, fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit' }}>{x.state === 'saved' ? '✓' : j + 1}</button>)}
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '12px 16px', borderTop: '1px solid var(--border)', flexWrap: 'wrap' }}>
          {left > 1 && <Btn variant="glass" onClick={saveAll}>Alle speichern ({left})</Btn>}
          <Btn variant="primary" icon={Ic.check(14)} disabled={it.state === 'saved' || it.state === 'saving'} onClick={saveAndNext}>{left > 1 ? 'Speichern & weiter' : 'Speichern'}</Btn>
        </div>
      </Glass>
    </div>
  );
}

const PAID_WITH = [['', '— nicht angegeben —'], ['bank', 'Bankkonto'], ['card', 'Karte'], ['cash', 'Bar'], ['private', 'Privat ausgelegt (zu erstatten)']];
const paidWithLabel = (v) => ({ bank: 'Bank', card: 'Karte', cash: 'Bar', private: 'Privat ausgelegt' })[v] || '';

function ExpenseModal({ exp, contacts, onSave, onClose, onChanged }) {
  const [date, setDate] = useState(exp.exp_date || todayKeyLocal());
  const [vendor, setVendor] = useState(exp.vendor || '');
  const [contactId, setContactId] = useState(exp.contact_id ? String(exp.contact_id) : '');
  const [category, setCategory] = useState(exp.category || 'Sonstiges');
  const [description, setDescription] = useState(exp.description || '');
  const [gross, setGross] = useState(exp.gross != null ? exp.gross : 0);
  const [taxRate, setTaxRate] = useState(exp.tax_rate != null ? exp.tax_rate : 20);
  const [deductible, setDeductible] = useState(exp.deductible != null ? !!exp.deductible : true);
  const [paid, setPaid] = useState(!!exp.paid_at);
  const [paidWith, setPaidWith] = useState(exp.paid_with || '');
  const [hasReceipt, setHasReceipt] = useState(!!exp.has_receipt);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [picking, setPicking] = useState(null); // 'link' | 'ocr'
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrOk, setOcrOk] = useState(false);
  const [pendingFile, setPendingFile] = useState(null);   // File to attach on save
  const [pendingDmsId, setPendingDmsId] = useState(null); // DMS file id to link on save
  const [pendingName, setPendingName] = useState('');
  const fileRef = useRef(null);
  const ocrRef = useRef(null);
  useEffect(() => { API.ocrStatus().then((d) => setOcrOk(!!d.available)).catch(() => setOcrOk(false)); }, []);

  const g = Number(gross) || 0, r = Number(taxRate) || 0;
  const net = r > 0 ? Math.round((g / (1 + r / 100)) * 100) / 100 : g;
  const vat = Math.round((g - net) * 100) / 100;

  const submit = async () => {
    setBusy(true);
    try {
      const res = await onSave({ id: exp.id, exp_date: date || null, vendor: vendor.trim() || null, contact_id: contactId || null, category, description: description.trim() || null, gross: g, tax_rate: r, deductible: deductible ? 1 : 0, paid_at: paid ? (date || todayKeyLocal()) : '', paid_with: paid ? paidWith || null : null });
      const savedId = exp.id || res?.expense?.id;
      if (savedId && (pendingFile || pendingDmsId)) {
        try {
          if (pendingFile) await API.uploadExpenseReceipt(savedId, pendingFile);
          else await API.linkExpenseReceiptFile(savedId, pendingDmsId);
          onChanged && onChanged();
        } catch (err) { toast('Gespeichert, aber Beleg-Anhang fehlgeschlagen: ' + err.message, 'error'); }
      }
      onClose();
    } catch (e) { /* error toast shown by onSave */ } finally { setBusy(false); }
  };
  const pickReceipt = () => fileRef.current && fileRef.current.click();
  const onFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!exp.id) { setPendingFile(file); setPendingDmsId(null); setPendingName(file.name); e.target.value = ''; return; }
    setUploading(true);
    try { await API.uploadExpenseReceipt(exp.id, file); setHasReceipt(true); toast('Beleg hochgeladen', 'success'); onChanged && onChanged(); }
    catch (err) { toast(err.message, 'error'); } finally { setUploading(false); e.target.value = ''; }
  };
  const linkPendingDms = (f) => { setPicking(null); setPendingDmsId(f.id); setPendingFile(null); setPendingName(f.name); };
  const removeReceipt = async () => { try { await API.deleteExpenseReceipt(exp.id); setHasReceipt(false); onChanged && onChanged(); } catch (err) { toast(err.message, 'error'); } };
  const pickFromDms = async (f) => {
    setPicking(null); setUploading(true);
    try { await API.linkExpenseReceiptFile(exp.id, f.id); setHasReceipt(true); toast('Beleg aus DMS verknüpft', 'success'); onChanged && onChanged(); }
    catch (err) { toast(err.message, 'error'); } finally { setUploading(false); }
  };
  const applyOcr = (sug) => {
    if (!sug) return;
    if (sug.date) setDate(sug.date);
    if (sug.gross != null) setGross(sug.gross);
    if (sug.tax_rate != null) setTaxRate(sug.tax_rate);
    if (sug.vendor && !vendor.trim()) setVendor(sug.vendor);
    toast('Beleg erkannt — bitte Werte prüfen', 'success');
  };
  const onOcrFile = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setOcrBusy(true);
    try { const d = await API.ocrReceipt(file); applyOcr(d.suggestion); setPendingFile(file); setPendingDmsId(null); setPendingName(file.name); }
    catch (err) { toast(err.message, 'error'); } finally { setOcrBusy(false); e.target.value = ''; }
  };
  const ocrFromDms = async (f) => {
    setPicking(null); setOcrBusy(true);
    try { const d = await API.ocrReceiptFile(f.id); applyOcr(d.suggestion); setPendingDmsId(f.id); setPendingFile(null); setPendingName(f.name); }
    catch (err) { toast(err.message, 'error'); } finally { setOcrBusy(false); }
  };

  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 500, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.archive(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{exp.id ? 'Ausgabe bearbeiten' : 'Neue Ausgabe'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          {ocrOk && (
            <div style={{ padding: '14px 16px', borderRadius: 'var(--r-md)', background: 'color-mix(in oklab, var(--accent) 7%, var(--surface-hi))', border: '1px solid color-mix(in oklab, var(--accent) 30%, var(--border))' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>{Ic.camera(16)}</span>
                <span style={{ fontSize: 13.5, fontWeight: 600 }}>Beleg scannen{ocrBusy ? ' · erkenne…' : ''}</span>
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 10 }}>Foto/PDF zuerst scannen — Datum, Betrag, USt &amp; Lieferant werden automatisch ausgefüllt. Danach nur prüfen.</div>
              <input ref={ocrRef} type="file" accept="image/*,application/pdf" onChange={onOcrFile} style={{ display: 'none' }}/>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Btn variant="primary" size="sm" disabled={ocrBusy} icon={ocrBusy ? Ic.loader(13) : Ic.camera(13)} onClick={() => ocrRef.current && ocrRef.current.click()}>Datei scannen</Btn>
                <Btn variant="glass" size="sm" disabled={ocrBusy} icon={Ic.folder(13)} onClick={() => setPicking('ocr')}>Aus DMS scannen</Btn>
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Datum</span><input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={fld}/></label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kategorie</span>
              <select value={category} onChange={(e) => setCategory(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>{EXP_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}</select>
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Lieferant / Wofür</span><input value={vendor} onChange={(e) => setVendor(e.target.value)} aria-label="z. B. Amazon, Hosting" placeholder="z. B. Amazon, Hosting…" style={fld}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde (optional, weiterverrechenbar)</span>
            <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">— keiner —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          </label>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end' }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Betrag (brutto)</span><input type="number" step="0.01" value={gross} onChange={(e) => setGross(e.target.value)} style={{ ...fld, textAlign: 'right' }}/></label>
            <label style={{ width: 90, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>USt %</span>
              <select value={taxRate} onChange={(e) => setTaxRate(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value={20}>20</option><option value={13}>13</option><option value={10}>10</option><option value={0}>0</option></select>
            </label>
          </div>
          <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: -6 }}>Netto {fmtEUR(net)} · Vorsteuer {fmtEUR(vat)}</div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
            <input type="checkbox" checked={deductible} onChange={(e) => setDeductible(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Vorsteuer abzugsfähig
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
            <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Bereits bezahlt
          </label>
          {paid && <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Bezahlt mit (optional)</span>
            <select value={paidWith} onChange={(e) => setPaidWith(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>{PAID_WITH.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
          {/* Receipt */}
          <div style={{ paddingTop: 6, borderTop: '1px solid var(--border)' }}>
            <div style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)', marginBottom: 8 }}>Beleg</div>
            <input ref={fileRef} type="file" accept="image/*,application/pdf" onChange={onFile} style={{ display: 'none' }}/>
            {(pendingFile || pendingDmsId) ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--fg-2)' }}>
                <span style={{ color: 'var(--accent)', display: 'inline-flex' }}>{Ic.check(14)}</span>
                <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{pendingName || 'Beleg'} — wird beim Speichern angehängt</span>
                <span onClick={() => { setPendingFile(null); setPendingDmsId(null); setPendingName(''); }} style={{ cursor: 'pointer', color: 'var(--fg-4)' }} title="Verwerfen">{Ic.close(14)}</span>
              </div>
            ) : !exp.id ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Btn variant="glass" size="sm" disabled={uploading} icon={Ic.plus(13)} onClick={pickReceipt}>Beleg wählen</Btn>
                <Btn variant="glass" size="sm" disabled={uploading} icon={Ic.folder(13)} onClick={() => setPicking('link-pending')}>Aus DMS</Btn>
              </div>
            ) : hasReceipt ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Btn variant="glass" size="sm" icon={Ic.eye(13)} onClick={() => window.open(API.expenseReceiptUrl(exp.id, false), '_blank', 'noopener')}>Beleg ansehen</Btn>
                <Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={pickReceipt}>Ersetzen</Btn>
                <Btn variant="glass" size="sm" icon={Ic.folder(13)} onClick={() => setPicking('link')}>Aus DMS</Btn>
                <Btn variant="ghost" size="sm" icon={Ic.trash(13)} onClick={removeReceipt}>Entfernen</Btn>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Btn variant="glass" size="sm" disabled={uploading} icon={uploading ? Ic.loader(13) : Ic.plus(13)} onClick={pickReceipt}>Beleg hochladen</Btn>
                <Btn variant="glass" size="sm" disabled={uploading} icon={Ic.folder(13)} onClick={() => setPicking('link')}>Aus DMS wählen</Btn>
              </div>
            )}
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
      {picking && <DmsFilePicker onPick={picking === 'ocr' ? ocrFromDms : picking === 'link-pending' ? linkPendingDms : pickFromDms} onClose={() => setPicking(null)}/>}
    </div>
  );
}

function SubscriptionModal({ sub, contacts, onSave, onClose }) {
  const [name, setName] = useState(sub.name || '');
  const [contactId, setContactId] = useState(sub.contact_id ? String(sub.contact_id) : '');
  const [interval, setInterval] = useState(sub.interval_unit || 'monthly');
  const [net, setNet] = useState(sub.net_price != null ? sub.net_price : 0);
  const [taxRate, setTaxRate] = useState(sub.tax_rate != null ? sub.tax_rate : 20);
  const [startDate, setStartDate] = useState(sub.start_date || todayKeyLocal());
  const [active, setActive] = useState(sub.active != null ? !!sub.active : true);
  const [description, setDescription] = useState(sub.description || '');
  const [autoInvoice, setAutoInvoice] = useState(!!Number(sub.auto_invoice));
  const [autoSend, setAutoSend] = useState(!!Number(sub.auto_send));
  const [endMode, setEndMode] = useState(sub.max_periods ? 'count' : sub.end_date ? 'date' : 'never');
  const [maxPeriods, setMaxPeriods] = useState(sub.max_periods || 6);
  const [endDate, setEndDate] = useState(sub.end_date || '');
  const [busy, setBusy] = useState(false);
  const contact = contacts.find((c) => String(c.id) === String(contactId));
  const submit = async () => {
    if (!name.trim()) { toast('Name erforderlich', 'error'); return; }
    setBusy(true);
    await onSave({ id: sub.id, name: name.trim(), contact_id: contactId || null, interval_unit: interval, net_price: Number(net) || 0, tax_rate: Number(taxRate) || 0, max_periods: endMode === 'count' ? Number(maxPeriods) || null : null, end_date: endMode === 'date' ? endDate || null : null, start_date: startDate || null, active: active ? 1 : 0, description: description.trim() || null, auto_invoice: autoInvoice ? 1 : 0, auto_send: autoInvoice && autoSend ? 1 : 0 });
    setBusy(false);
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.copy(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{sub.id ? 'Abo bearbeiten' : 'Neues Abo'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Bezeichnung</span><input value={name} autoFocus onChange={(e) => setName(e.target.value)} aria-label="z. B. Website-Wartung" placeholder="z. B. Website-Wartung" style={fld}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
            <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">— Kunde wählen —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          </label>
          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Intervall</span>
              <select value={interval} onChange={(e) => setInterval(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>{Object.entries(SUB_INTERVALS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            </label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Start ab</span><input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} style={fld}/></label>
          </div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end' }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Endet</span>
              <select value={endMode} onChange={(e) => setEndMode(e.target.value)} style={{ ...fld, cursor: 'pointer' }}>
                <option value="never">nie (läuft weiter)</option><option value="count">nach Anzahl Raten</option><option value="date">an einem Datum</option>
              </select>
            </label>
            {endMode === 'count' && <label style={{ width: 120, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Raten</span><input type="number" min="1" max="600" value={maxPeriods} onChange={(e) => setMaxPeriods(e.target.value)} style={fld}/></label>}
            {endMode === 'date' && <label style={{ width: 160, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Letzte Rechnung bis</span><input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} style={fld}/></label>}
          </div>
          {endMode === 'count' && Number(maxPeriods) > 0 && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: -6 }}>{maxPeriods} × {fmtEUR((Number(net) || 0) * (1 + (Number(taxRate) || 0) / 100))} brutto = {fmtEUR(maxPeriods * (Number(net) || 0) * (1 + (Number(taxRate) || 0) / 100))}. Die Rechnungen heißen „Rate 1 von {maxPeriods}“ usw.</div>}
          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Preis netto</span><input type="number" step="0.01" value={net} onChange={(e) => setNet(e.target.value)} style={fld}/></label>
            <label style={{ width: 90, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>USt %</span>
              <select value={taxRate} onChange={(e) => setTaxRate(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value={20}>20</option><option value={13}>13</option><option value={10}>10</option><option value={0}>0</option></select>
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notiz</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} aria-label="Optional" placeholder="Optional" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Aktiv (erzeugt fällige Perioden)
          </label>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 13.5 }}>
            <input type="checkbox" checked={autoInvoice} onChange={(e) => setAutoInvoice(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
            <span>Rechnung automatisch erstellen<br/><span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>Am Fälligkeitstag landet die Rechnung in der Buchhaltung, du musst nicht dran denken. Braucht den Cronjob (Einstellungen → Cron-Jobs).</span></span>
          </label>
          {autoInvoice && (
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 13.5, marginLeft: 27 }}>
              <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
              <span>Gleich per Mail an den Kunden schicken<br/><span style={{ fontSize: 11.5, color: contact && !contact.email ? 'var(--danger)' : 'var(--fg-3)' }}>{contact ? (contact.email ? 'an ' + contact.email + ' · über Einstellungen → Mail-Versand' : 'Beim Kunden ist keine E-Mail hinterlegt — dann wird nur erstellt.') : 'Ohne Kunden wird nur erstellt.'}</span></span>
            </label>
          )}
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// The PDF's page margins come from @page, which a browser frame ignores; give the preview the same margins (28mm/18mm/32mm at 96dpi).
// Screen preview of the A4 page: the PDF's page margins as padding, and the company footer
// (UID, Steuernummer, bank) moved from below the page margin, where only the PDF shows it, to the page bottom.
const PREVIEW_PAGE_CSS = '<style>@media screen { html, body { margin: 0; } body { padding: 106px 68px 121px; } .pagefoot { bottom: 38px !important; left: 68px !important; right: 68px !important; } }</style>';

function DocumentEditor({ doc, contacts, products, activeCompany, onSave, onClose, onOpenPdf, onReopen }) {
  const locked = !!doc.id && doc.status !== 'draft'; // finalized: read-only until "Wieder bearbeiten"
  const today = new Date().toISOString().slice(0, 10);
  const [contactId, setContactId] = useState(doc.contact_id ? String(doc.contact_id) : '');
  const [attnName, setAttnName] = useState(doc.attn_name || '');
  const [docDate, setDocDate] = useState(doc.doc_date || today);
  const [deliveryDate, setDeliveryDate] = useState(doc.delivery_date || '');
  const [intro, setIntro] = useState(doc.intro_text || '');
  const [footer, setFooter] = useState(doc.footer_text || '');
  const [notes, setNotes] = useState(doc.notes || '');
  const [items, setItems] = useState(() => (doc.items && doc.items.length)
    ? doc.items.map((it) => ({ description: it.description, note: it.note || '', quantity: it.quantity, unit: it.unit, unit_price_net: it.unit_price_net, tax_rate: it.tax_rate, optional: !!it.optional }))
    : [{ description: '', note: '', quantity: 1, unit: 'Stk', unit_price_net: 0, tax_rate: 20 }]);
  // Offers: what the customer pays once they accept online ('' = nothing automatic).
  const [payMode, setPayMode] = useState(doc.pay_mode || '');
  const [depositPct, setDepositPct] = useState(doc.deposit_pct || 50);
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState(null);
  const [reverseCharge, setReverseCharge] = useState(false);
  const type = doc.type || 'invoice';

  useEffect(() => {
    if (!activeCompany) return;
    API.companyProfile(activeCompany).then((d) => {
      const p = d.profile || {};
      setProfile(p);
      // New document only — never clobber an existing (possibly already-edited) one.
      if (!doc.id) {
        const pIntro = (type === 'offer' ? p.offer_intro : p.invoice_intro) || TEXT_SUGGESTIONS[type === 'offer' ? 'offer_intro' : 'invoice_intro'];
        const pFooter = (type === 'offer' ? p.offer_footer : p.invoice_footer) || TEXT_SUGGESTIONS[type === 'offer' ? 'offer_footer' : 'invoice_footer'];
        if (pIntro && !intro) setIntro(pIntro);
        if (pFooter && !footer) setFooter(pFooter);
      }
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCompany]);

  const applyTemplate = () => {
    // Falls back to the built-in default texts when the profile has none saved,
    // matching what the Settings fields show as pre-seeded suggestions.
    const p = profile || {};
    const pIntro = (type === 'offer' ? p.offer_intro : p.invoice_intro) || TEXT_SUGGESTIONS[type === 'offer' ? 'offer_intro' : 'invoice_intro'];
    const pFooter = (type === 'offer' ? p.offer_footer : p.invoice_footer) || TEXT_SUGGESTIONS[type === 'offer' ? 'offer_footer' : 'invoice_footer'];
    setIntro(pIntro);
    setFooter(pFooter);
  };

  const setItem = (i, k, v) => setItems((arr) => arr.map((it, j) => j === i ? { ...it, [k]: v } : it));
  const addRow = () => setItems((arr) => [...arr, { description: '', note: '', quantity: 1, unit: 'Stk', unit_price_net: 0, tax_rate: reverseCharge ? 0 : 20 }]);
  const rmRow = (i) => setItems((arr) => arr.length > 1 ? arr.filter((_, j) => j !== i) : arr);
  const addProduct = (pid) => { const p = products.find((x) => String(x.id) === String(pid)); if (!p) return; setItems((arr) => [...arr, { description: p.name, note: '', quantity: 1, unit: p.unit, unit_price_net: p.unit_price_net, tax_rate: reverseCharge ? 0 : p.tax_rate }]); };

  // Innergemeinschaftliche Leistung / Reverse-Charge: EU B2B — tax liability
  // shifts to the recipient, so USt is 0% and the invoice must carry this
  // notice (§ 19 Abs. 1 UStG / Art. 44 MwStSystRL).
  const REVERSE_CHARGE_NOTE = 'Steuerschuldnerschaft des Leistungsempfängers gem. § 19 Abs. 1 UStG (Reverse-Charge-Verfahren, innergemeinschaftliche Leistung gem. Art. 44 MwStSystRL).';
  const toggleReverseCharge = () => {
    const next = !reverseCharge;
    setReverseCharge(next);
    if (next) {
      setItems((arr) => arr.map((it) => ({ ...it, tax_rate: 0 })));
      setFooter((f) => f.includes(REVERSE_CHARGE_NOTE) ? f : (f.trim() ? f.trim() + '\n\n' + REVERSE_CHARGE_NOTE : REVERSE_CHARGE_NOTE));
    } else {
      setFooter((f) => f.replace(REVERSE_CHARGE_NOTE, '').replace(/\n{3,}/g, '\n\n').trim());
    }
  };

  const lineNet = (it) => Math.round((Number(it.quantity) || 0) * (Number(it.unit_price_net) || 0) * 100) / 100;
  const counted = items.filter((it) => !it.optional); // optional offer items aren't in the sum until the customer takes them
  const net = counted.reduce((a, it) => a + lineNet(it), 0);
  const tax = counted.reduce((a, it) => a + Math.round(lineNet(it) * (Number(it.tax_rate) || 0)) / 100, 0);
  const terms = type === 'offer' ? { pay_mode: payMode || null, deposit_pct: depositPct } : {};
  const gross = net + tax;

  const submit = async (finish = false) => {
    setBusy(true);
    const r = await onSave({ id: doc.id, type, contact_id: contactId || null, attn_name: attnName || null, doc_date: docDate || null, delivery_date: deliveryDate || null, intro_text: intro || null, footer_text: footer || null, notes: notes || null, items, ...terms }, finish);
    setBusy(false);
    return r;
  };

  const fld = { height: 40, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  const numIn = { ...fld, textAlign: 'right' };
  // Live preview: the server renders the same HTML the PDF is made from, from the unsaved form.
  const isMobile = useIsMobile();
  const wide = typeof window !== 'undefined' && window.innerWidth >= 1100;
  const [pane, setPane] = useState('edit'); // narrow screens: 'edit' | 'preview'
  const [previewHtml, setPreviewHtml] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const showPreview = wide ? true : pane === 'preview';
  // The sheet is laid out at real A4 width (794px) and scaled down to fit, like a PDF viewer.
  const sheetBox = useRef(null);
  const [sheetScale, setSheetScale] = useState(1);
  useEffect(() => {
    const el = sheetBox.current;
    if (!el) return;
    // Fit the whole page: limited by width and by height (minus padding and the caption line).
    const pad = isMobile ? 24 : 56;
    const ro = new ResizeObserver(() => setSheetScale(Math.max(0.2, Math.min(1, (el.clientWidth - pad) / 794, (el.clientHeight - pad - 26) / 1123))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [showPreview]);
  useEffect(() => {
    if (!showPreview) return;
    let off = false;
    setPreviewBusy(true);
    const t = setTimeout(() => {
      API.docPreview({ id: doc.id, type, contact_id: contactId || null, attn_name: attnName || null, doc_date: docDate || null, delivery_date: deliveryDate || null, intro_text: intro || null, footer_text: footer || null, items, ...terms })
        .then((h) => { if (!off) setPreviewHtml(h); }).catch(() => {}).finally(() => { if (!off) setPreviewBusy(false); });
    }, 500);
    return () => { off = true; clearTimeout(t); };
  }, [showPreview, contactId, attnName, docDate, deliveryDate, intro, footer, items, type, doc.id, payMode, depositPct]);
  const title = doc.id ? (type === 'offer' ? 'Angebot ' : 'Rechnung ') + doc.number : (type === 'offer' ? 'Neues Angebot' : 'Neue Rechnung');
  const customer = contacts.find((c) => String(c.id) === String(contactId));

  return (
    <div data-editing className="nyza-doc-editor" style={{ position: 'fixed', inset: 0, zIndex: 100, background: 'var(--bg)', display: 'flex', flexDirection: 'column' }}>
      {/* Toolbar */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', paddingTop: 'calc(10px + env(safe-area-inset-top))', borderBottom: '1px solid var(--border)', background: 'var(--surface)', flexShrink: 0, flexWrap: 'wrap' }}>
        <IconBtn size={36} title="Zurück (ohne Speichern)" onClick={onClose}>{Ic.chevronL(18)}</IconBtn>
        {/* phones: row 1 back · title · main action, row 2 view switch · PDF · draft */}
        <div style={{ flex: isMobile ? '1 1 0' : '1 1 160px', minWidth: isMobile ? 120 : 0 }}>
          <div style={{ fontFamily: 'var(--font-display)', fontSize: 16, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</div>
          <div style={{ fontSize: 12, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {customer ? customer.name : 'Noch kein Kunde'} · <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--fg-2)', fontWeight: 600 }}>{fmtEUR(gross)}</span> brutto
          </div>
        </div>
        {!wide && (
          <div role="tablist" style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', order: isMobile ? 5 : 0 }}>
            {[['edit', 'Bearbeiten'], ['preview', 'Vorschau']].map(([k, l]) => (
              <button key={k} role="tab" aria-selected={pane === k} onClick={() => setPane(k)} style={{ height: 30, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 560, background: pane === k ? 'var(--accent-grad)' : 'transparent', color: pane === k ? '#fff' : 'var(--fg-2)' }}>{l}</button>
            ))}
          </div>
        )}
        {doc.id && <Btn variant="glass" size="sm" icon={Ic.filePdf(14)} aria-label="Gespeichertes PDF öffnen" title="Gespeichertes PDF öffnen" style={isMobile ? { order: 5, width: 36, padding: 0 } : undefined} onClick={() => onOpenPdf(doc.id)}>{isMobile ? null : 'Gespeichertes PDF'}</Btn>}
        {locked ? (
          <Btn variant="glass" size="sm" icon={Ic.lock(14)} style={isMobile ? { order: 1 } : undefined} onClick={onReopen}>{isMobile ? 'Entsperren' : 'Wieder bearbeiten'}</Btn>
        ) : (<>
          <Btn variant="glass" size="sm" disabled={busy} style={isMobile ? { order: 5 } : undefined} onClick={() => submit(false)}>{isMobile ? 'Entwurf' : 'Als Entwurf speichern'}</Btn>
          <Btn variant="primary" size="sm" disabled={busy} style={isMobile ? { order: 1 } : undefined} onClick={() => submit(true)} icon={busy ? Ic.loader(14) : Ic.check(14)}>Fertigstellen</Btn>
        </>)}
      </div>
      {locked && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 16px', fontSize: 12.5, color: 'var(--fg-2)', background: 'color-mix(in oklab, #22c55e 10%, var(--surface))', borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
          {Ic.lock(13)} Fertiggestellt{doc.finalized_at ? ' am ' + new Date(String(doc.finalized_at).replace(' ', 'T')).toLocaleDateString('de-DE') : ''} und gesperrt.{isMobile ? '' : ' Zum Ändern „Wieder bearbeiten“.'}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {/* Preview: an A4 sheet that shows what the PDF will look like */}
        {showPreview && (
          <div ref={sheetBox} style={{ flex: 1, minWidth: 0, overflow: 'auto', background: 'color-mix(in oklab, var(--bg) 70%, #000)', padding: isMobile ? 12 : 28, position: 'relative' }}>
            {previewBusy && <div style={{ position: 'absolute', top: 10, right: 16, color: 'var(--fg-3)', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>{Ic.loader(13)} aktualisiert …</div>}
            <div style={{ width: 794 * sheetScale, margin: '0 auto' }}>
              <div style={{ height: 1123 * sheetScale, background: '#fff', borderRadius: 4, boxShadow: '0 20px 60px -20px rgba(0,0,0,0.6)', overflow: 'hidden' }}>
                <iframe title="Vorschau" srcDoc={previewHtml ? PREVIEW_PAGE_CSS + previewHtml : ''} sandbox="" style={{ width: 794, height: 1123, border: 0, display: 'block', background: '#fff', transform: 'scale(' + sheetScale + ')', transformOrigin: '0 0' }}/>
              </div>
            </div>
            <div style={{ textAlign: 'center', fontSize: 11.5, color: 'var(--fg-4)', marginTop: 10 }}>{doc.id ? '' : 'Die Nummer wird beim Speichern vergeben · '}AGB-Seite und Seitenumbrüche siehst du im PDF</div>
          </div>
        )}
        {/* Form */}
        <div data-scroll style={{ flex: wide ? '0 0 min(640px, 48%)' : 1, display: showPreview && !wide ? 'none' : 'block', overflowY: 'auto', borderLeft: wide ? '1px solid var(--border)' : 'none' }}>
        <fieldset disabled={locked} style={{ border: 0, margin: 0, padding: 0, minWidth: 0, opacity: locked ? 0.7 : 1 }}>
        <div style={{ padding: isMobile ? '16px 14px 40px' : '22px 26px 60px', display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720, margin: '0 auto' }}>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ flex: '2 1 220px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
              <select value={contactId} onChange={(e) => {
                const v = e.target.value; setContactId(v);
                // Pre-fill (don't overwrite a manual edit) from the contact's own contact_person.
                if (!attnName.trim()) {
                  const c = contacts.find((x) => String(x.id) === v);
                  if (c && c.contact_person) setAttnName(c.contact_person);
                }
              }} style={{ ...fld, cursor: 'pointer' }}>
                <option value="">— Kunde wählen —</option>
                {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Datum</span>
              <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} style={fld}/>
            </label>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>{type === 'offer' ? 'Gültig bis' : 'Leistungsdatum'}</span>
              <input type="date" value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)} style={fld}/>
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>z. Hd. (optional)</span>
            <input value={attnName} onChange={(e) => setAttnName(e.target.value)} aria-label="Name der Ansprechperson beim Kunden" placeholder="Name der Ansprechperson beim Kunden" style={fld}/>
          </label>

          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', padding: '10px 12px', borderRadius: 'var(--r-sm)', background: reverseCharge ? 'color-mix(in oklab, var(--accent) 10%, transparent)' : 'var(--surface-hi)', border: '1px solid ' + (reverseCharge ? 'var(--accent)' : 'var(--border)') }}>
            <input type="checkbox" checked={reverseCharge} onChange={toggleReverseCharge} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1, flexShrink: 0 }}/>
            <span>
              <span style={{ fontSize: 13, fontWeight: 540 }}>Innergemeinschaftliche Leistung (Reverse-Charge)</span>
              <br/><span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>EU-B2B-Kunde ohne österr. USt — setzt alle Positionen auf 0% und fügt den Hinweistext im Fußtext ein.</span>
            </span>
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Einleitung</span>
              <button type="button" onClick={applyTemplate} title="Einleitung & Fußtext aus dem Firmenprofil übernehmen"
                style={{ display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 11.5, color: 'var(--accent)', padding: 0 }}>
                {Ic.bolt(11)} Vorlage einfügen
              </button>
            </div>
            <textarea value={intro} onChange={(e) => setIntro(e.target.value)} rows={2} aria-label="Sehr geehrte Damen und Herren," placeholder="Sehr geehrte Damen und Herren, …" style={{ ...fld, height: 'auto', padding: '8px 10px', resize: 'vertical' }}/>
          </div>

          {/* Items */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Positionen</span>
              {products.length > 0 && (
                <select value="" onChange={(e) => { addProduct(e.target.value); e.target.value = ''; }} style={{ height: 30, padding: '0 8px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 12, color: 'var(--fg-2)', cursor: 'pointer', fontFamily: 'inherit' }}>
                  <option value="">+ Produkt einfügen</option>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.name} · {fmtEUR(p.unit_price_net)}</option>)}
                </select>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {items.map((it, i) => (
                <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {/* Wraps: on a phone the description gets its own full row instead of being squeezed to a sliver by the number fields. */}
                  <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                    <textarea value={it.description} onChange={(e) => setItem(i, 'description', e.target.value)} aria-label="Beschreibung, z. B. Animation" placeholder="Beschreibung, z. B. Animation"
                      rows={Math.min(6, String(it.description || '').split('\n').length)}
                      style={{ ...fld, flex: '1 1 200px', minWidth: 0, height: 'auto', minHeight: 40, padding: '9px 10px', resize: 'vertical', lineHeight: 1.45 }}/>
                    <input type="number" inputMode="decimal" step="0.01" value={it.quantity} onChange={(e) => setItem(i, 'quantity', e.target.value)} title="Menge" aria-label="Menge" placeholder="Menge" style={{ ...numIn, width: 64 }}/>
                    <input value={it.unit} onChange={(e) => setItem(i, 'unit', e.target.value)} title="Einheit" aria-label="Einheit" placeholder="Einh." style={{ ...fld, width: 56 }}/>
                    <input type="number" inputMode="decimal" step="0.01" value={it.unit_price_net} onChange={(e) => setItem(i, 'unit_price_net', e.target.value)} title="Einzelpreis netto" aria-label="Einzelpreis netto" placeholder="Preis netto" style={{ ...numIn, width: 90 }}/>
                    <select value={it.tax_rate} onChange={(e) => setItem(i, 'tax_rate', e.target.value)} title="USt-Satz" style={{ ...fld, width: 64, cursor: 'pointer' }}>
                      <option value={20}>20%</option><option value={13}>13%</option><option value={10}>10%</option><option value={0}>0%</option>
                    </select>
                    <div title={it.optional ? 'Optional: nicht in der Summe' : undefined} style={{ width: 84, textAlign: 'right', fontSize: 13, fontVariantNumeric: 'tabular-nums', flexShrink: 0, lineHeight: '40px', color: it.optional ? 'var(--fg-4)' : undefined }}>{it.optional ? '(' + fmtEUR(lineNet(it)) + ')' : fmtEUR(lineNet(it))}</div>
                    <button type="button" onClick={() => rmRow(i)} title="Position entfernen" aria-label="Position entfernen" style={{ background: 'none', border: 'none', padding: 6, cursor: 'pointer', color: 'var(--fg-4)', display: 'inline-flex', flexShrink: 0, marginTop: 7 }}>{Ic.close(14)}</button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <textarea value={it.note} onChange={(e) => setItem(i, 'note', e.target.value)} aria-label="Zusatzinfo (optional, erscheint klein unter der Position)" placeholder="Zusatzinfo (optional, erscheint klein unter der Position)"
                      rows={Math.min(6, String(it.note || '').split('\n').length)}
                      style={{ ...fld, flex: 1, minWidth: 0, height: 'auto', minHeight: 30, padding: '6px 10px', fontSize: 12, color: 'var(--fg-3)', resize: 'vertical', lineHeight: 1.45 }}/>
                    {type === 'offer' && (
                      <label title="Nicht in der Summe. Der Kunde kann es beim Annehmen ankreuzen." style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: it.optional ? 'var(--accent)' : 'var(--fg-3)', cursor: 'pointer', flexShrink: 0, whiteSpace: 'nowrap' }}>
                        <input type="checkbox" checked={!!it.optional} onChange={(e) => setItem(i, 'optional', e.target.checked)} style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}/> Optional
                      </label>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <button onClick={addRow} style={{ marginTop: 8, display: 'inline-flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, color: 'var(--fg-3)' }}>{Ic.plus(12)} Position</button>
          </div>

          {/* Totals */}
          <div style={{ alignSelf: 'flex-end', minWidth: 220, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--fg-2)' }}><span>Netto</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(net)}</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--fg-2)' }}><span>USt</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(tax)}</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 15, marginTop: 4, paddingTop: 6, borderTop: '1px solid var(--border)' }}><span>Gesamt</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(gross)}</span></div>
            {counted.length < items.length && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', textAlign: 'right' }}>ohne optionale Positionen</div>}
          </div>

          {type === 'offer' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Zahlung nach Annahme</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <select value={payMode} onChange={(e) => setPayMode(e.target.value)} style={{ ...fld, flex: '1 1 220px', width: 'auto', cursor: 'pointer' }}>
                  <option value="">Nicht angeben</option>
                  <option value="deposit">Anzahlung</option>
                  <option value="prepay">Vorauszahlung (alles)</option>
                  <option value="after">Nach Fertigstellung</option>
                </select>
                {payMode === 'deposit' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--fg-2)' }}>
                    <input type="number" inputMode="decimal" min="1" max="99" value={depositPct} onChange={(e) => setDepositPct(e.target.value)} aria-label="Anzahlung in Prozent" style={{ ...numIn, width: 70 }}/> %
                  </label>
                )}
              </div>
              {(payMode === 'deposit' || payMode === 'prepay') && (
                <span style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>Unterschreibt der Kunde das Angebot online, wird die {payMode === 'deposit' ? 'Anzahlungsrechnung' : 'Rechnung'} automatisch erstellt und an ihn gemailt.</span>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ flex: 1, minWidth: 200, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Fußtext</span><textarea value={footer} onChange={(e) => setFooter(e.target.value)} rows={2} aria-label="Zahlbar innerhalb 14 Tagen" placeholder="Zahlbar innerhalb 14 Tagen …" style={{ ...fld, height: 'auto', padding: '8px 10px', resize: 'vertical' }}/></label>
            <label style={{ flex: 1, minWidth: 200, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Interne Notiz</span><textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} aria-label="Nicht auf dem PDF" placeholder="Nicht auf dem PDF" style={{ ...fld, height: 'auto', padding: '8px 10px', resize: 'vertical' }}/></label>
          </div>
        </div>
        </fieldset>
        </div>
      </div>
    </div>
  );
}

function ProductModal({ product, onSave, onClose }) {
  const [name, setName] = useState(product.name || '');
  const [description, setDescription] = useState(product.description || '');
  const [unit, setUnit] = useState(product.unit || 'Stk');
  const [price, setPrice] = useState(product.unit_price_net != null ? product.unit_price_net : 0);
  const [taxRate, setTaxRate] = useState(product.tax_rate != null ? product.tax_rate : 20);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim()) { toast('Name erforderlich', 'error'); return; }
    setBusy(true);
    await onSave({ id: product.id, name: name.trim(), description: description.trim() || null, unit: unit.trim() || 'Stk', unit_price_net: Number(price) || 0, tax_rate: Number(taxRate) || 0 });
    setBusy(false);
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', overflow: 'hidden' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '20px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.archive(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{product.id ? 'Produkt bearbeiten' : 'Neues Produkt'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Name</span><input value={name} autoFocus onChange={(e) => setName(e.target.value)} aria-label="Leistung / Produkt" placeholder="Leistung / Produkt" style={fld}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Beschreibung</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} aria-label="Optional" placeholder="Optional" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Einheit</span><input value={unit} onChange={(e) => setUnit(e.target.value)} aria-label="Stk" placeholder="Stk" style={fld}/></label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Preis netto</span><input type="number" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} style={fld}/></label>
            <label style={{ width: 90, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>USt %</span>
              <select value={taxRate} onChange={(e) => setTaxRate(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value={20}>20</option><option value={13}>13</option><option value={10}>10</option><option value={0}>0</option></select>
            </label>
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Kalender app ──────────────────────────────────────────────────────
const WD_SHORT = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
const HOUR_H = 44;
const evStart = (e) => new Date(String(e.starts_at).replace(' ', 'T'));
const evEnd = (e) => new Date(String(e.ends_at).replace(' ', 'T'));
const sameYmd = (a, b) => ymdOf(a) === ymdOf(b);
const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const dayInEvent = (e, day) => { const ds = new Date(day); ds.setHours(0, 0, 0, 0); const de = new Date(day); de.setHours(23, 59, 59, 0); return evStart(e) <= de && evEnd(e) >= ds; };

function KalenderApp({ onBack }) {
  const [subscribe, setSubscribe] = useState(false);
  const [view, setView] = useState(() => (window.innerWidth <= 760 ? 'day' : 'week')); // a week is ~41px per day on a phone
  const [anchor, setAnchor] = useState(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; });
  const [events, setEvents] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [q, setQ] = useState('');
  const [modal, setModal] = useState(null);
  const [contacts, setContacts] = useState([]);

  // Visible range per view.
  let rangeStart, rangeEnd, days;
  if (view === 'day') { rangeStart = new Date(anchor); rangeEnd = new Date(anchor); days = [new Date(anchor)]; }
  else if (view === 'week') { rangeStart = mondayOf(anchor); rangeEnd = addDays(rangeStart, 6); days = Array.from({ length: 7 }, (_, i) => addDays(rangeStart, i)); }
  else { const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1); rangeStart = mondayOf(first); rangeEnd = addDays(rangeStart, 41); days = Array.from({ length: 42 }, (_, i) => addDays(rangeStart, i)); }

  const load = useCallback(() => {
    API.calendarEvents(ymdOf(rangeStart), ymdOf(rangeEnd)).then((d) => setEvents(d.events || [])).catch(loadFail(setEvents));
  }, [ymdOf(rangeStart), ymdOf(rangeEnd)]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { API.tasks().then((d) => setTasks(d.tasks || [])).catch(() => {}); API.contacts({}).then((d) => setContacts(d.contacts || [])).catch(() => {}); }, []);

  const ql = q.trim().toLowerCase();
  const matchEv = (e) => !ql || [e.title, e.location, e.person, e.contact_name].some((s) => (s || '').toLowerCase().includes(ql));
  const evs = events.filter(matchEv);
  const taskItems = tasks.filter((t) => t.due_date && (!ql || (t.title || '').toLowerCase().includes(ql)));
  const tasksOn = (day) => taskItems.filter((t) => t.due_date === ymdOf(day));

  const move = (dir) => setAnchor((a) => view === 'day' ? addDays(a, dir) : view === 'week' ? addDays(a, dir * 7) : new Date(a.getFullYear(), a.getMonth() + dir, 1));
  const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); setAnchor(d); };

  const rangeLabel = view === 'month'
    ? anchor.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' })
    : view === 'day'
      ? anchor.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      : `${rangeStart.toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })} – ${rangeEnd.toLocaleDateString('de-DE', { day: 'numeric', month: 'short', year: 'numeric' })}`;

  const save = async (data) => { try { if (data.id) await API.updateEvent(data.id, data); else await API.newEvent(data); setModal(null); load(); } catch (e) { toast(e.message, 'error'); } };
  const del = async (ev) => { if (!await confirmDialog({ title: 'Termin löschen?', message: `„${ev.title}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteEvent(ev.id); setModal(null); load(); } catch (e) { toast(e.message, 'error'); } };
  const newAt = (day, hour) => { const s = new Date(day); s.setHours(hour ?? 9, 0, 0, 0); const e = new Date(s); e.setHours((hour ?? 9) + 1); setModal({ _start: s, _end: e }); };

  const viewTabs = [{ id: 'day', label: 'Tag' }, { id: 'week', label: 'Woche' }, { id: 'month', label: 'Monat' }];
  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Kalender']} search={q} onSearch={setQ}
        right={<><Btn variant="glass" size="sm" icon={Ic.calendar(14)} onClick={() => setSubscribe(true)}>Abonnieren</Btn><Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => newAt(view === 'month' ? new Date() : anchor, 9)}>Termin</Btn></>}/>
      {subscribe && <CalendarSubscribe onClose={() => setSubscribe(false)}/>}
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '18px 24px 40px', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
          <Btn variant="glass" size="sm" onClick={today}>Heute</Btn>
          <div style={{ display: 'flex', gap: 2 }}>
            <IconBtn size={32} title="Zurück" onClick={() => move(-1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronL(16)}</IconBtn>
            <IconBtn size={32} title="Weiter" onClick={() => move(1)} style={{ border: '1px solid var(--border)', borderRadius: 999 }}>{Ic.chevronR(16)}</IconBtn>
          </div>
          <div style={{ fontSize: 16, fontWeight: 600, fontFamily: 'var(--font-display)' }}>{rangeLabel}</div>
          <div style={{ flex: 1 }}/>
          <div style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
            {viewTabs.map((t) => { const on = view === t.id; return <button key={t.id} onClick={() => setView(t.id)} style={{ height: 30, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540, background: on ? 'var(--accent-grad)' : 'transparent', color: on ? '#fff' : 'var(--fg-2)' }}>{t.label}</button>; })}
          </div>
        </div>

        {view === 'month'
          ? <CalMonth days={days} anchor={anchor} evs={evs} tasksOn={tasksOn} onOpen={setModal} onDay={(d) => { setAnchor(d); setView('day'); }}/>
          : <CalTimeGrid days={days} evs={evs} tasksOn={tasksOn} onOpen={setModal} onSlot={newAt}/>}
      </div>
      {modal && <EventModal ev={modal} contacts={contacts} onSave={save} onDelete={del} onClose={() => setModal(null)}/>}
    </>
  );
}

function CalMonth({ days, anchor, evs, tasksOn, onOpen, onDay }) {
  const month = anchor.getMonth();
  const todayY = ymdOf(new Date());
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-md)', overflow: 'hidden' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', background: 'var(--surface-hi)' }}>
        {WD_SHORT.map((w) => <div key={w} style={{ padding: '6px 8px', fontSize: 11, fontWeight: 600, color: 'var(--fg-3)', textAlign: 'center' }}>{w}</div>)}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gridAutoRows: 'minmax(96px, 1fr)' }}>
        {days.map((day, i) => {
          const inMonth = day.getMonth() === month;
          const isToday = ymdOf(day) === todayY;
          const dayEvs = evs.filter((e) => dayInEvent(e, day)).sort((a, b) => (b.all_day || b.type === 'absence' ? 1 : 0) - (a.all_day || a.type === 'absence' ? 1 : 0) || evStart(a) - evStart(b));
          const tks = tasksOn(day);
          const items = [...dayEvs, ...tks.map((t) => ({ _task: t }))];
          return (
            <div key={i} style={{ borderRight: (i % 7 !== 6) ? '1px solid var(--border)' : 'none', borderTop: i >= 7 ? '1px solid var(--border)' : 'none', padding: 5, background: inMonth ? 'transparent' : 'var(--surface)', minWidth: 0, cursor: 'pointer' }} onClick={() => onDay(day)}>
              <div style={{ fontSize: 11.5, fontWeight: isToday ? 700 : 500, color: isToday ? '#fff' : (inMonth ? 'var(--fg-2)' : 'var(--fg-4)'), width: 20, height: 20, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: isToday ? 'var(--accent)' : 'transparent', marginBottom: 3 }}>{day.getDate()}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {items.slice(0, 3).map((it, j) => it._task
                  ? <div key={'t' + j} onClick={(ev) => { ev.stopPropagation(); }} style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, background: 'color-mix(in oklab, #eab308 20%, transparent)', color: '#eab308', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textDecoration: it._task.done_at ? 'line-through' : 'none' }}>✓ {it._task.title}</div>
                  : <div key={j} onClick={(ev) => { ev.stopPropagation(); onOpen(it); }} style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, background: 'color-mix(in oklab, ' + folderDot(it.color) + ' 22%, transparent)', color: folderDot(it.color), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{(it.all_day || it.type === 'absence') ? '' : hm(evStart(it)) + ' '}{it.title}</div>)}
                {items.length > 3 && <div style={{ fontSize: 10, color: 'var(--fg-3)' }}>+{items.length - 3} mehr</div>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function CalTimeGrid({ days, evs, tasksOn, onOpen, onSlot }) {
  const todayY = ymdOf(new Date());
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const allDayFor = (day) => evs.filter((e) => (e.all_day || e.type === 'absence') && dayInEvent(e, day));
  const timedFor = (day) => evs.filter((e) => !e.all_day && e.type !== 'absence' && sameYmd(evStart(e), day));
  const colTmpl = `52px repeat(${days.length}, 1fr)`;
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-md)', overflow: 'hidden', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 360 }}>
      {/* Header */}
      <div style={{ display: 'grid', gridTemplateColumns: colTmpl, background: 'var(--surface-hi)', borderBottom: '1px solid var(--border)' }}>
        <div/>
        {days.map((d, i) => { const isToday = ymdOf(d) === todayY; return (
          <div key={i} style={{ padding: '6px 4px', textAlign: 'center', borderLeft: '1px solid var(--border)' }}>
            <div style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>{WD_SHORT[(d.getDay() + 6) % 7]}</div>
            <div style={{ fontSize: 14, fontWeight: isToday ? 700 : 540, color: isToday ? 'var(--accent)' : 'var(--fg)' }}>{d.getDate()}</div>
          </div>
        ); })}
      </div>
      {/* All-day band */}
      <div style={{ display: 'grid', gridTemplateColumns: colTmpl, borderBottom: '1px solid var(--border)', minHeight: 26 }}>
        <div style={{ fontSize: 9, color: 'var(--fg-4)', padding: '4px', textAlign: 'right' }}>ganzt.</div>
        {days.map((d, i) => (
          <div key={i} style={{ borderLeft: '1px solid var(--border)', padding: 3, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {allDayFor(d).map((e) => <div key={e.id} onClick={() => onOpen(e)} style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, cursor: 'pointer', background: e.type === 'absence' ? 'color-mix(in oklab, #d97706 30%, transparent)' : 'color-mix(in oklab, ' + folderDot(e.color) + ' 26%, transparent)', color: e.type === 'absence' ? '#f59e0b' : folderDot(e.color), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.title}{e.person ? ' · ' + e.person : ''}</div>)}
            {tasksOn(d).map((t) => <div key={'t' + t.id} style={{ fontSize: 10, padding: '2px 6px', borderRadius: 4, background: 'color-mix(in oklab, #eab308 20%, transparent)', color: '#eab308', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', textDecoration: t.done_at ? 'line-through' : 'none' }}>✓ {t.title}</div>)}
          </div>
        ))}
      </div>
      {/* Hours grid */}
      <div style={{ overflowY: 'auto', flex: 1, minHeight: 0 }}> {/* fills the page height instead of a fixed 58vh box */}
        <div style={{ display: 'grid', gridTemplateColumns: colTmpl, position: 'relative' }}>
          <div>
            {hours.map((h) => <div key={h} style={{ height: HOUR_H, fontSize: 9.5, color: 'var(--fg-4)', textAlign: 'right', paddingRight: 6, transform: 'translateY(-6px)' }}>{h > 0 ? String(h).padStart(2, '0') + ':00' : ''}</div>)}
          </div>
          {days.map((day, di) => (
            <div key={di} style={{ borderLeft: '1px solid var(--border)', position: 'relative' }}>
              {hours.map((h) => <div key={h} onClick={() => onSlot(day, h)} style={{ height: HOUR_H, borderTop: '1px solid var(--border)', cursor: 'pointer' }}/>)}
              {timedFor(day).map((e) => {
                const s = evStart(e), en = evEnd(e);
                const top = (s.getHours() * 60 + s.getMinutes()) / 60 * HOUR_H;
                const dur = Math.max(20, (Math.min(24 * 60, (en.getHours() * 60 + en.getMinutes())) - (s.getHours() * 60 + s.getMinutes())) / 60 * HOUR_H);
                return (
                  <div key={e.id} onClick={() => onOpen(e)} style={{ position: 'absolute', top, left: 2, right: 2, height: dur, background: 'color-mix(in oklab, ' + folderDot(e.color) + ' 26%, var(--surface))', borderLeft: '3px solid ' + folderDot(e.color), borderRadius: 4, padding: '2px 5px', overflow: 'hidden', cursor: 'pointer' }}>
                    <div style={{ fontSize: 10.5, fontWeight: 600, color: folderDot(e.color), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.title}</div>
                    <div style={{ fontSize: 9.5, color: 'var(--fg-3)' }}>{hm(s)}–{hm(en)}{e.location ? ' · ' + e.location : ''}</div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function EventComments({ eventId }) {
  const users = useMentionables();
  const [items, setItems] = useState(null);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let off = false;
    API.eventComments(eventId).then((d) => { if (!off) setItems(d.comments || []); }).catch(() => { if (!off) setItems([]); });
    return () => { off = true; };
  }, [eventId]);
  const send = async () => {
    if (!body.trim()) return;
    setBusy(true);
    try { const d = await API.addEventComment(eventId, body.trim(), mentionIdsIn(body, users)); setItems(d.comments || []); setBody(''); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const remove = async (cid) => { try { const d = await API.delEventComment(eventId, cid); setItems(d.comments || []); } catch (e) { toast(e.message, 'error'); } };
  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 10, display: 'flex', alignItems: 'center', gap: 6 }}>{Ic.comment(14)} Kommentare{items ? ' · ' + items.length : ''}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
        {items === null ? <div style={{ color: 'var(--fg-3)', fontSize: 12 }}>{Ic.loader(16)}</div>
          : items.length === 0 ? <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Noch keine Kommentare. @ erwähnt Mitglieder.</div>
          : items.map((c) => (
            <div key={c.id} style={{ background: 'var(--surface-hi)', borderRadius: 'var(--r-sm)', padding: '9px 11px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{c.author_name}</span>
                <span style={{ flex: 1 }}/>
                <span style={{ fontSize: 10.5, color: 'var(--fg-4)' }}>{timeAgo(c.created_at)}</span>
                <span onClick={() => remove(c.id)} style={{ cursor: 'pointer', color: 'var(--fg-4)' }} title="Löschen">{Ic.trash(12)}</span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{renderMentions(c.body, users)}</div>
            </div>
          ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <MentionTextarea value={body} onChange={setBody} users={users} placeholder="Kommentar… @ erwähnt Mitglieder"/>
        <Btn variant="primary" size="sm" disabled={busy || !body.trim()} onClick={send} icon={busy ? Ic.loader(13) : Ic.comment(13)}>Senden</Btn>
      </div>
    </div>
  );
}

/** Secret webcal link: the Kontogruppe's calendar in the iPhone / Mac / Google calendar, with the chosen reminders. */
function CalendarSubscribe({ onClose }) {
  const [path, setPath] = useState(null);
  useEffect(() => { API.calendarFeedLink().then((d) => setPath(d.path)).catch((e) => toast(e.message, 'error')); }, []);
  const url = path ? window.location.origin + BASE + path : '';
  const copy = () => { if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => toast('Link kopiert', 'success')).catch(() => {}); };
  const reset = async () => {
    if (!await confirmDialog({ title: 'Neuen Link erstellen?', message: 'Der alte Link hört sofort auf zu funktionieren. Geräte, die ihn abonniert haben, musst du neu verbinden.', confirmLabel: 'Neuer Link' })) return;
    try { const d = await API.calendarFeedReset(); setPath(d.path); toast('Neuer Link erstellt', 'success'); } catch (e) { toast(e.message, 'error'); }
  };
  const note = { fontSize: 12.5, color: 'var(--fg-3)', lineHeight: 1.5 };
  return (
    <PopCard title="Kalender abonnieren" onClose={onClose} maxWidth={460}>
      <div style={{ padding: '0 6px 4px', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13.5, lineHeight: 1.5 }}>
        <div style={{ color: 'var(--fg-2)' }}>Alle Termine erscheinen im Kalender von iPhone, Mac oder Google, mit der Erinnerung, die du beim Termin wählst. Änderungen kommen nach ein paar Minuten an.</div>
        <Btn variant="primary" icon={Ic.calendar(15)} disabled={!path} onClick={() => { window.location.href = url.replace(/^https?:/, 'webcal:'); }}>Im Kalender öffnen</Btn>
        <div style={{ display: 'flex', gap: 8 }}>
          <input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Abo-Link" style={{ flex: 1, minWidth: 0, height: 36, padding: '0 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', color: 'var(--fg-2)', fontFamily: 'inherit', fontSize: 12.5 }}/>
          <Btn variant="glass" size="sm" disabled={!path} onClick={copy}>Kopieren</Btn>
        </div>
        <div style={note}>Am iPhone beim Abonnieren das Entfernen der Hinweise ausschalten, sonst kommen keine Erinnerungen. Google Kalender: Weitere Kalender → Per URL → Link einfügen.</div>
        <div style={note}>Wer diesen Link hat, sieht eure Termine. <button type="button" onClick={reset} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 'inherit' }}>Neuen Link erstellen</button></div>
      </div>
    </PopCard>
  );
}

// Reminder choices in minutes before the start; for all-day events negative = after midnight (−540 = 9:00 on the day).
const REMIND_TIMED = [['', 'Keine'], [0, 'Zum Beginn'], [5, '5 Min. vorher'], [15, '15 Min. vorher'], [30, '30 Min. vorher'], [60, '1 Std. vorher'], [120, '2 Std. vorher'], [1440, '1 Tag vorher'], [2880, '2 Tage vorher'], [10080, '1 Woche vorher']];
const REMIND_ALLDAY = [['', 'Keine'], [-540, 'Am Tag um 9:00'], [900, 'Am Vortag um 9:00'], [2340, '2 Tage vorher um 9:00'], [9540, '1 Woche vorher um 9:00']];
function EventModal({ ev, contacts, onSave, onDelete, onClose }) {
  const pad = (n) => String(n).padStart(2, '0');
  const toDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const toTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const s0 = ev.starts_at ? new Date(ev.starts_at.replace(' ', 'T')) : (ev._start || new Date());
  const e0 = ev.ends_at ? new Date(ev.ends_at.replace(' ', 'T')) : (ev._end || new Date(s0.getTime() + 3600000));
  const [title, setTitle] = useState(ev.title || '');
  const [type, setType] = useState(ev.type || 'event');
  const [allDay, setAllDay] = useState(!!ev.all_day || ev.type === 'absence');
  const [sDate, setSDate] = useState(toDate(s0));
  const [sTime, setSTime] = useState(toTime(s0));
  const [eDate, setEDate] = useState(toDate(e0));
  const [eTime, setETime] = useState(toTime(e0));
  const [location, setLocation] = useState(ev.location || '');
  const [person, setPerson] = useState(ev.person || '');
  const [contactId, setContactId] = useState(ev.contact_id ? String(ev.contact_id) : '');
  const [color, setColor] = useState(ev.color || 'violet');
  const [note, setNote] = useState(ev.note || '');
  const [busy, setBusy] = useState(false);
  const isAbsence = type === 'absence';
  const fullDay = allDay || isAbsence;
  const [remind, setRemind] = useState(ev.id ? (ev.remind_min ?? '') : (fullDay ? '' : 15));
  const remindOpts = fullDay ? REMIND_ALLDAY : REMIND_TIMED;
  // Switching between timed and all-day: keep the choice only if it exists in the other list.
  useEffect(() => { if (!remindOpts.some(([v]) => String(v) === String(remind))) setRemind(fullDay ? '' : 15); }, [fullDay]);

  const submit = async () => {
    if (!title.trim()) { toast('Titel erforderlich', 'error'); return; }
    const starts = fullDay ? `${sDate}T00:00` : `${sDate}T${sTime}`;
    const ends = fullDay ? `${eDate}T23:59` : `${eDate}T${eTime}`;
    setBusy(true);
    await onSave({ id: ev.id, title: title.trim(), type, all_day: fullDay ? 1 : 0, starts_at: starts, ends_at: ends, location: location.trim() || null, person: person.trim() || null, contact_id: contactId || null, color, remind_min: remind === '' ? null : Number(remind), note: note.trim() || null });
    setBusy(false);
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%' };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.clock(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{ev.id ? 'Termin bearbeiten' : 'Neuer Termin'}</h2>
          {ev.id && <IconBtn size={32} title="Löschen" onClick={() => onDelete(ev)}>{Ic.trash(16)}</IconBtn>}
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 13, overflowY: 'auto' }}>
          {ev.id && ev.created_by_name && <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>Erstellt von {ev.created_by_name}</div>}
          <input value={title} autoFocus onChange={(e) => setTitle(e.target.value)} placeholder={isAbsence ? 'z. B. Urlaub' : 'Titel'} style={{ ...fld, fontSize: 15 }}/>
          <div style={{ display: 'flex', gap: 8 }}>
            {[['event', 'Termin'], ['absence', 'Urlaub/Abwesenheit']].map(([k, l]) => (
              <button key={k} onClick={() => setType(k)} style={{ flex: 1, height: 36, borderRadius: 'var(--r-sm)', cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, fontWeight: 540, border: '1px solid ' + (type === k ? 'var(--accent)' : 'var(--border)'), background: type === k ? 'color-mix(in oklab, var(--accent) 14%, transparent)' : 'var(--surface-hi)', color: type === k ? 'var(--accent)' : 'var(--fg-2)' }}>{l}</button>
            ))}
          </div>
          {!isAbsence && <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}><input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Ganztägig</label>}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Von</span><input type="date" value={sDate} onChange={(e) => setSDate(e.target.value)} style={fld}/></label>
            {!fullDay && <label style={{ width: 110, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Beginn</span><input type="time" value={sTime} onChange={(e) => setSTime(e.target.value)} style={fld}/></label>}
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Bis</span><input type="date" value={eDate} onChange={(e) => setEDate(e.target.value)} style={fld}/></label>
            {!fullDay && <label style={{ width: 110, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Ende</span><input type="time" value={eTime} onChange={(e) => setETime(e.target.value)} style={fld}/></label>}
          </div>
          {isAbsence
            ? <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Person</span><input value={person} onChange={(e) => setPerson(e.target.value)} aria-label="Name" placeholder="Name" style={fld}/></label>
            : <>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Ort</span><input value={location} onChange={(e) => setLocation(e.target.value)} aria-label="Ort (optional)" placeholder="Ort (optional)" style={fld}/></label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde</span>
                  <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">— keiner —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
                </label>
              </>}
          <div>
            <div style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)', marginBottom: 8 }}>Farbe</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {FOLDER_SWATCHES.map((sw) => <button key={sw.key} onClick={() => setColor(sw.key)} style={{ width: 26, height: 26, borderRadius: '50%', cursor: 'pointer', background: sw.dot, border: color === sw.key ? '2px solid var(--fg)' : '2px solid transparent' }}/>)}
            </div>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Erinnerung</span>
            <select value={String(remind)} onChange={(e) => setRemind(e.target.value === '' ? '' : Number(e.target.value))} style={{ ...fld, cursor: 'pointer' }}>
              {remindOpts.map(([v, l]) => <option key={l} value={String(v)}>{l}</option>)}
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notiz</span><textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} aria-label="Optional" placeholder="Optional" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
          {ev.id && <EventComments eventId={ev.id}/>}
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={submit} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── E-signatures app ─────────────────────────────────────────────────────
const signLink = (token) => location.origin + (BASE || '') + '/sign/' + token;
const SIG_STATUS = {
  pending: { label: 'Offen', color: 'var(--fg-3)' },
  signed:  { label: 'Unterschrieben', color: '#22c55e' },
  declined:{ label: 'Abgelehnt', color: '#ef4444' },
};

// Create a signature request for an invoice/offer. When `documentId` is given
// (e.g. from the Buchhaltung context menu) the picker is skipped; otherwise the
// user chooses company → document type → document.
function SignatureCreateModal({ documentId = null, documentLabel = '', onCreated, onClose }) {
  const preBound = !!documentId;
  const [companies, setCompanies] = useState([]);
  const [company, setCompanyId] = useState(() => getCompany() || '');
  const [docType, setDocType] = useState('invoice');
  const [docs, setDocs] = useState(preBound ? null : []);
  const [chosen, setChosen] = useState(preBound ? { id: documentId, label: documentLabel } : null);
  const [signerName, setSignerName] = useState('');
  const [signerEmail, setSignerEmail] = useState('');
  const [sendMail, setSendMail] = useState(true);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };

  useEffect(() => { if (!preBound) API.companies().then((d) => { setCompanies(d.companies || []); const a = reconcileCompany(d.companies, d.active); if (a) setCompanyId(a); }).catch(() => {}); }, []);
  useEffect(() => {
    if (preBound) return;
    if (company) setCompany(company);
    setDocs(null); setChosen(null);
    API.documents(docType).then((d) => setDocs(d.documents || [])).catch(loadFail(setDocs));
  }, [company, docType]);

  const create = async () => {
    if (!chosen) { toast('Bitte Dokument wählen', 'error'); return; }
    setBusy(true);
    try {
      const d = await API.createSignature({ document_id: chosen.id, signer_name: signerName.trim() || null, signer_email: signerEmail.trim() || null, message: message.trim() || null, send_mail: sendMail && !!signerEmail.trim() });
      setCreated(d.request); onCreated && onCreated();
      if (d.mail_error) toast(d.mail_error, 'error'); else if (d.mailed) toast('Mail an ' + signerEmail.trim() + ' geschickt, Erinnerung nach 7 Tagen', 'success');
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', padding: 24 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.check(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Zur Unterschrift senden</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        {created ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, color: 'var(--fg-2)' }}>{created.mailed_at ? 'Per Mail verschickt. Der Link zum Weitergeben:' : 'Link erstellt — teile ihn mit dem Unterzeichner:'}</div>
            <code style={{ fontSize: 12, wordBreak: 'break-all', background: 'var(--surface-hi)', padding: '10px 12px', borderRadius: 8 }}>{signLink(created.token)}</code>
            <Btn variant="primary" full icon={Ic.copy(14)} onClick={() => { navigator.clipboard?.writeText(signLink(created.token)); toast('Link kopiert', 'success'); }}>Link kopieren</Btn>
            <Btn variant="glass" full icon={Ic.fileGen(14)} onClick={() => window.open(signLink(created.token), '_blank', 'noopener')}>Jetzt auf diesem Gerät unterschreiben</Btn>
            <Btn variant="ghost" full onClick={onClose}>Fertig</Btn>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {preBound ? (
              <div style={{ fontSize: 13, color: 'var(--fg-2)', padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>{Ic.fileGen(14)} {documentLabel}</div>
            ) : (
              <>
                {companies.length > 1 && (
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Firma</span>
                    <select value={company} onChange={(e) => { setCompanyId(e.target.value); }} style={{ ...fld, cursor: 'pointer' }}>{companies.map((c) => <option key={c.id} value={String(c.id)}>{c.name}</option>)}</select>
                  </label>
                )}
                <div style={{ display: 'inline-flex', gap: 4, padding: 4, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', alignSelf: 'flex-start' }}>
                  {[['invoice', 'Rechnungen'], ['offer', 'Angebote']].map(([k, l]) => (
                    <button key={k} onClick={() => setDocType(k)} style={{ height: 30, padding: '0 14px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540, background: docType === k ? 'var(--accent-grad)' : 'transparent', color: docType === k ? '#fff' : 'var(--fg-2)' }}>{l}</button>
                  ))}
                </div>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Dokument</span>
                  {docs === null ? <div style={{ color: 'var(--fg-3)', fontSize: 13 }}>{Ic.loader(16)}</div>
                    : docs.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Keine {docType === 'offer' ? 'Angebote' : 'Rechnungen'} vorhanden.</div>
                    : <select value={chosen?.id || ''} onChange={(e) => { const id = Number(e.target.value); const dd = docs.find((x) => x.id === id); setChosen(dd ? { id, label: dd.number } : null); }} style={{ ...fld, cursor: 'pointer' }}>
                        <option value="">— wählen —</option>
                        {docs.map((dd) => <option key={dd.id} value={dd.id}>{dd.number} · {(dd.contact_name || dd.client_snapshot?.name || 'Ohne Kunde')} · {fmtEUR(dd.gross)}</option>)}
                      </select>}
                </label>
              </>
            )}
            <div style={{ display: 'flex', gap: 10 }}>
              <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Name (optional)</span><input value={signerName} onChange={(e) => setSignerName(e.target.value)} style={fld}/></label>
              <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>E-Mail (optional)</span><input value={signerEmail} onChange={(e) => setSignerEmail(e.target.value)} style={fld}/></label>
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Nachricht (optional)</span><textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={2} aria-label="Kurzer Hinweis für den Unterzeichner" placeholder="Kurzer Hinweis für den Unterzeichner" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
            {signerEmail.trim() && <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" className="nyza-check" checked={sendMail} onChange={(e) => setSendMail(e.target.checked)}/>Per Mail schicken (Erinnerung nach 7 Tagen)</label>}
            <Btn variant="primary" full disabled={busy || !chosen} onClick={create} icon={busy ? Ic.loader(15) : Ic.check(15)}>{sendMail && signerEmail.trim() ? 'Zur Unterschrift schicken' : 'Signatur-Link erstellen'}</Btn>
          </div>
        )}
      </Glass>
    </div>
  );
}

/** Signature requests (PDFs, invoices, quotes): status, link, reminder, the signed file. Lives in PDF-Tools. */
function SignatureList({ reloadKey }) {
  const [items, setItems] = useState(null);
  const load = () => API.signatures().then((d) => setItems(d.requests || [])).catch(loadFail(setItems));
  useEffect(() => { load(); }, [reloadKey]);
  const [st, setSt] = useState('all');
  const cnt = (k) => (items || []).filter((x) => k === 'all' || x.status === k).length;
  const shown = (items || []).filter((x) => st === 'all' || x.status === st);
  const tabs = [['all', 'Alle'], ['pending', 'Offen'], ['signed', 'Unterschrieben']];
  const del = async (s) => { if (!await confirmDialog({ title: 'Löschen?', message: `„${s.title}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteSignature(s.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const remind = async (s) => { try { await API.remindSignature(s.id); toast('Erinnerung an ' + s.signer_email + ' geschickt', 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  if (items === null) return <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>;
  return (
    <div style={{ marginTop: 34 }}>
      <SectionHeader title="Unterschriften" count={items.length} action={items.length > 0 && (
        <div style={{ display: 'inline-flex', gap: 4, padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          {tabs.map(([k, l]) => <button key={k} type="button" onClick={() => setSt(k)} aria-pressed={st === k} style={{ height: 28, padding: '0 12px', borderRadius: 999, border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 540, background: st === k ? 'var(--accent-grad)' : 'transparent', color: st === k ? '#fff' : 'var(--fg-2)' }}>{l} {cnt(k)}</button>)}
        </div>
      )}/>
      {items.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Noch keine Anfragen. Rechnungen und Angebote schickst du in der Buchhaltung zur Unterschrift, beliebige PDFs hier oben.</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
          {shown.length === 0 && <div style={{ padding: 18, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13.5 }}>Keine Anfragen mit diesem Status.</div>}
          {shown.map((s) => {
            const sts = SIG_STATUS[s.status] || SIG_STATUS.pending;
            return (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '11px 14px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.title}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>
                    {s.signed_name ? 'von ' + s.signed_name + (s.signed_at ? ' · ' + fmtDateShort(String(s.signed_at).slice(0, 10)) : '') : (s.signer_name || s.signer_email || 'Kein Empfänger')}
                    {s.status === 'pending' && s.mailed_at ? ' · per Mail' + (s.remind_count ? ', ' + s.remind_count + '× erinnert' : '') : ''}
                  </div>
                </div>
                <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, ' + sts.color + ' 18%, transparent)', color: sts.color, textTransform: 'uppercase', flexShrink: 0 }}>{sts.label}</span>
                {s.status === 'pending' && <IconBtn size={30} title="Link kopieren" onClick={() => { navigator.clipboard?.writeText(signLink(s.token)); toast('Link kopiert', 'success'); }}>{Ic.copy(15)}</IconBtn>}
                {s.status === 'pending' && <IconBtn size={30} title="Jetzt auf diesem Gerät unterschreiben" onClick={() => window.open(signLink(s.token), '_blank', 'noopener')}>{Ic.fileGen(15)}</IconBtn>}
                {s.status === 'pending' && s.signer_email && <IconBtn size={30} title="Erinnerung schicken" onClick={() => remind(s)}>{Ic.bell(15)}</IconBtn>}
                {s.signed_file_id && <IconBtn size={30} title="Unterschriebenes PDF" onClick={() => window.open(fileDownload(s.signed_file_id), '_blank', 'noopener')}>{Ic.download(15)}</IconBtn>}
                <IconBtn size={30} title="Löschen" onClick={() => del(s)}>{Ic.trash(14)}</IconBtn>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** PDF-Tools → "Unterschreiben lassen": open any PDF, draw where the signature goes, send it (mail or link) or sign right here. */
function SignPdfTool() {
  const [file, setFile] = useState(null); // { id, name }
  const [picking, setPicking] = useState(false);
  const [page, setPage] = useState(1);
  const [view, setView] = useState(null); // { url, pages }
  const [box, setBox] = useState(null); // fractions of the page
  const [drag, setDrag] = useState(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [sendMail, setSendMail] = useState(true);
  const [created, setCreated] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const upRef = useRef(null);
  const areaRef = useRef(null);
  useEffect(() => {
    if (!file) return;
    let off = false;
    setView(null);
    import('./pdfthumb.js').then((m) => m.renderPdfPage(fileSrc(file.id), page)).then((v) => { if (!off) setView(v); }).catch(() => { if (!off) { toast('PDF konnte nicht geöffnet werden', 'error'); setFile(null); } });
    return () => { off = true; };
  }, [file, page]);
  const choose = (f) => {
    if (!/\.pdf$/i.test(f.name) && f.mime_type !== 'application/pdf') { toast('Bitte ein PDF wählen', 'error'); return; }
    setPicking(false); setFile({ id: f.id, name: f.name }); setPage(1); setBox(null); setCreated(null);
  };
  const upload = async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try { const d = await API.uploadFile(f, null); choose(d.file); } catch (err) { toast(err.message, 'error'); }
  };
  const pos = (e) => { const r = areaRef.current.getBoundingClientRect(); return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }; };
  const down = (e) => { e.preventDefault(); areaRef.current.setPointerCapture(e.pointerId); setDrag(pos(e)); setBox(null); };
  const move = (e) => { if (!drag) return; const p = pos(e); setBox({ x: Math.min(drag.x, p.x), y: Math.min(drag.y, p.y), w: Math.abs(p.x - drag.x), h: Math.abs(p.y - drag.y) }); };
  const up = () => { setDrag(null); setBox((b) => (b && b.w > 0.02 && b.h > 0.01 ? b : null)); };
  const create = async () => {
    setBusy(true);
    try {
      const d = await API.createSignature({ file_id: file.id, title: file.name.replace(/\.pdf$/i, ''), signer_name: name.trim() || null, signer_email: email.trim() || null, message: message.trim() || null,
        send_mail: sendMail && !!email.trim(), box: box ? { page, ...box } : null });
      setCreated(d.request); setReload((r) => r + 1);
      if (d.mail_error) toast(d.mail_error, 'error'); else if (d.mailed) toast('Mail an ' + email.trim() + ' geschickt', 'success');
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  return (
    <div>
      <SectionHeader title="Unterschreiben lassen"/>
      <div style={{ fontSize: 13, color: 'var(--fg-3)', marginTop: -6, marginBottom: 16, lineHeight: 1.5 }}>Vertrag, Model-Release, NDA: PDF öffnen, ein Feld für die Unterschrift aufziehen und per Mail oder Link verschicken, oder direkt hier am Handy unterschreiben lassen. Die Unterschrift landet genau in diesem Feld.</div>
      {!file ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Btn variant="primary" icon={Ic.folder(14)} onClick={() => setPicking(true)}>PDF aus der Cloud</Btn>
          <Btn variant="glass" icon={Ic.upload(14)} onClick={() => upRef.current && upRef.current.click()}>PDF hochladen</Btn>
          <input ref={upRef} type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={upload}/>
        </div>
      ) : created ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 520 }}>
          <div style={{ fontSize: 13.5, color: 'var(--fg-2)' }}>„{created.title}“ ist bereit zur Unterschrift.</div>
          <code style={{ fontSize: 12, wordBreak: 'break-all', background: 'var(--surface-hi)', padding: '10px 12px', borderRadius: 8 }}>{signLink(created.token)}</code>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Btn variant="primary" icon={Ic.fileGen(14)} onClick={() => window.open(signLink(created.token), '_blank', 'noopener')}>Jetzt hier unterschreiben</Btn>
            <Btn variant="glass" icon={Ic.copy(14)} onClick={() => { navigator.clipboard?.writeText(signLink(created.token)); toast('Link kopiert', 'success'); }}>Link kopieren</Btn>
            <Btn variant="ghost" onClick={() => { setFile(null); setCreated(null); setBox(null); setName(''); setEmail(''); setMessage(''); }}>Nächstes PDF</Btn>
          </div>
        </div>
      ) : (
        <div className="nyza-signpdf">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, fontSize: 13 }}>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 540 }}>{file.name}</span>
              {view && view.pages > 1 && <>
                <IconBtn size={30} title="Vorherige Seite" disabled={page <= 1} onClick={() => { setPage(page - 1); setBox(null); }}>{Ic.chevronL(15)}</IconBtn>
                <span style={{ color: 'var(--fg-3)', fontVariantNumeric: 'tabular-nums' }}>Seite {page} / {view.pages}</span>
                <IconBtn size={30} title="Nächste Seite" disabled={page >= view.pages} onClick={() => { setPage(page + 1); setBox(null); }}>{Ic.chevronR(15)}</IconBtn>
              </>}
              <Btn variant="ghost" size="sm" onClick={() => setFile(null)}>Anderes PDF</Btn>
            </div>
            <div ref={areaRef} onPointerDown={down} onPointerMove={move} onPointerUp={up} style={{ position: 'relative', borderRadius: 8, overflow: 'hidden', border: '1px solid var(--border)', background: '#fff', cursor: 'crosshair', touchAction: 'none', userSelect: 'none' }}>
              {view ? <img src={view.url} alt="" draggable={false} style={{ display: 'block', width: '100%' }}/> : <div style={{ padding: 60, textAlign: 'center', color: '#888' }}>{Ic.loader(20)}</div>}
              {box && <div style={{ position: 'absolute', left: box.x * 100 + '%', top: box.y * 100 + '%', width: box.w * 100 + '%', height: box.h * 100 + '%', border: '2px dashed var(--accent)', background: 'color-mix(in oklab, var(--accent) 14%, transparent)', borderRadius: 4, display: 'flex', alignItems: 'flex-end', justifyContent: 'center', fontSize: 11, color: 'var(--accent)', fontWeight: 700, pointerEvents: 'none' }}>Unterschrift</div>}
            </div>
            <div style={{ fontSize: 12, color: box ? 'var(--fg-3)' : 'var(--accent)', marginTop: 6 }}>{box ? 'Feld gesetzt. Neu aufziehen, um es zu ändern.' : 'Zieh mit der Maus oder dem Finger ein Feld auf, wo die Unterschrift hin soll.'}</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name des Unterzeichners" aria-label="Name des Unterzeichners" style={fld}/>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="E-Mail (optional)" aria-label="E-Mail" style={fld}/>
            <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={3} placeholder="Nachricht (optional)" aria-label="Nachricht" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
            {email.trim() && <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" className="nyza-check" checked={sendMail} onChange={(e) => setSendMail(e.target.checked)}/>Per Mail schicken (Erinnerung nach 7 Tagen)</label>}
            <Btn variant="primary" disabled={busy || !box} icon={busy ? Ic.loader(14) : Ic.check(14)} onClick={create}>Zur Unterschrift bereitstellen</Btn>
          </div>
        </div>
      )}
      <SignatureList reloadKey={reload}/>
      {picking && <DmsFilePicker onPick={choose} onClose={() => setPicking(false)}/>}
    </div>
  );
}

// ───── Forms app ─────────────────────────────────────────────────────────────
const formLink = (token) => location.origin + (BASE || '') + '/f/' + token;
const FIELD_TYPES = [
  ['text', 'Text'], ['textarea', 'Textfeld (mehrzeilig)'], ['email', 'E-Mail'], ['number', 'Nummer'],
  ['name', 'Name'], ['date', 'Datum'], ['select', 'Auswahl'], ['checkbox', 'Checkbox'], ['file', 'Datei-Upload'],
];
const newFieldKey = () => 'f' + Math.random().toString(36).slice(2, 8);

// Fields named contact_* fill the contact (FormRoutes::contactFromSubmission): enough data to write an invoice.
const CONTACT_FORM_TEMPLATE = () => ({
  title: 'Deine Kontaktdaten', active: 1,
  description: 'Damit wir dir eine Rechnung ausstellen können, brauchen wir kurz deine Daten.',
  fields: [
    { key: 'contact_first', type: 'text', label: 'Vorname', required: true },
    { key: 'contact_last', type: 'text', label: 'Nachname', required: true },
    { key: 'contact_company', type: 'text', label: 'Firma (falls vorhanden)', required: false },
    { key: 'contact_street', type: 'text', label: 'Straße und Hausnummer', required: true },
    { key: 'contact_zip', type: 'text', label: 'PLZ', required: true },
    { key: 'contact_city', type: 'text', label: 'Ort', required: true },
    { key: 'contact_country', type: 'text', label: 'Land', required: false, placeholder: 'Österreich' },
    { key: 'contact_email', type: 'email', label: 'E-Mail', required: false },
    { key: 'contact_phone', type: 'text', label: 'Telefon', required: false },
    { key: 'contact_uid', type: 'text', label: 'UID-Nummer (falls vorhanden)', required: false },
  ].map((f) => ({ placeholder: '', options: [], ...f })),
});

function TurnstileSettings({ cfg, onSaved, onClose }) {
  const [site, setSite] = useState(cfg.site_key || '');
  const [secret, setSecret] = useState('');
  const save = async () => { try { onSaved(await API.saveFormSettings({ site_key: site.trim(), secret_key: secret.trim() })); toast(site.trim() ? 'Spamschutz gespeichert' : 'Spamschutz ausgeschaltet', 'success'); } catch (e) { toast(e.message, 'error'); } };
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  return (
    <PopCard title="Spamschutz für Formulare" onClose={onClose} maxWidth={460}>
      <div style={{ padding: '0 6px 6px', display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13.5 }}>
        <div style={{ color: 'var(--fg-2)', lineHeight: 1.5 }}>Mit Cloudflare Turnstile bestätigen Besucher kurz, dass sie keine Bots sind, meist ohne Klick. Keys gibt es kostenlos unter Cloudflare → Turnstile → „Site hinzufügen“ (Domain: deine Cloud).</div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Site Key</span><input value={site} onChange={(e) => setSite(e.target.value)} placeholder="0x4AAAA…" style={fld}/></label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Secret Key</span><input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={cfg.has_secret ? '•••••• gespeichert (leer lassen = behalten)' : '0x4AAAA…'} style={fld}/></label>
        <div style={{ fontSize: 12, color: 'var(--fg-3)' }}>Site Key leeren schaltet den Schutz aus.</div>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}><Btn variant="primary" size="sm" disabled={!!site.trim() && !secret.trim() && !cfg.has_secret} onClick={save}>Speichern</Btn></div>
      </div>
    </PopCard>
  );
}

function FormsApp({ onBack }) {
  const [formCfg, setFormCfg] = useState(null);
  const [showSpam, setShowSpam] = useState(false);
  useEffect(() => { API.formSettings().then(setFormCfg).catch(() => {}); }, []);
  const [items, setItems] = useState(null);
  const [editing, setEditing] = useState(null); // form object or {} for new
  const [subsFor, setSubsFor] = useState(null);
  const load = () => API.forms().then((d) => setItems(d.forms || [])).catch(loadFail(setItems));
  useEffect(() => { load(); }, []);
  const del = async (f) => { if (!await confirmDialog({ title: 'Formular löschen?', message: `„${f.title}" inkl. Einreichungen wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteForm(f.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const toggleActive = async (f) => { try { await API.updateForm(f.id, { active: f.active ? 0 : 1 }); load(); } catch (e) { toast(e.message, 'error'); } };
  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Formulare']} right={<div style={{ display: 'flex', gap: 8 }}>
        {formCfg && formCfg.can_edit && <Btn variant="glass" size="sm" icon={Ic.shield(14)} onClick={() => setShowSpam(true)}>{formCfg.site_key ? 'Spamschutz an' : 'Spamschutz'}</Btn>}
        <Btn variant="glass" size="sm" icon={Ic.users(14)} onClick={() => setEditing(CONTACT_FORM_TEMPLATE())}>Kontaktdaten anfragen</Btn>
        <Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ title: '', description: '', fields: [], active: 1 })}>Neues Formular</Btn>
      </div>}/>
      {showSpam && <TurnstileSettings cfg={formCfg} onSaved={(d) => { setFormCfg(d); setShowSpam(false); }} onClose={() => setShowSpam(false)}/>}
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {items === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : items.length === 0 ? <EmptyHint icon={Ic.list(40)} title="Keine Formulare" desc="Erstelle ein öffentliches Formular (Kontakt, Onboarding …) und teile den Link. Antworten inkl. Anhänge landen hier."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({ title: '', description: '', fields: [], active: 1 })}>Neues Formular</Btn>}/>
          : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {items.map((f) => (
                <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                  <div style={{ flex: 1, minWidth: 0, cursor: 'pointer' }} onClick={() => setSubsFor(f)}>
                    <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.title}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{f.submissions} Einreichungen · {f.fields.length} Felder</div>
                  </div>
                  <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: f.active ? 'color-mix(in oklab, #22c55e 18%, transparent)' : 'var(--surface-hi)', color: f.active ? '#22c55e' : 'var(--fg-3)', textTransform: 'uppercase', flexShrink: 0, cursor: 'pointer', border: 'none', fontFamily: 'inherit' }} role="switch" aria-checked={!!f.active} tabIndex={0} onKeyDown={pressKey} title={f.active ? 'Formular deaktivieren' : 'Formular aktivieren'} onClick={() => toggleActive(f)}>{f.active ? 'Aktiv' : 'Inaktiv'}</span>
                  <IconBtn size={30} title="Link kopieren" onClick={() => { navigator.clipboard?.writeText(formLink(f.token)); toast('Link kopiert', 'success'); }}>{Ic.copy(15)}</IconBtn>
                  <IconBtn size={30} title="Einreichungen" onClick={() => setSubsFor(f)}>{Ic.inbox(15)}</IconBtn>
                  <IconBtn size={30} title="Bearbeiten" onClick={() => setEditing(f)}>{Ic.fileGen(15)}</IconBtn>
                  <IconBtn size={30} title="Löschen" onClick={() => del(f)}>{Ic.trash(14)}</IconBtn>
                </div>
              ))}
            </div>
          )}
      </div>
      {editing && <FormBuilderModal form={editing} onSaved={() => { setEditing(null); load(); }} onClose={() => setEditing(null)}/>}
      {subsFor && <FormSubmissionsModal form={subsFor} onClose={() => setSubsFor(null)}/>}
    </>
  );
}

function FormBuilderModal({ form, onSaved, onClose }) {
  const [title, setTitle] = useState(form.title || '');
  const [description, setDescription] = useState(form.description || '');
  const [active, setActive] = useState(form.active != null ? !!form.active : true);
  const [fields, setFields] = useState(() => (form.fields || []).map((f) => ({ ...f, key: f.key || newFieldKey() })));
  const [busy, setBusy] = useState(false);
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const addField = () => setFields((s) => [...s, { key: newFieldKey(), type: 'text', label: 'Neues Feld', required: false, placeholder: '', options: [] }]);
  const upd = (i, patch) => setFields((s) => s.map((f, idx) => idx === i ? { ...f, ...patch } : f));
  const move = (i, dir) => setFields((s) => { const a = [...s]; const j = i + dir; if (j < 0 || j >= a.length) return s; [a[i], a[j]] = [a[j], a[i]]; return a; });
  const remove = (i) => setFields((s) => s.filter((_, idx) => idx !== i));
  const save = async () => {
    if (!title.trim()) { toast('Titel erforderlich', 'error'); return; }
    setBusy(true);
    const payload = { title: title.trim(), description: description.trim() || null, active: active ? 1 : 0, fields };
    try { if (form.id) await API.updateForm(form.id, payload); else await API.createForm(payload); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 600, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.list(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{form.id ? 'Formular bearbeiten' : 'Neues Formular'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Titel</span><input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="z. B. Neukunden-Onboarding" placeholder="z. B. Neukunden-Onboarding" style={{ ...fld, height: 42 }}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Beschreibung</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} aria-label="Optionaler Einleitungstext" placeholder="Optionaler Einleitungstext" style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', fontSize: 13.5 }}><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)' }}/> Aktiv (öffentlich erreichbar)</label>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10 }}><span style={{ flex: 1, fontSize: 13, fontWeight: 600 }}>Felder</span><Btn variant="glass" size="sm" icon={Ic.plus(13)} onClick={addField}>Feld</Btn></div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {fields.length === 0 && <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Noch keine Felder — füge welche hinzu.</div>}
              {fields.map((f, i) => (
                <div key={f.key} style={{ borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', padding: 12 }}>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                    <input value={f.label} onChange={(e) => upd(i, { label: e.target.value })} aria-label="Feldbezeichnung" placeholder="Feldbezeichnung" style={{ ...fld, flex: 1 }}/>
                    <select value={f.type} onChange={(e) => upd(i, { type: e.target.value })} style={{ ...fld, width: 160, cursor: 'pointer' }}>{FIELD_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                  </div>
                  {f.type === 'select' && (
                    <input value={(f.options || []).join(', ')} onChange={(e) => upd(i, { options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} aria-label="Optionen, durch Komma getrennt" placeholder="Optionen, durch Komma getrennt" style={{ ...fld, marginBottom: 8 }}/>
                  )}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, cursor: 'pointer', color: 'var(--fg-2)' }}><input type="checkbox" checked={!!f.required} onChange={(e) => upd(i, { required: e.target.checked })} style={{ width: 15, height: 15, accentColor: 'var(--accent)' }}/> Pflichtfeld</label>
                    <span style={{ flex: 1 }}/>
                    <IconBtn size={26} title="Hoch" onClick={() => move(i, -1)}>{Ic.chevronU(14)}</IconBtn>
                    <IconBtn size={26} title="Runter" onClick={() => move(i, 1)}>{Ic.chevronD(14)}</IconBtn>
                    <IconBtn size={26} title="Entfernen" onClick={() => remove(i)}>{Ic.trash(13)}</IconBtn>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={save} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

function FormSubmissionsModal({ form, onClose }) {
  const [subs, setSubs] = useState(null);
  useEffect(() => { API.formSubmissions(form.id).then((d) => setSubs(d.submissions || [])).catch(loadFail(setSubs)); }, [form.id]);
  const labelFor = (k) => (form.fields.find((f) => f.key === k)?.label) || k;
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 640, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Einreichungen · {form.title}</h2>
          <Btn variant="glass" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(formLink(form.token)); toast('Link kopiert', 'success'); }}>Link</Btn>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: 18, overflowY: 'auto' }}>
          {subs === null ? <div style={{ color: 'var(--fg-3)', padding: 16 }}>{Ic.loader(20)}</div>
            : subs.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', padding: 24 }}>Noch keine Einreichungen.</div>
            : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {subs.map((s) => (
                  <div key={s.id} style={{ borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', padding: '12px 14px' }}>
                    <div style={{ fontSize: 11, color: 'var(--fg-4)', marginBottom: 8 }}>{new Date(s.created_at.replace(' ', 'T')).toLocaleString('de-DE')}</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      {Object.entries(s.data).map(([k, v]) => (
                        <div key={k} style={{ display: 'flex', gap: 10, fontSize: 13 }}>
                          <span style={{ width: 150, flexShrink: 0, color: 'var(--fg-3)' }}>{labelFor(k)}</span>
                          <span style={{ flex: 1, color: 'var(--fg)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{String(v) || '—'}</span>
                        </div>
                      ))}
                      {s.files.map((f) => (
                        <div key={f.id} style={{ display: 'flex', gap: 10, fontSize: 13, alignItems: 'center' }}>
                          <span style={{ width: 150, flexShrink: 0, color: 'var(--fg-3)' }}>{labelFor(f.field_key)}</span>
                          <a href={API.formFileUrl(f.id, false)} target="_blank" rel="noreferrer" style={{ flex: 1, color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>{Ic.download(13)} {f.name} <span style={{ color: 'var(--fg-4)' }}>({humanSize(f.size)})</span></a>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
        </div>
      </Glass>
    </div>
  );
}

// ───── Zugänge (credential vault) ────────────────────────────────────────────
const copyText = (v) => { if (v == null || v === '') return; navigator.clipboard?.writeText(String(v)); toast('Kopiert', 'success'); };

function VaultField({ label, value, secret }) {
  const [show, setShow] = useState(false);
  if (value == null || value === '') return null;
  const masked = secret && !show;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: '1px solid var(--border)' }}>
      <span style={{ width: 110, flexShrink: 0, fontSize: 12, color: 'var(--fg-3)' }}>{label}</span>
      <span style={{ flex: 1, minWidth: 0, fontSize: 13.5, fontFamily: secret ? 'var(--font-mono)' : 'inherit', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{masked ? '••••••••••' : value}</span>
      {secret && <IconBtn size={28} title={show ? 'Verbergen' : 'Anzeigen'} onClick={() => setShow((s) => !s)}>{Ic.eye(14)}</IconBtn>}
      <IconBtn size={28} title="Kopieren" onClick={() => copyText(value)}>{Ic.copy(14)}</IconBtn>
    </div>
  );
}

function VaultApp({ onBack }) {
  const [items, setItems] = useState(null);
  const [editing, setEditing] = useState(null);
  const [viewing, setViewing] = useState(null);
  const load = () => API.vault().then((d) => setItems(d.entries || [])).catch(loadFail(setItems));
  useEffect(() => { load(); }, []);
  const del = async (e) => { if (!await confirmDialog({ title: 'Zugang löschen?', message: `„${e.title}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteVault(e.id); load(); } catch (err) { toast(err.message, 'error'); } };
  const open = async (e) => { try { const d = await API.vaultEntry(e.id); setViewing(d.entry); } catch (err) { toast(err.message, 'error'); } };
  const remove = async (e) => { await del(e); if (viewing && viewing.id === e.id) setViewing(null); };
  const wide = useMinWidth(1000); // list left, open entry right
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const shown = (items || []).filter((e) => !needle || [e.title, e.username, e.email, e.url].some((v) => v && String(v).toLowerCase().includes(needle)));
  return (
    <>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Zugänge']} {...(items && items.length ? { search: q, onSearch: setQ } : {})} right={<Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({})}>Neuer Zugang</Btn>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {items === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : items.length === 0 ? <EmptyHint icon={Ic.lock(40)} title="Keine Zugänge" desc="Speichere Logins, Passwörter und Links — verschlüsselt in der Datenbank."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({})}>Neuer Zugang</Btn>}/>
          : (
            <div style={{ display: 'grid', gridTemplateColumns: wide ? 'minmax(280px, 380px) minmax(0, 1fr)' : 'minmax(0, 1fr)', gap: 20, alignItems: 'start' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {shown.length === 0 && <div style={{ padding: 20, textAlign: 'center', color: 'var(--fg-3)', fontSize: 13.5 }}>Keine Treffer.</div>}
              {shown.map((e) => (
                <div key={e.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => open(e)} aria-current={wide && viewing && viewing.id === e.id ? 'true' : undefined} style={{ outline: wide && viewing && viewing.id === e.id ? '2px solid color-mix(in oklab, var(--accent) 70%, transparent)' : 'none', outlineOffset: -1, display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ width: 34, height: 34, borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{Ic.lock(15)}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{e.title}</div>
                    {(e.username || e.email) && <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{e.username || e.email}</div>}
                  </div>
                  <span role="button" tabIndex={0} onKeyDown={pressKey} aria-label={'Mehr zu ' + e.title} className="task-kebab" title="Mehr" onClick={(ev) => { ev.stopPropagation(); const b = ev.currentTarget.getBoundingClientRect(); openContextMenu(b.right, b.bottom, [
                    { label: 'Ansehen', icon: Ic.eye(15), onClick: () => open(e) },
                    { label: 'Bearbeiten', icon: Ic.fileGen(15), onClick: async () => { try { const d = await API.vaultEntry(e.id); setEditing(d.entry); } catch (err) { toast(err.message, 'error'); } } },
                    { separator: true },
                    { label: 'Löschen', icon: Ic.trash(15), danger: true, onClick: () => remove(e) },
                  ]); }} style={{ color: 'var(--fg-3)', cursor: 'pointer', display: 'inline-flex' }}>{Ic.more(16)}</span>
                </div>
              ))}
            </div>
            {wide && (
              <div style={{ position: 'sticky', top: 0 }}>
                {viewing
                  ? <Glass style={{ borderRadius: 'var(--r-lg)', padding: 22 }}><VaultDetail key={viewing.id} entry={viewing} onEdit={() => setEditing(viewing)} onDelete={() => remove(viewing)}/></Glass>
                  : <EmptyHint icon={Ic.lock(36)} title="Zugang auswählen" desc="Links einen Eintrag anklicken, um Benutzer, Passwort und Notizen zu sehen."/>}
              </div>
            )}
            </div>
          )}
      </div>
      {viewing && !wide && <VaultViewModal entry={viewing} onEdit={() => { setEditing(viewing); setViewing(null); }} onDelete={() => remove(viewing)} onClose={() => setViewing(null)}/>}
      {editing && <VaultEntryModal entry={editing} onSaved={() => { const was = viewing; setEditing(null); load(); if (was && was.id === editing.id) open(was); }} onClose={() => setEditing(null)}/>}
    </>
  );
}

function VaultViewModal({ entry, onEdit, onDelete, onClose }) {
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 460, borderRadius: 'var(--r-xl)', padding: 24, maxHeight: '90vh', overflowY: 'auto' }} onClick={(e) => e.stopPropagation()}>
        <VaultDetail entry={entry} onEdit={onEdit} onDelete={onDelete} onClose={onClose}/>
      </Glass>
    </div>
  );
}

// The open entry: in a modal on phones, inline on the right on wide screens.
function VaultDetail({ entry, onEdit, onDelete, onClose }) {
  return (
    <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{Ic.lock(18)}</div>
          <h2 style={{ flex: 1, minWidth: 0, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, overflowWrap: 'anywhere' }}>{entry.title}</h2>
          <IconBtn size={32} title="Bearbeiten" onClick={onEdit}>{Ic.fileGen(16)}</IconBtn>
          {onDelete && <IconBtn size={32} title="Löschen" onClick={onDelete}>{Ic.trash(16)}</IconBtn>}
          {onClose && <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>}
        </div>
        <div style={{ marginTop: 8 }}>
          <VaultField label="Benutzer" value={entry.username}/>
          <VaultField label="E-Mail" value={entry.email}/>
          <VaultField label="Passwort" value={entry.password} secret/>
          {entry.url && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderTop: '1px solid var(--border)' }}>
              <span style={{ width: 110, flexShrink: 0, fontSize: 12, color: 'var(--fg-3)' }}>Link</span>
              <a href={/^https?:\/\//.test(entry.url) ? entry.url : 'https://' + entry.url} target="_blank" rel="noreferrer" style={{ flex: 1, minWidth: 0, fontSize: 13.5, color: 'var(--accent)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.url}</a>
              <IconBtn size={28} title="Kopieren" onClick={() => copyText(entry.url)}>{Ic.copy(14)}</IconBtn>
            </div>
          )}
          {(entry.fields || []).map((f, i) => <VaultField key={i} label={f.label} value={f.value} secret={f.secret}/>)}
          {entry.notes && (
            <div style={{ padding: '10px 0', borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 12, color: 'var(--fg-3)', marginBottom: 4 }}>Notizen</div>
              <div style={{ fontSize: 13, color: 'var(--fg-2)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{entry.notes}</div>
            </div>
          )}
        </div>
    </>
  );
}

function VaultEntryModal({ entry, onSaved, onClose }) {
  const [title, setTitle] = useState(entry.title || '');
  const [username, setUsername] = useState(entry.username || '');
  const [email, setEmail] = useState(entry.email || '');
  const [url, setUrl] = useState(entry.url || '');
  const [password, setPassword] = useState(entry.password || '');
  const [notes, setNotes] = useState(entry.notes || '');
  const [fields, setFields] = useState(entry.fields || []);
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const gen = () => { const c = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%&*'; let p = ''; const a = crypto.getRandomValues(new Uint32Array(20)); for (let i = 0; i < 20; i++) p += c[a[i] % c.length]; setPassword(p); setShowPw(true); };
  const save = async () => {
    if (!title.trim()) { toast('Titel erforderlich', 'error'); return; }
    setBusy(true);
    const payload = { title: title.trim(), username: username.trim() || null, email: email.trim() || null, url: url.trim() || null, password, notes, fields: fields.filter((f) => (f.label || f.value)) };
    try { if (entry.id) await API.updateVault(entry.id, payload); else await API.createVault(payload); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 480, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.lock(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{entry.id ? 'Zugang bearbeiten' : 'Neuer Zugang'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Titel</span><input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="z. B. Hosting-Account" placeholder="z. B. Hosting-Account" style={fld}/></label>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Benutzer</span><input value={username} onChange={(e) => setUsername(e.target.value)} style={fld}/></label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>E-Mail</span><input value={email} onChange={(e) => setEmail(e.target.value)} style={fld}/></label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Passwort</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} style={{ ...fld, flex: 1, fontFamily: 'var(--font-mono)' }}/>
              <IconBtn size={42} title={showPw ? 'Verbergen' : 'Anzeigen'} onClick={() => setShowPw((s) => !s)} style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>{Ic.eye(15)}</IconBtn>
              <IconBtn size={42} title="Generieren" onClick={gen} style={{ border: '1px solid var(--border)', borderRadius: 'var(--r-sm)' }}>{Ic.bolt(15)}</IconBtn>
            </div>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Link</span><input value={url} onChange={(e) => setUrl(e.target.value)} aria-label="https://" placeholder="https://…" style={fld}/></label>
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}><span style={{ flex: 1, fontSize: 12.5, fontWeight: 600 }}>Weitere Felder</span><Btn variant="glass" size="sm" icon={Ic.plus(12)} onClick={() => setFields((s) => [...s, { label: '', value: '', secret: false }])}>Feld</Btn></div>
            {fields.map((f, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' }}>
                <input value={f.label} onChange={(e) => setFields((s) => s.map((x, idx) => idx === i ? { ...x, label: e.target.value } : x))} aria-label="Bezeichnung" placeholder="Bezeichnung" style={{ ...fld, width: 130 }}/>
                <input value={f.value} onChange={(e) => setFields((s) => s.map((x, idx) => idx === i ? { ...x, value: e.target.value } : x))} aria-label="Wert" placeholder="Wert" style={{ ...fld, flex: 1 }}/>
                <IconBtn size={32} title={f.secret ? 'Geheim' : 'Sichtbar'} onClick={() => setFields((s) => s.map((x, idx) => idx === i ? { ...x, secret: !x.secret } : x))} style={{ color: f.secret ? 'var(--accent)' : undefined }}>{Ic.lock(14)}</IconBtn>
                <IconBtn size={32} title="Entfernen" onClick={() => setFields((s) => s.filter((_, idx) => idx !== i))}>{Ic.trash(13)}</IconBtn>
              </div>
            ))}
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Notizen</span><textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={save} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Mail app ───────────────────────────────────────────────────────────────
function MailApp({ onBack }) {
  const [boxes, setBoxes] = useState(null);
  const [imapAvail, setImapAvail] = useState(true);
  const [active, setActive] = useState(null);
  const [msgs, setMsgs] = useState(null);
  const [reading, setReading] = useState(null);
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState(null);
  const [fetching, setFetching] = useState(false);

  const loadBoxes = () => API.mailboxes().then((d) => { setBoxes(d.mailboxes || []); setImapAvail(!!d.imap_available); setActive((a) => a || (d.mailboxes?.[0]?.id ?? null)); }).catch(loadFail(setBoxes));
  useEffect(() => { loadBoxes(); }, []);
  const box = (boxes || []).find((b) => b.id === active) || null;
  const loadMsgs = () => { if (!box || !box.imap_host) { setMsgs([]); return; } setMsgs(null); API.mailMessages(box.id).then((d) => setMsgs(d.messages || [])).catch((e) => { setMsgs([]); toast(e.message, 'error'); }); };
  useEffect(() => { setReading(null); loadMsgs(); }, [active]);

  const openMsg = async (m) => { try { const d = await API.mailRead(box.id, m.uid); setReading(d.message); setMsgs((s) => (s || []).map((x) => x.uid === m.uid ? { ...x, seen: true } : x)); } catch (e) { toast(e.message, 'error'); } };
  const isPhone = useIsMobile(); // phones: list OR open message, never both squeezed side by side
  const wideMail = useMinWidth(1000);
  const unseen = (msgs || []).filter((m) => !m.seen).length;
  const mailNav = (boxes || []).map((b) => ({ id: b.id, label: b.name + (b.is_belege ? ' · Belege' : ''), icon: Ic.inbox(16), count: b.id === active && msgs && unseen ? unseen : undefined }));
  const fetchBelege = async () => { setFetching(true); try { const d = await API.mailFetchBelege(box.id); toast(d.imported + (d.imported === 1 ? ' Beleg importiert' : ' Belege importiert'), 'success'); } catch (e) { toast(e.message, 'error'); } finally { setFetching(false); } };

  return (
    <>
      <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
      {boxes && boxes.length > 0 && (
        <AppSideNav title="Mail" icon={Ic.inbox(16)} items={mailNav} active={active} onSelect={(id) => setActive(id)}>
          {box && <button type="button" className="nyza-sidenav-item" onClick={() => setEditing(box)}><span className="nyza-sidenav-ic">{Ic.cog(16)}</span><span style={{ flex: 1 }}>Postfach bearbeiten</span></button>}
          <button type="button" className="nyza-sidenav-item" onClick={() => setEditing({})}><span className="nyza-sidenav-ic">{Ic.plus(16)}</span><span style={{ flex: 1 }}>Postfach hinzufügen</span></button>
        </AppSideNav>
      )}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <TopBar crumbs={[{ label: 'Apps', onClick: onBack }, 'Mail']} right={
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {boxes && boxes.length > 0 && (
            <select className="nyza-app-tabs" aria-label="Postfach" value={active || ''} onChange={(e) => setActive(Number(e.target.value))} style={{ height: 32, padding: '0 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 12.5, color: 'var(--fg)', fontFamily: 'inherit', cursor: 'pointer', maxWidth: 200 }}>
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name}{b.is_belege ? ' · Belege' : ''}</option>)}
            </select>
          )}
          {box && <Btn variant="glass" size="sm" icon={Ic.cog(13)} className="nyza-app-tabs" aria-label="Postfach bearbeiten" title="Postfach bearbeiten" onClick={() => setEditing(box)}><span className="nyza-tb-label">Bearbeiten</span></Btn>}
          {box && <Btn variant="primary" size="sm" icon={Ic.upload(13)} onClick={() => setComposing(true)}>Verfassen</Btn>}
          <Btn variant="glass" size="sm" icon={Ic.plus(13)} className={boxes && boxes.length ? 'nyza-app-tabs' : ''} aria-label="Postfach hinzufügen" title="Postfach hinzufügen" onClick={() => setEditing({})}><span className="nyza-tb-label">Postfach</span></Btn>
        </div>
      }/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {!imapAvail && boxes && boxes.length > 0 && (
          <div style={{ marginBottom: 16, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'color-mix(in oklab, #eab308 14%, var(--surface))', border: '1px solid color-mix(in oklab, #eab308 40%, var(--border))', fontSize: 12.5, color: 'var(--fg-2)' }}>
            {Ic.bolt(13)} Postfach-Abruf (IMAP) benötigt die PHP-Erweiterung <b>php-imap</b> am Server. Senden (SMTP) und Belege-Import funktionieren erst danach.
          </div>
        )}
        {boxes === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : boxes.length === 0 ? <EmptyHint icon={Ic.inbox(40)} title="Kein Postfach" desc="Verbinde ein E-Mail-Konto (IMAP/SMTP). Du kannst mehrere Postfächer anlegen und ein Belege-Postfach festlegen, dessen Anhänge automatisch als offene Belege gebucht werden."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({})}>Postfach hinzufügen</Btn>}/>
          : (
            <div style={{ display: 'grid', gridTemplateColumns: isPhone ? 'minmax(0, 1fr)' : 'minmax(260px, 380px) minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
              <div style={{ display: isPhone && reading ? 'none' : 'block', minWidth: 0 }}>
                {box?.is_belege && box.belege_folder_id && (
                  <div style={{ marginBottom: 12 }}><Btn variant="glass" size="sm" disabled={fetching} icon={fetching ? Ic.loader(13) : Ic.download(13)} onClick={fetchBelege}>Belege jetzt abrufen</Btn></div>
                )}
                {!box?.imap_host ? <div style={{ fontSize: 13, color: 'var(--fg-3)', padding: 16 }}>Für dieses Postfach ist kein IMAP-Server hinterlegt — Posteingang nicht verfügbar. (Senden geht trotzdem.)</div>
                  : msgs === null ? <div style={{ color: 'var(--fg-3)', padding: 16 }}>{Ic.loader(20)}</div>
                  : msgs.length === 0 ? <div style={{ fontSize: 13, color: 'var(--fg-3)', padding: 16 }}>Posteingang leer.</div>
                  : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {msgs.map((m) => (
                        <div key={m.uid} role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => openMsg(m)} aria-current={reading?.uid === m.uid ? 'true' : undefined} style={{ padding: '10px 12px', borderRadius: 'var(--r-sm)', background: reading?.uid === m.uid ? 'var(--surface-hi)' : 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            {!m.seen && <span style={{ width: 7, height: 7, borderRadius: 4, background: 'var(--accent)', flexShrink: 0 }}/>}
                            <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: m.seen ? 400 : 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.subject}</span>
                            {m.attachments > 0 && <span style={{ color: 'var(--fg-3)', flexShrink: 0 }}>{Ic.fileGen(12)}</span>}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 3, display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                            <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.from}</span>
                            <span style={{ flexShrink: 0 }}>{m.date}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
              </div>
              {!reading && !isPhone && box?.imap_host && (
                <EmptyHint icon={Ic.inbox(36)} title="Nachricht auswählen" desc={wideMail ? 'Links eine Mail anklicken, sie öffnet sich hier.' : 'Eine Mail anklicken, sie öffnet sich hier.'}/>
              )}
              {reading && (
                <Glass style={{ borderRadius: 'var(--r-lg)', padding: isPhone ? 16 : 20, alignSelf: 'flex-start', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 12 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{reading.subject || '(kein Betreff)'}</h2>
                      <div style={{ fontSize: 12, color: 'var(--fg-3)', marginTop: 4 }}>{reading.from} · {reading.date}</div>
                    </div>
                    <IconBtn size={30} title="Antworten" onClick={() => setComposing({ to: reading.from.replace(/.*<(.+)>.*/, '$1'), subject: 'Re: ' + reading.subject })}>{Ic.share(15)}</IconBtn>
                    <IconBtn size={30} title={isPhone ? 'Zurück zur Liste' : 'Schließen'} onClick={() => setReading(null)}>{Ic.close(15)}</IconBtn>
                  </div>
                  {reading.attachments?.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                      {reading.attachments.map((a) => (
                        <a key={a.part} href={API.mailAttachmentUrl(box.id, reading.uid, a.part)} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', fontSize: 12, color: 'var(--accent)' }}>{Ic.download(12)} {a.name} <span style={{ color: 'var(--fg-4)' }}>({humanSize(a.size)})</span></a>
                      ))}
                    </div>
                  )}
                  <div style={{ fontSize: 13.5, color: 'var(--fg-2)', whiteSpace: 'pre-wrap', wordBreak: 'break-word', lineHeight: 1.5 }}>{reading.body || '(kein Textinhalt)'}</div>
                </Glass>
              )}
            </div>
          )}
      </div>
      </div>
      </div>
      {editing && <MailboxModal mailbox={editing} onSaved={() => { setEditing(null); loadBoxes(); }} onDeleted={() => { setEditing(null); setActive(null); loadBoxes(); }} onClose={() => setEditing(null)}/>}
      {composing && box && <ComposeModal mailbox={box} initial={typeof composing === 'object' ? composing : null} onClose={() => setComposing(false)}/>}
    </>
  );
}

function MailboxModal({ mailbox, onSaved, onDeleted, onClose }) {
  const isNew = !mailbox.id;
  const [f, setF] = useState({
    name: mailbox.name || '', email: mailbox.email || '',
    imap_host: mailbox.imap_host || '', imap_port: mailbox.imap_port || 993, imap_user: mailbox.imap_user || '', imap_pass: '', imap_ssl: mailbox.imap_ssl != null ? !!mailbox.imap_ssl : true,
    smtp_host: mailbox.smtp_host || '', smtp_port: mailbox.smtp_port || 465, smtp_user: mailbox.smtp_user || '', smtp_pass: '', smtp_secure: mailbox.smtp_secure || 'ssl',
    from_name: mailbox.from_name || '', is_belege: !!mailbox.is_belege, belege_folder_id: mailbox.belege_folder_id || '',
  });
  const [folders, setFolders] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { API.allFolders().then((d) => setFolders(d.folders || [])).catch(() => {}); }, []);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const fld = { height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const lbl = { fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' };
  const save = async () => {
    if (!f.email.trim()) { toast('E-Mail erforderlich', 'error'); return; }
    setBusy(true);
    const body = { ...f, belege_folder_id: f.belege_folder_id || null };
    if (!body.imap_pass) delete body.imap_pass;
    if (!body.smtp_pass) delete body.smtp_pass;
    try { if (isNew) await API.createMailbox(body); else await API.updateMailbox(mailbox.id, body); onSaved(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const del = async () => { if (!await confirmDialog({ title: 'Postfach löschen?', message: `„${f.name || f.email}" wird entfernt.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deleteMailbox(mailbox.id); onDeleted(); } catch (e) { toast(e.message, 'error'); } };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 520, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.inbox(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{isNew ? 'Postfach hinzufügen' : 'Postfach bearbeiten'}</h2>
          {!isNew && <IconBtn size={32} title="Löschen" onClick={del}>{Ic.trash(16)}</IconBtn>}
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Anzeigename</span><input value={f.name} onChange={(e) => set('name', e.target.value)} aria-label="z. B. Büro" placeholder="z. B. Büro" style={fld}/></label>
            <label style={{ flex: 1.4, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>E-Mail</span><input value={f.email} onChange={(e) => set('email', e.target.value)} aria-label="name@firma.at" placeholder="name@firma.at" style={fld}/></label>
          </div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: 'var(--fg-3)', marginTop: 4 }}>Empfang (IMAP)</div>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 2, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>IMAP-Server</span><input value={f.imap_host} onChange={(e) => set('imap_host', e.target.value)} aria-label="imap.firma.at" placeholder="imap.firma.at" style={fld}/></label>
            <label style={{ width: 80, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Port</span><input type="number" value={f.imap_port} onChange={(e) => set('imap_port', e.target.value)} style={fld}/></label>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Benutzer</span><input value={f.imap_user} onChange={(e) => set('imap_user', e.target.value)} aria-label="(meist E-Mail)" placeholder="(meist E-Mail)" style={fld}/></label>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Passwort</span><input type="password" value={f.imap_pass} onChange={(e) => set('imap_pass', e.target.value)} placeholder={mailbox.has_imap_pass ? '•••••••• (unverändert)' : ''} style={fld}/></label>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}><input type="checkbox" checked={f.imap_ssl} onChange={(e) => set('imap_ssl', e.target.checked)} style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}/> SSL/TLS (Port 993)</label>

          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, textTransform: 'uppercase', color: 'var(--fg-3)', marginTop: 4 }}>Versand (SMTP)</div>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 2, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>SMTP-Server</span><input value={f.smtp_host} onChange={(e) => set('smtp_host', e.target.value)} aria-label="smtp.firma.at" placeholder="smtp.firma.at" style={fld}/></label>
            <label style={{ width: 80, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Port</span><input type="number" value={f.smtp_port} onChange={(e) => set('smtp_port', e.target.value)} style={fld}/></label>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <label style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Passwort</span><input type="password" value={f.smtp_pass} onChange={(e) => set('smtp_pass', e.target.value)} placeholder={mailbox.has_smtp_pass ? '•••••••• (unverändert)' : ''} style={fld}/></label>
            <label style={{ width: 110, display: 'flex', flexDirection: 'column', gap: 5 }}><span style={lbl}>Sicherheit</span><select value={f.smtp_secure} onChange={(e) => set('smtp_secure', e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="ssl">SSL</option><option value="tls">STARTTLS</option><option value="none">Keine</option></select></label>
          </div>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" checked={f.is_belege} onChange={(e) => set('is_belege', e.target.checked)} style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}/> Als <b>Belege-Postfach</b> verwenden</label>
            {f.is_belege && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 10 }}><span style={lbl}>Belege-Ordner (Anhänge landen hier + werden als offener Beleg gebucht)</span>
                <select value={f.belege_folder_id} onChange={(e) => set('belege_folder_id', e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">— Ordner wählen —</option>{folders.map((fo) => <option key={fo.id} value={fo.id}>{fo.name}</option>)}</select>
              </label>
            )}
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={save} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
    </div>
  );
}

function ComposeModal({ mailbox, initial, onClose }) {
  const [to, setTo] = useState(initial?.to || '');
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState(initial?.subject || '');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef(null);
  const fld = { padding: '10px 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const send = async () => {
    if (!to.trim()) { toast('Empfänger fehlt', 'error'); return; }
    setBusy(true);
    try { await API.mailSend(mailbox.id, { to, cc, subject, body }); toast('Gesendet', 'success'); onClose(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 560, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, margin: 0 }}>Neue E-Mail · {mailbox.email}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 10, overflowY: 'auto' }}>
          <input value={to} onChange={(e) => setTo(e.target.value)} aria-label="An (Komma-getrennt)" placeholder="An (Komma-getrennt)" style={fld}/>
          <input value={cc} onChange={(e) => setCc(e.target.value)} aria-label="Cc (optional)" placeholder="Cc (optional)" style={fld}/>
          <input value={subject} onChange={(e) => setSubject(e.target.value)} aria-label="Betreff" placeholder="Betreff" style={fld}/>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <textarea ref={bodyRef} value={body} onChange={(e) => setBody(e.target.value)} rows={8} aria-label="Nachricht" placeholder="Nachricht…" style={{ ...fld, flex: 1, resize: 'vertical' }}/>
            <SnippetPicker textareaRef={bodyRef} onInsert={setBody}/>
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Abbrechen</Btn>
          <Btn variant="primary" disabled={busy} onClick={send} icon={busy ? Ic.loader(15) : Ic.upload(15)}>Senden</Btn>
        </div>
      </Glass>
    </div>
  );
}

// ───── Kundenportal app ───────────────────────────────────────────────────────
const portalLink = (token) => location.origin + (BASE || '') + '/portal/' + token;

function KundenportalApp({ onBack, crumbs, header }) {
  const [items, setItems] = useState(null);
  const [editing, setEditing] = useState(null);
  const load = () => API.portals().then((d) => setItems(d.portals || [])).catch(loadFail(setItems));
  useEffect(() => { load(); }, []);
  const del = async (p) => { if (!await confirmDialog({ title: 'Portal löschen?', message: `„${p.name}" wird gelöscht.`, confirmLabel: 'Löschen', danger: true })) return; try { await API.deletePortal(p.id); load(); } catch (e) { toast(e.message, 'error'); } };
  const open = async (p) => { try { const d = await API.portal(p.id); setEditing(d.portal); } catch (e) { toast(e.message, 'error'); } };
  return (
    <>
      <TopBar crumbs={crumbs || [{ label: 'Apps', onClick: onBack }, 'Kundenportal']} right={<Btn variant="primary" size="sm" icon={Ic.plus(14)} onClick={() => setEditing({ _new: true })}>Neues Portal</Btn>}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '24px 32px 80px' }}>
        {header}
        {items === null ? <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
          : items.length === 0 ? <EmptyHint icon={Ic.users(40)} title="Kein Kundenportal" desc="Lege pro Kunde ein passwortgeschütztes Portal an: seine Rechnungen/Angebote erscheinen automatisch, Ordner hängst du manuell an."
              actions={<Btn variant="primary" size="md" icon={Ic.plus(14)} onClick={() => setEditing({ _new: true })}>Neues Portal</Btn>}/>
          : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {items.map((p) => (
                <div key={p.id} className="nyza-listrow" role="button" tabIndex={0} onKeyDown={pressKey} onClick={() => open(p)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}>
                  <div style={{ width: 34, height: 34, borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{Ic.users(15)}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>{p.contact_name ? p.contact_name + ' · ' : ''}{p.items} Ordner/Dateien{p.upload_folders ? ' · ' + p.upload_folders + ' Upload-Ordner' : ''}{p.has_password ? ' · 🔒' : ''}</div>
                  </div>
                  <IconBtn size={30} title="Link kopieren" onClick={(e) => { e.stopPropagation(); navigator.clipboard?.writeText(portalLink(p.token)); toast('Link kopiert', 'success'); }}>{Ic.copy(15)}</IconBtn>
                  <IconBtn size={30} title="Löschen" onClick={(e) => { e.stopPropagation(); del(p); }}>{Ic.trash(14)}</IconBtn>
                </div>
              ))}
            </div>
          )}
      </div>
      {editing && <PortalEditModal portal={editing} onSaved={load} onClose={() => setEditing(null)}/>}
    </>
  );
}

function PortalEditModal({ portal, onSaved, onClose }) {
  const isNew = !!portal._new;
  const [p, setP] = useState(portal);
  const idRef = useRef(portal.id || null);
  const createRef = useRef(null);
  const [name, setName] = useState(portal.name || '');
  const [contactId, setContactId] = useState(portal.contact_id ? String(portal.contact_id) : '');
  const [intro, setIntro] = useState(portal.intro || '');
  const [password, setPassword] = useState('');
  const [uploadPassword, setUploadPassword] = useState('');
  const [uploadFolderIds, setUploadFolderIds] = useState(() => new Set((portal.upload_folders || []).map((f) => f.id)));
  const [homeFolderId, setHomeFolderId] = useState(portal.home_folder_id ? String(portal.home_folder_id) : '');
  const [english, setEnglish] = useState(portal.lang === 'en');
  useEffect(() => { if (homeFolderId && !uploadFolderIds.has(Number(homeFolderId))) setHomeFolderId(''); }, [uploadFolderIds]); // eslint-disable-line react-hooks/exhaustive-deps
  const [newSubName, setNewSubName] = useState('');
  const [newSubParent, setNewSubParent] = useState('');
  const [contacts, setContacts] = useState([]);
  const [folders, setFolders] = useState([]);
  const [sigs, setSigs] = useState([]);
  const [uploads, setUploads] = useState([]);
  const [addFolder, setAddFolder] = useState('');
  const [addSig, setAddSig] = useState('');
  const [addUp, setAddUp] = useState('');
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const loadAllFolders = () => API.allFolders().then((d) => setFolders(d.folders || [])).catch(() => {});
  useEffect(() => {
    API.contacts({}).then((d) => setContacts(d.contacts || [])).catch(() => {});
    loadAllFolders();
    API.signatures().then((d) => setSigs(d.requests || [])).catch(() => {});
    API.uploadLinks().then((d) => setUploads(d.upload_links || d.links || [])).catch(() => {});
  }, []);
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const reload = async () => { if (!idRef.current) return; const d = await API.portal(idRef.current); setP(d.portal); };
  const body = () => {
    const b = { name: name.trim() || 'Kundenportal', contact_id: contactId || null, intro: intro.trim() || null, upload_folder_ids: [...uploadFolderIds], home_folder_id: homeFolderId || null, lang: english ? 'en' : '' };
    if (password) b.password = password;
    if (uploadPassword) b.upload_password = uploadPassword;
    return b;
  };
  const createSubfolder = async () => {
    if (!newSubName.trim()) return;
    try {
      const d = await API.newFolder({ name: newSubName.trim(), kind: 'normal', tone: 'violet', parent_id: newSubParent ? Number(newSubParent) : null });
      await loadAllFolders();
      setUploadFolderIds((s) => new Set(s).add(d.folder.id));
      setNewSubName(''); setNewSubParent('');
      toast('Unterordner erstellt und freigegeben', 'success');
    } catch (e) { toast(e.message, 'error'); }
  };
  // Create exactly once, even across rapid concurrent calls (attach + save).
  const ensureSaved = async () => {
    if (idRef.current) return idRef.current;
    if (!createRef.current) {
      createRef.current = API.createPortal(body()).then((d) => { idRef.current = d.portal.id; setP(d.portal); setPassword(''); setUploadPassword(''); onSaved && onSaved(); return d.portal.id; });
    }
    return createRef.current;
  };
  const saveBase = async () => {
    if (!idRef.current) { await ensureSaved(); return; }
    const d = await API.updatePortal(idRef.current, body()); setP(d.portal); setPassword(''); setUploadPassword(''); onSaved && onSaved();
  };
  const saveAndClose = async () => { setBusy(true); try { await saveBase(); toast('Gespeichert', 'success'); onClose(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); } };
  const attachFolder = async () => { if (!addFolder) return; try { const id = await ensureSaved(); await API.portalAddItem(id, { folder_id: Number(addFolder) }); setAddFolder(''); await reload(); onSaved && onSaved(); } catch (e) { toast(e.message, 'error'); } };
  const attachFile = async (f) => { setPicking(false); try { const id = await ensureSaved(); await API.portalAddItem(id, { file_id: f.id }); await reload(); onSaved && onSaved(); } catch (e) { toast(e.message, 'error'); } };
  const attachSig = async () => { if (!addSig) return; try { const id = await ensureSaved(); await API.portalAddItem(id, { signature_id: Number(addSig) }); setAddSig(''); await reload(); onSaved && onSaved(); } catch (e) { toast(e.message, 'error'); } };
  const attachUp = async () => { if (!addUp) return; try { const id = await ensureSaved(); await API.portalAddItem(id, { upload_link_id: Number(addUp) }); setAddUp(''); await reload(); onSaved && onSaved(); } catch (e) { toast(e.message, 'error'); } };
  const removeItem = async (it) => { try { await API.portalRemoveItem(p.id, it.id); await reload(); onSaved && onSaved(); } catch (e) { toast(e.message, 'error'); } };
  const link = p.token ? portalLink(p.token) : '';
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 540, borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }} onClick={(e) => e.stopPropagation()}>
        <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ width: 38, height: 38, borderRadius: 'var(--r-sm)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.users(18)}</div>
          <h2 style={{ flex: 1, fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0 }}>{isNew ? 'Neues Kundenportal' : 'Portal bearbeiten'}</h2>
          <IconBtn size={32} title="Schließen" onClick={onClose}>{Ic.close(16)}</IconBtn>
        </div>
        <div style={{ padding: '18px 24px', display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
          {link && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 8px 8px 14px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
              <span style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{link}</span>
              <Btn variant="primary" size="sm" icon={Ic.copy(13)} onClick={() => { navigator.clipboard?.writeText(link); toast('Link kopiert', 'success'); }}>Kopieren</Btn>
            </div>
          )}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Name</span><input value={name} onChange={(e) => setName(e.target.value)} aria-label="z. B. Familie Müller" placeholder="z. B. Familie Müller" style={fld}/></label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Kunde (Rechnungen/Angebote erscheinen automatisch)</span>
            <select value={contactId} onChange={(e) => setContactId(e.target.value)} style={{ ...fld, cursor: 'pointer' }}><option value="">— keiner —</option>{contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Begrüßungstext (optional)</span><textarea value={intro} onChange={(e) => setIntro(e.target.value)} rows={2} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/></label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}><input type="checkbox" className="nyza-check" checked={english} onChange={(e) => setEnglish(e.target.checked)}/>Portal und Mails auf Englisch</label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}><span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Passwort {p.has_password ? '(leer = unverändert)' : ''}</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={p.has_password ? '••••••••' : 'Zugangspasswort'} style={fld}/></label>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 4 }}>Upload-Bereich für den Kunden</div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginBottom: 10 }}>Der Kunde kann in die ausgewählten Ordner hochladen — nichts löschen, keine anderen Ordner sehen.</div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, marginBottom: 10 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Upload-Passwort (eigenes, optional) {p.has_upload_password ? '(leer = unverändert)' : ''}</span>
              <input type="password" value={uploadPassword} onChange={(e) => setUploadPassword(e.target.value)} placeholder={p.has_upload_password ? '••••••••' : 'Ohne = öffentlich hochladbar'} style={fld}/>
            </label>
            <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)', display: 'block', marginBottom: 5 }}>Freigegebene Ordner ({uploadFolderIds.size})</span>
            <FolderTreePicker allFolders={folders} value={uploadFolderIds} onChange={setUploadFolderIds} multi maxHeight={180}/>
            {uploadFolderIds.size > 0 && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 10 }}>
                <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Hauptordner (Kundenordner)</span>
                <select value={homeFolderId} onChange={(e) => setHomeFolderId(e.target.value)} style={{ ...fld, height: 36, cursor: 'pointer' }}>
                  <option value="">— keiner, Kunde sieht Ordner-Kacheln —</option>
                  {folders.filter((f) => uploadFolderIds.has(f.id)).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
                <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>Wird dem Kunden direkt geöffnet angezeigt, nicht als anklickbare Kachel.</span>
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
              <select value={newSubParent} onChange={(e) => setNewSubParent(e.target.value)} style={{ ...fld, flex: '1 1 140px', height: 36 }}>
                <option value="">Neuer Unterordner in: Hauptebene</option>
                {folders.map((f) => <option key={f.id} value={f.id}>in „{f.name}"</option>)}
              </select>
              <input value={newSubName} onChange={(e) => setNewSubName(e.target.value)} aria-label="z. B. Video Juli 2026" placeholder="z. B. Video Juli 2026" style={{ ...fld, flex: '1 1 140px', height: 36 }}/>
              <Btn variant="glass" size="sm" disabled={!newSubName.trim()} onClick={createSubfolder} icon={Ic.plus(13)}>Erstellen & freigeben</Btn>
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>Angehängte Ordner & Dateien</div>
            {(p.item_list || []).length === 0 && <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginBottom: 8 }}>Noch nichts angehängt.</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              {(p.item_list || []).map((it) => (
                <div key={it.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--fg-3)' }}>{(it.kind === 'folder' ? Ic.folder : it.kind === 'signature' ? Ic.check : it.kind === 'upload' ? Ic.inbox : Ic.fileGen)(15)}</span>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.name}{it.kind === 'signature' ? ' · Signatur' : it.kind === 'upload' ? ' · Upload' : ''}</span>
                  <IconBtn size={28} title="Entfernen" onClick={() => removeItem(it)}>{Ic.close(14)}</IconBtn>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <select value={addFolder} onChange={(e) => setAddFolder(e.target.value)} style={{ ...fld, flex: 1, minWidth: 160, height: 38 }}><option value="">Ordner anhängen…</option>{folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
              <Btn variant="glass" size="sm" disabled={!addFolder} onClick={attachFolder} icon={Ic.plus(13)}>Ordner</Btn>
              <Btn variant="glass" size="sm" onClick={async () => { await ensureSaved(); setPicking(true); }} icon={Ic.fileGen(13)}>Datei</Btn>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <select value={addSig} onChange={(e) => setAddSig(e.target.value)} style={{ ...fld, flex: 1, minWidth: 160, height: 38 }}><option value="">Signatur-Anfrage…</option>{sigs.map((s) => <option key={s.id} value={s.id}>{s.title}{s.status === 'signed' ? ' ✓' : ''}</option>)}</select>
              <Btn variant="glass" size="sm" disabled={!addSig} onClick={attachSig} icon={Ic.check(13)}>Signatur</Btn>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select value={addUp} onChange={(e) => setAddUp(e.target.value)} style={{ ...fld, flex: 1, minWidth: 160, height: 38 }}><option value="">Upload-Anfrage…</option>{uploads.map((u) => <option key={u.id} value={u.id}>{u.title}</option>)}</select>
              <Btn variant="glass" size="sm" disabled={!addUp} onClick={attachUp} icon={Ic.inbox(13)}>Upload</Btn>
            </div>
          </div>
        </div>
        <div style={{ padding: '16px 24px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Btn variant="ghost" onClick={onClose}>Schließen</Btn>
          <Btn variant="primary" disabled={busy} onClick={saveAndClose} icon={busy ? Ic.loader(15) : Ic.check(15)}>Speichern</Btn>
        </div>
      </Glass>
      {picking && <DmsFilePicker onPick={attachFile} onClose={() => setPicking(false)}/>}
    </div>
  );
}

// ───── Activity view (upload history) ──────────────────────────────────────
function ActivityView({ refreshTick }) {
  const [items, setItems] = useState(null);
  useEffect(() => { API.activity().then((d) => setItems(d.activity || [])).catch(loadFail(setItems)); }, [refreshTick]);

  const meta = (kind) => ({
    file_uploaded:       { icon: Ic.upload,  label: 'Datei hochgeladen', color: 'var(--accent)' },
    external_upload:     { icon: Ic.inbox,   label: 'Externer Upload',   color: 'var(--success)' },
    share_created:       { icon: Ic.share,   label: 'Share-Link erstellt', color: 'var(--accent)' },
    upload_link_created: { icon: Ic.link,    label: 'Upload-Link erstellt', color: 'var(--accent)' },
  }[kind] || { icon: Ic.bolt, label: kind, color: 'var(--fg-3)' });

  return (
    <>
      <TopBar crumbs={['Aktivität']}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 60px' }}>
        <SectionHeader title="Verlauf" count={items ? items.length : null}/>
        {items === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : items.length === 0 ? (
          <EmptyHint icon={Ic.clock(40)} title="Noch keine Aktivität" desc="Uploads, geteilte Links und Upload-Links erscheinen hier."/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
            {items.map((a) => {
              const m = meta(a.kind);
              const p = a.payload || {};
              return (
                <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                  <div style={{ width: 34, height: 34, borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', color: m.color, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{m.icon(16)}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                      {m.label}
                      {p.name && <span style={{ color: 'var(--fg-2)', fontWeight: 400 }}> · {p.name}</span>}
                      {p.uploader_name && <span style={{ color: 'var(--accent)', fontWeight: 400 }}> · von {p.uploader_name}</span>}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)', marginTop: 2 }}>
                      {p.size != null && <span>{humanSize(p.size)} · </span>}{timeAgo(a.created_at)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

// ───── Papierkorb / Trash view ─────────────────────────────────────────────
function TrashView({ refreshTick, onOpenFile, afterChange }) {
  const [files, setFiles] = useState(null);
  const load = useCallback(() => { API.trash().then((d) => setFiles(d.files || [])).catch(loadFail(setFiles)); }, []);
  useEffect(() => { load(); }, [load, refreshTick]);

  const restore = async (f) => { try { await API.restoreFile(f.id); toast('Wiederhergestellt', 'success'); load(); afterChange && afterChange(); } catch (e) { toast(e.message, 'error'); } };
  const forever = async (f) => { if (!await confirmDialog({ title: 'Endgültig löschen?', message: `„${f.name}" wird unwiderruflich gelöscht. Das kann nicht rückgängig gemacht werden.`, confirmLabel: 'Endgültig löschen', danger: true })) return; try { await API.deleteForever(f.id); toast('Endgültig gelöscht', 'success'); load(); afterChange && afterChange(); } catch (e) { toast(e.message, 'error'); } };
  const empty = async () => { if (!await confirmDialog({ title: 'Papierkorb leeren?', message: 'Alle Dateien im Papierkorb werden unwiderruflich gelöscht.', confirmLabel: 'Papierkorb leeren', danger: true })) return; try { await API.emptyTrash(); toast('Papierkorb geleert', 'success'); load(); afterChange && afterChange(); } catch (e) { toast(e.message, 'error'); } };

  return (
    <>
      <TopBar crumbs={['Papierkorb']} right={files && files.length > 0 ? <Btn variant="danger" size="sm" icon={Ic.trash(13)} onClick={empty}>Papierkorb leeren</Btn> : null}/>
      <div data-scroll style={{ flex: 1, overflow: 'auto', padding: '28px 32px 60px' }}>
        <SectionHeader title="Gelöschte Dateien" count={files ? files.length : null}/>
        {files === null ? (
          <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>
        ) : files.length === 0 ? (
          <EmptyHint icon={Ic.trash(40)} title="Papierkorb ist leer" desc="Gelöschte Dateien landen hier und können wiederhergestellt werden."/>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
            {files.map((f) => (
              <div key={f.id} className="nyza-listrow" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                <FileIcon kind={f.kind} size={16} tint={f.hue}/>
                <div className="nyza-listrow-main" style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{humanSize(f.size)} · gelöscht {timeAgo(f.deleted_at)}</div>
                </div>
                <Btn variant="glass" size="sm" icon={Ic.rotate(13)} onClick={() => restore(f)}>Wiederherstellen</Btn>
                <IconBtn size={32} title="Endgültig löschen" onClick={() => forever(f)}>{Ic.trash(14)}</IconBtn>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// Trigger a multi-file ZIP download from the owner /api/files/zip endpoint.
async function downloadZip(fileIds, setBusy, onDone) {
  if (!fileIds.length) return;
  setBusy && setBusy(true);
  try {
    const res = await API.zip({ file_ids: fileIds });
    if (!res.ok) throw new Error('ZIP fehlgeschlagen');
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'nyza-' + new Date().toISOString().slice(0, 10) + '.zip';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('ZIP wird heruntergeladen', 'success');
    onDone && onDone();
  } catch (e) {
    toast(e.message || 'ZIP fehlgeschlagen', 'error');
  } finally {
    setBusy && setBusy(false);
  }
}

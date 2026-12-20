// Public pages — no login. Mounted at /s/:token (share view) and /u/:token
// (client upload). Both fetch from public endpoints; no Bearer auth.

import React, { useState, useEffect, useRef, Suspense } from 'react';
import { API, BASE, getToken } from './api.js';
import {
  Ic, Glass, Btn, IconBtn, NyzaWordmark, BrandMark, BrandLogo, FileIcon, PhotoPlaceholder,
  humanSize, applyAccent,
} from './system.jsx';
import { Dropzone, UploadRow, MediaViewer, UploadReview, folderTone, DOC_STATUS, PdfViewer, fmtEUR, pressKey } from './app.jsx';
import { uploadClient, uploadPortal, withUploadLock } from './uploads.js';
import { ensurePoster, setPosterOwner } from './videoposter.js';
import { specialKind } from './specialpreview.js';
import { toast } from './toast.jsx';
import { openContextMenu } from './overlays.jsx';

// Reveals items in batches as the user scrolls near the bottom, instead of
// mounting hundreds of <img> nodes at once (galleries can hold 400+ photos).
// Resets to the first batch whenever the underlying list length changes
// (e.g. a mark filter is toggled).
// English for share links / portals switched to English (Teilen → "Seite & Mails auf Englisch"); German stays the default.
let LANG = 'de';
export function setPubLang(l) { LANG = l === 'en' ? 'en' : 'de'; }
const LOCALE = () => (LANG === 'en' ? 'en-GB' : 'de-DE');
const EN = {
  'Link abgelaufen': 'Link expired',
  'Anfrage ist raus. Sobald der Link verlängert ist, funktioniert er wieder, einfach später nochmal öffnen.': 'Request sent. Once the link has been extended it works again, just open it later.',
  'Du brauchst die Dateien noch? Frag kurz nach, dann kann der Link verlängert werden.': 'Still need the files? Ask for more time and the link can be extended.',
  'Dein Name': 'Your name',
  'Nachricht (optional)': 'Message (optional)',
  'Nachricht': 'Message',
  'Verlängerung anfragen': 'Request extension',
  'Geteilt von': 'Shared by',
  'Auswahl abschicken': 'Send selection',
  'Datei': 'file',
  'Dateien': 'files',
  ' ausgewählt. Du kannst danach noch ändern und erneut abschicken.': ' selected. You can still change it afterwards and send again.',
  'Dein Name *': 'Your name *',
  'E-Mail (optional)': 'Email (optional)',
  'Notiz (optional), z. B. „Bild 3 bitte heller“': 'Note (optional), e.g. “please brighten photo 3”',
  'Abbrechen': 'Cancel',
  'Abschicken': 'Send',
  'Du kannst maximal ': 'You can pick at most ',
  ' auswählen': '',
  'Danke! Deine Auswahl wurde abgeschickt': 'Thanks! Your selection has been sent',
  'Nicht gefunden': 'Not found',
  'Dieser Share-Link existiert nicht oder wurde gelöscht.': "This link doesn't exist or has been deleted.",
  'Fehler': 'Error',
  'Passwort erforderlich': 'Password required',
  'Diese Dateien sind passwortgeschützt.': 'These files are password protected.',
  'Passwort': 'Password',
  'Entsperren': 'Unlock',
  'Galerie': 'Gallery',
  'Medium': 'item',
  'Medien': 'items',
  'Auswahl beenden': 'Done selecting',
  'Auswählen': 'Select',
  'Alle herunterladen': 'Download all',
  'Markierung:': 'Labels:',
  'Freigegeben': 'Approved',
  'Auswahl': 'Shortlist',
  'Überarbeiten': 'Needs changes',
  'Filter aufheben': 'Clear filter',
  'Abschnitte': 'Sections',
  'Übersicht': 'Overview',
  'Aus Auswahl entfernen': 'Remove from selection',
  'Zur Auswahl hinzufügen': 'Add to selection',
  ' ausgewählt': ' selected',
  '· abgeschickt': '· sent',
  'Alle zeigen': 'Show all',
  'Nur Auswahl': 'Selection only',
  'Erneut abschicken': 'Send again',
  ' · geteilt von ': ' · shared by ',
  ' · bis ': ' · until ',
  'Herunterladen': 'Download',
  'Alles herunterladen': 'Download everything',
  'Inhalt': 'Contents',
  'Kacheln': 'Tiles',
  'Liste': 'List',
  'Öffnen': 'Open',
  'Upload-Passwort erforderlich': 'Upload password required',
  'Zum Hochladen bzw. Ordner erstellen brauchst du das Upload-Passwort.': 'You need the upload password to upload files or create folders.',
  'Upload-Passwort': 'Upload password',
  'Weiter': 'Continue',
  'Aktuell ist kein Ordner für den Upload freigegeben.': 'No folder is open for uploads right now.',
  'Alle Ordner': 'All folders',
  'Neuer Ordner': 'New folder',
  'Hochladen': 'Upload',
  'Ordnername': 'Folder name',
  'Erstellen': 'Create',
  'Lädt…': 'Uploading…',
  'Datei hierher ziehen': 'Drop files here',
  'oder klicken zum Auswählen': 'or click to choose',
  'Ansehen': 'View',
  'Kundenportal': 'Client portal',
  'Bitte Passwort eingeben.': 'Please enter the password.',
  'Zugangslink per Mail statt Passwort': 'Email me a sign-in link instead',
  'Nicht verfügbar': 'Not available',
  'Dieses Portal existiert nicht.': "This portal doesn't exist.",
  'Rechnungen & Angebote': 'Invoices & quotes',
  'Content-Plan': 'Content plan',
  'warten auf deine Freigabe': 'waiting for your approval',
  'wartet auf deine Freigabe': 'waiting for your approval',
  'Alles beantwortet': 'All answered',
  'Öffnen': 'Open',
  'Angebot ': 'Quote ',
  'Rechnung ': 'Invoice ',
  'Zu unterschreiben': 'To sign',
  '✓ Unterschrieben': '✓ Signed',
  'Unterschreiben': 'Sign',
  'Dateien hochladen': 'Upload files',
  'Eigene Dateien hochladen': 'Upload your own files',
  'Noch keine Inhalte freigegeben.': 'Nothing shared yet.',
  'Entwurf': 'Draft',
  'Bezahlt': 'Paid',
  'Überfällig': 'Overdue',
  'Bald fällig': 'Due soon',
  'Offen': 'Open',
  'Geplant': 'Planned',
  'Angenommen': 'Accepted',
};
const tr = (s) => (LANG === 'en' && s in EN ? EN[s] : s);

function useInfiniteReveal(totalLength, step = 60) {
  const [count, setCount] = useState(step);
  const sentinelRef = useRef(null);
  useEffect(() => { setCount(step); }, [totalLength, step]);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || count >= totalLength) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) setCount((c) => Math.min(totalLength, c + step));
    }, { rootMargin: '800px' });
    obs.observe(el);
    return () => obs.disconnect();
  }, [count, totalLength, step]);
  return [Math.min(count, totalLength), sentinelRef];
}

export function CenteredLoader() {
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', zIndex: 1 }}>
      <div style={{ color: 'var(--fg-3)' }}>{Ic.loader(28)}</div>
    </div>
  );
}

export function CenteredMessage({ title, desc }) {
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
      <Glass style={{ maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 36, textAlign: 'center' }}>
        <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, letterSpacing: -0.6, margin: 0 }}>{title}</h1>
        <p style={{ fontSize: 14, color: 'var(--fg-3)', marginTop: 12, lineHeight: 1.5 }}>{desc}</p>
      </Glass>
    </div>
  );
}

/** Expired share link: instead of a dead end, the client can ask the owner for more time. */
function ExpiredShare({ token }) {
  const [name, setName] = useState('');
  const [msg, setMsg] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!name.trim()) return;
    setBusy(true);
    try { await API.shareExtendRequest(token, { name: name.trim(), message: msg.trim() }); setSent(true); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 42, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 32, textAlign: 'center' }}>
        <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, letterSpacing: -0.6, margin: 0 }}>{tr('Link abgelaufen')}</h1>
        {sent ? (
          <p style={{ fontSize: 14, color: 'var(--fg-2)', marginTop: 12, lineHeight: 1.5 }}>{tr('Anfrage ist raus. Sobald der Link verlängert ist, funktioniert er wieder, einfach später nochmal öffnen.')}</p>
        ) : <>
          <p style={{ fontSize: 14, color: 'var(--fg-3)', marginTop: 12, lineHeight: 1.5 }}>{tr('Du brauchst die Dateien noch? Frag kurz nach, dann kann der Link verlängert werden.')}</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 18, textAlign: 'left' }}>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={tr('Dein Name')} aria-label={tr('Dein Name')} style={fld}/>
            <textarea value={msg} onChange={(e) => setMsg(e.target.value)} placeholder={tr('Nachricht (optional)')} aria-label={tr('Nachricht')} rows={3} style={{ ...fld, height: 'auto', padding: '10px 12px', resize: 'vertical' }}/>
            <Btn variant="primary" disabled={!name.trim() || busy} onClick={send}>{tr('Verlängerung anfragen')}</Btn>
          </div>
        </>}
      </Glass>
    </div>
  );
}

// Shared top bar: owner's logo (left, if any) + "Geteilt von <name> via Nyza".
function ShareHeader({ owner, brand }) {
  return (
    <div className="nyza-share-top" style={{ padding: '20px 24px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        {brand && (brand.logo || brand.logo_dark)
          ? <BrandLogo brand={brand} height={32}/>
          : owner?.has_logo && <img src={API.logoUrl(owner.id)} alt={owner?.name} style={{ maxHeight: 32, maxWidth: 160, objectFit: 'contain' }}/>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--fg-3)', whiteSpace: 'nowrap', flexShrink: 0 }}>
        {owner?.name ? <>{tr('Geteilt von')} <b style={{ color: 'var(--fg-2)', fontWeight: 600 }}>{owner.name}</b> · via</> : 'via'} <NyzaWordmark size={11}/>
      </div>
    </div>
  );
}

// Very subtle footer for public pages.
function ShareFooter() {
  return (
    <div style={{ textAlign: 'center', padding: '24px 16px 28px', fontSize: 10.5, color: 'var(--fg-4)', opacity: 0.6 }}>
      © {new Date().getFullYear()} Nyza Cloud · by <a href="https://nyza-studio.at" target="_blank" rel="noreferrer" style={{ color: 'inherit', textDecoration: 'underline' }}>nyza-studio.at</a>
    </div>
  );
}

// Thumbnail for the public share view: real image preview (cached GD thumb),
// play-overlay for video, icon otherwise.
// `owner`: the signed-in owner is looking at their own share — missing
// video/PDF posters are captured here too (stored for every visitor), so
// browsing a share works like browsing the folders in the app.
function ShareThumb({ token, f, password, owner }) {
  const [ok, setOk] = useState(true);
  const [made, setMade] = useState(false);
  const ref = useRef(null);
  const hasPoster = !!Number(f.has_poster) || made;
  useEffect(() => {
    if (!owner || hasPoster || (f.kind !== 'video' && f.kind !== 'pdf') || !ref.current) return;
    let off = false;
    const io = new IntersectionObserver(([e]) => {
      if (!e.isIntersecting) return;
      io.disconnect();
      ensurePoster(f).then((done) => { if (done && !off) { setOk(true); setMade(true); } });
    }, { rootMargin: '300px' });
    io.observe(ref.current);
    return () => { off = true; io.disconnect(); };
  }, [owner, f.id, hasPoster]);
  const play = (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: 38, height: 38, borderRadius: '50%', background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <svg width="13" height="13" viewBox="0 0 14 14" fill="#fff"><path d="M3 1l9 6-9 6z"/></svg>
      </div>
    </div>
  );
  if ((f.kind === 'image' || ((f.kind === 'video' || f.kind === 'pdf') && hasPoster)) && ok) {
    const src = API.shareThumbUrl(token, f, password);
    const img = <img src={made ? src + (src.includes('?') ? '&' : '?') + 'p=1' : src} alt={f.name} loading="lazy" onError={() => setOk(false)}
      style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: f.kind === 'pdf' ? 'top' : 'center', display: 'block' }}/>;
    return f.kind === 'video' ? <div style={{ position: 'relative', width: '100%', height: '100%' }}>{img}{play}</div> : img;
  }
  return (
    <div ref={ref} style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
      <FileIcon kind={f.kind} size={30} tint={f.hue}/>
      {f.kind === 'video' && play}
    </div>
  );
}

// A photo or video in its own aspect ratio, for the masonry columns (gallery links and folders shared as files).
function MasonryMedia({ token, f, password }) {
  if (f.kind !== 'video') return <img src={API.shareThumbUrl(token, f, password)} alt={f.name} loading="lazy" decoding="async" style={{ width: '100%', display: 'block' }}/>;
  return (
    <div style={{ position: 'relative' }}>
      {Number(f.has_poster)
        ? <img src={API.shareThumbUrl(token, f, password)} alt={f.name} loading="lazy" style={{ width: '100%', display: 'block' }}/>
        : <video src={API.shareFileUrl(token, f, password) + '#t=0.1'} preload="metadata" muted playsInline style={{ width: '100%', display: 'block' }}/>}
      <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
        <div style={{ width: 52, height: 52, borderRadius: '50%', background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(6px)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <svg width="18" height="18" viewBox="0 0 14 14" fill="#fff"><path d="M3 1l9 6-9 6z"/></svg>
        </div>
      </div>
    </div>
  );
}

// The file name under a picture, when the link is set to show names (galleries hide them by default).
const TileName = ({ f }) => <div title={f.name} style={{ fontSize: 12, color: 'var(--fg-2)', padding: '6px 2px 0', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>;

// RAW/PSD/HEIC/AI only show through their stored preview; without one they're a plain document (icon, download).
const noPreview = (f) => !!specialKind(f.name) && !Number(f.has_poster);
const forViewer = (f) => (f.kind === 'image' && noPreview(f) ? { ...f, kind: 'doc' } : f); // the viewer then offers the download

// Right-click on a shared file: Ansehen + (when allowed) Herunterladen. Share links and portals alike.
function openFileMenu(e, onView, onDownload) {
  e.preventDefault(); e.stopPropagation();
  openContextMenu(e.clientX, e.clientY, [{ label: tr('Ansehen'), icon: Ic.eye(15), onClick: onView }, ...(onDownload ? [{ label: tr('Herunterladen'), icon: Ic.download(15), onClick: onDownload }] : [])]);
}

// Download button bottom right of a .share-tile: shows on hover, always on touch screens (nyza.css).
function HoverDownload({ onClick }) {
  return (
    <button type="button" className="share-hover" title={tr('Herunterladen')} aria-label={tr('Herunterladen')}
      onClick={(e) => { e.stopPropagation(); onClick(); }} onPointerDown={(e) => e.stopPropagation()}
      style={{ position: 'absolute', bottom: 8, right: 8, width: 34, height: 34, borderRadius: '50%', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.5)', color: '#fff', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', zIndex: 4, boxShadow: '0 2px 8px rgba(0,0,0,0.3)' }}>
      {Ic.download(16)}
    </button>
  );
}

function PickSubmitDialog({ count, initial, onSubmit, onClose }) {
  const [name, setName] = useState(initial.name || '');
  const [email, setEmail] = useState(initial.email || '');
  const [note, setNote] = useState(initial.note || '');
  const [busy, setBusy] = useState(false);
  const fld = { width: '100%', height: 42, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit' };
  const go = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await onSubmit({ name, email, note }); } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="nyza-modal-backdrop" onClick={onClose}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 26 }} onClick={(e) => e.stopPropagation()}>
        <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 600, margin: 0 }}>{tr('Auswahl abschicken')}</h2>
        <p style={{ fontSize: 13, color: 'var(--fg-3)', margin: '6px 0 18px' }}>{count} {count === 1 ? 'Datei' : tr('Dateien')} ausgewählt. Du kannst danach noch ändern und erneut abschicken.</p>
        <form onSubmit={go} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input autoFocus required value={name} onChange={(e) => setName(e.target.value)} aria-label={tr('Dein Name *')} placeholder={tr('Dein Name *')} style={fld}/>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} aria-label={tr('E-Mail (optional)')} placeholder={tr('E-Mail (optional)')} style={fld}/>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} aria-label={tr('Notiz (optional), z. B. „Bild 3 bitte heller“')} placeholder={tr('Notiz (optional), z. B. „Bild 3 bitte heller“')} style={{ ...fld, height: 90, padding: '10px 14px', resize: 'vertical' }}/>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 6 }}>
            <Btn variant="ghost" type="button" onClick={onClose}>{tr('Abbrechen')}</Btn>
            <Btn variant="primary" type="submit" disabled={busy || !name.trim()} icon={busy ? Ic.loader(14) : Ic.check(14)}>{tr('Abschicken')}</Btn>
          </div>
        </form>
      </Glass>
    </div>
  );
}

export function PublicSharePage({ token }) {
  const [state, setState] = useState({ status: 'loading' });
  const [password, setPassword] = useState('');
  const [pwInput, setPwInput] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [viewing, setViewing] = useState(null);
  const [viewMode, setViewMode] = useState('grid');
  const [selMode, setSelMode] = useState(false);
  const [sel, setSel] = useState(() => new Set());
  const [labelFilter, setLabelFilter] = useState(null); // 'red'|'yellow'|'green' | null
  // Client picks ("Bildauswahl"): hearts saved per visitor under a random key
  // this browser keeps, so a second client on another device gets their own list.
  const [picks, setPicks] = useState(() => new Set());
  const [pickInfo, setPickInfo] = useState({});
  const [showPicks, setShowPicks] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const pickKey = useRef(null);
  const saveTimer = useRef(null);
  const [cols, setCols] = useState(() => (typeof window !== 'undefined' && window.innerWidth <= 600) ? 2 : (typeof window !== 'undefined' && window.innerWidth <= 1000) ? 3 : 4);
  useEffect(() => {
    const h = () => setCols(window.innerWidth <= 600 ? 2 : window.innerWidth <= 1000 ? 3 : 4);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);

  // Drive-style navigation within the shared folder's own subtree — [] = the
  // shared folder itself; `level` holds {folder, subfolders, files} for
  // wherever the stack currently points (fetched on demand), null at root.
  const [stack, setStack] = useState([]);
  const [level, setLevel] = useState(null);
  const [levelLoading, setLevelLoading] = useState(false);

  const load = (pw) => {
    setState({ status: 'loading' });
    setStack([]); setLevel(null);
    API.publicShare(token, pw)
      .then((data) => setState({ status: 'ok', data }))
      .catch((err) => {
        if (err.status === 401 && err.data?.requires_password) setState({ status: 'password' });
        else if (err.status === 410) { setPubLang(err.data?.lang); setState({ status: 'expired' }); }
        else if (err.status === 404) setState({ status: 'notfound' });
        else setState({ status: 'error', message: err.message });
      });
  };
  useEffect(() => { load(); }, []);
  useEffect(() => { if (state.data?.owner?.accent) applyAccent(state.data.owner.accent); }, [state.data?.owner?.accent]);

  // Is the signed-in owner viewing their own share? Then missing posters
  // get captured while browsing it (see ShareThumb).
  const [isOwner, setIsOwner] = useState(false);
  const ownerOfShare = state.data?.owner?.id;
  useEffect(() => {
    if (!ownerOfShare || !getToken()) return;
    API.me().then((d) => {
      if (d?.user?.id && Number(d.user.id) === Number(ownerOfShare)) { setPosterOwner(d.user.id); setIsOwner(true); }
    }).catch(() => {});
  }, [ownerOfShare]);

  // Hoisted above the early returns below (data defaults to {} while still
  // loading/erroring) so useInfiniteReveal is called unconditionally on
  // every render — required by the Rules of Hooks.
  const data = state.data || {};
  if (state.data) setPubLang(data.lang); // before anything renders text (an expired link sets it from the 410 answer)
  const isFolder = !!data.folder;
  const atRoot = stack.length === 0;
  const currentSubfolders = isFolder ? (atRoot ? (data.subfolders || []) : (level?.subfolders || [])) : [];
  const items = isFolder ? (atRoot ? (data.files || []) : (level?.files || [])) : (data.file ? [data.file] : []);
  const curFolderId = atRoot ? null : stack[stack.length - 1]?.id; // ZIP only where the visitor is
  const name = isFolder ? (atRoot || (data.gallery && stack.length === 1 && (data.subfolders || []).some((x) => x.id === stack[0].id)) ? data.folder.name : (stack[stack.length - 1]?.name || '')) : (data.file?.name || 'Geteilte Datei'); // a gallery section keeps the gallery's title
  const totalSize = isFolder ? items.reduce((s, f) => s + (f.size || 0), 0) : (data.file?.size || 0);
  const galleryMode = isFolder && data.gallery;
  const images = items.filter((f) => f.kind === 'image');
  // Sort media newest-first by capture time (EXIF taken_at) → upload date.
  const capAt = (f) => { const s = f.taken_at || f.created_at || ''; const d = new Date(String(s).replace(' ', 'T')); return isNaN(d) ? 0 : d.getTime(); };
  const isMedia = (f) => (f.kind === 'image' || f.kind === 'video') && !noPreview(f);
  const viewSrc = (f) => (specialKind(f.name) ? API.shareThumbUrl(token, f, password) : API.shareFileUrl(token, f, password)); // thumb = the stored preview
  const mediaAll = items.filter(isMedia).sort((a, b) => capAt(a) - capAt(b));
  const docs = items.filter((f) => !isMedia(f));
  const dlFile = data.allow_download ? (f) => { location.href = API.shareFileUrl(token, f, password, true); } : null;
  const fileMenu = (f) => (e) => openFileMenu(e, () => setViewing(f), dlFile && (() => dlFile(f)));
  const media = mediaAll.filter((f) => (!labelFilter || f.label === labelFilter) && (!showPicks || picks.has(f.id)));
  const labelCount = {};
  mediaAll.forEach((f) => { if (f.label) labelCount[f.label] = (labelCount[f.label] || 0) + 1; });
  const enterFolder = (folder) => {
    setLevelLoading(true);
    API.shareBrowseFolder(token, folder.id, password)
      .then((d) => { setLevel(d); setStack((s) => [...s, folder]); })
      .catch((e) => toast(e.message, 'error'))
      .finally(() => setLevelLoading(false));
  };
  const goToDepth = (depth) => { // -1 = the shared folder itself
    if (depth < 0) { setStack([]); setLevel(null); return; }
    const target = stack[depth];
    setLevelLoading(true);
    API.shareBrowseFolder(token, target.id, password)
      .then((d) => { setLevel(d); setStack((s) => s.slice(0, depth + 1)); })
      .catch((e) => toast(e.message, 'error'))
      .finally(() => setLevelLoading(false));
  };
  // Reveal media thumbnails in batches as the user scrolls — mounting
  // hundreds of <img> nodes at once on a big gallery folder is what makes
  // it feel slow, not the actual network transfer (lazy-loading + server
  // thumbnail caching already handle that part).
  const [visibleCount, sentinelRef] = useInfiniteReveal(media.length, 60);

  const picking = !!data.selection;
  const pickMax = data.selection_max || 0;
  useEffect(() => {
    if (!picking) return;
    const lsKey = 'nyza.pick.' + token;
    let k = null;
    try { k = localStorage.getItem(lsKey); } catch {}
    if (!k) {
      k = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem(lsKey, k); } catch {}
    }
    pickKey.current = k;
    API.shareSelection(token, k, password).then((d) => { setPicks(new Set(d.file_ids || [])); setPickInfo(d); }).catch(() => {});
  }, [picking, token, password]);
  // Saves run one after another so a slow older request can't overwrite a newer list.
  // Gallery sections = the gallery's subfolders, shown as tabs. A gallery without pictures of its own opens on the first one.
  const sections = galleryMode ? (data.subfolders || []) : [];
  const rootMedia = (data.files || []).some((f) => f.kind === 'image' || f.kind === 'video');
  const switchSection = (s) => {
    if (!s) { setStack([]); setLevel(null); return; }
    setLevelLoading(true);
    API.shareBrowseFolder(token, s.id, password)
      .then((d) => { setLevel(d); setStack([s]); })
      .catch((e) => toast(e.message, 'error'))
      .finally(() => setLevelLoading(false));
  };
  const autoSection = useRef(false);
  useEffect(() => {
    if (!galleryMode || autoSection.current || rootMedia || !sections.length || stack.length) return;
    autoSection.current = true;
    switchSection(sections[0]);
  }, [galleryMode, sections.length, rootMedia]);
  const saveChain = useRef(Promise.resolve());
  const queueSave = (body) => {
    const run = saveChain.current.then(() => API.putShareSelection(token, { key: pickKey.current, password, ...body }));
    saveChain.current = run.catch(() => {});
    return run;
  };
  const savePicks = (next) => {
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      queueSave({ file_ids: [...next] }).then(setPickInfo).catch((e) => toast(e.message, 'error'));
    }, 400);
  };
  const togglePick = (f) => {
    const next = new Set(picks);
    if (next.has(f.id)) next.delete(f.id);
    else {
      if (pickMax && next.size >= pickMax) { toast(tr('Du kannst maximal ') + pickMax + tr(' auswählen'), 'error'); return; }
      next.add(f.id);
    }
    setPicks(next); savePicks(next);
  };
  const submitPicks = async (form) => {
    clearTimeout(saveTimer.current);
    const d = await queueSave({ file_ids: [...picks], submit: true, ...form });
    setPickInfo(d); setSubmitOpen(false);
    toast(tr('Danke! Deine Auswahl wurde abgeschickt'), 'success');
  };

  if (state.status === 'loading') return <CenteredLoader/>;
  if (state.status === 'notfound') return <CenteredMessage title={tr('Nicht gefunden')} desc="Dieser Share-Link existiert nicht oder wurde gelöscht."/>;
  if (state.status === 'expired')  return <ExpiredShare token={token}/>;
  if (state.status === 'error')    return <CenteredMessage title={tr('Fehler')} desc={state.message}/>;

  if (state.status === 'password') {
    return (
      <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
        <Glass style={{ width: '100%', maxWidth: 380, borderRadius: 'var(--r-xl)', padding: 32 }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}><BrandMark size={15}/></div>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 20 }}>
            <div style={{
              width: 56, height: 56, borderRadius: 'var(--r-lg)',
              background: 'var(--accent-grad)', color: '#fff',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '0 12px 32px -8px var(--accent-glow)',
            }}>{Ic.lock(24)}</div>
          </div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, letterSpacing: -0.4, margin: 0, textAlign: 'center' }}>{tr('Passwort erforderlich')}</h1>
          <p style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', marginTop: 8 }}>{tr('Diese Dateien sind passwortgeschützt.')}</p>
          <form onSubmit={(e) => { e.preventDefault(); setPwBusy(true); setPassword(pwInput); load(pwInput); setPwBusy(false); }}
            style={{ marginTop: 20, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input type="password" autoFocus value={pwInput} onChange={(e) => setPwInput(e.target.value)} aria-label={tr('Passwort')} placeholder={tr('Passwort')}
              style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
            <Btn variant="primary" size="lg" full type="submit" disabled={!pwInput || pwBusy}>{tr('Entsperren')}</Btn>
          </form>
        </Glass>
      </div>
    );
  }

  // ── Gallery mode: folder name as title, masonry of images in original aspect,
  //    click → fullscreen viewer, bulk download. Perfect for Hochzeit/Geburtstag.
  if (galleryMode) {
    return (
      <div style={{ height: '100%', overflow: 'auto', position: 'relative', zIndex: 1 }}>
        <ShareHeader owner={data.owner} brand={data.brand}/>

        {(() => { const cv = data.cover_file_id && mediaAll.find((m) => m.id === data.cover_file_id); return cv ? (
          <div style={{ maxWidth: 1400, margin: '0 auto', padding: '24px 28px 0' }}>
            <div style={{ position: 'relative', borderRadius: 'var(--r-xl)', overflow: 'hidden', maxHeight: 420 }}>
              <img src={API.shareFileUrl(token, cv, password)} alt={name} style={{ width: '100%', maxHeight: 420, objectFit: 'cover', display: 'block' }}/>
              <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(to top, rgba(0,0,0,0.6), transparent 55%)' }}/>
              <h1 className="nyza-gallery-title" style={{ position: 'absolute', left: 28, bottom: 20, right: 28, color: '#fff', fontFamily: 'var(--font-display)', fontSize: 48, fontWeight: 600, letterSpacing: -1.4, margin: 0, lineHeight: 1, wordBreak: 'break-word', textShadow: '0 2px 20px rgba(0,0,0,0.5)' }}>{name}</h1>
            </div>
          </div>
        ) : null; })()}

        <div className="nyza-gallery-wrap" style={{ padding: '28px 28px 70px', maxWidth: 1400, margin: '0 auto' }}>
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', marginBottom: 22 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600, letterSpacing: 1.5, textTransform: 'uppercase', marginBottom: 10 }}>{tr('Galerie')}</div>
              {!(data.cover_file_id && mediaAll.find((m) => m.id === data.cover_file_id)) && <h1 className="nyza-gallery-title" style={{ fontFamily: 'var(--font-display)', fontSize: 52, fontWeight: 600, letterSpacing: -1.6, margin: 0, lineHeight: 1.0, wordBreak: 'break-word' }}>{name}</h1>}
              <p style={{ fontSize: 14, color: 'var(--fg-2)', marginTop: 12 }}>
                {mediaAll.length === items.length ? <>{media.length} {media.length === 1 ? tr('Medium') : tr('Medien')}</> : <>{items.length} {items.length === 1 ? tr('Datei') : tr('Dateien')}</>} · {humanSize(totalSize)}
                {data.expires_at && <>{tr(' · bis ')}{new Date(data.expires_at).toLocaleDateString(LOCALE())}</>}
              </p>
            </div>
            {data.allow_download && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Btn variant={selMode ? 'primary' : 'glass'} size="md" icon={Ic.checkSquare(15)} onClick={() => { setSelMode((m) => !m); setSel(new Set()); }}>{selMode ? 'Auswahl beenden' : tr('Auswählen')}</Btn>
                {selMode && sel.size > 0
                  ? <Btn variant="primary" size="lg" icon={Ic.download(18)} onClick={() => location.href = API.shareZipUrl(token, password, [...sel], curFolderId)}>{sel.size} herunterladen</Btn>
                  : <Btn variant={selMode ? 'glass' : 'primary'} size="lg" icon={Ic.download(18)} onClick={() => location.href = API.shareZipUrl(token, password, null, curFolderId)}>{tr('Alle herunterladen')}</Btn>}
              </div>
            )}
          </div>

          {data.show_labels !== false && (labelCount.red || labelCount.yellow || labelCount.green) && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 20 }}>
              <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{tr('Markierung:')}</span>
              {[['green', '#22c55e', tr('Freigegeben')], ['yellow', '#eab308', tr('Auswahl')], ['red', '#ef4444', tr('Überarbeiten')]].filter(([lbl]) => labelCount[lbl]).map(([lbl, col, nm]) => {
                const on = labelFilter === lbl;
                return (
                  <button key={lbl} onClick={() => setLabelFilter(on ? null : lbl)} style={{
                    display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 12px', borderRadius: 999,
                    fontSize: 12.5, fontWeight: 600, cursor: 'pointer', color: on ? '#fff' : col,
                    background: on ? col : 'color-mix(in oklab, ' + col + ' 14%, transparent)', border: '1.5px solid ' + col,
                  }}><span style={{ width: 8, height: 8, borderRadius: '50%', background: on ? '#fff' : col }}/>{nm}<span style={{ opacity: 0.75, fontWeight: 500 }}>{labelCount[lbl]}</span></button>
                );
              })}
              {labelFilter && <button onClick={() => setLabelFilter(null)} style={{ fontSize: 12.5, color: 'var(--fg-3)', background: 'none', border: 'none', cursor: 'pointer' }}>{tr('Filter aufheben')}</button>}
            </div>
          )}

          {sections.length > 0 && stack.length <= 1 && (
            <div className="nyza-gallery-tabs" role="tablist" aria-label={tr('Abschnitte')}>
              {rootMedia && <button type="button" role="tab" aria-selected={atRoot} className={atRoot ? 'is-on' : ''} onClick={() => switchSection(null)}>{tr('Übersicht')}</button>}
              {sections.map((s) => <button key={s.id} type="button" role="tab" aria-selected={stack[0]?.id === s.id} className={stack[0]?.id === s.id ? 'is-on' : ''} onClick={() => stack[0]?.id !== s.id && switchSection(s)}>{s.name}</button>)}
            </div>
          )}

          {!(sections.length > 0 && stack.length <= 1) && (!atRoot || currentSubfolders.length > 0) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--fg-3)', flexWrap: 'wrap', marginBottom: 18 }}>
              <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(-1)}>{data.folder?.name}</span>
              {stack.map((f, i) => (
                <React.Fragment key={f.id}>
                  <span>/</span>
                  {i === stack.length - 1
                    ? <span style={{ color: 'var(--fg)', fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                    : <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(i)}>{f.name}</span>}
                </React.Fragment>
              ))}
            </div>
          )}

          {currentSubfolders.length > 0 && !(sections.length > 0 && atRoot) && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 14, marginBottom: 26 }}>
              {currentSubfolders.map((f) => <PortalFolderTile key={f.id} folder={f} onClick={() => enterFolder(f)} onDownload={data.allow_download ? () => { location.href = API.shareZipUrl(token, password, null, f.id); } : null}/>)}
            </div>
          )}

          {levelLoading ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(22)}</div>
          ) : (<>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            {Array.from({ length: cols }, (_, ci) => media.slice(0, visibleCount).filter((_, i) => i % cols === ci)).map((col, ci) => (
              <div key={ci} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
                {col.map((f) => {
                  const picked = sel.has(f.id);
                  return (
                  <div key={f.id}>
                  <div className="share-tile" onContextMenu={fileMenu(f)} style={{ position: 'relative', cursor: 'pointer', borderRadius: 'var(--r-md)', overflow: 'hidden', border: '1px solid var(--border)', outline: picked ? '3px solid var(--accent)' : 'none', outlineOffset: -3 }}
                    onClick={() => { if (selMode) { setSel((s) => { const n = new Set(s); n.has(f.id) ? n.delete(f.id) : n.add(f.id); return n; }); } else { setViewing(f); } }}>
                    <MasonryMedia token={token} f={f} password={password}/>
                    {selMode && (
                      <div style={{ position: 'absolute', top: 8, left: 8, width: 26, height: 26, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: picked ? 'var(--accent-grad)' : 'rgba(0,0,0,0.45)', border: '2px solid ' + (picked ? 'transparent' : 'rgba(255,255,255,0.85)'), color: '#fff', backdropFilter: 'blur(6px)', zIndex: 4 }}>{picked && Ic.check(14)}</div>
                    )}
                    {f.label && (
                      <div style={{ position: 'absolute', top: 8, right: 8, width: 14, height: 14, borderRadius: '50%', background: f.label === 'red' ? '#ef4444' : f.label === 'yellow' ? '#eab308' : '#22c55e', border: '2px solid rgba(255,255,255,0.8)', boxShadow: '0 1px 4px rgba(0,0,0,0.4)' }}/>
                    )}
                    {picking && !selMode && (
                      <button type="button" title={picks.has(f.id) ? 'Aus Auswahl entfernen' : tr('Auswählen')}
                        onClick={(e) => { e.stopPropagation(); togglePick(f); }} onPointerDown={(e) => e.stopPropagation()}
                        style={{ position: 'absolute', bottom: 8, left: 8, width: 34, height: 34, borderRadius: '50%', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', background: picks.has(f.id) ? '#fff' : 'rgba(0,0,0,0.45)', color: picks.has(f.id) ? '#ff4d6d' : '#fff', backdropFilter: 'blur(6px)', zIndex: 4, boxShadow: '0 2px 8px rgba(0,0,0,0.3)' }}>
                        {Ic.heart(17, picks.has(f.id))}
                      </button>
                    )}
                    {!selMode && (data.show_labels !== false || dlFile) && <div className="gallery-label-btns"
                      onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}
                      style={{ position: 'absolute', bottom: 8, right: 8, display: 'flex', gap: 6, opacity: 0, padding: 5, borderRadius: 999, background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(8px)', zIndex: 3 }}>
                      {data.show_labels !== false && [['red','#ef4444',tr('Überarbeiten')],['yellow','#eab308',tr('Auswahl')],['green','#22c55e',tr('Freigegeben')]].map(([lbl, col2, nm]) => (
                        <button key={lbl} type="button"
                          onClick={(e) => { e.stopPropagation(); API.shareSetLabel(token, f.id, f.label === lbl ? null : lbl, password).then(() => { setState((s) => ({ ...s, data: { ...s.data, files: (s.data.files || []).map((x) => x.id === f.id ? { ...x, label: x.label === lbl ? null : lbl } : x) } })); }).catch(() => {}); }}
                          title={nm}
                          style={{ width: 26, height: 26, borderRadius: '50%', border: '2px solid ' + (f.label === lbl ? '#fff' : 'rgba(255,255,255,0.6)'), background: col2, cursor: 'pointer', padding: 0 }}/>
                      ))}
                      {dlFile && <button type="button" title={tr('Herunterladen')} aria-label={tr('Herunterladen')} onClick={(e) => { e.stopPropagation(); dlFile(f); }}
                        style={{ width: 26, height: 26, borderRadius: '50%', border: 'none', background: 'transparent', color: '#fff', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{Ic.download(15)}</button>}
                    </div>}
                  </div>
                  {data.show_names && <TileName f={f}/>}
                  </div>
                  );
                })}
              </div>
            ))}
          </div>
          {visibleCount < media.length && <div ref={sentinelRef} style={{ height: 1 }}/>}

          {/* any non-media files still listed below */}
          {items.length > mediaAll.length && (
            <div style={{ marginTop: 32, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {docs.map((f) => (
                <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer' }}
                  onClick={() => setViewing(f)} onContextMenu={fileMenu(f)}>
                  <FileIcon kind={f.kind} size={16} tint={f.hue}/>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{humanSize(f.size)}</div>
                  </div>
                  {data.allow_download && <Btn variant="glass" size="sm" icon={Ic.download(13)} onClick={(e) => { e.stopPropagation(); location.href = API.shareFileUrl(token, f, password, true); }}>Download</Btn>}
                </div>
              ))}
            </div>
          )}
          </>
          )}
        </div>

        {viewing && (() => {
          const list = [...mediaAll.filter((f) => !labelFilter || f.label === labelFilter || f.id === viewing.id), ...docs].map(forViewer);
          return (
            <MediaViewer items={list} startIndex={Math.max(0, list.findIndex((x) => x.id === viewing.id))}
              srcFor={viewSrc}
              downloadFor={(f) => data.allow_download ? API.shareFileUrl(token, f, password, true) : null}
              info={!!data.show_info}
              comments={{
                load: (f) => API.shareComments(token, f.id, password).then((d) => d.comments || []),
                add: (f, { body, author_name }) => API.addShareComment(token, f.id, { body, author_name, password }).then((d) => d.comments || []),
                askName: true,
              }}
              favorite={picking ? { on: (f) => picks.has(f.id), toggle: togglePick } : undefined}
              onLabel={data.show_labels !== false ? (f, label) => {
                API.shareSetLabel(token, f.id, label, password).then(() => {
                  setState((s) => ({ ...s, data: { ...s.data, files: (s.data.files || []).map((x) => x.id === f.id ? { ...x, label } : x) } }));
                }).catch(() => {});
              } : undefined}
              onClose={() => setViewing(null)}/>
          );
        })()}
        {picking && (
          <div style={{ position: 'sticky', bottom: 0, zIndex: 20, padding: '12px 16px calc(12px + env(safe-area-inset-bottom))', display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
            <div style={{ pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'center', padding: '8px 8px 8px 16px', borderRadius: 999, background: 'var(--surface)', border: '1px solid var(--border)', boxShadow: '0 12px 40px -10px rgba(0,0,0,0.5)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)' }}>
              <span style={{ color: '#ff4d6d', display: 'inline-flex' }}>{Ic.heart(16, picks.size > 0)}</span>
              <span style={{ fontSize: 13.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{picks.size}{pickMax ? ' / ' + pickMax : ''}{tr(' ausgewählt')}</span>
              {pickInfo.submitted_at && <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{tr('· abgeschickt')}</span>}
              <Btn variant={showPicks ? 'primary' : 'glass'} size="sm" onClick={() => setShowPicks((v) => !v)} disabled={!picks.size && !showPicks}>{showPicks ? 'Alle zeigen' : tr('Nur Auswahl')}</Btn>
              <Btn variant="primary" size="sm" icon={Ic.check(13)} disabled={!picks.size} onClick={() => setSubmitOpen(true)}>{pickInfo.submitted_at ? 'Erneut abschicken' : tr('Auswahl abschicken')}</Btn>
            </div>
          </div>
        )}
        {submitOpen && <PickSubmitDialog count={picks.size} initial={pickInfo} onSubmit={submitPicks} onClose={() => setSubmitOpen(false)}/>}
        <ShareFooter/>
      </div>
    );
  }

  // A single shared PDF opens straight into the reader — no landing page,
  // no extra tap. Needs the file endpoint, which only serves when downloads
  // are allowed; otherwise fall through to the regular share page.
  const singlePdf = !isFolder && data.file && data.allow_download
    && (data.file.kind === 'pdf' || data.file.mime_type === 'application/pdf');
  if (singlePdf) {
    const dl = API.shareFileUrl(token, data.file.id, password, true);
    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', position: 'relative', zIndex: 1 }}>
        <div style={{
          display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', paddingTop: 'calc(10px + env(safe-area-inset-top))',
          borderBottom: '1px solid var(--border)', background: 'var(--surface)', flexShrink: 0,
          backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)',
        }}>
          {data.brand && (data.brand.logo || data.brand.logo_dark)
            ? <BrandLogo brand={data.brand} height={28}/>
            : data.owner?.has_logo
            ? <img src={API.logoUrl(data.owner.id)} alt={data.owner?.name} style={{ maxHeight: 28, maxWidth: 110, objectFit: 'contain', flexShrink: 0 }}/>
            : <span style={{ color: 'var(--accent)', display: 'inline-flex', flexShrink: 0 }}>{Ic.filePdf(20)}</span>}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{data.file.name}</div>
            <div style={{ fontSize: 11.5, color: 'var(--fg-3)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {humanSize(data.file.size || 0)}{data.owner?.name ? tr(' · geteilt von ') + data.owner.name : ''}
              {data.expires_at && <>{tr(' · bis ')}{new Date(data.expires_at).toLocaleDateString(LOCALE())}</>}
            </div>
          </div>
          <IconBtn size={38} title={tr('Herunterladen')} onClick={() => { location.href = dl; }}>{Ic.download(18)}</IconBtn>
        </div>
        <Suspense fallback={<CenteredLoader/>}>
          <PdfViewer src={API.shareFileUrl(token, data.file, password)} name={data.file.name} style={{ flex: 1 }}/>
        </Suspense>
      </div>
    );
  }

  return (
    <div style={{ height: '100%', overflow: 'auto', position: 'relative', zIndex: 1 }}>
      <ShareHeader owner={data.owner} brand={data.brand}/>

      <div className="nyza-share-hero" style={{ maxWidth: 1400, margin: '0 auto', padding: '40px 40px 60px', display: 'grid', gridTemplateColumns: '1.1fr 1fr', gap: 60, alignItems: 'center' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600, letterSpacing: 1.5, textTransform: 'uppercase', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ width: 24, height: 1, background: 'var(--accent)' }}/>
            Geteilte Dateien für Sie
          </div>
          <h1 className="nyza-share-title" style={{ fontFamily: 'var(--font-display)', fontSize: 56, fontWeight: 600, letterSpacing: -2, margin: 0, lineHeight: 1.0, wordBreak: 'break-word' }}>{name}</h1>
          <p style={{ fontSize: 16, color: 'var(--fg-2)', marginTop: 18, lineHeight: 1.55, maxWidth: 480 }}>
            {(() => { const n = isFolder ? (data.total_files ?? items.length) : items.length; return <>{n} {n === 1 ? 'Datei' : tr('Dateien')} · {humanSize(isFolder ? (data.total_size ?? totalSize) : totalSize)}</>; })()}
            {data.expires_at && <> · läuft ab am {new Date(data.expires_at).toLocaleDateString(LOCALE())}</>}
          </p>
          {data.allow_download && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginTop: 32 }}>
              {isFolder ? (
                <Btn variant="primary" size="xl" icon={Ic.download(20)}
                  onClick={() => location.href = API.shareZipUrl(token, password, null, curFolderId)}>
                  {atRoot ? 'Alles herunterladen' : '„' + name + '“ herunterladen'}
                </Btn>
              ) : (
                <Btn variant="primary" size="xl" icon={Ic.download(20)}
                  onClick={() => location.href = API.shareFileUrl(token, data.file.id, password, true)}>
                  Datei herunterladen
                </Btn>
              )}
            </div>
          )}
        </div>

        <div style={{ position: 'relative', aspectRatio: '1/1', maxWidth: 440, marginLeft: 'auto' }}>
          {(items.slice(0, 3)).map((it, i) => {
            const cfg = [
              { rot: -8, x: -20, y: 30, z: 1 },
              { rot: 4,  x: 30,  y: 0,  z: 2 },
              { rot: -2, x: 0,   y: -20, z: 3 },
            ][i] || { rot: 0, x: 0, y: 0, z: 1 };
            return (
              <div key={i} style={{
                position: 'absolute', inset: 0, transform: `translate(${cfg.x}px, ${cfg.y}px) rotate(${cfg.rot}deg)`,
                borderRadius: 'var(--r-lg)', overflow: 'hidden', zIndex: cfg.z,
                boxShadow: '0 30px 80px -20px rgba(0,0,0,0.4), 0 0 0 1px var(--border)',
              }}>
                <PhotoPlaceholder hue={(it.hue || 280)} style={{ width: '100%', height: '100%' }} label={'#' + (i + 1)}/>
              </div>
            );
          })}
        </div>
      </div>

      {isFolder && (items.length > 0 || currentSubfolders.length > 0) && (
        <div className="nyza-share-content" style={{ maxWidth: 1400, margin: '0 auto', padding: '0 40px 80px' }}>
          {(!atRoot || currentSubfolders.length > 0) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--fg-3)', flexWrap: 'wrap', marginBottom: 18 }}>
              <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(-1)}>{data.folder?.name}</span>
              {stack.map((f, i) => (
                <React.Fragment key={f.id}>
                  <span>/</span>
                  {i === stack.length - 1
                    ? <span style={{ color: 'var(--fg)', fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                    : <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(i)}>{f.name}</span>}
                </React.Fragment>
              ))}
            </div>
          )}

          {currentSubfolders.length > 0 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 14, marginBottom: 26 }}>
              {currentSubfolders.map((f) => <PortalFolderTile key={f.id} folder={f} onClick={() => enterFolder(f)} onDownload={data.allow_download ? () => { location.href = API.shareZipUrl(token, password, null, f.id); } : null}/>)}
            </div>
          )}

          {items.length > 0 && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, gap: 12 }}>
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: 18, fontWeight: 600, margin: 0, letterSpacing: -0.3 }}>{tr('Inhalt')}</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{items.length} {items.length === 1 ? tr('Datei') : tr('Dateien')}</span>
              <div style={{ display: 'flex', padding: 3, borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
                <IconBtn active={viewMode === 'grid'} onClick={() => setViewMode('grid')} size={30} title={tr('Kacheln')}>{Ic.grid(15)}</IconBtn>
                <IconBtn active={viewMode === 'list'} onClick={() => setViewMode('list')} size={30} title={tr('Liste')}>{Ic.list(15)}</IconBtn>
              </div>
            </div>
          </div>}

          {levelLoading ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(22)}</div>
          ) : items.length === 0 ? null : viewMode === 'grid' ? (<>
            {items.length > mediaAll.length && <div className="nyza-share-grid" style={{ marginBottom: mediaAll.length ? 26 : 0 }}>
              {docs.map((f) => {
                return (
                  <div key={f.id} className="share-tile" role="button" tabIndex={0} onKeyDown={pressKey} aria-label={f.name} onClick={() => setViewing(f)} onContextMenu={fileMenu(f)} style={{
                    borderRadius: 'var(--r-md)', overflow: 'hidden', background: 'var(--surface)', border: '1px solid var(--border)', cursor: 'pointer',
                  }}>
                    <div style={{ aspectRatio: '1/1', background: 'var(--surface-hi)', position: 'relative' }}>
                      <ShareThumb token={token} f={f} password={password} owner={isOwner}/>
                      {dlFile && <HoverDownload onClick={() => dlFile(f)}/>}
                    </div>
                    <div style={{ padding: '8px 10px' }}>
                      <div style={{ fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                      <div style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>{humanSize(f.size)}</div>
                    </div>
                  </div>
                );
              })}
            </div>}
            {media.length > 0 && (
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                {Array.from({ length: cols }, (_, ci) => media.slice(0, visibleCount).filter((_, i) => i % cols === ci)).map((col, ci) => (
                  <div key={ci} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {col.map((f) => (
                      <div key={f.id}>
                      <div className="share-tile" role="button" tabIndex={0} onKeyDown={pressKey} aria-label={f.name} onClick={() => setViewing(f)} onContextMenu={fileMenu(f)}
                        style={{ position: 'relative', cursor: 'pointer', borderRadius: 'var(--r-md)', overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface-hi)' }}>
                        <MasonryMedia token={token} f={f} password={password}/>
                        {dlFile && <HoverDownload onClick={() => dlFile(f)}/>}
                      </div>
                      {data.show_names && <TileName f={f}/>}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            )}
            {visibleCount < media.length && <div ref={sentinelRef} style={{ height: 1 }}/>}
          </>) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {items.map((f) => {
                return (
                  <div key={f.id} className="nyza-listrow" style={{
                    display: 'flex', alignItems: 'center', gap: 14, padding: '10px 14px',
                    borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)',
                    cursor: 'pointer', transition: 'background .15s',
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-hi)'; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'var(--surface)'; }}
                  onClick={() => setViewing(f)} onContextMenu={fileMenu(f)}>
                    <div style={{ width: 44, height: 44, borderRadius: 8, overflow: 'hidden', flexShrink: 0, background: 'var(--surface-hi)' }}>
                      <ShareThumb token={token} f={f} password={password} owner={isOwner}/>
                    </div>
                    <div className="nyza-listrow-main" style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{humanSize(f.size)}</div>
                    </div>
                    {data.allow_download && (
                      <Btn variant="glass" size="sm" icon={Ic.download(13)}
                        onClick={(e) => { e.stopPropagation(); location.href = API.shareFileUrl(token, f, password, true); }}>
                        Download
                      </Btn>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {viewing && (() => {
        const list = (viewMode === 'grid' ? [...docs, ...mediaAll] : items).map(forViewer); // every file, in the order shown
        return (
          <MediaViewer
            items={list}
            startIndex={Math.max(0, list.findIndex((x) => x.id === viewing.id))}
            srcFor={viewSrc}
            downloadFor={(f) => data.allow_download ? API.shareFileUrl(token, f, password, true) : null}
            info={!!data.show_info}
            comments={{
              load: (f) => API.shareComments(token, f.id, password).then((d) => d.comments || []),
              add: (f, { body, author_name }) => API.addShareComment(token, f.id, { body, author_name, password }).then((d) => d.comments || []),
              askName: true,
            }}
            onClose={() => setViewing(null)}
          />
        );
      })()}
      <ShareFooter/>
    </div>
  );
}

export function PublicUploadPage({ token }) {
  const [state, setState] = useState({ status: 'loading' });
  const [password, setPassword] = useState('');
  const [pwInput, setPwInput] = useState('');
  const [uploaderName, setUploaderName] = useState('');
  const [uploads, setUploads] = useState([]);
  const [done, setDone] = useState(false);
  const [review, setReview] = useState(null);
  const [counts, setCounts] = useState({});
  const [itemBusy, setItemBusy] = useState({});
  const cameraRef = useRef(null);
  const uploadIdRef = useRef(0);
  useEffect(() => {
    const cl = state.data?.checklist;
    if (cl && cl.length) { const c = {}; cl.forEach((it) => { c[it.key] = it.count || 0; }); setCounts(c); }
  }, [state.status]);

  const load = () => {
    setState({ status: 'loading' });
    API.publicUploadLink(token)
      .then((data) => setState({ status: 'ok', data }))
      .catch((err) => {
        if (err.status === 404) setState({ status: 'notfound' });
        else if (err.status === 410) setState({ status: 'expired' });
        else if (err.status === 429) setState({ status: 'limit' });
        else setState({ status: 'error', message: err.message });
      });
  };
  useEffect(() => { load(); }, []);
  useEffect(() => { if (state.data?.owner?.accent) applyAccent(state.data.owner.accent); }, [state.data?.owner?.accent]);

  const checkPassword = async () => {
    try {
      await API.unlockUploadLink(token, pwInput);
      setPassword(pwInput);
    } catch (e) { toast(e.message, 'error'); }
  };

  if (state.status === 'loading') return <CenteredLoader/>;
  if (state.status === 'notfound') return <CenteredMessage title="Nicht gefunden" desc="Dieser Upload-Link existiert nicht."/>;
  if (state.status === 'expired')  return <CenteredMessage title="Link abgelaufen" desc="Dieser Upload-Link ist nicht mehr gültig."/>;
  if (state.status === 'limit')    return <CenteredMessage title="Limit erreicht" desc="Die maximale Anzahl an Uploads wurde bereits erreicht."/>;
  if (state.status === 'error')    return <CenteredMessage title="Fehler" desc={state.message}/>;

  const link = state.data;

  if (link.requires_password && !password) {
    return (
      <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
        <Glass style={{ width: '100%', maxWidth: 380, borderRadius: 'var(--r-xl)', padding: 32 }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}><BrandMark size={15}/></div>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 20 }}>
            <div style={{
              width: 56, height: 56, borderRadius: 'var(--r-lg)',
              background: 'var(--accent-grad)', color: '#fff',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              boxShadow: '0 12px 32px -8px var(--accent-glow)',
            }}>{Ic.lock(24)}</div>
          </div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, letterSpacing: -0.4, margin: 0, textAlign: 'center' }}>Passwort erforderlich</h1>
          <p style={{ fontSize: 13, color: 'var(--fg-3)', textAlign: 'center', marginTop: 8 }}>Bitte Passwort eingeben, um Dateien hochzuladen.</p>
          <form onSubmit={(e) => { e.preventDefault(); checkPassword(); }}
            style={{ marginTop: 20, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input type="password" autoFocus value={pwInput} onChange={(e) => setPwInput(e.target.value)} aria-label="Passwort" placeholder="Passwort"
              style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
            <Btn variant="primary" size="lg" full type="submit" disabled={!pwInput}>Entsperren</Btn>
          </form>
        </Glass>
      </div>
    );
  }

  // Pick → review → confirm → upload.
  const onFiles = (files) => {
    if (link.requires_uploader_name && !uploaderName.trim()) {
      toast('Bitte zuerst deinen Namen eingeben', 'error');
      return;
    }
    setReview(files);
  };

  // Uploads accumulate across multiple drops/batches (rather than being
  // replaced each time) so the uploader keeps a running overview of what's
  // already done vs. still in flight, alongside the dropzone — not instead
  // of it — until they explicitly say they're finished.
  const doUpload = async (files) => {
    setReview(null);
    const items = files.map((f) => ({
      id: ++uploadIdRef.current, name: f.name, size: f.size, status: 'queued', pct: 0,
      kind: f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : f.type === 'application/pdf' ? 'pdf' : 'doc',
      file: f,
    }));
    setUploads((u) => [...u, ...items]);
    await withUploadLock(async () => {
      for (const item of items) {
        setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'uploading' } : x));
        try {
          await uploadClient(token, item.file,
            { password, uploaderName: uploaderName || undefined },
            (p) => setUploads((u) => u.map((x) => x.id === item.id ? { ...x, pct: p } : x)));
          setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'done', pct: 1, file: null } : x));
        } catch (err) {
          setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'error', file: null } : x));
          toast(err.message, 'error');
        }
      }
    });
  };

  const uploadForItem = async (key, files) => {
    if (link.requires_uploader_name && !uploaderName.trim()) { toast('Bitte zuerst deinen Namen eingeben', 'error'); return; }
    setItemBusy((b) => ({ ...b, [key]: true }));
    let ok = 0;
    await withUploadLock(async () => {
      for (const f of files) {
        try { await uploadClient(token, f, { password, uploaderName: uploaderName || undefined, checklistKey: key }); ok++; }
        catch (err) { toast(err.message, 'error'); }
      }
    });
    setCounts((c) => ({ ...c, [key]: (c[key] || 0) + ok }));
    setItemBusy((b) => ({ ...b, [key]: false }));
    if (ok) toast(ok + (ok === 1 ? ' Datei' : ' Dateien') + ' hochgeladen', 'success');
  };

  if (done) return <UploadSuccess uploads={uploads} onMore={() => { setDone(false); setUploads([]); load(); }}/>;

  const checklist = link.checklist || [];

  return (
    <div style={{ height: '100%', overflow: 'auto', position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: '24px 40px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {link.owner?.has_logo ? (
            <img src={API.logoUrl(link.owner.id)} alt={link.owner?.name} style={{ maxHeight: 38, maxWidth: 200, objectFit: 'contain' }}/>
          ) : (
            <>
              <div style={{
                width: 30, height: 30, borderRadius: 8,
                background: 'linear-gradient(135deg, oklch(0.72 0.16 60), oklch(0.55 0.2 25))',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                color: '#fff', fontWeight: 700, fontSize: 12,
              }}>{(link.owner?.name || '?').slice(0, 2).toUpperCase()}</div>
              <span style={{ fontSize: 13, fontWeight: 540 }}>{link.owner?.name}</span>
            </>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: 'var(--fg-3)', padding: '6px 10px', borderRadius: 999, background: 'var(--surface-hi)', border: '1px solid var(--border)' }}>
          <span style={{ width: 6, height: 6, borderRadius: 3, background: 'var(--success)' }}/>
          Sicherer Upload · keine Anmeldung
        </div>
      </div>

      <div style={{ flex: 1, padding: '20px 40px 40px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ width: '100%', maxWidth: 720, textAlign: 'center', marginBottom: 28 }}>
          <div style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600, letterSpacing: 1.5, textTransform: 'uppercase', marginBottom: 14 }}>
            Upload für {link.owner?.name}
          </div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 48, fontWeight: 600, letterSpacing: -1.6, margin: 0, lineHeight: 1.05 }}>
            <span style={{ background: 'var(--accent-grad)', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', backgroundClip: 'text' }}>{link.title}</span>
          </h1>
          {link.description && (
            <p style={{ fontSize: 15, color: 'var(--fg-3)', marginTop: 14, lineHeight: 1.55, maxWidth: 540, margin: '14px auto 0' }}>{link.description}</p>
          )}
        </div>

        {link.requires_uploader_name && (
          <input value={uploaderName} onChange={(e) => setUploaderName(e.target.value)} aria-label="Dein Name" placeholder="Dein Name"
            style={{ width: '100%', maxWidth: 720, height: 48, padding: '0 16px', marginBottom: 16,
              borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
        )}

        {checklist.length > 0 ? (
          <div style={{ width: '100%', maxWidth: 720, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {checklist.map((it) => {
              const n = counts[it.key] || 0;
              const done = n > 0;
              const busy = !!itemBusy[it.key];
              return (
                <Glass key={it.key} style={{ borderRadius: 'var(--r-lg)', padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 14, border: done ? '1px solid color-mix(in oklab, var(--success) 50%, var(--border))' : undefined }}>
                  <div style={{ width: 28, height: 28, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: done ? 'var(--success)' : 'var(--surface-hi)', color: done ? '#fff' : 'var(--fg-3)', border: done ? 'none' : '1px solid var(--border)' }}>{done ? Ic.check(15) : null}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14.5, fontWeight: 540 }}>{it.label}</div>
                    <div style={{ fontSize: 12, color: done ? 'var(--success)' : 'var(--fg-3)', marginTop: 2 }}>{done ? n + (n === 1 ? ' Datei hochgeladen' : ' Dateien hochgeladen') : 'Noch keine Datei'}</div>
                  </div>
                  <label style={{ flexShrink: 0 }}>
                    <input type="file" multiple style={{ display: 'none' }} onChange={(e) => { const fs = Array.from(e.target.files || []); e.target.value = ''; if (fs.length) uploadForItem(it.key, fs); }}/>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 36, padding: '0 14px', borderRadius: 'var(--r-sm)', cursor: busy ? 'default' : 'pointer', fontSize: 13, fontWeight: 540, background: done ? 'var(--surface-hi)' : 'var(--accent-grad)', color: done ? 'var(--fg)' : '#fff', border: done ? '1px solid var(--border)' : 'none', opacity: busy ? 0.6 : 1 }}>
                      {busy ? Ic.loader(14) : (done ? Ic.plus(14) : Ic.upload(14))}{done ? 'Weitere' : 'Hochladen'}
                    </span>
                  </label>
                </Glass>
              );
            })}
            <div style={{ fontSize: 12, color: 'var(--fg-4)', textAlign: 'center', marginTop: 6 }}>Pro Punkt kannst du mehrere Dateien hochladen.</div>
          </div>
        ) : (
          <div style={{ width: '100%', maxWidth: 900, display: 'flex', gap: 20, alignItems: 'flex-start', flexWrap: 'wrap', justifyContent: 'center' }}>
            <div style={{ flex: '1 1 380px', maxWidth: 460 }}>
              <Dropzone big onFiles={onFiles}
                label="Zieh deine Dateien hier rein"
                sub={'oder klicke zum Auswählen' + (link.max_file_size ? ' · max. ' + humanSize(link.max_file_size) + ' pro Datei' : '')}/>
              {/* Mobile camera capture — opens the camera directly on phones. */}
              <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
                <Btn variant="glass" size="md" icon={Ic.camera(16)} onClick={() => cameraRef.current?.click()}>Foto aufnehmen</Btn>
              </div>
              <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }}
                onChange={(e) => { const fs = Array.from(e.target.files || []); if (fs.length) onFiles(fs); e.target.value = ''; }}/>
            </div>
            {uploads.length > 0 && (() => {
              const doneCount = uploads.filter((u) => u.status === 'done').length;
              const allSettled = uploads.every((u) => u.status === 'done' || u.status === 'error');
              return (
                <div style={{ flex: '1 1 280px', maxWidth: 340, width: '100%' }}>
                  <Glass style={{ borderRadius: 'var(--r-xl)', padding: 18, textAlign: 'left' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg-2)' }}>Deine Uploads</span>
                      <span style={{ fontSize: 12, color: 'var(--fg-3)' }}>{doneCount} / {uploads.length}</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
                      {uploads.map((f) => <UploadRow key={f.id} file={f}/>)}
                    </div>
                    {allSettled && doneCount > 0 && (
                      <Btn variant="primary" size="md" full icon={Ic.check(15)} style={{ marginTop: 14 }} onClick={() => setDone(true)}>Fertig</Btn>
                    )}
                  </Glass>
                </div>
              );
            })()}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 24, marginTop: 28, fontSize: 12, color: 'var(--fg-3)' }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{Ic.lock(13)} Verschlüsselte Übertragung</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{Ic.bolt(13)} Resume bei Abbruch</span>
          {link.remaining != null && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{Ic.check(13)} {link.remaining} Slots frei</span>
          )}
        </div>
      </div>

      {review && (
        <UploadReview files={review} maxFileSize={link.max_file_size || undefined}
          onConfirm={doUpload} onCancel={() => setReview(null)}/>
      )}
      <ShareFooter/>
    </div>
  );
}

function UploadSuccess({ uploads, onMore }) {
  const total = uploads.reduce((s, u) => s + u.size, 0);
  return (
    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 40, position: 'relative', zIndex: 1 }}>
      <div style={{ maxWidth: 480, textAlign: 'center' }}>
        <div style={{ position: 'relative', width: 120, height: 120, margin: '0 auto 28px' }}>
          <div style={{ position: 'absolute', inset: 0, borderRadius: '50%', background: 'var(--success)', opacity: 0.3, filter: 'blur(30px)' }}/>
          <div style={{
            position: 'absolute', inset: 12, borderRadius: '50%',
            background: 'linear-gradient(135deg, oklch(0.78 0.16 155), oklch(0.62 0.18 155))',
            display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff',
            boxShadow: '0 1px 0 rgba(255,255,255,0.3) inset, 0 20px 60px -10px oklch(0.74 0.16 155 / 0.6)',
          }}>{Ic.check(48)}</div>
        </div>
        <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 38, fontWeight: 600, letterSpacing: -1.2, margin: 0, lineHeight: 1.05 }}>Upload erfolgreich.</h1>
        <p style={{ fontSize: 15, color: 'var(--fg-2)', marginTop: 14, lineHeight: 1.55 }}>
          {uploads.length} Dateien · {humanSize(total)} wurden sicher übertragen.<br/>
          <span style={{ color: 'var(--fg-3)' }}>Der Empfänger wurde benachrichtigt.</span>
        </p>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', marginTop: 28 }}>
          <Btn variant="primary" size="lg" icon={Ic.upload(15)} onClick={onMore}>Weitere hochladen</Btn>
        </div>
      </div>
    </div>
  );
}

// ───── Public e-signature page (/sign/:token) ───────────────────────────────
function SignaturePad({ canvasRef, onChange }) {
  const drawing = useRef(false);
  const last = useRef(null);
  useEffect(() => {
    const c = canvasRef.current; if (!c) return;
    const ratio = window.devicePixelRatio || 1;
    const rect = c.getBoundingClientRect();
    c.width = rect.width * ratio; c.height = rect.height * ratio;
    const ctx = c.getContext('2d');
    ctx.scale(ratio, ratio);
    ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111';
  }, []);
  const pos = (e) => { const r = canvasRef.current.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const down = (e) => { e.preventDefault(); drawing.current = true; last.current = pos(e); canvasRef.current.setPointerCapture?.(e.pointerId); };
  const move = (e) => {
    if (!drawing.current) return;
    const p = pos(e); const ctx = canvasRef.current.getContext('2d');
    ctx.beginPath(); ctx.moveTo(last.current.x, last.current.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    last.current = p; onChange && onChange();
  };
  const up = () => { drawing.current = false; };
  return (
    <canvas ref={canvasRef} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up}
      style={{ width: '100%', height: 180, background: '#fff', borderRadius: 'var(--r-sm)', border: '1px solid var(--border)', touchAction: 'none', cursor: 'crosshair', display: 'block' }}/>
  );
}

export function PublicSignPage({ token }) {
  const [info, setInfo] = useState(undefined);
  const [name, setName] = useState('');
  const [consent, setConsent] = useState(false);
  const [hasDrawn, setHasDrawn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [picked, setPicked] = useState([]); // offer: ids of the optional items the customer takes
  const [mailed, setMailed] = useState(false);
  const canvasRef = useRef(null);
  useEffect(() => { applyAccent('violet'); }, []);
  useEffect(() => {
    API.signInfo(token).then((d) => { setInfo(d.request); setName(d.request.signer_name || ''); }).catch(() => setInfo(null));
  }, [token]);

  if (info === undefined) return <CenteredLoader/>;
  if (info === null) return <CenteredMessage title="Nicht gefunden" desc="Dieser Signatur-Link ist ungültig oder wurde entfernt."/>;
  const offer = info.offer;
  if (done && offer) return <CenteredMessage title="Angebot angenommen ✓" desc={'Vielen Dank für deinen Auftrag! ' + (mailed ? 'Die Rechnung ' + (offer.pay_mode === 'deposit' ? 'über die Anzahlung ' : '') + 'kommt gleich per E-Mail. ' : '') + 'Du kannst dieses Fenster schließen.'}/>;
  if (done || info.status === 'signed') return <CenteredMessage title="Unterschrieben ✓" desc="Vielen Dank! Das Dokument wurde erfolgreich signiert. Du kannst dieses Fenster schließen."/>;

  // Offer: optional items to tick, and the sum of what is taken (rounded per line like the PDF).
  const options = offer ? offer.items.filter((it) => it.optional) : [];
  const taken = offer ? offer.items.filter((it) => !it.optional || picked.includes(it.id)) : [];
  const lineNet = (it) => Math.round(it.quantity * it.unit_price_net * 100) / 100;
  const oNet = taken.reduce((a, it) => a + lineNet(it), 0);
  const oGross = oNet + taken.reduce((a, it) => a + Math.round(lineNet(it) * it.tax_rate) / 100, 0);
  const payText = offer && { prepay: 'Vorauszahlung des Gesamtbetrags nach der Annahme.', deposit: String(offer.deposit_pct ?? 50).replace('.', ',') + ' % Anzahlung nach der Annahme, der Rest nach Fertigstellung.', after: 'Nach Fertigstellung.' }[offer.pay_mode];

  const clear = () => { const c = canvasRef.current; c.getContext('2d').clearRect(0, 0, c.width, c.height); setHasDrawn(false); };
  const submit = async () => {
    if (!name.trim()) { toast('Bitte Namen eingeben', 'error'); return; }
    if (!hasDrawn) { toast('Bitte unterschreiben', 'error'); return; }
    if (!consent) { toast('Bitte Zustimmung bestätigen', 'error'); return; }
    setBusy(true);
    try {
      const signature = canvasRef.current.toDataURL('image/png');
      const r = await API.signSubmit(token, { name: name.trim(), signature, options: picked });
      setMailed(!!r.invoice_mailed);
      setDone(true);
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  const isPdf = (info.file_mime || '').includes('pdf');
  const isImg = (info.file_mime || '').startsWith('image/');
  return (
    <div style={{ minHeight: '100%', display: 'flex', justifyContent: 'center', padding: '32px 16px', position: 'relative', zIndex: 1 }}>
      <div style={{ width: '100%', maxWidth: 760 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20 }}><BrandMark size={16}/></div>
        <Glass style={{ borderRadius: 'var(--r-xl)', padding: 28 }}>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, letterSpacing: -0.5, margin: 0 }}>{info.title}</h1>
          {info.message && <p style={{ fontSize: 14, color: 'var(--fg-2)', marginTop: 8, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{info.message}</p>}

          {info.has_file && (
            <div style={{ marginTop: 18, borderRadius: 'var(--r-md)', overflow: 'hidden', border: '1px solid var(--border)' }}>
              {isPdf ? <iframe title="Dokument" src={API.signFileUrl(token)} style={{ width: '100%', height: 420, border: 'none', background: '#fff' }}/>
                : isImg ? <img src={API.signFileUrl(token)} alt={info.file_name} style={{ width: '100%', display: 'block' }}/>
                : <a href={API.signFileUrl(token)} target="_blank" rel="noreferrer" style={{ display: 'block', padding: 16, fontSize: 13, color: 'var(--accent)' }}>{Ic.download(14)} {info.file_name} öffnen</a>}
            </div>
          )}

          {offer && (
            <div style={{ marginTop: 18, padding: 16, borderRadius: 'var(--r-md)', background: 'var(--surface-hi)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {options.length > 0 && <>
                <div style={{ fontSize: 13, fontWeight: 600 }}>Optionen dazunehmen</div>
                {options.map((it) => (
                  <label key={it.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 14 }}>
                    <input type="checkbox" checked={picked.includes(it.id)} onChange={(e) => setPicked((p) => e.target.checked ? [...p, it.id] : p.filter((x) => x !== it.id))} style={{ width: 18, height: 18, accentColor: 'var(--accent)', marginTop: 1, flexShrink: 0 }}/>
                    <span style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap' }}>{it.description}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>+ {fmtEUR(lineNet(it))} netto</span>
                  </label>
                ))}
              </>}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, paddingTop: options.length ? 10 : 0, borderTop: options.length ? '1px solid var(--border)' : 'none' }}>
                <span style={{ fontSize: 13, color: 'var(--fg-2)' }}>Gesamt{options.length ? ' mit deiner Auswahl' : ''} <span style={{ color: 'var(--fg-3)' }}>({fmtEUR(oNet)} netto)</span></span>
                <span style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{fmtEUR(oGross)}</span>
              </div>
              {payText && <div style={{ fontSize: 12.5, color: 'var(--fg-3)' }}>Zahlung: {payText}</div>}
            </div>
          )}

          <div style={{ marginTop: 22, display: 'flex', flexDirection: 'column', gap: 14 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Vollständiger Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Vor- und Nachname" placeholder="Vor- und Nachname"
                style={{ height: 42, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)' }}/>
            </label>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <span style={{ fontSize: 12, fontWeight: 540, color: 'var(--fg-2)' }}>Unterschrift</span>
                <button onClick={clear} style={{ fontSize: 12, color: 'var(--fg-3)', background: 'none', border: 'none', cursor: 'pointer' }}>Löschen</button>
              </div>
              <SignaturePad canvasRef={canvasRef} onChange={() => setHasDrawn(true)}/>
              <div style={{ fontSize: 11, color: 'var(--fg-4)', marginTop: 6 }}>Mit Maus oder Finger im weißen Feld unterschreiben.</div>
            </div>
            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer', fontSize: 13, color: 'var(--fg-2)' }}>
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} style={{ width: 17, height: 17, accentColor: 'var(--accent)', marginTop: 1 }}/>
              <span>{offer ? 'Ich nehme das Angebot verbindlich an und unterzeichne es elektronisch.' : 'Ich bestätige, dass ich dieses Dokument elektronisch unterzeichne und damit einverstanden bin.'}</span>
            </label>
            <Btn variant="primary" size="lg" full disabled={busy} onClick={submit} icon={busy ? Ic.loader(16) : Ic.check(16)}>{offer ? 'Angebot verbindlich annehmen' : 'Rechtsverbindlich unterschreiben'}</Btn>
          </div>
        </Glass>
        <div style={{ textAlign: 'center', fontSize: 11, color: 'var(--fg-4)', marginTop: 14 }}>Sicher signiert über Nyza Cloud</div>
      </div>
    </div>
  );
}

// ───── Public form page (/f/:token) ─────────────────────────────────────────
export function PublicFormPage({ token }) {
  const [form, setForm] = useState(undefined);
  const [vals, setVals] = useState({});
  const [files, setFiles] = useState({});
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => { applyAccent('violet'); }, []);
  useEffect(() => { API.publicForm(token).then((d) => setForm(d.form)).catch(() => setForm(null)); }, [token]);
  // Spam protection (Cloudflare Turnstile) when the owner saved keys: the widget hands over a token.
  const tsRef = useRef(null);
  const tsWidget = useRef(null);
  const [tsToken, setTsToken] = useState('');
  useEffect(() => {
    if (!form || !form.turnstile) return;
    const draw = () => { if (tsRef.current && window.turnstile && tsWidget.current == null) tsWidget.current = window.turnstile.render(tsRef.current, { sitekey: form.turnstile, callback: setTsToken, 'expired-callback': () => setTsToken(''), theme: 'auto' }); };
    if (window.turnstile) { draw(); return; }
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true; s.onload = draw;
    document.head.appendChild(s);
  }, [form]);

  if (form === undefined) return <CenteredLoader/>;
  if (form === null) return <CenteredMessage title="Nicht verfügbar" desc="Dieses Formular existiert nicht oder ist deaktiviert."/>;
  if (done) return <CenteredMessage title="Danke! ✓" desc="Deine Antwort wurde übermittelt. Du kannst dieses Fenster schließen."/>;

  const set = (k, v) => setVals((s) => ({ ...s, [k]: v }));
  const submit = async () => {
    for (const f of form.fields) {
      if (!f.required) continue;
      if (f.type === 'file') { if (!files[f.key]) { toast('Bitte Datei wählen: ' + f.label, 'error'); return; } }
      else if (!String(vals[f.key] ?? '').trim() && !(f.type === 'checkbox' && vals[f.key])) { toast('Bitte ausfüllen: ' + f.label, 'error'); return; }
    }
    setBusy(true);
    try {
      const fd = new FormData();
      for (const f of form.fields) {
        if (f.type === 'file') { if (files[f.key]) fd.append('field_' + f.key, files[f.key]); }
        else if (f.type === 'checkbox') fd.append('field_' + f.key, vals[f.key] ? 'Ja' : 'Nein');
        else fd.append('field_' + f.key, vals[f.key] ?? '');
      }
      if (form.turnstile) fd.append('cf-turnstile-response', tsToken);
      await API.submitForm(token, fd);
      setDone(true);
    } catch (e) {
      toast(e.message, 'error');
      if (form.turnstile && window.turnstile && tsWidget.current != null) { window.turnstile.reset(tsWidget.current); setTsToken(''); }
    } finally { setBusy(false); }
  };

  const fld = { height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', fontFamily: 'inherit', width: '100%', boxSizing: 'border-box' };
  const renderField = (f) => {
    const common = { value: vals[f.key] ?? '', onChange: (e) => set(f.key, e.target.value), placeholder: f.placeholder || '', style: fld };
    switch (f.type) {
      case 'textarea': return <textarea {...common} rows={4} style={{ ...fld, height: 'auto', padding: '12px 14px', resize: 'vertical' }}/>;
      case 'email': return <input type="email" {...common}/>;
      case 'number': return <input type="number" {...common}/>;
      case 'date': return <input type="date" {...common}/>;
      case 'select': return <select {...common} style={{ ...fld, cursor: 'pointer' }}><option value="">— wählen —</option>{(f.options || []).map((o, i) => <option key={i} value={o}>{o}</option>)}</select>;
      case 'checkbox': return <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, cursor: 'pointer' }}><input type="checkbox" checked={!!vals[f.key]} onChange={(e) => set(f.key, e.target.checked)} style={{ width: 18, height: 18, accentColor: 'var(--accent)' }}/> Ja</label>;
      case 'file': return <input type="file" onChange={(e) => setFiles((s) => ({ ...s, [f.key]: e.target.files?.[0] || null }))} style={{ ...fld, height: 'auto', padding: 10 }}/>;
      default: return <input type="text" {...common}/>;
    }
  };

  return (
    <div style={{ minHeight: '100%', display: 'flex', justifyContent: 'center', padding: '32px 16px', position: 'relative', zIndex: 1 }}>
      <div style={{ width: '100%', maxWidth: 600 }}>
        <div style={{ marginBottom: 18 }}><BrandMark size={16}/></div>
        <Glass style={{ borderRadius: 'var(--r-xl)', padding: 28 }}>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, letterSpacing: -0.6, margin: 0 }}>{form.title}</h1>
          {form.description && <p style={{ fontSize: 14, color: 'var(--fg-2)', marginTop: 8, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{form.description}</p>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 22 }}>
            {form.fields.map((f) => (
              <label key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                {f.type !== 'checkbox' && <span style={{ fontSize: 13, fontWeight: 540, color: 'var(--fg-2)' }}>{f.label}{f.required ? ' *' : ''}</span>}
                {renderField(f)}
                {f.type === 'checkbox' && f.required && <span style={{ fontSize: 11, color: 'var(--fg-4)' }}>* erforderlich</span>}
              </label>
            ))}
            {form.fields.length === 0 && <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>Dieses Formular hat noch keine Felder.</div>}
            {form.turnstile && <div ref={tsRef} style={{ minHeight: 65 }}/>}
            <Btn variant="primary" size="lg" full disabled={busy || (form.turnstile && !tsToken)} onClick={submit} icon={busy ? Ic.loader(16) : Ic.check(16)}>Absenden</Btn>
          </div>
        </Glass>
        <div style={{ textAlign: 'center', fontSize: 11, color: 'var(--fg-4)', marginTop: 14 }}>Erstellt mit Nyza Cloud</div>
      </div>
    </div>
  );
}

// ───── Public customer portal (/portal/:token) ──────────────────────────────
// Folder tile in the app's folder shape (FolderCard: back tab, two sheets, coloured front) — read-only,
// right-click offers Öffnen/Herunterladen.
function PortalFolderTile({ folder, onClick, onDownload }) {
  const t = folderTone(folder.tone);
  const [h0, h1] = t.h, cc = t.c;
  const n = folder.item_count || 0;
  const meta = n + ' ' + (n === 1 ? tr('Datei') : tr('Dateien')) + (folder.total_size > 0 ? ' · ' + humanSize(folder.total_size) : '');
  return (
    <div role="button" tabIndex={0} onKeyDown={pressKey} aria-label={folder.name} title={folder.name + ' · ' + meta} onClick={onClick}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openContextMenu(e.clientX, e.clientY, [{ label: tr('Öffnen'), icon: Ic.folder(15), onClick }, ...(onDownload ? [{ label: tr('Herunterladen'), icon: Ic.download(15), onClick: onDownload }] : [])]); }}
      className="nyza-folder share-tile" style={{ position: 'relative', height: 132, cursor: 'pointer', borderRadius: 18, transition: 'transform .25s cubic-bezier(.2,.8,.2,1)' }}
      onMouseEnter={(e) => { e.currentTarget.style.transform = 'translateY(-3px)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.transform = 'translateY(0)'; }}>
      <div style={{ position: 'absolute', top: 0, left: 0, width: '46%', height: 28, borderRadius: '13px 13px 0 0', background: `oklch(0.42 ${0.13 * cc} ${h0} / 0.95)` }}/>
      <div className="nyza-folder-sheet" style={{ position: 'absolute', top: 9, left: '22%', right: '8%', height: 36, borderRadius: 10, background: `color-mix(in oklab, #fff 72%, oklch(0.7 ${0.15 * cc} ${h0}))`, transform: 'rotate(-3deg)', boxShadow: '0 2px 6px rgba(0,0,0,0.12)' }}/>
      <div className="nyza-folder-sheet" style={{ position: 'absolute', top: 14, left: '14%', right: '15%', height: 36, borderRadius: 10, background: '#fafafc', boxShadow: '0 2px 6px rgba(0,0,0,0.12)' }}/>
      <div style={{
        position: 'absolute', top: 22, left: 0, right: 0, bottom: 0, borderRadius: '0 16px 16px 16px', padding: '10px 12px 11px',
        display: 'flex', flexDirection: 'column', color: '#fff', overflow: 'hidden',
        background: `linear-gradient(150deg, oklch(0.6 ${0.17 * cc} ${h0} / 0.94), oklch(0.43 ${0.15 * cc} ${h1} / 0.97))`,
        boxShadow: '0 1px 0 rgba(255,255,255,0.28) inset, 0 14px 30px -16px rgba(0,0,0,0.45)',
        backdropFilter: 'blur(14px) saturate(150%)', WebkitBackdropFilter: 'blur(14px) saturate(150%)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div style={{ width: 24, height: 24, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(255,255,255,0.18)', color: '#fff', backdropFilter: 'blur(6px)', flexShrink: 0 }}>{folder.kind === 'gallery' ? Ic.fileImg(14) : Ic.folder(14)}</div>
          <span style={{ flex: 1 }}/>
          {onDownload && <button type="button" className="share-hover" title={tr('Herunterladen')} aria-label={tr('Herunterladen')} onClick={(e) => { e.stopPropagation(); onDownload(); }}
            style={{ width: 28, height: 28, borderRadius: 9, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(255,255,255,0.22)', color: '#fff', cursor: 'pointer', padding: 0 }}>{Ic.download(14)}</button>}
        </div>
        <div style={{ flex: 1 }}/>
        <div style={{ fontSize: 13.5, fontWeight: 650, lineHeight: 1.25, letterSpacing: -0.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textShadow: '0 1px 8px rgba(0,0,0,0.18)' }}>{folder.name}</div>
        <div style={{ marginTop: 3, fontSize: 11.5, color: 'rgba(255,255,255,0.8)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{meta}</div>
      </div>
    </div>
  );
}

// Embedded upload area on the portal page itself — separate password from
// the portal's view password (may be none at all). Looks/behaves like the
// owner's own folder browsing: folder tiles → click in → breadcrumb, file
// grid, drag-and-drop or an Hochladen button. Upload-only: no delete.
function PortalUploadPanel({ token, portalName, viewPassword, requiresUploadPassword, homeFolderId }) {
  const [roots, setRoots] = useState(null); // null = loading
  const [stack, setStack] = useState([]); // navigation path, [] = home grid
  const [subfolders, setSubfolders] = useState([]);
  const [openFiles, setOpenFiles] = useState([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploads, setUploads] = useState([]);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [viewing, setViewing] = useState(null);
  const uploadIdRef = useRef(0);
  const fileInputRef = useRef(null);
  const current = stack.length ? stack[stack.length - 1] : null;

  // Folders are browsable right away with just the portal's normal view
  // password (or none). The separate upload password is only asked for
  // right before an add-action (Hochladen / Neuer Ordner) — not upfront.
  const [uploadPw, setUploadPw] = useState('');
  const [pwVerified, setPwVerified] = useState(!requiresUploadPassword);
  const [pwPrompt, setPwPrompt] = useState(null); // { action: fn } | null
  const [pwInput, setPwInput] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  useEffect(() => {
    API.portalUploadFolders(token, viewPassword).then((d) => setRoots(d.folders || [])).catch((e) => { toast(e.message, 'error'); setRoots([]); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A designated "Hauptordner" opens straight into its content — it's the
  // customer's home directory, not a tile they have to click first.
  useEffect(() => {
    if (roots && roots.length && stack.length === 0 && homeFolderId) {
      const home = roots.find((f) => f.id === homeFolderId);
      if (home) enterFolder(home);
    }
  }, [roots]); // eslint-disable-line react-hooks/exhaustive-deps

  const withUploadPassword = (action) => { if (pwVerified) action(); else setPwPrompt({ action }); };
  const submitPwPrompt = async () => {
    setPwBusy(true);
    try {
      await API.portalUploadUnlock(token, pwInput, viewPassword);
      setUploadPw(pwInput); setPwVerified(true);
      const action = pwPrompt?.action;
      setPwPrompt(null); setPwInput('');
      action && action();
    } catch (e) { toast(e.message, 'error'); } finally { setPwBusy(false); }
  };

  const loadFolder = (folder) => {
    setFilesLoading(true);
    API.portalUploadFolderFiles(token, folder.id, uploadPw, viewPassword)
      .then((d) => { setSubfolders(d.subfolders || []); setOpenFiles(d.files || []); })
      .catch((e) => toast(e.message, 'error'))
      .finally(() => setFilesLoading(false));
  };
  const enterFolder = (folder) => { setStack((s) => [...s, folder]); loadFolder(folder); };
  const goToDepth = (depth) => { // -1 = home grid
    if (depth < 0) { setStack([]); return; }
    const target = stack[depth];
    setStack((s) => s.slice(0, depth + 1));
    loadFolder(target);
  };

  const doCreateFolder = async () => {
    if (!newFolderName.trim() || !current) return;
    setCreatingBusy(true);
    try {
      const d = await API.portalUploadFolderCreate(token, current.id, newFolderName.trim(), uploadPw, viewPassword);
      setSubfolders((s) => [...s, d.folder].sort((a, b) => a.name.localeCompare(b.name)));
      setNewFolderName(''); setCreatingFolder(false);
    } catch (e) { toast(e.message, 'error'); } finally { setCreatingBusy(false); }
  };
  const openCreateFolder = () => withUploadPassword(() => setCreatingFolder(true));
  const openFilePicker = () => withUploadPassword(() => fileInputRef.current?.click());

  const doUploadFiles = (files) => {
    if (!current) return;
    const items = files.map((f) => ({
      id: ++uploadIdRef.current, name: f.name, size: f.size, status: 'queued', pct: 0,
      kind: f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : f.type === 'application/pdf' ? 'pdf' : 'doc',
      file: f,
    }));
    setUploads((u) => [...u, ...items]);
    withUploadLock(async () => {
      for (const item of items) {
        setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'uploading' } : x));
        try {
          await uploadPortal(token, item.file, { folderId: current.id, uploadPassword: uploadPw || undefined, viewPassword },
            (p) => setUploads((u) => u.map((x) => x.id === item.id ? { ...x, pct: p } : x)));
          setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'done', pct: 1, file: null } : x));
          setOpenFiles((of) => [{ id: 'up' + item.id, name: item.name, kind: item.kind, size: item.size, hue: 280 }, ...of]);
        } catch (err) {
          setUploads((u) => u.map((x) => x.id === item.id ? { ...x, status: 'error', file: null } : x));
          toast(err.message, 'error');
        }
      }
    });
  };
  const onFiles = (files) => withUploadPassword(() => doUploadFiles(files));

  const pwPromptModal = pwPrompt && (
    <div className="nyza-modal-backdrop" onClick={() => setPwPrompt(null)}>
      <Glass style={{ width: '100%', maxWidth: 380, borderRadius: 'var(--r-xl)', padding: 24 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 14.5, fontWeight: 600, marginBottom: 6 }}>{tr('Upload-Passwort erforderlich')}</div>
        <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginBottom: 14 }}>{tr('Zum Hochladen bzw. Ordner erstellen brauchst du das Upload-Passwort.')}</div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input type="password" autoFocus value={pwInput} onChange={(e) => setPwInput(e.target.value)} aria-label={tr('Upload-Passwort')} placeholder={tr('Upload-Passwort')}
            onKeyDown={(e) => e.key === 'Enter' && submitPwPrompt()}
            style={{ flex: 1, height: 40, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13.5, color: 'var(--fg)' }}/>
          <Btn variant="primary" size="md" disabled={pwBusy || !pwInput} onClick={submitPwPrompt}>{tr('Weiter')}</Btn>
        </div>
      </Glass>
    </div>
  );

  if (roots === null) {
    return <div style={{ color: 'var(--fg-3)', padding: 20 }}>{Ic.loader(22)}</div>;
  }
  if (roots.length === 0) {
    return <div style={{ fontSize: 13, color: 'var(--fg-3)' }}>{tr('Aktuell ist kein Ordner für den Upload freigegeben.')}</div>;
  }

  // ── Home: top-level granted folder tiles ─────────────────────────────────
  if (!current) {
    return (
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 14 }}>
        {roots.map((f) => <PortalFolderTile key={f.id} folder={f} onClick={() => enterFolder(f)}/>)}
      </div>
    );
  }

  // ── Inside a folder: breadcrumb, subfolders, drop zone, file grid ────────
  const doneCount = uploads.filter((u) => u.status === 'done').length;
  const activeUploads = uploads.filter((u) => u.status !== 'done' && u.status !== 'error');
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--fg-3)', flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
          <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(-1)}>{portalName || tr('Alle Ordner')}</span>
          {stack.map((f, i) => (
            <React.Fragment key={f.id}>
              <span>/</span>
              {i === stack.length - 1
                ? <span style={{ color: 'var(--fg)', fontWeight: 540, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                : <span style={{ cursor: 'pointer', color: 'var(--accent)', fontWeight: 540 }} onClick={() => goToDepth(i)}>{f.name}</span>}
            </React.Fragment>
          ))}
        </div>
        <Btn variant="glass" size="md" icon={Ic.plus(14)} onClick={openCreateFolder}>{tr('Neuer Ordner')}</Btn>
        <input ref={fileInputRef} type="file" multiple style={{ display: 'none' }}
          onChange={(e) => { const fs = Array.from(e.target.files || []); e.target.value = ''; if (fs.length) doUploadFiles(fs); }}/>
        <Btn variant="primary" size="md" icon={Ic.upload(15)} onClick={openFilePicker}>{tr('Hochladen')}</Btn>
      </div>

      {creatingFolder && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <input autoFocus value={newFolderName} onChange={(e) => setNewFolderName(e.target.value)} aria-label={tr('Ordnername')} placeholder={tr('Ordnername')}
            onKeyDown={(e) => e.key === 'Enter' && doCreateFolder()}
            style={{ flex: 1, maxWidth: 280, height: 38, padding: '0 12px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 13, color: 'var(--fg)' }}/>
          <Btn variant="primary" size="sm" disabled={creatingBusy || !newFolderName.trim()} onClick={doCreateFolder}>{tr('Erstellen')}</Btn>
          <Btn variant="ghost" size="sm" onClick={() => { setCreatingFolder(false); setNewFolderName(''); }}>{tr('Abbrechen')}</Btn>
        </div>
      )}

      {activeUploads.length > 0 && (
        <Glass style={{ borderRadius: 'var(--r-lg)', padding: 14, marginBottom: 16 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 8 }}>Wird hochgeladen · {doneCount} / {uploads.length}</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 220, overflowY: 'auto' }}>
            {activeUploads.map((f) => <UploadRow key={f.id} file={f}/>)}
          </div>
        </Glass>
      )}

      {subfolders.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 14, marginBottom: 16 }}>
          {subfolders.map((f) => <PortalFolderTile key={f.id} folder={f} onClick={() => enterFolder(f)}/>)}
        </div>
      )}

      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); const fs = Array.from(e.dataTransfer.files || []); if (fs.length) onFiles(fs); }}
        onContextMenu={(e) => { e.preventDefault(); openContextMenu(e.clientX, e.clientY, [
          { label: tr('Hochladen'), icon: Ic.upload(15), onClick: openFilePicker },
          { label: tr('Neuer Ordner'), icon: Ic.plus(15), onClick: openCreateFolder },
        ]); }}
        style={{ borderRadius: 'var(--r-lg)', outline: dragOver ? '2px dashed var(--accent)' : 'none', outlineOffset: -8, minHeight: 200, transition: 'outline .15s' }}>
        {filesLoading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--fg-3)' }}>{tr('Lädt…')}</div>
        ) : openFiles.length === 0 && subfolders.length === 0 ? (
          <div onClick={() => fileInputRef.current?.click()} style={{
            padding: '56px 24px', textAlign: 'center', cursor: 'pointer', borderRadius: 'var(--r-lg)',
            border: '2px dashed var(--border-hi)', background: 'var(--surface)',
          }}>
            <div style={{ color: 'var(--accent)', marginBottom: 10 }}>{Ic.upload(32)}</div>
            <div style={{ fontSize: 14.5, fontWeight: 540 }}>{tr('Datei hierher ziehen')}</div>
            <div style={{ fontSize: 12.5, color: 'var(--fg-3)', marginTop: 4 }}>{tr('oder klicken zum Auswählen')}</div>
          </div>
        ) : openFiles.length > 0 ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12 }}>
            {openFiles.map((f) => {
              const viewable = typeof f.id === 'number';
              return (
                <div key={f.id} className="share-tile" onClick={() => viewable && setViewing(f)}
                  onContextMenu={(e) => { if (viewable) openFileMenu(e, () => setViewing(f), () => { location.href = API.portalUploadFolderFileUrl(token, current.id, f, viewPassword, uploadPw, true); }); }}
                  style={{ borderRadius: 'var(--r-md)', overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface)', cursor: viewable ? 'pointer' : 'default' }}>
                  <div style={{ aspectRatio: '1/1', background: 'var(--surface-hi)', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
                    {viewable && <HoverDownload onClick={() => { location.href = API.portalUploadFolderFileUrl(token, current.id, f, viewPassword, uploadPw, true); }}/>}
                    {f.kind === 'image' && viewable && !noPreview(f)
                      ? <img src={API.portalUploadFolderThumbUrl(token, current.id, f, viewPassword, uploadPw)} alt={f.name} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }}/>
                      : <FileIcon kind={f.kind} size={30} tint={f.hue}/>}
                  </div>
                  <div style={{ padding: '8px 10px', fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
      {pwPromptModal}
      {viewing && (
        <MediaViewer items={openFiles.filter((f) => typeof f.id === 'number').map(forViewer)} startIndex={Math.max(0, openFiles.filter((f) => typeof f.id === 'number').findIndex((x) => x.id === viewing.id))}
          srcFor={(f) => (specialKind(f.name) ? API.portalUploadFolderThumbUrl(token, current.id, f, viewPassword, uploadPw) : API.portalUploadFolderFileUrl(token, current.id, f, viewPassword, uploadPw))}
          downloadFor={(f) => API.portalUploadFolderFileUrl(token, current.id, f, viewPassword, uploadPw, true)}
          info={false} onClose={() => setViewing(null)}/>
      )}
    </div>
  );
}

export function PublicPortalPage({ token }) {
  const [data, setData] = useState(undefined);
  const [needPw, setNeedPw] = useState(false);
  const [pw, setPw] = useState('');
  const [pwInput, setPwInput] = useState('');
  const [viewing, setViewing] = useState(null);
  useEffect(() => { applyAccent('violet'); }, []);
  const load = (p) => {
    API.publicPortal(token, p).then((d) => {
      if (d.requires_password) { setNeedPw(true); setData(null); return; }
      setNeedPw(false); setPubLang(d.lang); setData(d); if (p !== undefined) setPw(p);
    }).catch((e) => { if (e.status === 401) { setNeedPw(true); setData(null); } else setData(null); });
  };
  // Mail link: /portal/<token>#k=mk.… opens without typing the password (key stays out of server logs as a #hash).
  useEffect(() => {
    const k = (location.hash.match(/k=(mk\.[0-9]+\.[a-f0-9]+)/) || [])[1];
    if (k) { history.replaceState(null, '', location.pathname); load(k); } else load();
  }, [token]);
  const [mailState, setMailState] = useState(null); // null | 'busy' | 'sent:<masked>'
  const askMailLink = async () => {
    setMailState('busy');
    try { const d = await API.portalMailLink(token); setMailState('sent:' + d.to); }
    catch (e) { toast(e.message, 'error'); setMailState(null); }
  };

  if (data === undefined && !needPw) return <CenteredLoader/>;
  if (needPw) {
    return (
      <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
        <Glass style={{ width: '100%', maxWidth: 380, borderRadius: 'var(--r-xl)', padding: 32, textAlign: 'center' }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 16 }}><BrandMark size={15}/></div>
          <div style={{ width: 56, height: 56, borderRadius: 'var(--r-lg)', background: 'var(--accent-grad)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 18px' }}>{Ic.lock(24)}</div>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, margin: 0 }}>{tr('Kundenportal')}</h1>
          <p style={{ fontSize: 13, color: 'var(--fg-3)', marginTop: 8 }}>{tr('Bitte Passwort eingeben.')}</p>
          <form onSubmit={(e) => { e.preventDefault(); load(pwInput); }} style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <input type="password" autoFocus value={pwInput} onChange={(e) => setPwInput(e.target.value)} aria-label={tr('Passwort')} placeholder={tr('Passwort')} style={{ height: 44, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 14, color: 'var(--fg)', textAlign: 'center' }}/>
            <Btn variant="primary" size="lg" full type="submit" disabled={!pwInput}>{tr('Öffnen')}</Btn>
          </form>
          {mailState && mailState.startsWith('sent:')
            ? <p style={{ fontSize: 13, color: 'var(--fg-2)', marginTop: 14 }}>Link ist unterwegs an {mailState.slice(5)}. Er gilt 24 Stunden.</p>
            : <Btn variant="ghost" size="md" full disabled={mailState === 'busy'} icon={Ic.mail(14)} onClick={askMailLink} style={{ marginTop: 8 }}>{tr('Zugangslink per Mail statt Passwort')}</Btn>}
        </Glass>
      </div>
    );
  }
  if (data === null) return <CenteredMessage title={tr('Nicht verfügbar')} desc="Dieses Portal existiert nicht."/>;

  const files = data.files || [];
  const docs = data.documents || [];
  const sigs = data.signatures || [];
  const ups = data.uploads || [];
  const plans = data.content_plans || [];
  const base = (typeof window !== 'undefined' && window.NYZA_BASE) || '';
  const ext = (kind, token) => location.origin + base + '/' + kind + '/' + token;
  return (
    <div style={{ height: '100%', overflow: 'auto', position: 'relative', zIndex: 1 }}>
      <ShareHeader owner={data.owner} brand={data.brand}/>
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: '24px 28px 70px' }}>
        <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 40, fontWeight: 600, letterSpacing: -1.2, margin: 0 }}>{data.name}</h1>
        {data.intro && <p style={{ fontSize: 14.5, color: 'var(--fg-2)', marginTop: 12, lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{data.intro}</p>}

        {docs.length > 0 && (
          <div style={{ marginTop: 28 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 12 }}>{tr('Rechnungen & Angebote')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, ...(docs.length > 6 ? { maxHeight: 440, overflowY: 'auto', paddingRight: 4 } : {}) }}>
              {docs.map((d) => {
                const st = DOC_STATUS[d.payment_status] || DOC_STATUS.open;
                return (
                  <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)', flexWrap: 'wrap' }}>
                    <span style={{ color: 'var(--accent)' }}>{Ic.filePdf(16)}</span>
                    <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 540 }}>{d.type === 'offer' ? 'Angebot ' : tr('Rechnung ')}{d.number}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--fg-3)' }}>{new Date(String(d.doc_date)).toLocaleDateString(LOCALE())} · {Number(d.gross).toLocaleString(LOCALE(), { style: 'currency', currency: 'EUR' })}</div>
                    </div>
                    <span style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: 0.4, padding: '3px 8px', borderRadius: 999, background: 'color-mix(in oklab, ' + st.color + ' 18%, transparent)', color: st.color, textTransform: 'uppercase', flexShrink: 0 }}>{tr(st.label)}</span>
                    <Btn variant="glass" size="sm" icon={Ic.eye(13)} onClick={() => window.open(API.portalDocUrl(token, d.id, pw, false), '_blank', 'noopener')}>{tr('Ansehen')}</Btn>
                    <Btn variant="glass" size="sm" icon={Ic.download(13)} onClick={() => { location.href = API.portalDocUrl(token, d.id, pw, true); }}>PDF</Btn>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {plans.length > 0 && (
          <div style={{ marginTop: 28 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 12 }}>{tr('Content-Plan')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 8 }}>
              {plans.map((m) => (
                <button key={m.token} type="button" onClick={() => { location.href = ext('cp', m.token); }} className="nyza-listrow"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid ' + (m.pending ? 'var(--accent)' : 'var(--border)'), cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit', color: 'var(--fg)' }}>
                  <span style={{ color: 'var(--accent)' }}>{Ic.calendar(16)}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 560 }}>{new Date(m.year, m.month - 1, 1).toLocaleDateString(LOCALE(), { month: 'long', year: 'numeric' })}</div>
                    <div style={{ fontSize: 11.5, color: m.pending ? 'var(--accent)' : 'var(--fg-3)' }}>{m.pending ? m.pending + ' ' + tr(m.pending === 1 ? 'wartet auf deine Freigabe' : 'warten auf deine Freigabe') : tr('Alles beantwortet')}</div>
                  </div>
                  <span style={{ color: 'var(--fg-3)' }}>{Ic.chevronR(14)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {sigs.length > 0 && (
          <div style={{ marginTop: 28 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 12 }}>{tr('Zu unterschreiben')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {sigs.map((s) => (
                <div key={s.token} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--accent)' }}>{Ic.check(16)}</span>
                  <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.title}</div></div>
                  {s.status === 'signed'
                    ? <span style={{ fontSize: 11.5, fontWeight: 700, color: '#22c55e' }}>{tr('✓ Unterschrieben')}</span>
                    : <Btn variant="primary" size="sm" icon={Ic.check(13)} onClick={() => { location.href = ext('sign', s.token); }}>{tr('Unterschreiben')}</Btn>}
                </div>
              ))}
            </div>
          </div>
        )}

        {ups.length > 0 && (
          <div style={{ marginTop: 28 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 12 }}>{tr('Dateien hochladen')}</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
              {ups.map((u) => (
                <div key={u.token} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 16px', borderRadius: 'var(--r-md)', background: 'var(--surface)', border: '1px solid var(--border)' }}>
                  <span style={{ color: 'var(--accent)' }}>{Ic.upload(16)}</span>
                  <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontSize: 14, fontWeight: 540, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{u.title}</div></div>
                  <Btn variant="primary" size="sm" icon={Ic.upload(13)} onClick={() => { location.href = ext('u', u.token); }}>{tr('Hochladen')}</Btn>
                </div>
              ))}
            </div>
          </div>
        )}

        {files.length > 0 && (
          <div style={{ marginTop: 32 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, gap: 12, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Dateien · {files.length}</div>
              <Btn variant="primary" size="md" icon={Ic.download(16)} onClick={() => { location.href = API.portalZipUrl(token, pw); }}>{tr('Alle herunterladen')}</Btn>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12 }}>
              {files.map((f) => (
                <div key={f.id} className="share-tile" onClick={() => setViewing(f)} onContextMenu={(e) => openFileMenu(e, () => setViewing(f), () => { location.href = API.portalFileUrl(token, f, pw, true); })} style={{ cursor: 'pointer', borderRadius: 'var(--r-md)', overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--surface)' }}>
                  <div style={{ aspectRatio: '1/1', background: 'var(--surface-hi)', display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
                    <HoverDownload onClick={() => { location.href = API.portalFileUrl(token, f, pw, true); }}/>
                    {f.kind === 'image' && !noPreview(f) ? <img src={API.portalThumbUrl(token, f, pw)} alt={f.name} loading="lazy" style={{ width: '100%', height: '100%', objectFit: 'cover' }}/> : <FileIcon kind={f.kind} size={30} tint={f.hue}/>}
                  </div>
                  <div style={{ padding: '8px 10px', fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.name}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {data.upload_enabled && (
          <div style={{ marginTop: 28 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 12 }}>{tr('Eigene Dateien hochladen')}</div>
            <PortalUploadPanel token={token} portalName={data.name} viewPassword={pw} requiresUploadPassword={data.requires_upload_password} homeFolderId={data.home_folder_id}/>
          </div>
        )}

        {files.length === 0 && docs.length === 0 && sigs.length === 0 && ups.length === 0 && !data.upload_enabled && (
          <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--fg-3)' }}>{tr('Noch keine Inhalte freigegeben.')}</div>
        )}
      </div>
      {viewing && (() => {
        const items = files.map(forViewer); // every file opens: text as text, others as a card with the download
        return <MediaViewer items={items} startIndex={Math.max(0, items.findIndex((x) => x.id === viewing.id))}
          srcFor={(f) => (specialKind(f.name) ? API.portalThumbUrl(token, f, pw) : API.portalFileUrl(token, f, pw))} downloadFor={(f) => API.portalFileUrl(token, f, pw, true)}
          info={false} onClose={() => setViewing(null)}/>;
      })()}
      <ShareFooter/>
    </div>
  );
}

// ───── Set a password from a mailed link (Passwort vergessen / Einladung) ─────
export function ResetPasswordPage({ token }) {
  const [info, setInfo] = useState(null); // {email, name, purpose} | {error}
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => { API.resetInfo(token).then(setInfo).catch((e) => setInfo({ error: e.message })); }, [token]);
  const submit = async (e) => {
    e.preventDefault();
    if (pw.length < 10) { toast('Mindestens 10 Zeichen', 'error'); return; }
    if (pw !== pw2) { toast('Die Passwörter stimmen nicht überein', 'error'); return; }
    setBusy(true);
    try { await API.resetPassword(token, pw); setDone(true); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  };
  const fld = { height: 46, padding: '0 14px', borderRadius: 'var(--r-sm)', background: 'var(--surface-hi)', border: '1px solid var(--border)', outline: 'none', fontSize: 15, color: 'var(--fg)', fontFamily: 'inherit' };
  const home = (BASE || '') + '/';
  return (
    <div style={{ minHeight: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, position: 'relative', zIndex: 1 }}>
      <Glass style={{ width: '100%', maxWidth: 420, borderRadius: 'var(--r-xl)', padding: 34 }}>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 22 }}><BrandMark size={18}/></div>
        {!info ? <div style={{ textAlign: 'center', color: 'var(--fg-3)' }}>{Ic.loader(22)}</div>
          : info.error ? (<>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, margin: 0, textAlign: 'center' }}>Link nicht mehr gültig</h1>
            <p style={{ fontSize: 13.5, color: 'var(--fg-3)', textAlign: 'center', marginTop: 10 }}>{info.error} Fordere auf der Anmeldeseite unter „Passwort vergessen?“ einen neuen an.</p>
            <a href={home} style={{ textDecoration: 'none' }}><Btn variant="primary" size="lg" full style={{ marginTop: 18 }}>Zur Anmeldung</Btn></a>
          </>)
          : done ? (<>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 22, fontWeight: 600, margin: 0, textAlign: 'center' }}>Passwort gespeichert ✓</h1>
            <p style={{ fontSize: 13.5, color: 'var(--fg-3)', textAlign: 'center', marginTop: 10 }}>Du kannst dich jetzt mit {info.email} anmelden.</p>
            <a href={home} style={{ textDecoration: 'none' }}><Btn variant="primary" size="lg" full style={{ marginTop: 18 }}>Zur Anmeldung</Btn></a>
          </>)
          : (<>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, margin: 0, textAlign: 'center' }}>{info.purpose === 'invite' ? 'Willkommen' + (info.name ? ', ' + info.name : '') : 'Neues Passwort'}</h1>
            <p style={{ fontSize: 13.5, color: 'var(--fg-3)', textAlign: 'center', marginTop: 8 }}>{info.purpose === 'invite' ? 'Leg dein Passwort für ' : 'Neues Passwort für '}<b style={{ color: 'var(--fg-2)' }}>{info.email}</b>{info.purpose === 'invite' ? ' fest.' : ''}</p>
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 20 }}>
              <input type="email" value={info.email} autoComplete="username" readOnly hidden/>
              <input type="password" autoFocus autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Neues Passwort (min. 10 Zeichen)" aria-label="Neues Passwort" style={fld}/>
              <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} placeholder="Passwort wiederholen" aria-label="Passwort wiederholen" style={fld}/>
              <Btn variant="primary" size="lg" full type="submit" disabled={busy || !pw || !pw2} icon={busy ? Ic.loader(16) : Ic.check(16)}>Passwort speichern</Btn>
            </form>
          </>)}
      </Glass>
    </div>
  );
}

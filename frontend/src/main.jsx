// Vite entry. Mounts <Root/> into #root and switches between authenticated app
// and public pages (/s/:token, /u/:token) based on URL.

import React, { useState, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import './nyza.css';

import { API, BASE, getToken, setToken } from './api.js';
import { NyzaAmbient, applyAccent } from './system.jsx';
import { AuthScreen, Dashboard } from './app.jsx';
import { PublicSharePage, PublicUploadPage, PublicSignPage, PublicFormPage, PublicPortalPage, ResetPasswordPage, CenteredLoader, CenteredMessage } from './pubpages.jsx';
import { PublicContentPlanPage } from './contentplan.jsx';
import { ToastHost } from './toast.jsx';
import { ConfirmHost, ContextMenuHost } from './overlays.jsx';

// Strip the deployment base path (injected by PHP as window.NYZA_BASE) before
// matching client-side routes. Without this the regex below wouldn't match
// when the app is mounted at /cloud/.
function getRoute() {
  let path = location.pathname;
  if (BASE && path.startsWith(BASE)) path = path.slice(BASE.length);
  if (!path.startsWith('/')) path = '/' + path;

  let m = path.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-share', token: m[1] };
  m = path.match(/^\/u\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-upload', token: m[1] };
  m = path.match(/^\/sign\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-sign', token: m[1] };
  m = path.match(/^\/f\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-form', token: m[1] };
  m = path.match(/^\/portal\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-portal', token: m[1] };
  m = path.match(/^\/reset\/([a-f0-9]{64})\/?$/);
  if (m) return { kind: 'reset', token: m[1] };
  m = path.match(/^\/cp\/([A-Za-z0-9_-]+)\/?$/);
  if (m) return { kind: 'public-contentplan', token: m[1] };
  return { kind: 'app' };
}

// iOS Safari ignores user-scalable=no while browsing (it only honours it once
// the app is installed to the home screen), so pinch-zoom of the page chrome is
// blocked here instead. The media viewer zooms images through its own touch
// handling and is unaffected — these events are Safari's page zoom.
if (typeof document !== 'undefined') {
  for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
  }
}

// A dynamic import whose chunk no longer exists (the tab predates an update)
// → reload once into the current version instead of failing silently.
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (e) => {
    let again = false;
    try { again = sessionStorage.getItem('nyza.chunkReload') === '1'; sessionStorage.setItem('nyza.chunkReload', '1'); } catch {}
    if (!again) { e.preventDefault(); location.reload(); }
  });
}

function Root() {
  // 'system' follows the device and switches live with it (e.g. dark in the evening); 'dark'/'light' stay fixed.
  const [themeMode, setThemeMode] = useState(() => { const s = localStorage.getItem('nyza.theme'); return s === 'dark' || s === 'light' ? s : 'system'; });
  const [sysDark, setSysDark] = useState(() => !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const on = (e) => setSysDark(e.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const theme = themeMode === 'system' ? (sysDark ? 'dark' : 'light') : themeMode;
  const [user, setUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [offline, setOffline] = useState(false);
  const [route, setRoute] = useState(getRoute());

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('nyza.theme', themeMode);
  }, [theme, themeMode]);

  useEffect(() => {
    const onPop = () => setRoute(getRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Only the server saying this sign-in is gone (401, or the account deleted: 404) signs out. No connection
  // (offline, server down) keeps it and tries again, so the home-screen app and the Mac app stay signed in.
  useEffect(() => {
    if (route.kind !== 'app') { setAuthChecked(true); return; }
    if (!getToken()) { setAuthChecked(true); return; }
    let live = true, busy = false, timer;
    const check = () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      API.me()
        .then((d) => { if (live) { setUser(d.user); setOffline(false); } })
        .catch((e) => {
          if (!live) return;
          if (e.status === 401 || e.status === 404) { setToken(null); setOffline(false); return; }
          setOffline(true);
          timer = setTimeout(check, 5000);
        })
        .finally(() => { busy = false; if (live) setAuthChecked(true); });
    };
    check();
    window.addEventListener('online', check);
    return () => { live = false; clearTimeout(timer); window.removeEventListener('online', check); };
  }, [route.kind]);

  // Apply the owner's accent preset once we know the user.
  useEffect(() => { if (user?.accent) applyAccent(user.accent); }, [user?.accent]);

  // Menus call it without a mode (flip to the other fixed design); settings pass 'system', 'dark' or 'light'.
  const toggleTheme = useCallback((m) => setThemeMode(typeof m === 'string' ? m : theme === 'dark' ? 'light' : 'dark'), [theme]);

  if (!authChecked) return <><NyzaAmbient/><CenteredLoader/></>;

  if (route.kind === 'public-contentplan') {
    return <><NyzaAmbient/><PublicContentPlanPage token={route.token}/><ToastHost/><ConfirmHost/></>;
  }
  if (route.kind === 'reset') {
    return <><NyzaAmbient/><ResetPasswordPage token={route.token}/><ToastHost/></>;
  }
  if (route.kind === 'public-share') {
    return <><NyzaAmbient/><PublicSharePage token={route.token}/><ToastHost/><ContextMenuHost/></>;
  }
  if (route.kind === 'public-upload') {
    return <><NyzaAmbient/><PublicUploadPage token={route.token}/><ToastHost/></>;
  }
  if (route.kind === 'public-sign') {
    return <><NyzaAmbient/><PublicSignPage token={route.token}/><ToastHost/></>;
  }
  if (route.kind === 'public-form') {
    return <><NyzaAmbient/><PublicFormPage token={route.token}/><ToastHost/></>;
  }
  if (route.kind === 'public-portal') {
    return <><NyzaAmbient/><PublicPortalPage token={route.token}/><ToastHost/><ContextMenuHost/></>;
  }

  if (!user && offline) {
    return <><NyzaAmbient/><CenteredMessage title="Keine Verbindung" desc="Du bleibst angemeldet. Sobald die Cloud wieder erreichbar ist, geht es hier von selbst weiter."/></>;
  }
  if (!user) {
    return <><NyzaAmbient/><AuthScreen onAuth={(u) => setUser(u)}/><ToastHost/></>;
  }

  return (
    <>
      <NyzaAmbient/>
      <Dashboard user={user} onUserChange={setUser} theme={theme} themeMode={themeMode} onTheme={toggleTheme} basePath={BASE}/>
      <ToastHost/>
      <ConfirmHost/>
      <ContextMenuHost/>
    </>
  );
}

createRoot(document.getElementById('root')).render(<Root/>);

// Homescreen apps (iOS especially) resume from memory instead of restarting, so
// an old bundle can keep running for days against an updated server. Whenever
// the app comes back to the foreground, compare our bundle with the one the
// server now serves and reload once if it changed. Not while a dialog is open
// (unsaved input) — then the next return to the app catches it.
const myBundle = ([...document.scripts].map((s) => s.src).find((s) => /\/app-[\w-]+\.js/.test(s)) || '').split('/').pop();
let updChecking = false;
async function checkForUpdate() {
  if (!myBundle || updChecking || document.querySelector('.nyza-modal-backdrop, [data-editing]')) return;
  updChecking = true;
  try {
    const html = await (await fetch((BASE || '') + '/', { cache: 'no-store', credentials: 'same-origin' })).text();
    const live = (html.match(/app-[\w-]+\.js/) || [])[0];
    if (live && live !== myBundle) location.reload();
  } catch {} finally { updChecking = false; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) checkForUpdate(); });
setInterval(() => { if (document.visibilityState === 'visible') checkForUpdate(); }, 10 * 60 * 1000);

// PWA: register the service worker (served by PHP at <base>/sw.js with the
// right Service-Worker-Allowed scope so it controls the whole app).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    const root = (BASE || '') + '/';
    navigator.serviceWorker.register((BASE || '') + '/sw.js', { scope: root }).catch(() => {});
  });
}

/* Adam HQ – gränssnitt. Bygger på HQCore (logik), Store (lagring) och Auth (lås). */
(function () {
  'use strict';
  const C = window.HQCore, Store = window.Store, Auth = window.Auth;
  const { esc, uid, pad, ymd, parse, addDays, monday, kr, fmtH, WD, safeUrl, isYmd } = C;
  const $ = (s) => document.querySelector(s);
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* */ } }
  };
  const KP = Store.mock ? 'hq-mock-' : 'hq-'; // testläget delar aldrig cache med riktiga data
  const CACHE = KP + 'state-cache-v1', DIRTY = KP + 'state-dirty', BASE = KP + 'state-base', BASEDOC = KP + 'state-basedoc', CONFLICT = KP + 'state-conflict-', UIK = 'hq-ui-v1', THEME = 'hq-theme';
  const canon = C.canon;

  /* ---------- tillstånd ---------- */
  let S = null, loaded = false;
  const CAR = { meta: null, jobs: [], emps: [], reps: [], ready: false, err: '' };
  const TT = { latest: null, daily: [], status: null, err: '', loading: false };
  const CVS = { list: [], ready: false, err: '' }; // cv/<id>-dokument (CV-versioner)
  const todayStr = () => ymd(new Date());
  const ui = Object.assign({
    tab: 'hem', hemSeg: 'idag', day: todayStr(), week: ymd(monday(new Date())),
    keSeg: 'oversikt', keSub: '', month: todayStr().slice(0, 7), cprio: '', ccat: '', cyear: String(new Date().getFullYear()),
    halsaSeg: 'bocker', book: null, malSeg: 'paminnelser', ttSort: 'views'
  }, (() => { try { const u = JSON.parse(ls.get(UIK) || '{}'); return { hemSeg: u.hemSeg, keSeg: u.keSeg, halsaSeg: u.halsaSeg, malSeg: u.malSeg, ttSort: u.ttSort }; } catch (e) { return {}; } })());
  Object.keys(ui).forEach((k) => { if (ui[k] === undefined) delete ui[k]; });
  ui.hemSeg = ui.hemSeg || 'idag'; ui.keSeg = ui.keSeg || 'oversikt'; ui.halsaSeg = ui.halsaSeg || 'bocker'; ui.malSeg = ui.malSeg || 'paminnelser'; ui.ttSort = ui.ttSort || 'views';
  const saveUi = () => ls.set(UIK, JSON.stringify({ hemSeg: ui.hemSeg, keSeg: ui.keSeg, halsaSeg: ui.halsaSeg, malSeg: ui.malSeg, ttSort: ui.ttSort }));

  /* ---------- tema ---------- */
  function applyTheme() { const t = ls.get(THEME); if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); else document.documentElement.removeAttribute('data-theme'); }
  applyTheme();

  /* ---------- sparstatus ---------- */
  let statusKind = '';
  function setStatus(k) {
    statusKind = k;
    const el = $('#status'); if (!el) return;
    el.className = 'status s-' + k;
    el.textContent = { saved: 'Sparat', saving: 'Sparar…', error: 'Kunde inte spara – försöker igen', offline: 'Offline – visar sparad kopia', loading: 'Hämtar…', syncing: 'Synkar…' }[k] || '';
  }

  /* =========================================================
     SYNK AV state
     – base/baseDoc = fjärrversionen som S bygger på (updated_at + innehåll)
     – skrivning är villkorad på base; konflikt → läs om, tre-vägs-sammanslagning, försök igen
     – inget skrivs förrän en läsning från servern har lyckats under den här sessionen
     ========================================================= */
  let base = null, baseDoc = null, rowExists = false, remoteOk = false;
  let timer = null, writing = false, again = false, editSeq = 0, retryDelay = 2000, retryTimer = null, pendingSnap = '';
  let readTimer = null, readDelay = 3000, syncP = null;
  const isDirty = () => ls.get(DIRTY) === '1';
  function cacheLocal() { try { localStorage.setItem(CACHE, JSON.stringify(S)); } catch (e) { /* */ } }
  function setBase(updatedAt, doc) {
    base = updatedAt || null; baseDoc = doc ? JSON.parse(JSON.stringify(doc)) : null; rowExists = !!updatedAt;
    ls.set(BASE, base || '');
    try { localStorage.setItem(BASEDOC, JSON.stringify(baseDoc)); } catch (e) { /* */ }
  }
  /* sparar en lokal kopia vid konflikt, högst de tre senaste */
  function keepConflictCopy(obj) {
    ls.set(CONFLICT + Date.now(), JSON.stringify(obj));
    try {
      const keys = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf(CONFLICT) === 0) keys.push(k); }
      keys.sort().slice(0, Math.max(0, keys.length - 3)).forEach((k) => localStorage.removeItem(k));
    } catch (e) { /* */ }
  }
  function clearConflictCopies() {
    try { const keys = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && (k.indexOf('hq-state-conflict-') === 0 || k.indexOf('hq-mock-state-conflict-') === 0)) keys.push(k); } keys.forEach((k) => localStorage.removeItem(k)); } catch (e) { /* */ }
  }
  function useState(obj) { S = C.normalize(obj); C.setState(S); }
  function save() {
    if (!loaded) return;
    editSeq++;
    cacheLocal(); ls.set(DIRTY, '1');
    setStatus(remoteOk ? 'saving' : 'offline');
    clearTimeout(timer);
    timer = setTimeout(flush, 600);
  }
  /* för in fjärrversion i S. Med osparade lokala ändringar slås de ihop. */
  function absorbRemote(remote) {
    if (!remote) return;
    if (remote.updated_at && remote.updated_at === base) return; // redan vår bas
    if (!isDirty() && !writing) {
      useState(remote.data); setBase(remote.updated_at, remote.data); cacheLocal();
      return 'replaced';
    }
    const local = JSON.parse(JSON.stringify(S));
    if (canon(remote.data) !== canon(local)) {
      if (baseDoc == null || canon(remote.data) !== canon(baseDoc)) keepConflictCopy(local);
      useState(C.merge3(baseDoc, local, remote.data));
    }
    setBase(remote.updated_at, remote.data); cacheLocal(); ls.set(DIRTY, '1');
    return 'merged';
  }
  async function flush() {
    clearTimeout(timer);
    if (!loaded || !S) return;
    if (!remoteOk) { setStatus('offline'); return; } // aldrig skriva blint utan en lyckad läsning
    if (writing) { again = true; return; }
    if (!isDirty()) { setStatus('saved'); return; }
    writing = true; clearTimeout(retryTimer);
    const seq = editSeq, snapObj = JSON.parse(JSON.stringify(S));
    pendingSnap = canon(snapObj);
    let conflicts = 0;
    try {
      for (;;) {
        try {
          const r = await Store.set('state', snapObj, rowExists ? base : null);
          setBase(r.updated_at, snapObj);
          if (seq === editSeq) { ls.set(DIRTY, '0'); setStatus('saved'); } else setStatus('saving');
          retryDelay = 2000;
          break;
        } catch (e) {
          if (e.code !== 'conflict' || ++conflicts > 4) throw e;
          // någon annan har skrivit: läs om, slå ihop och försök igen
          const remote = await Store.getDoc('state');
          if (!remote) { rowExists = false; base = null; continue; }
          const local = JSON.parse(JSON.stringify(S));
          keepConflictCopy(local);
          useState(C.merge3(baseDoc, local, remote.data));
          setBase(remote.updated_at, remote.data); cacheLocal();
          Object.keys(snapObj).forEach((k) => delete snapObj[k]); Object.assign(snapObj, JSON.parse(JSON.stringify(S)));
          pendingSnap = canon(snapObj);
          render();
        }
      }
    } catch (e) {
      console.warn('Kunde inte spara', e);
      setStatus('error');
      retryTimer = setTimeout(flush, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    } finally {
      writing = false; pendingSnap = '';
      if (again) { again = false; flush(); }
    }
  }
  /* läser state från servern; vid fel: visa cache, försök igen med backoff */
  async function readRemoteState() {
    let remote;
    try { remote = await Store.getDoc('state'); }
    catch (e) {
      console.warn(e); window.__hqErr = (e && (e.code ? e.code + ': ' : '') + (e.message || String(e))) || '';
      setStatus('offline');
      clearTimeout(readTimer);
      readTimer = setTimeout(() => { resync(); }, readDelay);
      readDelay = Math.min(readDelay * 2, 60000);
      return { ok: false };
    }
    readDelay = 3000; clearTimeout(readTimer);
    remoteOk = true;
    return { ok: true, remote };
  }
  async function loadState() {
    let cached = null;
    try { const raw = localStorage.getItem(CACHE); if (raw) cached = JSON.parse(raw); } catch (e) { cached = null; }
    base = ls.get(BASE) || null; rowExists = !!base;
    try { baseDoc = JSON.parse(localStorage.getItem(BASEDOC) || 'null'); } catch (e) { baseDoc = null; }
    if (cached) useState(cached);
    const rr = await readRemoteState();
    if (!rr.ok) { if (S) { loaded = true; return 'ok'; } return 'error'; }
    const remote = rr.remote;
    if (remote) {
      if (!cached) { useState(remote.data); setBase(remote.updated_at, remote.data); ls.set(DIRTY, '0'); cacheLocal(); }
      else if (isDirty() && remote.updated_at === base) { /* lokala ändringar ovanpå senaste versionen */ }
      else absorbRemote(remote);
      loaded = true;
      if (isDirty()) { setStatus('saving'); flush(); } else setStatus('saved');
      return 'ok';
    }
    // ingen rad på servern
    rowExists = false; base = null;
    if (cached) { loaded = true; ls.set(DIRTY, '1'); flush(); return 'ok'; }
    return 'empty';
  }
  /* läs om state + karriär (upplåsning, synlig igen, återanslutning, online) */
  function resync() {
    if (!S || !loaded) return Promise.resolve();
    if (syncP) return syncP;
    setStatus('syncing');
    syncP = (async () => {
      const rr = await readRemoteState();
      if (rr.ok) {
        if (rr.remote) { if (absorbRemote(rr.remote)) render(); }
        else { rowExists = false; base = null; }
        await Promise.all([loadCareer(), loadCVs()]);
        render();
        if (isDirty()) flush(); else setStatus('saved');
      }
    })().finally(() => { syncP = null; });
    return syncP;
  }
  /* ändringar väntar tills en pågående omläsning är klar */
  const whenSynced = (fn) => { if (syncP) { setStatus('syncing'); syncP.then(fn); } else fn(); };
  window.addEventListener('online', () => { resync(); });

  /* ---------- karriär och TikTok från docs ---------- */
  const lastSeg = (p) => p.slice(p.lastIndexOf('/') + 1);
  function sortReps() { CAR.reps.sort((a, b) => ((b.date || '') + (b.runAt || '') > (a.date || '') + (a.runAt || '') ? 1 : -1)); }
  async function loadCareer() {
    try {
      const rows = await Store.list('career');
      CAR.meta = null; CAR.jobs = []; CAR.emps = []; CAR.reps = [];
      rows.forEach((r) => applyCareerDoc(r.path, r.data, true));
      sortReps();
      CAR.ready = true; CAR.err = '';
    } catch (e) { console.warn(e); CAR.err = 'Karriärdata kunde inte läsas. Försök igen senare.'; }
  }
  /* ---------- CV-dokument (cv/<id>) ---------- */
  async function loadCVs() {
    try {
      const rows = await Store.list('cv/');
      CVS.list = rows.filter((r) => r.data && typeof r.data === 'object').map((r) => Object.assign({}, r.data, { _id: lastSeg(r.path), _updated: r.updated_at }));
      CVS.list.sort((a, b) => ((a.label || a._id) < (b.label || b._id) ? -1 : 1));
      CVS.ready = true; CVS.err = '';
    } catch (e) { console.warn(e); CVS.err = 'CV:n kunde inte läsas just nu.'; }
  }
  function applyCvDoc(path, data) {
    const id = lastSeg(path), i = CVS.list.findIndex((c) => c._id === id);
    if (data == null || typeof data !== 'object') { if (i >= 0) CVS.list.splice(i, 1); return; }
    const o = Object.assign({}, data, { _id: id });
    if (i >= 0) CVS.list[i] = o; else CVS.list.push(o);
  }
  const cvById = (id) => CVS.list.filter((c) => c._id === id)[0] || null;
  /* vilket CV hör till jobbet: cvId i första hand, annars närmaste match på cvVersion-texten */
  function cvForJob(j) {
    if (j.cvId) return { id: String(j.cvId), guessed: false };
    const t = String(j.cvVersion || '').toLowerCase();
    if (!t) return null;
    let id = null;
    if (/bank|finans|försäkr|forsakr/.test(t)) id = 'sv_bank';
    else if (/affär|affar|inköp|inkop|försälj|forsalj|sälj/.test(t)) id = 'sv_affar';
    else if (/admin|analys|offentlig/.test(t)) id = 'sv_admin';
    else if (/^en\b|english|engelsk/.test(t)) id = 'en_master';
    else if (/^sv\b|svensk|grund|master/.test(t)) id = 'sv_master';
    return id ? { id, guessed: true } : null;
  }
  const cvLabel = (c, id) => (c && (c.label || c.docTitle)) || id;
  /* CV som läsbart dokument */
  function cvDocHtml(c) {
    const arr = (x) => (Array.isArray(x) ? x : []);
    let h = '<article class="cvdoc" lang="' + (/^en/.test(c._id || '') ? 'en' : 'sv') + '">';
    h += '<h1 class="cv-name">' + esc(c.name || '') + '</h1>';
    if (arr(c.contact).length) h += '<p class="cv-contact">' + arr(c.contact).map(esc).join(' · ') + '</p>';
    arr(c.sections).forEach((s) => {
      if (!s || typeof s !== 'object') return;
      h += '<section class="cv-sec"><h2>' + esc(s.heading || '') + '</h2>';
      if (s.text) h += '<p class="cv-text">' + esc(s.text) + '</p>';
      arr(s.entries).forEach((e) => {
        if (!e || typeof e !== 'object') return;
        h += '<div class="cv-entry"><div class="cv-eh"><span><b>' + esc(e.title || '') + '</b>' + (e.org ? ', ' + esc(e.org) : '') + '</span>' + (e.dates ? '<span class="cv-dates">' + esc(e.dates) + '</span>' : '') + '</div>';
        if (e.note) h += '<p class="cv-note">' + esc(e.note) + '</p>';
        arr(e.text).forEach((t) => { h += '<p class="cv-text">' + esc(t) + '</p>'; });
        if (arr(e.bullets).length) h += '<ul class="cv-bullets">' + arr(e.bullets).map((b) => '<li>' + esc(b) + '</li>').join('') + '</ul>';
        h += '</div>';
      });
      arr(s.lines).forEach((l) => { if (Array.isArray(l)) h += '<p class="cv-line"><b>' + esc(l[0]) + ':</b> ' + esc(l[1]) + '</p>'; });
      if (s.footer) h += '<p class="cv-note">' + esc(s.footer) + '</p>';
      h += '</section>';
    });
    return h + '</article>';
  }
  /* samma innehåll som ren text (för att klistra in i formulär) */
  function cvPlainText(c) {
    const arr = (x) => (Array.isArray(x) ? x : []), out = [];
    out.push(String(c.name || ''));
    if (arr(c.contact).length) out.push(arr(c.contact).join(' · '));
    arr(c.sections).forEach((s) => {
      if (!s) return;
      out.push('', String(s.heading || '').toUpperCase());
      if (s.text) out.push(s.text);
      arr(s.entries).forEach((e) => {
        if (!e) return;
        out.push((e.title || '') + (e.org ? ', ' + e.org : '') + (e.dates ? ' (' + e.dates + ')' : ''));
        if (e.note) out.push(e.note);
        arr(e.text).forEach((t) => out.push(t));
        arr(e.bullets).forEach((b) => out.push('– ' + b));
      });
      arr(s.lines).forEach((l) => { if (Array.isArray(l)) out.push(l[0] + ': ' + l[1]); });
      if (s.footer) out.push(s.footer);
    });
    return out.join('\n');
  }
  function openCv(id, fromJob) {
    const c = cvById(id);
    sheetState = { type: 'cv', id, fromJob: fromJob || null };
    let h = sheetHead(c ? cvLabel(c, id) : 'CV');
    if (!c) h += empty('CV:t "' + esc(id) + '" finns inte i appen än.' + (CVS.err ? ' ' + esc(CVS.err) : ''));
    else {
      const upd = c.updatedAt || c._updated;
      h += '<div class="small muted mb">' + esc(c.docTitle || '') + (upd && isYmd(String(upd)) ? ' · uppdaterat ' + esc(C.dshort(String(upd))) : '') + '</div>';
      h += '<div class="btns cv-actions"><button class="btn" type="button" data-cvcopy="' + esc(id) + '">Kopiera CV-text</button>' + (fromJob ? '<button class="btn ghost" type="button" data-job="' + esc(fromJob) + '">Tillbaka till jobbet</button>' : '') + '</div>';
      h += cvDocHtml(c);
    }
    if ($('#overlay').hidden) showSheet(h, 'CV'); else { $('#sheet').innerHTML = '<div class="grab" aria-hidden="true"></div>' + h; $('#sheet').scrollTop = 0; }
  }
  function openCvList() {
    sheetState = { type: 'cvlist' };
    const used = (id) => liveJobs().filter((j) => { const m = cvForJob(j); return m && m.id === id; }).length;
    let h = sheetHead('Mina CV');
    if (CVS.err && !CVS.list.length) h += empty(esc(CVS.err));
    else if (!CVS.list.length) h += empty('Inga CV sparade i appen än.');
    else h += '<div class="linklist">' + CVS.list.map((c) => {
      const n = used(c._id);
      return '<button class="row" data-cv="' + esc(c._id) + '"><span class="main"><b>' + esc(cvLabel(c, c._id)) + '</b><small>' + esc([c.docTitle, n ? n + (n === 1 ? ' ansökan' : ' ansökningar') : ''].filter(Boolean).join(' · ')) + '</small></span>' + svg('chev', 'chev') + '</button>';
    }).join('') + '</div>';
    showSheet(h, 'Mina CV');
  }
  function copyText(txt, el, okTxt) {
    const fail = () => { el.textContent = 'Kunde inte kopiera. Markera texten i stället.'; };
    try { navigator.clipboard.writeText(txt).then(() => { el.textContent = okTxt; }, fail); } catch (e) { fail(); }
  }

  /* ---------- ansökningspaket: PDF:er, svar och länkar för att söka från mobilen ---------- */
  /* samma som ?v= i index.html; höjs vid varje publicering */
  const APP_VERSION = '20261223b';
  const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
  const PDFLIB_SRI = 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI';
  const PKG = { files: {}, busy: {} }; // färdiga File-objekt per jobb och typ (cv/letter)
  let pdfLibP = null;
  /* pdf-lib laddas först när Adam trycker på en PDF-knapp som måste skapas */
  function loadPdfLib() {
    if (window.PDFLib) return Promise.resolve(window.PDFLib);
    if (pdfLibP) return pdfLibP;
    pdfLibP = new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = PDFLIB_URL; s.integrity = PDFLIB_SRI; s.crossOrigin = 'anonymous'; s.async = true;
      s.onload = () => (window.PDFLib ? res(window.PDFLib) : rej(new Error('PDF-verktyget saknas')));
      s.onerror = () => { pdfLibP = null; s.remove(); rej(new Error('Kunde inte ladda PDF-verktyget')); };
      document.head.appendChild(s);
    });
    return pdfLibP;
  }
  const pkgKey = (j, k) => j._id + '|' + k + '|' + (j.updatedAt || '') + '|' + String(j.letterDraft || '').length;
  const pkgShown = (j) => !!j && !j.submittedAt && (j.status === 'awaiting_approval' || j.status === 'approved');
  /* applyAnswers kan vara [{q,a}], [{question,answer}], [[q,a]] eller {fråga: svar} */
  function pkgAnswers(x) {
    const str = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    let out = [];
    if (Array.isArray(x)) out = x.map((it) => (Array.isArray(it) ? { q: it[0], a: it[1] } : it && typeof it === 'object' ? { q: it.q != null ? it.q : it.question != null ? it.question : it.label, a: it.a != null ? it.a : it.answer != null ? it.answer : it.value } : { q: '', a: it }));
    else if (x && typeof x === 'object') out = Object.keys(x).map((k) => ({ q: k, a: x[k] }));
    return out.map((o) => ({ q: str(o.q).trim(), a: str(o.a).trim() })).filter((o) => o.q || o.a);
  }
  const pkgAllText = (list) => list.map((o) => (o.q ? o.q + '\n' : '') + o.a).join('\n\n');
  const asciiName = (s) => String(s || '').replace(/[åä]/g, 'a').replace(/[ÅÄ]/g, 'A').replace(/ö/g, 'o').replace(/Ö/g, 'O').replace(/é/g, 'e').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  const letterFileName = (j) => 'Adam_Amiri_Personligt_brev' + (asciiName(j.employer) ? '_' + asciiName(j.employer) : '') + '.pdf';
  async function sha256hex(buf) {
    if (!(window.crypto && crypto.subtle)) return '';
    const h = await crypto.subtle.digest('SHA-256', buf);
    return Array.prototype.map.call(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function b64bytes(b64) { const bin = atob(String(b64).replace(/\s+/g, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
  /* sparad PDF i files/*; används bara om den är komplett (sha256 stämmer) */
  async function storedPdf(path) {
    let d = null;
    try { d = await Store.get(path); } catch (e) { return null; }
    if (!d || d.partial || typeof d.b64 !== 'string' || !d.b64) return null;
    try {
      const bytes = b64bytes(d.b64);
      if (d.sha256) { const h = await sha256hex(bytes); if (h && h !== d.sha256) return null; }
      return { bytes, doc: d };
    } catch (e) { return null; }
  }
  /* WinAnsi-tecken som standardtypsnitten klarar; allt annat ersätts */
  const WINANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  function pdfSafe(s) {
    return String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[‐‑‒−]/g, '-').replace(/[   ]/g, ' ').replace(/[​‌‍﻿]/g, '')
      .split('').map((ch) => { const c = ch.charCodeAt(0); return ch === '\n' || (c >= 32 && c <= 126) || (c >= 160 && c <= 255) || WINANSI_EXTRA.indexOf(ch) >= 0 ? ch : '?'; }).join('');
  }
  function wrapLine(text, font, size, maxW) {
    const words = text.split(/ +/), lines = [];
    let cur = '';
    words.forEach((w) => {
      const t = cur ? cur + ' ' + w : w;
      if (font.widthOfTextAtSize(t, size) <= maxW || !cur) cur = t; else { lines.push(cur); cur = w; }
      while (font.widthOfTextAtSize(cur, size) > maxW && cur.length > 1) { // ovanligt långt ord
        let k = cur.length - 1; while (k > 1 && font.widthOfTextAtSize(cur.slice(0, k), size) > maxW) k--;
        lines.push(cur.slice(0, k)); cur = cur.slice(k);
      }
    });
    lines.push(cur);
    return lines;
  }
  /* enkel A4-skrivare: block med typsnitt/storlek, radbrytning och nya sidor vid behov */
  async function pdfFromBlocks(title, blocks) {
    const L = await loadPdfLib();
    const doc = await L.PDFDocument.create();
    doc.setTitle(pdfSafe(title)); doc.setAuthor('Adam Amiri'); doc.setCreator('Adam HQ'); doc.setProducer('Adam HQ');
    const F = { r: await doc.embedFont(L.StandardFonts.TimesRoman), b: await doc.embedFont(L.StandardFonts.TimesRomanBold), i: await doc.embedFont(L.StandardFonts.TimesRomanItalic) };
    const W = 595.28, H = 841.89, M = 64, maxW = W - 2 * M, ink = L.rgb(0.1, 0.1, 0.1), soft = L.rgb(0.35, 0.35, 0.35);
    let page = doc.addPage([W, H]), y = H - M;
    blocks.forEach((bl) => {
      const font = F[bl.f || 'r'], size = bl.s || 11, lh = bl.lh || size * 1.38;
      y -= bl.before || 0;
      String(pdfSafe(bl.t)).split('\n').forEach((para) => {
        const lines = para.trim() ? wrapLine(para, font, size, maxW - (bl.indent || 0)) : [''];
        lines.forEach((ln, li) => {
          if (y - lh < M) { page = doc.addPage([W, H]); y = H - M; }
          y -= lh;
          const pre = bl.bullet && li === 0 ? '• ' : '';
          if (ln || pre) page.drawText(pre + ln, { x: M + (bl.indent || 0) - (pre ? font.widthOfTextAtSize(pre, size) : 0), y, size, font, color: bl.soft ? soft : ink });
        });
      });
      if (bl.rule) { y -= 6; page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: soft }); y -= 4; }
    });
    return await doc.save();
  }
  const SV_MON = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
  const svDate = (d) => d.getDate() + ' ' + SV_MON[d.getMonth()] + ' ' + d.getFullYear();
  function letterBlocks(j) {
    const c = cvById((cvForJob(j) || {}).id) || cvById('sv_master') || CVS.list[0] || {};
    const contact = (Array.isArray(c.contact) ? c.contact : []).join('  ·  ');
    const blocks = [{ t: c.name || 'Adam Amiri', f: 'b', s: 17, lh: 22 }];
    if (contact) blocks.push({ t: contact, s: 9.5, soft: true, lh: 13 });
    blocks.push({ t: '', rule: true, lh: 4 });
    blocks.push({ t: 'Norrköping ' + svDate(new Date()), s: 11, before: 10 });
    blocks.push({ t: String(j.letterDraft || '').trim(), s: 11.5, lh: 16, before: 14 });
    return blocks;
  }
  function cvBlocks(c) {
    const arr = (x) => (Array.isArray(x) ? x : []);
    const b = [{ t: c.name || 'Adam Amiri', f: 'b', s: 18, lh: 23 }];
    if (arr(c.contact).length) b.push({ t: arr(c.contact).join('  ·  '), s: 9.5, soft: true, lh: 13 });
    arr(c.sections).forEach((s) => {
      if (!s) return;
      b.push({ t: String(s.heading || '').toUpperCase(), f: 'b', s: 10.5, before: 10, rule: true, lh: 14 });
      if (s.text) b.push({ t: s.text, s: 10, lh: 13.5, before: 2 });
      arr(s.entries).forEach((e) => {
        if (!e) return;
        b.push({ t: (e.title || '') + (e.org ? ', ' + e.org : '') + (e.dates ? '   ' + e.dates : ''), f: 'b', s: 10, lh: 13.5, before: 4 });
        if (e.note) b.push({ t: e.note, f: 'i', s: 9.5, lh: 12.5 });
        arr(e.text).forEach((t) => b.push({ t, s: 10, lh: 13.5 }));
        arr(e.bullets).forEach((t) => b.push({ t, s: 10, lh: 13.5, bullet: true, indent: 10 }));
      });
      arr(s.lines).forEach((l) => { if (Array.isArray(l)) b.push({ t: l[0] + ': ' + l[1], s: 10, lh: 13.5 }); });
      if (s.footer) b.push({ t: s.footer, f: 'i', s: 9.5, lh: 12.5, before: 2 });
    });
    return b;
  }
  const toFile = (bytes, name) => new File([bytes], name, { type: 'application/pdf' });
  /* bygger (eller hämtar) PDF:en; resultatet cachas så att ett andra tryck kan dela direkt */
  async function pkgFile(j, kind) {
    const key = pkgKey(j, kind);
    if (PKG.files[key]) return PKG.files[key];
    let f = null;
    if (kind === 'cv') {
      const m = cvForJob(j), id = m && m.id;
      const st = id ? await storedPdf('files/cv/' + id) : null;
      if (st) f = toFile(st.bytes, 'Adam_Amiri_CV.pdf');
      else {
        const c = id ? cvById(id) : null;
        if (!c) throw new Error('Det finns inget CV kopplat till jobbet');
        f = toFile(await pdfFromBlocks('CV – ' + (c.name || 'Adam Amiri'), cvBlocks(c)), 'Adam_Amiri_CV.pdf');
      }
    } else {
      const st = await storedPdf('files/letter/' + j._id);
      let ok = false;
      if (st) { const want = st.doc.letterSha; ok = !j.letterDraft || (want && want === await sha256hex(new TextEncoder().encode(String(j.letterDraft)))); }
      if (st && ok) f = toFile(st.bytes, letterFileName(j));
      else {
        if (!String(j.letterDraft || '').trim()) throw new Error('Det finns inget brev till jobbet');
        f = toFile(await pdfFromBlocks('Personligt brev – ' + (j.employer || ''), letterBlocks(j)), letterFileName(j));
      }
    }
    PKG.files[key] = f;
    return f;
  }
  function saveFile(f) {
    const url = URL.createObjectURL(f), a = document.createElement('a');
    a.href = url; a.download = f.name; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  /* iPhone: dela-arket (spara i Filer, bifoga i formulär); annars vanlig nedladdning */
  async function deliverFile(f, el, label) {
    let canShare = false;
    try { canShare = !!(navigator.share && navigator.canShare && navigator.canShare({ files: [f] })); } catch (e) { canShare = false; }
    if (canShare) {
      try { await navigator.share({ files: [f], title: f.name }); el.textContent = label; return; } catch (e) {
        if (e && e.name === 'AbortError') { el.textContent = label; return; }
        if (e && e.name === 'NotAllowedError') { el.textContent = 'Klar – tryck igen för att dela'; return; }
      }
    }
    saveFile(f); el.textContent = 'Sparad: ' + f.name;
  }
  async function pkgAction(kind, el) {
    const j = sheetState && sheetState.type === 'job' ? jobById(sheetState.id) : null;
    if (!j) return;
    if (kind === 'lettertext') { copyText(String(j.letterDraft || ''), el, 'Brevtexten är kopierad'); return; }
    if (kind === 'all') { copyText(pkgAllText(pkgAnswers(j.applyAnswers)), el, 'Alla svar är kopierade'); return; }
    if (kind === 'cv' || kind === 'letter') {
      const key = pkgKey(j, kind), label = kind === 'cv' ? 'CV (PDF)' : 'Brev (PDF)';
      if (PKG.files[key]) { deliverFile(PKG.files[key], el, label); return; }
      if (PKG.busy[key]) return;
      PKG.busy[key] = true; el.textContent = 'Förbereder PDF…'; el.disabled = true;
      try { const f = await pkgFile(j, kind); el.disabled = false; await deliverFile(f, el, label); } catch (e) { el.disabled = false; el.textContent = (e && e.message) || 'Kunde inte skapa PDF'; } finally { PKG.busy[key] = false; }
    }
  }
  /* sparade PDF:er hämtas i förväg (utan pdf-lib) så att första trycket kan öppna dela-arket direkt */
  function pkgPrefetch(j) {
    ['cv', 'letter'].forEach((k) => {
      const key = pkgKey(j, k);
      if (PKG.files[key] || PKG.busy[key]) return;
      const path = k === 'cv' ? ((cvForJob(j) || {}).id ? 'files/cv/' + cvForJob(j).id : '') : 'files/letter/' + j._id;
      if (!path) return;
      PKG.busy[key] = true;
      storedPdf(path).then((st) => { if (st) return pkgFile(j, k); }).catch(() => {}).then(() => { PKG.busy[key] = false; });
    });
  }
  function pkgHtml(j) {
    const apply = safeUrl(j.applyUrl), ad = safeUrl(j.url), qa = pkgAnswers(j.applyAnswers), hasLetter = !!String(j.letterDraft || '').trim();
    const cvm = cvForJob(j);
    let h = '<section class="pkg" aria-label="Ansökningspaket"><div class="pkg-head"><b>Ansökningspaket</b><small>Öppna ansökan, bifoga filerna och klistra in svaren.</small></div>';
    h += '<ol class="pkg-steps">';
    h += '<li><span class="pkg-n">1</span><div class="pkg-b">' + (apply || ad ? '<a class="btn" href="' + esc(apply || ad) + '" target="_blank" rel="noopener noreferrer">' + (apply ? 'Öppna ansökan' : 'Öppna annonsen och ansök där') + ' ' + svg('ext') + '</a>' : '<small class="muted">Ingen länk till ansökan sparad.</small>') + '</div></li>';
    h += '<li><span class="pkg-n">2</span><div class="pkg-b"><div class="pkg-row">' +
      (cvm ? '<button class="btn ghost" type="button" data-pkg="cv">CV (PDF)</button>' : '<small class="muted">Inget CV kopplat.</small>') +
      (hasLetter ? '<button class="btn ghost" type="button" data-pkg="letter">Brev (PDF)</button>' : '') + '</div>' +
      (hasLetter ? '<button class="btn ghost small" type="button" data-pkg="lettertext">Kopiera brevtext</button>' : '') + '</div></li>';
    if (qa.length) {
      h += '<li><span class="pkg-n">3</span><div class="pkg-b"><div class="pkg-qa">' + qa.map((o, i) => '<div class="qa"><div class="qa-t">' + (o.q ? '<small>' + esc(o.q) + '</small>' : '') + '<p>' + esc(o.a) + '</p></div><button class="btn ghost" type="button" data-pkgcopy="' + i + '" aria-label="Kopiera svaret' + (o.q ? ': ' + esc(o.q) : '') + '">Kopiera</button></div>').join('') + '</div>' +
        '<button class="btn ghost small" type="button" data-pkg="all">Kopiera alla svar</button></div></li>';
    }
    h += '</ol>';
    if (j.applyNotes) h += '<p class="pkg-notes">' + linkify(j.applyNotes) + '</p>';
    h += '<div class="pkg-done"><button class="btn" type="button" data-cact="submit">Jag har skickat in</button><small>Tryck när ansökan faktiskt är skickad. Kräver två tryck.</small></div>';
    return h + '</section>';
  }

  function applyCareerDoc(path, data, bulk) {
    const put = (arr, id) => {
      const i = arr.findIndex((x) => x._id === id);
      if (data == null) { if (i >= 0) arr.splice(i, 1); return; }
      const o = Object.assign({}, data, { _id: id });
      if (i >= 0) arr[i] = o; else arr.push(o);
    };
    if (path === 'career') CAR.meta = data;
    else if (path.indexOf('career/jobs/') === 0) put(CAR.jobs, lastSeg(path));
    else if (path.indexOf('career/employers/') === 0) put(CAR.emps, lastSeg(path));
    else if (path.indexOf('career/reports/') === 0) { put(CAR.reps, lastSeg(path)); if (!bulk) sortReps(); }
  }
  async function loadTikTok() {
    TT.loading = true;
    try {
      const [latest, daily, status] = await Promise.all([Store.get('tiktok/latest'), Store.list('tiktok/daily/'), Store.get('tiktok/status').catch(() => null)]);
      TT.latest = latest && typeof latest === 'object' ? latest : null;
      TT.daily = (Array.isArray(daily) ? daily : []).map((r) => r && r.data).filter((d) => d && isYmd(d.date)).sort(C.byField('date'));
      TT.status = status && typeof status === 'object' ? status : null;
      TT.err = '';
    } catch (e) { console.warn(e); TT.err = 'Kunde inte hämta TikTok-statistiken just nu.'; }
    TT.loading = false;
  }
  /* borttagna jobb (dismissed) ligger kvar i databasen så att den dagliga sökningen inte lägger till dem igen, men visas bara under "Borttagna" */
  const liveJobs = () => CAR.jobs.filter((j) => !j.dismissed);
  const realJobs = () => liveJobs().filter((j) => !j.test);
  const PREP_ST = { discovered: 1, under_review: 1, qualified: 1 };
  const AFTER_SUBMIT = { submitted: 1, responded: 1, interview_invited: 1, interview_done: 1, follow_up: 1, rejected: 1, offer: 1, accepted: 1, withdrawn: 1 };
  const hasLetter = (j) => !!String(j.letterDraft || '').trim();
  /* komplett paket = brev + kopplat CV (cvId). Ett brev utan CV räcker inte – annars fastnar jobbet utan nästa steg */
  const hasPkg = (j) => hasLetter(j) && !!String(j.cvId || '').trim();
  const prepOpen = (j) => !j.dismissed && !hasPkg(j) && !!PREP_ST[j.status || 'discovered'] && !j.approvedAt && !j.submittedAt;
  /* beställd = Adam har tryckt "Förbered ansökan" och förberedelsen är inte klar än */
  const prepPending = (j) => prepOpen(j) && j.prepRequested === true && !j.prepDoneAt;
  const canPrep = (j) => prepOpen(j) && !prepPending(j);
  const canDismiss = (j) => !j.submittedAt && !AFTER_SUBMIT[j.status];
  const isChance = (j) => /^\s*Chansning:/i.test(String(j.scoreNote || ''));
  /* annonsstatus: aktiv / utgången / borttagen / ej verifierad */
  const AD_ST = { active: ['Aktiv', 'ok'], expired: ['Utgången', 'hi'], removed: ['Borttagen', 'hi'], unverified: ['Ej verifierad', ''] };
  const isSpont = (j) => !!j && j.type === 'spontaneous';
  const adInactive = (j) => !isSpont(j) && (j.adStatus === 'expired' || j.adStatus === 'removed' || (!j.adStatus && j.active === false));
  /* inte längre aktiv möjlighet: annonsen borta och ansökan inte inskickad */
  const notOpportunity = (j) => adInactive(j) && !j.submittedAt && !AFTER_SUBMIT[j.status];
  const num01 = (v) => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);
  const needsInfo = (j) => { const q = num01(j.assess && j.assess.infoQuality); return q !== null && q < 50; };
  const isoDay = (x) => (typeof x === 'string' && /^\d{4}-\d\d-\d\d/.test(x) ? C.dshort(x.slice(0, 10)) : '');
  function prioPill(j) {
    if (needsInfo(j) && (j.priority === 'high' || j.priority === 'medium')) return '<span class="pill mid">Behöver mer info</span>';
    return '<span class="pill ' + (C.PRIOC[j.priority] || '') + '">' + esc(C.PRIOL[j.priority] || 'Ej bedömd') + '</span>';
  }
  function adBadge(j) {
    if (isSpont(j)) return '';
    const st = j.adStatus || (j.active === false ? 'expired' : '');
    const s = AD_ST[st]; if (!s) return '';
    return '<span class="pill ad-' + esc(st) + (s[1] ? ' ' + s[1] : '') + '">' + esc(st === 'expired' && !j.adStatus ? 'Utgången eller borttagen' : s[0]) + '</span>';
  }
  /* nästa steg för ett jobb – varje kombination av status och fält ska ge minst ett */
  function jobNextActions(j) {
    const st = j.status || 'discovered', out = [];
    if (j.dismissed) { out.push('restore'); return out; }
    if (canPrep(j)) out.push('prep');
    if (prepPending(j)) out.push('prepPending');
    if (st === 'awaiting_approval' && !j.approvedAt && !j.submittedAt && j.priority !== 'not_eligible') out.push('approve');
    if (pkgShown(j)) out.push('package');
    if (!j.submittedAt && !pkgShown(j)) out.push('submit');
    out.push('followup'); // uppföljning och status finns alltid i arket
    return out;
  }
  function reviewText(r) {
    if (r == null || r === '') return '';
    if (typeof r !== 'object') return String(r);
    const v = [r.verdict || r.status || r.result, r.note || r.summary || r.comment || r.text].filter((x) => x != null && x !== '' && typeof x !== 'object').map(String);
    return v.join(' – ');
  }
  const jobById = (id) => CAR.jobs.filter((j) => j._id === id)[0];
  const stripId = (o) => { const x = Object.assign({}, o); delete x._id; return x; };

  /* ---------- små byggstenar ---------- */
  const exTag = (x) => (x.ex ? '<span class="tag">exempel</span>' : '');
  const ICON = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
    chev: '<path d="m9 6 6 6-6 6"/>',
    back: '<path d="m15 6-6 6 6 6"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    ext: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    coin: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v9M9.5 10a2.5 2 0 0 1 2.5-1.5c1.5 0 2.5.8 2.5 1.8s-1 1.5-2.5 1.7-2.5.7-2.5 1.8 1 1.7 2.5 1.7a2.5 2 0 0 0 2.5-1.5"/>',
    snooze: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.5v4h-4"/><path d="M12 8v4.2l2.8 1.8"/>',
    brief: '<rect x="3" y="7" width="18" height="13" rx="2.5"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M3 12.5h18"/>'
  };
  const svg = (k, cls) => '<svg class="ic' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICON[k] + '</svg>';
  const TABS = [
    ['hem', 'Hem', '<path d="M3.5 11 12 4l8.5 7v8.5a1 1 0 0 1-1 1H15v-6H9v6H4.5a1 1 0 0 1-1-1z"/>'],
    ['ke', 'Karriär', ICON.brief],
    ['halsa', 'Hälsa', '<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z"/>'],
    ['musik', 'Musik', '<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>'],
    ['mal', 'Mål', '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.8"/><circle cx="12" cy="12" r="1.2"/>']
  ];
  const TITLES = { hem: 'Hem', ke: 'Karriär & Ekonomi', halsa: 'Hälsa', musik: 'Musik', mal: 'Mål' };
  const SEGS = {
    hem: ['hemSeg', [['idag', 'Idag'], ['vecka', 'Vecka']]],
    ke: ['keSeg', [['oversikt', 'Översikt'], ['jobb', 'Jobb'], ['ans', 'Ansökningar'], ['ekonomi', 'Ekonomi']]],
    halsa: ['halsaSeg', [['bocker', 'Böcker'], ['gym', 'Gym'], ['somn', 'Sömn']]],
    mal: ['malSeg', [['paminnelser', 'Påminnelser'], ['todo', 'Att göra'], ['mal', 'Mål']]]
  };
  const segHtml = (tab) => {
    const s = SEGS[tab]; if (!s) return '';
    return '<div class="seg' + (s[1].length > 3 ? ' n4' : '') + '" role="tablist" style="--n:' + s[1].length + '">' + s[1].map((x) => '<button role="tab" data-seg="' + s[0] + ':' + x[0] + '" aria-selected="' + (ui[s[0]] === x[0]) + '">' + x[1] + '</button>').join('') + '</div>';
  };
  const card = (title, body, action, cls) => '<section class="card' + (cls ? ' ' + cls : '') + '">' + (title || action ? '<div class="card-head"><h2>' + title + '</h2>' + (action || '') + '</div>' : '') + body + '</section>';
  const link = (attrs, txt) => '<button class="link" ' + attrs + '>' + txt + '</button>';
  const empty = (txt, act) => '<div class="empty">' + txt + (act ? '<div class="empty-act">' + act + '</div>' : '') + '</div>';
  const greet = () => { const h = new Date().getHours(); return h < 5 ? 'God natt' : h < 10 ? 'God morgon' : h < 13 ? 'God förmiddag' : h < 18 ? 'God eftermiddag' : 'God kväll'; };
  const longDate = (d) => d.toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'long' });
  const dayName = (d) => { const n = ymd(d); if (n === todayStr()) return 'Idag'; if (n === ymd(addDays(new Date(), 1))) return 'Imorgon'; return d.toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'short' }); };
  const nowHM = () => { const n = new Date(); return pad(n.getHours()) + ':' + pad(n.getMinutes()); };
  const inMin = (m) => (m < 60 ? m + ' min' : Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : ''));
  const linkify = (txt) => esc(txt).replace(/https:\/\/[^\s<>"']+/g, (u) => { const clean = u.replace(/[.,;:)]+$/, ''); const rest = u.slice(clean.length); return '<a href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean.replace(/^https:\/\//, '').slice(0, 38) + (clean.length > 46 ? '…' : '') + '</a>' + rest; });
  const numFmt = (n) => Math.round(+n || 0).toLocaleString('sv-SE');
  const pctFmt = (n) => (Math.round((+n || 0) * 10) / 10).toLocaleString('sv-SE') + ' %';

  /* ---------- rader ---------- */
  function evRow(e, past) {
    const t = e.start ? '<b>' + esc(e.start) + '</b>' + (e.end ? '<span>' + esc(e.end) + '</span>' : '') : '<b class="allday">Heldag</b>';
    const cl = C.CATS[e.cat] || '';
    const meta = [cl, e.place && e.place !== cl ? e.place : '', e.brk ? 'rast ' + e.brk + ' min' : '', C.hours(e) ? fmtH(C.hours(e)) : '', e.weekly ? 'varje vecka' : ''].filter(Boolean).map(esc).join(' · ');
    return '<button class="row ev' + (past ? ' past' : '') + '" data-edit="event:' + esc(e.id) + '"><span class="ev-time">' + t + '</span><i class="cbar c-' + esc(e.cat) + '"></i><span class="main"><b>' + esc(e.title) + exTag(e) + '</b><small>' + meta + '</small></span></button>';
  }
  function taskRow(t) {
    const di = C.dueInfo(t);
    const prio = (t.prio === 1 && !t.done) ? '<span class="pill hi">Hög</span>' : '';
    const sub = [t.note, C.AL[t.tag]].filter(Boolean).map(esc).join(' · ');
    return '<div class="row task' + (t.done ? ' done' : '') + '"><button class="check' + (t.done ? ' on' : '') + '" data-done="' + esc(t.id) + '" aria-label="' + (t.done ? 'Markera som ogjord' : 'Markera som klar') + '">' + (t.done ? svg('check') : '') + '</button>' +
      '<button class="main" data-edit="' + (t.kind === 'remind' ? 'remind' : 'todo') + ':' + esc(t.id) + '"><b>' + esc(t.title) + exTag(t) + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</button>' +
      '<span class="pills">' + (di.txt && !t.done ? '<span class="pill ' + di.cls + '">' + esc(di.txt) + '</span>' : '') + prio + '</span></div>';
  }
  /* mål med auto: 'savings' följer buffert + investerat automatiskt (sparmålet för året) */
  function goalCur(g) {
    if (g.auto === 'savings') { const V = C.moneyView(); return Math.round(V.saved + V.invested); }
    /* TikTok-mål följer synken: följare från tiktok/latest, videor = publicerade under målåret */
    const L = TT.latest && typeof TT.latest === 'object' ? TT.latest : null;
    if (g.auto === 'tiktok_followers' && L && numOr(L.followers) != null) return +L.followers;
    if (g.auto === 'tiktok_videos' && L && Array.isArray(L.videos)) { const y = String(g.due || '').slice(0, 4) || String(new Date().getFullYear()); return L.videos.filter((v) => v && String(v.date || '').slice(0, 4) === y).length; }
    return g.current;
  }
  function goalRow(g) {
    const cur = goalCur(g), isKr = g.auto === 'savings';
    const nums = isKr ? esc(kr(cur)) + ' / ' + esc(kr(+g.target || 0)) : esc(cur) + ' / ' + esc(g.target) + ' ' + esc(g.unit);
    let sub = '';
    if (isKr && isYmd(g.due)) {
      const p = g.due.split('-').map(Number), now = new Date(), months = Math.max(1, (p[0] - now.getFullYear()) * 12 + (p[1] - 1 - now.getMonth()) + 1);
      const left = Math.max(0, (+g.target || 0) - cur);
      sub = '<small class="muted">' + (left > 0 ? 'Buffert + investerat, räknas automatiskt · ≈ ' + esc(kr(left / months)) + ' i månaden till ' + esc(C.fdate(g.due)) : 'Målet är nått!') + '</small>';
    }
    return '<button class="row goal" data-edit="goal:' + esc(g.id) + '"><span class="goal-top"><b>' + esc(g.title) + exTag(g) + '</b><span class="muted small nowrap">' + nums + '</span></span>' + sub + '<span class="bar"><i style="width:' + C.pct(cur, g.target) + '%"></i></span></button>';
  }
  function jobRow(j, o) {
    const dl = isSpont(j) ? 'ingen sista ansökningsdag' : j.deadline ? 'sista dag ' + C.dshort(j.deadline) : 'sista dag okänd';
    const sc = C.scoreOf(j);
    const st = j.status || 'discovered';
    const tags = (j.test ? '<span class="tag">test</span>' : '') + (isSpont(j) ? '<span class="tag t-sp">Spontanansökan</span>' : '') + (prepPending(j) ? '<span class="tag t-req">Beställd</span>' : '') + (isChance(j) ? '<span class="tag t-chance">Chansning</span>' : '') + (adInactive(j) ? '<span class="tag t-gone">' + esc(j.adStatus === 'removed' ? 'Borttagen' : 'Utgången') + '</span>' : '');
    const row = '<button class="row job" data-job="' + esc(j._id) + '"><span class="main"><b>' + esc(j.title || 'Okänd titel') + tags + '</b>' +
      '<small>' + esc([j.employer, j.city].filter(Boolean).join(' · ')) + '</small>' +
      '<small>' + esc([C.CCAT[j.category], dl].filter(Boolean).join(' · ')) + '</small>' +
      '<span class="pills left">' + (o && o.noStatus ? '' : '<span class="pill st-' + esc(st) + '">' + esc(C.JSTATL[st] || 'Hittad') + '</span>') + prioPill(j) + '</span></span>' +
      '<span class="score' + (sc >= 75 ? ' hi' : '') + '"><b>' + (sc >= 0 ? esc(sc) : '–') + '</b><small>/100</small></span></button>';
    // snabb borttagning direkt i jobblistan (ett tryck, ångra i toasten)
    if (!(o && o.del) || !canDismiss(j)) return row;
    return '<div class="jrow">' + row + '<button class="jx" type="button" data-jdel="' + esc(j._id) + '" aria-label="Ta bort ' + esc(j.title || 'jobbet') + '">' + svg('close') + '</button></div>';
  }
  const jobSection = (title, arr, emptyTxt) => (!arr.length && !emptyTxt ? '' : card(esc(title), arr.length ? arr.map(jobRow).join('') : empty(esc(emptyTxt))));
  /* utgångna/borttagna annonser visas hopfällda längst ned, aldrig som aktiva möjligheter */
  const inactiveGroup = (arr, o) => (!arr.length ? '' : '<details class="card inact"><summary><span>Inte längre aktiva</span><span class="count muted-count">' + arr.length + '</span></summary><p class="small muted">Annonserna är utgångna eller borttagna. De ligger kvar här så att inget försvinner.</p>' + arr.map((j) => jobRow(j, o)).join('') + '</details>');
  function empRow(e) {
    const sst = spontState(jobById('sp-' + e._id));
    return '<button class="row" data-emp="' + esc(e._id) + '"><span class="main"><b>' + esc(e.name || e._id) + (e.spontaneous ? '<span class="tag">spontanansökan</span>' : '') + (sst ? '<span class="tag t-req">' + esc(sst[1]) + '</span>' : '') + '</b><small>' + esc([e.industry, e.city].filter(Boolean).join(' · ')) + '</small></span><span class="amt muted">' + esc(e.jobsSeen || 0) + ' jobb</span>' + svg('chev', 'chev') + '</button>';
  }

  /* =========================================================
     HEM
     ========================================================= */
  function nowNext() {
    const now = new Date(), t = nowHM(), today = todayStr();
    const cur = C.eventsOn(now).filter((e) => e.start && e.end && e.start <= t && t < e.end)[0];
    if (cur) return { kind: 'Nu', e: cur, d: now };
    for (let i = 0; i < 8; i++) {
      const d = addDays(now, i);
      const n = C.eventsOn(d).filter((e) => e.start && (i > 0 || e.start > t))[0];
      if (n) return { kind: 'Nästa', e: n, d, today: ymd(d) === today };
    }
    return null;
  }
  function sleepMini(d, label) {
    const p = C.sleepPlan(d);
    const flags = (p.short ? '<span class="pill hi">Kort natt</span>' : '') + (p.forced ? '<span class="pill mid">Tidig morgon</span>' : '') + (p.off && !p.short ? '<span class="pill mid">Avviker från din vanliga tid</span>' : '');
    const nd = addDays(d, 1), wd = nd.toLocaleDateString('sv-SE', { weekday: 'long' });
    const why = p.first ? 'Du börjar ' + esc(p.first.start) + ' ' + (ymd(d) === todayStr() ? 'imorgon' : 'på ' + wd) + '.' : 'Inget fast att passa på morgonen, så vanlig väcktid.';
    return '<button class="sleep" data-go="halsa:somn"><span class="eyebrow">' + svg('moon') + esc(label) + '</span><span class="sleep-nums"><span><small>Lägg dig</small><b>' + p.bed + '</b></span><span class="arrow">→</span><span><small>Vakna</small><b>' + p.wake + '</b></span><span><small>Sömn</small><b>' + fmtH(p.hrs) + '</b></span></span>' +
      '<span class="small muted">' + why + '</span>' + (flags ? '<span class="pills left">' + flags + '</span>' : '') + '</button>';
  }
  /* ---------- Hem: små hjälpare för den stora hemskärmen ---------- */
  const reduceMotion = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } };
  const numOr = function () { for (let i = 0; i < arguments.length; i++) { const v = arguments[i]; if (v === null || v === undefined || v === '' || typeof v === 'boolean') continue; const n = Number(v); if (isFinite(n)) return n; } return null; };
  /* tal som räknas upp när kortet visas (bara större tal; text i DOM är alltid slutvärdet) */
  const cnt = (n, txt, fmt) => '<span class="mono" data-count="' + esc(Math.round(n)) + '" data-fmt="' + (fmt || 'int') + '">' + (txt == null ? esc(numFmt(n)) : txt) + '</span>';
  const fmtCount = (n, fmt) => (fmt === 'kr' ? kr(n) : numFmt(n));
  function countUp(root) {
    if (reduceMotion()) return;
    const els = (root || document).querySelectorAll('[data-count]');
    const list = [];
    Array.prototype.forEach.call(els, (el) => { const to = +el.dataset.count; if (isFinite(to) && Math.abs(to) >= 50) list.push({ el, to, fmt: el.dataset.fmt, txt: el.textContent }); });
    if (!list.length) return;
    const t0 = performance.now(), dur = 700;
    list.forEach((x) => { x.el.textContent = fmtCount(0, x.fmt); });
    const step = (t) => {
      const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      list.forEach((x) => { if (!document.body.contains(x.el)) return; x.el.textContent = k >= 1 ? x.txt : fmtCount(x.to * e, x.fmt); });
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  const lab = (txt, extra) => '<span class="lab">' + txt + (extra || '') + '</span>';
  const shortDay = (d) => d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }).replace('.', '');

  /* 2. nästa pass eller händelse: nedräkning, förlopp, plats */
  function heroCard() {
    const nn = nowNext();
    if (!nn) return '<section class="g hero full empty-hero">' + lab('<i class="dot"></i>Nästa') + '<span class="hero-title">Inget inplanerat den närmaste veckan</span>' + link('data-add="event"', 'Lägg till pass eller händelse') + '</section>';
    const e = nn.e, n = new Date();
    const nowM = n.getHours() * 60 + n.getMinutes();
    let cd = '', prog = -1;
    if (nn.kind === 'Nu') {
      const s = C.toMin(e.start), en = C.toMin(e.end);
      cd = inMin(Math.max(0, en - nowM)) + ' kvar';
      prog = en > s ? (nowM - s) / (en - s) : 0;
    } else if (nn.today) {
      const st = C.toMin(e.start);
      const before = C.eventsOn(n).filter((x) => x !== e && x.end && C.toMin(x.end) <= nowM).map((x) => C.toMin(x.end));
      const from = before.length ? Math.max.apply(null, before) : 0;
      cd = 'om ' + inMin(Math.max(0, st - nowM));
      prog = st > from ? (nowM - from) / (st - from) : 0;
    } else {
      const days = Math.round((parse(ymd(nn.d)) - parse(todayStr())) / 864e5);
      cd = days === 1 ? 'imorgon' : 'om ' + days + ' dagar';
    }
    const when = (nn.today || nn.kind === 'Nu' ? '' : esc(dayName(nn.d)).replace(/^./, (c) => c.toUpperCase()) + ' · ') + esc(e.start) + (e.end ? ' – ' + esc(e.end) : '') + (e.place ? ' · ' + esc(e.place) : '');
    const bar = prog >= 0 ? '<span class="gbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(Math.max(0, Math.min(1, prog)) * 100) + '"><i style="--p:' + Math.max(0, Math.min(1, prog)).toFixed(3) + '"></i></span>' : '';
    return '<button class="g hero full c-' + esc(e.cat) + '-h" data-edit="event:' + esc(e.id) + '"><span class="hero-top">' + lab('<i class="dot c-' + esc(e.cat) + '"></i>' + nn.kind + (C.CATS[e.cat] ? ' · ' + esc(C.CATS[e.cat]) : '')) + '<span class="cd mono">' + esc(cd) + '</span></span>' +
      '<span class="hero-title">' + esc(e.title) + '</span><span class="hero-when">' + when + '</span>' + bar + '</button>';
  }

  /* 3. väder för Norrköping från Open-Meteo (gratis, ingen nyckel). Senaste lyckade svar sparas lokalt. */
  const WXK = 'hq-weather-v1', WX_TTL = 15 * 60 * 1000;
  const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=58.5877&longitude=16.1924&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m&hourly=temperature_2m,weather_code,is_day&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max&timezone=Europe%2FStockholm&forecast_days=5&wind_speed_unit=ms';
  const WX = (() => { try { const c = JSON.parse(localStorage.getItem(WXK) || 'null'); if (c && c.data && c.data.current) return { data: c.data, at: +c.at || 0, busy: false }; } catch (e) { /* */ } return { data: null, at: 0, busy: false }; })();
  const WXC = [[[0], 'Klart', 'sun'], [[1], 'Mestadels klart', 'sun'], [[2], 'Halvklart', 'part'], [[3], 'Mulet', 'cloud'], [[45, 48], 'Dimma', 'fog'],
    [[51, 53, 55], 'Duggregn', 'rain'], [[56, 57], 'Underkylt duggregn', 'rain'], [[61, 63, 65], 'Regn', 'rain'], [[66, 67], 'Underkylt regn', 'rain'],
    [[71, 73, 75], 'Snöfall', 'snow'], [[77], 'Snökorn', 'snow'], [[80, 81, 82], 'Regnskurar', 'rain'], [[85, 86], 'Snöbyar', 'snow'], [[95], 'Åska', 'storm'], [[96, 99], 'Åska med hagel', 'storm']];
  const wxInfo = (code) => { const c = +code; for (let i = 0; i < WXC.length; i++) if (WXC[i][0].indexOf(c) >= 0) return { txt: WXC[i][1], ic: WXC[i][2] }; return { txt: '', ic: 'cloud' }; };
  const WXI = {
    sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6"/>',
    moon: '<path d="M19.5 14.6A7.6 7.6 0 1 1 9.4 4.5a6 6 0 0 0 10.1 10.1z"/>',
    part: '<path d="M8.6 5.2a4 4 0 0 1 6.9 2.1"/><path d="M4.8 8.4 3.6 7.6M8.2 2.6V1.5M12.9 3.9l.8-.9"/><path d="M7.5 19.5h9a3.6 3.6 0 0 0 0-7.2 5.3 5.3 0 0 0-10.2 1.3 3 3 0 0 0 1.2 5.9z"/>',
    cloud: '<path d="M7 18.5h10a4 4 0 0 0 0-8 6 6 0 0 0-11.5 1.5A3.3 3.3 0 0 0 7 18.5z"/>',
    fog: '<path d="M7 13.5h10a4 4 0 0 0 0-8 6 6 0 0 0-11.5 1.5"/><path d="M4 17h16M6 20.5h12"/>',
    rain: '<path d="M7 15h10a4 4 0 0 0 0-8 6 6 0 0 0-11.5 1.5A3.3 3.3 0 0 0 7 15z"/><path d="M8.5 18l-1 2.5M12.5 18l-1 2.5M16.5 18l-1 2.5"/>',
    snow: '<path d="M7 14.5h10a4 4 0 0 0 0-8 6 6 0 0 0-11.5 1.5A3.3 3.3 0 0 0 7 14.5z"/><path d="M8 18.2h.01M12 19.6h.01M16 18.2h.01M10 21.5h.01M14 21.5h.01" stroke-width="2.6"/>',
    storm: '<path d="M7 14.5h10a4 4 0 0 0 0-8 6 6 0 0 0-11.5 1.5A3.3 3.3 0 0 0 7 14.5z"/><path d="m12.5 15.5-2 3.5h3l-2 3.5"/>'
  };
  const wxIcon = (ic, night, cls) => { const k = night && (ic === 'sun' || ic === 'part') ? (ic === 'sun' ? 'moon' : 'part') : ic; return '<svg class="wxi' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (WXI[k] || WXI.cloud) + '</svg>'; };
  const tdeg = (v) => (v == null || !isFinite(+v) ? '–' : Math.round(+v) === 0 ? '0°' : (Math.round(+v) < 0 ? '−' : '') + Math.abs(Math.round(+v)) + '°');
  const hm = (iso) => (typeof iso === 'string' && iso.length >= 16 ? iso.slice(11, 16) : '');
  /* nästa sex timmar från timprognosen (tider är lokala, Europe/Stockholm) */
  function wxHours(D, now) {
    const H = D && D.hourly; if (!H || !Array.isArray(H.time)) return [];
    now = now || new Date();
    const key = ymd(now) + 'T' + pad(now.getHours()) + ':00';
    let i = H.time.indexOf(key); if (i < 0) i = H.time.findIndex((t) => t > key) - 1;
    if (i < -1) return [];
    const out = [];
    for (let k = i + 1; k < H.time.length && out.length < 6; k++) out.push({ h: H.time[k].slice(11, 13), t: H.temperature_2m ? H.temperature_2m[k] : null, c: H.weather_code ? H.weather_code[k] : null, night: H.is_day ? H.is_day[k] === 0 : false });
    return out;
  }
  function weatherCard() {
    const D = WX.data;
    if (!D || !D.current) return '<button class="g wx full" id="wxCard" data-act="weather">' + lab('Norrköping') + '<span class="wx-empty sm">' + (WX.busy ? 'Hämtar väder…' : 'Vädret visas när du är online.') + '</span></button>';
    const cur = D.current, inf = wxInfo(cur.weather_code), night = cur.is_day === 0, dl = D.daily || {};
    const ti = Array.isArray(dl.time) ? dl.time.indexOf(todayStr()) : -1, di = ti >= 0 ? ti : 0;
    const sr = dl.sunrise ? hm(dl.sunrise[di]) : '', ss = dl.sunset ? hm(dl.sunset[di]) : '';
    const hrs = wxHours(D);
    const hi = dl.temperature_2m_max ? dl.temperature_2m_max[di] : null, lo = dl.temperature_2m_min ? dl.temperature_2m_min[di] : null;
    return '<button class="g wx full" id="wxCard" data-act="weather" aria-label="Väder i Norrköping, ' + esc(tdeg(cur.temperature_2m)) + ', ' + esc(inf.txt) + '. Tryck för prognos för fyra dagar.">' +
      '<span class="wx-top">' + lab('Norrköping') + '<span class="sm wx-more">4 dagar ' + svg('chev', 'chev') + '</span></span>' +
      '<span class="wx-now">' + wxIcon(inf.ic, night) + '<span class="mono wx-t">' + esc(tdeg(cur.temperature_2m)) + '</span><span class="wx-side"><b>' + esc(inf.txt) + '</b><span class="sm">' + (hi != null ? 'H ' + esc(tdeg(hi)) + ' L ' + esc(tdeg(lo)) + ' · ' : '') + 'känns som ' + esc(tdeg(cur.apparent_temperature)) + '</span>' +
      (sr || ss ? '<span class="sm wx-sun"><span>↑ <span class="mono">' + esc(sr) + '</span></span><span>↓ <span class="mono">' + esc(ss) + '</span></span></span>' : '') + '</span></span>' +
      (hrs.length ? '<span class="hours">' + hrs.map((x) => '<span><small class="mono">' + esc(x.h) + '</small>' + wxIcon(wxInfo(x.c).ic, x.night, 'sm') + '<b class="mono">' + esc(tdeg(x.t)) + '</b></span>').join('') + '</span>' : '') + '</button>';
  }
  function openWeather() {
    const D = WX.data;
    sheetState = { type: 'weather' };
    let h = sheetHead('Väder i Norrköping');
    if (!D || !D.daily || !Array.isArray(D.daily.time)) h += empty('Ingen prognos sparad ännu. Den hämtas när du är online.');
    else {
      const dl = D.daily, start = Math.max(0, dl.time.indexOf(todayStr()));
      const rows = [];
      for (let i = start; i < dl.time.length && rows.length < 4; i++) {
        const d = parse(dl.time[i]), inf = wxInfo(dl.weather_code ? dl.weather_code[i] : null);
        const nm = i === start ? 'Idag' : i === start + 1 ? 'Imorgon' : d.toLocaleDateString('sv-SE', { weekday: 'long' });
        const pp = dl.precipitation_probability_max ? dl.precipitation_probability_max[i] : null;
        rows.push('<div class="row static fc"><span class="fc-ic">' + wxIcon(inf.ic, false) + '</span><span class="main"><b class="cap">' + esc(nm) + '</b><small>' + esc(inf.txt) + (pp != null ? ' · ' + esc(Math.round(pp)) + ' % risk för nederbörd' : '') + (dl.sunrise ? ' · ↑ ' + esc(hm(dl.sunrise[i])) + ' ↓ ' + esc(hm(dl.sunset[i])) : '') + '</small></span><span class="amt mono">' + esc(tdeg(dl.temperature_2m_max ? dl.temperature_2m_max[i] : null)) + ' <span class="muted">' + esc(tdeg(dl.temperature_2m_min ? dl.temperature_2m_min[i] : null)) + '</span></span></div>');
      }
      h += '<div class="glist">' + rows.join('') + '</div>';
      const ageMin = WX.at ? Math.round((Date.now() - WX.at) / 60000) : null;
      h += '<div class="small muted center mt">Från Open-Meteo' + (ageMin != null ? ' · hämtat ' + (ageMin < 1 ? 'nyss' : ageMin < 60 ? 'för ' + ageMin + ' min sedan' : new Date(WX.at).toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) : '') + '</div>';
    }
    showSheet(h, 'Väder');
  }
  /* uppdaterar bara väderkortet (ingen omritning av hela hemskärmen) */
  function paintWeather() {
    const el = document.getElementById('wxCard');
    if (el && appVisible && ui.tab === 'hem') { const t = document.createElement('div'); t.innerHTML = weatherCard(); el.replaceWith(t.firstChild); }
  }
  async function refreshWeather(force) {
    if (WX.busy) return;
    if (!force && WX.data && Date.now() - WX.at < WX_TTL) return;
    if (typeof fetch !== 'function') return;
    WX.busy = true;
    try {
      const r = await fetch(WX_URL, { cache: 'no-store' });
      if (!r.ok) throw new Error('http ' + r.status);
      const j = await r.json();
      if (!j || !j.current || !j.hourly || !j.daily) throw new Error('format');
      WX.data = j; WX.at = Date.now();
      try { localStorage.setItem(WXK, JSON.stringify({ at: WX.at, data: j })); } catch (e) { /* fullt eller blockerat */ }
    } catch (e) { /* offline eller fel: visa senast sparade, ingen felruta */ }
    WX.busy = false;
    paintWeather();
  }

  /* 4. TikTok: läs både gammal form och den nya synken (videos[], followers, likes, videoCount, updatedAt, source 'tiktok_api') */
  function ttVideo(v) {
    v = v && typeof v === 'object' ? v : {};
    const st = v.stats && typeof v.stats === 'object' ? v.stats : {};
    const views = numOr(v.views, v.playCount, v.play_count, v.viewCount, v.view_count, st.playCount, st.views) || 0;
    const likes = numOr(v.likes, v.likeCount, v.like_count, v.diggCount, st.diggCount, st.likes) || 0;
    const comments = numOr(v.comments, v.commentCount, v.comment_count, st.commentCount, st.comments) || 0;
    const shares = numOr(v.shares, v.shareCount, v.share_count, st.shareCount, st.shares) || 0;
    let date = isYmd(v.date) ? v.date.slice(0, 10) : '';
    if (!date) {
      const ct = numOr(v.createTime, v.create_time, v.createdAt, v.created_at);
      if (ct != null) date = ymd(new Date(ct < 1e12 ? ct * 1000 : ct));
      else if (isYmd(v.createdAt)) date = v.createdAt.slice(0, 10);
      else if (isYmd(v.publishedAt)) date = v.publishedAt.slice(0, 10);
    }
    const eng = numOr(v.engagement, v.engagementRate);
    return { id: String(v.videoId || v.id || ''), cover: safeUrl(v.cover) || safeUrl(v.cover_image_url) || '', duration: numOr(v.duration),
      title: String(v.title || v.description || v.desc || v.video_description || v.caption || 'Video'), date, views, likes, comments, shares,
      engagement: eng != null ? eng : (views > 0 ? (likes + comments + shares) / views * 100 : 0),
      url: safeUrl(v.url) || safeUrl(v.shareUrl) || safeUrl(v.share_url) || safeUrl(v.link) || safeUrl(v.embed_link) || '' };
  }
  function ttStats() {
    const L = TT.latest && typeof TT.latest === 'object' ? TT.latest : null;
    if (!L) return null;
    const st = L.stats && typeof L.stats === 'object' ? L.stats : {};
    const daily = TT.daily.filter((d) => d && numOr(d.followers) != null).map((d) => ({ date: d.date, followers: +d.followers }));
    let followers = numOr(L.followers, L.followerCount, L.follower_count, st.followers, st.followerCount);
    if (followers == null && daily.length) followers = daily[daily.length - 1].followers;
    const likes = numOr(L.totalLikes, L.likes, L.likesCount, L.heartCount, L.heart_count, st.likes, st.heartCount);
    const videos = (Array.isArray(L.videos) ? L.videos : []).filter((v) => v && typeof v === 'object').map(ttVideo);
    const ST = TT.status;
    const upRaw = (ST && ST.lastSuccessAt) || L.updatedAt || L.updated_at || L.fetchedAt || '';
    const up = upRaw ? new Date(upRaw) : null;
    const src = L.source === 'live' ? 'live' : L.source === 'metricool' ? 'Metricool' : L.source === 'tiktok_api' ? 'TikTok API' : (L.source ? String(L.source) : 'okänd');
    const failed = !!(ST && ST.ok === false);
    const lastRun = ST && ST.lastRunAt ? new Date(ST.lastRunAt) : null;
    return { L, followers, likes, videos, videoCount: numOr(L.videoCount, L.video_count, st.videoCount), up: up && !isNaN(up) ? up : null, src, daily,
      account: String(L.account || L.username || ''), name: String(L.displayName || L.display_name || ''), avatar: safeUrl(L.avatar) || safeUrl(L.avatar_url) || '', bio: String(L.bio || L.bio_description || ''),
      following: numOr(L.following, L.followingCount, st.following), totalViews: numOr(L.totalViews, L.total_views), videosFetched: numOr(L.videosFetched),
      failed, statusErr: failed ? String(ST.error || '') : '', lastRun: lastRun && !isNaN(lastRun) ? lastRun : null };
  }
  /* förändring senaste veckan: senaste värdet minus värdet för sju dagar sedan (eller äldsta punkten) */
  function ttWeek(T) {
    const pts = T.daily.slice();
    const today = todayStr();
    if (T.followers != null && (!pts.length || pts[pts.length - 1].date < today)) pts.push({ date: today, followers: T.followers });
    if (pts.length < 2) return null;
    const lim = ymd(addDays(new Date(), -7));
    const older = pts.filter((p) => p.date <= lim);
    const ref = older.length ? older[older.length - 1] : pts[0];
    const last = pts[pts.length - 1];
    if (ref === last) return null;
    return { diff: last.followers - ref.followers, since: ref.date, week: !!older.length, pts: pts.slice(-30) };
  }
  function sparkPath(vals, W, H, P) {
    const mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals), rng = mx - mn || 1;
    return vals.map((v, i) => [P + i * (W - 2 * P) / Math.max(1, vals.length - 1), H - P - (v - mn) / rng * (H - 2 * P)]);
  }
  function tiktokHome() {
    const T = ttStats();
    if (!T) return '<button class="g tt full" data-go="musik">' + lab('TikTok') + '<span class="sm">' + (TT.loading ? 'Hämtar statistik…' : TT.err ? esc(TT.err) : 'Ingen statistik ännu.') + '</span></button>';
    const w = ttWeek(T);
    let chg = '', spark = '';
    if (w) {
      chg = '<span class="chg ' + (w.diff >= 0 ? 'up' : 'down') + '">' + (w.diff >= 0 ? '▲ +' : '▼ −') + esc(numFmt(Math.abs(w.diff))) + (w.week ? ' denna vecka' : ' sedan ' + esc(shortDay(parse(w.since)))) + '</span>';
      const xy = sparkPath(w.pts.map((p) => p.followers), 120, 40, 3);
      const d = xy.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
      spark = '<svg class="hspark" viewBox="0 0 120 40" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="hsg" x1="0" x2="1"><stop offset="0" stop-color="var(--acc2)"/><stop offset="1" stop-color="var(--acc)"/></linearGradient><linearGradient id="hsf" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--acc)" stop-opacity=".22"/><stop offset="1" stop-color="var(--acc)" stop-opacity="0"/></linearGradient></defs><path d="' + d + ' L' + xy[xy.length - 1][0].toFixed(1) + ' 40 L' + xy[0][0].toFixed(1) + ' 40 Z" fill="url(#hsf)"/><path class="hs-line" d="' + d + '" fill="none" stroke="url(#hsg)" stroke-width="2" vector-effect="non-scaling-stroke"/><circle cx="' + xy[xy.length - 1][0].toFixed(1) + '" cy="' + xy[xy.length - 1][1].toFixed(1) + '" r="2.6" fill="var(--acc)"/></svg>';
    }
    const stale = T.up && (Date.now() - T.up.getTime()) > 2 * 864e5 ? '<span class="sm stale">senast uppdaterad ' + esc(T.up.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' })) + '</span>' : '';
    const lv = T.videos.filter((v) => v.date).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0] || T.videos[0];
    const latest = lv ? '<span class="sm tt-last">Senaste: <b>' + esc(lv.title.replace(/#\S+/g, '').trim().slice(0, 34) || 'Video') + '</b> · ' + esc(numFmt(lv.views)) + ' visn.</span>' : '';
    return '<button class="g tt full" data-go="musik"><span class="tt-l">' + lab('TikTok', T.account ? ' <span class="lab-sub">@' + esc(T.account) + '</span>' : '') +
      '<span class="big">' + (T.followers != null ? cnt(T.followers) : '–') + '</span><span class="sm">följare' + (T.likes != null ? ' · ' + esc(numFmt(T.likes)) + ' gilla' : '') + '</span>' + chg + latest + stale + '</span>' + (spark ? '<span class="tt-r">' + spark + '</span>' : '') + '</button>';
  }

  /* 5. veckan: Jysk och Medley i två färger, timmar och uppskattad lön */
  function weekCard() {
    const mon = monday(new Date()), W = C.weekWork(mon), today = todayStr();
    const R0 = 6 * 60, R1 = 24 * 60, span = R1 - R0;
    const cols = W.days.map((x, i) => {
      const blocks = x.list.filter((y) => y.e.start).map((y) => {
        const s = Math.max(R0, C.toMin(y.e.start)), en = Math.min(R1, y.e.end ? C.toMin(y.e.end) : s + 60);
        const top = (s - R0) / span * 100, h = Math.max(8, (en - s) / span * 100);
        return '<i class="' + (y.e.cat === 'jysk' ? 'j' : 'm') + '" style="top:' + top.toFixed(1) + '%;height:' + h.toFixed(1) + '%"></i>';
      }).join('');
      const hrs = x.list.reduce((a, y) => a + y.h, 0);
      return '<span class="d' + (x.ds === today ? ' today' : '') + (x.ds < today ? ' past' : '') + '"><small>' + esc(WD[i]) + '</small><span class="c" aria-label="' + esc(WD[i] + ' ' + x.d.getDate() + ': ' + (hrs ? fmtH(hrs) : 'ledig')) + '">' + blocks + '</span><small class="mono dn">' + x.d.getDate() + '</small></span>';
    }).join('');
    const pay = W.rated && W.shifts ? ' · ≈ ' + cnt(W.net, esc(kr(W.net)), 'kr') : '';
    return '<button class="g week full" data-go="hem:vecka">' + lab('Veckan · <span class="mono">' + esc(fmtH(W.hours)) + '</span> jobb' + pay) + '<span class="wk">' + cols + '</span>' +
      '<span class="sm legend"><span><i class="lg j"></i>Jysk</span><span><i class="lg m"></i>Medley</span>' + (W.rated && W.shifts ? '<span class="muted">efter skatt</span>' : '') + '</span></button>';
  }

  /* 6. ekonomi: kvar att spendera den här månaden + lönedag */
  function econCards() {
    const ym = todayStr().slice(0, 7), E = C.econMonth(ym), life = E.A.life, M = C.spendMonth(ym, life);
    const left = life - M.total, p = life > 0 ? Math.max(0, Math.min(1, left / life)) : 0;
    let a;
    if (life > 0) {
      a = '<span class="ring' + (left < 0 ? ' over' : '') + '" style="--p:' + p.toFixed(3) + '"><span class="mono">' + Math.round(p * 100) + '%</span></span>' +
        '<span class="sm">' + (left < 0 ? 'Över budget' : 'Kvar att spendera') + '</span><span class="mid mono' + (left < 0 ? ' warn' : '') + '">' + (left < 0 ? '−' + esc(kr(-left)) : cnt(left, esc(kr(left)), 'kr')) + '</span>';
    } else {
      a = '<span class="ring empty" style="--p:0"><span class="mono">–</span></span><span class="sm">Lagt i ' + esc(monthName(ym)) + '</span><span class="mid mono">' + esc(kr(M.total)) + '</span>';
    }
    const ec = '<button class="g econ" data-go="ke:ekonomi">' + lab('Ekonomi') + a + '</button>';
    const np = C.nextPayday(), PO = C.payoutFor(np.ym);
    const days = Math.round((parse(ymd(np.date)) - parse(todayStr())) / 864e5);
    const pd = '<button class="g pay" data-go="ke:ekonomi">' + lab('Lön') + (days === 0 ? '<span class="big mono">Idag</span><span class="sm">lönedag · ' + esc(shortDay(np.date)) + '</span>' : '<span class="big mono">' + days + '</span><span class="sm">' + (days === 1 ? 'dag' : 'dagar') + ' · ' + esc(shortDay(np.date)) + '</span>') +
      '<span class="mid mono">' + (PO.net > 0 ? '≈ ' + cnt(PO.net, esc(kr(PO.net)), 'kr') : '–') + '</span><span class="sm">' + (PO.net > 0 ? 'efter skatt' : 'inga pass inlagda') + '</span></button>';
    return ec + pd;
  }


  /* 6a. lönedag: när lönen har kommit visas exakt vad som ska flyttas. Lönen kan komma olika dagar,
     så kortet utgår från registrerade utbetalningar, inte från ett fast datum. */
  const EMPL = { jysk: 'Jysk', medley: 'Medley', annat: 'Extra' };
  function payCard() {
    const ym = C.payYm(); if (!ym) return '';
    const P = C.payPlan(ym), mn = monthName(ym);
    if (P.pending.length) {
      const A = P.A, srcs = P.pending.map((x) => (EMPL[x.employer] || 'Lön') + ' ' + kr(x.amount)).join(' + ');
      const row = (c, l, sub, v, cls) => '<div class="pd-r"><i class="lg" style="background:' + c + '"></i><span><b>' + esc(l) + '</b><small>' + esc(sub) + '</small></span><span class="mono pd-v' + (cls ? ' ' + cls : '') + '">' + esc(kr(v)) + '</span></div>';
      let h = '<section class="g payday full">' + lab('Lönen har kommit') +
        '<span class="pd-in"><span class="big mono">' + cnt(P.base, esc(kr(P.base)), 'kr') + '</span><span class="sm">' + esc(srcs) + '</span></span>';
      if (P.fixed > 0) h += row('var(--muted)', 'Fasta kostnader', 'stannar på privatkontot', P.fixed, 'neg');
      h += row('var(--c-buf)', 'Flytta till bufferten', Math.round(S.split[A.phase === 1 ? 'b1' : 'b2']) + ' %' + (A.over > 0 ? ' · målet nås, resten investeras' : ''), Math.round(A.buf)) +
        row('var(--c-inv)', 'Flytta till Avanza', Math.round(S.split[A.phase === 1 ? 'i1' : 'i2']) + ' % · investera', Math.round(A.inv)) +
        row('var(--ok)', 'Kvar till dig', Math.round(S.split[A.phase === 1 ? 'l1' : 'l2']) + ' % · fickpengar', Math.round(A.life));
      h += '<div class="btns pd-b"><button class="btn primary" data-act="paydone" data-ym="' + esc(ym) + '">Klart, jag har flyttat</button>' + link('data-add="payin"', 'Mer lön kom') + '</div></section>';
      return h;
    }
    if (!P.all.length && ym === todayStr().slice(0, 7) && !C.checkedIn(ym)) {
      const PO = C.payoutFor(ym);
      return '<section class="g payday wait full">' + lab('Lönen i ' + esc(mn)) + '<span class="sm">Den kan komma olika dagar. Tryck när den har kommit in på kontot, så räknar appen ut exakt vad som ska flyttas.' + (PO.net > 0 ? ' Beräknat ≈ ' + esc(kr(PO.net)) + '.' : '') + '</span>' +
        '<div class="btns pd-b"><button class="btn primary" data-add="payin">Lönen har kommit</button></div></section>';
    }
    return '';
  }

  /* 6b. sparande: buffert mot målet, investerat (tas aldrig ut) och påminnelse om månadsavstämning */
  function moneyCard() {
    const V = C.moneyView(), cym = C.checkYm(), pym = C.payYm(), due = cym && !C.checkedIn(cym) && !(pym && C.payinsFor(pym).length);
    const bp = V.target > 0 ? V.saved / V.target : 0;
    const buf = '<button class="mny-c" data-go="ke:ekonomi"><small><i class="lg" style="background:var(--c-buf)"></i>Buffert</small><b>' + cnt(V.saved, esc(kr(V.saved)), 'kr') + '</b>' +
      '<span class="sm">' + (V.target > 0 ? (V.reached ? 'Målet ' + esc(kr(V.target)) + ' är nått' : Math.round(V.pct) + ' % av ' + esc(kr(V.target))) : 'Inget mål satt') + '</span>' +
      '<span class="gbar"><i style="--p:' + Math.max(0, Math.min(1, bp)).toFixed(3) + '"></i></span></button>';
    const shown = V.value != null ? V.value : V.funds;
    const chg = V.ret != null ? '<span class="chg ' + (V.ret >= 0 ? 'up' : 'down') + '">' + (V.ret >= 0 ? '▲ +' : '▼ −') + esc(kr(Math.abs(V.ret))) + ' (' + esc(pctFmt(Math.abs(V.retPct))) + ')</span>' : '';
    const inv = '<button class="mny-c" data-go="ke:ekonomi"><small><i class="lg" style="background:var(--c-inv)"></i>Investerat</small><b>' + cnt(shown, esc(kr(shown)), 'kr') + '</b>' +
      '<span class="sm">' + (V.value != null ? (V.unplaced > 0 ? 'i fonder · + ' + esc(kr(V.unplaced)) + ' ej placerat på ISK' : 'värde nu · ' + esc(kr(V.funds)) + ' insatt') : V.holdings.length ? 'insatt · lägg in värdet' : 'insatt hittills') + '</span>' + chg +
      '<span class="lock">' + svg('check') + 'Tas aldrig ut</span></button>';
    const strip = due ? '<button class="ci-strip" data-act="checkin" data-ym="' + esc(cym) + '"><span>Dags att stämma av ' + esc(monthName(cym)) + '</span>' + svg('chev', 'chev') + '</button>' : '';
    const sg = S.goals.filter((g) => g.auto === 'savings' && +g.target > 0)[0];
    const goal = sg ? (() => { const cur = goalCur(sg), p = Math.max(0, Math.min(1, cur / sg.target)); return '<button class="sv-goal" data-go="mal:mal"><span><b>' + esc(sg.title) + '</b><small class="mono">' + esc(kr(cur)) + ' av ' + esc(kr(sg.target)) + ' · ' + Math.round(p * 100) + ' %</small></span><span class="gbar"><i style="--p:' + p.toFixed(3) + '"></i></span></button>'; })() : '';
    return '<section class="g money full">' + lab('Sparande') + '<span class="mny">' + buf + inv + '</span>' + goal + strip + '</section>';
  }
  /* 7. viktigast idag: daterat (försenat + idag) först, sedan högprioriterat utan datum. Utan datum är aldrig försenat. */
  function homeTasks() {
    const today = todayStr();
    const open = S.tasks.filter((t) => !t.done && (t.kind === 'remind' || t.kind === 'todo'));
    const dated = open.filter((t) => isYmd(t.due) && t.due.slice(0, 10) <= today);
    dated.sort((a, b) => {
      const ao = C.isOverdue(a, today) ? 0 : 1, bo = C.isOverdue(b, today) ? 0 : 1;
      if (ao !== bo) return ao - bo;
      if ((a.prio || 2) !== (b.prio || 2)) return (a.prio || 2) - (b.prio || 2);
      return (a.time || '99') < (b.time || '99') ? -1 : (a.time || '99') > (b.time || '99') ? 1 : 0;
    });
    const nodate = open.filter((t) => !t.due && +t.prio === 1).sort((a, b) => (a.time || '99') < (b.time || '99') ? -1 : 1);
    return dated.concat(nodate);
  }
  function homeTaskRow(t) {
    const late = C.isOverdue(t);
    const di = C.dueInfo(t);
    const pill = late ? '<span class="pill late">Försenad</span>' : (t.due && di.txt && t.due.slice(0, 10) === todayStr() && t.time ? '<span class="pill mid">' + esc(t.time) + '</span>' : '') + ((t.prio === 1 || t.prio === '1') ? '<span class="pill hi">Hög</span>' : '');
    return '<div class="row task htask" data-tid="' + esc(t.id) + '"><button class="check" data-done="' + esc(t.id) + '" aria-label="Markera som klar">' + svg('check') + '</button>' +
      '<button class="main" data-edit="' + (t.kind === 'remind' ? 'remind' : 'todo') + ':' + esc(t.id) + '"><b>' + esc(t.title) + exTag(t) + '</b>' + (!t.due ? '<small>Utan datum</small>' : '') + '</button>' +
      '<span class="pills">' + pill + '</span><button class="snz" type="button" data-snooze="' + esc(t.id) + '" aria-label="Skjut upp ' + esc(t.title) + ' till imorgon" title="Imorgon">' + svg('snooze') + '</button></div>';
  }
  function tasksCard() {
    const tt = homeTasks();
    const body = tt.length ? tt.slice(0, 4).map(homeTaskRow).join('') + (tt.length > 4 ? '<button class="more" data-go="mal:paminnelser">+ ' + (tt.length - 4) + ' till</button>' : '') : empty('Inget som måste göras idag. Skönt.');
    return '<section class="g tasks full"><div class="g-head">' + lab('Viktigast idag') + '<span class="g-acts">' + link('data-go="mal:paminnelser"', 'Alla') + link('data-add="remind"', 'Lägg till') + '</span></div>' + body + '</section>';
  }

  /* 8. karriär: antal som väntar på godkännande + senaste svar eller intervju */
  function careerCard() {
    if (!CAR.ready) return '<button class="g pulse car" data-go="ke:oversikt">' + lab('Karriär') + '<span class="sm">' + (CAR.err ? 'Kunde inte hämta karriärdata' : 'Hämtar…') + '</span></button>';
    const ct = C.careerToday(liveJobs()), ca = C.careerToday(liveJobs().filter((j) => !notOpportunity(j)));
    const n = ca.wait.length;
    let line = '';
    if (ct.iv.length) line = '<span class="sm ok">Intervju idag · ' + esc(ct.iv[0].employer || ct.iv[0].title || '') + '</span>';
    else {
      const ev = [];
      realJobs().forEach((j) => {
        if (isYmd(j.interviewAt)) ev.push({ d: j.interviewAt.slice(0, 10), t: (j.interviewAt.slice(0, 10) >= todayStr() ? 'Intervju ' : 'Intervju gjord · ') + C.dshort(j.interviewAt), j });
        if (isYmd(j.responseAt)) ev.push({ d: j.responseAt.slice(0, 10), t: (C.JSTATL[j.status] && C.RESPONDED.indexOf(j.status) >= 0 ? C.JSTATL[j.status] : 'Svar') + ' · ' + C.dshort(j.responseAt), j });
      });
      ev.sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0));
      if (ev.length) line = '<span class="sm ok">' + esc(ev[0].t) + ' · ' + esc(ev[0].j.employer || ev[0].j.title || '') + '</span>';
    }
    return '<button class="g pulse car" data-go="ke:oversikt">' + lab('Karriär') + '<span class="big mono">' + n + '</span><span class="sm">' + (n ? (n === 1 ? ' ansökan väntar' : ' ansökningar väntar') + ' på ditt godkännande' : ' inget att godkänna') + '</span>' + line + '</button>';
  }

  /* ---------- Att se fram emot ---------- */
  const AHEAD_KINDS = [['lopp', 'Lopp'], ['resa', 'Resa'], ['konsert', 'Konsert eller event'], ['fest', 'Fest eller kalas'], ['ovrigt', 'Övrigt']];
  const AHEAD_ICON = { lopp: '🏃', resa: '✈️', konsert: '🎤', fest: '🎉', ovrigt: '✨' };
  function daysTo(d) { const a = new Date(); a.setHours(0, 0, 0, 0); const p = String(d).slice(0, 10).split('-').map(Number); return Math.round((new Date(p[0], p[1] - 1, p[2]) - a) / 864e5); }
  function aheadList() {
    return (S.ahead || []).filter((a) => isYmd(a.date)).slice().sort((a, b) => (a.date + (a.time || '') < b.date + (b.time || '') ? -1 : 1));
  }
  function aheadUpcoming() { return aheadList().filter((a) => daysTo(a.date) >= 0); }
  function daysTxt(n) { return n === 0 ? 'Idag!' : n === 1 ? 'Imorgon' : n < 0 ? 'Klart' : n + ' dagar kvar'; }
  function aheadWhen(a) {
    const p = a.date.split('-').map(Number), d = new Date(p[0], p[1] - 1, p[2]);
    return d.toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'long', year: p[0] === new Date().getFullYear() ? undefined : 'numeric' }) + (a.time ? ' kl ' + a.time : '');
  }
  function runsSince(from) {
    return S.workouts.filter((w) => isYmd(w.date) && w.date >= from && /löp|spring|jogg|run/i.test(String(w.what || ''))).length;
  }
  function aheadRow(a) {
    const n = daysTo(a.date), past = n < 0;
    const sub = [aheadWhen(a), a.place, a.distance].filter(Boolean).map(esc).join(' · ');
    let extra = '';
    if (a.kind === 'lopp' && !past) {
      const r = runsSince(a.added || todayStr());
      extra = '<small class="ah-run">' + (r ? r + (r === 1 ? ' löppass' : ' löppass') + ' loggade sedan du lade in loppet' : 'Inga löppass loggade än. Logga dem under Hälsa › Gym.') + '</small>';
    }
    return '<button class="row ahead' + (past ? ' past' : '') + '" data-edit="ahead:' + esc(a.id) + '"><span class="ah-ic" aria-hidden="true">' + (AHEAD_ICON[a.kind] || '✨') + '</span><span class="main"><b>' + esc(a.title) + '</b><small>' + sub + '</small>' + extra + '</span><span class="ah-d mono' + (n >= 0 && n <= 14 ? ' soon' : '') + '">' + (past ? '✓' : n === 0 ? 'Idag' : n) + (n > 0 ? '<small>dagar</small>' : '') + '</span></button>';
  }
  function aheadCard() {
    const up = aheadUpcoming(), done = aheadList().filter((a) => daysTo(a.date) < 0).reverse().slice(0, 3);
    const body = up.length ? up.map(aheadRow).join('') : empty('Lägg in lopp, resor, konserter och annat du ser fram emot, så räknar appen ner dagarna.');
    return card('Att se fram emot', body + (done.length ? '<div class="ah-done"><small class="muted">Klart</small>' + done.map(aheadRow).join('') + '</div>' : ''), link('data-add="ahead"', 'Lägg till'), 'ahead-card');
  }
  /* hemskärm: närmaste som kommer */
  function aheadHome() {
    const up = aheadUpcoming();
    if (!up.length) return '<button class="g ahd" data-go="mal:mal">' + lab('Att se fram emot') + '<span class="sm">Lägg in något att jaga mot, till exempel ett lopp.</span></button>';
    const a = up[0], n = daysTo(a.date);
    return '<button class="g ahd" data-go="mal:mal">' + lab('Att se fram emot') + '<span class="big mono">' + (n === 0 ? 'Idag' : n) + (n > 0 ? '<span class="unit"> dagar</span>' : '') + '</span><span class="sm"><b>' + (AHEAD_ICON[a.kind] || '✨') + ' ' + esc(a.title) + '</b></span><span class="sm muted">' + esc(aheadWhen(a)) + (up.length > 1 ? ' · +' + (up.length - 1) + ' till' : '') + '</span></button>';
  }

  /* 9. sömn ikväll (samma logik som Hälsa › Sömn) */
  function sleepCard() {
    const p = C.sleepPlan(new Date());
    const flags = (p.short ? '<span class="pill hi">Kort natt</span>' : '') + (p.forced ? '<span class="pill mid">Tidig morgon</span>' : '');
    return '<button class="g slp" data-go="halsa:somn">' + lab('Sömn ikväll') + '<span class="slp-t mono">' + esc(p.bed) + ' <span class="arr">→</span> ' + esc(p.wake) + '</span><span class="sm">' + esc(fmtH(p.hrs)) + ' · ' + (p.first ? 'du börjar ' + esc(p.first.start) : 'vanlig väcktid') + '</span>' + (flags ? '<span class="pills left">' + flags + '</span>' : '') + '</button>';
  }
  function todayCard() {
    const now = new Date(), evs = C.eventsOn(now), t = nowHM();
    if (!evs.length) return '';
    return '<section class="g full agenda"><div class="g-head">' + lab('Idag · ' + evs.length + (evs.length === 1 ? ' sak' : ' saker')) + '<span class="g-acts">' + link('data-add="event" data-date="' + todayStr() + '"', 'Lägg till') + '</span></div>' + evs.map((e) => evRow(e, !!e.end && e.end < t)).join('') + '</section>';
  }
  function viewHemIdag() {
    let h = '';
    if (S.sample) h += sampleBanner();
    h += '<div class="hgrid">' + heroCard() + weatherCard() + tiktokHome() + weekCard() + econCards() + payCard() + moneyCard() + tasksCard() + careerCard() + aheadHome() + sleepCard() + todayCard() + '</div>';
    return h;
  }
  function viewHemVecka() {
    const mon = parse(ui.week), end = addDays(mon, 6), today = todayStr();
    const lbl = mon.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }) + ' – ' + end.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });
    const wk = { jobb: 0, train: 0, rec: 0 };
    let days = '';
    for (let i = 0; i < 7; i++) {
      const d = addDays(mon, i), evs = C.eventsOn(d);
      evs.forEach((e) => { if (e.cat === 'jysk' || e.cat === 'medley') wk.jobb += C.hours(e); if (e.cat === 'train') wk.train++; if (e.cat === 'rec') wk.rec++; });
      days += '<button class="day' + (ymd(d) === ui.day ? ' sel' : '') + (ymd(d) === today ? ' today' : '') + '" data-day="' + ymd(d) + '" aria-label="' + esc(dayName(d)) + '"><small>' + WD[i] + '</small><b>' + d.getDate() + '</b><span class="dots">' + evs.slice(0, 4).map((e) => '<i class="c-' + esc(e.cat) + '"></i>').join('') + '</span></button>';
    }
    let h = '<section class="card"><div class="navbar"><button class="iconbtn" data-week="-1" aria-label="Förra veckan">' + svg('back') + '</button><button class="lbl" data-week="0">' + esc(lbl) + '</button><button class="iconbtn" data-week="1" aria-label="Nästa vecka">' + svg('chev') + '</button></div><div class="days">' + days + '</div>' +
      '<div class="stats3"><div><b>' + fmtH(wk.jobb) + '</b><small>jobb</small></div><div><b>' + wk.train + '</b><small>träningspass</small></div><div><b>' + wk.rec + '</b><small>inspelningar</small></div></div><div class="small muted center">Jobbtimmar räknas utan rast.</div></section>';
    const sel = parse(ui.day), evs2 = C.eventsOn(sel), isToday = ui.day === today;
    const t = nowHM();
    h += card('<span class="cap">' + esc(dayName(sel)) + '</span>', evs2.length ? evs2.map((e) => evRow(e, isToday && !!e.end && e.end < t)).join('') : empty('Inget planerat. Lägg till jobb, träning eller en inspelning.'), link('data-add="event" data-date="' + ui.day + '"', 'Lägg till'));
    const di = Math.round((sel - parse(today)) / 864e5);
    const rem = C.dayTasks('remind', sel, di === 0 ? 0 : 1), todo = C.dayTasks('todo', sel, di === 0 ? 0 : 1);
    if (rem.length || todo.length) h += card('Påminnelser och att göra', rem.concat(todo).map(taskRow).join(''), link('data-add="remind" data-date="' + ui.day + '"', 'Lägg till'));
    h += sleepMini(sel, di === 0 ? 'Sömn ikväll' : 'Natten mot ' + addDays(sel, 1).toLocaleDateString('sv-SE', { weekday: 'long' }));
    return h;
  }
  function sampleBanner() { return '<div class="banner"><span>Delar av det här är exempeldata. Byt ut den mot dina egna uppgifter.</span><button class="btn small" data-act="clearSample">Rensa exempel</button></div>'; }

  /* =========================================================
     KARRIÄR & EKONOMI
     ========================================================= */
  function careerGuard() {
    if (CAR.err) return '<div class="banner"><span>' + esc(CAR.err) + '</span><button class="btn small" data-act="reloadCareer">Försök igen</button></div>';
    if (!CAR.ready) return card('', empty('Hämtar karriärdata…'));
    return '';
  }
  function viewKeOversikt() {
    let h = careerGuard();
    const J = realJobs(), today = todayStr();
    if (CAR.ready) {
      const wait = J.filter((j) => j.status === 'awaiting_approval' && !notOpportunity(j)).sort(C.byField('deadline'));
      h += card('Väntar på ditt godkännande' + (wait.length ? '<span class="count">' + wait.length + '</span>' : ''), wait.length ? wait.map((j) => jobRow(j, { noStatus: true })).join('') + '<div class="small muted note">Inget skickas utan att du godkänner. Du skickar själv och markerar sedan ansökan som inskickad.</div>' : empty('Inga ansökningar väntar på dig.'), '', wait.length ? 'accent' : '');
      const open = J.filter((j) => !C.CLOSED[j.status]);
      const dls = open.filter((j) => isYmd(j.deadline) && j.deadline >= today && !j.submittedAt && j.priority !== 'not_eligible' && j.status !== 'awaiting_approval' && !notOpportunity(j)).sort(C.byField('deadline'));
      h += card('Kommande deadlines', dls.length ? dls.slice(0, 4).map(jobRow).join('') + (dls.length > 4 ? '<button class="more" data-seg="keSeg:jobb">Visa alla jobb</button>' : '') : empty('Inga kommande deadlines.'));
      const rep = CAR.reps.filter((r) => !r.test)[0] || CAR.reps[0];
      if (rep) {
        const c = rep.counts || {};
        h += card('Dagsrapport <span class="h-sub">' + esc(C.dshort(rep.date)) + (rep.test ? ' (test)' : '') + '</span>',
          '<div class="stats3"><div><b>' + esc(c.newFound || 0) + '</b><small>nya jobb</small></div><div><b>' + esc(c.relevant || 0) + '</b><small>relevanta</small></div><div><b>' + esc(c.high || 0) + '</b><small>hög prioritet</small></div></div>' +
          (rep.summary ? '<p class="body-text">' + esc(rep.summary) + '</p>' : ''), link('data-act="report"', 'Hela rapporten'));
      } else h += card('Dagsrapport', empty('Ingen dagsrapport ännu. Den dagliga sökningen fyller på här när den är aktiverad.'));
      // övrigt från gamla översikten, visas bara när det finns något
      h += jobSection('Intervjuer', J.filter((j) => isYmd(j.interviewAt) && j.interviewAt >= today).sort(C.byField('interviewAt')), '');
      h += jobSection('Uppföljning', open.filter((j) => isYmd(j.followUpAt) && j.followUpAt <= ymd(addDays(new Date(), 3))).sort(C.byField('followUpAt')), '');
      h += jobSection('Senaste svar från arbetsgivare', J.filter((j) => isYmd(j.responseAt)).sort((a, b) => (a.responseAt < b.responseAt ? 1 : -1)).slice(0, 5), '');
    }
    // pengar
    const E = C.econMonth(todayStr().slice(0, 7)), B = S.buffer;
    h += '<button class="card tapcard" data-seg="keSeg:ekonomi"><span class="card-head"><h2>Lön ' + esc(E.pd.toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' })) + '</h2>' + svg('chev', 'chev') + '</span><span class="big">' + (E.PO.net > 0 ? kr(E.PO.net) : '–') + '</span><span class="small muted">' + (E.PO.net > 0 ? (E.PO.manual ? 'Belopp du har skrivit in själv.' : 'Efter skatt, för arbete i ' + esc(monthName(E.PO.from)) + '.') : 'Inga pass inlagda för ' + esc(monthName(E.PO.from)) + '.') + '</span>' +
      (B.target > 0 ? '<span class="sub-head"><span>Buffert</span><span class="muted">' + kr(B.saved) + ' av ' + kr(B.target) + '</span></span><span class="bar"><i style="width:' + C.pct(B.saved, B.target) + '%"></i></span>' : '') + '</button>';
    if (CAR.ready) {
      const sp = CAR.emps.filter((e) => e.spontaneous);
      if (sp.length) h += card('Möjliga spontanansökningar', sp.slice(0, 6).map(empRow).join(''));
      h += '<div class="linklist"><button class="row" data-sub="arb"><span class="main"><b>Arbetsgivare</b><small>' + CAR.emps.length + ' st</small></span>' + svg('chev', 'chev') + '</button>' +
        '<button class="row" data-sub="stat"><span class="main"><b>Statistik</b><small>Från sökning till ansökan, per månad, kategori och CV</small></span>' + svg('chev', 'chev') + '</button>' +
        '<button class="row" data-act="export"><span class="main"><b>Exportera all data</b><small>JSON-fil med allt i appen</small></span>' + svg('chev', 'chev') + '</button></div>';
    }
    return h;
  }
  function viewKeJobb() {
    let h = careerGuard(); if (!CAR.ready) return h;
    const pr = [['', 'Alla'], ['high', 'Hög'], ['medium', 'Medel'], ['low', 'Låg'], ['not_eligible', 'Ej behörig']];
    const J = liveJobs().filter((j) => (!ui.cprio || j.priority === ui.cprio) && (!ui.ccat || j.category === ui.ccat));
    J.sort((a, b) => { const ca = C.CLOSED[a.status] ? 1 : 0, cb = C.CLOSED[b.status] ? 1 : 0; if (ca !== cb) return ca - cb; return (C.scoreOf(b) - C.scoreOf(a)) || ((b.discoveredAt || '') > (a.discoveredAt || '') ? 1 : -1); });
    h += '<div class="filters"><div class="chips">' + pr.map((p) => '<button class="chip" data-cprio="' + p[0] + '" aria-pressed="' + (ui.cprio === p[0]) + '">' + p[1] + '</button>').join('') + '</div>' +
      '<label class="sr" for="ccat">Kategori</label><select id="ccat" class="select">' + '<option value="">Alla kategorier</option>' + C.CCATS.map((c) => '<option value="' + c[0] + '"' + (ui.ccat === c[0] ? ' selected' : '') + '>' + esc(c[1]) + '</option>').join('') + '</select></div>';
    const JA = J.filter((j) => !notOpportunity(j)), JI = J.filter(notOpportunity);
    h += card(JA.length + ' jobb', JA.length ? JA.map((j) => jobRow(j, { del: true })).join('') : empty(JI.length ? 'Inga aktiva jobb matchar filtret.' : 'Inga jobb matchar filtret.'), link('data-act="addjob"', 'Lägg till jobb'));
    h += inactiveGroup(JI, { del: true });
    const nd = CAR.jobs.filter((j) => j.dismissed).length;
    if (nd) h += '<div class="center">' + link('data-act="dismissed"', 'Borttagna (' + nd + ')') + '</div>';
    return h;
  }
  function viewKeAns() {
    let h = careerGuard(); if (!CAR.ready) return h;
    const order = C.JSTAT.slice(3);
    const JALL = liveJobs().filter((j) => order.some((s) => s[0] === j.status));
    const J = JALL.filter((j) => !notOpportunity(j)), JI = JALL.filter(notOpportunity);
    if (!JALL.length) return h + card('', empty('Inga ansökningar ännu. När ett jobb får status "Väntar på ditt godkännande" hamnar det här.'));
    const counts = order.map((s) => [s, J.filter((j) => j.status === s[0]).length]).filter((x) => x[1]);
    h += '<div class="statusstrip">' + counts.map((x) => '<span><b>' + x[1] + '</b><small>' + esc(x[0][1]) + '</small></span>').join('') + '</div>';
    return h + order.map((s) => { const g = J.filter((j) => j.status === s[0]); return g.length ? jobSection(s[1] + ' (' + g.length + ')', g, '') : ''; }).join('') + inactiveGroup(JI);
  }
  function viewKeArb() {
    const E = CAR.emps.slice().sort((a, b) => ((b.spontaneous ? 1 : 0) - (a.spontaneous ? 1 : 0)) || ((b.jobsSeen || 0) - (a.jobsSeen || 0)) || ((a.name || '') < (b.name || '') ? -1 : 1));
    return careerGuard() + card(E.length + ' arbetsgivare', E.length ? E.map(empRow).join('') : empty('Arbetsgivare läggs till automatiskt när jobb hittas.'));
  }
  function viewKeStat() {
    let h = careerGuard(); if (!CAR.ready) return h;
    const J = realJobs(), yr = ui.cyear;
    const f = [['Hittade', J.length], ['Granskade', J.filter((j) => !!j.reviewedAt).length], ['Rekommenderade', J.filter(C.jRec).length], ['Godkända av dig', J.filter((j) => !!j.approvedAt).length], ['Inskickade', J.filter((j) => !!j.submittedAt).length]];
    const mx = Math.max(1, f[0][1]);
    h += card('Från sökning till ansökan', f.map((x) => '<div class="sub-head"><span>' + x[0] + '</span><b class="tnum">' + x[1] + '</b></div><div class="bar"><i style="width:' + C.pct(x[1], mx) + '%"></i></div>').join('') + '<div class="small muted note">Varje jobb räknas en gång per steg. Inskickad räknas bara när du själv har markerat ansökan som inskickad.</div>');
    const years = {}; years[String(new Date().getFullYear())] = 1;
    J.forEach((j) => { if (isYmd(j.discoveredAt)) years[j.discoveredAt.slice(0, 4)] = 1; if (isYmd(j.submittedAt)) years[j.submittedAt.slice(0, 4)] = 1; });
    const inY = (s) => isYmd(s) && (yr === 'all' || s.slice(0, 4) === yr);
    const found = J.filter((j) => inY(j.discoveredAt)), sub = J.filter((j) => inY(j.submittedAt));
    const resp = sub.filter((j) => isYmd(j.responseAt) || C.RESPONDED.indexOf(j.status) >= 0);
    const inter = sub.filter((j) => isYmd(j.interviewAt) || C.INTERVIEWED.indexOf(j.status) >= 0);
    const rej = sub.filter((j) => j.status === 'rejected'), off = sub.filter((j) => j.status === 'offer' || j.status === 'accepted');
    const days = sub.filter((j) => isYmd(j.responseAt)).map((j) => (parse(j.responseAt.slice(0, 10)) - parse(j.submittedAt.slice(0, 10))) / 864e5);
    const rate = (a, b) => (b ? Math.round(a / b * 100) + ' %' : '–');
    h += '<div class="filters"><label class="sr" for="cyear">Period</label><select id="cyear" class="select"><option value="all"' + (yr === 'all' ? ' selected' : '') + '>Alla år</option>' + Object.keys(years).sort().reverse().map((y) => '<option value="' + y + '"' + (yr === y ? ' selected' : '') + '>' + y + '</option>').join('') + '</select></div>';
    h += card('Resultat', '<div class="grid3">' + [['Hittade', found.length], ['Inskickade', sub.length], ['Svar', rate(resp.length, sub.length)], ['Intervjuer', rate(inter.length, sub.length)], ['Avslag', rate(rej.length, sub.length)], ['Erbjudanden', off.length]].map((x) => '<div class="num"><small>' + x[0] + '</small><b>' + x[1] + '</b></div>').join('') + '</div>' +
      '<div class="small muted note">Svar, intervjuer och avslag räknas som andel av inskickade ansökningar.' + (days.length ? ' Snittid till svar: ' + Math.round(days.reduce((a, b) => a + b, 0) / days.length) + ' dagar.' : '') + ' Testposter räknas inte.</div>');
    const tbl = (head, rows) => '<div class="tblwrap"><table class="tbl"><thead><tr>' + head.map((x) => '<th>' + x + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((x) => '<td>' + esc(x) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
    if (yr !== 'all') {
      const MN = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'], mrows = [];
      for (let m = 1; m <= 12; m++) {
        const key = yr + '-' + pad(m);
        const cnt = (k) => J.filter((j) => isYmd(j[k]) && j[k].slice(0, 7) === key).length;
        mrows.push([MN[m - 1], cnt('discoveredAt'), cnt('submittedAt'), cnt('interviewAt')]);
      }
      h += card('Per månad', tbl(['Månad', 'Hittade', 'Inskickade', 'Intervjuer'], mrows));
    }
    const crows = C.CCATS.map((c) => { const fc = found.filter((j) => j.category === c[0]).length, sc = sub.filter((j) => j.category === c[0]); return [c[1], fc, sc.length, sc.filter((j) => C.INTERVIEWED.indexOf(j.status) >= 0 || isYmd(j.interviewAt)).length]; }).filter((r) => r[1] || r[2]);
    if (crows.length) h += card('Per kategori', tbl(['Kategori', 'Hittade', 'Inskickade', 'Intervjuer'], crows));
    const cv = {}; sub.forEach((j) => { const k = j.cvVersion || 'Ej angiven'; cv[k] = cv[k] || [0, 0, 0]; cv[k][0]++; if (isYmd(j.responseAt) || C.RESPONDED.indexOf(j.status) >= 0) cv[k][1]++; if (isYmd(j.interviewAt) || C.INTERVIEWED.indexOf(j.status) >= 0) cv[k][2]++; });
    const cvr = Object.keys(cv).map((k) => [k, cv[k][0], cv[k][1], cv[k][2]]);
    if (cvr.length) h += card('Per CV-version', tbl(['CV', 'Inskickade', 'Svar', 'Intervjuer'], cvr));
    const reps = CAR.reps.filter((r) => !r.test && inY(r.date)).slice(0, 14);
    if (reps.length) h += card('Senaste dagsrapporter', tbl(['Datum', 'Nya', 'Relevanta', 'Hög prio'], reps.map((r) => { const c = r.counts || {}; return [C.dshort(r.date), c.newFound || 0, c.relevant || 0, c.high || 0]; })));
    h += card('Säkerhetskopia', '<div class="small muted">Sparar all data i appen, både karriärdata och resten, som en JSON-fil.</div><div class="btns"><button class="btn ghost" data-act="export">Exportera all data</button></div>');
    return h;
  }

  const monthName = (s) => { const p = s.split('-'); return new Date(+p[0], +p[1] - 1, 1).toLocaleDateString('sv-SE', { month: 'long' }); };
  /* Rörliga utgifter: enskilda köp, jämförelse med förra månaden och varningar */
  function spendCard(ym, life) {
    const M = C.spendMonth(ym, life), shortM = (s) => monthName(s).slice(0, 3);
    let b = '<div class="grid2"><div class="num"><small>Lagt i ' + esc(monthName(ym)) + '</small><b>' + kr(M.total) + '</b></div><div class="num"><small>Lagt i ' + esc(monthName(M.prevYm)) + '</small><b>' + kr(M.prevTotal) + '</b></div></div>';
    if (M.prevTotal > 0 && M.total > 0) {
      const d = M.total - M.prevTotal;
      b += '<div class="small muted">' + (d === 0 ? 'Samma som förra månaden.' : (d > 0 ? kr(d) + ' mer' : kr(-d) + ' mindre') + ' än förra månaden.') + '</div>';
    }
    if (M.total > 0) b += '<div class="small muted">Extra, sådant du hade klarat dig utan: ' + kr(M.extra) + (life > 0 ? ' · ' + Math.round(M.total / life * 100) + ' % av vardag och fickpengar' : '') + '</div>';
    if (M.warn.length) b += '<div class="sp-warn">' + M.warn.map((w) => '<div class="sp-w ' + w.lvl + '"><span class="pill ' + w.lvl + '">' + (w.lvl === 'hi' ? 'Varning' : 'Obs') + '</span><span>' + esc(w.txt) + '</span></div>').join('') + '</div>';
    if (M.cats.length) {
      b += '<div class="sec-title">Per kategori</div>' + M.cats.map((c) => {
        const sub = [c.prev ? 'förra månaden ' + kr(c.prev) : 'inget förra månaden', c.limit ? 'gräns ' + kr(c.limit) : ''].filter(Boolean).join(' · ');
        return '<div class="row static sp-cat"><span class="main"><b>' + esc(c.label) + '</b><small>' + esc(sub) + '</small><span class="bar"><i style="width:' + C.pct(c.sum, c.limit || M.total) + '%' + (c.limit && c.sum > c.limit ? ';background:var(--crit)' : '') + '"></i></span></span><span class="amt">' + kr(c.sum) + '</span></div>';
      }).join('');
    }
    const tr = C.spendTrend(ym, 6), mx = Math.max.apply(null, tr.map((t) => t.total));
    if (mx > 0) b += '<div class="sec-title">Senaste 6 månaderna</div><div class="sp-trend" role="img" aria-label="' + esc(tr.map((t) => monthName(t.ym) + ' ' + kr(t.total)).join(', ')) + '">' + tr.map((t) => '<span class="sp-col' + (t.ym === ym ? ' cur' : '') + '"><small>' + (t.total ? esc(Math.round(t.total).toLocaleString('sv-SE')) : '') + '</small><i style="height:' + Math.max(t.total ? 4 : 0, Math.round(t.total / mx * 100)) + '%"></i><small>' + esc(shortM(t.ym)) + '</small></span>').join('') + '</div>';
    b += '<div class="sec-title">Köp i ' + esc(monthName(ym)) + '</div>' + (M.list.length ? M.list.map((x) => '<button class="row" data-edit="spend:' + esc(x.id) + '"><span class="main"><b>' + esc(x.name) + exTag(x) + '</b><small>' + esc(C.dshort(x.date)) + ' · ' + esc(C.SPCAT[x.cat] || 'Övrigt') + (x.kind === 'extra' ? ' · extra' : '') + (x.note ? ' · ' + esc(x.note) : '') + '</small></span><span class="amt">' + kr(x.amount) + '</span></button>').join('') : empty('Inga köp inlagda för ' + esc(monthName(ym)) + '. Lägg in dem här, eller berätta för Claude vad du har köpt.'));
    b += '<div class="btns"><button class="btn ghost" data-add="spend">Lägg till köp</button><button class="btn ghost" data-edit="spendlim:l">Gränser</button></div>';
    return card('Rörliga utgifter', b);
  }
  function viewKeEkonomi() {
    const ym = ui.month, E = C.econMonth(ym), P = S.pay, B = S.buffer, PO = E.PO, R = E.R, Rcur = E.Rcur, A = E.A;
    const label = new Date(E.y, E.mo, 1).toLocaleDateString('sv-SE', { month: 'long', year: 'numeric' });
    const dstr = (d) => d.toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' });
    const prow = (t, sub, amt) => '<div class="row static"><span class="main"><b>' + esc(t) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span><span class="amt">' + amt + '</span></div>';
    let h = S.sample ? sampleBanner() : '';
    h += '<section class="card"><div class="navbar"><button class="iconbtn" data-month="-1" aria-label="Förra månaden">' + svg('back') + '</button><button class="lbl cap" data-month="0">' + esc(label) + '</button><button class="iconbtn" data-month="1" aria-label="Nästa månad">' + svg('chev') + '</button></div>';
    h += '<div class="eyebrow mt">Lön som betalas ut ' + esc(dstr(E.pd)) + '</div>';
    if (PO.net > 0) {
      h += '<div class="big">' + kr(PO.net) + '</div><div class="small muted">' + (PO.manual ? 'Belopp du har skrivit in själv.' : 'Efter skatt, för arbete i ' + esc(monthName(PO.from)) + '.') + '</div>';
      if (!PO.manual && R.shifts) {
        let b = '';
        if (R.jn > 0) b += prow('Jysk, ordinarie tid', fmtH(R.jn) + ' × ' + P.jRate + ' kr', kr(R.jnPay));
        if (R.jo > 0) b += prow('Jysk, OB', fmtH(R.jo) + ' med OB-tillägg (vardag efter 18:15 +50/70 %, lördag efter 12, söndag och röda dagar +' + P.jOb + ' %)', kr(R.joPay));
        if (R.mh > 0) b += prow('Medley', fmtH(R.mh) + ' × ' + P.mRate + ' kr', kr(R.mPay));
        if (R.jVacPay > 0) b += prow('Semesterersättning Jysk', P.vac + ' %', kr(R.jVacPay));
        if (R.mVacPay > 0) b += prow('Semesterersättning Medley', P.mVac + ' %', kr(R.mVacPay));
        b += prow('Före skatt', '', kr(R.gross + R.vacPay));
        if (R.jTax > 0) b += prow('Skatt Jysk', P.tax + ' %', '−' + kr(R.jTax));
        if (R.mTax > 0) b += prow('Skatt Medley', (P.mTax == null ? P.tax : P.mTax) + ' % (sidoinkomst)', '−' + kr(R.mTax));
        if (R.other) b += prow('Övrig inkomst', '', kr(R.other));
        h += '<details class="calc"><summary>Så räknas det (' + R.shifts + ' pass)</summary>' + b + '</details>';
      }
    } else {
      h += '<div class="empty">Den här lönen gäller arbete i ' + esc(monthName(PO.from)) + ', och inga pass är inlagda för den månaden. Skriv in beloppet när du vet det, eller lägg in passen under Hem › Vecka.</div>';
    }
    h += '<div class="btns"><button class="btn ghost" ' + (PO.manual ? 'data-edit="payin:' + esc(PO.manual.id) + '"' : 'data-add="payin" data-ym="' + ym + '"') + '>' + (PO.manual ? 'Ändra belopp' : 'Ange belopp själv') + '</button><button class="btn ghost" data-edit="pay:p">Lönuppgifter</button></div>';
    h += '<div class="small muted note">' + (Rcur.shifts ? 'Intjänat i ' + esc(monthName(ym)) + ': ' + kr(Rcur.net) + ' efter skatt (' + fmtH(Rcur.jn + Rcur.jo + Rcur.mh) + '), betalas ut ' + esc(dstr(E.npd)) + '.' : 'Inga pass inlagda för ' + esc(monthName(ym)) + ' ännu.') + ' Rast och skatt är antaganden, ändra under Lönuppgifter.</div></section>';

    const pc = (v) => (A.left > 0 ? Math.round(v / A.left * 100) + ' % av det som är kvar' : '');
    const arow = (t, sub, amt, col) => '<div class="row static"><i class="dot" style="background:' + col + '"></i><span class="main"><b>' + esc(t) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span><span class="amt">' + kr(amt) + '</span></div>';
    const sp = S.split;
    let ab = '<div class="grid2"><div class="num"><small>Fasta utgifter</small><b>' + kr(E.fixedSum) + '</b></div><div class="num"><small>Kvar efter fasta</small><b>' + kr(A.left) + '</b></div></div>';
    if (A.left > 0) ab += '<div class="alloc">' + [[A.buf, 'var(--c-buf)'], [A.life, 'var(--c-life)'], [A.inv, 'var(--c-inv)']].map((s) => '<i style="flex:' + Math.round(s[0]) + ' 1 0;background:' + s[1] + '"></i>').join('') + '</div>';
    ab += arow('Buffert', pc(A.buf), A.buf, 'var(--c-buf)') + arow('Vardag och fickpengar', pc(A.life), A.life, 'var(--c-life)') + arow('Investera', pc(A.inv), A.inv, 'var(--c-inv)');
    ab += '<div class="small muted note">' + (A.actual ? 'Så här fördelades pengarna som har kommit in den här månaden. ' : '') + (A.phase === 1 ? 'Steg 1: bygg buffert till ' + kr(B.target) + '. Fördelning ' + esc(sp.b1) + ' / ' + esc(sp.l1) + ' / ' + esc(sp.i1) + '.' : 'Steg 2: bufferten är nådd. Fördelning ' + esc(sp.b2) + ' / ' + esc(sp.l2) + ' / ' + esc(sp.i2) + '.') + (A.over > 0 ? ' ' + kr(A.over) + ' som översteg buffertmålet går till investering.' : '') + '</div>';
    h += card('Så fördelas lönen', ab, link('data-edit="split:s"', 'Ändra'));

    const V = C.moneyView();
    let bb = '<div><b class="big md">' + kr(V.saved) + '</b> <span class="muted">av ' + kr(B.target) + '</span></div><div class="bar"><i style="width:' + C.pct(B.saved, B.target) + '%"></i></div>' +
      '<div class="small muted">' + (E.remaining <= 0 ? 'Målet är nått.' : (A.buf > 0 ? 'Med lönen i ' + esc(monthName(ym)) + ' (' + kr(A.buf) + ' till buffert) är du framme om ungefär ' + Math.ceil(E.remaining / A.buf) + ' löner.' : 'Lägg in lön eller pass så räknar jag ut när du är framme.')) + '</div>';
    const cym = C.checkYm() || todayStr().slice(0, 7);
    bb += '<div class="btns"><button class="btn" data-act="checkin" data-ym="' + esc(cym) + '">' + (C.checkedIn(cym) ? 'Stäm av ' + esc(monthName(cym)) + ' igen' : 'Stäm av ' + esc(monthName(cym))) + '</button></div>';
    if (V.log.length) bb += '<div class="sec-title">Historik</div><div class="mlog">' + V.log.slice(0, 6).map((x) => '<div class="row static"><span class="main"><b>' + esc(C.MLOGL[x.kind] || x.kind) + '</b><small>' + esc(C.dshort(x.date)) + (x.note ? ' · ' + esc(x.note) : '') + '</small></span><span class="amt ' + (x.kind === 'buf_out' ? 'neg' : 'pos') + '">' + (x.kind === 'buf_out' ? '−' : '+') + kr(x.amount) + '</span></div>').join('') + '</div>';
    h += card('Buffert', bb, link('data-edit="buffer:b"', 'Korrigera'));
    let ib = '<div class="grid2"><div class="num"><small>Investerat i fonder</small><b>' + kr(V.funds) + '</b></div><div class="num"><small>Fondernas värde nu</small><b>' + (V.value != null ? kr(V.value) : '–') + '</b></div></div>';
    if (V.ret != null) ib += '<div class="chg ' + (V.ret >= 0 ? 'up' : 'down') + '">' + (V.ret >= 0 ? '▲ +' : '▼ −') + kr(Math.abs(V.ret)) + ' (' + pctFmt(Math.abs(V.retPct)) + ') sedan start</div>';
    if (V.unplaced > 0) ib += '<div class="grid2"><div class="num"><small>Ej placerat på ISK</small><b>' + kr(V.unplaced) + '</b></div><div class="num"><small>Totalt på Avanza</small><b>' + kr(V.total) + '</b></div></div><div class="small muted">' + kr(V.unplaced) + ' ligger som pengar på ISK-kontot. Lägg in fonderna under Innehav när du har köpt.</div>';
    ib += V.holdings.length ? '<div class="sec-title">Innehav</div>' + V.holdings.map((x) => '<button class="row" data-edit="holding:' + esc(x.id) + '"><span class="main"><b>' + esc(x.name) + exTag(x) + '</b><small>' + esc([C.HKINDS.filter((k) => k[0] === x.kind).map((k) => k[1])[0], x.acct, x.valueAt ? 'värde ' + C.dshort(x.valueAt) : ''].filter(Boolean).join(' · ')) + '</small></span><span class="amt">' + (+x.value > 0 ? kr(x.value) : '–') + '</span></button>').join('') : empty('Lägg in dina fonder och aktier så ser du värdet här och på startsidan.');
    ib += '<div class="small muted note">Planerat av lönen i ' + esc(monthName(ym)) + ': ' + kr(A.inv) + ' i indexfonder och aktier. Investeringar tas aldrig ut, de ska bara växa.</div>';
    h += card('Investeringar', ib, link('data-add="holding"', 'Lägg till'));

    h += spendCard(ym, A.life);

    const groups = C.GROUPS.filter((g) => S.fixed.some((f) => f.group === g));
    const subs = E.fx.filter((f) => f.group === 'Abonnemang');
    h += card('Fasta utgifter och abonnemang', (subs.length ? '<div class="small muted">' + subs.length + ' abonnemang = ' + kr(C.sum(subs, 'amount') * 12) + ' per år.</div>' : '') +
      (groups.length ? groups.map((g) => {
        const items = S.fixed.filter((f) => f.group === g), act = items.filter((f) => !f.from || f.from <= E.endStr);
        return '<div class="sec-title">' + esc(g) + ' · ' + kr(C.sum(act, 'amount')) + '</div>' + items.map((f) => {
          const off = f.from && f.from > E.endStr;
          return '<button class="row" data-edit="fixed:' + esc(f.id) + '"><span class="main"><b>' + esc(f.name) + exTag(f) + '</b><small>' + (off ? 'Börjar dras ' + esc(C.fdate(f.from)) : (f.day ? 'Dras den ' + esc(f.day) + ':e' : 'Dras varje månad')) + '</small></span><span class="amt' + (off ? ' muted' : '') + '">' + kr(f.amount) + '</span></button>';
        }).join('');
      }).join('') : empty('Lägg in hyra, abonnemang och annat som dras varje månad.')), link('data-add="fixed"', 'Lägg till'));

    const perH = P.jRate * (1 - P.tax / 100);
    const wishes = S.wishes.filter((w) => !w.done).sort((a, b) => a.prio - b.prio || a.cost - b.cost);
    h += card('Önskelista, är det värt det?', wishes.length ? wishes.map((w) => {
      const share = [perH > 0 ? '≈ ' + fmtH(w.cost / perH) + ' arbete efter skatt' : '', A.life > 0 ? Math.round(w.cost / A.life * 100) + ' % av månadens fickpengar' : ''].filter(Boolean).join(' · ');
      return '<button class="row wish" data-edit="wish:' + esc(w.id) + '"><span class="main"><b>' + esc(w.name) + exTag(w) + '</b><small>' + (w.why ? esc(w.why) : 'Skriv vad det ger dig') + '</small>' + (share ? '<small class="share">' + esc(share) + '</small>' : '') + '</span>' +
        '<span class="right"><span class="amt">' + kr(w.cost) + '</span><span class="pill ' + (w.prio === 1 ? 'ok' : '') + '">' + (w.prio === 1 ? 'Först' : w.prio === 2 ? 'Sen' : 'Kanske') + '</span></span></button>';
    }).join('') : empty('Samla det du vill köpa eller göra här, och skriv vad det ger dig.'), link('data-add="wish"', 'Lägg till'));

    h += card('Övrig inkomst per månad', S.income.length ? S.income.map((i) => '<button class="row" data-edit="income:' + esc(i.id) + '"><span class="main"><b>' + esc(i.name) + exTag(i) + '</b><small>Läggs till lönen varje månad</small></span><span class="amt">' + kr(i.amount) + '</span></button>').join('') : empty('Lönen räknas ut från dina pass. Lägg bara till sådant som kommer utöver den, till exempel bidrag.'), link('data-add="income"', 'Lägg till'));
    return h;
  }

  /* =========================================================
     HÄLSA
     ========================================================= */
  function trackerHtml(b) {
    return '<div class="bk-row"><div><span class="big md">' + esc(b.page) + '</span><span class="muted"> ' + (b.pages ? 'av ' + esc(b.pages) + ' sidor' : 'sidor') + '</span></div><span class="pill' + (b.status === 'done' ? ' ok' : '') + '">' + esc(C.BSTATUS[b.status] || '') + '</span></div>' +
      (b.pages ? '<div class="bar"><i style="width:' + C.pct(b.page, b.pages) + '%"></i></div>' : '') +
      '<div class="small muted">' + (b.lastRead ? 'Senast läst ' + esc(C.fdate(b.lastRead)) : 'Ingen läsning loggad än') + '</div>';
  }
  function bookCard(b) {
    const nn = S.bnotes.filter((n) => n.bookId === b.id).length;
    return '<section class="card"><button class="bk-open" data-book="' + esc(b.id) + '"><span class="bk-title">' + esc(b.title) + '</span>' + (b.author ? '<small class="muted">' + esc(b.author) + '</small>' : '') + '</button>' +
      trackerHtml(b) + '<div class="small muted">' + nn + (nn === 1 ? ' anteckning' : ' anteckningar') + '</div>' +
      '<div class="btns"><button class="btn" data-page="' + esc(b.id) + '">Uppdatera sida</button><button class="btn ghost" data-book="' + esc(b.id) + '">Anteckningar</button></div></section>';
  }
  function viewBook(b) {
    const notes = S.bnotes.filter((n) => n.bookId === b.id).sort((x, y) => ((y.date || '') < (x.date || '') ? -1 : (y.date || '') > (x.date || '') ? 1 : 0));
    let h = '<section class="card">' + (b.author ? '<div class="muted mb">' + esc(b.author) + '</div>' : '') + trackerHtml(b) +
      '<div class="btns"><button class="btn" data-page="' + esc(b.id) + '">Uppdatera sida</button><button class="btn ghost" data-add="bnote" data-bk="' + esc(b.id) + '">Ny anteckning</button><button class="btn ghost" data-edit="book:' + esc(b.id) + '">Ändra bok</button></div></section>';
    h += card('Anteckningar', notes.length ? notes.map((n) => '<button class="row top" data-edit="bnote:' + esc(n.id) + '"><span class="main"><small>' + esc([C.fdate(n.date), n.page ? 'sida ' + n.page : ''].filter(Boolean).join(' · ')) + '</small><span class="note-text">' + esc(n.text) + '</span></span></button>').join('') : empty('Inga anteckningar än. Skriv en tanke medan du läser.'), link('data-add="bnote" data-bk="' + esc(b.id) + '"', 'Lägg till'));
    return h;
  }
  function viewBocker() {
    const bk = ui.book ? S.books.filter((x) => x.id === ui.book)[0] : null;
    if (bk) return viewBook(bk);
    const order = { reading: 0, want: 1, done: 2 };
    const list = S.books.slice().sort((a, b) => ((order[a.status] || 0) - (order[b.status] || 0)) || (a.title < b.title ? -1 : 1));
    const groups = [['reading', 'Läser'], ['want', 'Vill läsa'], ['done', 'Klara']];
    if (!list.length) return card('Mina böcker', empty('Lägg till en bok för att se vilken sida du är på och samla dina anteckningar.', '<button class="btn" data-add="book">Lägg till bok</button>'));
    let h = '';
    groups.forEach((g) => { const L = list.filter((b) => (b.status || 'reading') === g[0]); if (L.length) h += '<div class="sec-title out">' + g[1] + ' · ' + L.length + '</div>' + L.map(bookCard).join(''); });
    const other = list.filter((b) => !order.hasOwnProperty(b.status || 'reading'));
    if (other.length) h += other.map(bookCard).join('');
    return h + '<button class="addrow" data-add="book">' + svg('plus') + 'Lägg till bok</button>';
  }
  function viewGym() {
    const mon = monday(new Date()), todayS = todayStr();
    let days = '', cnt = 0;
    for (let i = 0; i < 7; i++) {
      const dd = addDays(mon, i), ds = ymd(dd), did = S.workouts.some((w) => w.date === ds);
      if (did) cnt++;
      days += '<div class="day' + (did ? ' did' : '') + (ds === todayS ? ' today' : '') + '"><small>' + WD[i] + '</small><b>' + dd.getDate() + '</b></div>';
    }
    const sorted = S.workouts.slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    let since = '';
    if (sorted.length) { const n = Math.round((parse(todayS) - parse(sorted[0].date)) / 86400000); since = n === 0 ? 'idag' : n === 1 ? 'igår' : n < 0 ? 'snart' : 'för ' + n + ' dagar sedan'; }
    let h = card('Träning den här veckan', '<div class="days">' + days + '</div><div class="small muted note">' + cnt + ' pass den här veckan.' + (since ? ' Senast tränat ' + since + '.' : '') + '</div>', link('data-add="workout"', 'Logga pass'));
    h += card('Loggade pass', sorted.length ? sorted.slice(0, 12).map((w) => '<button class="row top" data-edit="workout:' + esc(w.id) + '"><span class="time">' + esc(parse(w.date).toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short' })) + '</span><span class="main"><b>' + esc(w.what) + '</b>' + (w.note ? '<span class="note-text muted small">' + esc(w.note) + '</span>' : '') + '</span></button>').join('') : empty('Logga dagarna du har tränat och vad du körde.'), link('data-add="workout"', 'Lägg till'));
    const lifts = S.lifts.slice().sort((a, b) => (a.name < b.name ? -1 : 1));
    h += card('Övningar och vikter', lifts.length ? lifts.map((l) => {
      const prev = (l.prev || []).slice(-3).reverse().map((p) => p.w + (p.date ? ' (' + parse(p.date).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }) + ')' : '')).join(', ');
      return '<button class="row" data-edit="lift:' + esc(l.id) + '"><span class="main"><b>' + esc(l.name) + '</b><small>' + (prev ? 'Tidigare: ' + esc(prev) : 'Uppdaterad ' + esc(C.fdate(l.date))) + '</small></span><span class="amt">' + esc(l.w) + '</span></button>';
    }).join('') : empty('Skriv en rad per övning med senaste vikten, till exempel bänkpress 60 kg x 8. Ändrar du vikten sparas den förra som historik.'), link('data-add="lift"', 'Lägg till'));
    return h;
  }
  function viewSomn() {
    const c = S.sleep;
    let h = sleepMini(new Date(), 'Ikväll');
    let nights = '';
    for (let j = 0; j < 7; j++) {
      const nd = addDays(new Date(), j), p = C.sleepPlan(nd);
      nights += '<div class="row static night"><span class="main"><b>' + (j === 0 ? 'Ikväll' : '<span class="cap">' + esc(nd.toLocaleDateString('sv-SE', { weekday: 'long', day: 'numeric', month: 'short' })) + '</span>') + '</b><small>' + (p.first ? 'Börjar ' + esc(p.first.start) + ' dagen efter' : 'Inget fast dagen efter') + '</small></span><span class="amt">' + p.bed + ' → ' + p.wake + '</span><span class="pill' + (p.short ? ' hi' : '') + '">' + fmtH(p.hrs) + '</span></div>';
    }
    h += card('De närmaste sju nätterna', nights);
    h += card('Sömnrutin', '<div class="grid2"><div class="num"><small>Vanlig väcktid</small><b>' + esc(c.wake) + '</b></div><div class="num"><small>Sömn</small><b>' + esc(c.hours) + ' h</b></div><div class="num"><small>Vakna → på plats</small><b>' + esc(c.prep) + ' min</b></div><div class="num"><small>Får variera</small><b>' + esc(c.range) + ' min</b></div></div><div class="small muted note">Förslaget utgår från din första jobbtid dagen efter.</div>', link('data-edit="sleep:s"', 'Ändra'));
    return h;
  }

  /* =========================================================
     MUSIK
     ========================================================= */
  function sparkline(pts) {
    const W = 300, H = 64, P = 4;
    const vals = pts.map((p) => +p.followers || 0), mn = Math.min(...vals), mx = Math.max(...vals), rng = mx - mn || 1;
    const xy = vals.map((v, i) => [P + i * (W - 2 * P) / (vals.length - 1), H - P - (v - mn) / rng * (H - 2 * P)]);
    const d = xy.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
    const last = xy[xy.length - 1];
    return '<svg class="spark" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Följare över tid, från ' + numFmt(vals[0]) + ' till ' + numFmt(vals[vals.length - 1]) + '"><path d="' + d + ' L' + last[0].toFixed(1) + ' ' + H + ' L' + P + ' ' + H + ' Z" class="spark-fill"/><path d="' + d + '" class="spark-line"/><circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3.5" class="spark-dot"/></svg>';
  }
  function tiktokCard() {
    const T = ttStats();
    if (TT.err && !T) return card('TikTok', empty(esc(TT.err), link('data-act="ttRefresh"', 'Försök igen')));
    if (!T) return card('TikTok', empty(TT.loading ? 'Hämtar statistik…' : 'Ingen statistik ännu. Den fylls på automatiskt när hämtningen är igång.'));
    const vids = T.videos.slice();
    const totViews = C.sum(vids, 'views');
    const updTxt = T.up ? T.up.toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const stale = T.up && (Date.now() - T.up.getTime()) > 2 * 864e5;
    const live = T.L.source === 'live';
    let h = '<section class="card tiktok"><div class="card-head"><h2>TikTok' + (T.account ? ' <span class="h-sub">@' + esc(T.account) + '</span>' : '') + '</h2>' + (live ? '<span class="live">Live</span>' : '') + '</div>';
    if (T.name || T.avatar || T.bio) h += '<div class="tt-prof">' + (T.avatar ? '<img class="tt-av" src="' + esc(T.avatar) + '" alt="" referrerpolicy="no-referrer" loading="lazy">' : '') + '<span class="main">' + (T.name ? '<b>' + esc(T.name) + '</b>' : '') + (T.bio ? '<small>' + esc(T.bio) + '</small>' : '') + '</span></div>';
    h += '<div class="tt-hero"><div><small>Följare</small><b class="big">' + (T.followers != null ? numFmt(T.followers) : '–') + '</b></div><div><small>Gilla totalt</small><b class="big">' + (T.likes != null ? numFmt(T.likes) : '–') + '</b></div></div>';
    const extra = [['Visningar', T.totalViews], ['Följer', T.following], ['Videor', T.videoCount]].filter((x) => x[1] != null);
    if (extra.length) h += '<div class="grid3 tt-extra">' + extra.map((x) => '<div class="num"><small>' + x[0] + '</small><b>' + numFmt(x[1]) + '</b></div>').join('') + '</div>';
    const daily = T.daily;
    if (daily.length >= 2) {
      const diff = (+daily[daily.length - 1].followers) - (+daily[0].followers);
      h += sparkline(daily) + '<div class="small muted">' + (diff >= 0 ? '+' : '−') + numFmt(Math.abs(diff)) + ' följare sedan ' + esc(C.dshort(daily[0].date)) + '</div>';
    }
    h += '<div class="small muted tt-upd' + (stale ? ' stale' : '') + '">Uppdaterad ' + esc(updTxt || 'okänt') + ' · källa ' + esc(T.src) + (stale ? ' · äldre än två dagar' : '') + (TT.err ? ' · ' + esc(TT.err) : '') + '</div>' +
      (T.failed ? '<div class="small tt-fail">Senaste hämtningen misslyckades' + (T.lastRun ? ' ' + esc(T.lastRun.toLocaleString('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })) : '') + '. Siffrorna ovan är från senaste lyckade hämtningen.</div>' : '') + '</section>';

    if (vids.length) {
      const key = ui.ttSort === 'eng' ? 'engagement' : 'views';
      vids.sort((a, b) => (+b[key] || 0) - (+a[key] || 0));
      const byEng = vids.slice().sort((a, b) => (+b.engagement || 0) - (+a.engagement || 0))[0];
      const byViews = vids.slice().sort((a, b) => (+b.views || 0) - (+a.views || 0))[0];
      const avgEng = vids.reduce((s, v) => s + (+v.engagement || 0), 0) / vids.length;
      const short = (t) => { t = String(t || 'Video').replace(/#\S+/g, '').trim(); return t.length > 40 ? t.slice(0, 38) + '…' : t; };
      const insight = 'Mest sedd: ”' + short(byViews.title) + '” (' + numFmt(byViews.views) + '). Högst engagemang: ”' + short(byEng.title) + '” (' + pctFmt(byEng.engagement) + ', snitt ' + pctFmt(avgEng) + ').';
      let v = '<div class="insight">' + esc(insight) + '</div>';
      v += '<div class="seg small" style="--n:2"><button data-tt="views" aria-selected="' + (key === 'views') + '">Visningar</button><button data-tt="eng" aria-selected="' + (key === 'engagement') + '">Engagemang</button></div>';
      v += '<ol class="vids">' + vids.map((x, i) => {
        const u = x.url, tag = u ? 'a' : 'div';
        return '<li><' + tag + (u ? ' href="' + esc(u) + '" target="_blank" rel="noopener noreferrer"' : '') + ' class="vid' + (i < 3 ? ' top' : '') + '"><span class="rank">' + (i + 1) + '</span><span class="main"><b>' + esc(x.title || 'Video') + '</b><small>' + esc(x.date ? C.dshort(x.date) : '') + ' · ' + numFmt(x.likes) + ' gilla · ' + numFmt(x.comments) + ' komm. · ' + numFmt(x.shares) + ' delningar</small></span><span class="vstat"><b>' + (key === 'views' ? numFmt(x.views) : pctFmt(x.engagement)) + '</b><small>' + (key === 'views' ? pctFmt(x.engagement) : numFmt(x.views) + ' visn.') + '</small></span></' + tag + '></li>';
      }).join('') + '</ol>';
      v += '<div class="small muted note">' + vids.length + ' videor i listan · ' + numFmt(totViews) + ' visningar totalt' + (T.videoCount && T.videoCount !== vids.length ? ' · ' + esc(T.videoCount) + ' videor på kontot' : '') + '.</div>';
      h += card('Videor', v);
    } else if (T.videoCount) h += card('Videor', empty(esc(T.videoCount) + ' videor på kontot. Listan fylls på vid nästa hämtning.'));
    return h;
  }
  function viewMusik() {
    let h = tiktokCard();
    const rw = C.recWeek();
    h += card('Sångvideor den här veckan', '<div class="big">' + rw + ' <span class="muted md2">av ' + esc(S.rec.target) + '</span></div><div class="bar"><i style="width:' + C.pct(rw, S.rec.target) + '%"></i></div>' +
      '<div class="small muted">' + (rw >= S.rec.target ? 'Veckomålet är klart.' : 'Det är ' + esc(Number(S.rec.target) - rw) + ' kvar för att nå veckomålet.') + ' Totalt loggat i appen: ' + S.rec.log.length + '.</div>' +
      '<div class="btns"><button class="btn" data-rec="1">Spelade in idag</button><button class="btn ghost" data-rec="-1">Ångra senaste</button></div>', link('data-edit="rec:r"', 'Veckomål'));
    const plans = S.mplans.slice().sort((a, b) => ((a.due || '9999') < (b.due || '9999') ? -1 : 1));
    h += card('Planer framöver', plans.length ? plans.map((p) => '<button class="row" data-edit="mplan:' + esc(p.id) + '"><span class="main"><b>' + esc(p.title) + '</b><small>' + esc([p.due ? C.fdate(p.due) : 'Ingen tid satt', p.note].filter(Boolean).join(' · ')) + '</small></span></button>').join('') : empty('Vad vill du göra härnäst? Låtar att spela in, samarbeten, spelningar eller konton att växa.'), link('data-add="mplan"', 'Lägg till'));
    const ach = S.ach.slice().sort((a, b) => ((b.date || '') < (a.date || '') ? -1 : 1));
    h += '<div id="ach"></div>' + card('Det jag har åstadkommit', ach.length ? ach.map((a) => '<button class="row" data-edit="ach:' + esc(a.id) + '"><span class="star">★</span><span class="main"><b>' + esc(a.title) + '</b><small>' + esc([C.fdate(a.date), a.note].filter(Boolean).join(' · ')) + '</small></span></button>').join('') : empty('Skriv in det du redan har klarat inom musiken, till exempel första videon, en följarsiffra eller en spelning.'), link('data-add="ach"', 'Lägg till'));
    const rem = C.openTasks().filter((t) => t.tag === 'musik');
    h += card('Påminnelser om musik', rem.length ? rem.map(taskRow).join('') : empty('Inga påminnelser om musik just nu.'), link('data-add="remind" data-tag="musik"', 'Lägg till'));
    const goals = S.goals.filter((g) => g.area === 'musik');
    h += card('Mål inom musik', goals.length ? goals.map(goalRow).join('') : empty('Sätt ett mål med ett mått, till exempel antal följare eller antal publicerade videor.'), link('data-add="goal" data-area="musik"', 'Lägg till'));
    return h;
  }

  /* =========================================================
     MÅL
     ========================================================= */
  function viewTasks(kind) {
    const open = C.openTasks(kind), done = S.tasks.filter((t) => t.done && t.kind === kind);
    const today = todayStr();
    const late = open.filter((t) => C.isOverdue(t, today)), tod = open.filter((t) => t.due === today), later = open.filter((t) => t.due && !C.isOverdue(t, today) && t.due !== today), nodate = open.filter((t) => !t.due);
    let h = '';
    const grp = (title, arr) => (arr.length ? '<div class="sec-title">' + title + ' · ' + arr.length + '</div>' + arr.map(taskRow).join('') : '');
    const body = grp('Försenat', late) + grp('Idag', tod) + grp('Kommande', later) + grp('Utan datum', nodate);
    h += card(kind === 'remind' ? 'Påminnelser' : 'Att göra', body || empty(kind === 'remind' ? 'Inga påminnelser. Lägg till något du inte vill glömma.' : 'Listan är tom.'), link('data-add="' + kind + '"', 'Lägg till'));
    if (done.length) h += card('Klart (' + done.length + ')', done.slice(-5).reverse().map(taskRow).join(''), link('data-act="clearDone" data-kind="' + kind + '"', 'Rensa klara'), 'quiet');
    return h;
  }
  function viewGoals() {
    const B = S.buffer;
    let h = aheadCard();
    if (B.target > 0) h += '<button class="card tapcard" data-go="ke:ekonomi"><span class="card-head"><h2>Buffert</h2>' + svg('chev', 'chev') + '</span><span><b class="big md">' + kr(B.saved) + '</b> <span class="muted">av ' + kr(B.target) + '</span></span><span class="bar"><i style="width:' + C.pct(B.saved, B.target) + '%"></i></span></button>';
    h += card('Mina mål', S.goals.length ? S.goals.map(goalRow).join('') : empty('Lägg till ett mål med ett mått, till exempel antal videor, sparade kronor eller träningspass.'), link('data-add="goal"', 'Lägg till'));
    h += '<div class="linklist"><button class="row" data-go="musik:ach"><span class="star">★</span><span class="main"><b>Det jag har åstadkommit</b><small>' + S.ach.length + ' prestationer</small></span>' + svg('chev', 'chev') + '</button></div>';
    return h;
  }

  /* =========================================================
     RENDER
     ========================================================= */
  function header() {
    const t = ui.tab;
    let left, right = '';
    const plus = '<button class="hbtn" data-act="plus" aria-label="Lägg till">' + svg('plus') + '</button>';
    if (t === 'hem') {
      left = '<div class="eyebrow">' + esc(longDate(new Date())) + '</div><h1 class="greet">' + greet() + ', <b>Adam</b></h1>';
      right = plus + '<button class="hbtn av" data-act="settings" aria-label="Inställningar"><span aria-hidden="true">AA</span></button>';
    } else if (t === 'ke' && ui.keSub) {
      left = '<button class="back" data-sub="">' + svg('back') + 'Karriär</button><h1>' + (ui.keSub === 'arb' ? 'Arbetsgivare' : 'Statistik') + '</h1>';
    } else if (t === 'halsa' && ui.halsaSeg === 'bocker' && ui.book) {
      const bk = S.books.filter((x) => x.id === ui.book)[0];
      left = '<button class="back" data-book="">' + svg('back') + 'Böcker</button><h1>' + esc(bk ? bk.title : 'Bok') + '</h1>';
    } else {
      left = '<h1>' + TITLES[t] + '</h1>';
      right = plus + (t === 'ke' ? '<button class="hbtn" data-act="kemenu" aria-label="Mer">' + svg('more') + '</button>' : '<button class="hbtn" data-act="settings" aria-label="Inställningar">' + svg('gear') + '</button>');
    }
    return '<div class="hl">' + left + '</div><div class="hr">' + right + '</div>';
  }
  function body() {
    const t = ui.tab;
    if (t === 'hem') return ui.hemSeg === 'vecka' ? viewHemVecka() : viewHemIdag();
    if (t === 'ke') {
      if (ui.keSub === 'arb') return viewKeArb();
      if (ui.keSub === 'stat') return viewKeStat();
      return ({ oversikt: viewKeOversikt, jobb: viewKeJobb, ans: viewKeAns, ekonomi: viewKeEkonomi }[ui.keSeg] || viewKeOversikt)();
    }
    if (t === 'halsa') return ({ bocker: viewBocker, gym: viewGym, somn: viewSomn }[ui.halsaSeg] || viewBocker)();
    if (t === 'musik') return viewMusik();
    if (t === 'mal') return ui.malSeg === 'mal' ? viewGoals() : viewTasks(ui.malSeg === 'todo' ? 'todo' : 'remind');
    return '';
  }
  let appVisible = false, viewKey = '';
  /* kort glider in när flik/segment byts (inte vid vanlig omritning av data) */
  function render() {
    if (!appVisible || !S) return;
    $('#hdr').innerHTML = header();
    const sub = (ui.tab === 'ke' && ui.keSub) || (ui.tab === 'halsa' && ui.book && ui.halsaSeg === 'bocker');
    $('#segs').innerHTML = sub ? '' : segHtml(ui.tab);
    const v = $('#view');
    v.innerHTML = body();
    const key = [ui.tab, ui.hemSeg, ui.keSeg, ui.keSub, ui.halsaSeg, ui.book, ui.malSeg].join('|');
    if (key !== viewKey) {
      viewKey = key;
      if (!reduceMotion()) { v.classList.remove('enter'); void v.offsetWidth; v.classList.add('enter'); clearTimeout(render.t); render.t = setTimeout(() => v.classList.remove('enter'), 1200); }
      countUp(v);
    }
    const ti = TABS.findIndex((x) => x[0] === ui.tab);
    const tin = document.querySelector('#tabbar .tabs-in'); if (tin) tin.style.setProperty('--ti', String(Math.max(0, ti)));
    Array.prototype.forEach.call(document.querySelectorAll('#tabbar [data-tab]'), (b) => { if (b.dataset.tab === ui.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    setStatus(statusKind);
  }
  function buildNav() {
    $('#tabbar').innerHTML = '<div class="tabs-in"><i class="tab-ind" aria-hidden="true"></i>' + TABS.map((x) => '<button data-tab="' + x[0] + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + x[2] + '</svg><span>' + x[1] + '</span></button>').join('') + '</div>';
  }

  /* ---------- navigering (hash) ---------- */
  function go(tab, seg) {
    if (tab === 'ke') { ui.keSub = ''; if (seg) ui.keSeg = seg; }
    if (tab === 'halsa' && seg) ui.halsaSeg = seg;
    if (tab === 'mal' && seg) ui.malSeg = seg;
    if (tab === 'hem' && seg) ui.hemSeg = seg;
    saveUi();
    if (location.hash !== '#' + tab) { location.hash = tab; } else { applyHash(true); }
  }
  function applyHash(force) {
    const h = (location.hash || '').replace('#', '');
    if (h.indexOf('=') >= 0) return; // token från inloggningslänk, hanteras av supabase-js
    const prev = ui.tab;
    ui.tab = TITLES[h] ? h : 'hem';
    if (ui.tab === 'musik' && (prev !== 'musik' || force)) refreshTikTok();
    render();
    if (ui.tab === 'hem') refreshWeather(false);
    if (prev !== ui.tab || force) window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', () => applyHash(false));

  /* =========================================================
     FORMULÄR (bottenark) – samma typer och fält som gamla appen
     ========================================================= */
  const TYPES = {
    event: { coll: 'events', label: 'Händelse', fields: [
      { k: 'title', l: 'Vad', t: 'text', req: 1, ph: 'Till exempel Jysk, kvällspass' },
      { k: 'date', l: 'Datum', t: 'date', half: 1 }, { k: 'cat', l: 'Typ', t: 'select', o: C.CAT_OPTS, half: 1 },
      { k: 'start', l: 'Start', t: 'time', half: 1 }, { k: 'end', l: 'Slut', t: 'time', half: 1 },
      { k: 'place', l: 'Plats', t: 'text', half: 1 }, { k: 'brk', l: 'Rast (min)', t: 'number', half: 1 },
      { k: 'weekly', l: 'Upprepas varje vecka', t: 'check' }],
      def: () => ({ title: '', date: ui.day, start: '', end: '', cat: 'jysk', place: '', brk: 0, weekly: false }) },
    todo: { coll: 'tasks', label: 'Att göra', dateMode: 1, fields: [
      { k: 'title', l: 'Vad', t: 'text', req: 1 }, { k: 'due', l: 'Senast', t: 'date', half: 1, dm: 1 }, { k: 'prio', l: 'Prioritet', t: 'select', o: C.PRIO, num: 1, half: 1 },
      { k: 'tag', l: 'Område', t: 'select', o: C.AREAS }, { k: 'note', l: 'Anteckning', t: 'text' }],
      def: () => ({ kind: 'todo', title: '', due: '', time: '', prio: 2, note: '', tag: '' }) },
    remind: { coll: 'tasks', label: 'Påminnelse', dateMode: 1, fields: [
      { k: 'title', l: 'Påminn mig om', t: 'text', req: 1 }, { k: 'due', l: 'Datum', t: 'date', half: 1, dm: 1 }, { k: 'time', l: 'Klockan (valfritt)', t: 'time', half: 1, dm: 1 },
      { k: 'prio', l: 'Prioritet', t: 'select', o: C.PRIO, num: 1, half: 1 }, { k: 'tag', l: 'Område', t: 'select', o: C.AREAS, half: 1 }],
      def: () => ({ kind: 'remind', title: '', due: '', time: '', prio: 2, note: '', tag: '' }) },
    income: { coll: 'income', label: 'Övrig inkomst', fields: [
      { k: 'name', l: 'Namn', t: 'text', req: 1 }, { k: 'amount', l: 'Belopp per månad (kr)', t: 'number', half: 1 }, { k: 'day', l: 'Dag i månaden', t: 'number', half: 1 }],
      def: () => ({ name: '', amount: '', day: '' }) },
    fixed: { coll: 'fixed', label: 'Utgift', fields: [
      { k: 'name', l: 'Namn', t: 'text', req: 1 }, { k: 'amount', l: 'Belopp per månad (kr)', t: 'number', half: 1 }, { k: 'day', l: 'Dras dag', t: 'number', half: 1 },
      { k: 'group', l: 'Typ', t: 'select', o: C.GROUPS.map((g) => [g, g]) },
      { k: 'from', l: 'Börjar dras (valfritt)', t: 'date' }],
      def: () => ({ name: '', amount: '', day: '', group: 'Abonnemang', from: '' }) },
    spend: { coll: 'spend', label: 'Köp', fields: [
      { k: 'name', l: 'Vad köpte du', t: 'text', req: 1, ph: 'Solarium, lunch, tröja' }, { k: 'amount', l: 'Belopp (kr)', t: 'number', half: 1 }, { k: 'date', l: 'Datum', t: 'date', half: 1 },
      { k: 'cat', l: 'Kategori', t: 'select', o: C.SPCATS }, { k: 'kind', l: 'Behövde du det?', t: 'select', o: C.SPKINDS },
      { k: 'note', l: 'Anteckning (valfritt)', t: 'text' }],
      def: () => ({ name: '', amount: '', date: todayStr(), cat: 'ovrigt', kind: 'behov', note: '', src: 'app' }) },
    spendlim: { single: 'spendLimits', label: 'Gränser', title: 'Gräns per månad och kategori', fields: C.SPCATS.map((c) => ({ k: c[0], l: c[1] + ' (kr, 0 = ingen gräns)', t: 'number' })) },
    wish: { coll: 'wishes', label: 'Önskan', fields: [
      { k: 'name', l: 'Vad vill du köpa eller göra', t: 'text', req: 1 }, { k: 'cost', l: 'Kostnad (kr)', t: 'number', half: 1 }, { k: 'prio', l: 'Prioritet', t: 'select', o: [['1', 'Först'], ['2', 'Sen'], ['3', 'Kanske']], num: 1, half: 1 },
      { k: 'why', l: 'Vad ger det dig? Är det värt det?', t: 'text' }],
      def: () => ({ name: '', cost: '', prio: 2, why: '' }) },
    goal: { coll: 'goals', label: 'Mål', fields: [
      { k: 'title', l: 'Mål', t: 'text', req: 1 }, { k: 'current', l: 'Hittills', t: 'number', half: 1 }, { k: 'target', l: 'Mål', t: 'number', half: 1 },
      { k: 'unit', l: 'Enhet', t: 'text', ph: 'videor, kr, pass', half: 1 }, { k: 'area', l: 'Område', t: 'select', o: C.AREAS, half: 1 }],
      def: () => ({ title: '', current: 0, target: 10, unit: '', area: '' }) },
    ahead: { coll: 'ahead', label: 'Att se fram emot', fields: [
      { k: 'title', l: 'Vad', t: 'text', req: 1, ph: 'Till exempel Norrköpings stadslopp' },
      { k: 'date', l: 'Datum', t: 'date', half: 1 }, { k: 'time', l: 'Klockan (valfritt)', t: 'time', half: 1 },
      { k: 'kind', l: 'Typ', t: 'select', o: AHEAD_KINDS, half: 1 }, { k: 'distance', l: 'Distans (valfritt)', t: 'text', ph: '10 km', half: 1 },
      { k: 'place', l: 'Plats (valfritt)', t: 'text' }, { k: 'note', l: 'Anteckning (valfritt)', t: 'text' }],
      def: () => ({ title: '', date: '', time: '', kind: 'lopp', distance: '', place: '', note: '', added: todayStr() }) },
    ach: { coll: 'ach', label: 'Prestation', fields: [
      { k: 'title', l: 'Vad har du åstadkommit', t: 'text', req: 1 }, { k: 'date', l: 'När', t: 'date' }, { k: 'note', l: 'Anteckning', t: 'text' }],
      def: () => ({ title: '', date: todayStr(), note: '' }) },
    mplan: { coll: 'mplans', label: 'Plan', fields: [
      { k: 'title', l: 'Vad vill du göra', t: 'text', req: 1 }, { k: 'due', l: 'Ungefär när', t: 'date' }, { k: 'note', l: 'Anteckning', t: 'text' }],
      def: () => ({ title: '', due: '', note: '' }) },
    book: { coll: 'books', label: 'Bok', fields: [
      { k: 'title', l: 'Titel', t: 'text', req: 1 }, { k: 'author', l: 'Författare', t: 'text' },
      { k: 'status', l: 'Status', t: 'select', o: [['reading', 'Läser'], ['want', 'Vill läsa'], ['done', 'Klar']] },
      { k: 'page', l: 'Jag är på sida', t: 'number', half: 1 }, { k: 'pages', l: 'Antal sidor', t: 'number', half: 1 }],
      def: () => ({ title: '', author: '', status: 'reading', page: 0, pages: 0, lastRead: '' }) },
    pageup: { coll: 'books', label: 'Sida', title: 'Uppdatera sida', nodel: true, fields: [{ k: 'page', l: 'Jag är på sida', t: 'number' }] },
    bnote: { coll: 'bnotes', label: 'Anteckning', fields: [
      { k: 'text', l: 'Anteckning', t: 'textarea', req: 1 }, { k: 'page', l: 'Sida', t: 'number', half: 1 }, { k: 'date', l: 'Datum', t: 'date', half: 1 }],
      def: () => ({ bookId: '', date: todayStr(), page: 0, text: '' }) },
    workout: { coll: 'workouts', label: 'Träningspass', fields: [
      { k: 'date', l: 'Dag', t: 'date' }, { k: 'what', l: 'Vad tränade du', t: 'text', req: 1, ph: 'Till exempel ben, rygg, löpning' }, { k: 'note', l: 'Anteckning', t: 'textarea' }],
      def: () => ({ date: todayStr(), what: '', note: '' }) },
    lift: { coll: 'lifts', label: 'Övning', fields: [
      { k: 'name', l: 'Övning', t: 'text', req: 1, ph: 'Till exempel bänkpress' }, { k: 'w', l: 'Senaste vikt', t: 'text', req: 1, ph: '60 kg x 8' }],
      def: () => ({ name: '', w: '', date: todayStr(), prev: [] }) },
    sleep: { single: 'sleep', label: 'Sömnrutin', fields: [
      { k: 'wake', l: 'Vanlig väcktid', t: 'time', half: 1 }, { k: 'hours', l: 'Timmar sömn', t: 'number', half: 1 },
      { k: 'prep', l: 'Minuter från vakna till på plats', t: 'number', half: 1 }, { k: 'range', l: 'Tiden får variera (min)', t: 'number', half: 1 }] },
    holding: { coll: 'holdings', label: 'Innehav', fields: [
      { k: 'name', l: 'Namn', t: 'text', req: 1, ph: 'Till exempel Avanza Global' },
      { k: 'kind', l: 'Typ', t: 'select', o: C.HKINDS, half: 1 }, { k: 'acct', l: 'Konto', t: 'select', o: C.HACCTS, half: 1 },
      { k: 'value', l: 'Värde nu (kr)', t: 'number' }, { k: 'note', l: 'Anteckning', t: 'text' }],
      def: () => ({ name: '', kind: 'fond', acct: 'ISK', value: 0, valueAt: todayStr(), note: '' }) },
    buffer: { single: 'buffer', label: 'Korrigera buffert och investeringar', fields: [
      { k: 'target', l: 'Buffertmål (kr)', t: 'number' }, { k: 'saved', l: 'Buffert sparad hittills (kr)', t: 'number', half: 1 }, { k: 'invested', l: 'Investerat hittills (kr)', t: 'number', half: 1 }] },
    pay: { single: 'pay', label: 'Lönuppgifter', fields: [
      { k: 'jRate', l: 'Jysk timlön (kr)', t: 'number', half: 1 }, { k: 'jOb', l: 'OB lör/sön/röd dag (%)', t: 'number', half: 1 },
      { k: 'tax', l: 'Skatt Jysk (%)', t: 'number', half: 1 }, { k: 'vac', l: 'Semesterersättning Jysk (%)', t: 'number', half: 1 },
      { k: 'mRate', l: 'Medley timlön (kr)', t: 'number', half: 1 }, { k: 'mTax', l: 'Skatt Medley (%)', t: 'number', half: 1 },
      { k: 'mVac', l: 'Semesterersättning Medley (%)', t: 'number', half: 1 },
      { k: 'brkPaid', l: 'Rasten är betald tid', t: 'check' }] },
    payin: { coll: 'payins', label: 'Lön som har kommit', fields: [
      { k: 'employer', l: 'Från', t: 'select', o: [['jysk', 'Jysk'], ['medley', 'Medley'], ['annat', 'Extra pengar (t.ex. försäkring, gåva)']], half: 1 }, { k: 'amount', l: 'Belopp in på kontot (kr)', t: 'number', half: 1 },
      { k: 'date', l: 'Kom in', t: 'date', half: 1 }, { k: 'month', l: 'Lönemånad', t: 'month', half: 1 }],
      def: () => ({ employer: 'jysk', amount: '', date: todayStr(), month: C.payYm() || todayStr().slice(0, 7), done: false }) },
    split: { single: 'split', label: 'Fördelning', fields: [
      { k: 'b1', l: 'Buffert (%) tills målet är nått', t: 'number', half: 1 }, { k: 'l1', l: 'Vardag (%) tills målet är nått', t: 'number', half: 1 },
      { k: 'i1', l: 'Investera (%) tills målet är nått', t: 'number' },
      { k: 'b2', l: 'Buffert (%) efter målet', t: 'number', half: 1 }, { k: 'l2', l: 'Vardag (%) efter målet', t: 'number', half: 1 },
      { k: 'i2', l: 'Investera (%) efter målet', t: 'number' }] },
    rec: { single: 'rec', label: 'Veckomål för inspelning', fields: [{ k: 'target', l: 'Antal sångvideor per vecka', t: 'number' }] }
  };
  const ADD_ORDER = ['event', 'todo', 'remind', 'spend', 'income', 'fixed', 'wish', 'goal', 'ahead'];

  let sheetState = null, delArmed = false, submitArmed = false, approveArmed = false, lastFocus = null;
  function fieldHtml(f, v, hide) {
    if (f.dm) return fieldHtml(Object.assign({}, f, { dm: 0 }), v).replace('<div class="field', '<div' + (hide ? ' hidden' : '') + ' data-dmf="1" class="field');
    const id = 'f_' + f.k, val = v == null ? '' : v, cls = 'field' + (f.half ? ' half' : '') + (f.t === 'check' ? ' check-f' : '');
    if (f.t === 'check') return '<div class="' + cls + '"><input type="checkbox" id="' + id + '"' + (val ? ' checked' : '') + '><label for="' + id + '">' + esc(f.l) + '</label></div>';
    let inner;
    if (f.t === 'select') inner = '<select id="' + id + '">' + f.o.map((o) => '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>').join('') + '</select>';
    else if (f.t === 'textarea') inner = '<textarea id="' + id + '" rows="5">' + esc(val) + '</textarea>';
    // tal som text + decimaltangentbord: svenskt kommatecken (149,5) fungerar, vilket type=number inte klarar i Safari
    else if (f.t === 'number') inner = '<input id="' + id + '" type="text" inputmode="decimal" autocomplete="off" data-num="1" value="' + esc(val) + '"' + (f.ph ? ' placeholder="' + esc(f.ph) + '"' : '') + '>';
    // datum som inte är ÅÅÅÅ-MM-DD (t.ex. "2026-12-09T10:00" eller fritext) visas som text så att värdet inte försvinner
    else if (f.t === 'date' && String(val) !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(val))) inner = '<input id="' + id + '" type="text" value="' + esc(val) + '">';
    else inner = '<input id="' + id + '" type="' + f.t + '" value="' + esc(val) + '"' + (f.ph ? ' placeholder="' + esc(f.ph) + '"' : '') + '>';
    return '<div class="' + cls + '"><label for="' + id + '">' + esc(f.l) + '</label>' + inner + '</div>';
  }
  function showSheet(html, label) {
    lastFocus = document.activeElement;
    const sh = $('#sheet');
    sh.innerHTML = '<div class="grab" aria-hidden="true"></div>' + html;
    sh.setAttribute('aria-label', label || 'Formulär');
    sh.scrollTop = 0;
    $('#overlay').hidden = false;
    requestAnimationFrame(() => $('#overlay').classList.add('open'));
    document.body.classList.add('noscroll');
  }
  const sheetHead = (title) => '<div class="sheet-head"><h3>' + esc(title) + '</h3><button class="hbtn" data-close="1" aria-label="Stäng">' + svg('close') + '</button></div>';
  const formBtns = (del, closeTxt) => '<div class="formbtns"><button class="btn" type="submit">Spara</button><button class="btn ghost" type="button" data-close="1">' + (closeTxt || 'Avbryt') + '</button></div>' + (del ? '<button class="btn danger wide" type="button" data-del="1">Ta bort</button>' : '');
  function openSheet(type, id, preset) {
    const T = TYPES[type]; if (!T) return;
    let vals; const isNew = !id;
    if (T.single) vals = S[T.single];
    else if (id) { vals = S[T.coll].filter((x) => x.id === id)[0]; if (!vals) return; }
    else vals = Object.assign(T.def(), preset || {});
    sheetState = { type, id, preset: preset || {} };
    delArmed = false;
    /* datum är ett tydligt val: "Inget datum" är förval, utom när arket öppnas från en viss dag i veckovyn (preset.due) */
    let dm = '';
    if (T.dateMode) { dm = vals.due || vals.time ? 'pick' : 'none'; sheetState.dmode = dm; }
    const dmSeg = dm ? '<div class="field dmode"><div class="seg" role="radiogroup" aria-label="Datum" style="--n:2">' + [['none', 'Inget datum'], ['pick', 'Välj datum']].map((x) => '<button type="button" role="radio" data-dmode="' + x[0] + '" aria-selected="' + (dm === x[0]) + '" aria-checked="' + (dm === x[0]) + '">' + x[1] + '</button>').join('') + '</div></div>' : '';
    let chips = '';
    if (isNew && !T.single && ADD_ORDER.indexOf(type) >= 0) chips = '<div class="chips scroll">' + ADD_ORDER.map((k) => '<button type="button" class="chip" data-type="' + k + '" aria-pressed="' + (k === type) + '">' + TYPES[k].label + '</button>').join('') + '</div>';
    showSheet(sheetHead(T.title || ((isNew && !T.single ? 'Lägg till' : 'Ändra') + ' ' + T.label.toLowerCase())) + chips +
      '<form id="sheetForm" class="form" novalidate>' + dmSeg + T.fields.map((f) => fieldHtml(f, vals[f.k], dm === 'none')).join('') + formBtns(!isNew && !T.single && !T.nodel) + '</form>', T.label);
    const first = $('#sheet input[type=text]'); if (first && isNew && window.matchMedia('(pointer:fine)').matches) setTimeout(() => { try { first.focus(); } catch (e) { /* */ } }, 80);
  }
  function closeSheet() {
    const ov = $('#overlay');
    ov.classList.remove('open');
    document.body.classList.remove('noscroll');
    sheetState = null; submitArmed = false;
    const done = () => { if (!ov.classList.contains('open')) { ov.hidden = true; $('#sheet').innerHTML = ''; } };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 220);
    if (lastFocus && lastFocus.focus && document.body.contains(lastFocus)) { try { lastFocus.focus({ preventScroll: true }); } catch (e) { /* */ } }
  }
  function submitSheet() {
    const st = sheetState, T = TYPES[st.type], out = {};
    let ok = true;
    T.fields.forEach((f) => {
      const el = $('#f_' + f.k); let v;
      if (f.t === 'check') v = el.checked;
      else { v = el.value.trim(); if (f.t === 'number') v = v === '' ? 0 : (Number(v.replace(',', '.')) || 0); else if (f.num) v = Number(v); }
      if (f.req && !v) { ok = false; el.classList.add('invalid'); el.focus(); }
      out[f.k] = v;
    });
    if (!ok) return;
    if (T.dateMode && st.dmode === 'none') { if ('due' in out) out.due = ''; if ('time' in out) out.time = ''; }
    if (T.single) Object.assign(S[T.single], out);
    else if (st.id) {
      const i = S[T.coll].findIndex((x) => x.id === st.id);
      if (i >= 0) {
        const old = S[T.coll][i], extra = { ex: 0, src: '' };
        if (st.type === 'lift' && String(out.w) !== String(old.w)) { extra.prev = (old.prev || []).concat([{ w: old.w, date: old.date }]).slice(-20); extra.date = todayStr(); }
        if ((st.type === 'pageup' || st.type === 'book') && +out.page !== +old.page) extra.lastRead = todayStr();
        if (st.type === 'holding' && +out.value !== +old.value) extra.valueAt = todayStr();
        S[T.coll][i] = Object.assign({}, old, out, extra);
      }
    } else {
      const item = Object.assign(T.def(), out, { id: uid() });
      Object.keys(st.preset || {}).forEach((k) => { if (!(k in out)) item[k] = st.preset[k]; });
      S[T.coll].push(item);
    }
    closeSheet(); save(); render(); toast('Sparat');
  }


  /* ---------- månadsavstämning: buffert in/ut och investerat (investeringar kan aldrig tas ut) ---------- */
  function openCheckin(ym) {
    ym = ym && /^\d{4}-\d{2}$/.test(ym) ? ym : (C.checkYm() || todayStr().slice(0, 7));
    const E = C.econMonth(ym), A = E.A, M = C.spendMonth(ym, A.life), V = C.moneyView();
    const left = A.life - M.total;
    sheetState = { type: 'checkin', ym, plan: { buf: Math.round(A.buf), inv: Math.round(A.inv) } };
    const num = (id, l, ph, help) => '<div class="field half"><label for="' + id + '">' + esc(l) + '</label><input id="' + id + '" type="text" inputmode="decimal" autocomplete="off" data-num="1" placeholder="' + esc(ph) + '">' + (help ? '<small class="muted">' + esc(help) + '</small>' : '') + '</div>';
    let h = sheetHead('Stäm av ' + monthName(ym));
    h += '<div class="ci-sum">' +
      '<div class="row static"><span class="main"><b>Planen för lönen</b><small>' + esc(kr(A.buf)) + ' till buffert · ' + esc(kr(A.inv)) + ' att investera</small></span></div>' +
      (A.life > 0 ? '<div class="row static"><span class="main"><b>Fickpengar kvar</b><small>' + esc(kr(A.life)) + ' planerat, ' + esc(kr(M.total)) + ' använt</small></span><span class="amt' + (left < 0 ? ' neg' : ' pos') + '">' + (left < 0 ? '−' : '') + kr(Math.abs(left)) + '</span></div>' : '') +
      '<div class="row static"><span class="main"><b>Buffert nu</b><small>' + esc(kr(V.saved)) + ' av ' + esc(kr(V.target)) + '</small></span></div></div>';
    h += '<form id="checkinForm" class="form" novalidate>' +
      num('ci_in', 'Till bufferten (kr)', String(Math.round(A.buf) || 0), 'Planens del plus det du sparat av fickpengarna') +
      num('ci_inv', 'Investerat (kr)', String(Math.round(A.inv) || 0), 'Det du satt in i fonder och aktier') +
      num('ci_out', 'Taget ur bufferten (kr)', '0', 'Bara om du behövde använda den') +
      '<div class="field"><label for="ci_note">Varför togs pengar ur bufferten?</label><input id="ci_note" type="text" placeholder="Krävs bara om du tog ur bufferten"></div>' +
      '<div class="field"><button class="btn ghost wide" type="button" data-act="ciplan">Fyll i enligt planen</button></div>' +
      '<div class="field"><div class="small muted">Investeringar tas aldrig ut, därför finns ingen ruta för det. Allt sparas i historiken under Ekonomi.</div></div>' +
      formBtns(false) + '</form>';
    showSheet(h, 'Månadsavstämning');
  }
  function submitCheckin() {
    const st = sheetState; if (!st || st.type !== 'checkin') return;
    const v = (id) => { const el = $('#' + id); return el ? el.value.trim() : ''; };
    const err = C.applyCheckin({ ym: st.ym, date: todayStr(), bufIn: v('ci_in'), bufOut: v('ci_out'), inv: v('ci_inv'), note: v('ci_note') });
    if (err) { const old = $('#sheet .banner.err'); if (old) old.remove(); sheetMsg(err); return; }
    closeSheet(); save(); render(); toast(monthName(st.ym).replace(/^./, (c) => c.toUpperCase()) + ' är avstämd');
  }
  /* ---------- karriär: jobbdetalj, godkännande, inskickad ---------- */
  function sheetMsg(t) { const s = $('#sheet'); if (s) { const d = document.createElement('div'); d.className = 'banner err'; d.textContent = t; const head = s.querySelector('.sheet-head'); s.insertBefore(d, head ? head.nextSibling : s.firstChild); } }
  /* historik slås ihop append-only från det färska dokumentet (dubbletter på at+status+note tas bort) */
  function mergeHistory(fresh, added) {
    const out = (fresh || []).slice(), key = (x) => (x.at || '') + '|' + (x.status || '') + '|' + (x.note || '');
    const seen = new Set(out.map(key));
    (added || []).forEach((x) => { if (!seen.has(key(x))) { seen.add(key(x)); out.push(x); } });
    return out;
  }
  /* fields: bara de fält som faktiskt ändrats; addHist: nya historikrader (eller fn(cur) som ger dem); fn(cur) kan sätta villkor på det färska dokumentet
     keepOpen: true = visa jobbet igen, 'stay' = rör inte arket, annars stängs arket */
  async function writeJob(id, fields, addHist, keepOpen, fn) {
    setStatus('saving');
    try {
      const r = await Store.update('career/jobs/' + id, (cur) => {
        const extra = fn ? fn(cur) : {};
        const next = Object.assign({}, cur, fields, extra);
        next.history = mergeHistory(cur.history, typeof addHist === 'function' ? addHist(cur) : addHist);
        delete next._id;
        return next;
      });
      const next = r.data;
      applyCareerDoc('career/jobs/' + id, next);
      setStatus(ls.get(DIRTY) === '1' ? 'saving' : 'saved');
      if (keepOpen === 'stay') { if (sheetState && sheetState.type === 'dismissed') openDismissed(); }
      else if (keepOpen) openJob(id); else closeSheet();
      render();
      return true;
    } catch (e) {
      setStatus('error');
      const msg = 'Kunde inte spara (' + ((e && (e.code || e.message)) || 'okänt fel') + '). Försök igen.';
      if ($('#overlay').hidden) toast(msg); else sheetMsg(msg);
      return false;
    }
  }
  /* ---------- annonsens innehåll, lämplighet och bedömning (fält från den dagliga hämtningen) ---------- */
  const strArr = (x) => (Array.isArray(x) ? x.filter((v) => v != null && v !== '' && typeof v !== 'object').map(String) : []);
  const strVal = (x) => (x == null || typeof x === 'object' ? '' : String(x).trim());
  const SAKNAS = '<span class="saknas">Saknas</span>';
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
  function adSection(j) {
    if (isSpont(j)) return spontJobSection(j);
    const a = j.ad && typeof j.ad === 'object' ? j.ad : null;
    let h = '<section class="adsec" aria-label="Om tjänsten"><h4 class="sec-title">Om tjänsten</h4>';
    if (!a) {
      const u = safeUrl(j.url);
      return h + '<p class="small muted">Hela annonsen är inte hämtad än – arbetsuppgifter, krav och kontaktuppgifter saknas.' + (u ? ' Läs originalannonsen tills vidare.' : '') + '</p></section>';
    }
    const miss = strArr(j.missingInfo);
    if (miss.length) h += '<p class="small miss-line"><b>Saknas i annonsen:</b> ' + esc(miss.join(', ')) + '</p>';
    const desc = strVal(a.description);
    if (desc) h += '<details class="adfull"><summary>Visa hela annonsen</summary><div class="ad-text">' + esc(desc) + '</div></details>';
    const lst = (t, x, note) => { const L = strArr(x); return '<div class="ad-block"><div class="ad-h">' + t + (note ? ' <span class="muted small">' + note + '</span>' : '') + '</div>' + (L.length ? '<ul class="list">' + L.map((v) => '<li>' + esc(v) + '</li>').join('') + '</ul>' : '<p class="small">' + SAKNAS + '</p>') + '</div>'; };
    const auto = strArr(a.autoExtracted);
    h += lst('Arbetsuppgifter', a.tasks, auto.indexOf('tasks') >= 0 ? '(automatiskt utdrag)' : '') + lst('Ansvar', a.responsibilities) + lst('Krav (ska)', a.mustHave) + lst('Meriterande', a.meritorious);
    const langSkills = strArr(a.languages).concat(strArr(a.skills)).join(', ');
    const salary = strVal(a.salary);
    const contact = [strVal(a.contactEmail), strVal(a.contactPhone)].filter(Boolean).join(' · ');
    const rows = [['Utbildning', strVal(a.education), 1], ['Erfarenhet', strVal(a.experience), 1], ['Språk och kompetenser', langSkills, 1], ['Anställningsform', strVal(a.employmentType), 1], ['Omfattning', strVal(a.extent), 1], ['Arbetstid', strVal(a.workingHours), 1],
      ['Lön', salary, 1, strVal(a.salaryType) ? 'lönetyp: ' + strVal(a.salaryType) : ''], ['Arbetsplats', strVal(a.location), 1], ['Tillträde', strVal(a.startDate), 0], ['Sista ansökningsdag', strVal(a.deadline) || strVal(j.deadline), 1],
      ['Kontaktperson', strVal(a.contactName), 1], ['Kontaktuppgifter', contact, 1], ['Ansökan via e-post', strVal(a.applyEmail), 0], ['Referens', strVal(a.applyReference), 0]];
    h += '<div class="kv adkv">' + rows.filter((r) => r[1] || r[2]).map((r) => '<div><small>' + esc(r[0]) + '</small><b>' + (r[1] ? esc(r[1]) : SAKNAS + (r[3] ? ' <span class="muted small">(' + esc(r[3]) + ')</span>' : '')) + '</b></div>').join('') + '</div>';
    const how = [strVal(a.applyInstructions), strVal(a.applyOther)].filter(Boolean);
    if (how.length) h += '<div class="ad-block"><div class="ad-h">Så ansöker du</div><p class="small">' + how.map(esc).join(' ') + '</p></div>';
    if (strVal(a.note)) h += '<p class="small note-box">' + esc(a.note) + '</p>';
    if (strVal(a.employerAdNote)) h += '<p class="small muted">' + esc(a.employerAdNote) + '</p>';
    const lc = j.linkCheck && typeof j.linkCheck === 'object' ? j.linkCheck : {};
    const links = [];
    const adU = safeUrl(a.adUrl) || safeUrl(j.url), empU = safeUrl(a.employerAdUrl), apU = safeUrl(a.applyUrl) || safeUrl(j.applyUrl);
    if (adU) links.push('<a class="btn ghost" href="' + esc(adU) + '" target="_blank" rel="noopener noreferrer">Originalannonsen ' + svg('ext') + '</a>');
    if (empU && empU !== adU) links.push('<a class="btn ghost" href="' + esc(empU) + '" target="_blank" rel="noopener noreferrer">Annonsen hos arbetsgivaren ' + svg('ext') + '</a>');
    if (apU) links.push('<a class="btn ghost" href="' + esc(apU) + '" target="_blank" rel="noopener noreferrer">Ansökningsformuläret ' + svg('ext') + '</a>');
    h += links.length ? '<div class="btns">' + links.join('') + '</div>' : '';
    if (!apU && !strVal(a.applyEmail) && !how.length) h += '<p class="small">Länk till ansökan: ' + SAKNAS + '</p>';
    if (lc.applyUrl === 'fail') h += '<p class="small warn-text">Ansökningslänken fungerade inte vid senaste kontrollen.</p>';
    else if (apU && lc.applyUrl === 'unchecked' && strVal(lc.applyNote)) h += '<p class="small muted">' + esc(lc.applyNote) + '</p>';
    const src = [strVal(a.source), hostOf(safeUrl(a.fetchedFrom)) ? 'läst från ' + hostOf(safeUrl(a.fetchedFrom)) : '', isoDay(a.fetchedAt) ? 'hämtad ' + isoDay(a.fetchedAt).replace(/\.$/, '') : ''].filter(Boolean).join(' · ');
    if (src) h += '<p class="small muted src">Källa: ' + esc(src) + '</p>';
    return h + '</section>';
  }
  function fitSection(j) {
    const f = j.fit && typeof j.fit === 'object' ? j.fit : null; if (!f) return '';
    const S1 = strArr(f.strengths), G = strArr(f.gaps), sum = strVal(f.summary);
    if (!sum && !S1.length && !G.length) return '';
    return '<section class="fitsec" aria-label="Lämplighet"><h4 class="sec-title">Lämplighet</h4>' + (sum ? '<p class="body-text fit-sum">' + esc(sum) + '</p>' : '') +
      '<div class="fit-cols"><div><div class="ad-h good-h">Styrkor</div>' + (S1.length ? '<ul class="list">' + S1.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '<p class="small muted">Inga angivna.</p>') + '</div>' +
      '<div><div class="ad-h gap-h">Luckor</div>' + (G.length ? '<ul class="list">' + G.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '<p class="small muted">Inga angivna.</p>') + '</div></div>' +
      '<p class="small muted">Bygger bara på uppgifter i ditt CV.</p></section>';
  }
  function assessSection(j) {
    const a = j.assess && typeof j.assess === 'object' ? j.assess : null; if (!a) return '';
    const rows = [['Relevans', a.relevance, a.relevanceNote, 'rel'], ['Informationskvalitet', a.infoQuality, a.infoNote, 'info'], ['Ansökningsmöjlighet', a.applicability, a.applicabilityNote, 'app']];
    let h = '<section class="assess" aria-label="Bedömning i tre delar"><h4 class="sec-title">Bedömning i tre delar</h4>';
    if (needsInfo(j)) h += '<p class="small note-box">Behöver mer info: för lite verifierad information för att jobbet ska räknas som en stark möjlighet, oavsett prioritet.</p>';
    h += rows.map((r) => { const v = num01(r[1]); return '<div class="abar a-' + r[3] + '"><div class="abar-top"><span>' + r[0] + '</span><b class="tnum">' + (v === null ? '–' : v + '/100') + '</b></div><span class="bar"><i style="width:' + (v || 0) + '%"></i></span>' + (strVal(r[2]) ? '<p class="small muted">' + esc(r[2]) + '</p>' : '') + '</div>'; }).join('');
    return h + '</section>';
  }
  const SPONT_L = { verified_route: ['Verifierad kontaktväg', 'ok'], no_verified_route: ['Ingen verifierad kontaktväg', 'mid'] };
  const ACC_L = { yes: 'Ja', no: 'Nej', unknown: 'Okänt' };
  function spontBadge(e) { const s = SPONT_L[e && e.spontStatus]; return s ? '<span class="pill ' + s[1] + '">' + s[0] + '</span>' : ''; }
  function spontJobSection(j) {
    const e = CAR.emps.filter((x) => x._id === j.employerId)[0];
    let h = '<section class="adsec" aria-label="Spontanansökan"><h4 class="sec-title">Spontanansökan</h4><p class="small">Det finns ingen annons. Materialet anpassas efter arbetsgivaren och de avdelningar och roller som passar dig.</p>';
    if (!e) return h + '</section>';
    h += '<div class="pills left mb">' + spontBadge(e) + '</div>';
    const roles = strArr(e.relevantRoles), deps = strArr(e.relevantDepartments);
    if (deps.length) h += '<div class="ad-block"><div class="ad-h">Relevanta avdelningar</div><p class="small">' + esc(deps.join(', ')) + '</p></div>';
    if (roles.length) h += '<div class="ad-block"><div class="ad-h">Relevanta roller</div><p class="small">' + esc(roles.join(', ')) + '</p></div>';
    if (strVal(e.spontaneousInstructions)) h += '<p class="small">' + esc(e.spontaneousInstructions) + '</p>';
    const portal = safeUrl(e.spontaneousPortalUrl);
    h += '<div class="btns">' + (portal ? '<a class="btn ghost" href="' + esc(portal) + '" target="_blank" rel="noopener noreferrer">Spontanansökan hos arbetsgivaren ' + svg('ext') + '</a>' : '') + '<button class="btn ghost" type="button" data-emp="' + esc(e._id) + '">Om arbetsgivaren</button></div>';
    return h + '</section>';
  }

  function openJob(id) {
    const j = jobById(id); if (!j) return;
    const keepScroll = sheetState && sheetState.type === 'job' && sheetState.id === id ? $('#sheet').scrollTop : 0;
    sheetState = { type: 'job', id }; delArmed = false; submitArmed = false; approveArmed = false;
    const u = safeUrl(j.url), sc = j.score || {}, rq = j.requirements || {}, st = j.status || 'discovered';
    const info = [['Arbetsgivare', j.employer], ['Ort', [j.city, j.municipality !== j.city ? j.municipality : ''].filter(Boolean).join(', ')], ['Kategori', C.CCAT[j.category]], ['Anställning', [j.employmentType, j.extent].filter(Boolean).join(', ')], ['Publicerad', j.published], ['Sista ansökningsdag', j.deadline], ['Källa', j.source], ['Senast kontrollerad', j.lastVerified ? C.dshort(j.lastVerified) : ''], ['Annonsen', isSpont(j) ? '' : AD_ST[j.adStatus] ? AD_ST[j.adStatus][0] : j.active === false ? 'Borttagen eller utgången' : (j.active ? 'Aktiv' : '')]];
    let h = sheetHead(j.title || 'Jobb');
    h += '<div class="pills left mb"><span class="pill st-' + esc(st) + '">' + esc(C.JSTATL[st] || 'Hittad') + '</span>' + prioPill(j) + (typeof sc.total === 'number' ? '<span class="pill">' + esc(sc.total) + '/100</span>' : '') + (isChance(j) ? '<span class="pill mid">Chansning</span>' : '') + (isSpont(j) ? '<span class="pill sp">Spontanansökan</span>' : '') + adBadge(j) + (isoDay(j.verifiedAt) ? '<span class="pill verified">Verifierad ' + esc(isoDay(j.verifiedAt).replace(/\.$/, '')) + '</span>' : '') + '</div>';
    if (adInactive(j) && !j.submittedAt && !AFTER_SUBMIT[st]) h += '<div class="banner gone"><span>Annonsen är ' + (j.adStatus === 'removed' ? 'borttagen' : 'utgången') + ' och räknas inte längre som en aktiv möjlighet.</span></div>';
    if (j.test) h += '<div class="banner"><span>Testpost från integrationstestet. Räknas inte i statistiken.</span></div>';
    if (j.dismissed) h += '<div class="banner"><span>Jobbet är borttaget och visas inte i listorna.</span><button class="btn small" type="button" data-cact="restore">Återställ</button></div>';

    // beställ förberedelse av ansökan (brev, CV, formulärsvar) – ett tryck, status ändras inte
    if (canPrep(j)) h += '<div class="prep"><button class="btn wide" type="button" data-cact="prep">Förbered ansökan</button><small>Brev, CV och formulärsvar tas fram och granskas. Inget skickas.</small></div>';
    else if (prepPending(j)) h += '<div class="prep-done" role="status"><p>Beställd ✓ – brev, CV och formulärsvar förbereds och granskas. Klart inom ca en timme (beställningar kollas varje timme kl. 08–22). Jobbet hamnar sedan under \'Väntar på ditt godkännande\'.</p><button class="link" type="button" data-cact="unprep">Ångra</button></div>';

    // godkännandeflödet – högst upp när det är aktuellt
    let act = '';
    // godkänn erbjuds bara när ansökan väntar på godkännande, och kräver två tryck
    const canApprove = st === 'awaiting_approval' && !j.approvedAt && !j.submittedAt && j.priority !== 'not_eligible';
    if (canApprove) act += '<button class="btn" type="button" data-cact="approve">Godkänn ansökan</button>';
    const showPkg = pkgShown(j);
    if (!j.submittedAt && !showPkg) act += '<button class="btn ghost" type="button" data-cact="submit">Markera som inskickad</button>';
    if (act || j.approvedAt || j.submittedAt) {
      let lead;
      const dd = (x) => esc(C.dshort(x).replace(/\.$/, ''));
      if (j.submittedAt) lead = 'Inskickad ' + dd(j.submittedAt) + '.';
      else if (j.approvedAt) lead = 'Godkänd av dig ' + dd(j.approvedAt) + '. Skicka ansökan själv med paketet nedan och markera den sedan som inskickad.';
      else if (st === 'awaiting_approval') lead = 'Läs brevet och CV-versionen nedan. Inget skickas utan ditt godkännande.';
      else lead = 'Godkänn betyder att ansökan får förberedas och skickas. Inskickad markerar du först när den faktiskt är skickad.';
      h += '<div class="approve' + (st === 'awaiting_approval' ? ' wait' : '') + '"><p>' + lead + '</p>' + (act ? '<div class="btns">' + act + '</div>' : '') + '</div>';
    }
    if (showPkg) { h += pkgHtml(j); pkgPrefetch(j); }
    h += '<div class="kv">' + info.filter((x) => x[1]).map((x) => '<div><small>' + esc(x[0]) + '</small><b>' + esc(x[1]) + '</b></div>').join('') + '</div>';
    const btns = [];
    if (u) btns.push('<a class="btn ghost" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">Öppna annonsen ' + svg('ext') + '</a>');
    if (j.employerId && CAR.emps.some((e) => e._id === j.employerId)) btns.push('<button class="btn ghost" type="button" data-emp="' + esc(j.employerId) + '">Om arbetsgivaren</button>');
    if (btns.length) h += '<div class="btns">' + btns.join('') + '</div>';
    if (j.summary) h += '<p class="body-text">' + esc(j.summary) + '</p>';
    h += adSection(j) + fitSection(j);
    if (j.notes) h += '<div class="sec-title">Anteckningar</div><p class="body-text pre">' + linkify(j.notes) + '</p>';
    if (j.cvVersion || j.coverLetter) h += '<div class="kv">' + (j.cvVersion ? '<div><small>CV-version</small><b>' + esc(j.cvVersion) + '</b></div>' : '') + (j.coverLetter ? '<div><small>Personligt brev</small><b>' + esc(j.coverLetter) + '</b></div>' : '') + '</div>';
    // CV som hör till ansökan
    const cvm = cvForJob(j);
    if (cvm || j.cvVersion) {
      const cdoc = cvm ? cvById(cvm.id) : null;
      const cmain = '<span class="main"><small>CV för ansökan</small><b>' + esc(cdoc ? cvLabel(cdoc, cvm.id) : (j.cvVersion || (cvm && cvm.id) || '')) + '</b>' +
        (cvm && cvm.guessed ? '<small>Vald utifrån CV-versionen "' + esc(j.cvVersion) + '"</small>' : '') +
        (!cdoc ? '<small>' + (cvm ? 'CV-dokumentet finns inte i appen än.' : 'Ingen matchande CV-version i appen.') + '</small>' : '') + '</span>';
      // hela rutan är tryckbar när CV:t finns, med en tydlig knapp och pil
      h += cdoc ? '<button class="cvbox tap" type="button" data-cv="' + esc(cvm.id) + '">' + cmain + '<span class="btn small cvbtn" data-cv="' + esc(cvm.id) + '">Visa CV</span>' + svg('chev', 'chev') + '</button>' : '<div class="cvbox">' + cmain + '</div>';
    }
    if (j.letterDraft) h += '<details class="letter"' + (st === 'awaiting_approval' ? ' open' : '') + '><summary>Utkast till personligt brev</summary><div class="letter-text">' + esc(j.letterDraft) + '</div>' + (reviewText(j.letterReview) ? '<div class="small muted letter-review">' + esc(reviewText(j.letterReview)) + '</div>' : '') + '<div class="btns"><button class="btn ghost" type="button" data-cact="copyletter">Kopiera brevet</button></div><div class="small muted">Läs igenom och ändra innan du skickar.</div></details>';
    h += assessSection(j);
    if (typeof sc.total === 'number') {
      h += '<div class="sec-title">Bedömning: ' + esc(sc.total) + '/100 · ' + esc(C.PRIOL[j.priority] || '') + '</div>';
      h += [['Relevans', sc.relevance, 30], ['Behörighet utan examen', sc.eligibility, 25], ['Långsiktigt värde', sc.longTerm, 20], ['Kompetens och nätverk', sc.skills, 15], ['Geografi', sc.geo, 10]].map((r) => '<div class="scorebar"><span>' + r[0] + '</span><span class="bar"><i style="width:' + C.pct(+r[1] || 0, r[2]) + '%"></i></span><span class="tnum">' + esc(r[1] == null ? '–' : r[1]) + ' / ' + r[2] + '</span></div>').join('');
      if (j.scoreNote) h += '<p class="small muted">' + esc(j.scoreNote) + '</p>';
    }
    const lst = (t, a) => (a && a.length ? '<div class="sec-title">' + t + '</div><ul class="list">' + a.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '');
    h += lst(j.ad && typeof j.ad === 'object' ? 'Krav enligt första bedömningen' : 'Krav i annonsen', rq.mustHave) + lst('Det som saknas', rq.missing);
    h += '<details class="follow"><summary>Uppföljning och status</summary><form id="jobForm" class="form" novalidate>' +
      // Godkänd och Inskickad går bara att nå via knapparna ovan (två tryck)
      fieldHtml({ k: 'status', l: 'Status', t: 'select', o: C.JSTAT.filter((x) => (x[0] !== 'approved' && x[0] !== 'submitted') || x[0] === st) }, st) +
      fieldHtml({ k: 'cvVersion', l: 'CV-version', t: 'text', half: 1 }, j.cvVersion) + fieldHtml({ k: 'coverLetter', l: 'Personligt brev', t: 'text', half: 1 }, j.coverLetter) +
      fieldHtml({ k: 'contact', l: 'Kontaktperson', t: 'text' }, j.contact) +
      fieldHtml({ k: 'responseAt', l: 'Svar från arbetsgivaren', t: 'date', half: 1 }, j.responseAt) + fieldHtml({ k: 'interviewAt', l: 'Intervjudatum', t: 'date', half: 1 }, j.interviewAt) +
      fieldHtml({ k: 'followUpAt', l: 'Följ upp', t: 'date', half: 1 }, j.followUpAt) + fieldHtml({ k: 'outcome', l: 'Utfall', t: 'text', half: 1 }, j.outcome) +
      fieldHtml({ k: 'response', l: 'Vad arbetsgivaren svarade', t: 'text' }, j.response) + fieldHtml({ k: 'rejectionReason', l: 'Skäl till avslag, om känt', t: 'text' }, j.rejectionReason) +
      fieldHtml({ k: 'notes', l: 'Anteckningar', t: 'textarea' }, j.notes) + formBtns(false, 'Stäng') + '</form></details>';
    const hist = (j.history || []).slice().reverse().slice(0, 12);
    if (hist.length) h += '<div class="sec-title">Historik</div><ol class="hist">' + hist.map((x) => '<li><span class="muted">' + esc(C.dshort(x.at)) + ' · ' + esc(x.by === 'adam' ? 'du' : (x.by || '')) + '</span> ' + esc([C.JSTATL[x.status], x.note].filter(Boolean).join(': ')) + '</li>').join('') + '</ol>';
    if (!j.dismissed && canDismiss(j)) h += '<button class="btn danger wide jdel" type="button" data-cact="dismiss">Ta bort</button>';
    if ($('#overlay').hidden) showSheet(h, 'Jobb'); else { $('#sheet').innerHTML = '<div class="grab" aria-hidden="true"></div>' + h; $('#sheet').scrollTop = keepScroll; }
  }
  function saveJob() {
    const j = jobById(sheetState.id); if (!j) return;
    const out = {}, now = new Date().toISOString(), today = todayStr(), hist = [];
    // skriv bara tillbaka fält som faktiskt ändrats
    ['status', 'cvVersion', 'coverLetter', 'contact', 'interviewAt', 'followUpAt', 'responseAt', 'response', 'rejectionReason', 'outcome', 'notes'].forEach((k) => {
      const el = $('#f_' + k); if (!el) return;
      const orig = k === 'status' ? (j.status || 'discovered') : (j[k] == null ? '' : String(j[k]));
      if (el.value.trim() !== orig.trim()) out[k] = el.value.trim();
    });
    if (out.status === 'approved' || out.status === 'submitted') delete out.status; // bara via knapparna
    if ('status' in out) {
      hist.push({ at: now, by: 'adam', status: out.status, note: 'Status ändrad i appen' });
      if (!j.reviewedAt) out.reviewedAt = today;
    }
    if (out.responseAt && !j.responseAt) hist.push({ at: now, by: 'adam', note: 'Svar från arbetsgivaren registrerat' });
    if (!Object.keys(out).length) { closeSheet(); return; }
    out.updatedAt = now;
    writeJob(j._id, out, hist).then((ok) => { if (ok) toast('Sparat'); });
  }
  async function careerAction(a, el) {
    const today = todayStr(), now = new Date().toISOString();
    const j = sheetState && sheetState.type === 'job' ? jobById(sheetState.id) : null;
    if (!j) return;
    if (a === 'copyletter') {
      const fail = () => { el.textContent = 'Kunde inte kopiera. Markera texten i stället.'; };
      try { navigator.clipboard.writeText(j.letterDraft || '').then(() => { el.textContent = 'Kopierat'; }, fail); } catch (e) { fail(); }
      return;
    }
    if (a === 'prep') {
      if (!canPrep(j)) return;
      el.disabled = true;
      const ok = await writeJob(j._id, { prepRequested: true, prepRequestedAt: now, updatedAt: now }, (cur) => [{ at: now, by: 'adam', status: cur.status || 'discovered', note: 'Ansökan beställd av Adam' }], true);
      if (ok) toast('Ansökan är beställd'); else el.disabled = false;
      return;
    }
    if (a === 'unprep') {
      const ok = await writeJob(j._id, { prepRequested: false, updatedAt: now }, (cur) => [{ at: now, by: 'adam', status: cur.status || 'discovered', note: 'Beställning ångrad av Adam' }], true);
      if (ok) toast('Beställningen är ångrad');
      return;
    }
    if (a === 'dismiss') { dismissJob(j._id, false); return; }
    if (a === 'restore') { restoreJob(j._id, true); return; }
    if (a === 'approve') {
      if (!approveArmed) { approveArmed = true; el.textContent = 'Tryck igen: jag godkänner'; el.classList.add('armed'); return; }
      approveArmed = false;
      const ok = await writeJob(j._id, { status: 'approved', approvedAt: today, updatedAt: now }, [{ at: now, by: 'adam', status: 'approved', note: 'Ansökan godkänd av Adam' }], true,
        (cur) => ({ reviewedAt: cur.reviewedAt || today, approvedAt: cur.approvedAt || today }));
      if (ok) toast('Godkänd. Du skickar själv.');
    } else if (a === 'submit') {
      if (!submitArmed) { submitArmed = true; el.textContent = 'Tryck igen: ansökan är skickad'; el.classList.add('armed'); return; }
      submitArmed = false;
      const ok = await writeJob(j._id, { status: 'submitted', submittedAt: today, updatedAt: now }, [{ at: now, by: 'adam', status: 'submitted', note: 'Markerad som inskickad av Adam' }], true,
        (cur) => ({ reviewedAt: cur.reviewedAt || today, submittedAt: cur.submittedAt || today }));
      if (ok) toast('Markerad som inskickad');
    }
  }
  /* ta bort = mjuk borttagning (dismissed), raden ligger kvar så att den dagliga sökningen inte lägger till jobbet igen */
  async function dismissJob(id, fromList) {
    const j = jobById(id); if (!j || !canDismiss(j)) return;
    const now = new Date().toISOString();
    const ok = await writeJob(id, { dismissed: true, dismissedAt: now, updatedAt: now }, (cur) => [{ at: now, by: 'adam', status: cur.status || 'discovered', note: 'Borttaget av Adam' }], fromList ? 'stay' : false,
      (cur) => { if (cur.submittedAt || AFTER_SUBMIT[cur.status]) { const e = new Error('Inskickade ansökningar kan inte tas bort'); throw e; } return {}; });
    if (ok) toast('Jobbet togs bort', () => restoreJob(id, false));
  }
  async function restoreJob(id, keep) {
    const now = new Date().toISOString();
    const ok = await writeJob(id, { dismissed: false, updatedAt: now }, (cur) => [{ at: now, by: 'adam', status: cur.status || 'discovered', note: 'Återställt av Adam' }], keep ? true : 'stay');
    if (ok) toast('Jobbet är återställt');
  }
  function openDismissed() {
    const D = CAR.jobs.filter((j) => j.dismissed).sort((a, b) => ((b.dismissedAt || '') > (a.dismissedAt || '') ? 1 : -1));
    sheetState = { type: 'dismissed' };
    let h = sheetHead('Borttagna jobb');
    h += '<p class="small muted mb">Borttagna jobb visas inte i listorna och läggs inte till igen av den dagliga sökningen.</p>';
    h += D.length ? '<div class="dlist">' + D.map((j) => '<div class="row"><span class="main"><b>' + esc(j.title || 'Okänd titel') + '</b><small>' + esc([j.employer, j.city, j.dismissedAt ? 'borttaget ' + C.dshort(String(j.dismissedAt).slice(0, 10)) : ''].filter(Boolean).join(' · ')) + '</small></span><button class="btn small ghost" type="button" data-jrestore="' + esc(j._id) + '">Återställ</button></div>').join('') + '</div>' : empty('Inga borttagna jobb.');
    if ($('#overlay').hidden) showSheet(h, 'Borttagna jobb'); else { $('#sheet').innerHTML = '<div class="grab" aria-hidden="true"></div>' + h; }
  }
  function openJobAdd() {
    sheetState = { type: 'jobadd' }; submitArmed = false;
    showSheet(sheetHead('Lägg till jobb') + '<form id="jobAddForm" class="form" novalidate>' +
      fieldHtml({ k: 'title', l: 'Jobbtitel', t: 'text' }, '') + fieldHtml({ k: 'employer', l: 'Arbetsgivare', t: 'text', half: 1 }, '') + fieldHtml({ k: 'city', l: 'Ort', t: 'text', half: 1 }, '') +
      fieldHtml({ k: 'url', l: 'Länk till annonsen (https)', t: 'text' }, '') + fieldHtml({ k: 'deadline', l: 'Sista ansökningsdag', t: 'date', half: 1 }, '') + fieldHtml({ k: 'category', l: 'Kategori', t: 'select', o: C.CCATS, half: 1 }, 'redovisning') +
      formBtns(false) + '</form>', 'Lägg till jobb');
  }
  async function addJob() {
    const v = (k) => { const el = $('#f_' + k); return el ? el.value.trim() : ''; };
    if (!v('title')) { $('#f_title').classList.add('invalid'); $('#f_title').focus(); return; }
    const id = 'man-' + Date.now().toString(36), now = new Date().toISOString(), today = todayStr();
    const doc = { schema: 1, id, title: v('title'), employer: v('employer'), city: v('city'), url: safeUrl(v('url')), deadline: v('deadline'), category: v('category'), source: 'Manuellt tillagd', status: 'discovered', priority: '', discoveredAt: today, history: [{ at: now, by: 'adam', status: 'discovered', note: 'Tillagd manuellt' }] };
    setStatus('saving');
    try { await Store.set('career/jobs/' + id, doc, null); applyCareerDoc('career/jobs/' + id, doc); setStatus('saved'); closeSheet(); render(); toast('Jobbet är tillagt'); }
    catch (e) { setStatus('error'); sheetMsg('Kunde inte spara (' + ((e && (e.code || e.message)) || 'okänt fel') + ').'); }
  }
  /* spontanansökan: ett jobbdokument career/jobs/sp-<arbetsgivare> som går genom samma flöde (beställ → paket → godkänn → skicka) */
  const SP_LATER = (j) => !!j && (j.status === 'awaiting_approval' || j.status === 'approved' || j.status === 'prepared' || !!j.approvedAt || !!j.submittedAt || !!AFTER_SUBMIT[j.status]);
  function spontState(j) {
    if (!j) return null;
    if (j.submittedAt || AFTER_SUBMIT[j.status]) return ['submitted', 'Inskickad' + (isYmd(String(j.submittedAt || '').slice(0, 10)) ? ' ' + C.dshort(String(j.submittedAt).slice(0, 10)).replace(/\.$/, '') : '')];
    if (j.status === 'approved' || j.status === 'prepared' || j.approvedAt) return ['approved', 'Godkänd – skicka den själv'];
    if (j.status === 'awaiting_approval') return ['awaiting', 'Väntar på godkännande'];
    if (j.dismissed) return null;
    if (prepPending(j)) return ['ordered', 'Beställd'];
    return null;
  }
  function spontBox(e) {
    const j = jobById('sp-' + e._id), st = spontState(j);
    if (st) return '<div class="spbox st-' + st[0] + '"><div class="main"><small>Spontanansökan</small><b>' + esc(st[1]) + '</b>' + (st[0] === 'ordered' ? '<small>Brev, CV och svar förbereds och granskas. Inget skickas utan ditt godkännande.</small>' : '') + '</div><button class="btn small" type="button" data-job="' + esc(j._id) + '">Öppna</button></div>';
    return '<div class="prep spprep"><button class="btn wide" type="button" data-eact="spont" data-eid="' + esc(e._id) + '">Förbered spontanansökan</button><small>' + (j && !j.dismissed && hasPkg(j) ? 'Det finns redan ett paket – öppna det under Jobb.' : 'Brev och CV anpassas efter arbetsgivaren. Inget skickas.') + '</small></div>';
  }
  async function requestSpont(eid, el) {
    const e = CAR.emps.filter((x) => x._id === eid)[0]; if (!e) return;
    const id = 'sp-' + eid, path = 'career/jobs/' + id;
    if (SP_LATER(jobById(id))) { openJob(id); return; }
    const now = new Date().toISOString(), today = todayStr();
    const lc = e.linkCheck && typeof e.linkCheck === 'object' ? e.linkCheck : {};
    const url = (lc.careerUrl !== 'fail' && safeUrl(e.careerUrl)) || safeUrl(e.careerUrlAlt) || safeUrl(e.website) || '';
    let later = false;
    if (el) el.disabled = true;
    setStatus('saving');
    try {
      const r = await Store.update(path, (cur) => {
        if (!cur || !Object.keys(cur).length) {
          // finns inte – skapa (insert, aldrig överskrivning)
          return { schema: 1, type: 'spontaneous', id, title: 'Spontanansökan – ' + (e.name || eid), employer: e.name || eid, employerId: eid, city: e.city || '', url, category: 'annat', status: 'discovered', active: true, priority: 'medium', discoveredAt: today, prepRequested: true, prepRequestedAt: now, history: [{ at: now, by: 'adam', status: 'discovered', note: 'Spontanansökan beställd av Adam' }] };
        }
        if (SP_LATER(cur)) { later = true; return cur; }
        const next = Object.assign({}, cur, { prepRequested: true, prepRequestedAt: now, updatedAt: now }, cur.dismissed ? { dismissed: false } : {});
        next.history = mergeHistory(cur.history, [{ at: now, by: 'adam', status: cur.status || 'discovered', note: 'Spontanansökan beställd av Adam' }]);
        return next;
      });
      applyCareerDoc(path, r.data);
      setStatus(ls.get(DIRTY) === '1' ? 'saving' : 'saved');
      render();
      if (later) { openJob(id); return; }
      openEmp(eid); toast('Spontanansökan är beställd');
    } catch (err) {
      setStatus('error'); if (el) el.disabled = false;
      sheetMsg('Kunde inte spara (' + ((err && (err.code || err.message)) || 'okänt fel') + '). Försök igen.');
    }
  }
  function openEmp(id) {
    const e = CAR.emps.filter((x) => x._id === id)[0]; if (!e) return;
    sheetState = { type: 'emp', id };
    const lc = e.linkCheck && typeof e.linkCheck === 'object' ? e.linkCheck : {};
    const career = (lc.careerUrl === 'fail' && safeUrl(e.careerUrlAlt)) || safeUrl(e.careerUrl) || safeUrl(e.careerUrlAlt);
    const site = safeUrl(e.website), openU = safeUrl(e.openingsUrl), contactU = safeUrl(e.contactUrl), portal = safeUrl(e.spontaneousPortalUrl);
    const rows = [['Bransch', e.industry], ['Ort', e.city], ['Relevanta avdelningar', (e.departments || []).join(', ')], ['Spontanansökan', e.spontaneous ? (e.spontaneousReason || 'Föreslagen') : ''], ['Senast sett jobb', e.lastJobSeen ? C.dshort(e.lastJobSeen) : ''], ['Jobb sedda', e.jobsSeen]];
    const jobs = liveJobs().filter((j) => j.employerId === id && !isSpont(j));
    const ext = (u, t) => '<a class="btn ghost" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + t + ' ' + svg('ext') + '</a>';
    let html = sheetHead(e.name || id);
    html += '<div class="pills left mb">' + spontBadge(e) + (isoDay(e.verifiedAt) ? '<span class="pill verified">Verifierad ' + esc(isoDay(e.verifiedAt).replace(/\.$/, '')) + '</span>' : '') + '</div>';
    html += spontBox(e);
    if (strVal(e.about)) html += '<p class="body-text">' + esc(e.about) + '</p>';
    html += '<div class="kv">' + rows.filter((r) => r[1]).map((r) => '<div><small>' + esc(r[0]) + '</small><b>' + esc(r[1]) + '</b></div>').join('') + '</div>';
    const links = [];
    if (site) links.push(ext(site, 'Webbplats'));
    if (career) links.push(ext(career, 'Karriärsida'));
    if (openU && openU !== career) links.push(ext(openU, 'Lediga tjänster'));
    if (contactU) links.push(ext(contactU, 'Kontakt'));
    if (links.length) html += '<div class="btns">' + links.join('') + '</div>';
    if (lc.careerUrl === 'fail') html += '<p class="small warn-text">' + esc(strVal(e.careerUrlNote) || 'Den sparade karriärlänken fungerade inte vid senaste kontrollen.') + '</p>';
    if (strVal(e.careerPageNote)) html += '<p class="small muted">' + esc(e.careerPageNote) + '</p>';
    // spontanansökan: tas den emot, och hur
    const acc = ACC_L[e.acceptsSpontaneous];
    html += '<section class="empsec" aria-label="Spontanansökningar"><h4 class="sec-title">Spontanansökningar</h4><div class="kv"><div><small>Tar emot spontanansökningar</small><b>' + (acc ? esc(acc) : SAKNAS) + '</b></div>' + (portal ? '<div><small>Portal</small><b><a href="' + esc(portal) + '" target="_blank" rel="noopener noreferrer">' + esc(hostOf(portal) || 'Öppna') + '</a></b></div>' : '') + '</div>' +
      (strVal(e.spontaneousInstructions) ? '<p class="small">' + esc(e.spontaneousInstructions) + '</p>' : '') + (safeUrl(e.spontaneousSourceUrl) ? '<p class="small muted">Källa: <a href="' + esc(safeUrl(e.spontaneousSourceUrl)) + '" target="_blank" rel="noopener noreferrer">' + esc(hostOf(e.spontaneousSourceUrl)) + '</a></p>' : '') + '</section>';
    // HR-kontakt: bara verifierade fält, med källa
    const hc = e.hrContact && typeof e.hrContact === 'object' ? e.hrContact : null;
    const hcRows = hc ? [['Namn', strVal(hc.name)], ['Roll', strVal(hc.role)], ['E-post', strVal(hc.email)], ['Telefon', strVal(hc.phone)]].filter((r) => r[1]) : [];
    html += '<section class="empsec" aria-label="HR-kontakt"><h4 class="sec-title">HR-kontakt</h4>' + (hcRows.length ? '<div class="kv">' + hcRows.map((r) => '<div><small>' + r[0] + '</small><b>' + esc(r[1]) + '</b></div>').join('') + '</div>' + (strVal(hc.note) ? '<p class="small muted">' + esc(hc.note) + '</p>' : '') + (safeUrl(hc.sourceUrl) ? '<p class="small muted">Källa: <a href="' + esc(safeUrl(hc.sourceUrl)) + '" target="_blank" rel="noopener noreferrer">' + esc(hostOf(hc.sourceUrl)) + '</a></p>' : '') : '<p class="small">' + SAKNAS + ' – ingen verifierad HR-kontakt.</p>');
    const gc = e.generalContact && typeof e.generalContact === 'object' ? e.generalContact : null;
    if (gc && (strVal(gc.email) || strVal(gc.phone))) html += '<p class="small">Allmän kontakt: ' + esc([strVal(gc.email), strVal(gc.phone)].filter(Boolean).join(' · ')) + (strVal(gc.note) ? ' <span class="muted">(' + esc(gc.note) + ')</span>' : '') + '</p>';
    html += '</section>';
    // lediga tjänster
    const ops = Array.isArray(e.currentOpenings) ? e.currentOpenings.filter((o) => o && typeof o === 'object' && strVal(o.title)) : null;
    if (ops) {
      html += '<section class="empsec" aria-label="Lediga tjänster"><h4 class="sec-title">Lediga tjänster' + (typeof e.currentOpeningsTotal === 'number' && e.currentOpeningsTotal > ops.length ? ' <span class="h-sub">' + esc(ops.length) + ' av ' + esc(e.currentOpeningsTotal >= 100 ? '100+' : e.currentOpeningsTotal) + '</span>' : '') + '</h4>';
      html += ops.length ? '<ul class="oplist">' + ops.map((o) => { const u = safeUrl(o.url); const meta = [strVal(o.city), strVal(o.deadline) ? 'sista dag ' + C.dshort(strVal(o.deadline)) : ''].filter(Boolean).join(' · '); return '<li>' + (u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(o.title) + '</a>' : esc(o.title)) + (meta ? '<small>' + esc(meta) + '</small>' : '') + '</li>'; }).join('') + '</ul>' : '<p class="small muted">Inga lediga tjänster hittades.</p>';
      if (strVal(e.currentOpeningsSource)) html += '<p class="small muted">Källa: ' + esc(e.currentOpeningsSource) + '</p>';
      html += '</section>';
    }
    const rd = strArr(e.relevantDepartments), rr = strArr(e.relevantRoles);
    if (rd.length || rr.length) html += '<section class="empsec" aria-label="Relevant för dig"><h4 class="sec-title">Relevant för dig</h4>' + (rd.length ? '<div class="ad-block"><div class="ad-h">Avdelningar</div><p class="small">' + esc(rd.join(', ')) + '</p></div>' : '') + (rr.length ? '<div class="ad-block"><div class="ad-h">Roller</div><p class="small">' + esc(rr.join(', ')) + '</p></div>' : '') + (strVal(e.relevantNote) ? '<p class="small muted">' + esc(e.relevantNote) + '</p>' : '') + '</section>';
    const nr = strArr(e.needsResearch);
    if (nr.length) html += '<section class="empsec research" aria-label="Behöver undersökas"><h4 class="sec-title">Behöver undersökas</h4><ul class="list">' + nr.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul></section>';
    html += (jobs.length ? '<div class="sec-title">Jobb hos arbetsgivaren</div>' + jobs.map(jobRow).join('') : '') +
      '<form id="empForm" class="form" novalidate>' + fieldHtml({ k: 'notes', l: 'Anteckningar', t: 'textarea' }, e.notes) + formBtns(false, 'Stäng') + '</form>';
    if ($('#overlay').hidden) showSheet(html, 'Arbetsgivare'); else { $('#sheet').innerHTML = '<div class="grab" aria-hidden="true"></div>' + html; $('#sheet').scrollTop = 0; }
  }
  async function saveEmp() {
    const el = $('#f_notes'), id = sheetState.id;
    setStatus('saving');
    try { const r = await Store.update('career/employers/' + id, { notes: el ? el.value.trim() : '', updatedAt: new Date().toISOString() }); applyCareerDoc('career/employers/' + id, r.data); setStatus('saved'); closeSheet(); render(); toast('Sparat'); }
    catch (e) { setStatus('error'); sheetMsg('Kunde inte spara (' + ((e && (e.code || e.message)) || 'okänt fel') + ').'); }
  }
  function openReport() {
    const rep = CAR.reps.filter((r) => !r.test)[0] || CAR.reps[0]; if (!rep) return;
    const c = rep.counts || {};
    const top = (rep.top || []).map(jobById).filter(Boolean);
    let h = sheetHead('Dagsrapport ' + C.dshort(rep.date));
    h += '<div class="grid3">' + [['Nya jobb', c.newFound], ['Relevanta', c.relevant], ['Hög prioritet', c.high], ['Medel', c.medium], ['Låg', c.low], ['Ej behörig', c.notEligible], ['Sökningar', c.searches], ['Dubbletter', c.duplicates], ['Utgångna', c.expired]].filter((x) => x[1] != null).map((x) => '<div class="num"><small>' + x[0] + '</small><b>' + esc(x[1]) + '</b></div>').join('') + '</div>';
    if (rep.summary) h += '<p class="body-text">' + esc(rep.summary) + '</p>';
    if (top.length) h += '<div class="sec-title">Dagens bästa möjligheter</div>' + top.map(jobRow).join('');
    if (rep.errors && rep.errors.length) h += '<div class="sec-title">Problem under sökningen</div><ul class="list err">' + rep.errors.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
    if (rep.sources && rep.sources.length) h += '<div class="sec-title">Källor</div><ul class="list">' + rep.sources.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>';
    showSheet(h, 'Dagsrapport');
  }

  /* ---------- export ---------- */
  async function exportAll() {
    const payload = { exportedAt: new Date().toISOString(), app: 'Personal HQ', schema: 1, state: S, career: { meta: CAR.meta, jobs: CAR.jobs, employers: CAR.emps, reports: CAR.reps }, tiktok: { latest: TT.latest, daily: TT.daily }, cv: CVS.list };
    const name = 'personal-hq-' + todayStr() + '.json', json = JSON.stringify(payload, null, 2);
    // iPhone: dela-arket (spara i Filer/iCloud). Annars vanlig nedladdning.
    try {
      if (typeof File === 'function' && navigator.share && navigator.canShare) {
        const file = new File([json], name, { type: 'application/json' });
        if (navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: name }); toast('Exporten är delad'); return; }
          catch (e) { if (e && e.name === 'AbortError') { toast('Exporten avbröts'); return; } /* annars: ladda ner i stället */ }
        }
      }
    } catch (e) { /* fall tillbaka */ }
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
      toast('Exporten är skapad');
    } catch (e) { toast('Exporten misslyckades'); }
  }

  /* ---------- inställningar / menyer ---------- */
  async function openSettings() {
    const theme = ls.get(THEME) || 'auto';
    const fa = await Auth.faceIdAvailable(), fe = Auth.faceIdEnabled();
    sheetState = { type: 'settings' };
    let h = sheetHead('Inställningar');
    h += '<div class="linklist">' +
      '<button class="row" data-act="lockNow"><span class="main"><b>Lås nu</b><small>Kräver PIN eller Face ID</small></span></button>' +
      (fa || fe ? '<button class="row" data-act="' + (fe ? 'faceOff' : 'faceOn') + '"><span class="main"><b>' + (fe ? 'Stäng av Face ID' : 'Aktivera Face ID') + '</b><small>PIN fungerar alltid som reserv</small></span></button>' : '') +
      '<button class="row" data-act="changePin"><span class="main"><b>Byt PIN-kod</b></span></button>' +
      '<button class="row" data-act="export"><span class="main"><b>Exportera all data</b><small>JSON-fil med allt i appen</small></span></button>' +
      '</div>';
    h += '<div class="sec-title">Utseende</div><div class="seg" style="--n:3">' + [['auto', 'Auto'], ['light', 'Ljust'], ['dark', 'Mörkt']].map((x) => '<button data-theme-set="' + x[0] + '" aria-selected="' + (theme === x[0]) + '">' + x[1] + '</button>').join('') + '</div>';
    if (Store.mock) h += '<div class="sec-title">Testläge</div><div class="linklist"><button class="row" data-act="resetMock"><span class="main"><b>Återställ testdata</b><small>Läser in seed/docs.json igen</small></span></button></div>';
    h += '<div class="linklist mt"><button class="row danger-row" data-act="signOut"><span class="main"><b>Logga ut</b></span></button></div>';
    h += '<div class="small muted center mt">Adam HQ · ' + (Store.mock ? 'testläge' : 'Supabase') + ' · version ' + esc(APP_VERSION) + '</div>';
    showSheet(h, 'Inställningar');
  }
  function openKeMenu() {
    sheetState = { type: 'menu' };
    showSheet(sheetHead('Karriär & Ekonomi') + '<div class="linklist">' +
      '<button class="row" data-sub="arb"><span class="main"><b>Arbetsgivare</b><small>' + CAR.emps.length + ' st</small></span>' + svg('chev', 'chev') + '</button>' +
      '<button class="row" data-sub="stat"><span class="main"><b>Statistik</b></span>' + svg('chev', 'chev') + '</button>' +
      '<button class="row" data-act="cvlist"><span class="main"><b>Mina CV</b><small>' + CVS.list.length + ' versioner</small></span>' + svg('chev', 'chev') + '</button>' +
      '<button class="row" data-act="report"><span class="main"><b>Senaste dagsrapport</b></span>' + svg('chev', 'chev') + '</button>' +
      '<button class="row" data-act="export"><span class="main"><b>Exportera all data</b><small>JSON-fil med allt i appen</small></span></button></div>', 'Meny');
  }
  function plusAction() {
    const t = ui.tab;
    if (t === 'hem') { openSheet('event', undefined, { date: ui.hemSeg === 'vecka' ? ui.day : todayStr() }); return; }
    if (t === 'ke') { if (ui.keSeg === 'ekonomi') openSheet('spend'); else openJobAdd(); return; }
    if (t === 'halsa') { if (ui.halsaSeg === 'gym') openSheet('workout'); else if (ui.halsaSeg === 'somn') openSheet('sleep'); else if (ui.book) openSheet('bnote', undefined, { bookId: ui.book }); else openSheet('book'); return; }
    if (t === 'musik') { openSheet('mplan'); return; }
    if (t === 'mal') { openSheet(ui.malSeg === 'mal' ? 'goal' : ui.malSeg === 'todo' ? 'todo' : 'remind'); }
  }

  /* ---------- datumval i att göra/påminnelse ---------- */
  function setDateMode(m) {
    if (!sheetState || !TYPES[sheetState.type] || !TYPES[sheetState.type].dateMode) return;
    sheetState.dmode = m;
    Array.prototype.forEach.call(document.querySelectorAll('#sheet [data-dmode]'), (b) => { b.setAttribute('aria-selected', b.dataset.dmode === m); b.setAttribute('aria-checked', b.dataset.dmode === m); });
    Array.prototype.forEach.call(document.querySelectorAll('#sheet [data-dmf]'), (f) => { f.hidden = m !== 'pick'; });
    const due = $('#f_due');
    if (m === 'pick' && due && !due.value) due.value = todayStr();
  }
  /* skjut upp till imorgon (från Hem › Viktigast idag), med Ångra */
  function snoozeTask(tid, el) {
    whenSynced(() => {
      const t = S.tasks.filter((x) => x.id === tid)[0]; if (!t) return;
      const prev = t.due;
      t.due = ymd(addDays(new Date(), 1)); save();
      const row = el && el.closest ? el.closest('.row') : null;
      if (row && !reduceMotion()) { row.classList.add('snoozed'); setTimeout(render, 320); } else render();
      toast('Flyttad till imorgon', () => whenSynced(() => { const x = S.tasks.filter((y) => y.id === tid)[0]; if (x) { x.due = prev; save(); render(); } }));
    });
  }
  /* svep vänster på en uppgift i Viktigast idag = skjut upp till imorgon */
  let swipeAt = 0;
  (function swipe() {
    let st = null;
    document.addEventListener('pointerdown', (e) => {
      const row = e.target.closest && e.target.closest('.htask');
      if (!row || e.pointerType === 'mouse' || e.target.closest('.check,.snz')) { st = null; return; }
      st = { row, x: e.clientX, y: e.clientY, dx: 0, on: false };
    }, { passive: true });
    document.addEventListener('pointermove', (e) => {
      if (!st) return;
      const dx = e.clientX - st.x, dy = e.clientY - st.y;
      if (!st.on) { if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { st = null; return; } if (dx < -10) st.on = true; }
      if (st.on) { st.row.classList.add('drag'); st.dx = Math.min(0, dx); st.row.style.transform = 'translateX(' + Math.max(-120, st.dx) + 'px)'; st.row.classList.toggle('swipe-ready', st.dx < -80); }
    }, { passive: true });
    const end = () => {
      if (!st) return;
      const s0 = st; st = null;
      if (!s0.on) return;
      swipeAt = Date.now();
      s0.row.style.transform = '';
      s0.row.classList.remove('swipe-ready', 'drag');
      const b = s0.row.querySelector('[data-snooze]');
      if (s0.dx < -80 && b) snoozeTask(b.dataset.snooze, b);
    };
    document.addEventListener('pointerup', end, { passive: true });
    document.addEventListener('pointercancel', end, { passive: true });
  })();

  /* ---------- toast ---------- */
  let toastT = null, toastUndo = null;
  /* undo: valfri funktion – då visas "Ångra" i toasten i ca 6 sekunder */
  function toast(t, undo) {
    const el = $('#toast'); if (!el) return;
    toastUndo = typeof undo === 'function' ? undo : null;
    if (toastUndo) { el.innerHTML = '<span>' + esc(t) + '</span><button class="toast-act" type="button" data-undo="1">Ångra</button>'; el.classList.add('act'); }
    else { el.textContent = t; el.classList.remove('act'); }
    el.classList.add('on'); clearTimeout(toastT);
    toastT = setTimeout(() => { el.classList.remove('on', 'act'); toastUndo = null; }, toastUndo ? 6000 : 1800);
  }

  /* ---------- klick ---------- */
  document.addEventListener('click', (e) => {
    if (!appVisible) return;
    if (swipeAt && Date.now() - swipeAt < 450 && e.target.closest && e.target.closest('.htask')) return;
    const el = e.target.closest('[data-tab],[data-go],[data-seg],[data-sub],[data-act],[data-add],[data-edit],[data-done],[data-day],[data-week],[data-rec],[data-month],[data-book],[data-page],[data-cprio],[data-job],[data-cact],[data-emp],[data-cv],[data-cvcopy],[data-pkg],[data-pkgcopy],[data-type],[data-close],[data-del],[data-tt],[data-theme-set],[data-undo],[data-jdel],[data-jrestore],[data-eact],[data-snooze],[data-dmode],#overlay');
    if (!el) return;
    const d = el.dataset;
    if (el.id === 'overlay') { if (e.target === el) closeSheet(); return; }
    if (d.close) { closeSheet(); return; }
    if (d.undo) { const fn = toastUndo; toastUndo = null; clearTimeout(toastT); $('#toast').classList.remove('on', 'act'); if (fn) fn(); return; }
    if (d.eact === 'spont') { requestSpont(d.eid, el); return; }
    if (d.dmode) { setDateMode(d.dmode); return; }
    if (d.snooze) { snoozeTask(d.snooze, el); return; }
    if (d.jdel) { dismissJob(d.jdel, true); return; }
    if (d.jrestore) { restoreJob(d.jrestore, false); return; }
    if (d.tab) {
      if (d.tab === ui.tab) { // tryck på aktiv flik: tillbaka till toppnivå
        if (ui.tab === 'ke') ui.keSub = '';
        if (ui.tab === 'halsa') ui.book = null;
        render(); window.scrollTo({ top: 0, behavior: 'smooth' }); return;
      }
      go(d.tab); return;
    }
    if (d.go) { const p = d.go.split(':'); closeSheet(); if (p[0] === 'musik' && p[1] === 'ach') { go('musik'); setTimeout(() => { const a = $('#ach'); if (a) a.scrollIntoView({ behavior: 'smooth' }); }, 60); return; } go(p[0], p[1]); return; }
    if (d.seg) { const p = d.seg.split(':'); ui[p[0]] = p[1]; if (p[0] === 'keSeg') ui.keSub = ''; if (p[0] === 'halsaSeg') ui.book = null; saveUi(); render(); window.scrollTo(0, 0); return; }
    if (d.sub !== undefined) { closeSheet(); ui.keSub = d.sub; if (ui.tab !== 'ke') { go('ke'); ui.keSub = d.sub; } render(); window.scrollTo(0, 0); return; }
    if (d.themeSet) { if (d.themeSet === 'auto') ls.del(THEME); else ls.set(THEME, d.themeSet); applyTheme(); Array.prototype.forEach.call(document.querySelectorAll('[data-theme-set]'), (b) => b.setAttribute('aria-selected', b.dataset.themeSet === d.themeSet)); return; }
    if (d.act) {
      const a = d.act;
      if (a === 'plus') plusAction();
      else if (a === 'settings') openSettings();
      else if (a === 'weather') { openWeather(); refreshWeather(false); }
      else if (a === 'checkin') whenSynced(() => openCheckin(d.ym));
      else if (a === 'paydone') whenSynced(() => { const err = C.applyPayPlan(d.ym, todayStr()); if (err) { toast(err); return; } save(); render(); toast('Snyggt! Lönen är fördelad och sparad'); });
      else if (a === 'ciplan') { const st = sheetState; if (st && st.plan) { const a1 = $('#ci_in'), a2 = $('#ci_inv'); if (a1) a1.value = st.plan.buf; if (a2) a2.value = st.plan.inv; } }
      else if (a === 'kemenu') openKeMenu();
      else if (a === 'export') exportAll();
      else if (a === 'addjob') openJobAdd();
      else if (a === 'report') openReport();
      else if (a === 'cvlist') openCvList();
      else if (a === 'dismissed') openDismissed();
      else if (a === 'lockNow') { closeSheet(); Auth.lockNow(); }
      else if (a === 'signOut') { closeSheet(); signOut(); }
      else if (a === 'changePin') { closeSheet(); Auth.changePin(); }
      else if (a === 'faceOn') { Auth.enableFaceId().then(() => { toast('Face ID är aktiverat'); openSettings(); }, (err) => toast('Face ID kunde inte aktiveras (' + (err.name || 'fel') + ')')); }
      else if (a === 'faceOff') { Auth.disableFaceId(); toast('Face ID är avstängt'); openSettings(); }
      else if (a === 'resetMock') { if (window.confirm('Återställa all testdata till seed?')) { Store.resetMock().then(() => { [CACHE, DIRTY, BASE, BASEDOC].forEach(ls.del); location.reload(); }); } }
      else if (a === 'reloadCareer') { loadCareer().then(render); }
      else if (a === 'ttRefresh') { refreshTikTok(); }
      else if (a === 'clearSample') whenSynced(() => { ['events', 'tasks', 'income', 'fixed', 'wishes', 'goals'].forEach((k) => { S[k] = S[k].filter((x) => !x.ex); }); S.buffer = { target: 0, saved: 0, monthly: 0 }; S.sample = false; save(); render(); });
      else if (a === 'clearDone') { const k = d.kind; whenSynced(() => { S.tasks = S.tasks.filter((x) => !(x.done && (!k || x.kind === k))); save(); render(); }); }
      return;
    }
    if (d.job) { if (!$('#overlay').hidden && sheetState && ['job', 'emp', 'report', 'cv', 'cvlist'].indexOf(sheetState.type) < 0) closeSheet(); openJob(d.job); return; }
    if (d.emp) { openEmp(d.emp); return; }
    if (d.cv) { openCv(d.cv, sheetState && sheetState.type === 'job' ? sheetState.id : null); return; }
    if (d.cvcopy) { const c = cvById(d.cvcopy); if (c) copyText(cvPlainText(c), el, 'CV-texten är kopierad'); return; }
    if (d.cact) { careerAction(d.cact, el); return; }
    if (d.pkg) { pkgAction(d.pkg, el); return; }
    if (d.pkgcopy !== undefined) { const j = sheetState && sheetState.type === 'job' ? jobById(sheetState.id) : null; const o = j && pkgAnswers(j.applyAnswers)[+d.pkgcopy]; if (o) copyText(o.a, el, 'Kopierat'); return; }
    if (d.cprio !== undefined) { ui.cprio = d.cprio; render(); return; }
    if (d.tt) { ui.ttSort = d.tt; saveUi(); render(); return; }
    if (d.type) { openSheet(d.type, undefined, sheetState && sheetState.preset); return; }
    if (d.del) {
      if (!delArmed) { delArmed = true; el.textContent = 'Tryck igen för att ta bort'; el.classList.add('armed'); return; }
      const T = TYPES[sheetState.type], id = sheetState.id, typ = sheetState.type;
      whenSynced(() => {
        S[T.coll] = S[T.coll].filter((x) => x.id !== id);
        if (typ === 'book') { S.bnotes = S.bnotes.filter((n) => n.bookId !== id); ui.book = null; }
        closeSheet(); save(); render(); toast('Borttaget');
      });
      return;
    }
    if (d.month !== undefined) {
      const mstep = +d.month;
      if (mstep === 0) ui.month = todayStr().slice(0, 7);
      else { const mq = ui.month.split('-'), mdt = new Date(+mq[0], +mq[1] - 1 + mstep, 1); ui.month = mdt.getFullYear() + '-' + pad(mdt.getMonth() + 1); }
      render(); return;
    }
    if (d.book !== undefined) { ui.book = d.book || null; render(); window.scrollTo(0, 0); return; }
    if (d.page) { openSheet('pageup', d.page); return; }
    if (d.add) {
      const p2 = {};
      if (d.date) { if (d.add === 'event') p2.date = d.date; if (d.add === 'remind' || d.add === 'todo') p2.due = d.date; }
      if (d.tag) p2.tag = d.tag;
      if (d.area) p2.area = d.area;
      if (d.bk) p2.bookId = d.bk;
      if (d.ym) p2.month = d.ym;
      openSheet(d.add, undefined, p2); return;
    }
    if (d.edit) { const p = d.edit.split(':'); openSheet(p[0], TYPES[p[0]] && TYPES[p[0]].single ? undefined : p[1]); return; }
    if (d.done) {
      const tid = d.done;
      whenSynced(() => {
        const t = S.tasks.filter((x) => x.id === tid)[0]; if (!t) return;
        t.done = !t.done; save(); toast(t.done ? 'Klart' : 'Ångrat');
        // bock-animation: data sparas direkt, listan ritas om när animationen är klar
        if (t.done && !reduceMotion() && document.body.contains(el)) {
          el.classList.add('on', 'pop'); el.innerHTML = svg('check');
          const row = el.closest('.row'); if (row) row.classList.add('leaving');
          setTimeout(render, 420);
        } else render();
      });
      return;
    }
    if (d.day) { ui.day = d.day; render(); return; }
    if (d.week !== undefined) {
      const n = +d.week;
      ui.week = n === 0 ? ymd(monday(new Date())) : ymd(addDays(parse(ui.week), n * 7));
      ui.day = n === 0 ? todayStr() : ui.week; render(); return;
    }
    if (d.rec) { const r = d.rec; whenSynced(() => { if (r === '1') S.rec.log.push(todayStr()); else S.rec.log.pop(); save(); render(); }); }
  });
  document.addEventListener('submit', (e) => {
    const id = e.target.id;
    if (id === 'sheetForm') { e.preventDefault(); whenSynced(submitSheet); }
    else if (id === 'checkinForm') { e.preventDefault(); whenSynced(submitCheckin); }
    else if (id === 'jobForm') { e.preventDefault(); saveJob(); }
    else if (id === 'jobAddForm') { e.preventDefault(); addJob(); }
    else if (id === 'empForm') { e.preventDefault(); saveEmp(); }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'ccat') { ui.ccat = e.target.value; render(); }
    else if (e.target.id === 'cyear') { ui.cyear = e.target.value; render(); }
  });
  document.addEventListener('input', (e) => { if (e.target.classList && e.target.classList.contains('invalid')) e.target.classList.remove('invalid'); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#overlay').hidden) closeSheet(); });

  /* ---------- realtid ---------- */
  Store.subscribe((ev) => {
    if (!ev.path || !loaded || !S) return;
    if (ev.path === 'state') {
      if (!ev.data) return;
      if (ev.updated_at && ev.updated_at === base) return;              // eko av vår egen skrivning
      if (pendingSnap && canon(ev.data) === pendingSnap) return;         // eko innan skrivningen svarat
      if (!isDirty() && !writing && canon(ev.data) === canon(S)) { setBase(ev.updated_at, ev.data); return; }
      // ändring från en annan enhet: ersätt, eller slå ihop med osparade lokala ändringar
      if (absorbRemote({ data: ev.data, updated_at: ev.updated_at }) === 'merged') { clearTimeout(timer); timer = setTimeout(flush, 600); }
      render(); return;
    }
    if (ev.path === 'career' || ev.path.indexOf('career/') === 0) {
      applyCareerDoc(ev.path, ev.data);
      if (sheetState && sheetState.type === 'job' && ev.path === 'career/jobs/' + sheetState.id && !$('#overlay').hidden && !document.activeElement.closest('#jobForm')) openJob(sheetState.id);
      if (sheetState && sheetState.type === 'dismissed' && ev.path.indexOf('career/jobs/') === 0 && !$('#overlay').hidden) openDismissed();
      render(); return;
    }
    if (ev.path.indexOf('cv/') === 0) {
      applyCvDoc(ev.path, ev.data);
      if (sheetState && sheetState.type === 'cv' && ev.path === 'cv/' + sheetState.id) openCv(sheetState.id, sheetState.fromJob);
      return;
    }
    if (ev.path.indexOf('tiktok/') === 0) { loadTikTok().then(() => { if ((ui.tab === 'musik' || ui.tab === 'hem' || ui.tab === 'mal') && $('#overlay').hidden) render(); }); }
  });
  // efter (åter)anslutning av realtidskanalen: läs om, eftersom ändringar kan ha missats
  Store.onStatus((st) => { if (st === 'SUBSCRIBED' && appVisible) resync(); });

  /* ---------- TikTok: uppdatera när fliken öppnas och var 5:e minut ---------- */
  let ttBusy = false;
  async function refreshTikTok() {
    if (ttBusy || !appVisible) return; ttBusy = true;
    await loadTikTok(); ttBusy = false;
    if (ui.tab === 'musik') render();
  }
  setInterval(() => { if (appVisible && document.visibilityState === 'visible') refreshTikTok(); }, 5 * 60 * 1000);
  // väder: hämta om var 15:e minut när appen är synlig
  setInterval(() => { if (appVisible && document.visibilityState === 'visible') refreshWeather(false); }, 60 * 1000);
  // håll "Nu / Nästa" och hälsningen färska
  setInterval(() => { if (appVisible && ui.tab === 'hem' && $('#overlay').hidden && document.visibilityState === 'visible') render(); }, 60 * 1000);

  /* ---------- sekretesskydd i appväxlaren + omläsning när appen blir synlig ---------- */
  const shield = (on) => { const el = $('#shield'); if (el) el.hidden = !on; };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { shield(true); return; }
    shield(false);
    if (appVisible) { resync(); if ($('#overlay').hidden) render(); }
  });
  window.addEventListener('pagehide', () => shield(true));
  window.addEventListener('pageshow', () => { if (document.visibilityState !== 'hidden') shield(false); });

  /* ---------- start / städning ---------- */
  /* körs vid VARJE utloggning (manuell, för många PIN-fel, glömt PIN, SIGNED_OUT-händelse) */
  function wipeLocal() {
    clearTimeout(timer); clearTimeout(retryTimer); clearTimeout(readTimer);
    ['hq-', 'hq-mock-'].forEach((p) => ['state-cache-v1', 'state-dirty', 'state-base', 'state-basedoc'].forEach((k) => ls.del(p + k)));
    clearConflictCopies();
    S = null; C.setState(null); loaded = false; remoteOk = false; base = null; baseDoc = null; rowExists = false; editSeq++;
    dataReady = null;
    Store.stopRealtime();
    CAR.meta = null; CAR.jobs = []; CAR.emps = []; CAR.reps = []; CAR.ready = false; CAR.err = '';
    CVS.list = []; CVS.ready = false; CVS.err = '';
    TT.latest = null; TT.daily = []; TT.status = null;
  }
  async function signOut() {
    if (isDirty()) { await flush(); if (isDirty() && !window.confirm('Allt är inte sparat i molnet än. Logga ut ändå? Osparade ändringar försvinner.')) return; }
    Auth.signOut();
  }
  function showApp() {
    appVisible = true;
    $('#app').hidden = false;
    if (!$('#tabbar').innerHTML) buildNav();
    $('#mockBadge').hidden = !Store.mock;
    applyHash(true);
  }
  function hideApp() {
    appVisible = false;
    dataReady = null; // nästa upplåsning läser om allt från servern
    if (!$('#overlay').hidden) { $('#overlay').classList.remove('open'); $('#overlay').hidden = true; $('#sheet').innerHTML = ''; sheetState = null; }
    document.body.classList.remove('noscroll');
    $('#app').hidden = true;
    $('#view').innerHTML = ''; $('#hdr').innerHTML = ''; $('#segs').innerHTML = '';
  }
  function gateMsg(html) { const g = $('#gate'); g.hidden = false; document.body.classList.add('gated'); g.innerHTML = '<div class="gate-in">' + html + '</div>'; return g; }
  let dataReady = null;
  async function onUnlocked() {
    if (!dataReady) dataReady = (async () => {
      setStatus('loading');
      const r = await loadState();
      if (r === 'error') throw new Error('Kunde inte läsa dina data. Kontrollera nätet och försök igen.' + (window.__hqErr ? ' (' + window.__hqErr + ')' : ''));
      if (r === 'empty') return 'empty';
      await Promise.all([loadCareer(), loadTikTok(), loadCVs()]);
      Store.startRealtime();
      return 'ok';
    })();
    let res;
    try { res = await dataReady; }
    catch (e) {
      dataReady = null;
      const g = gateMsg('<h1 class="gate-title">Adam HQ</h1><p class="gate-msg">' + esc(e.message) + '</p><div class="gate-form"><button class="btn wide" id="gRetryLoad" type="button">Försök igen</button></div>');
      g.querySelector('#gRetryLoad').addEventListener('click', () => { g.hidden = true; onUnlocked(); });
      return;
    }
    if (res === 'empty') {
      // ingen data på servern och ingen lokal kopia: skapa INTE tomt automatiskt
      dataReady = null;
      const g = gateMsg('<h1 class="gate-title">Ingen data hittades</h1><p class="gate-sub">Det finns inget sparat i molnet för den här appen, och ingen kopia på den här enheten. Om du väntar på en import, vänta och försök igen.</p><div class="gate-form"><button class="btn wide" id="gRetryLoad" type="button">Försök igen</button><button class="btn ghost wide" id="gStartEmpty" type="button">Starta tomt</button></div>');
      g.querySelector('#gRetryLoad').addEventListener('click', () => { g.hidden = true; onUnlocked(); });
      g.querySelector('#gStartEmpty').addEventListener('click', async () => {
        if (!window.confirm('Starta med en helt tom app? Det skapar ett nytt, tomt dokument i molnet.')) return;
        g.hidden = true; document.body.classList.remove('gated');
        useState({}); loaded = true; rowExists = false; base = null; baseDoc = null;
        save(); clearTimeout(timer); await flush();
        await Promise.all([loadCareer(), loadTikTok(), loadCVs()]); Store.startRealtime();
        dataReady = Promise.resolve('ok');
        showApp();
      });
      return;
    }
    showApp();
  }
  async function boot() {
    try { await Store.init(); }
    catch (e) {
      gateMsg('<h1 class="gate-title">Adam HQ</h1><p class="gate-msg">' + esc(e.message || 'Kunde inte starta.') + '</p><button class="btn wide" onclick="location.reload()">Ladda om</button>');
      return;
    }
    if (Store.mock) document.documentElement.classList.add('is-mock');
    await Auth.start({ store: Store, onUnlocked, onLock: hideApp, onSignedOut: wipeLocal });
  }
  // för tester i testläge
  if (Store.mock) window.__hq = { get S() { return S; }, C, CAR, TT, CVS, ui, cvForJob, cvPlainText, flush, render, resync, get base() { return base; }, jobNextActions, adInactive, notOpportunity, canPrep, prepPending, hasPkg, needsInfo, spontState, openEmp, openJob, applyCareerDoc, WX, refreshWeather, wxHours, homeTasks, ttStats, ttWeek, snoozeTask };
  boot();
})();

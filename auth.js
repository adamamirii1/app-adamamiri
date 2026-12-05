/* Adam HQ – inloggning (e-postkod via Supabase) och applås (PIN + Face ID via WebAuthn).
   Låset ligger ovanpå inloggningen: appen renderas inte förrän låset är öppnat. */
(function () {
  'use strict';
  const cfg = window.HQ_CONFIG || {};
  const LK = { hash: 'hq-pin-hash', salt: 'hq-pin-salt', len: 'hq-pin-len', fails: 'hq-pin-fails', cred: 'hq-webauthn-id' };
  const MAX_FAILS = 5;
  const BG_LOCK_MS = 5 * 60 * 1000;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* */ } }
  };
  const b64 = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const unb64 = (str) => { str = str.replace(/-/g, '+').replace(/_/g, '/'); while (str.length % 4) str += '='; const s = atob(str), b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };
  const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));

  let opts = null, gate = null, unlocked = false, hiddenAt = 0, store = null;

  /* ---------- PIN ---------- */
  async function hashPin(pin, saltBytes) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' }, key, 256);
    return b64(bits);
  }
  const pinIsSet = () => !!(ls.get(LK.hash) && ls.get(LK.salt));
  async function setPin(pin) {
    const salt = rnd(16);
    ls.set(LK.hash, await hashPin(pin, salt));
    ls.set(LK.salt, b64(salt));
    ls.set(LK.len, String(pin.length));
    ls.set(LK.fails, '0');
  }
  async function checkPin(pin) {
    const h = await hashPin(pin, unb64(ls.get(LK.salt)));
    const want = ls.get(LK.hash) || '';
    let diff = h.length ^ want.length;
    for (let i = 0; i < Math.min(h.length, want.length); i++) diff |= h.charCodeAt(i) ^ want.charCodeAt(i);
    return diff === 0;
  }
  function clearLock() { Object.values(LK).forEach(ls.del); }

  /* ---------- Face ID (WebAuthn, plattformsautentiserare) ---------- */
  async function faceIdAvailable() {
    try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch (e) { return false; }
  }
  async function enableFaceId() {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: rnd(32),
        rp: { name: 'Adam HQ', id: location.hostname },
        user: { id: rnd(16), name: cfg.ownerEmail || 'adam', displayName: 'Adam' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
        timeout: 60000,
        attestation: 'none'
      }
    });
    if (!cred) throw new Error('Ingen nyckel skapades');
    ls.set(LK.cred, b64(cred.rawId));
  }
  async function faceIdUnlock() {
    const id = ls.get(LK.cred); if (!id) return false;
    const a = await navigator.credentials.get({
      publicKey: { challenge: rnd(32), allowCredentials: [{ id: unb64(id), type: 'public-key' }], userVerification: 'required', timeout: 60000, rpId: location.hostname }
    });
    return !!a;
  }

  /* ---------- skärmar ---------- */
  function show(html) {
    gate.innerHTML = '<div class="gate-in">' + html + '</div>';
    gate.hidden = false;
    document.body.classList.add('gated');
  }
  function hide() { gate.hidden = true; gate.innerHTML = ''; document.body.classList.remove('gated'); }
  const mark = '<div class="gate-mark" aria-hidden="true"><i></i><i></i><i></i></div>';

  /* inloggning med e-post och lösenord (Supabase gratisnivå kan inte ändra mejlmallar, därför inte kod) */
  const SITE = 'https://app.adamamiri.com/';
  const MIN_PW = 10;
  const ownerOk = (email) => { const owner = String(cfg.ownerEmail || '').trim().toLowerCase(); return !!owner && email === owner; };
  const msgHtml = (msg, ok) => (msg ? '<p class="gate-msg' + (ok ? ' ok' : '') + '" role="alert">' + esc(msg) + '</p>' : '');
  function svError(err) {
    const m = String((err && err.message) || '');
    if (/invalid login credentials/i.test(m)) return 'Fel e-post eller lösenord.';
    if (/email not confirmed/i.test(m)) return 'Mejladressen är inte bekräftad än. Tryck på länken i mejlet först.';
    if (/already registered|already exists/i.test(m)) return 'Kontot finns redan. Logga in i stället.';
    if (/rate limit|too many/i.test(m)) return 'För många försök. Vänta en stund och försök igen.';
    if (/password/i.test(m)) return 'Lösenordet godtogs inte: ' + m;
    return 'Något gick fel: ' + (m || 'okänt fel') + '.';
  }
  function showLogin(msg, mode, okMsg, keepEmail) {
    mode = mode || 'login';
    const signup = mode === 'signup';
    show(mark + '<h1 class="gate-title">' + (signup ? 'Skapa konto' : 'Adam HQ') + '</h1>' +
      '<p class="gate-sub">' + (signup ? 'Första gången: välj ett lösenord på minst ' + MIN_PW + ' tecken.' : 'Logga in med e-post och lösenord.') + '</p>' +
      msgHtml(msg) + msgHtml(okMsg, true) +
      '<form id="gLoginForm" class="gate-form" novalidate>' +
      '<label class="sr" for="gEmail">E-post</label><input id="gEmail" type="email" autocomplete="username" inputmode="email" placeholder="E-post" value="' + esc(keepEmail || '') + '" required>' +
      '<label class="sr" for="gPw">Lösenord</label><input id="gPw" type="password" autocomplete="' + (signup ? 'new-password' : 'current-password') + '" placeholder="Lösenord" minlength="' + MIN_PW + '" required>' +
      (signup ? '<label class="sr" for="gPw2">Upprepa lösenord</label><input id="gPw2" type="password" autocomplete="new-password" placeholder="Upprepa lösenord" required>' : '') +
      '<button class="btn wide" type="submit">' + (signup ? 'Skapa konto' : 'Logga in') + '</button>' +
      (signup ? '<button class="linkbtn" type="button" id="gMode">Har du redan konto? Logga in</button>'
        : '<button class="linkbtn" type="button" id="gForgotPw">Glömt lösenord?</button><button class="linkbtn" type="button" id="gMode">Första gången? Skapa konto</button>') +
      '</form>');
    const f = gate.querySelector('#gLoginForm');
    const emailVal = () => gate.querySelector('#gEmail').value.trim().toLowerCase();
    gate.querySelector('#gMode').addEventListener('click', () => showLogin('', signup ? 'login' : 'signup', '', emailVal()));
    const fp = gate.querySelector('#gForgotPw');
    if (fp) fp.addEventListener('click', async () => {
      const email = emailVal();
      if (!email) { showLogin('Skriv din e-post först, tryck sedan på Glömt lösenord.', 'login'); return; }
      if (!ownerOk(email)) { showLogin('Den här appen är privat.', 'login'); return; }
      try {
        const { error } = await store.client.auth.resetPasswordForEmail(email, { redirectTo: SITE });
        if (error) throw error;
        showLogin('', 'login', 'Vi har skickat en länk för att välja nytt lösenord. Öppna den på den här enheten.', email);
      } catch (err) { showLogin(svError(err), 'login', '', email); }
    });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = emailVal(), pw = gate.querySelector('#gPw').value;
      if (!email || !pw) { showLogin('Fyll i e-post och lösenord.', mode, '', email); return; }
      if (!ownerOk(email)) { showLogin('Den här appen är privat.', mode); return; }
      if (signup) {
        if (pw.length < MIN_PW) { showLogin('Lösenordet måste ha minst ' + MIN_PW + ' tecken.', mode, '', email); return; }
        if (pw !== gate.querySelector('#gPw2').value) { showLogin('Lösenorden är olika.', mode, '', email); return; }
      }
      const btn = f.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = signup ? 'Skapar…' : 'Loggar in…';
      try {
        if (signup) {
          const { data, error } = await store.client.auth.signUp({ email, password: pw, options: { emailRedirectTo: SITE } });
          if (error) throw error;
          if (data && data.session) { ls.set(LK.fails, '0'); afterSession(); return; } // om bekräftelse är avstängd
          showLogin('', 'login', 'Vi har skickat en bekräftelselänk till din mejl. Tryck på länken och logga sedan in här.', email);
        } else {
          const { error } = await store.client.auth.signInWithPassword({ email, password: pw });
          if (error) throw error;
          ls.set(LK.fails, '0');
          afterSession();
        }
      } catch (err) { showLogin(svError(err), mode, '', email); }
    });
    setTimeout(() => { const i = gate.querySelector(keepEmail ? '#gPw' : '#gEmail'); if (i) i.focus(); }, 60);
  }
  /* efter länken "glömt lösenord": välj nytt */
  function showNewPassword(msg) {
    unlocked = false; if (opts && opts.onLock) opts.onLock();
    show(mark + '<h1 class="gate-title">Välj nytt lösenord</h1><p class="gate-sub">Minst ' + MIN_PW + ' tecken.</p>' + msgHtml(msg) +
      '<form id="gNewPw" class="gate-form" novalidate><label class="sr" for="gPwN">Nytt lösenord</label><input id="gPwN" type="password" autocomplete="new-password" placeholder="Nytt lösenord">' +
      '<label class="sr" for="gPwN2">Upprepa</label><input id="gPwN2" type="password" autocomplete="new-password" placeholder="Upprepa lösenord">' +
      '<button class="btn wide" type="submit">Spara lösenord</button></form>');
    gate.querySelector('#gNewPw').addEventListener('submit', async (e) => {
      e.preventDefault();
      const a = gate.querySelector('#gPwN').value, b = gate.querySelector('#gPwN2').value;
      if (a.length < MIN_PW) { showNewPassword('Lösenordet måste ha minst ' + MIN_PW + ' tecken.'); return; }
      if (a !== b) { showNewPassword('Lösenorden är olika.'); return; }
      try {
        const { error } = await store.client.auth.updateUser({ password: a });
        if (error) throw error;
        recovering = false;
        clearAuthHash();
        afterSession();
      } catch (err) { showNewPassword(svError(err)); }
    });
  }
  let recovering = /type=recovery/.test(location.hash);
  function clearAuthHash() {
    if (/access_token|type=|error_description/.test(location.hash)) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* */ } }
  }

  /* knappsats för PIN */
  function pad(title, sub, onDone, o) {
    o = o || {};
    let val = '';
    const max = o.len || 6;
    const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', o.left || '', '0', 'del'];
    show(mark + '<h1 class="gate-title">' + esc(title) + '</h1><p class="gate-sub" id="gSub">' + esc(sub) + '</p>' +
      '<div class="pin-dots" id="gDots" aria-live="polite"></div>' +
      '<div class="keypad">' + keys.map((k) => {
        if (k === 'del') return '<button type="button" class="key fn" data-k="del" aria-label="Radera">⌫</button>';
        if (k === 'faceid') return '<button type="button" class="key fn" data-k="faceid" aria-label="Lås upp med Face ID">' + FACE_SVG + '</button>';
        if (k === '') return '<span class="key blank"></span>';
        return '<button type="button" class="key" data-k="' + k + '">' + k + '</button>';
      }).join('') + '</div>' +
      (o.foot || ''));
    const dots = gate.querySelector('#gDots');
    const paint = () => {
      const n = o.len || Math.max(4, val.length);
      let h = ''; for (let i = 0; i < n; i++) h += '<i class="' + (i < val.length ? 'on' : '') + '"></i>';
      dots.innerHTML = h;
      const go = gate.querySelector('#gGo'); if (go) go.disabled = val.length < 4;
    };
    const api = {
      set sub(t) { const s = gate.querySelector('#gSub'); if (s) { s.textContent = t; s.classList.add('err'); } },
      clear() { val = ''; paint(); dots.classList.remove('shake'); void dots.offsetWidth; dots.classList.add('shake'); }
    };
    const submit = () => { if (val.length >= 4) { const v = val; onDone(v, api); } };
    const press = (k) => {
      if (k === 'del') val = val.slice(0, -1);
      else if (k === 'faceid') { if (o.onFace) o.onFace(); return; }
      else if (/^\d$/.test(k) && val.length < max) val += k;
      paint();
      if (o.len && val.length === o.len) setTimeout(submit, 80);
    };
    gate.querySelector('.keypad').addEventListener('click', (e) => { const b = e.target.closest('[data-k]'); if (b) press(b.dataset.k); });
    const go = gate.querySelector('#gGo'); if (go) go.addEventListener('click', submit);
    gate.onkeydown = (e) => { if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') press('del'); else if (e.key === 'Enter') submit(); };
    paint();
    return api;
  }
  const FACE_SVG = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M9 9.5v1M15 9.5v1M12 9.5V13h-1M9.5 15.5c1.4 1.1 3.6 1.1 5 0"/></svg>';

  function setupPin() {
    pad('Skapa en PIN-kod', 'Välj 4–6 siffror. Den låser appen på den här enheten.', (first) => {
      pad('Upprepa PIN-koden', 'Skriv samma kod igen.', async (second, api) => {
        if (second !== first) { setupPin(); setTimeout(() => { const s = gate.querySelector('#gSub'); if (s) { s.textContent = 'Koderna var olika. Börja om.'; s.classList.add('err'); } }, 0); return; }
        await setPin(first);
        if (await faceIdAvailable()) offerFaceId(); else finishUnlock();
      }, { len: first.length });
    }, { foot: '<button class="btn wide" id="gGo" type="button" disabled>Fortsätt</button>' });
  }
  function offerFaceId(msg) {
    show(mark + '<h1 class="gate-title">Aktivera Face ID?</h1><p class="gate-sub">Lås upp snabbare med Face ID. PIN-koden fungerar alltid som reserv.</p>' +
      (msg ? '<p class="gate-msg" role="alert">' + esc(msg) + '</p>' : '') +
      '<div class="gate-form"><button class="btn wide" id="gFace" type="button">Aktivera Face ID</button><button class="btn ghost wide" id="gSkip" type="button">Inte nu</button></div>');
    gate.querySelector('#gFace').addEventListener('click', async () => {
      try { await enableFaceId(); finishUnlock(); } catch (e) { offerFaceId('Face ID kunde inte aktiveras (' + (e.name || 'fel') + '). Du kan försöka senare under inställningar.'); }
    });
    gate.querySelector('#gSkip').addEventListener('click', finishUnlock);
  }

  async function tryFace(api) {
    try { if (await faceIdUnlock()) { ls.set(LK.fails, '0'); finishUnlock(); } } catch (e) { if (api && e.name !== 'NotAllowedError' && e.name !== 'AbortError') api.sub = 'Face ID fungerade inte. Använd PIN-koden.'; }
  }
  function showLock(msg) {
    const hasFace = !!ls.get(LK.cred) && !!window.PublicKeyCredential;
    const len = +ls.get(LK.len) || 0;
    const api = pad('Adam HQ är låst', msg || 'Ange din PIN-kod.', async (pin, a) => {
      if (await checkPin(pin)) { ls.set(LK.fails, '0'); finishUnlock(); return; }
      const fails = (+ls.get(LK.fails) || 0) + 1;
      ls.set(LK.fails, String(fails));
      if (fails >= MAX_FAILS) { tooMany(); return; }
      a.clear();
      a.sub = 'Fel PIN-kod. ' + (MAX_FAILS - fails) + (MAX_FAILS - fails === 1 ? ' försök kvar.' : ' försök kvar.');
    }, {
      len: len || undefined,
      left: hasFace ? 'faceid' : '',
      onFace: () => tryFace(api),
      foot: (len ? '' : '<button class="btn wide" id="gGo" type="button" disabled>Lås upp</button>') +
        '<button class="linkbtn" type="button" id="gForgot">Glömt PIN-koden?</button>'
    });
    gate.querySelector('#gForgot').addEventListener('click', forgot);
    if (hasFace) setTimeout(() => tryFace(null), 250); // Safari kan kräva knapptryck; då finns knappen
  }
  /* EN utloggningsväg: Supabase (lokalt scope) → appens städkrok → PIN/Face ID tas bort.
     Returnerar true, eller felmeddelande (då rörs varken lås eller data). */
  let signingOut = false;
  async function doSignOut() {
    if (!store.mock) {
      signingOut = true;
      try { const r = await store.client.auth.signOut({ scope: 'local' }); if (r && r.error) throw r.error; }
      catch (e) { signingOut = false; return (e && e.message) || 'okänt fel'; }
      signingOut = false;
    }
    unlocked = false;
    if (opts.onLock) opts.onLock();
    if (opts.onSignedOut) opts.onSignedOut();
    clearLock(); // nästa session måste skapa PIN igen efter inloggning
    return true;
  }
  function signOutFailed(msg, retry) {
    show(mark + '<h1 class="gate-title">Kunde inte logga ut</h1><p class="gate-sub">Appen förblir låst.</p><p class="gate-msg" role="alert">' + esc(msg) + '</p><div class="gate-form"><button class="btn wide" id="gRetry" type="button">Försök igen</button></div>');
    gate.querySelector('#gRetry').addEventListener('click', retry);
  }
  async function tooMany() {
    // räknaren nollställs först när utloggningen har lyckats
    const r = await doSignOut();
    if (r !== true) { signOutFailed('För många felaktiga PIN-försök, men utloggningen misslyckades (' + r + ').', tooMany); return; }
    if (store.mock) {
      show(mark + '<h1 class="gate-title">För många försök</h1><p class="gate-sub">Fem fel i rad. I den riktiga appen loggas du ut och måste logga in med e-post igen.</p><p class="gate-msg">Testläge: PIN-koden är borttagen. Skapa en ny.</p><div class="gate-form"><button class="btn wide" id="gAgain" type="button">Skapa ny PIN</button></div>');
      gate.querySelector('#gAgain').addEventListener('click', setupPin);
      return;
    }
    showLogin('För många felaktiga försök. Logga in med e-post igen.');
  }
  async function forgot() {
    if (!window.confirm('Glömt PIN-koden? Du loggas ut och får logga in med e-post igen, och sedan välja en ny PIN.')) return;
    const r = await doSignOut();
    if (r !== true) { signOutFailed(r, forgot); return; }
    if (store.mock) { setupPin(); return; }
    showLogin();
  }

  function finishUnlock() {
    unlocked = true;
    gate.onkeydown = null;
    hide();
    opts.onUnlocked();
  }

  async function afterSession() {
    if (!store.mock) {
      const { data } = await store.client.auth.getSession();
      const email = data && data.session && data.session.user ? String(data.session.user.email || '').toLowerCase() : '';
      const owner = String(cfg.ownerEmail || '').trim().toLowerCase();
      if (!email) { showLogin(); return; }
      if (!owner || email !== owner) { await doSignOut(); showLogin('Den här appen är privat.'); return; }
    }
    if (!pinIsSet()) setupPin(); else showLock();
  }

  const Auth = {
    async start(o) {
      opts = o; store = o.store; gate = document.getElementById('gate');
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') hiddenAt = Date.now();
        else if (unlocked && hiddenAt && Date.now() - hiddenAt > BG_LOCK_MS) Auth.lockNow();
      });
      window.addEventListener('pageshow', (e) => { if (e.persisted && unlocked && hiddenAt && Date.now() - hiddenAt > BG_LOCK_MS) Auth.lockNow(); });
      if (!store.mock) {
        store.client.auth.onAuthStateChange((ev) => {
          if (ev === 'PASSWORD_RECOVERY') { recovering = true; showNewPassword(); return; }
          if (ev === 'SIGNED_OUT' && !signingOut) { // t.ex. sessionen återkallad på en annan enhet
            unlocked = false; opts.onLock(); if (opts.onSignedOut) opts.onSignedOut(); clearLock(); showLogin('Du har loggats ut.');
          }
        });
        // vänta in att supabase-js har läst token ur länken (bekräftelse/återställning)
        try { await store.client.auth.getSession(); } catch (e) { /* */ }
        if (recovering) { showNewPassword(); return; }
        clearAuthHash();
      }
      await afterSession();
    },
    lockNow() {
      if (!pinIsSet()) return;
      unlocked = false; opts.onLock(); showLock();
    },
    async signOut() {
      unlocked = false; opts.onLock();
      const r = await doSignOut();
      if (r !== true) { signOutFailed(r, () => Auth.signOut()); return; }
      if (store.mock) {
        show(mark + '<h1 class="gate-title">Utloggad</h1><p class="gate-sub">Testläge: lokal data och PIN är rensade. Skapa en ny PIN för att fortsätta.</p><div class="gate-form"><button class="btn wide" id="gAgain" type="button">Skapa ny PIN</button></div>');
        gate.querySelector('#gAgain').addEventListener('click', setupPin);
        return;
      }
      showLogin('Du är utloggad.');
    },
    get isUnlocked() { return unlocked; },
    faceIdEnabled: () => !!ls.get(LK.cred),
    faceIdAvailable,
    async enableFaceId() { await enableFaceId(); },
    disableFaceId() { ls.del(LK.cred); },
    changePin() {
      unlocked = false; opts.onLock();
      pad('Nuvarande PIN-kod', 'Ange din nuvarande kod först.', async (pin, a) => {
        if (await checkPin(pin)) { setupPin(); } else { a.clear(); a.sub = 'Fel PIN-kod.'; }
      }, { len: +ls.get(LK.len) || undefined, foot: (+ls.get(LK.len) ? '' : '<button class="btn wide" id="gGo" type="button" disabled>Fortsätt</button>') });
    }
  };
  window.Auth = Auth;
})();

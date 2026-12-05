/* Adam HQ – lagring. Ett gränssnitt för hela appen:
   Store.init(), get(path), list(prefix), set(path, data), update(path, partial), remove(path), subscribe(cb)
   Backend: Supabase-tabellen public.docs(path, data jsonb, updated_at) eller testläge (mock) med seed/docs.json. */
(function () {
  'use strict';
  const cfg = window.HQ_CONFIG || {};
  const params = new URLSearchParams(location.search);
  // ?mock=1 gäller bara lokalt, så att den publicerade appen aldrig kan öppnas förbi inloggningen
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) || location.protocol === 'file:';
  const MOCK = LOCAL && (!cfg.supabaseUrl || params.get('mock') === '1');
  const UNCONFIGURED = !LOCAL && !cfg.supabaseUrl;
  const MOCK_KEY = 'hq-mock-docs-v1';
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  let lastStamp = 0; // testläge: strikt ökande tidsstämplar, så att villkorade skrivningar går att testa
  const nowIso = () => { lastStamp = Math.max(Date.now(), lastStamp + 1); return new Date(lastStamp).toISOString(); };
  const conflictErr = () => { const e = new Error('Dokumentet har ändrats av någon annan'); e.code = 'conflict'; return e; };

  let client = null;
  let mem = null; // mock: { path: { data, updated_at } }
  const listeners = new Set(), statusListeners = new Set();
  let channel = null;

  function emit(ev) { listeners.forEach((cb) => { try { cb(ev); } catch (e) { console.error(e); } }); }

  /* ---------- mock ---------- */
  function mockPersist() { try { localStorage.setItem(MOCK_KEY, JSON.stringify(mem)); } catch (e) { /* fullt eller blockerat */ } }
  async function mockInit() {
    if (params.get('reset') === '1') { try { localStorage.removeItem(MOCK_KEY); } catch (e) { /* */ } }
    try { const raw = localStorage.getItem(MOCK_KEY); if (raw) mem = JSON.parse(raw); } catch (e) { mem = null; }
    if (!mem) {
      mem = {};
      try {
        const r = await fetch('seed/docs.json', { cache: 'no-store' });
        if (r.ok) {
          const docs = await r.json();
          const t = nowIso();
          Object.keys(docs).forEach((p) => { mem[p] = { data: docs[p], updated_at: t }; });
        }
      } catch (e) { /* ingen seed – tom testdata */ }
      mockPersist();
    }
    // andra flikar i samma webbläsare: skicka vidare ändringar
    window.addEventListener('storage', (e) => {
      if (e.key !== MOCK_KEY || !e.newValue) return;
      let next; try { next = JSON.parse(e.newValue); } catch (err) { return; }
      const old = mem; mem = next;
      Object.keys(next).forEach((p) => { if (!old[p] || old[p].updated_at !== next[p].updated_at) emit({ event: 'UPDATE', path: p, data: clone(next[p].data), updated_at: next[p].updated_at }); });
      Object.keys(old).forEach((p) => { if (!next[p]) emit({ event: 'DELETE', path: p, data: null }); });
    });
  }

  /* ---------- Supabase ---------- */
  function sbInit() {
    if (!window.supabase || !window.supabase.createClient) throw new Error('Supabase-biblioteket kunde inte laddas. Kontrollera nätet och ladda om.');
    client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'hq-auth' }
    });
  }
  const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);
  function check(res) { if (res.error) { const e = new Error(res.error.message || 'Databasfel'); e.code = res.error.code; throw e; } return res; }

  const Store = {
    mock: MOCK,
    get client() { return client; },
    async init() {
      if (UNCONFIGURED) { const e = new Error('Appen är inte konfigurerad ännu (Supabase-adressen saknas i config.js).'); e.code = 'unconfigured'; throw e; }
      if (MOCK) await mockInit(); else sbInit();
    },

    /* returnerar { data, updated_at } eller null */
    async getDoc(path) {
      if (MOCK) { const d = mem[path]; return d ? { data: clone(d.data), updated_at: d.updated_at } : null; }
      const res = check(await client.from('docs').select('data,updated_at').eq('path', path).maybeSingle());
      return res.data ? { data: res.data.data, updated_at: res.data.updated_at } : null;
    },
    async get(path) { const d = await Store.getDoc(path); return d ? d.data : null; },

    async list(prefix) {
      if (MOCK) {
        return Object.keys(mem).filter((p) => p.indexOf(prefix) === 0).sort().map((p) => ({ path: p, data: clone(mem[p].data), updated_at: mem[p].updated_at }));
      }
      const res = check(await client.from('docs').select('path,data,updated_at').like('path', likeEscape(prefix) + '%').order('path'));
      return res.data || [];
    },

    /* Villkorad skrivning. base = updated_at som ändringen bygger på:
       null  -> får bara skapa (insert), finns raden redan = konflikt
       sträng -> skriv bara om raden fortfarande har just den updated_at (annars konflikt)
       Kastar fel med code 'conflict' vid konflikt. Returnerar { updated_at }. */
    async set(path, data, base) {
      if (base === undefined) throw new Error('Store.set kräver base (null eller updated_at)');
      if (MOCK) {
        const cur = mem[path];
        if (base === null ? !!cur : (!cur || cur.updated_at !== base)) throw conflictErr();
        const t = nowIso();
        mem[path] = { data: clone(data), updated_at: t }; mockPersist();
        return { updated_at: t };
      }
      if (base === null) {
        const res = await client.from('docs').insert({ path, data }).select('updated_at');
        if (res.error) { if (res.error.code === '23505' || /duplicate/i.test(res.error.message || '')) throw conflictErr(); check(res); }
        return { updated_at: res.data && res.data[0] ? res.data[0].updated_at : null };
      }
      const res = check(await client.from('docs').update({ data }).eq('path', path).eq('updated_at', base).select('updated_at'));
      if (!res.data || !res.data.length) throw conflictErr();
      return { updated_at: res.data[0].updated_at };
    },

    /* läs, slå ihop, skriv villkorat – försöker igen vid konflikt.
       change: objekt (grund sammanslagning) eller funktion (nuvarande data) => ny data */
    async update(path, change, tries) {
      tries = tries || 4;
      for (let i = 0; i < tries; i++) {
        const doc = await Store.getDoc(path);
        const cur = doc ? doc.data : {};
        const next = typeof change === 'function' ? change(clone(cur)) : Object.assign({}, cur, change);
        try { const r = await Store.set(path, next, doc ? doc.updated_at : null); return { data: next, updated_at: r.updated_at }; }
        catch (e) { if (e.code !== 'conflict' || i === tries - 1) throw e; }
      }
    },

    async remove(path) {
      if (MOCK) { delete mem[path]; mockPersist(); return; }
      check(await client.from('docs').delete().eq('path', path));
    },

    /* cb({ event: 'INSERT'|'UPDATE'|'DELETE', path, data, updated_at }) – ändringar från andra enheter */
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /* cb('SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED') – används för att läsa om efter återanslutning */
    onStatus(cb) { statusListeners.add(cb); return () => statusListeners.delete(cb); },
    /* öppnar realtidskanalen; anropas efter inloggning så att RLS ger raderna */
    startRealtime() {
      if (MOCK || !client || channel) return;
      channel = client.channel('docs').on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, (p) => {
        const row = p.new && p.new.path ? p.new : p.old || {};
        emit({ event: p.eventType, path: row.path, data: p.eventType === 'DELETE' ? null : row.data, updated_at: row.updated_at });
      }).subscribe((status) => { statusListeners.forEach((cb) => { try { cb(status); } catch (e) { console.error(e); } }); });
    },
    stopRealtime() {
      if (!channel || !client) return;
      try { client.removeChannel(channel); } catch (e) { /* */ }
      channel = null;
    },

    /* testläge: återställ till seed */
    async resetMock() { if (!MOCK) return; try { localStorage.removeItem(MOCK_KEY); } catch (e) { /* */ } mem = null; await mockInit(); }
  };

  window.Store = Store;
})();

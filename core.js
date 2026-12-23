/* Adam HQ – kärnlogik (ren beräkning, ingen DOM).
   Allt här är flyttat från gamla livsappen.html utan ändrad logik,
   så att samma data ger samma resultat (sömn, lön, fördelning, karriär). */
(function () {
  'use strict';
  const C = {};
  let S = null;
  C.setState = (s) => { S = s; };
  C.getState = () => S;

  /* ---------- små hjälpare ---------- */
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Math.random().toString(36).slice(2, 9);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const parse = (s) => { const p = s.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); };
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const monday = (d) => { const x = new Date(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); x.setHours(0, 0, 0, 0); return x; };
  const kr = (n) => Math.round(n).toLocaleString('sv-SE') + ' kr';
  const fmtH = (h) => (Math.round(h * 10) / 10).toLocaleString('sv-SE') + ' h';
  const WD = ['mån', 'tis', 'ons', 'tors', 'fre', 'lör', 'sön'];
  const safeUrl = (u) => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : '');
  const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s);
  Object.assign(C, { esc, uid, pad, ymd, parse, addDays, monday, kr, fmtH, WD, safeUrl, isYmd });

  /* ---------- konstanter ---------- */
  C.CATS = { jysk: 'Jysk', medley: 'Medley', train: 'Träning', rec: 'Spela in', meet: 'Möte', other: 'Annat' };
  C.CAT_OPTS = Object.keys(C.CATS).map((k) => [k, C.CATS[k]]);
  C.GROUPS = ['Boende', 'Abonnemang', 'Transport', 'Mat', 'Försäkring', 'Skuld', 'Övrigt'];
  C.PRIO = [['1', 'Hög'], ['2', 'Medel'], ['3', 'Låg']];
  C.AL = { musik: 'Musik', ekonomi: 'Ekonomi', halsa: 'Hälsa', utveckling: 'Utveckling' };
  C.AREAS = [['', 'Allmänt'], ['musik', 'Musik'], ['ekonomi', 'Ekonomi'], ['halsa', 'Hälsa'], ['utveckling', 'Utveckling']];
  C.BSTATUS = { reading: 'Läser', want: 'Vill läsa', done: 'Klar' };

  /* ---------- state: samma form som gamla appen ---------- */
  C.normalize = function (s) {
    s = s && typeof s === 'object' ? s : {};
    ['events', 'tasks', 'income', 'fixed', 'wishes', 'goals', 'ach', 'mplans', 'mig', 'books', 'bnotes', 'workouts', 'lifts', 'payins', 'spend', 'holdings', 'moneylog', 'ahead'].forEach((k) => { if (!Array.isArray(s[k])) s[k] = []; });
    if (!s.spendLimits || typeof s.spendLimits !== 'object' || Array.isArray(s.spendLimits)) s.spendLimits = {};
    s.buffer = s.buffer || { target: 0, saved: 0, monthly: 0 };
    s.rec = s.rec || { target: 3, log: [] };
    s.sleep = s.sleep || { wake: '07:00', hours: 8, prep: 60, range: 60 };
    s.pay = Object.assign({ jRate: 165.84, jOb: 100, mRate: 150, tax: 17.4, mTax: 30, mVac: 12.5, vac: 0, brkPaid: false }, s.pay || {});
    s.split = Object.assign({ b1: 50, l1: 30, i1: 20, b2: 20, l2: 30, i2: 50 }, s.split || {});
    if (typeof s.buffer.invested !== 'number') s.buffer.invested = 0;
    if (!Array.isArray(s.rec.log)) s.rec.log = [];
    if (s.v == null) s.v = 1;
    return s;
  };

  /* ---------- händelser ---------- */
  C.occurs = function (ev, d) {
    const ds = ymd(d);
    if (ev.date === ds) return true;
    return !!ev.weekly && ds > ev.date && parse(ev.date).getDay() === d.getDay();
  };
  C.eventsOn = function (d) {
    return S.events.filter((e) => C.occurs(e, d)).sort((a, b) => ((a.start || '') < (b.start || '') ? -1 : (a.start || '') > (b.start || '') ? 1 : 0));
  };
  C.hours = function (e) {
    if (!e.start || !e.end) return 0;
    const a = e.start.split(':'), b = e.end.split(':');
    return Math.max(0, (b[0] * 60 + +b[1] - a[0] * 60 - +a[1]) / 60 - (+e.brk || 0) / 60);
  };
  /* försenad = har ett riktigt datum som har passerat och är inte klar. Utan datum (due '') är aldrig försenad. */
  C.isOverdue = function (t, today) {
    return !!t && !t.done && isYmd(t.due) && t.due.slice(0, 10) < (today || ymd(new Date()));
  };
  C.dueInfo = function (t) {
    if (!t.due) return { txt: t.time ? t.time : '', cls: '' };
    const today = ymd(new Date()), tom = ymd(addDays(new Date(), 1));
    const tm = t.time ? ' ' + t.time : '';
    if (C.isOverdue(Object.assign({}, t, { done: false }), today)) return { txt: 'Försenad', cls: 'late' };
    if (t.due === today) return { txt: 'Idag' + tm, cls: 'mid' };
    if (t.due === tom) return { txt: 'Imorgon' + tm, cls: '' };
    return { txt: parse(t.due).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }) + tm, cls: '' };
  };
  C.sum = (a, k) => a.reduce((s, x) => s + (+x[k] || 0), 0);
  C.recWeek = function () {
    const a = monday(new Date()), from = ymd(a), to = ymd(addDays(a, 6));
    return S.rec.log.filter((d) => d >= from && d <= to).length;
  };
  C.pct = (a, b) => (b > 0 ? Math.max(0, Math.min(100, a / b * 100)) : 0);
  C.fdate = (s) => (s ? parse(s).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  C.openTasks = function (kind) {
    return S.tasks.filter((t) => !t.done && (!kind || t.kind === kind)).sort((a, b) => {
      const ad = a.due || '9999', bd = b.due || '9999';
      if (ad !== bd) return ad < bd ? -1 : 1;
      if ((a.time || '') !== (b.time || '')) return (a.time || '') < (b.time || '') ? -1 : 1;
      return a.prio - b.prio;
    });
  };
  /* dagens påminnelser/att göra för en dag (i = 0 är idag och tar med försenat) */
  C.dayTasks = function (kind, d, i) {
    const ds = ymd(d);
    return S.tasks.filter((t) => {
      if (t.kind !== kind) return false;
      if (t.due === ds) return true;
      if (i === 0 && C.isOverdue(t, ds)) return true;
      if (i === 0 && kind === 'todo' && !t.done && !t.due && t.prio === 1) return true;
      if (i === 0 && kind === 'remind' && !t.done && !t.due) return true;
      return false;
    }).sort((a, b) => {
      if (!!a.done !== !!b.done) return a.done ? 1 : -1;
      if ((a.time || '') !== (b.time || '')) return (a.time || '') < (b.time || '') ? -1 : 1;
      return a.prio - b.prio;
    });
  };

  /* ---------- sömn ---------- */
  const WORKC = { jysk: 1, medley: 1, meet: 1 };
  const toMin = (t) => { const p = t.split(':'); return +p[0] * 60 + +p[1]; };
  const fm = (m) => { m = ((Math.round(m) % 1440) + 1440) % 1440; return pad(Math.floor(m / 60)) + ':' + pad(m % 60); };
  const r5 = (m) => Math.round(m / 5) * 5;
  C.toMin = toMin;
  C.sleepPlan = function (d) {
    const c = S.sleep, hrs = +c.hours || 8, prep = +c.prep || 0, range = +c.range || 0, base = toMin(c.wake || '07:00');
    const nxt = C.eventsOn(addDays(d, 1)).filter((e) => e.start && WORKC[e.cat]);
    const tod = C.eventsOn(d).filter((e) => e.start && e.end && e.end > e.start && WORKC[e.cat]);
    let first = nxt.length ? nxt[0] : null, wake = base, forced = false;
    if (first) {
      const need = Math.max(0, toMin(first.start) - prep);
      if (need < base) { wake = need; forced = need < base - range; } else { wake = Math.min(need, base + range); }
    }
    wake = r5(wake);
    let bed = wake - hrs * 60 + 1440, short = false;
    const baseBed = base - hrs * 60 + 1440;
    if (tod.length) {
      const last = tod.reduce((m, e) => Math.max(m, toMin(e.end)), 0), earliest = last + 90;
      if (bed < earliest) { bed = earliest; short = true; }
    }
    bed = r5(bed);
    const slept = (1440 + wake - bed) / 60;
    return { bed: fm(bed), wake: fm(wake), hrs: slept, short: short || slept < hrs - 0.01, forced, first, off: Math.abs(bed - baseBed) > range };
  };

  /* ---------- helgdagar, lön och fördelning ---------- */
  function easter(y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, mo - 1, da);
  }
  const holCache = {};
  function holidays(y) {
    if (holCache[y]) return holCache[y];
    const E = easter(y), set = {}, add = (d) => { set[ymd(d)] = 1; }, plus = (n) => addDays(E, n);
    add(new Date(y, 0, 1)); add(new Date(y, 0, 6)); add(plus(-2)); add(E); add(plus(1)); add(new Date(y, 4, 1));
    add(plus(39)); add(plus(49)); add(new Date(y, 5, 6));
    for (let d = 20; d <= 26; d++) { const x = new Date(y, 5, d); if (x.getDay() === 6) add(x); }
    for (let n = 0; n < 7; n++) { const z = new Date(y, 9, 31 + n); if (z.getDay() === 6) add(z); }
    add(new Date(y, 11, 25)); add(new Date(y, 11, 26));
    holCache[y] = set;
    return set;
  }
  C.isHoliday = (d) => !!holidays(d.getFullYear())[ymd(d)];
  C.isBankDay = function (d) {
    const dow = d.getDay(), m = d.getMonth(), da = d.getDate();
    if (dow === 0 || dow === 6 || C.isHoliday(d)) return false;
    if (m === 11 && (da === 24 || da === 31)) return false;
    if (m === 5 && dow === 5 && da >= 19 && da <= 25) return false;
    return true;
  };
  C.payDate = function (y, m) { let d = new Date(y, m, 25); while (!C.isBankDay(d)) d = addDays(d, -1); return d; };
  C.prevYm = function (ym) { const q = ym.split('-'), d = new Date(+q[0], +q[1] - 2, 1); return d.getFullYear() + '-' + pad(d.getMonth() + 1); };

  /* Jysk OB enligt lönebeskedet (Handels): vardag 18:15–20 +50 %, efter 20 +70 %,
     lördag efter 12 samt söndag och röda dagar +jOb % (100 %). Rasten dras först från
     vanlig tid, sedan från lägsta OB-nivån. obw = OB-timmar viktade med tilläggets storlek. */
  C.shiftParts = function (e, d) {
    const s = toMin(e.start), en = toMin(e.end), total = Math.max(0, en - s), dow = d.getDay();
    const P = (S && S.pay) || {}, top = (P.jOb == null ? 100 : +P.jOb) / 100;
    const tiers = { 0: 0, 0.5: 0, 0.7: 0 }; tiers[top] = tiers[top] || 0;
    for (let m = s; m < en; m++) {
      let k = 0;
      if (e.cat === 'jysk') {
        if (dow === 0 || C.isHoliday(d)) k = top;
        else if (dow === 6) k = m >= 720 ? top : 0;
        else if (m >= 1200) k = 0.7;
        else if (m >= 1095) k = 0.5;
      }
      tiers[k] = (tiers[k] || 0) + 1;
    }
    let brk = P.brkPaid ? 0 : (+e.brk || 0);
    Object.keys(tiers).map(Number).sort((a, b) => a - b).forEach((k) => { const t = Math.min(tiers[k], brk); tiers[k] -= t; brk -= t; });
    let ob = 0, obw = 0;
    Object.keys(tiers).forEach((k) => { if (+k > 0) { ob += tiers[k]; obw += tiers[k] * +k; } });
    return { norm: tiers[0] / 60, ob: ob / 60, obw: obw / 60, total: total / 60 };
  };
  C.monthPay = function (ym) {
    const p = ym.split('-'), y = +p[0], m = +p[1] - 1, n = new Date(y, m + 1, 0).getDate();
    const r = { jn: 0, jo: 0, jw: 0, mh: 0, shifts: 0 }, P = S.pay;
    for (let i = 1; i <= n; i++) {
      const d = new Date(y, m, i);
      C.eventsOn(d).forEach((e) => {
        if (!e.start || !e.end) return;
        if (e.cat === 'jysk') { const a = C.shiftParts(e, d); r.jn += a.norm; r.jo += a.ob; r.jw += a.obw; r.shifts++; }
        else if (e.cat === 'medley') { const b = C.shiftParts(e, d); r.mh += b.norm + b.ob; r.shifts++; }
      });
    }
    r.jnPay = r.jn * P.jRate; r.joPay = (r.jo + r.jw) * P.jRate; r.mPay = r.mh * P.mRate;
    r.gross = r.jnPay + r.joPay + r.mPay;
    /* Jysk och Medley har olika skatt (Medley är sidoinkomst, 30 %) och Medley betalar ut semesterersättningen varje månad */
    const jg = r.jnPay + r.joPay;
    r.jVacPay = jg * ((+P.vac || 0) / 100); r.mVacPay = r.mPay * ((+P.mVac || 0) / 100);
    r.vacPay = r.jVacPay + r.mVacPay;
    r.jTax = (jg + r.jVacPay) * ((+P.tax || 0) / 100);
    r.mTax = (r.mPay + r.mVacPay) * ((P.mTax == null ? +P.tax : +P.mTax) / 100);
    r.taxAmt = r.jTax + r.mTax;
    r.other = C.sum(S.income, 'amount');
    r.net = r.gross + r.vacPay - r.taxAmt;
    return r;
  };
  /* jobbpass en vecka (måndag + 6 dagar): timmar per dag och lön med samma timlön, OB, semesterersättning och skatt som monthPay */
  C.weekWork = function (mon) {
    const P = S.pay, days = [];
    const r = { jn: 0, jo: 0, jw: 0, mh: 0, shifts: 0 };
    for (let i = 0; i < 7; i++) {
      const d = addDays(mon, i), list = [];
      C.eventsOn(d).forEach((e) => {
        if (e.cat !== 'jysk' && e.cat !== 'medley') return;
        list.push({ e, h: C.hours(e) });
        if (!e.start || !e.end) return;
        const a = C.shiftParts(e, d);
        if (e.cat === 'jysk') { r.jn += a.norm; r.jo += a.ob; r.jw += a.obw; } else r.mh += a.norm + a.ob;
        r.shifts++;
      });
      days.push({ d, ds: ymd(d), list });
    }
    const jg = r.jn * P.jRate + (r.jo + r.jw) * P.jRate, mg = r.mh * P.mRate, gross = jg + mg;
    const jv = jg * ((+P.vac || 0) / 100), mv = mg * ((+P.mVac || 0) / 100), vac = jv + mv;
    const tax = (jg + jv) * ((+P.tax || 0) / 100) + (mg + mv) * ((P.mTax == null ? +P.tax : +P.mTax) / 100);
    const hours = days.reduce((s, x) => s + x.list.reduce((a, y) => a + y.h, 0), 0);
    const rated = (+P.jRate || 0) > 0 || (+P.mRate || 0) > 0;
    return { days, hours, shifts: r.shifts, gross, net: gross + vac - tax, rated };
  };
  /* lön som betalas ut i månad ym = arbete i månaden innan (eller manuellt belopp) */
  C.payoutFor = function (ym) {
    /* löner (Jysk/Medley) som har kommit ersätter den beräknade lönen; extra pengar (employer 'annat', t.ex. försäkring) läggs till ovanpå */
    const all = C.payinsFor(ym), from = C.prevYm(ym), R = C.monthPay(from);
    const man = all.filter((x) => x.employer !== 'annat'), extra = C.sum(all.filter((x) => x.employer === 'annat'), 'amount');
    return { net: (man.length ? C.sum(man, 'amount') : R.net) + extra + R.other, manual: man.length ? man[0] : null, manualList: man, extra, R, from };
  };
  /* ---------- lönedag: riktiga utbetalningar (S.payins) fördelas när de har kommit ----------
     payin = {id, month: 'YYYY-MM' (utbetalningsmånad), amount (kr efter skatt), employer, date (när den kom), done, doneAt}
     Lönen kan komma olika dagar, så kortet styrs av när en utbetalning registreras, inte av ett datum. */
  C.payinsFor = (ym) => S.payins.filter((x) => x && x.month === ym && (+x.amount || 0) > 0);
  C.payYm = function (now) {
    now = now || new Date();
    const ym = ymd(now).slice(0, 7), d = now.getDate();
    return d >= 18 ? ym : d <= 8 ? C.prevYm(ym) : '';
  };
  C.payPlan = function (ym) {
    const all = C.payinsFor(ym), pending = all.filter((x) => !x.done), first = !all.some((x) => x.done);
    const q = ym.split('-'), end = ymd(new Date(+q[0], +q[1], 0));
    const fixed = first ? C.sum(C.fixedActive(end), 'amount') : 0, base = C.sum(pending, 'amount');
    return { ym, all, pending, base, fixed, A: C.alloc(base, fixed) };
  };
  C.applyPayPlan = function (ym, date) {
    const P = C.payPlan(ym);
    if (!P.pending.length) return 'Ingen ny lön att fördela.';
    const err = C.applyCheckin({ ym, date, bufIn: Math.round(P.A.buf), inv: Math.round(P.A.inv), src: 'lonedag' });
    if (err) return err;
    /* planen delas på utbetalningarna efter storlek, så att summan över månaden blir rätt */
    P.pending.forEach((x) => { const f = P.base > 0 ? (+x.amount || 0) / P.base : 0; x.done = true; x.doneAt = date || ymd(new Date()); x.plan = { buf: Math.round(P.A.buf * f), inv: Math.round(P.A.inv * f), life: Math.round(P.A.life * f), fixed: Math.round(P.fixed * f) }; });
    return '';
  };
  C.fixedActive = (endStr) => S.fixed.filter((f) => !f.from || f.from <= endStr);
  C.alloc = function (net, fixedSum) {
    const left = Math.max(0, net - fixedSum), B = S.buffer, sp = S.split;
    const remaining = Math.max(0, (+B.target || 0) - (+B.saved || 0)), phase = remaining > 0 ? 1 : 2;
    const pb = phase === 1 ? sp.b1 : sp.b2, pl = phase === 1 ? sp.l1 : sp.l2, pi = phase === 1 ? sp.i1 : sp.i2;
    let buf = left * pb / 100, inv = left * pi / 100, over = 0;
    const life = left * pl / 100;
    if (phase === 1 && buf > remaining) { over = buf - remaining; inv += over; buf = remaining; }
    return { left, phase, buf, life, inv, over };
  };
  /* Samlad månadsbild för Ekonomi (samma siffror som gamla Pengar-fliken) */
  C.econMonth = function (ym) {
    const q = ym.split('-'), y = +q[0], mo = +q[1] - 1;
    const endStr = ymd(new Date(y, mo + 1, 0));
    const PO = C.payoutFor(ym), Rcur = C.monthPay(ym), pd = C.payDate(y, mo), npd = C.payDate(y, mo + 1);
    const fx = C.fixedActive(endStr), fixedSum = C.sum(fx, 'amount');
    let A = C.alloc(PO.net, fixedSum);
    /* när lönen redan har fördelats (Klart på lönedagskortet) visas det som faktiskt flyttades, inte en ny uträkning */
    const done = C.payinsFor(ym).filter((x) => x.done && x.plan);
    if (done.length) {
      const P = C.payPlan(ym), dsum = (k) => done.reduce((t, x) => t + (+x.plan[k] || 0), 0);
      const inv = done.reduce((t, x) => t + (x.plan.invActual != null ? +x.plan.invActual : +x.plan.inv || 0), 0);
      const life = dsum('life') + done.reduce((t, x) => t + (x.plan.invActual != null ? (+x.plan.inv || 0) - (+x.plan.invActual) : 0), 0);
      A = { left: Math.max(0, PO.net - fixedSum), phase: P.A.phase, actual: true, over: 0,
        buf: dsum('buf') + (P.pending.length ? P.A.buf : 0), inv: inv + (P.pending.length ? P.A.inv : 0), life: life + (P.pending.length ? P.A.life : 0) };
    }
    const B = S.buffer, remaining = Math.max(0, (+B.target || 0) - (+B.saved || 0));
    return { ym, y, mo, endStr, PO, R: PO.R, Rcur, pd, npd, fx, fixedSum, A, remaining };
  };
  /* ---------- rörliga utgifter (enskilda köp) ---------- */
  C.SPCATS = [['mat', 'Mat och livsmedel'], ['ute', 'Restaurang, café och take away'], ['skonhet', 'Skönhet och hygien'], ['klader', 'Kläder och skor'], ['noje', 'Nöje och fritid'], ['transport', 'Transport och resor'], ['prylar', 'Prylar och teknik'], ['halsa', 'Hälsa och träning'], ['present', 'Presenter'], ['ovrigt', 'Övrigt']];
  C.SPCAT = C.SPCATS.reduce((o, c) => { o[c[0]] = c[1]; return o; }, {});
  C.SPKINDS = [['behov', 'Behövde det'], ['extra', 'Extra, hade klarat mig utan']];
  C.spendIn = (ym) => S.spend.filter((x) => typeof x.date === 'string' && x.date.slice(0, 7) === ym);
  /* Månadens rörliga utgifter jämfört med månaden innan, plus varningar */
  C.spendMonth = function (ym, lifeBudget) {
    const list = C.spendIn(ym).slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    const prevYm = C.prevYm(ym), prev = C.spendIn(prevYm);
    const total = C.sum(list, 'amount'), prevTotal = C.sum(prev, 'amount');
    const extra = C.sum(list.filter((x) => x.kind === 'extra'), 'amount');
    const byCat = {}, prevByCat = {};
    list.forEach((x) => { const c = C.SPCAT[x.cat] ? x.cat : 'ovrigt'; byCat[c] = (byCat[c] || 0) + (+x.amount || 0); });
    prev.forEach((x) => { const c = C.SPCAT[x.cat] ? x.cat : 'ovrigt'; prevByCat[c] = (prevByCat[c] || 0) + (+x.amount || 0); });
    const cats = Object.keys(byCat).sort((a, b) => byCat[b] - byCat[a]).map((c) => ({ cat: c, label: C.SPCAT[c], sum: byCat[c], prev: prevByCat[c] || 0, limit: +S.spendLimits[c] || 0 }));
    const warn = [];
    const life = +lifeBudget || 0;
    if (life > 0 && total > life) warn.push({ lvl: 'hi', txt: 'Du har lagt ' + kr(total) + ' på rörliga utgifter, mer än de ' + kr(life) + ' som är planerade till vardag och fickpengar.' });
    else if (life > 0 && total >= life * 0.8) warn.push({ lvl: 'mid', txt: 'Du har använt ' + Math.round(total / life * 100) + ' % av månadens vardag och fickpengar (' + kr(life) + ').' });
    cats.forEach((c) => {
      if (c.limit > 0 && c.sum > c.limit) warn.push({ lvl: 'hi', txt: c.label + ': ' + kr(c.sum) + ', över din gräns på ' + kr(c.limit) + '.' });
      else if (c.limit > 0 && c.sum >= c.limit * 0.8) warn.push({ lvl: 'mid', txt: c.label + ': ' + kr(c.sum) + ' av gränsen ' + kr(c.limit) + '.' });
      if (c.prev > 0 && c.sum >= c.prev * 1.5 && c.sum - c.prev >= 200) warn.push({ lvl: 'mid', txt: c.label + ' har ökat från ' + kr(c.prev) + ' förra månaden till ' + kr(c.sum) + '.' });
    });
    if (total >= 500 && extra / total > 0.5) warn.push({ lvl: 'mid', txt: Math.round(extra / total * 100) + ' % av det du lagt den här månaden är extra, sådant du hade klarat dig utan.' });
    return { ym, list, total, prevYm, prevTotal, extra, cats, warn };
  };
  /* summa rörliga utgifter för de n senaste månaderna fram till ym */
  C.spendTrend = function (ym, n) {
    const out = []; let m = ym;
    for (let i = 0; i < n; i++) { out.unshift({ ym: m, total: C.sum(C.spendIn(m), 'amount') }); m = C.prevYm(m); }
    return out;
  };

  /* ---------- sparande: buffert, investeringar och månadsavstämning (tillagt 2026-12-14) ----------
     S.holdings[] = innehav {id, name, kind, acct, value (kr, värde nu), valueAt, note}
     S.moneylog[] = historik {id, date, ym, kind: 'buf_in' | 'buf_out' | 'inv_in' | 'check', amount, note, src}
     S.buffer.saved / S.buffer.invested är fortfarande summorna. Investeringar tas aldrig ut: det finns ingen väg att minska dem i avstämningen. */
  C.HKINDS = [['fond', 'Fond'], ['etf', 'ETF'], ['aktie', 'Aktie']];
  C.HACCTS = [['ISK', 'ISK'], ['AF', 'Aktie- och fondkonto']];
  C.MLOGL = { buf_in: 'Till bufferten', buf_out: 'Ur bufferten', inv_in: 'Investerat', check: 'Avstämd' };
  /* vilken månad som ska stämmas av: från den 20:e till den 5:e nästa månad, annars ingen */
  C.checkYm = function (now) {
    now = now || new Date();
    const ym = ymd(now).slice(0, 7), d = now.getDate();
    return d >= 20 ? ym : d <= 5 ? C.prevYm(ym) : '';
  };
  C.checkedIn = (ym) => S.moneylog.some((x) => x && x.kind === 'check' && x.ym === ym);
  C.moneyView = function () {
    const B = S.buffer || {}, saved = Math.max(0, +B.saved || 0), target = Math.max(0, +B.target || 0), invested = Math.max(0, +B.invested || 0);
    const H = S.holdings.filter((h) => h && typeof h === 'object');
    const valued = H.filter((h) => +h.value > 0);
    /* pengar som satts in efter senaste värderingen av innehaven räknas till sitt insatta belopp, så att ett nytt insättning inte ser ut som en förlust */
    const lastVal = valued.reduce((m, h) => (String(h.valueAt || '') > m ? String(h.valueAt) : m), '');
    const unplaced = valued.length ? C.sum(S.moneylog.filter((x) => x && x.kind === 'inv_in' && String(x.date || '') > lastVal), 'amount') : 0;
    const value = valued.length ? C.sum(valued, 'value') : null;
    const funds = Math.max(0, invested - unplaced);
    const ret = value != null && funds > 0 ? value - funds : null;
    const log = S.moneylog.filter((x) => x && x.kind !== 'check').slice().sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    return { saved, target, pct: target > 0 ? Math.min(100, saved / target * 100) : 0, reached: target > 0 && saved >= target, invested, funds, value, unplaced, total: (value != null ? value : funds) + unplaced, ret, retPct: ret != null && funds > 0 ? ret / funds * 100 : null, holdings: H, log };
  };
  /* månadsavstämning: in = till bufferten, out = taget ur bufferten (kräver anledning), inv = investerat. Returnerar fel som text, annars ''. */
  C.applyCheckin = function (o) {
    const num = (v) => { const n = Number(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.')); return isFinite(n) ? n : NaN; };
    const bIn = o.bufIn === '' || o.bufIn == null ? 0 : num(o.bufIn), bOut = o.bufOut === '' || o.bufOut == null ? 0 : num(o.bufOut), inv = o.inv === '' || o.inv == null ? 0 : num(o.inv);
    if ([bIn, bOut, inv].some((n) => isNaN(n))) return 'Skriv beloppen med siffror.';
    if (bIn < 0 || bOut < 0 || inv < 0) return 'Beloppen kan inte vara negativa. Skriv det du tagit ur bufferten i rutan för det.';
    const note = String(o.note || '').trim();
    if (bOut > 0 && !note) return 'Skriv varför du tog pengar ur bufferten.';
    const saved = +S.buffer.saved || 0;
    if (bOut > saved + bIn) return 'Du kan inte ta ut mer än det som finns i bufferten (' + kr(saved + bIn) + ').';
    const date = o.date || ymd(new Date()), ym = o.ym || date.slice(0, 7), mk = (kind, amount) => ({ id: uid(), date, ym, kind, amount: Math.round(amount), note: kind === 'buf_out' || kind === 'check' ? note : '', src: o.src || 'app' });
    if (bIn > 0) S.moneylog.push(mk('buf_in', bIn));
    if (bOut > 0) S.moneylog.push(mk('buf_out', bOut));
    if (inv > 0) S.moneylog.push(mk('inv_in', inv));
    S.moneylog.push(mk('check', 0));
    S.buffer.saved = Math.round(saved + bIn - bOut);
    S.buffer.invested = Math.round((+S.buffer.invested || 0) + inv);
    return '';
  };
  /* Nästa lönedag från idag (den 25:e, eller bankdagen före) */
  C.nextPayday = function (now) {
    now = now || new Date();
    const today = ymd(now);
    let y = now.getFullYear(), m = now.getMonth(), pd = C.payDate(y, m);
    if (ymd(pd) < today) { const n = new Date(y, m + 1, 1); y = n.getFullYear(); m = n.getMonth(); pd = C.payDate(y, m); }
    return { date: pd, ym: y + '-' + pad(m + 1) };
  };

  /* ---------- karriär ---------- */
  C.CCATS = [['bank', 'Bank och finans'], ['forsakring', 'Försäkring och risk'], ['redovisning', 'Ekonomi och redovisning'], ['affar', 'Affärer och försäljning'], ['inkop', 'Inköp och upphandling'], ['utveckling', 'Företagsutveckling'], ['admin', 'Administration och verksamhetsstöd'], ['analys', 'Analys och rapportering'], ['offentlig', 'Offentlig ekonomi och myndighetsadministration'], ['annat', 'Annat relevant']];
  C.CCAT = {}; C.CCATS.forEach((c) => { C.CCAT[c[0]] = c[1]; });
  C.PRIOL = { high: 'Hög', medium: 'Medel', low: 'Låg', not_eligible: 'Ej behörig' };
  C.PRIOC = { high: 'ok', medium: 'mid', low: '', not_eligible: 'hi' };
  C.JSTAT = [['discovered', 'Hittad'], ['under_review', 'Under granskning'], ['qualified', 'Kvalificerad'], ['awaiting_approval', 'Väntar på ditt godkännande'], ['approved', 'Godkänd'], ['prepared', 'Förberedd'], ['submitted', 'Inskickad'], ['responded', 'Arbetsgivaren har svarat'], ['interview_invited', 'Intervjuinbjudan'], ['interview_done', 'Intervju genomförd'], ['follow_up', 'Uppföljning krävs'], ['rejected', 'Avslag'], ['offer', 'Erbjudande'], ['accepted', 'Accepterat'], ['withdrawn', 'Återkallad'], ['closed', 'Stängd']];
  C.JSTATL = {}; C.JSTAT.forEach((s) => { C.JSTATL[s[0]] = s[1]; });
  C.CLOSED = { rejected: 1, withdrawn: 1, closed: 1, accepted: 1 };
  C.RESPONDED = ['responded', 'interview_invited', 'interview_done', 'rejected', 'offer', 'accepted'];
  C.INTERVIEWED = ['interview_invited', 'interview_done', 'offer', 'accepted'];
  C.jRec = (j) => j.priority === 'high' || j.priority === 'medium';
  C.scoreOf = (j) => (j.score && typeof j.score.total === 'number' ? j.score.total : -1);
  C.dshort = (s) => (isYmd(s) ? parse(s.slice(0, 10)).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short', year: s.slice(0, 4) === String(new Date().getFullYear()) ? undefined : 'numeric' }) : (s || ''));
  C.byField = (k) => (a, b) => ((a[k] || '') < (b[k] || '') ? -1 : (a[k] || '') > (b[k] || '') ? 1 : 0);
  /* jobb med deadline inom tre dagar, intervjuer idag och antal som väntar (gamla "Karriär idag") */
  C.careerToday = function (jobs) {
    const today = ymd(new Date()), lim = ymd(addDays(new Date(), 3)), J = jobs.filter((j) => !j.test);
    const dl = J.filter((j) => !C.CLOSED[j.status] && !j.submittedAt && j.priority !== 'not_eligible' && isYmd(j.deadline) && j.deadline >= today && j.deadline <= lim).sort(C.byField('deadline'));
    const iv = J.filter((j) => isYmd(j.interviewAt) && j.interviewAt.slice(0, 10) === today);
    const wait = J.filter((j) => j.status === 'awaiting_approval');
    return { dl, iv, wait };
  };

  /* ---------- sammanslagning vid konflikt (tre-vägs: bas, lokal, fjärr) ---------- */
  /* jämförelse oberoende av nyckelordning (Postgres jsonb sorterar om nycklar) */
  const canon = (v) => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v));
  C.canon = canon;
  const same = (a, b) => canon(a) === canon(b);
  const hasIds = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => x && typeof x === 'object' && x.id != null);
  /* listor med id (events, tasks, books …): union per id.
     – finns i båda: lokal vinner om den ändrats lokalt sedan basen, annars fjärr
     – bara lokal: ny lokalt → behåll; borttagen på fjärr → behåll bara om den ändrats lokalt
     – bara fjärr: ny på fjärr → behåll; borttagen lokalt → behåll bara om den ändrats på fjärr */
  function mergeById(base, local, remote) {
    const m = (arr) => { const o = new Map(); (arr || []).forEach((x) => o.set(String(x.id), x)); return o; };
    const B = m(base), L = m(local), R = m(remote), out = [], seen = new Set();
    const pick = (id) => {
      const b = B.get(id), l = L.get(id), r = R.get(id);
      if (l && r) return b && same(l, b) ? r : l;
      if (l) return !b || !same(l, b) ? l : null;
      if (r) return !b || !same(r, b) ? r : null;
      return null;
    };
    (remote || []).concat(local || []).forEach((x) => { const id = String(x.id); if (seen.has(id)) return; seen.add(id); const v = pick(id); if (v) out.push(v); });
    return out;
  }
  function mergeVal(base, local, remote, key) {
    if (same(local, base)) return remote === undefined ? local : remote; // inte ändrat lokalt → fjärr
    if (same(remote, base)) return local;                               // bara ändrat lokalt → lokal
    // ändrat på båda håll
    if (key === 'mig' && Array.isArray(local) && Array.isArray(remote)) return Array.from(new Set(remote.concat(local)));
    if ((hasIds(local) || hasIds(remote) || hasIds(base)) && (Array.isArray(local) || Array.isArray(remote))) return mergeById(base, local, remote);
    if (local && remote && typeof local === 'object' && typeof remote === 'object' && !Array.isArray(local) && !Array.isArray(remote)) {
      const o = {}, b = base && typeof base === 'object' ? base : {};
      new Set(Object.keys(remote).concat(Object.keys(local))).forEach((k) => { const v = mergeVal(b[k], local[k], remote[k], k); if (v !== undefined) o[k] = v; });
      return o;
    }
    return local; // skalär ändrad på båda håll: lokal vinner (den senaste ändringen på den här enheten)
  }
  C.merge3 = function (base, local, remote) {
    base = base && typeof base === 'object' ? base : {};
    const out = {};
    new Set(Object.keys(remote || {}).concat(Object.keys(local || {}))).forEach((k) => {
      const v = mergeVal(base[k], (local || {})[k], (remote || {})[k], k);
      if (v !== undefined) out[k] = v;
    });
    return JSON.parse(JSON.stringify(out));
  };

  window.HQCore = C;
})();

// 🚗 Overdrive online: accounts, ranked matchmaking and server-run matches.
//   /od/api/*   OdAccounts (one for everyone): sign up, log in, profile, leaderboard, ranked results
//   /od/mm      OdMatchmaker (one for everyone): ranked 1v1 / 2v2 queues; CPUs fill in when nobody's around
//   /od/g/CODE  OdRoom (one per code): private lobbies and matches. The server runs the real game physics
//               (od_sim.js is built from overdrive/index.html); phones send stick input, get world snapshots.
import { makeOdSim, OD_GS } from './od_sim.js';
import { RAR, ITEMS, IT, DEF_LO, CRATES, CRATE_PRICE, PACKS, dayNo, shopFor, shopPrice, packPrice, rollCrate, cleanLo, COIN, shopIds, cratePrice } from './od_items.js';
const rnd01 = () => crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
// a CPU's look: picked from the catalog by its name, so the same CPU always looks the same
const cpuLo = name => { let h = 7; for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; const o = {}; for (const k in DEF_LO) { const opts = ITEMS.filter(i => i.t === k); o[k] = opts[(h = (h * 1103515245 + 12345) >>> 0) % opts.length].id; } return o; };

const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const enc = s => new TextEncoder().encode(s);
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const rcode = (n, abc = CODE_ABC) => [...crypto.getRandomValues(new Uint8Array(n))].map(x => abc[x % abc.length]).join('');
// promo codes: only hashes live here (sha256 of 'odcode|'+CODE) -> coins, once per account
const CODES = { '8c77aa0f0f0cd91dada966201761d65b279c86e88f0ba0f605881bceb5dff2bb': 15000 };
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc('odtok|' + s)));
async function pbkdf(pass, salt) {
  const k = await crypto.subtle.importKey('raw', enc(pass), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc('od|' + salt), iterations: 100000 }, k, 256));
}
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
// Ranks (shown by the game): Bronze, Silver, Gold, Platinum, Diamond, Champion, Overdrive; 100 MMR a tier, five divisions of 20.
// Beat an equal and you go up about one division (+20); lose to one and you drop one. Upsets move more, expected results less.
const START_MMR = 140, PLACEMENT = 5, SCALE = 200, K_RANKED = 40, K_PLACE = 70;
const upgrade = u => { if (u.v === 2) return false; for (const m of [1, 2]) u['m' + m] = Math.max(0, Math.round(START_MMR + (u['m' + m] - 500) * .3)); u.v = 2; return true; };
const pub = (u, pos) => ({ n: u.n, m1: u.m1, m2: u.m2, g1: u.g1, g2: u.g2, w1: u.w1, w2: u.w2, bk: !!u.h, p1: pos ? pos['1'].get(u.n) || 0 : 0, p2: pos ? pos['2'].get(u.n) || 0 : 0 });
// ranked vs CPU (played on the player's own device): the CPU level follows your rank
const BOT_FOR = m => m < 100 ? 'rookie' : m < 300 ? 'pro' : m < 500 ? 'allstar' : m < 680 ? 'elite' : 'elite+';
const CPU_EDGE = 40;   // ranked vs CPU counts the CPU as a little weaker than you: about +15 a win, -25 a loss, so climbing takes winning ~62% of games
const MATCH_REAL_S = 100;   // a full match takes ~2 minutes of real time; a win reported sooner than this is refused
const cl = (v, a, b) => v < a ? a : v > b ? b : v;

// ------------------------------------------------------------------ accounts
export class OdAccounts {
  constructor(state, env) { this.env = env; this.st = state.storage; this.tries = new Map(); this.lb = null; this.lbT = 0; }
  async user(tok) { if (typeof tok !== 'string' || !/^[a-f0-9]{48}$/.test(tok)) return null; const k = await this.st.get('t:' + await sha(tok)); if (!k) return null; const u = await this.st.get('u:' + k); return u ? { k, u } : null; }
  // wallet + garage, stored apart from the profile so the leaderboard scan stays small
  async inv(k) { let v = await this.st.get('iv:' + k); if (!v) v = { c: COIN.start, own: [], lo: { ...DEF_LO }, dd: 0, ed: 0, en: 0 }; return v; }
  earn(v, amt) { const d = dayNo(); if (v.ed !== d) { v.ed = d; v.en = 0; } const a = Math.max(0, Math.min(amt, COIN.cap - v.en)); v.en += a; v.c += a; return a; }
  invOut(v, extra) { const sh = shopFor(dayNo()); return { ok: true, coins: v.c, own: v.own, lo: cleanLo(v.lo, v.own), shop: { ...sh, prices: Object.fromEntries(shopIds(sh).map(i => [i, shopPrice(sh, i)])), packPrices: Object.fromEntries(sh.packs.map(p => [p, packPrice(p, v.own)])), crate: CRATE_PRICE, cratePrices: Object.fromEntries(sh.crates.map(c => [c, cratePrice(c)])) }, next: (dayNo() + 1) * 864e5 - Date.now(), earnedToday: v.ed === dayNo() ? v.en : 0, cap: COIN.cap, ...extra }; }
  async issue(k) { const tok = hex(crypto.getRandomValues(new Uint8Array(24))); await this.st.put('t:' + await sha(tok), k); return tok; }
  // the top 100 of each mode, refreshed at most once a minute; also gives "#3 in the world" for anyone in it
  async pos() {
    if (!this.lb || Date.now() - this.lbT > 60000) {
      const all = [...(await this.st.list({ prefix: 'u:' })).values()];
      const top = m => all.filter(u => u['g' + m] >= PLACEMENT).sort((a, z) => z['m' + m] - a['m' + m]).slice(0, 100).map(u => ({ n: u.n, m: u['m' + m], g: u['g' + m], w: u['w' + m] }));
      this.lb = { '1': top(1), '2': top(2), players: all.length }; this.lbT = Date.now();
      this.posMap = { '1': new Map(this.lb['1'].map((u, i) => [u.n, i + 1])), '2': new Map(this.lb['2'].map((u, i) => [u.n, i + 1])) };
    }
    return this.posMap;
  }
  apply(u, m, won, opp) {   // one ranked result against a rating of opp
    const g = u['g' + m], exp = 1 / (1 + Math.pow(10, (opp - u['m' + m]) / SCALE)), K = g < PLACEMENT ? K_PLACE : K_RANKED;
    let d = Math.round(K * (won - exp)); d = won ? cl(d, 6, 36) : cl(d, -36, -6);
    const o = u['m' + m]; u['m' + m] = Math.max(0, o + d); u['g' + m] = g + 1; if (won) u['w' + m]++;
    return { o, m: u['m' + m], g: u['g' + m], mode: m };
  }
  async fetch(req) {
    if (req.method !== 'POST') return J({ error: 'post only' }, 405);
    const path = new URL(req.url).pathname.split('/').pop();
    let b; try { b = await req.json(); } catch (e) { return J({ error: 'bad json' }, 400); }
    b = b || {};
    const now = Date.now();
    if (path === 'claim') {   // Buckets-style: pick a free name and it's yours on this device
      const name = String(b.name || '').trim(), k = name.toLowerCase();
      if (!NAME_RE.test(name)) return J({ error: 'name' });
      if (await this.st.get('u:' + k)) return J({ error: 'taken' });
      const nu = { n: name, s: null, h: null, m1: START_MMR, m2: START_MMR, g1: 0, g2: 0, w1: 0, w2: 0, c: now, v: 2 };
      await this.st.put('u:' + k, nu); this.lb = null;
      return J({ ok: true, tok: await this.issue(k), prof: pub(nu) });
    }
    if (path === 'backup') {   // add (or change) a password so the account can be logged into anywhere
      const r = await this.user(b.tok); if (!r) return J({ error: 'auth' });
      const pass = String(b.pass || ''); if (pass.length < 4 || pass.length > 64) return J({ error: 'pass' });
      r.u.s = hex(crypto.getRandomValues(new Uint8Array(16))); r.u.h = await pbkdf(pass, r.u.s); await this.st.put('u:' + r.k, r.u);
      return J({ ok: true, prof: pub(r.u, await this.pos()) });
    }
    if (path === 'login') {
      const name = String(b.name || '').trim(), pass = String(b.pass || ''), k = name.toLowerCase();
      if (!NAME_RE.test(name)) return J({ error: 'name' });
      const t = this.tries.get(k) || { n: 0, t: now }; if (now - t.t > 300000) { t.n = 0; t.t = now; }   // slow down password guessing: 8 tries per name every 5 minutes
      if (t.n >= 8) return J({ error: 'wait' });
      const u = await this.st.get('u:' + k);
      if (u && !u.h) return J({ error: 'nobackup' });
      if (!u || await pbkdf(pass, u.s) !== u.h) { t.n++; this.tries.set(k, t); return J({ error: 'wrong' }); }
      this.tries.delete(k); if (upgrade(u)) await this.st.put('u:' + k, u);
      return J({ ok: true, tok: await this.issue(k), prof: pub(u, await this.pos()) });
    }
    if (path === 'me' || path === 'chk') { const r = await this.user(b.tok); if (!r) return J({ error: 'auth' }); if (upgrade(r.u)) await this.st.put('u:' + r.k, r.u); const v = await this.inv(r.k); return J({ ok: true, prof: pub(r.u, path === 'me' ? await this.pos() : null), lo: cleanLo(v.lo, v.own) }); }
    if (['inv', 'buy', 'pack', 'crate', 'equip', 'cstart', 'cfin', 'redeem'].includes(path)) {
      const r = await this.user(b.tok); if (!r) return J({ error: 'auth' }); const v = await this.inv(r.k), save = () => this.st.put('iv:' + r.k, v), sh = shopFor(dayNo());
      if (path === 'inv') { let bonus = 0; if (v.dd !== dayNo()) { v.dd = dayNo(); v.c += COIN.daily; bonus = COIN.daily; } await save(); return J(this.invOut(v, { bonus })); }
      if (path === 'redeem') { const code = String(b.code || '').trim().toUpperCase().replace(/\s+/g, '').slice(0, 40); if (!code) return J({ error: 'code' });
        const h = hex(await crypto.subtle.digest('SHA-256', enc('odcode|' + code))), amt = CODES[h]; if (!amt) return J({ error: 'code' });
        v.rd = v.rd || []; if (v.rd.includes(h)) return J({ error: 'used' }); v.rd.push(h); v.c += amt; await save(); return J(this.invOut(v, { redeemed: amt })); }
      if (path === 'equip') { v.lo = cleanLo(b.lo, v.own); await save(); return J({ ok: true, lo: v.lo }); }
      if (path === 'buy') { const id = String(b.id || ''); if (!shopIds(sh).includes(id)) return J({ error: 'gone' }); if (v.own.includes(id) || IT[id].def) return J({ error: 'owned' });
        const p = shopPrice(sh, id); if (v.c < p) return J({ error: 'coins' }); v.c -= p; v.own.push(id); await save(); return J(this.invOut(v, { got: [id] })); }
      if (path === 'pack') { const id = String(b.id || ''), pk = PACKS.find(x => x.id === id); if (!pk || !sh.packs.includes(id)) return J({ error: 'gone' }); const p = packPrice(id, v.own), add = pk.items.filter(i => !v.own.includes(i));
        if (!add.length) return J({ error: 'owned' }); if (v.c < p) return J({ error: 'coins' }); v.c -= p; v.own.push(...add); await save(); return J(this.invOut(v, { got: add })); }
      if (path === 'crate') { const id = String(b.id || ''); if (!sh.crates.includes(id)) return J({ error: 'gone' }); if (v.c < cratePrice(id)) return J({ error: 'coins' });
        v.c -= cratePrice(id); const got = rollCrate(id, rnd01(), rnd01()), dup = v.own.includes(got), refund = dup ? RAR[IT[got].r].dup : 0; if (dup) v.c += refund; else v.own.push(got); await save(); return J(this.invOut(v, { got: [got], dup, refund })); }
      if (path === 'cstart') { const tk = { id: hex(crypto.getRandomValues(new Uint8Array(8))), t0: now, done: false }; await this.st.put('ck:' + r.k, tk); return J({ ok: true, tid: tk.id }); }
      if (path === 'cfin') { const tk = await this.st.get('ck:' + r.k); if (!tk || tk.id !== b.tid || tk.done) return J({ error: 'ticket' }); const won = b.won === true, secs = (now - tk.t0) / 1000;
        if (secs < (this.env && this.env.DEV ? 3 : won ? MATCH_REAL_S : 40)) return J({ error: 'early' }); tk.done = true; await this.st.put('ck:' + r.k, tk);
        const got = this.earn(v, won ? COIN.win : COIN.loss); await save(); return J({ ok: true, earned: got, coins: v.c, capped: got < (won ? COIN.win : COIN.loss) }); }
    }
    // ranked vs CPU: ask for a ticket before the match, hand it back with the result after
    if (path === 'rstart') {
      const r = await this.user(b.tok); if (!r) return J({ error: 'auth' }); const u = r.u, m = b.mode === '1v1' ? 1 : 2;
      let pen = null; const old = await this.st.get('tk:' + r.k);
      if (old && !old.done && now - old.t0 > 20000 && now - old.t0 < 6 * 3600e3) pen = this.apply(u, old.m, 0, old.bm - CPU_EDGE);   // left the last ranked match early: it counts as a loss
      const tk = { id: hex(crypto.getRandomValues(new Uint8Array(8))), m, t0: now, bm: u['m' + m], done: false };
      await this.st.put('tk:' + r.k, tk); await this.st.put('u:' + r.k, u); if (pen) this.lb = null;
      return J({ ok: true, tid: tk.id, bot: BOT_FOR(u['m' + m]), pen, prof: pub(u) });
    }
    if (path === 'rfin') {
      const r = await this.user(b.tok); if (!r) return J({ error: 'auth' }); const u = r.u, tk = await this.st.get('tk:' + r.k);
      if (!tk || tk.id !== b.tid || tk.done) return J({ error: 'ticket' });
      const won = b.won === true, secs = (now - tk.t0) / 1000;
      if (won && secs < (this.env && this.env.DEV ? 3 : MATCH_REAL_S)) return J({ error: 'early' });
      if (!won && secs < 15) return J({ error: 'early' });
      tk.done = true; await this.st.put('tk:' + r.k, tk);
      const rr = this.apply(u, tk.m, won ? 1 : 0, tk.bm - CPU_EDGE); await this.st.put('u:' + r.k, u); this.lb = null;
      return J({ ok: true, rr, prof: pub(u, await this.pos()) });
    }
    if (path === 'logout') { if (typeof b.tok === 'string') await this.st.delete('t:' + await sha(b.tok)); return J({ ok: true }); }
    if (path === 'lb') { await this.pos(); return J({ ok: true, ...this.lb }); }
    // internal only (the worker never routes here): a ranked match ended
    if (path === 'res') {
      const m = b.mode === '1v1' ? 1 : 2, teams = b.teams, w = b.winner;
      if (!Array.isArray(teams) || teams.length !== 2) return J({ error: 'bad' }, 400);
      const users = [[], []];
      for (let t = 0; t < 2; t++) for (const p of teams[t]) { if (p.cpu) { users[t].push({ cpu: true, m: p.m }); continue; } const u = await this.st.get('u:' + String(p.n).toLowerCase()); if (u) upgrade(u); users[t].push(u ? { u, k: String(p.n).toLowerCase(), m: u['m' + m] } : { cpu: true, m: START_MMR }); }
      const avg = t => users[t].reduce((s, x) => s + x.m, 0) / Math.max(1, users[t].length);
      const out = {};
      for (let t = 0; t < 2; t++) {
        const exp = 1 / (1 + Math.pow(10, (avg(1 - t) - avg(t)) / SCALE)), won = t === w ? 1 : 0;
        for (const x of users[t]) { if (x.cpu) continue; const u = x.u, g = u['g' + m];
          const K = g < PLACEMENT ? K_PLACE : K_RANKED; let d = Math.round(K * (won - exp)); d = won ? cl(d, 6, 36) : cl(d, -36, -6);
          const old = u['m' + m]; u['m' + m] = Math.max(0, old + d); u['g' + m] = g + 1; if (won) u['w' + m]++;
          await this.st.put('u:' + x.k, u); const v = await this.inv(x.k), coins = this.earn(v, won ? COIN.rwin : COIN.rloss); await this.st.put('iv:' + x.k, v); out[u.n] = { o: old, m: u['m' + m], g: u['g' + m], coins }; }
      }
      this.lb = null;
      return J({ ok: true, rr: out });
    }
    return J({ error: 'unknown' }, 404);
  }
}
const acct = env => env.ODACC.get(env.ODACC.idFromName('global'));
const askAcct = (env, path, body) => acct(env).fetch('https://od/' + path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json());

// ------------------------------------------------------------------ matchmaking
const CPU_FILL_MS = 0;   // 0 = ranked is real players only. Set to e.g. 30000 to let CPUs fill a match after 30s with nobody around
export class OdMatchmaker {
  // q entries: { mem: [players], m: average rating, t0, mode }   players: { ws, n, m1, m2, dev, party }
  constructor(state, env) { this.env = env; this.q = { '1v1': [], '2v2': [] }; this.parties = new Map(); this.pls = new Map(); this.timer = null; }
  send(p, o) { try { p.ws.send(JSON.stringify(o)); } catch (e) {} }
  partyMsg(pt) { const s = { t: 'party', code: pt.code, lead: pt.lead.n, mem: pt.mem.map(x => ({ n: x.n, m2: x.m2, g2: x.g2 | 0, lo: x.lo })), q: !!pt.q }; for (const x of pt.mem) this.send(x, s); }
  leaveParty(me, why) { const pt = me.party && this.parties.get(me.party); me.party = null; if (!pt) return;
    if (pt.q) this.unqueue(pt.q);
    pt.mem = pt.mem.filter(x => x !== me);
    if (!pt.mem.length || pt.lead === me) { for (const x of pt.mem) { x.party = null; this.send(x, { t: 'party', code: null, why: why || 'left' }); if (x.lost && !x.entry) this.pls.delete(x.nk); } this.parties.delete(pt.code); }
    else this.partyMsg(pt); }
  unqueue(e) { this.q[e.mode] = this.q[e.mode].filter(x => x !== e); const pt = e.mem[0].party && this.parties.get(e.mem[0].party); if (pt && pt.q === e) pt.q = null; for (const x of e.mem) { x.entry = null; this.send(x, { t: 'unq' }); } if (pt) this.partyMsg(pt); }
  async fetch(req) {
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('websocket only', { status: 426 });
    const [client, ws] = Object.values(new WebSocketPair()); ws.accept();
    let me = null, authing = null;
    const auth = async d => { if (me) return me; if (authing) return authing; authing = (async () => {
      const r = await askAcct(this.env, 'chk', { tok: d.tok }).catch(() => null);
      if (!r || !r.ok) { try { ws.send('{"t":"err","e":"auth"}'); ws.close(1000); } catch (e) {} return null; }
      const nk = r.prof.n.toLowerCase(), dev = String(d.dev || '').slice(0, 40) || String(Math.random()), x = this.pls.get(nk);
      if (x && (x.lost || x.dev === dev)) {   // the same player dialing back in after a dropped connection: they keep their place in line and their party
        const old = x.ws; x.ws = ws; x.lost = 0; clearTimeout(x.lt); x.m1 = r.prof.m1; x.m2 = r.prof.m2; x.g2 = r.prof.g2; x.lo = r.lo; me = x; if (old !== ws) try { old.close(1000); } catch (e) {}
        const pt = x.party && this.parties.get(x.party); if (pt) this.partyMsg(pt); if (x.entry) this.send(x, { t: 'inq', mode: x.entry.mode });
        return me; }
      if (x) { if (x.entry) this.unqueue(x.entry); this.leaveParty(x, 'moved'); try { x.ws.close(1000); } catch (e) {} }   // the same account on another device: that connection goes
      me = { ws, nk, n: r.prof.n, m1: r.prof.m1, m2: r.prof.m2, g2: r.prof.g2, lo: r.lo, dev, party: null, entry: null, lost: 0 }; this.pls.set(nk, me);
      return me; })(); return authing; };
    ws.addEventListener('message', async ev => {
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (!d || typeof d.t !== 'string') return;
      const p = await auth(d); if (!p) return;
      if (d.t === 'hb') { if (d.pt && !p.party) this.send(p, { t: 'party', code: null, why: 'left' }); this.send(p, { t: 'hb' }); return; }
      if (d.t === 'pcreate') { if (p.entry) this.unqueue(p.entry); this.leaveParty(p); let code; do code = 'P' + rcode(4); while (this.parties.has(code));
        const pt = { code, lead: p, mem: [p], q: null }; this.parties.set(code, pt); p.party = code; this.partyMsg(pt); return; }
      if (d.t === 'pjoin') { const code = String(d.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), pt = this.parties.get(code.startsWith('P') ? code : 'P' + code);
        if (!pt) return this.send(p, { t: 'perr', e: 'none' }); if (pt.mem.includes(p)) return this.partyMsg(pt); if (pt.mem.length >= 2) return this.send(p, { t: 'perr', e: 'full' }); if (pt.q) return this.send(p, { t: 'perr', e: 'busy' });
        if (pt.mem.some(x => x.dev === p.dev)) return this.send(p, { t: 'perr', e: 'device' });
        if (p.entry) this.unqueue(p.entry); this.leaveParty(p); pt.mem.push(p); p.party = pt.code; this.partyMsg(pt); return; }
      if (d.t === 'pleave') { this.leaveParty(p); this.send(p, { t: 'party', code: null, why: 'you' }); return; }
      if (d.t === 'unq') { if (p.entry) this.unqueue(p.entry); return; }
      if (d.t === 'q') {
        const mode = d.mode === '1v1' ? '1v1' : '2v2', pt = p.party && this.parties.get(p.party);
        if (p.entry) { if (p.entry.mode === mode || p.party) return this.send(p, { t: 'inq', mode: p.entry.mode }); this.unqueue(p.entry); }
        if (pt) { if (pt.lead !== p) return this.send(p, { t: 'perr', e: 'lead' }); if (pt.mem.length > 1 && mode === '1v1') return this.send(p, { t: 'perr', e: 'size' }); }
        const mem = pt ? pt.mem : [p], key = mode === '1v1' ? 'm1' : 'm2';
        const e = { mem, m: mem.reduce((s, x) => s + x[key], 0) / mem.length, t0: Date.now() - Math.max(0, Math.min(300, +d.w || 0)) * 1000, mode };
        for (const x of mem) { x.entry = e; this.send(x, { t: 'inq', mode }); }
        this.q[mode].push(e); if (pt) { pt.q = e; this.partyMsg(pt); }
        this.told = 0; this.kick();
      }
    });
    const gone = () => { const x = me; if (!x || x.ws !== ws || x.lost) return; if (!x.entry && !x.party) { if (this.pls.get(x.nk) === x) this.pls.delete(x.nk); return; }
      x.lost = Date.now(); x.lt = setTimeout(() => { if (!x.lost) return; if (x.entry) this.unqueue(x.entry); this.leaveParty(x, 'left'); if (this.pls.get(x.nk) === x) this.pls.delete(x.nk); }, 25000); };   // give a dropped connection 25 seconds to come back
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: client });
  }
  kick() { if (!this.timer) this.timer = setInterval(() => this.tick(), 1000); this.tick(); }
  // the oldest entry picks opponents within a rating window that widens the longer it waits; one player per device
  tick() {
    const now = Date.now();
    for (const mode of ['1v1', '2v2']) {
      const need = mode === '1v1' ? 2 : 4;
      for (let guard = 0; guard < 50 && this.q[mode].length; guard++) {
        const Q = this.q[mode].filter(e => !e.mem.some(x => x.lost)).sort((a, b) => a.t0 - b.t0); if (!Q.length) break; const a = Q[0], wait = (now - a.t0) / 1000, range = 60 + wait * 12;
        const devs = new Set(a.mem.map(x => x.dev)), pick = [a]; let n = a.mem.length;
        for (const e of Q) { if (e === a || n >= need) continue; if (n + e.mem.length > need) continue; if (Math.abs(e.m - a.m) > range) continue; if (e.mem.some(x => devs.has(x.dev))) continue;
          if (need === 4 && e.mem.length === 1 && n === 2 && a.mem.length === 1 && pick.length === 2 && pick[1].mem.length === 1) { /* two solos so far: fine */ }
          pick.push(e); n += e.mem.length; e.mem.forEach(x => devs.add(x.dev)); }
        if (n === need) { this.go(mode, pick); continue; }
        if (need === 2) { let hit = null; for (let i = 1; i < Q.length && !hit; i++) for (let k = i + 1; k < Q.length; k++) { const A = Q[i], B = Q[k]; if (Math.abs(A.m - B.m) <= 40 + (now - A.t0) / 1000 * 8 && A.mem[0].dev !== B.mem[0].dev) { hit = [A, B]; break; } } if (hit) { this.go(mode, hit); continue; } }
        break;
      }
    }
    if (now - (this.told || 0) > 2000) { this.told = now; const s = JSON.stringify({ t: 'queued', n1: this.q['1v1'].reduce((s, e) => s + e.mem.length, 0), n2: this.q['2v2'].reduce((s, e) => s + e.mem.length, 0) }); for (const m in this.q) for (const e of this.q[m]) for (const x of e.mem) try { x.ws.send(s); } catch (y) {} }
    if (!this.q['1v1'].length && !this.q['2v2'].length && this.timer) { clearInterval(this.timer); this.timer = null; }
  }
  go(mode, entries) {
    const code = 'Q' + rcode(7), team = new Map();
    if (mode === '1v1') { team.set(entries[0].mem[0], 0); team.set(entries[1].mem[0], 1); }
    else { const duo = entries.filter(e => e.mem.length === 2), solo = entries.filter(e => e.mem.length === 1).map(e => e.mem[0]);
      if (duo.length === 2) { duo[0].mem.forEach(x => team.set(x, 0)); duo[1].mem.forEach(x => team.set(x, 1)); }
      else if (duo.length === 1) { duo[0].mem.forEach(x => team.set(x, 0)); solo.forEach(x => team.set(x, 1)); }
      else { const s = solo.sort((x, y) => y.m2 - x.m2); [s[0], s[3]].forEach(x => team.set(x, 0)); [s[1], s[2]].forEach(x => team.set(x, 1)); } }   // four solos: best + worst vs the middle two
    for (const e of entries) { this.q[mode] = this.q[mode].filter(x => x !== e); for (const x of e.mem) { x.entry = null; const pt = x.party && this.parties.get(x.party); if (pt) { this.parties.delete(pt.code); } x.party = null;
      this.send(x, { t: 'match', code, mode, n: entries.reduce((s, y) => s + y.mem.length, 0), team: team.get(x) }); try { x.ws.close(1000); } catch (y) {} } }
  }
}

// ------------------------------------------------------------------ rooms + matches
const TPS = 120 * OD_GS;               // physics steps per real second (STEP 1/120 x the game's speed)
const SNAP_EVERY = 4;                  // ~33 snapshots a second
const NOSYNC = new Set(['lo', 'ai', 'stats', 'inp', 'px', 'py', 'pth', 'fxA', 'fxB', 'fxC', 'bA', 'bLast', 'aimA', 'aimAng', 'me', 'name', 'pid', 'ex', 'ey', 'eth', 'cpu', 'team', 'touch', 'pvf', 'away']);
const CPU_NAMES = ['Vex', 'Rook', 'Kestrel', 'Nova', 'Blitz', 'Torque', 'Apex', 'Drift', 'Jolt', 'Sable', 'Comet', 'Flint', 'Rally', 'Pike', 'Echo', 'Volt'];
const ARENAS = ['stadium', 'starfall', 'wildwood'];
const r3 = v => typeof v === 'number' ? Math.round(v * 1000) / 1000 : v === undefined ? null : v;
const unq = v => v / 64;
const unpackInp = (n, inp) => { const bits = n & 7, r = n >> 3, qy = r % 129 - 64, qx = Math.floor(r / 129) - 64; inp.sx = qx / 64; inp.sy = qy / 64; inp.jump = !!(bits & 1); inp.boost = !!(bits & 2); inp.roll = !!(bits & 4); };
const packInp = inp => ((Math.round(cl(inp.sx, -1, 1) * 64) + 64) * 129 + (Math.round(cl(inp.sy, -1, 1) * 64) + 64)) * 8 + (inp.jump ? 1 : 0) + (inp.boost ? 2 : 0) + (inp.roll ? 4 : 0);
const NEUTRAL = packInp({ sx: 0, sy: 0 });
const IDLE_LOBBY_MS = 5 * 60000, GRACE_MS = 20000;

export class OdRoom {
  constructor(state, env) { this.env = env; this.reset(); }
  reset() {
    if (this.loop) clearInterval(this.loop); if (this.qT) clearTimeout(this.qT); if (this.idleT) clearInterval(this.idleT); if (this.endT) clearTimeout(this.endT);
    this.loop = this.qT = this.idleT = this.endT = null;
    this.pl = new Map(); this.host = null; this.kind = null; this.mode = '1v1'; this.size = 1; this.arena = 'stadium'; this.diff = 'pro'; this.phase = 'lobby'; this.exp = 0;
    this.W = null; this.fast = false; this.tk = 0; this.ev = []; this.KC = []; this.KB = []; this.kcs = new Set(); this.kbs = new Set(); this.kv = 0; this.lastAct = Date.now(); this.code = this.code || '';
  }
  async fetch(req) {
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') return new Response('websocket only', { status: 426 });
    this.code = decodeURIComponent(new URL(req.url).pathname.split('/').pop() || '').toUpperCase().slice(0, 12);
    const [client, ws] = Object.values(new WebSocketPair()); ws.accept();
    let id = null, busy = false;
    ws.addEventListener('message', async ev => {
      let d; try { d = JSON.parse(ev.data); } catch (e) { return; }
      if (!d || typeof d !== 'object') return;
      try {
        if (id) return this.onMsg(id, d, ws);
        if (busy || d.t !== 'hello') return; busy = true;
        id = await this.hello(ws, d);
      } catch (e) { console.log('od room error', e && e.stack); }
    });
    const gone = () => { if (id) this.lost(id, ws); };
    ws.addEventListener('close', gone); ws.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: client });
  }
  send(ws, o) { try { ws && ws.send(typeof o === 'string' ? o : JSON.stringify(o)); } catch (e) {} }
  all(o) { const s = JSON.stringify(o); for (const p of this.pl.values()) if (p.ws) this.send(p.ws, s); }
  humans() { return [...this.pl.values()].filter(p => !p.cpu); }
  count(t) { return [...this.pl.values()].filter(p => p.team === t).length; }
  lobby() { return { t: 'lobby', code: this.code, host: this.host, kind: this.kind, mode: this.mode, size: this.size, arena: this.arena, diff: this.diff, phase: this.phase,
    players: [...this.pl.values()].map(p => ({ id: p.id, n: p.n, team: p.team, cpu: !!p.cpu, m1: p.m1, m2: p.m2, g1: p.g1 | 0, g2: p.g2 | 0, away: !!p.away, lo: p.cpu ? cpuLo(p.n) : p.lo })) }; }
  push() { this.all(this.lobby()); }
  fail(ws, e) { this.send(ws, { t: 'err', e }); try { ws.close(1000); } catch (x) {} return null; }

  async hello(ws, d) {
    const r = await askAcct(this.env, 'chk', { tok: d.tok }).catch(() => null);
    if (!r || !r.ok) return this.fail(ws, 'auth');
    const prof = r.prof, id = prof.n.toLowerCase(), old = this.pl.get(id);
    this.lastAct = Date.now();
    if (old && !old.cpu) {   // same account again (Wi-Fi blip, reload, second tab): that connection takes the spot over
      if (old.ws && old.ws !== ws) { this.send(old.ws, { t: 'err', e: 'moved' }); try { old.ws.close(1000); } catch (e) {} }
      old.ws = ws; old.away = 0; this.send(ws, { t: 'welcome', id, code: this.code });
      if (this.phase !== 'lobby' && this.W) this.sendStart(old); else this.push();
      return id;
    }
    const empty = this.humans().length === 0;
    if (empty) {
      const code = this.code; this.reset(); this.code = code;
      if (d.create) { this.kind = 'private'; this.mode = d.mode === '2v2' ? '2v2' : '1v1'; this.size = this.mode === '2v2' ? 2 : 1; if (ARENAS.includes(d.arena)) this.arena = d.arena; }
      else if (d.q && this.code.startsWith('Q')) { this.kind = 'ranked'; this.mode = d.q === '1v1' ? '1v1' : '2v2'; this.size = this.mode === '2v2' ? 2 : 1; this.exp = cl(d.n | 0, 1, 4); this.arena = ARENAS[Math.floor(Math.random() * 3)];
        this.qT = setTimeout(() => { this.qT = null; if (this.phase === 'lobby' && this.humans().length) this.startGame(); }, 12000); }
      else return this.fail(ws, 'none');
      if (!this.idleT) this.idleT = setInterval(() => this.idle(), 10000);
    } else {
      if (d.create) return this.fail(ws, 'taken');
      if (this.kind === 'ranked' && !d.q) return this.fail(ws, 'none');
      if (this.phase !== 'lobby') return this.fail(ws, 'started');
      const cpu = [...this.pl.values()].find(p => p.cpu);
      if (this.pl.size >= this.size * 2) { if (cpu && this.kind === 'private') this.pl.delete(cpu.id); else if (this.kind === 'private' && this.size < 2) { this.size = 2; this.mode = '2v2'; } else return this.fail(ws, 'full'); }
    }
    let team = this.count(0) <= this.count(1) ? 0 : 1, req = false;
    if (this.env.DEV === '1' && d.fast) this.fast = true;   // local testing only: 6-second matches
    if (this.kind === 'ranked' && (d.team === 0 || d.team === 1) && this.count(d.team) < this.size) { team = d.team; req = true; }   // queued with a friend: the matchmaker put you on a side together
    const p = { id, n: prof.n, m1: prof.m1, m2: prof.m2, g1: prof.g1, g2: prof.g2, team, req, cpu: false, ws, away: 0, q: [], lo: r.lo || DEF_LO };
    this.pl.set(id, p); if (!this.host || !this.pl.has(this.host)) this.host = id;
    this.send(ws, { t: 'welcome', id, code: this.code });
    this.push();
    if (this.kind === 'ranked' && this.humans().length >= this.exp) this.startGame();
    return id;
  }
  onMsg(id, d, ws) {
    const p = this.pl.get(id); if (!p || p.ws !== ws) return;
    p.seen = Date.now();
    if (d.t === 'i') { if (Array.isArray(d.k)) for (const e of d.k.slice(0, 40)) if (Array.isArray(e) && Number.isFinite(e[0]) && Number.isFinite(e[1])) p.q.push([Math.min(e[0] | 0, this.tk + 600), e[1] & 0x3ffff]); if (p.q.length > 400) p.q.splice(0, p.q.length - 400); return; }
    if (d.t === 'p') { if (Number.isFinite(d.r)) p.rtt = cl(d.r | 0, 0, 2000); return this.send(ws, { t: 'P', ts: d.ts, k: this.tk }); }
    this.lastAct = Date.now();
    if (d.t === 'leave') { this.remove(id); try { ws.close(1000); } catch (e) {} return; }
    if (d.t === 'ff') return this.forfeit(p);
    if (this.phase !== 'lobby' || this.kind !== 'private') return;
    if (d.t === 'team') { const t = 1 - p.team; if (this.count(t) < this.size) { p.team = t; this.push(); } return; }
    if (id !== this.host) return;
    switch (d.t) {
      case 'arena': if (ARENAS.includes(d.a)) { this.arena = d.a; this.push(); } return;
      case 'diff': if (['rookie', 'pro', 'allstar', 'elite'].includes(d.d)) { this.diff = d.d; this.push(); } return;
      case 'size': { const n = d.n === 2 ? 2 : 1; if (n === 1 && (this.count(0) > 1 || this.count(1) > 1)) { for (const c of [...this.pl.values()].filter(x => x.cpu)) this.pl.delete(c.id); if (this.count(0) > 1 || this.count(1) > 1) return; }
        this.size = n; this.mode = n === 2 ? '2v2' : '1v1'; this.push(); } return;
      case 'addcpu': { const t = d.team === 1 ? 1 : 0; if (this.count(t) < this.size) { this.addCpu(t); this.push(); } } return;
      case 'kick': { const o = this.pl.get(String(d.id)); if (o && o.id !== this.host) { if (o.ws) { this.send(o.ws, { t: 'err', e: 'kicked' }); try { o.ws.close(1000); } catch (e) {} } this.pl.delete(o.id); this.push(); } } return;
      case 'move': { const o = this.pl.get(String(d.id)); if (o) { const t = 1 - o.team; if (this.count(t) < this.size) { o.team = t; this.push(); } } } return;
      case 'start': if (this.count(0) >= 1 && this.count(1) >= 1) this.startGame(); else this.send(ws, { t: 'note', m: 'Each team needs a player or a CPU' }); return;
    }
  }
  addCpu(team, mmr) {
    const used = new Set([...this.pl.values()].map(p => p.n)); const free = CPU_NAMES.filter(n => !used.has(n));
    const n = free[Math.floor(Math.random() * free.length)] || 'CPU'; const id = 'cpu-' + n.toLowerCase() + rcode(3).toLowerCase();
    this.pl.set(id, { id, n, team, cpu: true, m1: mmr || START_MMR, m2: mmr || START_MMR });
  }
  idle() {
    const now = Date.now();
    for (const p of this.humans()) if (p.ws && now - (p.seen || now) > 20000) { try { p.ws.close(4008, 'silent'); } catch (e) {} this.lost(p.id, p.ws); }
    if (this.phase === 'lobby' && this.kind === 'private' && now - this.lastAct > IDLE_LOBBY_MS) { this.all({ t: 'err', e: 'idle' }); for (const p of this.humans()) try { p.ws && p.ws.close(1000); } catch (e) {} this.reset(); }
  }
  lost(id, ws) {
    const p = this.pl.get(id); if (!p || p.ws !== ws) return;
    p.ws = null; p.away = Date.now();
    if (this.phase === 'lobby') { this.remove(id); return; }
    setTimeout(() => { const q = this.pl.get(id); if (q && q.away && Date.now() - q.away >= GRACE_MS - 50 && !this.humans().some(h => h.ws)) this.reset(); }, GRACE_MS);
  }
  remove(id) {
    const p = this.pl.get(id); if (!p) return;
    if (this.phase === 'lobby') this.pl.delete(id); else { p.ws = null; p.away = p.away || Date.now(); p.left = true; }
    if (this.host === id) { const h = this.humans().find(x => x.ws); this.host = h ? h.id : null; }
    if (!this.humans().some(h => h.ws)) { this.reset(); return; }
    this.push();
  }

  // ---------------------------------------------------------------- the match
  startGame() {
    if (this.phase !== 'lobby') return; if (this.qT) { clearTimeout(this.qT); this.qT = null; }
    const hum = this.humans();
    if (this.kind === 'ranked') {
      const m = this.mode === '1v1' ? 'm1' : 'm2';
      if (hum.every(p => p.req) && this.count(0) === this.count(1)) {}   // the matchmaker already balanced the sides (and kept friends together)
      else if (this.mode === '2v2') { const s = hum.sort((a, b) => b[m] - a[m]), pat = [0, 1, 1, 0]; s.forEach((p, i) => p.team = pat[i % 4]); }
      else hum.forEach((p, i) => p.team = i % 2);
      const avg = hum.reduce((s, p) => s + p[m], 0) / Math.max(1, hum.length);
      for (const t of [0, 1]) while (this.count(t) < this.size) this.addCpu(t, Math.round(avg));
      this.diff = avg < 200 ? "rookie" : avg < 380 ? "pro" : avg < 560 ? "allstar" : avg < 740 ? "elite" : "elite+";
    }
    const W = makeOdSim('high'); this.W = W; W.setDiff(this.diff);
    const order = [...this.pl.values()].sort((a, b) => a.team - b.team);
    W.cars.length = 0;
    for (const p of order) { const c = W.mkCar(p.team); c.pid = p.id; c.name = p.n; c.cpu = !!p.cpu; c.lo = p.cpu ? cpuLo(p.n) : p.lo; W.cars.push(c); p.ci = W.cars.length - 1; p.q = []; p.cur = NEUTRAL; p.ff = false; }
    W.S.score = [0, 0]; W.S.clock = this.fast ? 6 : W.MATCH; W.S.ot = false; W.S.t = 0; W.kickoff(); W.S.cd = 3.5;
    this.tk = 0; this.ev = []; this.KC = []; this.KB = []; this.kcs = new Set(); this.kbs = new Set(); this.kv = 0; this.discover();
    this.phase = 'game'; this.overAt = 0; this.result = null;
    for (const p of this.humans()) this.sendStart(p);
    this.last = Date.now(); this.acc = 0; this.sinceSnap = 0;
    if (this.loop) clearInterval(this.loop); this.loop = setInterval(() => this.tick(), 1000 / 60);
  }
  sendStart(p) {
    const W = this.W; if (!W || !p.ws) return;
    this.send(p.ws, { t: 'start', kind: this.kind, mode: this.mode, arena: this.arena, me: p.ci, k: this.tk,
      cars: W.cars.map(c => ({ n: c.name, team: c.team, cpu: c.cpu, lo: c.lo })), keys: { c: this.KC, b: this.KB, v: this.kv }, snap: this.snap() });
  }
  discover() {
    const W = this.W; let ch = false;
    const add = (o, list, set) => { for (const k in o) { if (NOSYNC.has(k) || set.has(k)) continue; const t = typeof o[k]; if (t === 'number' || t === 'boolean' || t === 'string') { set.add(k); list.push(k); ch = true; } } };
    for (const c of W.cars) add(c, this.KC, this.kcs);
    W.ball.touchI = W.cars.indexOf(W.ball.touch); add(W.ball, this.KB, this.kbs);
    if (ch) this.kv++; return ch;
  }
  snap() {
    const W = this.W, S = W.S; W.ball.touchI = W.cars.indexOf(W.ball.touch);
    return { k: this.tk, ph: S.phase, cl: r3(S.clock), cd: r3(S.cd), sc: S.score, ot: S.ot, st: r3(S.t), kv: this.kv,
      c: W.cars.map(c => [...this.KC.map(k => r3(c[k])), packInp(c.inp)]), b: this.KB.map(k => r3(W.ball[k])) };
  }
  tick() {
    const W = this.W; if (!W) { clearInterval(this.loop); this.loop = null; return; }
    const now = Date.now(); this.acc += Math.min(250, now - this.last) / 1000 * TPS; this.last = now;
    let n = 0;
    try { while (this.acc >= 1 && n < 40) { this.acc--; n++; this.stepOnce(); this.sinceSnap++; } } catch (e) { console.log('od sim error', e && e.stack); }
    if (this.sinceSnap >= SNAP_EVERY) {
      this.sinceSnap = 0; const ch = this.discover(); const s = this.snap(); s.t = 's';
      if (ch || this.tk % 264 < SNAP_EVERY) s.keys = { c: this.KC, b: this.KB, v: this.kv };
      if (this.ev.length) { s.ev = this.ev; this.ev = []; }
      if (this.tk % 264 < SNAP_EVERY) s.pg = this.W.cars.map(c => { const p = this.pl.get(c.pid); return p && !p.cpu ? (p.ws ? p.rtt | 0 : -1) : -2; });   // everyone's ping, every ~2s
      this.all(s);
    }
    if (this.overAt && now - this.overAt > 9000) this.afterGame();
  }
  stepOnce() {
    const W = this.W, S = W.S, dt = W.STEP, cars = W.cars, ball = W.ball; this.tk++; S.t += dt;
    for (const p of this.pl.values()) { if (p.cpu || p.ci === undefined) continue; const c = cars[p.ci];
      while (p.q.length && p.q[0][0] <= this.tk) p.cur = p.q.shift()[1];
      unpackInp(p.cur || NEUTRAL, c.inp); c.away = !!p.away; }
    if (S.phase === 'count') { S.cd -= dt / W.GS; for (const c of cars) { c.boost = 100; } if (S.cd <= 0) { S.phase = 'play'; this.ev.push({ k: 'go' }); } return; }
    if (S.phase === 'over') return;
    if (S.phase === 'play') {
      if (!S.ot) { S.clock = Math.max(0, S.clock - dt / W.GS);
        if (S.clock === 0 && ball.y < W.BR + .3) { if (S.score[0] !== S.score[1]) return this.end(); S.ot = true; this.ev.push({ k: 'ot' }); W.kickoff(); W.S.cd = 3; return; } }
      W.cpuPrep(); for (const c of cars) if (c.cpu || c.away) W.cpuInput(c, dt);
      W.physStep(dt);
      if (ball.live) { const gt = ball.x - W.BR > W.L ? 0 : ball.x + W.BR < -W.L ? 1 : -1; if (gt >= 0) this.goal(gt); }
      return;
    }
    if (S.phase === 'goal') {
      for (const c of cars) { c.inp.sx = c.inp.sy = 0; c.inp.jump = c.inp.boost = c.inp.roll = false; }
      W.physStep(dt); S.goalT -= dt / W.GS;
      if (S.goalT <= 0) { if (S.ot) return this.end(); if (S.clock <= 0) { if (S.score[0] === S.score[1]) { S.ot = true; this.ev.push({ k: 'ot' }); } else return this.end(); } W.kickoff(); S.cd = 3; }
    }
  }
  goal(team) {
    const W = this.W, S = W.S, b = W.ball; S.phase = 'goal'; S.goalT = 3.2; S.score[team]++; b.live = false;
    const t = b.touch, tags = []; let by = null;
    if (t && t.team === team) { by = t.name; if (b.touchAir) tags.push('AERIAL'); if (b.touchFlip) tags.push('FLIP SHOT'); } else if (t) { tags.push('OWN GOAL'); by = t.name; }
    const sp = Math.hypot(b.vx, b.vy); if (sp > 28) tags.push(Math.round(sp * 4.6) + ' KPH'); if (S.ot) tags.unshift('GOLDEN GOAL');
    this.ev.push({ k: 'goal', team, by, tags, x: r3(b.x), y: r3(b.y) });
  }
  forfeit(p) {
    const W = this.W; if (!W || this.phase !== 'game' || W.S.phase === 'over') return;
    if (this.tk < 20 * TPS) return this.send(p.ws, { t: 'note', m: 'You can forfeit after 20 seconds' });
    p.ff = true; const mates = this.humans().filter(h => h.team === p.team && h.ws);
    const yes = mates.filter(h => h.ff).length;
    if (yes >= mates.length) return this.end(p.team);
    for (const h of mates) this.send(h.ws, { t: 'note', m: p.n + ' wants to forfeit (' + yes + '/' + mates.length + '). Open the menu to agree.' });
  }
  async end(ffTeam) {
    const W = this.W, S = W.S; if (S.phase === 'over' && this.result) return; S.phase = 'over';
    const ff = ffTeam === 0 || ffTeam === 1, w = ff ? 1 - ffTeam : S.score[0] > S.score[1] ? 0 : 1; this.overAt = Date.now();
    const e = { k: 'end', w, sc: S.score.slice(), ot: S.ot, ff: ff ? ffTeam : undefined };
    if (this.kind === 'ranked') {
      const teams = [[], []]; for (const c of W.cars) { const p = this.pl.get(c.pid); teams[c.team].push(c.cpu ? { cpu: true, m: p ? p[this.mode === '1v1' ? 'm1' : 'm2'] : START_MMR } : { n: c.name }); }
      try { const r = await askAcct(this.env, 'res', { mode: this.mode, teams, winner: w }); e.rr = r.rr || {}; } catch (x) { e.rr = {}; }
    }
    this.result = e; this.ev.push(e);
  }
  afterGame() {
    this.overAt = 0; if (this.loop) clearInterval(this.loop); this.loop = null; this.W = null;
    if (this.kind === 'ranked') { for (const p of this.humans()) if (p.ws) try { p.ws.close(1000); } catch (e) {} this.reset(); return; }
    for (const p of [...this.pl.values()]) if (!p.cpu && (p.left || !p.ws)) this.pl.delete(p.id);
    if (!this.humans().length) { this.reset(); return; }
    if (!this.pl.has(this.host)) this.host = this.humans()[0].id;
    this.phase = 'lobby'; this.lastAct = Date.now(); this.push();
  }
}

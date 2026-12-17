// 머니로그 클라우드 자동 저장 (Cloudflare Worker + Durable Object)
// - 앱 파일(index.html 등)은 그대로 정적 파일로 나가고, /api/ 로 시작하는 요청만 여기서 처리합니다.
// - 장부 하나 = 연결 코드 하나 = Durable Object 하나. 코드를 아는 기기끼리 같은 장부를 씁니다.
import { DurableObject } from 'cloudflare:workers';

const KEY_RE = /^[0-9]{6}$/;
const PID_RE = /^[A-Za-z0-9_-]{4,40}$/;
const SID_RE = /^[A-Za-z0-9_-]{8,40}$/;   // 기기 표(로그인한 기기 하나만 쓰게)
const MAX_JSON = 4 * 1024 * 1024;   // 장부 한 번에 4MB까지
const MAX_PHOTO = 1536 * 1024;      // 사진 한 장 1.5MB까지
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Key, X-Mode, X-Sid', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS' };

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } });

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('moneylog:' + s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

// 같은 id는 고친 시각(u)이 더 늦은 쪽을 남기고, 지운 기록(dels)이 더 늦으면 지운 것으로 봅니다.
export function mergeInto(stored, incoming) {
  const put = {}, del = [];
  const dels = { ...stored.dels };
  for (const [id, t] of Object.entries(incoming.dels || {})) {
    if (typeof t === 'number' && !(dels[id] >= t)) { dels[id] = t; put['d:' + id] = t }
  }
  for (const kind of ['g', 'e']) {
    const list = kind === 'g' ? incoming.groups : incoming.entries;
    for (const x of list || []) {
      if (!x || typeof x.id !== 'string' || x.id.length > 60) continue;
      const old = stored[kind].get(x.id);
      if (!old || (x.u || 0) > (old.u || 0)) { stored[kind].set(x.id, x); put[kind + ':' + x.id] = x }
    }
    for (const [id, x] of stored[kind]) {
      if (dels[id] >= (x.u || 0)) { stored[kind].delete(id); delete put[kind + ':' + id]; del.push(kind + ':' + id) }
    }
  }
  stored.dels = dels;
  return { put, del };
}

export class Book extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // 기기가 보내는 'ping'에는 Durable Object를 깨우지 않고 바로 'pong'으로 답함 (비용·배터리 절약)
    try { this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')) } catch (_) {}
  }
  kickOthers(sid) {
    for (const ws of this.ctx.getWebSockets()) {
      if (this.ctx.getTags(ws)[0] === sid) continue;
      try { ws.send('kick'); ws.close(4001, 'kicked') } catch (_) {}
    }
  }
  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye') } catch (_) {} }
  webSocketError(ws) { try { ws.close(1011, 'err') } catch (_) {} }
  async load() {
    const st = this.ctx.storage, out = { g: new Map(), e: new Map(), dels: {} };
    for (const [k, v] of await st.list({ prefix: 'g:' })) out.g.set(k.slice(2), v);
    for (const [k, v] of await st.list({ prefix: 'e:' })) out.e.set(k.slice(2), v);
    for (const [k, v] of await st.list({ prefix: 'd:' })) out.dels[k.slice(2)] = v;
    return out;
  }
  async fetch(req) {
    const u = new URL(req.url), st = this.ctx.storage;
    if (u.pathname === '/api/sync' && req.method === 'POST') {
      const body = await req.json();
      // 처음 켤 때(new)는 아무도 안 쓰는 번호여야 하고, 연결할 때(join)는 이미 장부가 있어야 함
      const mode = req.headers.get('X-Mode') || '', has = (await st.get('meta:at')) != null;
      if (mode === 'new' && has) return json({ ok: false, err: 'taken' }, 409);
      // 처음 켤 때 말고는 없는 장부를 새로 만들지 않음 (남의 번호를 찔러 보는 것도 막음)
      if (mode !== 'new' && !has) return json({ ok: false, err: 'none' }, 404);
      const stored = await this.load();
      const { put, del } = mergeInto(stored, body);
      const keys = Object.keys(put);
      for (let i = 0; i < keys.length; i += 100) {
        const part = {}; keys.slice(i, i + 100).forEach(k => part[k] = put[k]); await st.put(part);
      }
      for (let i = 0; i < del.length; i += 100) await st.delete(del.slice(i, i + 100));
      const photos = (await st.get('pidx')) || [];
      await st.put('meta:at', Date.now());
      // 한 번호에 한 기기만: 로그인(new/join)한 기기가 표를 가져가고, 표가 다른 기기는 내역만 합친 뒤 로그아웃시킴
      const sidH = req.headers.get('X-Sid') || '', sid = SID_RE.test(sidH) ? sidH : '', active = (await st.get('meta:sid')) || '';
      if (mode === 'new' || mode === 'join' || (!active && sid)) { if (sid) { await st.put('meta:sid', sid); this.kickOthers(sid) } }
      else if (active && sid !== active) return json({ ok: false, err: 'kicked' }, 409);
      return json({ ok: true, at: Date.now(), groups: [...stored.g.values()], entries: [...stored.e.values()], dels: stored.dels, photos });
    }
    // 켜 둔 기기와 계속 이어 두는 줄(WebSocket): 다른 기기가 로그인하면 바로 알려서 곧장 로그아웃되게 함
    if (u.pathname === '/api/watch' && req.headers.get('Upgrade') === 'websocket') {
      if ((await st.get('meta:at')) == null) return json({ ok: false, err: 'none' }, 404);
      const sidQ = u.searchParams.get('s') || '';
      if (!SID_RE.test(sidQ)) return json({ ok: false, err: 'bad' }, 400);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, [sidQ]);
      const active = (await st.get('meta:sid')) || '';
      if (active && active !== sidQ) { server.send('kick'); server.close(4001, 'kicked') }
      return new Response(null, { status: 101, webSocket: client });
    }
    const m = u.pathname.match(/^\/api\/photo\/([^/]+)$/);
    if (m && PID_RE.test(m[1])) {
      if (req.method === 'PUT') {
        if ((await st.get('meta:at')) == null) return json({ ok: false, err: 'none' }, 404);
        const buf = await req.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > MAX_PHOTO) return json({ ok: false, err: 'size' }, 413);
        await st.put('p:' + m[1], buf);
        const idx = (await st.get('pidx')) || [];
        if (!idx.includes(m[1])) { idx.push(m[1]); await st.put('pidx', idx) }
        return json({ ok: true });
      }
      if (req.method === 'GET') {
        const buf = await st.get('p:' + m[1]);
        if (!buf) return json({ ok: false, err: 'none' }, 404);
        return new Response(buf, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000', ...CORS } });
      }
    }
    return json({ ok: false, err: 'bad' }, 400);
  }
}

// 번호를 이것저것 넣어 보는 시도를 막는 문지기: 접속 주소(IP)마다 10분에 200번, 없는 번호는 1시간에 20번까지
export class Gate extends DurableObject {
  async fetch(req) {
    const a = new URL(req.url).searchParams.get('a'), now = Date.now(), st = this.ctx.storage;
    const s = (await st.get('s')) || { w: now, n: 0, m: [] };
    if (now - s.w > 600000) { s.w = now; s.n = 0 }
    s.m = s.m.filter(t => now - t < 3600000);
    if (a === 'miss') s.m.push(now); else s.n++;
    await st.put('s', s);
    const ok = s.n <= 200 && s.m.length < 20;
    return new Response(ok ? 'ok' : 'no', { status: ok ? 200 : 429 });
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const key = (req.headers.get('X-Key') || (u.pathname === '/api/watch' ? u.searchParams.get('k') : '') || '').toUpperCase();
    if (!KEY_RE.test(key)) return json({ ok: false, err: 'key' }, 401);
    const len = +(req.headers.get('Content-Length') || 0);
    if (len > MAX_JSON) return json({ ok: false, err: 'size' }, 413);
    const gate = env.GATE.get(env.GATE.idFromName(req.headers.get('CF-Connecting-IP') || 'x'));
    try {
      if ((await gate.fetch('https://gate/?a=hit')).status === 429) return json({ ok: false, err: 'slow' }, 429);
      const stub = env.BOOK.get(env.BOOK.idFromName(await sha(key)));
      const res = await stub.fetch(req);
      if (res.status === 404) await gate.fetch('https://gate/?a=miss');
      return res;
    } catch (e) { return json({ ok: false, err: 'server' }, 500) }
  }
};

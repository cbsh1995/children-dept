// 머니로그 클라우드 자동 저장 (Cloudflare Worker + Durable Object)
// - 앱 파일(index.html 등)은 그대로 정적 파일로 나가고, /api/ 로 시작하는 요청만 여기서 처리합니다.
// - 장부 하나 = 연결 코드 하나 = Durable Object 하나. 코드를 아는 기기끼리 같은 장부를 씁니다.
import { DurableObject } from 'cloudflare:workers';

const KEY_RE = /^[A-Z0-9]{16}$/;
const PID_RE = /^[A-Za-z0-9_-]{4,40}$/;
const MAX_JSON = 4 * 1024 * 1024;   // 장부 한 번에 4MB까지
const MAX_PHOTO = 1536 * 1024;      // 사진 한 장 1.5MB까지
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Key', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS' };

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
      const stored = await this.load();
      const { put, del } = mergeInto(stored, body);
      const keys = Object.keys(put);
      for (let i = 0; i < keys.length; i += 100) {
        const part = {}; keys.slice(i, i + 100).forEach(k => part[k] = put[k]); await st.put(part);
      }
      for (let i = 0; i < del.length; i += 100) await st.delete(del.slice(i, i + 100));
      const photos = (await st.get('pidx')) || [];
      await st.put('meta:at', Date.now());
      return json({ ok: true, at: Date.now(), groups: [...stored.g.values()], entries: [...stored.e.values()], dels: stored.dels, photos });
    }
    const m = u.pathname.match(/^\/api\/photo\/([^/]+)$/);
    if (m && PID_RE.test(m[1])) {
      if (req.method === 'PUT') {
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

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const key = (req.headers.get('X-Key') || '').toUpperCase();
    if (!KEY_RE.test(key)) return json({ ok: false, err: 'key' }, 401);
    const len = +(req.headers.get('Content-Length') || 0);
    if (len > MAX_JSON) return json({ ok: false, err: 'size' }, 413);
    const stub = env.BOOK.get(env.BOOK.idFromName(await sha(key)));
    try { return await stub.fetch(req) } catch (e) { return json({ ok: false, err: 'server' }, 500) }
  }
};

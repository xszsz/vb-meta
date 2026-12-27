// vb-meta 1.1.8 START
/**
 * vb-meta - Cloudflare Worker
 * ---------------------------
 * Returns the title and image of any public page, from Cloudflare.
 * Same contract as the Apps Script version, so the theme can use either:
 *
 *   GET  /?url=https://example.com
 *   GET  /?urls=https://a.com,https://b.com
 *   POST /   (JSON: {"urls":["..."],"max":4})
 *   GET  /health   or   GET /?ping=1
 *
 * One url:   {ok,title,image,site,source}
 * Many urls: {ok,results:[...],remaining:[...]}
 *
 * Phone-to-desktop sync (Workers KV binding named SYNC - optional):
 *
 *   POST  {action:"save",name:"...",data:{...}}  -> {ok,name,id,date,size}
 *   GET   ?action=list                            -> {ok,files:[...]}
 *   GET   ?action=restore&id=...                  -> {ok,data}
 *   GET   ?action=delete&id=...  or POST {action:"delete",id:"..."}
 *                                                 -> {ok,id}
 *
 * Setup: Workers & Pages -> Create Worker -> paste this file -> Deploy.
 * Sync needs one extra step: a KV namespace bound as SYNC.
 * Without that binding metadata works fully; sync returns a clear error.
 * No npm, no build. The free plan is enough.
 */

const VERSION = '1.1.8';

const UA = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
const MAX_CHARS = 300000;        // first part of the page only: head tags
const IMG_SCAN_LIMIT = 60;       // do not scan every image
const CACHE_SECONDS = 21600;     // 6 hours
const BATCH_DEFAULT = 8;
const BATCH_MAX = 12;
const CONCURRENCY = 6;           // Cloudflare: max 6 open connections
const FETCH_TIMEOUT_MS = 6000;
const BATCH_BUDGET_MS = 20000;   // hand back what we have, do not fail
const PER_IP_PER_MIN = 600;
const DAILY_CAP = 20000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

// Challenge pages. The Arabic phrases are written as \u escapes so that
// the whole file stays plain ASCII for a phone editor.
const CHALLENGE = new RegExp([
  'just a moment', 'attention required', 'access denied', 'are you a robot',
  'checking your browser', 'enable javascript and cookies',
  '\u062a\u0645 \u0631\u0641\u0636 \u0627\u0644\u0648\u0635\u0648\u0644',
  '\u0627\u0644\u0648\u0635\u0648\u0644 \u0645\u0631\u0641\u0648\u0636',
  'cloudflare'
].join('|'), 'i');

/* ---------------- counters inside the isolate ---------------- */
const ipHits = new Map();
let dayKey = utcDay();
let dailyUsed = 0;
const stats = { requests: 0, fetches: 0, cacheHits: 0, blocked: 0, errors: 0 };

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function rollDay() {
  const d = utcDay();
  if (d !== dayKey) {
    dayKey = d; dailyUsed = 0; stats.fetches = 0; stats.cacheHits = 0;
    stats.blocked = 0;
  }
}

function allowIp(ip) {
  const now = Date.now();
  const rec = ipHits.get(ip);
  if (!rec || now - rec.start > 60000) {
    ipHits.set(ip, { start: now, n: 1 });
    if (ipHits.size > 5000) {
      for (const [k, v] of ipHits) { if (now - v.start > 120000) ipHits.delete(k); }
    }
    return true;
  }
  rec.n += 1;
  return rec.n <= PER_IP_PER_MIN;
}

/* ---------------- origin gate ---------------- */
const BLOG = '(com(\\.[a-z]{2})?|co\\.[a-z]{2}|[a-z]{2})';
const ALLOWED = [
  new RegExp('^(www\\.)?savedyoutube\\.blogspot\\.' + BLOG + '$', 'i'),
  new RegExp('^(www\\.)?showvideoyoutube\\.blogspot\\.' + BLOG + '$', 'i'),
  /^xszsz\.github\.io$/i
];
const ANON_PER_MIN = 60;
const anonHits = new Map();

function originHost(v) {
  if (!v || v === 'null') return '';
  try { return new URL(v).hostname.toLowerCase(); } catch (e) { return ''; }
}

function originGate(request) {
  const hosts = [];
  const o = originHost(request.headers.get('Origin'));
  const r = originHost(request.headers.get('Referer'));
  if (o) hosts.push(o);
  if (r && r !== o) hosts.push(r);
  if (!hosts.length) return 'anon';
  for (const h of hosts) {
    for (const re of ALLOWED) { if (re.test(h)) return 'ok'; }
  }
  return 'deny';
}

function allowAnon(ip) {
  const now = Date.now();
  const rec = anonHits.get(ip);
  if (!rec || now - rec.start > 60000) {
    anonHits.set(ip, { start: now, n: 1 });
    if (anonHits.size > 5000) {
      for (const [k, v] of anonHits) { if (now - v.start > 120000) anonHits.delete(k); }
    }
    return true;
  }
  rec.n += 1;
  return rec.n <= ANON_PER_MIN;
}

/* ---------------- responses ---------------- */
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Worker': 'vb-meta/' + VERSION,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      stats.errors += 1;
      const msg = 'internal error: ' + String(err).slice(0, 120);
      return json({ ok: false, error: msg }, 500);
    }
  },
};

async function handle(request, env, ctx) {
  rollDay();
  stats.requests += 1;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url = new URL(request.url);

  if (url.pathname === '/health' || url.searchParams.get('ping') === '1') {
    return json({
      ok: true,
      worker: 'vb-meta',
      version: VERSION,
      sync: !!(env && env.SYNC),
      today: {
        day: dayKey,
        requests: stats.requests,
        fetches: stats.fetches,
        cacheHits: stats.cacheHits,
        blocked: stats.blocked,
        dailyCap: DAILY_CAP
      },
      limits: {
        perIpPerMinute: PER_IP_PER_MIN,
        batchDefault: BATCH_DEFAULT,
        batchMax: BATCH_MAX,
        anonPerMinute: ANON_PER_MIN,
        cacheSeconds: CACHE_SECONDS
      }
    });
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!allowIp(ip)) {
    stats.blocked += 1;
    return json({ ok: false, error: 'too many requests, wait a minute' }, 429);
  }

  const gate = originGate(request);
  if (gate === 'deny') {
    stats.blocked += 1;
    return json({
      ok: false,
      code: 'ORIGIN',
      error: 'this worker serves only its owner pages'
    }, 403);
  }
  if (gate === 'anon' && !allowAnon(ip)) {
    stats.blocked += 1;
    return json({ ok: false, error: 'too many anonymous requests, wait a minute' }, 429);
  }

  const payload = await readPayload(request, url);
  const action = String(url.searchParams.get('action') || payload.action || '').toLowerCase();

  /* sync does not use the fetch budget, so it runs before the daily cap */
  if (action === 'save' || action === 'list' || action === 'restore'
    || action === 'delete') {
    return handleSync(action, request, url, payload, env);
  }

  if (dailyUsed >= DAILY_CAP) {
    stats.blocked += 1;
    const msg = 'this account reached its daily limit, try another one';
    return json({ ok: false, error: msg, cap: DAILY_CAP }, 429);
  }

  if (url.pathname === '/channel' || action === 'channel') {
    const q = url.searchParams.get('q') || url.searchParams.get('handle')
      || url.searchParams.get('id') || url.searchParams.get('url')
      || payload.q || payload.handle || payload.id || '';
    if (!q) return json({ ok: false, code: 'BAD_INPUT' }, 400);
    return json(await ytChannel(q, env));
  }

  if (url.pathname === '/yt' || url.searchParams.get('action') === 'yt') {
    const target = url.searchParams.get('url') || url.searchParams.get('v') || '';
    if (!target) return json({ ok: false, error: 'no video url' }, 400);
    return json(await ytInfo(target, ctx));
  }

  const urls = normalizeUrls(payload);
  if (!urls.length) {
    return json({ ok: false, error: 'no url' }, 400);
  }

  let max = Number(payload.max || payload.limit || BATCH_DEFAULT);
  if (!(max > 0)) max = BATCH_DEFAULT;
  if (max > BATCH_MAX) max = BATCH_MAX;

  const slice = urls.slice(0, max);
  const remaining = urls.slice(max);

  const deadline = Date.now() + BATCH_BUDGET_MS;
  const results = await runPool(slice, CONCURRENCY, (u) => getMeta(u, ctx), deadline);
  const done = [];
  const skipped = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r && !r.timeout) done.push(Object.assign({ url: slice[i] }, r));
    else skipped.push(slice[i]);
  }

  if (urls.length === 1) {
    const raw = results[0];
    const miss = raw && raw.timeout
      ? { ok: false, code: 'TIMEOUT', error: 'timeout' }
      : { ok: false, error: 'no result' };
    const one = done[0] || miss;
    one.url = urls[0];
    one.remaining = remaining;
    return json(one, 200);
  }

  const body = {
    ok: true,
    count: done.length,
    results: done,
    remaining: skipped.concat(remaining)
  };
  if (skipped.length) body.partial = true;
  return json(body);
}

async function readPayload(request, url) {
  const out = {};
  if (request.method === 'GET' || request.method === 'HEAD') {
    const u = url.searchParams.get('url');
    const us = url.searchParams.get('urls');
    if (u) out.url = u;
    if (us) out.urls = us.split(/[\s,]+/).filter(Boolean);
    const m = url.searchParams.get('max');
    if (m) out.max = m;
    const a = url.searchParams.get('action');
    if (a) out.action = a;
    const idq = url.searchParams.get('id');
    if (idq) out.id = idq;
    return out;
  }
  let raw = '';
  try { raw = await request.text(); } catch (e) { raw = ''; }
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) {
      out.urls = raw.split(/[\s,]+/).filter(Boolean);
    }
  }
  return out;
}

function normalizeUrls(payload) {
  const list = [];
  if (Array.isArray(payload.urls)) list.push(...payload.urls);
  else if (typeof payload.urls === 'string') list.push(...payload.urls.split(/[\s,]+/));
  if (payload.url) list.unshift(payload.url);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const u = String(item || '').trim();
    if (!u) continue;
    const k = u.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  return out;
}

async function runPool(items, limit, fn, deadline) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      if (deadline && Date.now() > deadline) return;
      out[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

/* ---------------- fetching and caching ---------------- */
const UA_DESK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const FALLBACK_SECONDS = 1800;   // weaker answers age out faster
const SOCIAL = new RegExp('^(www\\.)?(facebook\\.com|fb\\.com|m\\.facebook\\.com|'
  + 'x\\.com|twitter\\.com|instagram\\.com|tiktok\\.com|linkedin\\.com)$', 'i');

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

function favicon(host) {
  return 'https://www.google.com/s2/favicons?domain=' + encodeURIComponent(host)
    + '&sz=128';
}

function browserHeaders() {
  return {
    'User-Agent': UA_DESK,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ar,en;q=0.8',
    'Upgrade-Insecure-Requests': '1',
  };
}

async function tryPage(url, headers) {
  try {
    const r = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers,
    });
    const html = await readCapped(r, MAX_CHARS).catch(function () { return ''; });
    return { code: r.status, html };
  } catch (e) { return null; }
}

async function jinaMeta(url) {
  try {
    const r = await fetch('https://r.jina.ai/' + url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'Accept': 'text/plain' },
    });
    if (!r.ok) return null;
    const txt = (await r.text()).slice(0, 200000);
    const t = /^Title:\s*(.+)$/m.exec(txt);
    const img = /!\[[^\]]*\]\((https?:\/\/[^)\s]+?\.(?:jpg|jpeg|png|webp|gif)[^)\s]*)\)/i.exec(txt)
      || /(https?:\/\/[^\s)"']+\.(?:jpg|jpeg|png|webp|gif))/i.exec(txt);
    const title = t ? t[1].trim().slice(0, 200) : '';
    const image = img ? img[1] : '';
    if (!title && !image) return null;
    return { ok: true, title, image, site: hostOf(url), source: 'jina' };
  } catch (e) { return null; }
}

function socialMeta(url) {
  const host = hostOf(url);
  if (!SOCIAL.test(host)) return null;
  let seg = '';
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean);
    seg = p.length ? decodeURIComponent(p[0]).replace(/^@/, '').slice(0, 40) : '';
  } catch (e) {}
  const name = host.split('.').slice(-2, -1)[0] || host;
  return { ok: true, title: seg ? name + ' / ' + seg : name,
    image: favicon(host), site: host, source: 'social', fallback: true };
}

const REFUSE = new RegExp('\\u062e\\u0637\\u0648\\u0629 \\u0625\\u0636\\u0627\\u0641\\u064a'
  + '\\u0629|\\u062a\\u062d\\u0642\\u0642|\\u062a\\u0645 \\u0631\\u0641\\u0636'
  + ' \\u0627\\u0644\\u0648\\u0635\\u0648\\u0644|\\u0627\\u0644\\u0648\\u0635'
  + '\\u0648\\u0644 \\u0645\\u0631\\u0641\\u0648\\u0636', 'i');

function slugTitle(url) {
  let path = '';
  try { path = new URL(url).pathname; } catch (e) { return ''; }
  const parts = path.split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    let seg = parts[i];
    try { seg = decodeURIComponent(seg); } catch (e) {}
    seg = seg.replace(/\.(html?|php|aspx?)$/i, '').replace(/[-_]+/g, ' ');
    seg = seg.replace(/\s+/g, ' ').replace(/\s+\d{3,}$/, '').trim();
    if (seg.length >= 12 && /[\p{L}]{4,}/u.test(seg)) return seg.slice(0, 160);
  }
  return '';
}

function slugMeta(url) {
  const host = hostOf(url);
  const t = slugTitle(url);
  return { ok: true, title: t || host, image: favicon(host), site: host,
    source: t ? 'slug' : 'fallback', fallback: true };
}

const JUNK = /^(error|forbidden|attention required|are you a robot|just a moment)/i;

function junkTitle(t) {
  const v = String(t || '').trim();
  return !v || v.length < 2 || JUNK.test(v) || CHALLENGE.test(v)
    || REFUSE.test(v);
}

async function ytMeta(url) {
  const host = hostOf(url);
  if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(host)) return null;
  const id = ytIdOf(url);
  if (!id) return null;
  try {
    const r = await fetch('https://www.youtube.com/oembed?url='
      + encodeURIComponent('https://www.youtube.com/watch?v=' + id) + '&format=json',
    { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { 'Accept': 'application/json' } });
    if (!r.ok) return null;
    const j = await r.json();
    return { ok: true, title: String(j.title || '').slice(0, 200),
      image: String(j.thumbnail_url || ''), site: 'youtube.com', source: 'oembed' };
  } catch (e) { return null; }
}

async function getMeta(url, ctx) {
  const clean = String(url || '').trim();
  if (!/^https?:\/\//i.test(clean)) return { ok: false, error: 'invalid url' };
  if (!urlAllowed(clean)) return { ok: false, error: 'url not allowed' };

  const cache = caches.default;
  const key = new Request('https://vb-meta.internal/cache?v=' + VERSION + '&u=' +
    encodeURIComponent(clean.toLowerCase()));

  try {
    const hit = await cache.match(key);
    if (hit) {
      const data = await hit.json();
      stats.cacheHits += 1;
      data.cached = true;
      return data;
    }
  } catch (e) {}

  if (dailyUsed >= DAILY_CAP) {
    const msg = 'this account reached its daily limit.';
    return { ok: false, error: msg, cap: DAILY_CAP };
  }
  dailyUsed += 1;
  stats.fetches += 1;

  let res;
  try {
    res = await fetch(clean, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en;q=0.8',
      },
    });
  } catch (err) {
    if (err && err.name === 'TimeoutError') {
      return { ok: false, code: 'TIMEOUT', timeout: true, error: 'timeout' };
    }
    const why = String(err);
    return { ok: false, error: 'fetch failed: ' + why.slice(0, 120) };
  }

  const code = res.status;
  let html = '';
  try {
    html = await readCapped(res, MAX_CHARS);
  } catch (e) {
    html = '';
  }

  const parsed = parseMeta(html, clean);
  parsed.code = code;
  if (code >= 400) { parsed.title = ''; parsed.image = ''; parsed.site = ''; }
  const social = socialMeta(clean);

  /* 1) retry once with browser-like headers */
  if (!social && (!parsed.title || !parsed.image)) {
    const r2 = await tryPage(clean, browserHeaders());
    if (r2) {
      const p2 = parseMeta(r2.html, clean);
      if ((p2.title && !parsed.title) || (p2.image && !parsed.image)) {
        parsed.title = parsed.title || p2.title;
        parsed.image = parsed.image || p2.image;
        parsed.site = parsed.site || p2.site;
        parsed.source = parsed.source || p2.source || 'browser';
        parsed.code = r2.code;
      }
    }
  }

  /* 2) youtube: oEmbed is small and always right */
  if (!social && /youtu/.test(clean)) {
    const y = await ytMeta(clean);
    if (y) {
      parsed.title = y.title;
      parsed.image = parsed.image || y.image;
      parsed.site = y.site;
      parsed.source = y.source;
    }
  }

  /* 3) text-extraction proxy */
  if (!social && (!parsed.title || !parsed.image)) {
    const j = await jinaMeta(clean);
    if (j && !junkTitle(j.title)) {
      parsed.title = junkTitle(parsed.title) ? j.title : parsed.title;
      parsed.image = parsed.image || j.image;
      parsed.site = parsed.site || j.site;
      parsed.source = parsed.source || j.source;
    }
  }

  /* 4) social sites, then 5) bare host: favicon and host name */
  if (social) { parsed.title = social.title; }
  if (!parsed.title || !parsed.image) {
    const f = social || slugMeta(clean);
    parsed.title = junkTitle(parsed.title) ? f.title : parsed.title;
    parsed.image = parsed.image || f.image;
    parsed.site = parsed.site || f.site;
    parsed.source = parsed.source || f.source;
    parsed.fallback = true;
  }

  if (parsed.image === clean) parsed.image = '';
  if (junkTitle(parsed.title)) {
    const f = social || slugMeta(clean);
    parsed.title = f.title;
    parsed.image = parsed.image || f.image;
    parsed.source = parsed.source || f.source;
    parsed.fallback = true;
  }
  parsed.ok = true;
  parsed.site = parsed.site || hostOf(clean);

  try {
    const body = JSON.stringify(parsed);
    const ttl = parsed.fallback ? FALLBACK_SECONDS : CACHE_SECONDS;
    const stored = new Response(body, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=' + ttl,
      },
    });
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, stored));
    else await cache.put(key, stored);
  } catch (e) {}

  return parsed;
}

async function readCapped(res, limit) {
  const type = (res.headers.get('content-type') || '').toLowerCase();
  const okType = /text\/html|application\/xhtml|application\/json|text\/plain/;
  if (type && !okType.test(type) && !/application\/xml|text\/xml/.test(type)) {
    return '';
  }
  if (!res.body) return (await res.text()).slice(0, limit);
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let out = '';
  let bytes = 0;
  while (bytes < limit * 2) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    out += decoder.decode(value, { stream: true });
    if (out.length >= limit) break;
  }
  try { await reader.cancel(); } catch (e) {}
  out += decoder.decode();
  return out.slice(0, limit);
}

/* ---------------- guards ---------------- */
function urlAllowed(u) {
  const m = String(u).match(/^https?:\/\/([^/?#]+)/i);
  if (!m) return false;
  let host = m[1].toLowerCase();
  if (host.indexOf('@') !== -1) return false;
  host = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || /\.local$/.test(host)
    || /\.internal$/.test(host)) return false;
  if (host.indexOf(':') !== -1) return false;
  const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ip) {
    const a = +ip[1], b = +ip[2];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
    return true;
  }
  return host.indexOf('.') !== -1;
}


/* ---------------- youtube video info ---------------- */
function ytIdOf(u) {
  const ytSrc = '(?:youtube\\.com\\/(?:watch\\?(?:.*&)?v=|embed\\/shorts\\/'
    + '|live\\/|v\\/)|youtu\\.be\\/)([A-Za-z0-9_-]{6,})';
  const m = String(u || '').match(new RegExp(ytSrc));
  return m ? m[1] : '';
}

const YT_CLIENT = '2.20241201.01.00';
const YT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const YT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

async function ytPlayerJson(id) {
  const body = JSON.stringify({
    context: { client: { clientName: 'WEB', clientVersion: YT_CLIENT, hl: 'ar', gl: 'MA' } },
    videoId: id,
  });
  const r = await fetch('https://www.youtube.com/youtubei/v1/player?key=' + YT_KEY +
    '&prettyPrint=false', {
    method: 'POST',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', 'User-Agent': YT_UA },
    body,
  });
  if (!r.ok) return null;
  const j = await r.json().catch(function () { return null; });
  if (!j) return null;
  return { vd: j.videoDetails || null,
    play: (j.playabilityStatus && j.playabilityStatus.status) || '' };
}

async function ytPageText(id) {
  const head = { 'User-Agent': YT_UA, 'Accept-Language': 'ar,en;q=0.8',
    'x-youtube-client-name': '1', 'x-youtube-client-version': YT_CLIENT,
    'Cookie': 'CONSENT=YES+1; SOCS=CAI' };
  const r = await fetch('https://www.youtube.com/watch?v=' + id + '&pbj=1&hl=ar', {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: head,
  });
  if (r.ok) {
    const raw = await readCapped(r, 250000);
    if (/"lengthSeconds":"\d+"/.test(raw)) return raw;
  }
  const r2 = await fetch('https://www.youtube.com/watch?v=' + id + '&hl=ar', {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: head,
  });
  if (!r2.ok) return '';
  return await readCapped(r2, 1200000);
}

const YT_API = 'https://www.youtube.com/youtubei/v1/';
const CH_TTL = 2592000;   // 30 days: avatars rarely change
const CH_CTX = { client: { clientName: 'MWEB', clientVersion: '2.20241201.01.00',
  hl: 'en', gl: 'US' } };

function chInput(v) {
  let s = String(v || '').trim();
  s = s.replace(/^https?:\/\/[^/]+\//i, '');
  s = s.replace(/^(channel|c|user)\//i, '');
  s = s.replace(/^@/, '');
  s = s.replace(/[/?#].*$/, '').trim();
  return /^[A-Za-z0-9._-]{2,80}$/.test(s) ? s : '';
}

async function ytPost(path, body, cap) {
  try {
    const r = await fetch(YT_API + path + '?key=' + YT_KEY + '&prettyPrint=false', {
      method: 'POST',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA_DESK },
      body: JSON.stringify(body),
    });
    if (!r.ok) return { s: r.status, t: '' };
    return { s: r.status, t: await readCapped(r, cap || 200000) };
  } catch (e) { return null; }
}

function chMeta(page) {
  let at = page.lastIndexOf('"channelMetadataRenderer"');
  while (at >= 0) {
    const seg = page.slice(at, at + 9000).replace(/\\\//g, '/');
    const ext = (/"externalId":"(UC[A-Za-z0-9_-]{22})"/.exec(seg) || [])[1] || '';
    if (ext) return { seg, ext };
    at = page.lastIndexOf('"channelMetadataRenderer"', at - 1);
  }
  return null;
}

async function ytChannel(raw, env) {
  const input = chInput(raw);
  if (!input) return { ok: false, code: 'BAD_INPUT' };
  const kv = env && env.SYNC && typeof env.SYNC.get === 'function' ? env.SYNC : null;
  const key = 'ch:' + input.toLowerCase();
  if (kv) {
    try {
      const hit = await kv.get(key, 'json');
      if (hit && hit.ok) { hit.cached = true; return hit; }
    } catch (e) {}
  }
  let id = /^UC[A-Za-z0-9_-]{22}$/.test(input) ? input : '';
  if (!id) {
    const rv = await ytPost('navigation/resolve_url', {
      context: CH_CTX, url: 'https://www.youtube.com/@' + input });
    if (!rv) return { ok: false, code: 'BLOCKED' };
    const m = /"browseId":"(UC[A-Za-z0-9_-]{22})"/.exec(rv.t);
    if (!m) {
      const nf = rv.s === 200 || rv.s === 404;
      return { ok: false, code: nf ? 'NOT_FOUND' : 'BLOCKED',
        handle: '@' + input, status: rv.s };
    }
    id = m[1];
  }
  const page = await ytPost('browse', { context: CH_CTX, browseId: id }, 900000);
  if (!page) return { ok: false, code: 'BLOCKED', id };
  if (page.s !== 200) return { ok: false, code: 'BLOCKED', id, status: page.s };
  const found = chMeta(page.t);
  if (!found) return { ok: false, code: 'NOT_FOUND', id };
  const seg = found.seg;
  const pick = (re) => { const m = re.exec(seg); return m ? m[1] : ''; };
  const name = pick(/"title":"([^"]{1,120})"/);
  const van = pick(/"vanityChannelUrl":"([^"]{1,160})"/);
  const ext = found.ext || id;
  const avatar = pick(/"avatar":\{"thumbnails":\[\{"url":"([^"]+)"/);
  const handle = van ? van.replace(/^https?:\/\/[^/]+\//, '') : '@' + input;
  const out = { ok: true, id: ext, name, handle, avatar, cached: false };
  if (!avatar) { out.ok = false; out.code = 'NO_AVATAR'; }
  if (kv) {
    try {
      await kv.put(key, JSON.stringify(out), { expirationTtl: CH_TTL });
      await kv.put('ch:' + ext.toLowerCase(), JSON.stringify(out),
        { expirationTtl: CH_TTL });
    } catch (e) {}
  }
  return out;
}

async function ytInfo(input, ctx) {
  const id = ytIdOf(input);
  if (!id) return { ok: false, error: 'not a youtube url' };

  const cache = caches.default;
  const key = new Request('https://vb-meta.internal/yt?v=' + VERSION + '&u=' + id);
  try {
    const hit = await cache.match(key);
    if (hit) { const d = await hit.json(); d.cached = true; return d; }
  } catch (e) {}

  const out = { ok: false, id, title: '', channel: '', thumbnail: '',
    duration: 0, views: 0, description: '', partial: true, src: '', gate: '' };

  // oEmbed: title, channel, thumbnail. Reliable, needs no key.
  try {
    const oe = 'https://www.youtube.com/oembed?url='
      + encodeURIComponent('https://www.youtube.com/watch?v=' + id)
      + '&format=json';
    const r = await fetch(oe, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'Accept': 'application/json' },
    });
    if (r.ok) {
      const j = await r.json();
      out.title = String(j.title || '');
      out.channel = String(j.author_name || '');
      out.thumbnail = String(j.thumbnail_url || 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg');
      out.ok = !!out.title;
    }
  } catch (e) {}

  // duration, views, description: player JSON first (small), then the page.
  try {
    const pj = await ytPlayerJson(id);
    const vd = pj && pj.vd;
    if (pj && pj.play && pj.play !== 'OK') out.gate = pj.play;
    if (vd) {
      if (vd.lengthSeconds) out.duration = Number(vd.lengthSeconds) || 0;
      if (vd.viewCount) out.views = Number(vd.viewCount) || 0;
      if (vd.shortDescription) out.description = String(vd.shortDescription).slice(0, 1200);
      if (!out.title && vd.title) out.title = String(vd.title);
      if (!out.channel && vd.author) out.channel = String(vd.author);
      if (out.duration) { out.partial = false; out.src = 'player'; }
    }
  } catch (e) {}

  if (!out.duration) {
    try {
      const raw = await ytPageText(id);
      if (raw) {
        const dur = /"lengthSeconds":"(\d+)"/.exec(raw);
        const views = /"viewCount":"(\d+)"/.exec(raw);
        const desc = /"shortDescription":"((?:[^"\\]|\\.){0,4000})"/.exec(raw);
        if (dur) { out.duration = Number(dur[1]) || 0; out.partial = false; out.src = 'page'; }
        if (views) out.views = Number(views[1]) || 0;
        if (desc && !out.description) {
          try { out.description = JSON.parse('"' + desc[1] + '"').slice(0, 1200); }
          catch (e) { out.description = desc[1].slice(0, 1200); }
        }
        out.ok = out.ok || !!(out.title || out.duration);
      }
    } catch (e) {}
  }

  if (!out.title && !out.thumbnail) {
    out.thumbnail = 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
  }

  if (out.ok) {
    try {
      const stored = new Response(JSON.stringify(out), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=' + CACHE_SECONDS
        }
      });
      if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, stored));
    } catch (e) {}
  }
  return out;
}

/* ---------------- extraction ---------------- */
function parseMeta(html, baseUrl) {
  const out = { ok: false, title: '', image: '', site: '', source: '' };
  if (!html) return out;

  const head = html.slice(0, Math.min(html.length, 160000));
  const metas = metaMap(head);
  const nodes = ldNodes(jsonLdAll(html));

  let title = firstOf([
    metas['og:title'],
    metas['twitter:title'],
    ldTitle(nodes),
    pageTitle(head)
  ]);

  let img = '';
  let imgSource = '';
  const candidates = [
    ['og:image', metas['og:image']],
    ['og:image:secure_url', metas['og:image:secure_url']],
    ['twitter:image', metas['twitter:image']],
    ['twitter:image:src', metas['twitter:image:src']],
    ['json-ld', ldImage(nodes)],
    ['image_src', imageSrcLink(head)],
    ['img', firstBigImg(html)]
  ];
  for (const [src, value] of candidates) {
    const v = resolveUrl(value, baseUrl);
    if (v && !/^data:/i.test(v)) { img = v; imgSource = src; break; }
  }

  const site = firstOf([
    metas['og:site_name'],
    (metas['twitter:site'] || '').replace(/^@/, ''),
    hostLabel(baseUrl)
  ]);

  title = cleanText(title);
  const siteText = cleanText(site);
  title = stripSiteSuffix(title, siteText, hostLabel(baseUrl));
  if (title.length > 200) title = title.slice(0, 200).trim();

  out.title = title;
  out.image = img;
  out.site = siteText;
  out.source = imgSource;
  return out;
}

function metaMap(html) {
  const map = {};
  const re = /<meta\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const key = attrOf(tag, 'property') || attrOf(tag, 'name') || attrOf(tag, 'itemprop');
    const val = attrOf(tag, 'content');
    if (!key || !val) continue;
    const k = key.toLowerCase().replace(/\s+/g, '');
    if (!map[k]) map[k] = val;
  }
  return map;
}

function attrOf(tag, name) {
  const re = new RegExp('\\b' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const m = re.exec(tag);
  if (!m) return '';
  if (m[2] !== undefined) return m[2];
  if (m[3] !== undefined) return m[3];
  return m[4] || '';
}

function jsonLdAll(html) {
  const out = [];
  const ldSrc = '<script\\b[^>]*type\\s*=\\s*["\']?application\\/ld\\+json["\']?'
    + '[^>]*>([\\s\\S]*?)<\\/script>';
  const re = new RegExp(ldSrc, 'gi');
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch (e) {
      try {
        out.push(JSON.parse('[' + raw.replace(/}\s*{/g, '},{') + ']'));
      } catch (e2) {}
    }
    if (out.length >= 12) break;
  }
  return out;
}

function ldNodes(list) {
  const nodes = [];
  (function walk(x, depth) {
    if (!x || depth > 6) return;
    if (Array.isArray(x)) { for (const item of x) walk(item, depth + 1); return; }
    if (typeof x !== 'object') return;
    nodes.push(x);
    if (x['@graph']) walk(x['@graph'], depth + 1);
    if (x.mainEntity) walk(x.mainEntity, depth + 1);
    if (x.itemListElement) walk(x.itemListElement, depth + 1);
  })(list, 0);
  return nodes;
}

function ldTypes(n) {
  const t = n['@type'];
  if (!t) return [];
  if (typeof t === 'string') return [t.toLowerCase()];
  return t.map((x) => String(x).toLowerCase());
}

function ldTitle(nodes) {
  const want = ['article', 'newsarticle', 'blogposting', 'videoobject',
    'webpage', 'reportagenewsarticle'];
  for (const w of want) {
    for (const n of nodes) {
      if (ldTypes(n).indexOf(w) !== -1) {
        const v = n.headline || n.name;
        if (v) return v;
      }
    }
  }
  for (const n of nodes) if (n.headline) return n.headline;
  return '';
}

function ldImage(nodes) {
  const want = ['article', 'newsarticle', 'blogposting', 'videoobject', 'webpage'];
  for (const w of want) {
    for (const n of nodes) {
      if (ldTypes(n).indexOf(w) === -1) continue;
      const v = imageFrom(n.image || n.thumbnailUrl);
      if (v) return v;
    }
  }
  for (const n of nodes) {
    const v = imageFrom(n.image || n.thumbnailUrl);
    if (v) return v;
  }
  return '';
}

function imageFrom(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    for (const item of v) { const x = imageFrom(item); if (x) return x; }
    return '';
  }
  if (typeof v === 'object') return v.url || v.contentUrl || v['@id'] || '';
  return '';
}

function imageSrcLink(html) {
  const re = /<link\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const rel = (attrOf(m[0], 'rel') || '').toLowerCase();
    if (rel === 'image_src') {
      const href = attrOf(m[0], 'href');
      if (href) return href;
    }
  }
  return '';
}

function pageTitle(html) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1] : '';
}

function firstBigImg(html) {
  const re = /<img\b[^>]*>/gi;
  let m;
  let fallback = '';
  let seen = 0;
  while ((m = re.exec(html)) && seen < IMG_SCAN_LIMIT) {
    seen += 1;
    const tag = m[0];
    const src = attrOf(tag, 'src') || attrOf(tag, 'data-src')
      || attrOf(tag, 'data-original') || srcFromSet(attrOf(tag, 'srcset'));
    if (!src || /^data:/i.test(src) || /\.svg(\?|$)/i.test(src)) continue;
    if (/sprite|pixel|blank|1x1|avatar|icon|logo/i.test(src)) continue;
    const w = parseInt(attrOf(tag, 'width'), 10) || 0;
    const h = parseInt(attrOf(tag, 'height'), 10) || 0;
    if (w >= 300 || h >= 200) return src;
    if (!fallback) fallback = src;
  }
  return fallback;
}

function srcFromSet(set) {
  if (!set) return '';
  let best = '';
  let bestW = -1;
  for (const part of String(set).split(',')) {
    const bits = part.trim().split(/\s+/);
    const url = bits[0] || '';
    const w = parseInt((bits[1] || '').replace(/[^\d]/g, ''), 10) || 0;
    if (url && w >= bestW) { best = url; bestW = w; }
  }
  return best;
}

function firstOf(list) {
  for (const v of list) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v !== 'string') return v;
  }
  return '';
}

function cleanText(s) {
  if (!s) return '';
  return decodeEntities(String(s))
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(s) {
  if (!s) return '';
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => codePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&hellip;/g, '\u2026')
    .replace(/&mdash;/g, '\u2014')
    .replace(/&ndash;/g, '\u2013')
    .replace(/&amp;/g, '&');
}

function codePoint(n) {
  try { return String.fromCodePoint(n); } catch (e) { return ''; }
}

function resolveUrl(u, base) {
  u = String(u || '').trim().replace(/&amp;/g, '&');
  if (!u || /^data:/i.test(u) || /^javascript:/i.test(u)) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (/^\/\//.test(u)) return (/^https:/i.test(base) ? 'https:' : 'http:') + u;

  const m = String(base).match(/^(https?:\/\/[^/?#]+)([^?#]*)/i);
  const origin = m ? m[1] : '';
  const path = m ? m[2] : '/';
  if (!origin) return '';
  if (u.charAt(0) === '/') return origin + u;
  if (u.charAt(0) === '?') return origin + path + u;
  if (u.charAt(0) === '#') return '';

  const dir = path.replace(/[^/]*$/, '');
  const stack = [];
  for (const p of (dir + u).split('/')) {
    if (p === '..') { if (stack.length) stack.pop(); }
    else if (p !== '.' && p !== '') stack.push(p);
  }
  return origin + '/' + stack.join('/');
}

function hostLabel(u) {
  const m = String(u).match(/^https?:\/\/([^/?#:]+)/i);
  if (!m) return '';
  return m[1].toLowerCase().replace(/^www\./, '');
}

function stripSiteSuffix(title, site, host) {
  const t = String(title || '').trim();
  if (!t) return '';
  const cands = [];
  if (site) cands.push(site);
  if (host) {
    cands.push(host);
    const label = host.split('.')[0];
    if (label && label.length > 2) cands.push(label);
  }
  for (const raw of cands) {
    const s = String(raw).replace(/^www\./i, '').trim();
    if (!s || s.length < 2) continue;
    const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sepSrc = '\\s*[|\\-\u2013\u2014:\u2022\u00b7\u00bb\u00ab]\\s*';
  const re = new RegExp(sepSrc + esc + '\\s*$', 'i');
    if (re.test(t)) {
      const cut = t.replace(re, '').trim();
      if (cut.length >= 8) return cut;
    }
  }
  return t;
}


/* =====================================================================
   Sync between phone and desktop - Workers KV, binding named SYNC.
   ---------------------------------------------------------------------
   save     POST  {action:"save",name:"...",data:{...}}  -> {ok,name,id,...}
   list     GET   ?action=list                            -> {ok,files:[...]}
   restore  GET   ?action=restore&id=...                  -> {ok,data}
   Without the binding all three return {ok:false,code:"NO_SYNC"}
   and metadata keeps working.
   ===================================================================== */

const SYNC_PREFIX = 'f:';
const SYNC_MAX_BYTES = 20 * 1024 * 1024;  // KV free plan allows 25 MiB
const SYNC_MAX_NAME = 160;
const SYNC_PAGE = 1000;
const SYNC_PAGES_MAX = 6;                 // at most 6000 files listed

function syncOff() {
  return json({
    ok: false,
    code: 'NO_SYNC',
    error: 'sync is off: no KV namespace is bound as SYNC. Add the binding'
      + ' in the worker settings and deploy again. Metadata still works.'
  }, 200);
}

function syncId(v) {
  return String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

function syncNewId() {
  try { return crypto.randomUUID().replace(/-/g, '').slice(0, 12); }
  catch (e) { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
}

async function handleSync(action, request, url, payload, env) {
  const kv = env ? env.SYNC : null;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
    return syncOff();
  }
  /* Optional lock: if you add a variable named SYNC_KEY in the worker
     settings, sync then needs ?key=... or the x-sync-key header.
     Without it the endpoint stays open. */
  const want = env.SYNC_KEY ? String(env.SYNC_KEY) : '';
  if (want) {
    const got = url.searchParams.get('key') || request.headers.get('x-sync-key') || '';
    if (got !== want) {
      return json({ ok: false, code: 'BAD_KEY', error: 'wrong sync key' }, 403);
    }
  }
  try {
    if (action === 'list') return await syncList(kv);
    if (action === 'restore') return await syncRestore(kv, url, payload);
    if (action === 'delete') return await syncDelete(kv, url, payload);
    return await syncSave(kv, payload);
  } catch (err) {
    stats.errors += 1;
    const msg = 'sync failed: ' + String(err).slice(0, 120);
    return json({ ok: false, code: 'SYNC_FAIL', error: msg }, 500);
  }
}

async function syncSave(kv, payload) {
  const name = String(payload.name || '').replace(/\s+/g, ' ').trim()
    .slice(0, SYNC_MAX_NAME) || 'copy';
  let data = payload.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (e) { /* keep it as a string */ }
  }
  if (data === undefined || data === null) {
    return json({ ok: false, code: 'EMPTY', error: 'no data in request' }, 400);
  }
  let dataJson;
  try { dataJson = JSON.stringify(data); }
  catch (e) {
    return json({ ok: false, code: 'BAD_DATA', error: 'data not storable' }, 400);
  }
  const size = new TextEncoder().encode(dataJson).length;
  if (size > SYNC_MAX_BYTES) {
    return json({ ok: false, code: 'TOO_BIG', error: 'file over 20 MB' }, 413);
  }
  const id = syncId(payload.id) || syncNewId();
  const date = new Date().toISOString();
  const rec = { id, name, date, size, data };
  try {
    await kv.put(SYNC_PREFIX + id, JSON.stringify(rec), { metadata: { name, date, size } });
  } catch (e) {
    const msg = 'storage write failed: ' + String(e).slice(0, 120);
    return json({ ok: false, code: 'PUT_FAIL', error: msg }, 500);
  }
  return json({ ok: true, name, id, date, size });
}

async function syncList(kv) {
  const files = [];
  let cursor;
  let pages = 0;
  do {
    const page = await kv.list({ prefix: SYNC_PREFIX, cursor, limit: SYNC_PAGE });
    for (const k of page.keys) {
      const m = k.metadata || {};
      files.push({
        id: k.name.slice(SYNC_PREFIX.length),
        name: m.name || '',
        date: m.date || '',
        size: m.size || 0
      });
    }
    cursor = page.list_complete ? null : page.cursor;
    pages += 1;
  } while (cursor && pages < SYNC_PAGES_MAX);
  files.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return json({ ok: true, count: files.length, files });
}

async function syncDelete(kv, url, payload) {
  if (typeof kv.delete !== 'function') return syncOff();
  const id = syncId(url.searchParams.get('id') || payload.id);
  if (!id) return json({ ok: false, code: 'NO_ID', error: 'no file id' }, 400);
  const raw = await kv.get(SYNC_PREFIX + id);
  if (!raw) {
    return json({ ok: false, code: 'NOT_FOUND', error: 'file not found' }, 404);
  }
  await kv.delete(SYNC_PREFIX + id);
  return json({ ok: true, id });
}

async function syncRestore(kv, url, payload) {
  const id = syncId(url.searchParams.get('id') || payload.id);
  if (!id) return json({ ok: false, code: 'NO_ID', error: 'no file id' }, 400);
  const raw = await kv.get(SYNC_PREFIX + id);
  if (!raw) {
    return json({ ok: false, code: 'NOT_FOUND', error: 'file not found' }, 404);
  }
  let rec;
  try { rec = JSON.parse(raw); }
  catch (e) {
    return json({ ok: false, code: 'CORRUPT', error: 'file unreadable' }, 500);
  }
  return json({ ok: true, id, name: rec.name || '', date: rec.date || '',
    size: rec.size || 0, data: rec.data });
}
// vb-meta 1.1.8 END

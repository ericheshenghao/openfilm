// @ts-check
/**
 * 汽水音乐来源（Qishui Music）— a chart source for the Studio's music drawer.
 *
 * Live data comes from a locally running copy of guowenye/qishui-api
 * (default http://127.0.0.1:3300). We ask it for recommended playlists, expand
 * the top ones into ranked tracks, and also use the real ranking embedded in a
 * song's share page (`chart_tracks`). Audio previews are resolved on demand
 * through the same service (`/download/url`) and streamed via the Studio's
 * same-origin proxy, so signed URLs never go stale in the UI. No credentials
 * are handled by OpenFilm.
 *
 * Configuration (environment, inherited by the Studio child process):
 *   OPENFILM_QISHUI_API          base of qishui-api, default http://127.0.0.1:3300
 *   OPENFILM_QISHUI_CHARTS_URL   optional full URL of a custom chart JSON endpoint
 *                                (overrides the qishui-api chart builder)
 *   OPENFILM_QISHUI_AUDIO_HOSTS  comma-separated audio CDN host suffixes allowed
 *                                by the preview proxy
 *   OPENFILM_QISHUI_DEBUG        log adapter failures
 *
 * When no service is reachable a bundled SAMPLE chart is returned, clearly
 * marked so the UI can explain how to enable live data.
 */
import { createHash } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const TIMEOUT = 15000;
const CHART_TIMEOUT = 20000;
const MAX_JSON = 8 << 20;
const MAX_AUDIO = 80 << 20;
const MAX_IMAGE = 4 << 20;
const CACHE_MS = 5 * 60 * 1000;

/** One cache for every project: a track or a cover is fetched once on this machine. */
const CACHE_ROOT = join(homedir(), '.openfilm', 'qishui-cache');
const AUDIO_CACHE = join(CACHE_ROOT, 'audio');
const COVER_CACHE = join(CACHE_ROOT, 'covers');

const AUDIO_HOSTS = (process.env.OPENFILM_QISHUI_AUDIO_HOSTS ||
  'douyinvod.com,douyinpic.com,douyin.com,qishui.com,bytedance.com,bytedance.net,byted.org,snssdk.com,bytecdn.cn,bytecdntp.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/** The reverse service base for charts and audio previews. */
export const qishuiApiBase = () => (process.env.OPENFILM_QISHUI_API || 'http://127.0.0.1:3300').replace(/\/+$/, '');
/** Whether the developer configured a live chart endpoint. */
export const qishuiConfigured = () => Boolean(process.env.OPENFILM_QISHUI_CHARTS_URL || process.env.OPENFILM_QISHUI_API);

/* ------------------------------------------------------------------ charts */

/** @typedef {{ id: string, rank: number, title: string, artist: string, album: string, durationMs: number | undefined, cover: string, audio: string }} Track */
/** @typedef {{ id: string, name: string, subtitle: string, tracks: Track[], hasMore?: boolean }} Chart */
/** @type {{ at: number, value: { source: 'live' | 'sample', charts: Chart[] } | null }} */
let cache = { at: 0, value: null };
/** Where each playlist chart stopped, so scrolling can ask qishui-api for the next page. */
const pageState = new Map();

/** Read a bounded JSON body (reverse services can be chatty). @param {any} res */
async function readJson(res) {
  /* Node's fetch Response is not async-iterable; its .body (a ReadableStream) is. */
  const reader = res.body?.getReader?.();
  if (!reader) return res.json();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    size += buf.length;
    if (size > MAX_JSON) throw new Error('charts payload too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Accept several shapes so custom chart endpoints plug in without work:
 *   A) { charts: [ { id, name, tracks:[ ... ] } ] }
 *   B) [ { name, tracks:[ ... ] } ]
 *   C) { playlists: [...] } / { data: { ... } }
 */
/** @param {any} json */
function normalize(json) {
  /** @type {any} */
  let root = json;
  if (root && typeof root === 'object' && !Array.isArray(root)) root = root.charts ?? root.playlists ?? root.data?.charts ?? root.data?.playlists ?? root.data ?? root;
  if (!Array.isArray(root)) root = root && typeof root === 'object' ? [root] : [];
  const charts = [];
  for (const raw of root) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? raw.title ?? raw.chart_name ?? raw.playlist_name ?? '');
    const rawTracks = raw.tracks ?? raw.songs ?? raw.list ?? raw.items ?? raw.musics ?? [];
    if (!name || !Array.isArray(rawTracks)) continue;
    const tracks = [];
    for (let i = 0; i < rawTracks.length; i++) {
      const r = rawTracks[i];
      if (!r || typeof r !== 'object') continue;
      const title = String(r.title ?? r.name ?? r.song ?? r.song_name ?? '');
      if (!title) continue;
      const artist = r.artist ?? r.author ?? r.singer ?? r.artists;
      tracks.push({
        id: String(r.id ?? r.track_id ?? r.trackId ?? r.song_id ?? ''),
        rank: Number(r.rank ?? r.position ?? i + 1),
        title,
        artist: Array.isArray(artist) ? artist.map((a) => a?.name ?? a).join(' / ') : String(artist ?? ''),
        album: String(r.album ?? r.album_name ?? ''),
        durationMs: Number(r.durationMs ?? r.duration ?? r.duration_ms ?? 0) || undefined,
        cover: String(r.cover ?? r.poster ?? r.cover_uri ?? r.pic ?? ''),
        audio: String(r.audio ?? r.audioUrl ?? r.url ?? r.play_url ?? ''),
      });
    }
    if (tracks.length) charts.push({
      id: String(raw.id ?? raw.chart_id ?? createHash('sha1').update(name).digest('hex').slice(0, 12)),
      name,
      subtitle: String(raw.subtitle ?? raw.description ?? ''),
      tracks,
    });
  }
  if (!charts.length) throw new Error('no charts in payload');
  return charts;
}

/* ------------------------------------------------------- qishui-api source */

/** GET a qishui-api route and unwrap its { code, data } envelope. */
/** @param {string} path @param {Record<string, string | number>} [params] */
async function apiGet(path, params = {}) {
  const url = new URL(path, `${qishuiApiBase()}/`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(CHART_TIMEOUT) });
  if (!res.ok) throw new Error(`qishui-api ${path} → ${res.status}`);
  const body = await readJson(res);
  if (body && typeof body === 'object' && 'code' in body && Number(body.code) !== 0) {
    throw new Error(`qishui-api ${path}: ${body.message || body.code}`);
  }
  return body?.data ?? body;
}

/** qishui-api's cover URLs can be a string, a plain array or { uri, urls }. */
/** @param {any} raw */
function coverOf(raw) {
  const album = raw?.album || {};
  const value = album.cover_url || album.url_cover || raw?.cover_url || raw?.cover || '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return String(value[0] || '');
  if (value && typeof value === 'object') return `${String(value.urls?.[0] || '')}${String(value.uri || value.url || '')}`;
  return '';
}

/**
 * qishui-api strips ByteDance's image template from cover URLs (`…/img/<uri>`),
 * which the CDN answers with HTTP 400. The share page uses `~c5_375x375.jpg`;
 * add it to bare luna/douyinpic paths, leaving already-templated URLs alone.
 */
/** @param {any} raw */
function coverUrl(raw) {
  const value = coverOf(raw);
  if (!/^https?:\/\//i.test(value)) return '';
  try {
    const url = new URL(value);
    if (/douyinpic\.com$/i.test(url.hostname) && !url.pathname.includes('~')) {
      url.pathname += '~c5_375x375.jpg';
      return url.toString();
    }
  } catch { /* bad url: let the UI show its fallback */ }
  return value;
}

/** Convert a qishui-api normalized track into the drawer's track contract. */
/** @param {any} raw @param {number} rank @returns {Track | null} */
function apiTrack(raw, rank) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  const title = String(raw.name || raw.title || '');
  if (!id || !title) return null;
  const artist = Array.isArray(raw.artists)
    ? raw.artists.map((/** @type {any} */ a) => a?.name || a?.simple_display_name || '').filter(Boolean).join(' / ')
    : String(raw.artist || '');
  return {
    id,
    rank,
    title,
    artist,
    album: String(raw.album?.name || ''),
    durationMs: Number(raw.duration) || undefined,
    cover: coverUrl(raw),
    // Empty on purpose: /api/qishui/stream resolves a fresh signed URL by id.
    audio: '',
  };
}

/** @param {Track | null} value @returns {value is Track} */
const isTrack = (value) => Boolean(value);

/** @param {any} detail @param {number} [start] */
function playlistTracks(detail, start = 1) {
  return (Array.isArray(detail?.media_resources) ? detail.media_resources : [])
    .map((/** @type {any} */ item, /** @type {number} */ i) => apiTrack(item?.track, start + i))
    .filter(isTrack);
}

/** Build real charts from a locally running guowenye/qishui-api. @returns {Promise<Chart[]>} */
async function chartsFromApi() {
  const recommended = await apiGet('/recommend/playlist', { count: 8 });
  const playlists = Array.isArray(recommended?.playlists) ? recommended.playlists.slice(0, 4) : [];
  if (!playlists.length) throw new Error('qishui-api returned no playlists');
  pageState.clear();

  const details = await Promise.all(playlists.map(async (/** @type {any} */ playlist) => {
    try { return await apiGet('/playlist/detail', { playlist_id: playlist.id, count: 20 }); }
    catch (e) {
      if (process.env.OPENFILM_QISHUI_DEBUG) console.warn('[qishui] playlist detail failed:', playlist.id, String(e));
      return null;
    }
  }));

  /** @type {Chart[]} */
  const charts = [];

  // qishui's share page carries a genuine 15-song ranking (`chart_tracks`).
  const seedId = String(details.find((d) => d?.media_resources?.length)?.media_resources?.[0]?.track?.id || '');
  if (seedId) {
    try {
      const song = await apiGet('/song/detail', { track_id: seedId });
      const ranked = Array.isArray(song?.raw?.chart_tracks) ? song.raw.chart_tracks : [];
      const tracks = ranked.map((/** @type {any} */ item, /** @type {number} */ i) => apiTrack(item?.track, i + 1)).filter(isTrack);
      if (tracks.length) charts.push({ id: 'qishui-hot', name: '汽水热歌榜', subtitle: '汽水音乐真实榜单 · 实时数据', tracks });
    } catch (e) {
      if (process.env.OPENFILM_QISHUI_DEBUG) console.warn('[qishui] ranking lookup failed:', String(e));
    }
  }

  for (let i = 0; i < playlists.length; i++) {
    const detail = details[i];
    const playlist = playlists[i];
    if (!detail) continue;
    const tracks = playlistTracks(detail);
    if (!tracks.length) continue;
    const full = String(playlist.title || '汽水音乐歌单');
    const id = `qishui-list-${playlist.id || i}`;
    const cursor = String(detail.next_cursor || '');
    if (cursor && playlist.id) pageState.set(id, { playlistId: String(playlist.id), cursor, sessionId: String(detail.session_id || ''), count: tracks.length });
    charts.push({
      id,
      name: full.length > 14 ? `${full.slice(0, 14)}…` : full,
      subtitle: `${full.length > 14 ? full : '汽水音乐真实歌单'} · ${tracks.length} 首`,
      tracks,
      hasMore: Boolean(cursor && playlist.id),
    });
  }

  if (!charts.length) throw new Error('qishui-api returned no playable tracks');
  return charts;
}

/** Try the configured source; throws when it is absent or unusable. */
async function fetchCharts() {
  if (process.env.OPENFILM_QISHUI_CHARTS_URL) {
    const res = await fetch(process.env.OPENFILM_QISHUI_CHARTS_URL, { signal: AbortSignal.timeout(CHART_TIMEOUT) });
    if (!res.ok) throw new Error(`charts endpoint ${res.status}`);
    return normalize(await readJson(res));
  }
  return chartsFromApi();
}

/**
 * Bundled sample charts — clearly marked, so the UI is alive with an empty
 * machine. No audio: preview of a sample track explains that a service is needed.
 */
/** @returns {Chart[]} */
function sampleCharts() {
  /** @param {string} title @param {string} artist @param {string} album @param {number} seconds @returns {Track} */
  const track = (title, artist, album, seconds) => ({ id: '', rank: 0, title, artist, album, durationMs: seconds * 1000, cover: '', audio: '' });
  /** @type {Chart[]} */
  return [
    { id: 'sample-hot', name: '热歌榜', subtitle: '示例数据 · 配置本地服务后显示真实榜单', tracks: [
      track('起风了', '买辣椒也用券', '起风了', 325), track('晴天', '周杰伦', '叶惠美', 269),
      track('孤勇者', '陈奕迅', '孤勇者', 260), track('可能', '程响', '可能', 263),
      track('漠河舞厅', '柳爽', '1st.星球', 311), track('白月光与朱砂痣', '大籽', '白月光与朱砂痣', 225),
    ] },
    { id: 'sample-new', name: '新歌榜', subtitle: '示例数据 · 配置本地服务后显示真实榜单', tracks: [
      track('罗刹海市', '刀郎', '山歌寥哉', 370), track('花海', '周杰伦', '依然范特西', 240),
      track('向云端', '小霞 / 海洋Bo', '向云端', 273), track('如果可以', '韦礼安', '如果可以', 262),
    ] },
    { id: 'sample-west', name: '欧美榜', subtitle: '示例数据 · 配置本地服务后显示真实榜单', tracks: [
      track('Espresso', 'Sabrina Carpenter', 'Short n’ Sweet', 175), track('Birds of a Feather', 'Billie Eilish', 'HIT ME HARD AND SOFT', 210),
      track('Beautiful Things', 'Benson Boone', 'Fireworks & Rollerblades', 180),
    ] },
  ].map((c, ci) => ({ ...c, tracks: c.tracks.map((t, i) => ({ ...t, id: `sample:${ci}-${i}`, rank: i + 1 })) }));
}

/** GET /api/qishui/charts → { source, configured, charts }. Never throws. */
export async function qishuiCharts() {
  if (cache.value && Date.now() - cache.at < CACHE_MS) return { ...cache.value, cached: true };
  /** @type {Chart[]} */
  let charts;
  /** @type {'live' | 'sample'} */
  let source;
  try { charts = await fetchCharts(); source = 'live'; }
  catch (e) {
    if (process.env.OPENFILM_QISHUI_DEBUG) console.warn('[qishui] chart fetch failed:', String(e));
    charts = sampleCharts();
    source = 'sample';
  }
  cache.value = { source, charts };
  cache.at = Date.now();
  return { source, charts, configured: qishuiConfigured() || source === 'live' };
}

/**
 * Next page of a playlist chart, using the cursor qishui-api gave when the
 * chart was built. Ranks continue from where the first page stopped.
 * @param {string} chartId
 */
export async function qishuiMore(chartId) {
  const key = String(chartId || '');
  const state = pageState.get(key);
  if (!state) return { tracks: [], hasMore: false };
  const detail = await apiGet('/playlist/detail', {
    playlist_id: state.playlistId,
    cursor: state.cursor,
    count: 20,
    ...(state.sessionId ? { session_id: state.sessionId } : {}),
  });
  const tracks = playlistTracks(detail, state.count + 1);
  const next = String(detail.next_cursor || '');
  state.count += tracks.length;
  const hasMore = Boolean(next && next !== state.cursor && tracks.length);
  state.cursor = next;
  if (state.sessionId && detail.session_id) state.sessionId = String(detail.session_id);
  if (!hasMore) pageState.delete(key);
  return { tracks, hasMore };
}

/**
 * Real keyword search through qishui-api's `/search` (PC `/luna/pc/search/track`).
 * The endpoint returns raw result_groups: `data[].entity.track`. Cursor paging
 * is an opaque string the service hands back (`next_cursor`).
 * @param {string} keyword
 * @param {string} [cursor]
 */
export async function qishuiSearch(keyword, cursor = '') {
  const q = String(keyword ?? '').trim();
  if (!q) return { tracks: [], hasMore: false, cursor: '' };
  const data = await apiGet('/search', { q, cursor: String(cursor ?? '') });
  const groups = Array.isArray(data?.result_groups) ? data.result_groups : [];
  /** @type {Track[]} */
  const tracks = [];
  const seen = new Set();
  let next = '';
  let hasMore = false;
  for (const group of groups) {
    const rows = Array.isArray(group?.data) ? group.data : [];
    for (const row of rows) {
      const mapped = apiTrack(row?.entity?.track ?? row?.track ?? row?.entity, tracks.length + 1);
      if (!mapped || seen.has(mapped.id)) continue;
      seen.add(mapped.id);
      tracks.push(mapped);
    }
    // Prefer the `tracks` group's cursor; fall back to any group that reports one.
    const groupId = String(group?.id ?? '');
    const groupNext = String(group?.next_cursor ?? '');
    if (groupNext && (!next || groupId === 'tracks')) {
      next = groupNext;
      hasMore = Boolean(group?.has_more);
    }
  }
  return { tracks, hasMore: hasMore && Boolean(next), cursor: next };
}

/** The audio proxy's allow-list: qishui-api and its signed audio CDN hosts. @param {string} id */
export function qishuiAudioUrl(id) {
  if (!id) return null;
  if (/^https?:\/\//i.test(id)) return { direct: id };
  return { endpoint: `${qishuiApiBase()}/download/url?track_id=${encodeURIComponent(id)}` };
}

/** @param {string} hostname */
function audioHostAllowed(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === new URL(qishuiApiBase()).hostname.toLowerCase()) return true;
  return AUDIO_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/**
 * Proxy a preview stream from qishui-api (or its signed CDN URLs). The host
 * allow-list prevents a chart payload from turning the Studio into an open
 * proxy. Returns a Response-like { body, contentType } or throws.
 * @param {string} rawUrl
 */
export async function qishuiStream(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) throw new Error('invalid audio url');
  const target = new URL(rawUrl);
  if (!audioHostAllowed(target.hostname)) throw new Error('audio url outside the configured service');
  const res = await fetch(target, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`preview ${res.status}`);
  const contentType = res.headers.get('content-type') || 'audio/mpeg';
  return { body: res.body, contentType };
}

/**
 * Serve a cover through the Studio's own origin, cached on disk: the browser
 * cannot reach the CDN reliably, and a chart's covers are reused on every open.
 * @param {string} rawUrl
 */
export async function qishuiImage(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) throw new Error('invalid cover url');
  const target = new URL(rawUrl);
  if (!audioHostAllowed(target.hostname)) throw new Error('cover url outside the configured service');
  const ext = /\.png($|\?)/i.test(target.pathname) ? '.png' : '.jpg';
  const contentType = ext === '.png' ? 'image/png' : 'image/jpeg';
  const key = createHash('sha1').update(target.toString()).digest('hex').slice(0, 24);
  const file = join(COVER_CACHE, `${key}${ext}`);
  try {
    const body = await readFile(file);
    if (body.length > 100) return { body, contentType, cached: true };
  } catch { /* not cached yet */ }

  const res = await fetch(target, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`cover ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (!body.length || body.length > MAX_IMAGE) throw new Error('cover too large');
  await mkdir(COVER_CACHE, { recursive: true });
  await writeFile(file, body);
  return { body, contentType, cached: false };
}

/** A readable file name for an imported track; the id stays only in the shared cache. */
/** @param {string} title @param {string} id */
function assetName(title, id) {
  const clean = String(title || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return clean || id;
}

/**
 * Bring one Qishui track into a project as a real, editable audio file, named
 * after the song. The drawer names tracks `openfilm/qishui/<id>[-title].m4a`;
 * `/api/.../saved/take` calls this before the usual take, so "+" and a drag
 * both get a project file the timeline can cut. The download lives in a
 * machine-wide cache, so adding the same track elsewhere is a copy, not a new
 * download. Two different songs with the same title get " (2)", " (3)"…
 * @param {string} root project root
 * @param {string} id numeric qishui track id
 * @param {string} [title] song title
 */
export async function qishuiAsset(root, id, title = '') {
  if (!/^\d{1,30}$/.test(String(id))) throw new Error('invalid qishui track id');

  const cached = join(AUDIO_CACHE, `${id}.m4a`);
  let cachedSize = 0;
  try { cachedSize = (await stat(cached)).size; } catch { /* not cached yet */ }
  if (cachedSize < 1024) {
    await mkdir(AUDIO_CACHE, { recursive: true });
    const temporary = `${cached}.${process.pid}.part`;
    try {
      const info = await apiGet('/download/url', { track_id: id });
      const audio = String(info?.audio_url ?? '');
      if (!/^https?:\/\//i.test(audio)) throw new Error('no audio url for this track');
      const streamed = await qishuiStream(audio);
      await pipeline(Readable.fromWeb(/** @type {any} */ (streamed.body)), createWriteStream(temporary));
      cachedSize = (await stat(temporary)).size;
      if (cachedSize < 1024) throw new Error('empty audio');
      if (cachedSize > MAX_AUDIO) throw new Error('audio too large');
      await rename(temporary, cached);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  const base = assetName(title, id);
  for (let n = 1; n <= 99; n++) {
    /* Keep imported audio beside the project's other assets: no extra qishui/ folder. */
    const rel = `assets/${base}${n === 1 ? '' : ` (${n})`}.m4a`;
    const absolute = join(root, ...rel.split('/'));
    let size = 0;
    try { size = (await stat(absolute)).size; } catch { /* free name */ }
    if (!size) {
      await mkdir(dirname(absolute), { recursive: true });
      await copyFile(cached, absolute);
      return { path: rel };
    }
    if (size === cachedSize) return { path: rel };
  }
  throw new Error('too many tracks with the same name');
}

/* --------------------------------------------------------------- account */

/** Where the login is kept so it survives an app restart (browser never sees the sessionid). */
const SESSION_FILE = join(homedir(), '.openfilm', 'qishui-session.json');
/** How long a verified session is trusted before re-checking with /auth/me. */
const SESSION_VERIFY_MS = 10 * 60 * 1000;
/** @type {number} last time /auth/me confirmed the current session */
let sessionVerifiedAt = 0;
/**
 * Login state: the person signs in with a QR scan once and is only asked again when
 * the session actually expires or they sign out. Kept on disk across restarts.
 * @type {{ sessionid: string, nickname: string, avatar: string, at: number } | null}
 */
let session = null;

/** Load a saved session at startup. A bad/missing file simply means signed out. */
function loadSession() {
  try {
    const saved = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
    if (saved && typeof saved.sessionid === 'string' && /^[A-Za-z0-9_\-\.]{8,200}$/.test(saved.sessionid)) {
      return { sessionid: saved.sessionid, nickname: String(saved.nickname ?? ''), avatar: String(saved.avatar ?? ''), at: Number(saved.at) || Date.now() };
    }
  } catch { /* absent or unreadable: signed out */ }
  return null;
}
session = loadSession();
/** Saved sessions start unverified: account() checks them with /auth/me once. */
if (session) sessionVerifiedAt = 0;

/** Persist the current session (or remove the file when signed out). */
async function saveSession() {
  try {
    await mkdir(dirname(SESSION_FILE), { recursive: true });
    if (session) await writeFile(SESSION_FILE, JSON.stringify(session), 'utf8');
    else await rm(SESSION_FILE, { force: true });
  } catch { /* disk write failing must not break login */ }
}

/**
 * Decide whether an error from a session call means the session is really gone.
 * Only clear the saved login on explicit auth failures, never on a network hiccup
 * or a missing qishui-api, so a transient outage doesn't force a re-scan.
 * @param {unknown} err
 */
function isSessionExpired(err) {
  const msg = String((err && typeof err === 'object' && 'message' in err ? err.message : err) ?? '');
  /* apiPost/apiGet throw `qishui-api <path> → <status>` or `...: <code/message>`. */
  if (/qishui-api\s+.*?\b(401|403)\b/.test(msg)) return true;
  if (/未登录|登录失效|登录已过期|session.*(invalid|expired)|token.*(invalid|expired)|invalid.*(session|token)/i.test(msg)) return true;
  return false;
}

/** Mark the session expired and drop it from disk. */
function expireSession() {
  session = null;
  sessionVerifiedAt = 0;
  void saveSession();
}

/**
 * Whether an /auth/me reply carries a real account. On an expired session
 * qishui-api still answers HTTP 200 / code 0, but with an empty profile and
 * upstream `status_code: 1000016` ("登录状态已失效，请重新登录"), so the check
 * has to look at the profile itself rather than at HTTP/business codes.
 * @param {any} me
 */
function authMeHasAccount(me) {
  const p = me?.profile ?? {};
  return Boolean(p.id || p.nickname || p.douyin_id);
}

/**
 * Whether an API reply carries the upstream "login expired" signal. Unlike a
 * thrown error, the qishui endpoints answer HTTP 200 / code 0 with an empty
 * payload and `upstream.status_code: 1000016` ("登录状态已失效") when the
 * session has been invalidated server-side. Any session-using call can hit
 * this, so detect it centrally rather than trusting the empty result.
 * @param {any} data
 */
function isExpiredEnvelope(data) {
  const up = data?.upstream ?? data?.data?.upstream;
  if (up && Number(up.status_code) === 1000016) return true;
  const msg = String(up?.status_info?.status_msg ?? '');
  return /登录.*失效|登录.*过期/.test(msg);
}
/** Tokens issued in this process, so /auth/status can't be probed with a foreign token. */
const issuedTokens = new Set();
/** Tokens already consumed by a successful poll. A duplicate poll (the UI can
    fire more than one, e.g. after "我已确认") must replay success instead of
    turning into "unknown login token" → 登录失败. */
const consumedTokens = new Set();
const CONSUMED_TOKEN_TTL_MS = 10 * 60 * 1000;

/** POST JSON to qishui-api and unwrap its { code, data } envelope. */
/** @param {string} path @param {Record<string, any>} body */
async function apiPost(path, body) {
  const res = await fetch(new URL(path, `${qishuiApiBase()}/`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CHART_TIMEOUT),
  });
  if (!res.ok) throw new Error(`qishui-api ${path} → ${res.status}`);
  const result = await readJson(res);
  if (result && typeof result === 'object' && 'code' in result && Number(result.code) !== 0) {
    throw new Error(String(result.message || `qishui-api ${path}: ${result.code}`));
  }
  return result?.data ?? result;
}

/** Start a QR login: a PNG data URL the UI can drop straight into an <img>. */
export async function qishuiLoginQrcode() {
  const data = await apiGet('/auth/qrcode');
  const token = String(data?.token ?? '');
  if (!token) throw new Error('qishui-api returned no login token');
  /* Drop old consumed tokens so the replay set can't grow without bound. */
  if (consumedTokens.size > 64) {
    for (const old of consumedTokens) consumedTokens.delete(old);
  }
  issuedTokens.add(token);
  return {
    token,
    qrcode: String(data?.qrcode ?? ''),
    expiresAt: Number(data?.expire_time ?? 0) || 0,
  };
}

/**
 * Poll a QR login. Status is `new` (waiting), `scanned`, or a confirmed state
 * carrying a session id; on confirm we keep the session server-side and read
 * the account name once for the button.
 */
/** @param {string} token */
export async function qishuiLoginStatus(token) {
  const key = String(token);
  /* A token we already confirmed: replay success rather than erroring. The UI
     polls on a timer and can have two requests in flight; the second one used
     to get "unknown login token" → 400 → the dialog showed 登录失败 even though
     the account was signed in. */
  if (consumedTokens.has(key)) return { status: 'confirmed', errorCode: 0, loggedIn: true };
  if (!issuedTokens.has(key)) throw new Error('unknown login token');
  const data = await apiPost('/auth/qrcode/status', { token: String(key) });
  const payload = data?.data ?? data;
  /* Preserve the real status (can be empty on a rate-limit reply) and the
     upstream error code so the UI can slow down instead of hammering. */
  const status = String(payload?.status ?? data?.status ?? '');
  const errorCode = Number(payload?.error_code ?? data?.error_code ?? 0);
  /* qishui-api normalizes the session into auth.sessionid, but accept other
     common spots so a small upstream shape change doesn't lose the login. */
  const sessionid = String(
    data?.auth?.sessionid ?? data?.sessionid ?? data?.session_id ??
    payload?.sessionid ?? payload?.auth?.sessionid ?? ''
  );
  if (process.env.OPENFILM_QISHUI_DEBUG) {
    console.log('[qishui] login status:', status || '(none)', 'error', errorCode, 'sessionid?', Boolean(sessionid));
  }
  if (sessionid) {
    issuedTokens.delete(key);
    consumedTokens.add(key);
    session = { sessionid, nickname: '', avatar: '', at: Date.now() };
    sessionVerifiedAt = Date.now(); /* /auth/qrcode/status just confirmed it */
    try {
      const me = await apiPost('/auth/me', { sessionid });
      session.nickname = String(me?.profile?.nickname ?? '');
    } catch { /* a session without a profile is still usable */ }
    void saveSession();
  }
  return { status, errorCode, loggedIn: Boolean(sessionid) };
}

/**
 * Log in with a session id the user obtained from a browser (a reliable
 * fallback when Douyin rate-limits the QR confirm call). We verify it against
 * /auth/me before accepting it, so a bad value never becomes a session.
 * @param {string} raw
 */
export async function qishuiLoginWithSession(raw) {
  const value = String(raw ?? '').trim().replace(/^sessionid=/i, '').split(';')[0].trim();
  if (!/^[A-Za-z0-9_\-\.]{8,200}$/.test(value)) throw new Error('sessionid 格式不正确');
  const me = await apiPost('/auth/me', { sessionid: value });
  session = { sessionid: value, nickname: String(me?.profile?.nickname ?? ''), avatar: '', at: Date.now() };
  sessionVerifiedAt = Date.now();
  void saveSession();
  return { nickname: session.nickname, avatar: session.avatar };
}

/**
 * Current account (no secrets) or null when not logged in. A session restored
 * from disk is checked once with /auth/me before it is trusted; the result is
 * cached for SESSION_VERIFY_MS. Auth failures drop the login; network/API-down
 * errors keep it, so a temporarily offline qishui-api can't force a re-scan.
 */
export async function qishuiAccount() {
  if (!session) return null;
  if (Date.now() - sessionVerifiedAt > SESSION_VERIFY_MS) {
    try {
      const me = await apiPost('/auth/me', { sessionid: session.sessionid });
      if (!authMeHasAccount(me)) { expireSession(); return null; }
      sessionVerifiedAt = Date.now();
      const nickname = String(me?.profile?.nickname ?? '');
      if (nickname) { session.nickname = nickname; void saveSession(); }
    } catch (err) {
      if (isSessionExpired(err)) { expireSession(); return null; }
      /* transient: keep the session, but retry the check next time */
      sessionVerifiedAt = 0;
    }
  }
  return session ? { nickname: session.nickname, avatar: session.avatar } : null;
}

/**
 * Add/remove a track from the account's「我喜欢的音乐」through qishui-api.
 * @param {string} id
 * @param {boolean} collect true = collect, false = uncollect
 */
export async function qishuiCollect(id, collect = true) {
  if (!session) throw new Error('请先登录汽水音乐');
  const trackId = String(id ?? '').trim();
  if (!/^\d{1,30}$/.test(trackId)) throw new Error('无效的歌曲 ID');
  const path = collect ? '/collection/media' : '/collection/media/delete';
  try {
    await apiPost(path, { sessionid: session.sessionid, track_id: trackId });
  } catch (err) {
    if (isSessionExpired(err)) expireSession();
    throw err;
  }
  return { id: trackId, collect: Boolean(collect) };
}

/** Forget the login, on disk too. */
export function qishuiLogout() {
  expireSession();
  issuedTokens.clear();
  consumedTokens.clear();
}

/**
 * The account's collected tracks, mapped to the drawer's track contract.
 *
 * 汽水把这两个列表做成账号下的两个特殊歌单（`/me/playlists`）：
 *   type=1 / 「我喜欢的音乐」 → `kind=liked`
 *   type=4 / 「抖音收藏的音乐」 → `kind=douyin`
 * 再用 `/playlist/detail` 翻页取曲目。`/me/collection/mixed` 只回空的 status_info
 * 信封（需 bdticket 会话加签），不能用来读列表。
 *
 * @param {string} [cursor]
 * @param {string} [kind]
 */
/** @param {any[]} playlists @param {boolean} douyin */
function favoritePlaylist(playlists, douyin) {
  const wanted = douyin ? ['抖音收藏的音乐', '抖音收藏'] : ['我喜欢的音乐', '我喜欢的'];
  const byType = douyin ? [4] : [1];
  let found = playlists.find((p) => wanted.includes(String(p?.title ?? p?.name ?? '')));
  if (!found) found = playlists.find((p) => byType.includes(Number(p?.type)));
  return found || null;
}
export async function qishuiFavorites(cursor = '', kind = 'liked') {
  if (!session) return { tracks: [], hasMore: false, cursor: '', expired: true };
  const douyin = String(kind) === 'douyin';
  const data = await apiPost('/me/playlists', { sessionid: session.sessionid });
  /* The upstream can answer 200/code 0 with an empty playlist list and
     upstream.status_code 1000016 ("登录状态已失效") instead of throwing. Clear
     the saved login and tell the UI, so it prompts a re-scan rather than
     showing an empty "我喜欢的" list while the account button still says signed in. */
  if (isExpiredEnvelope(data)) { expireSession(); return { tracks: [], hasMore: false, cursor: '', expired: true }; }
  const playlists = Array.isArray(data?.playlists) ? data.playlists : [];
  const list = favoritePlaylist(playlists, douyin);
  if (!list?.id) return { tracks: [], hasMore: false, cursor: '' };

  /* A collection playlist is short (tens of tracks). Fetch every page here and
     return the whole list at once: the drawer only scroll-loads when the list
     overflows, so handing it one tiny page (抖音收藏 used to return just 7
     tracks) left it stuck with no way to load the rest. */
  /** @type {Track[]} */
  const tracks = [];
  const seen = new Set();
  let pageCursor = '';
  for (let page = 0; page < 10; page++) {
    const detail = await apiGet('/playlist/detail', {
      playlist_id: String(list.id),
      count: 100,
      ...(pageCursor ? { cursor: pageCursor } : {}),
    });
    if (isExpiredEnvelope(detail)) { expireSession(); return { tracks: [], hasMore: false, cursor: '', expired: true }; }
    let added = 0;
    for (const track of playlistTracks(detail, tracks.length + 1)) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      tracks.push({ ...track, rank: tracks.length + 1 });
      added++;
    }
    const next = String(detail.next_cursor || '');
    if (!next || next === pageCursor || added === 0) break;
    pageCursor = next;
  }
  return { tracks, hasMore: false, cursor: '' };
}

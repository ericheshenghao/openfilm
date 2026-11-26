// @ts-check
/**
 * 汽水音乐来源（Qishui Music）— a chart source for the Studio's music drawer.
 *
 * 汽水音乐 has no official public API. This adapter reads charts from a LOCAL
 * reverse-engineered service the developer runs themselves (e.g. qishui-api on
 * 127.0.0.1:3300), so no credentials are ever handled by OpenFilm. When no
 * service is configured or reachable, a bundled SAMPLE chart is returned so the
 * feature is visible and clickable; every response says which it is (`live` /
 * `sample`).
 *
 * Configuration (environment, inherited by the Studio child process):
 *   OPENFILM_QISHUI_CHARTS_URL  full URL of a JSON endpoint returning a chart
 *                               payload in the shape documented in normalize().
 *   OPENFILM_QISHUI_API         base of a qishui-api-like service, default
 *                               http://127.0.0.1:3300. Used for preview audio.
 *
 * Nothing here downloads, decrypts or stores copyrighted audio. Preview URLs
 * are returned as-is from the configured service and streamed through a same-
 * origin proxy only while the user plays them.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const TIMEOUT = 8000;
const MAX_JSON = 4 << 20;
const CACHE_MS = 5 * 60 * 1000;

/** The reverse service base for audio previews. */
export const qishuiApiBase = () => (process.env.OPENFILM_QISHUI_API || 'http://127.0.0.1:3300').replace(/\/+$/, '');
/** Whether the developer configured a live chart endpoint. */
export const qishuiConfigured = () => Boolean(process.env.OPENFILM_QISHUI_CHARTS_URL || process.env.OPENFILM_QISHUI_API);

/* ------------------------------------------------------------------ charts */

/** @typedef {{ id: string, rank: number, title: string, artist: string, album: string, durationMs: number | undefined, cover: string, audio: string }} Track */
/** @typedef {{ id: string, name: string, subtitle: string, tracks: Track[] }} Chart */
/** @type {{ at: number, value: { source: 'live' | 'sample', charts: Chart[] } | null }} */
let cache = { at: 0, value: null };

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
 * Accept several shapes so different local services plug in without work:
 *   A) { charts: [ { id, name, tracks:[ { title, artist, ... } ] } ] }
 *   B) [ { name, tracks:[ ... ] } ]                       (a bare array of charts)
 *   C) { playlists: [...] } / { data: { ... } }            (qishui-api style wrappers)
 * Returns { charts:[{ id,name,subtitle,tracks:[{id,rank,title,artist,album,durationMs,cover,audio}] }] }.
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

/** Try the configured chart endpoint; throws when it is absent or unusable. */
async function fetchCharts() {
  const url = process.env.OPENFILM_QISHUI_CHARTS_URL;
  if (!url) throw new Error('OPENFILM_QISHUI_CHARTS_URL not set');
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`charts endpoint ${res.status}`);
  return normalize(await readJson(res));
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

/** GET /api/qishui/charts → { source, charts }. Never throws to the caller. */
export async function qishuiCharts() {
  if (cache.value && Date.now() - cache.at < CACHE_MS) return { ...cache.value, cached: true };
  /** @type {Chart[]} */
  let charts;
  /** @type {'live' | 'sample'} */
  let source;
  try { charts = await fetchCharts(); source = 'live'; }
  catch (e) { if (process.env.OPENFILM_QISHUI_DEBUG) console.warn('[qishui] chart fetch failed:', String(e)); charts = sampleCharts(); source = 'sample'; }
  cache.value = { source, charts };
  cache.at = Date.now();
  return { source, charts, configured: qishuiConfigured() };
}

/** The audio proxy's allow-list: only the configured reverse service. @param {string} id */
export function qishuiAudioUrl(id) {
  if (!id) return null;
  // A live chart may carry a direct URL; otherwise ask the service for it.
  if (/^https?:\/\//i.test(id)) return { direct: id };
  return { endpoint: `${qishuiApiBase()}/download/url?track_id=${encodeURIComponent(id)}` };
}

/**
 * Proxy a preview stream from an allowed origin. To keep the Studio a closed
 * system we only permit the configured local reverse service, never arbitrary
 * hosts from the internet (a chart payload could otherwise turn this into an
 * open proxy). Returns a Response-like { body, contentType } or throws.
 * @param {string} rawUrl
 */
export async function qishuiStream(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) throw new Error('invalid audio url');
  const target = new URL(rawUrl);
  const base = new URL(qishuiApiBase());
  // Same host as the configured service (a local reverse-engineered API).
  if (target.host !== base.host) throw new Error('audio url outside the configured service');
  const res = await fetch(target, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`preview ${res.status}`);
  const contentType = res.headers.get('content-type') || 'audio/mpeg';
  return { body: res.body, contentType };
}

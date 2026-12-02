/**
 * 汽水音乐 — a chart source in the music drawer.
 *
 * Data comes from the Studio's own /api/qishui/charts, which reads a locally-run
 * reverse-engineered service (developer configured) or falls back to bundled
 * sample charts. Preview audio is streamed through /api/qishui/stream. This
 * component never talks to 汽水直接 and handles no credentials.
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, ExternalLink, LoaderCircle, Music2, Pause, Play, Plus, RefreshCw, Search, Star, UserRound, X } from 'lucide-react';
import { useT } from '@/i18n';
import { ConfirmDialog } from '../ConfirmDialog';
import { clearResourceDrag, dragPicture, setResourceDragData } from '@/lib/resource-drag';
import type { WorkspaceResource } from '@/lib/workspace-resources';
import { ADD_COLOR, FOOT_ROOM, ROUND } from './AudioList';

type Track = { id: string; rank: number; title: string; artist: string; album: string; durationMs?: number; cover: string; audio: string };
type Chart = { id: string; name: string; subtitle: string; tracks: Track[]; hasMore?: boolean };
type Payload = { source: 'live' | 'sample'; configured: boolean; charts: Chart[] };

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const lengthOf = (ms?: number) => ms ? clock(Math.round(ms / 1000)) : '';

/** Truncated text that scrolls on hover only when it actually overflows. */
function MarqueeText({ text, className }: { text: string; className?: string }) {
  const ref = React.useRef<HTMLSpanElement | null>(null);
  const innerRef = React.useRef<HTMLSpanElement | null>(null);
  const anim = React.useRef<Animation | null>(null);
  const start = () => {
    const el = ref.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    const overflow = el.scrollWidth - el.clientWidth;
    if (overflow <= 2) return;
    anim.current?.cancel();
    /* Web Animations API avoids CSS var-in-keyframes parsing quirks; the shift
       and duration are concrete numbers, so the browser always animates. */
    const duration = Math.max(4000, overflow * 55);
    anim.current = inner.animate([
      { transform: 'translateX(0)' },
      { transform: 'translateX(0)', offset: 0.12 },
      { transform: `translateX(${-overflow}px)`, offset: 0.62 },
      { transform: `translateX(${-overflow}px)`, offset: 0.74 },
      { transform: 'translateX(0)' },
    ], { duration, iterations: Infinity, easing: 'ease-in-out' });
  };
  const stop = () => { anim.current?.cancel(); anim.current = null; };
  React.useEffect(() => () => { anim.current?.cancel(); anim.current = null; }, []);
  return (
    <span ref={ref} onMouseEnter={start} onMouseLeave={stop} title={text}
      className={`block truncate ${className ?? ''}`}>
      <span ref={innerRef} className="inline-block">{text}</span>
    </span>
  );
}

export function QishuiPane({ tab = 'liked', onAdd, requireLogin = false, loginSignal = 0 }: {
  tab?: 'liked' | 'douyin'; onAdd?: (file: WorkspaceResource) => void;
  /** true when the pane is a collected-songs sub-list, which needs an account */
  requireLogin?: boolean;
  /** bumped by the parent each time such a sub-list is opened; triggers the scan prompt when signed out */
  loginSignal?: number;
}) {
  const t = useT();
  /* Ids in the account's remote「我喜欢的音乐」playlist; the star reflects this. */
  const [likedIds, setLikedIds] = React.useState<Set<string>>(new Set());
  const [starBusy, setStarBusy] = React.useState<string | null>(null);
  const [data, setData] = React.useState<Payload | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [chartId, setChartId] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState('');
  /* Remote keyword search (real API, not a filter over the loaded charts). */
  const [searchTracks, setSearchTracks] = React.useState<Track[] | null>(null);
  const [searchHasMore, setSearchHasMore] = React.useState(false);
  const [searchCursor, setSearchCursor] = React.useState('');
  const [searchLoading, setSearchLoading] = React.useState(false);
  const [playing, setPlaying] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState<string | null>(null);
  const [extra, setExtra] = React.useState<Record<string, Track[]>>({});
  const [moreState, setMoreState] = React.useState<Record<string, boolean>>({});
  const [moreLoading, setMoreLoading] = React.useState(false);
  /* account + QR login */
  const [account, setAccount] = React.useState<{ nickname: string; avatar: string } | null>(null);
  /* Don't sign out on a stray click of the account button. */
  const [logoutOpen, setLogoutOpen] = React.useState(false);
  /* distinguishes "still checking the saved session" from "checked, nobody is signed in" */
  const [accountChecked, setAccountChecked] = React.useState(false);
  const [loginOpen, setLoginOpen] = React.useState(false);
  const [qr, setQr] = React.useState<{ token: string; qrcode: string; expiresAt: number } | null>(null);
  const [loginState, setLoginState] = React.useState<'waiting' | 'scanned' | 'done' | 'expired' | 'failed'>('waiting');
  const [rateLimited, setRateLimited] = React.useState(false);
  const [myFavorites, setMyFavorites] = React.useState<{ tab: 'liked' | 'douyin'; tracks: Track[]; hasMore: boolean; cursor: string } | null>(null);
  const [favLoading, setFavLoading] = React.useState(false);
  const audio = React.useRef<HTMLAudioElement | null>(null);
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const moreBusy = React.useRef(false);
  const searchBusy = React.useRef(false);
  const searchSeq = React.useRef(0);

  const FAVORITES = '@favorites';

  const load = React.useCallback(() => {
    setError(null);
    fetch('/api/qishui/charts', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then((d: Payload) => {
        setData(d);
        setExtra({});
        const flags: Record<string, boolean> = {};
        for (const c of d.charts) flags[c.id] = c.hasMore === true;
        setMoreState(flags);
        setChartId((cur) => d.charts.some((c) => c.id === cur) ? cur : d.charts[0]?.id ?? null);
      })
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);
  React.useEffect(() => {
    load();
    void fetch('/api/qishui/account', { cache: 'no-store' })
      .then((r) => r.ok ? r.json() : null)
      .then((d) => { if (d?.account) setAccount(d.account); })
      .catch(() => {})
      .finally(() => setAccountChecked(true));
    return () => { audio.current?.pause(); audio.current = null; };
  }, [load]);

  /* Which tracks are starred comes from the account's remote「我喜欢的音乐」playlist. */
  const loadLikedIds = React.useCallback(async () => {
    try {
      const res = await fetch('/api/qishui/favorites?kind=liked', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json() as { tracks: Track[]; expired?: boolean };
      if (body.expired) { setAccount(null); setLikedIds(new Set()); return; }
      setLikedIds(new Set((body.tracks ?? []).map((track) => track.id)));
    } catch { setLikedIds(new Set()); }
  }, []);
  React.useEffect(() => {
    if (account) void loadLikedIds();
    else setLikedIds(new Set());
  }, [account, loadLikedIds]);

  /* QR login: fetch a fresh code, then poll /login/status until confirmed/expired. */
  const startLogin = React.useCallback(async () => {
    setLoginState('waiting'); setQr(null); setRateLimited(false); setLoginOpen(true);
    try {
      const res = await fetch('/api/qishui/login/qrcode', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json() as { token: string; qrcode: string; expiresAt: number };
      if (!body.qrcode) throw new Error('no qrcode');
      setQr(body);
    } catch {
      setLoginState('failed');
    }
  }, []);

  /* Load the signed-in account's collected tracks for the active sub-list. */
  const loadFavorites = React.useCallback(async (cursor = '') => {
    setFavLoading(true);
    try {
      const res = await fetch(`/api/qishui/favorites?kind=${tab}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json() as { tracks: Track[]; hasMore: boolean; cursor: string; expired?: boolean };
      /* The saved session expired server-side (the account button can still show
         the old nickname from cache). Drop the stale login and ask for a re-scan
         instead of showing an empty list that looks like "no favorites". */
      if (body.expired) {
        setAccount(null); setMyFavorites(null); setLikedIds(new Set());
        setChartId((cur) => cur === FAVORITES ? null : cur);
        void startLogin();
        return;
      }
      setMyFavorites((prev) => ({
        tab,
        tracks: cursor && prev?.tab === tab ? [...prev.tracks, ...(body.tracks ?? [])] : (body.tracks ?? []),
        hasMore: Boolean(body.hasMore), cursor: String(body.cursor ?? ''),
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setMyFavorites({ tab, tracks: [], hasMore: false, cursor: '' });
    } finally { setFavLoading(false); }
  }, [tab, startLogin]);

  /* Switching sub-lists resets the collected view and loads the matching kind. */
  React.useEffect(() => {
    setMyFavorites(null);
    if (account) { setQuery(''); setChartId(FAVORITES); void loadFavorites(); }
    else setChartId((cur) => cur === FAVORITES ? null : cur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  /* Opening a collected-songs sub-list while signed out shows the scan dialog immediately.
     Gate on the finished account check so an already-signed-in person is never prompted,
     and mark each signal as handled so cancelling doesn't re-open the dialog on re-render. */
  const handledLoginSignal = React.useRef(0);
  React.useEffect(() => {
    if (!requireLogin || !accountChecked || loginSignal === handledLoginSignal.current) return;
    handledLoginSignal.current = loginSignal;
    setQuery('');
    if (account) { setChartId(FAVORITES); void loadFavorites(); }
    else void startLogin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requireLogin, accountChecked, loginSignal, account]);

  /* Search needs a signed-in account. Focus on the search box prompts the scan
     dialog and blurs so nothing can be typed. Also cover the case where focus
     landed before the account check finished (dialog opens once it completes). */
  const guardSearch = React.useCallback((el: HTMLInputElement | null) => {
    if (!accountChecked || account || !el) return false;
    el.blur();
    void startLogin();
    return true;
  }, [accountChecked, account, startLogin]);
  React.useEffect(() => {
    if (accountChecked && !account && document.activeElement === searchInputRef.current) {
      guardSearch(searchInputRef.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountChecked, account]);

  /* Poll only while a QR is shown. Do NOT depend on loginState: a state change
     would run the cleanup below and cancel the in-flight timer (including the
     one that closes the dialog after success). */
  React.useEffect(() => {
    if (!loginOpen || !qr) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    /* Douyin rate-limits check_qrconnect (error_code 7 "访问太频繁"). Poll
       slowly and back off further on a rate-limit reply — hammering it is what
       makes the confirm step never return a session. */
    /* Verify against the server's source of truth before showing "失败": a poll
       can fail (duplicate token, transient network) while the scan actually
       succeeded server-side. */
    const confirmAccount = async () => {
      try {
        const acc = await fetch('/api/qishui/account', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
        if (!acc?.account) return false;
        setAccount(acc.account);
        setLoginState('done');
        setMyFavorites(null);
        setChartId(FAVORITES);
        void loadFavorites();
        return true;
      } catch { return false; }
    };
    const poll = async (wait = 2500) => {
      /* Check expiry locally too — qishui-api may keep saying "new" for a dead token. */
      if (qr.expiresAt && Date.now() > qr.expiresAt * 1000) {
        if (live) setLoginState('expired');
        return;
      }
      try {
        const res = await fetch('/api/qishui/login/status', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: qr.token }),
        });
        if (!res.ok) {
          if (await confirmAccount()) return;
          throw new Error(String(res.status));
        }
        const body = await res.json() as { status: string; loggedIn: boolean; errorCode?: number };
        if (!live) return;
        setRateLimited(body.errorCode === 7);
        if (body.loggedIn || body.status === 'confirmed') {
          setLoginState('done');
          const acc = await fetch('/api/qishui/account', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
          if (acc?.account) setAccount(acc.account);
          setMyFavorites(null);
          setChartId(FAVORITES);
          void loadFavorites();
          return; // stop polling; a separate effect closes the dialog
        }
        if (body.status === 'scanned' || body.status === 'confirm' || body.status === 'confirmed') setLoginState('scanned');
        else if (body.status === 'expired' || body.status === 'timeout') { setLoginState('expired'); return; }
        const next = body.errorCode === 7 ? 8000 : body.status === 'scanned' ? 4000 : wait;
        timer = setTimeout(() => void poll(next), next);
      } catch {
        if (live && !(await confirmAccount())) setLoginState('failed');
      }
    };
    timer = setTimeout(() => void poll(), 3000);
    return () => { live = false; clearTimeout(timer); };
  }, [loginOpen, qr, loadFavorites]);

  /* Close the dialog shortly after a confirmed login, independent of polling. */
  React.useEffect(() => {
    if (loginState !== 'done') return;
    const timer = setTimeout(() => { setLoginOpen(false); setQr(null); }, 1000);
    return () => clearTimeout(timer);
  }, [loginState]);

  /* An expired code refreshes itself so a slow scan doesn't strand the user. */
  React.useEffect(() => {
    if (!loginOpen || loginState !== 'expired') return;
    const timer = setTimeout(() => { void startLogin(); }, 1200);
    return () => clearTimeout(timer);
  }, [loginOpen, loginState, startLogin]);

  const logout = React.useCallback(async () => {
    await fetch('/api/qishui/logout', { method: 'POST' }).catch(() => {});
    setAccount(null); setMyFavorites(null); setChartId((cur) => cur === FAVORITES ? null : cur);
  }, []);

  const stop = React.useCallback(() => {
    audio.current?.pause(); audio.current = null; setPlaying(null); setLoading(null);
  }, []);
  const isSample = data?.source === 'sample';
  /* A track is a virtual Saved asset: the server fetches its audio into the project when it is taken or dropped. */
  const savedPath = (track: Track) => `openfilm/qishui/${track.id}-${encodeURIComponent(track.title.trim().slice(0, 80))}.m4a`;
  const realTrack = (track: Track) => !isSample && /^\d{1,30}$/.test(track.id);
  const add = (track: Track) => {
    if (!realTrack(track) || !onAdd) { setError(t('qishui.noPreview')); return; }
    stop();
    onAdd({
      path: savedPath(track), name: track.title, dir: '', size: 0, kind: 'audio',
      mtimeMs: 0, durationMs: track.durationMs,
    } as WorkspaceResource);
  };
  /* Star = collect into the account's remote「我喜欢的音乐」. Signed-out clicks prompt login. */
  const toggleStar = React.useCallback(async (track: Track) => {
    if (!accountChecked || !account) { void startLogin(); return; }
    if (!/^\d{1,30}$/.test(track.id) || starBusy) return;
    const collect = !likedIds.has(track.id);
    setStarBusy(track.id);
    // Optimistic UI flip.
    setLikedIds((prev) => { const next = new Set(prev); if (collect) next.add(track.id); else next.delete(track.id); return next; });
    try {
      const res = await fetch('/api/qishui/collection', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: track.id, collect }),
      });
      if (!res.ok) throw new Error(String(res.status));
      // Keep the liked list in sync so entering「我喜欢的」shows the new song,
      // and so uncollecting removes it immediately.
      await loadLikedIds();
      if (chartId === FAVORITES && tab === 'liked') void loadFavorites();
    } catch (e) {
      setLikedIds((prev) => { const next = new Set(prev); if (collect) next.delete(track.id); else next.add(track.id); return next; });
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarBusy(null);
    }
  }, [accountChecked, account, likedIds, starBusy, startLogin, loadLikedIds, chartId, tab, loadFavorites]);

  const play = (track: Track) => {
    if (playing === track.id) { stop(); return; }
    stop();
    // 示例榜单没有真实音频，不给它发无谓的代理请求，直接说明如何开启试听。
    if (isSample || (!track.id && !track.audio)) { setError(t('qishui.noPreview')); return; }
    const src = track.audio
      ? `/api/qishui/stream?url=${encodeURIComponent(track.audio)}`
      : `/api/qishui/stream?url=${encodeURIComponent(track.id)}`;
    const el = new Audio(src);
    audio.current = el;
    setLoading(track.id);
    el.onplaying = () => { setPlaying(track.id); setLoading(null); };
    el.onended = () => stop();
    el.onerror = () => { setLoading(null); setPlaying(null); setError(t('qishui.previewFailed')); };
    el.play().catch(() => { setLoading(null); setError(t('qishui.previewFailed')); });
  };

  const allCharts = React.useMemo(() => {
    const charts = (data?.charts ?? []).map((c) => ({
      ...c, tracks: [...c.tracks, ...(extra[c.id] ?? [])],
    }));
    /* Keep the collected list mounted as the selected chart while it loads:
       otherwise switching sub-lists clears `myFavorites`, the FAVORITES chart
       disappears, and `chart` falls back to a regular chart for a frame — the
       default music list flashing before the collected one appears. */
    const mine = myFavorites?.tab === tab ? myFavorites : null;
    if (account && (requireLogin || mine)) {
      const listName = tab === 'douyin' ? t('qishui.douyin') : t('qishui.liked');
      charts.unshift({
        id: FAVORITES, name: listName,
        subtitle: `${listName} · ${(mine?.tracks ?? []).length} 首`,
        tracks: mine?.tracks ?? [], hasMore: Boolean(mine?.hasMore),
      });
    }
    return charts;
  }, [data, extra, account, myFavorites, tab, t, requireLogin]);
  const chart = allCharts.find((c) => c.id === chartId) ?? allCharts[0];
  const word = query.trim();
  /* Debounced real search against qishui-api. Out-of-order replies are dropped
     by a sequence number, so fast typing never shows a stale keyword's results. */
  React.useEffect(() => {
    const seq = ++searchSeq.current;
    searchBusy.current = false;
    if (!word) {
      setSearchTracks(null);
      setSearchHasMore(false);
      setSearchCursor('');
      setSearchLoading(false);
      return;
    }
    setSearchTracks(null);
    setSearchHasMore(false);
    setSearchCursor('');
    setSearchLoading(true);
    const timer = setTimeout(() => {
      fetch(`/api/qishui/search?q=${encodeURIComponent(word)}`, { cache: 'no-store' })
        .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
        .then((body: { tracks: Track[]; hasMore: boolean; cursor: string }) => {
          if (seq !== searchSeq.current) return;
          setSearchTracks(body.tracks ?? []);
          setSearchHasMore(Boolean(body.hasMore));
          setSearchCursor(String(body.cursor ?? ''));
          if (listRef.current) listRef.current.scrollTop = 0;
        })
        .catch(() => {
          if (seq !== searchSeq.current) return;
          setSearchTracks([]);
          setSearchHasMore(false);
        })
        .finally(() => { if (seq === searchSeq.current) setSearchLoading(false); });
    }, 300);
    return () => clearTimeout(timer);
  }, [word]);
  const shown = chart?.tracks ?? [];

  const loadMore = React.useCallback(async () => {
    /* Keyword search pages through the remote search endpoint. */
    if (word) {
      if (!searchHasMore || searchBusy.current || !searchTracks) return;
      searchBusy.current = true;
      setSearchLoading(true);
      try {
        const res = await fetch(`/api/qishui/search?q=${encodeURIComponent(word)}&cursor=${encodeURIComponent(searchCursor)}`, { cache: 'no-store' });
        if (!res.ok) throw new Error(String(res.status));
        const body = await res.json() as { tracks: Track[]; hasMore: boolean; cursor: string };
        const seen = new Set(searchTracks.map((track) => track.id));
        const fresh = (body.tracks ?? []).filter((track) => !seen.has(track.id));
        if (fresh.length) setSearchTracks((all) => [...(all ?? []), ...fresh]);
        setSearchHasMore(Boolean(body.hasMore));
        setSearchCursor(String(body.cursor ?? ''));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setSearchHasMore(false);
      } finally {
        searchBusy.current = false;
        setSearchLoading(false);
      }
      return;
    }
    const id = chart?.id;
    if (!id || moreBusy.current) return;
    /* Favorites page through the account's own collection stream. */
    if (id === FAVORITES) {
      if (!myFavorites?.hasMore) return;
      moreBusy.current = true;
      await loadFavorites(myFavorites.cursor);
      moreBusy.current = false;
      return;
    }
    if (!moreState[id]) return;
    moreBusy.current = true;
    setMoreLoading(true);
    try {
      const res = await fetch(`/api/qishui/more?chart=${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json() as { tracks: Track[]; hasMore: boolean };
      const seen = new Set((chart?.tracks ?? []).map((track) => track.id));
      const fresh = (body.tracks ?? []).filter((track) => !seen.has(track.id));
      if (fresh.length) setExtra((all) => ({ ...all, [id]: [...(all[id] ?? []), ...fresh] }));
      setMoreState((all) => ({ ...all, [id]: body.hasMore === true }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setMoreState((all) => ({ ...all, [id]: false }));
    } finally {
      moreBusy.current = false;
      setMoreLoading(false);
    }
  }, [chart?.id, chart?.tracks, word, searchHasMore, searchCursor, searchTracks, moreState, myFavorites, loadFavorites]);

  const trackRow = (track: Track) => {
    const active = playing === track.id;
    const canUse = realTrack(track);
    const starred = likedIds.has(track.id);
    return (
      <div key={track.id} onClick={() => play(track)}
        draggable={canUse}
        onDragStart={canUse ? (e) => {
          const path = savedPath(track);
          setResourceDragData(e.dataTransfer, {
            path, name: track.title, kind: 'audio',
            ...(track.durationMs ? { durationMs: track.durationMs } : {}), saved: path,
          });
          dragPicture(e);
          e.dataTransfer.effectAllowed = 'copyMove';
        } : undefined}
        onDragEnd={() => clearResourceDrag()}
        className={`group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 ${active ? 'bg-[var(--bg-field)]' : 'hover:bg-[var(--bg-field)]'}`}>
        <span className={`w-5 shrink-0 text-center text-[12px] tabular-nums ${track.rank <= 3 ? 'font-semibold text-[var(--accent)]' : 'text-[var(--text-faint)]'}`}>{track.rank}</span>
        <span className="relative grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-md bg-[var(--bg-raised)] text-[var(--text-faint)]">
          <Music2 size={15} className="absolute" />
          {track.cover ? <img src={`/api/qishui/image?url=${encodeURIComponent(track.cover)}`} alt=""
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
            className="relative h-full w-full object-cover" /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <MarqueeText text={track.title} className={`text-[12.5px] ${active ? 'text-[var(--accent)]' : 'text-[var(--text)]'}`} />
          <MarqueeText text={`${track.artist}${track.album ? ` · ${track.album}` : ''}`} className="text-[10.5px] text-[var(--text-faint)]" />
        </span>
        <span className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <span className="w-8 text-right text-[10.5px] tabular-nums text-[var(--text-faint)]">{lengthOf(track.durationMs)}</span>
          {canUse ? <>
            <button type="button" aria-label={t(starred ? 'assetDrawer.unstar' : 'assetDrawer.star')} aria-pressed={starred}
              disabled={starBusy === track.id}
              onClick={() => void toggleStar(track)}
              className={`grid ${ROUND} disabled:opacity-50 ${starred ? 'text-[#ffd35a]' : 'text-[var(--text-faint)] hover:text-[var(--text)]'}`}>
              <Star size={11} fill={starred ? 'currentColor' : 'none'} strokeWidth={starred ? 0 : 2.2} />
            </button>
            <button type="button" aria-label={t('assetDrawer.addPlayhead')} disabled={!onAdd}
              onClick={() => add(track)} className={`grid ${ROUND} ${ADD_COLOR} disabled:opacity-40`}>
              <Plus size={12} strokeWidth={2.6} />
            </button>
          </> : null}
          <button type="button" aria-label={t(active ? 'versions.pause' : 'versions.play')}
            onClick={() => play(track)}
            className={`grid h-6 w-6 shrink-0 place-items-center text-[var(--text-faint)] transition-opacity group-hover:text-[var(--text)] ${active || loading === track.id ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
            {loading === track.id ? <LoaderCircle size={14} className="animate-spin" /> : active ? <Pause size={14} /> : <Play size={14} />}
          </button>
        </span>
      </div>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-1">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text)]">
          <Music2 size={14} className="text-[var(--accent)]" />{t('qishui.title')}
        </span>
        <div className="flex items-center gap-1">
          <button type="button" aria-label={t('qishui.refresh')} onClick={load}
            className="grid h-6 w-6 place-items-center rounded-md text-[var(--text-faint)] hover:bg-[var(--bg-field)] hover:text-[var(--text)]">
            <RefreshCw size={13} />
          </button>
          <button type="button" data-qishui-login="" title={account ? t('qishui.logout') : t('qishui.login')}
            onClick={() => { if (account) setLogoutOpen(true); else void startLogin(); }}
            className={`flex h-6 max-w-[120px] items-center gap-1 rounded-md px-1.5 text-[11px] ${account ? 'bg-[var(--bg-field)] text-[var(--text)]' : 'text-[var(--text-faint)] hover:bg-[var(--bg-field)] hover:text-[var(--text)]'}`}>
            <UserRound size={12} />
            <span className="truncate">{account ? (account.nickname || t('qishui.logout')) : t('qishui.login')}</span>
          </button>
        </div>
      </div>

      <div className="px-3 pb-2">
        <label className="flex h-8 min-w-0 items-center gap-2 rounded-md bg-[var(--bg-field)] px-2.5 text-[var(--text-faint)] focus-within:ring-1 focus-within:ring-[var(--accent)]">
          <Search size={14} />
          <input ref={searchInputRef} value={query} readOnly={accountChecked && !account}
            onChange={(e) => setQuery(e.target.value)}
            onFocus={(e) => guardSearch(e.currentTarget)}
            onClick={(e) => guardSearch(e.currentTarget)}
            placeholder={accountChecked && !account ? t('qishui.login') : t('assetDrawer.search').replace('{what}', t('qishui.title'))}
            className="min-w-0 flex-1 cursor-text bg-transparent text-[12.5px] text-[var(--text)] outline-none placeholder:text-[var(--text-faint)]" />
          {query ? <button type="button" aria-label={t('media.clearSearch')} onClick={() => setQuery('')} className="grid h-5 w-5 place-items-center rounded-md hover:text-[var(--text)]"><X size={13} /></button> : null}
        </label>
      </div>

      {isSample ? (
        <div className="mx-3 mb-2 flex items-start gap-1.5 rounded-md bg-[var(--bg-field)] px-2 py-1.5 text-[11px] leading-4 text-[var(--text-faint)]">
          <AlertCircle size={13} className="mt-0.5 shrink-0" />
          <span>{t('qishui.sampleNote')} <span className="text-[var(--accent)]">{t('qishui.configure')}</span></span>
        </div>
      ) : null}
      {error ? <div className="mx-3 mb-2 text-[11px] text-[#e08a7a]">{error}</div> : null}

      {allCharts.length > 1 && !word ? (
        <div className="flex flex-wrap gap-1 px-3 pb-2">
          {allCharts.map((c) => (
            <button key={c.id} type="button" data-chart={c.id} onClick={() => { stop(); setChartId(c.id); if (listRef.current) listRef.current.scrollTop = 0; }}
              className={`rounded-full px-2.5 py-1 text-[11px] ${c.id === chart?.id ? 'bg-[var(--accent)] text-[var(--on-accent)]' : 'bg-[var(--bg-field)] text-[var(--text-faint)] hover:text-[var(--text)]'}`}>
              {c.name}
            </button>
          ))}
        </div>
      ) : null}

      <div ref={listRef} onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) void loadMore();
      }} className={`min-h-0 flex-1 overflow-y-auto px-1 ${FOOT_ROOM}`}>
        {!data && !error ? (
          <div className="grid place-items-center py-12 text-[var(--text-faint)]"><LoaderCircle size={18} className="animate-spin" /></div>
        ) : word ? (
          searchTracks === null && searchLoading ? (
            <div className="grid place-items-center py-12 text-[var(--text-faint)]"><LoaderCircle size={18} className="animate-spin" /></div>
          ) : (
            <>
              <div className="px-2 pb-1.5 text-[10.5px] text-[var(--text-faint)]">{word} · {searchTracks?.length ?? 0}</div>
              {searchTracks?.length ? searchTracks.map(trackRow)
                : <div className="py-10 text-center text-[12px] text-[var(--text-faint)]">{t('assetDrawer.nothing').replace('{q}', word)}</div>}
              {searchLoading && searchTracks?.length ? <div className="py-2 text-center text-[11px] text-[var(--text-faint)]"><LoaderCircle size={14} className="animate-spin" /></div> : null}
            </>
          )
        ) : chart?.id === FAVORITES && favLoading && myFavorites?.tab !== tab ? (
          <div className="grid place-items-center py-12 text-[var(--text-faint)]"><LoaderCircle size={18} className="animate-spin" /></div>
        ) : chart ? (
          <>
            {chart.subtitle ? <div className="px-2 pb-1.5 text-[10.5px] text-[var(--text-faint)]">{chart.subtitle.replace(/·\s*\d+\s*首\s*$/, `· ${chart.tracks.length} 首`)}</div> : null}
            {shown.length ? shown.map(trackRow)
              : <div className="py-10 text-center text-[12px] text-[var(--text-faint)]">{chart.id === FAVORITES ? t('qishui.favoritesEmpty') : t('qishui.empty')}</div>}
            {moreLoading || (chart.id === FAVORITES && favLoading && myFavorites?.tab === tab && myFavorites?.hasMore) ? <div className="py-2 text-center text-[11px] text-[var(--text-faint)]"><LoaderCircle size={14} className="animate-spin" /></div> : null}
          </>
        ) : <div className="py-10 text-center text-[12px] text-[var(--text-faint)]">{t('qishui.empty')}</div>}
      </div>

      {!data?.configured || isSample ? (
        <div className="border-t border-[var(--clip-stroke)] px-3 py-2">
          <a href="https://github.com/guowenye/qishui-api" target="_blank" rel="noreferrer"
            className="flex items-center gap-1 text-[10.5px] text-[var(--text-faint)] hover:text-[var(--accent)]">
            {t('qishui.howto')} <ExternalLink size={11} />
          </a>
        </div>
      ) : null}

      {loginOpen ? createPortal(
        <div className="fixed inset-0 z-[10100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          onClick={() => { if (loginState !== 'done') setLoginOpen(false); }}>
          <div role="dialog" aria-modal="true" aria-label={t('qishui.loginTitle')} data-qishui-login-dialog=""
            className="relative w-full max-w-[340px] rounded-xl border border-[var(--border)] bg-[var(--bg-panel)] p-5 text-center shadow-2xl"
            onClick={(e) => e.stopPropagation()}>
            <button type="button" aria-label={t('qishui.loginCancel')} onClick={() => setLoginOpen(false)}
              className="absolute right-3 top-3 grid h-7 w-7 place-items-center rounded-md text-[var(--text-faint)] hover:bg-[var(--bg-field)] hover:text-[var(--text)]">
              <X size={15} />
            </button>
            <div className="mb-1 text-[14px] font-semibold text-[var(--text)]">{t('qishui.loginTitle')}</div>
            <div className="mb-4 flex min-h-[40px] items-center justify-center">
              {loginState === 'done' ? (
                <span className="flex items-center gap-1.5 text-[12.5px] text-[var(--accent)]"><Check size={15} />{t('qishui.loginSuccess')}</span>
              ) : loginState === 'expired' ? (
                <span className="text-[12.5px] text-[#e08a7a]">{t('qishui.loginExpired')}</span>
              ) : loginState === 'failed' ? (
                <span className="text-[12.5px] text-[#e08a7a]">{t('qishui.loginFailed')}</span>
              ) : (
                <span className="text-[12px] text-[var(--text-faint)]">{loginState === 'scanned' ? t('qishui.loginScanned') : t('qishui.loginWaiting')}</span>
              )}
            </div>
            <div className="mx-auto grid h-[200px] w-[200px] place-items-center overflow-hidden rounded-lg bg-white">
              {qr?.qrcode ? (
                <img src={qr.qrcode} alt={t('qishui.loginTitle')} className="h-full w-full object-contain" />
              ) : loginState === 'waiting' ? <LoaderCircle size={24} className="animate-spin text-[#555]" /> : <X size={22} className="text-[#999]" />}
            </div>
            <p className="mt-4 text-[11px] leading-4 text-[var(--text-faint)]">{t('qishui.loginScan')}</p>
            {rateLimited ? <p className="mt-1.5 text-[10.5px] leading-4 text-[#e08a7a]">{t('qishui.loginRateLimited')}</p> : null}
          </div>
        </div>,
        document.body,
      ) : null}

      <ConfirmDialog open={logoutOpen} danger
        title={t('qishui.logoutConfirmTitle')} description={t('qishui.logoutConfirmHint')}
        confirmLabel={t('qishui.logoutConfirmDo')} cancelLabel={t('confirm.cancel')}
        onCancel={() => setLogoutOpen(false)}
        onConfirm={() => { setLogoutOpen(false); void logout(); }} />
    </div>
  );
}

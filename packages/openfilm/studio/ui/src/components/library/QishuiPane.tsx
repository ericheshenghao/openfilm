/**
 * 汽水音乐 — a chart source in the music drawer.
 *
 * Data comes from the Studio's own /api/qishui/charts, which reads a locally-run
 * reverse-engineered service (developer configured) or falls back to bundled
 * sample charts. Preview audio is streamed through /api/qishui/stream. This
 * component never talks to 汽水直接 and handles no credentials.
 */
import React from 'react';
import { AlertCircle, ExternalLink, LoaderCircle, Music2, Pause, Play, RefreshCw } from 'lucide-react';
import { useT } from '@/i18n';

type Track = { id: string; rank: number; title: string; artist: string; album: string; durationMs?: number; cover: string; audio: string };
type Chart = { id: string; name: string; subtitle: string; tracks: Track[] };
type Payload = { source: 'live' | 'sample'; configured: boolean; charts: Chart[] };

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const lengthOf = (ms?: number) => ms ? clock(Math.round(ms / 1000)) : '';

export function QishuiPane() {
  const t = useT();
  const [data, setData] = React.useState<Payload | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [chartId, setChartId] = React.useState<string | null>(null);
  const [playing, setPlaying] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState<string | null>(null);
  const audio = React.useRef<HTMLAudioElement | null>(null);

  const load = React.useCallback(() => {
    setError(null);
    fetch('/api/qishui/charts', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then((d: Payload) => {
        setData(d);
        setChartId((cur) => d.charts.some((c) => c.id === cur) ? cur : d.charts[0]?.id ?? null);
      })
      .catch((e) => setError(String(e?.message ?? e)));
  }, []);
  React.useEffect(() => { load(); return () => { audio.current?.pause(); audio.current = null; }; }, [load]);

  const stop = React.useCallback(() => {
    audio.current?.pause(); audio.current = null; setPlaying(null); setLoading(null);
  }, []);
  const isSample = data?.source === 'sample';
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

  const chart = data?.charts.find((c) => c.id === chartId) ?? data?.charts[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-1">
        <span className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text)]">
          <Music2 size={14} className="text-[var(--accent)]" />{t('qishui.title')}
        </span>
        <button type="button" aria-label={t('qishui.refresh')} onClick={load}
          className="grid h-6 w-6 place-items-center rounded-md text-[var(--text-faint)] hover:bg-[var(--bg-field)] hover:text-[var(--text)]">
          <RefreshCw size={13} />
        </button>
      </div>

      {isSample ? (
        <div className="mx-3 mb-2 flex items-start gap-1.5 rounded-md bg-[var(--bg-field)] px-2 py-1.5 text-[11px] leading-4 text-[var(--text-faint)]">
          <AlertCircle size={13} className="mt-0.5 shrink-0" />
          <span>{t('qishui.sampleNote')} <span className="text-[var(--accent)]">{t('qishui.configure')}</span></span>
        </div>
      ) : null}
      {error ? <div className="mx-3 mb-2 text-[11px] text-[#e08a7a]">{error}</div> : null}

      {data?.charts && data.charts.length > 1 ? (
        <div className="flex flex-wrap gap-1 px-3 pb-2">
          {data.charts.map((c) => (
            <button key={c.id} type="button" onClick={() => { stop(); setChartId(c.id); }}
              className={`rounded-full px-2.5 py-1 text-[11px] ${c.id === chart?.id ? 'bg-[var(--accent)] text-[var(--on-accent)]' : 'bg-[var(--bg-field)] text-[var(--text-faint)] hover:text-[var(--text)]'}`}>
              {c.name}
            </button>
          ))}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-3">
        {!data && !error ? (
          <div className="grid place-items-center py-12 text-[var(--text-faint)]"><LoaderCircle size={18} className="animate-spin" /></div>
        ) : chart ? (
          <>
            {chart.subtitle ? <div className="px-2 pb-1.5 text-[10.5px] text-[var(--text-faint)]">{chart.subtitle}</div> : null}
            {chart.tracks.map((track) => {
              const active = playing === track.id;
              return (
                <div key={track.id} onClick={() => play(track)}
                  className={`group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 ${active ? 'bg-[var(--bg-field)]' : 'hover:bg-[var(--bg-field)]'}`}>
                  <span className={`w-5 shrink-0 text-center text-[12px] tabular-nums ${track.rank <= 3 ? 'font-semibold text-[var(--accent)]' : 'text-[var(--text-faint)]'}`}>{track.rank}</span>
                  <span className="grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-md bg-[var(--bg-raised)] text-[var(--text-faint)]">
                    {track.cover ? <img src={track.cover} alt="" className="h-full w-full object-cover" /> : <Music2 size={15} />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={`truncate text-[12.5px] ${active ? 'text-[var(--accent)]' : 'text-[var(--text)]'}`}>{track.title}</span>
                    <span className="truncate text-[10.5px] text-[var(--text-faint)]">{track.artist}{track.album ? ` · ${track.album}` : ''}</span>
                  </span>
                  <span className="w-9 shrink-0 text-right text-[10.5px] tabular-nums text-[var(--text-faint)]">{lengthOf(track.durationMs)}</span>
                  <span className="grid h-6 w-6 shrink-0 place-items-center text-[var(--text-faint)] group-hover:text-[var(--text)]">
                    {loading === track.id ? <LoaderCircle size={14} className="animate-spin" /> : active ? <Pause size={14} /> : <Play size={14} />}
                  </span>
                </div>
              );
            })}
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
    </div>
  );
}

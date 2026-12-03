/**
 * Change voice (换音色, the clip's menu and the inspector's Sound): the sound a clip plays spoken in another voice,
 * as CapCut's voice changer does, its words, pace, pauses and feeling kept (lib/voice-change, `openfilm get sts`).
 *
 * The person picks a voice: one of their own (My voices, the recordings they made in the library) or one of the
 * service's that changes voices (ElevenLabs), each heard by its sample. The new sound is made and heard here first,
 * beside the clip as it is on the timeline; "Use it in the clip" puts it in the clip's place, one step to undo.
 * Nothing on the timeline moves: the new sound is as long as the part the clip plays. Where no service here changes
 * voices, it says which to connect, and opens Settings › Services on it.
 */
import React from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Pause, Play, Search } from 'lucide-react';
import { connectService, makeMedia, sampleUrl, voiceLook, type LibraryVoice, type PrivateVoice } from 'openfilm/studio';
import { receiptOf } from 'openfilm/make';
import { useLibraryVoices, usePrivateVoices, useProviders, useT } from 'openfilm/studio/react';
import { Card, CardActions, CardButton } from 'openfilm/studio/ui';
import type { TimelineBlock } from '@openfilm/film/page';
import { tooLongToChange, voiceChangeArgs, voiceChangeName, voiceChangeSeconds, voiceChangeWay } from '../lib/voice-change';

/** The most voices drawn at once: the search narrows a service's thousands. */
const SHOWN = 80;

/** A voice as the list draws it: whose it is, its id for `get sts`, and its sample. */
interface Choice { key: string; voice: LibraryVoice; id: string; mine: boolean }

/** A voice in the person's own service account (`get voice`), e.g. a cloned voice they made on ElevenLabs. */
interface AccountVoice { voiceId: string; name: string; language: string | null; gender: 'm' | 'f' | null; description: string | null }

/* Account voices are the person's clones at the service, not part of any project: `get voice` is slow and the list
   rarely changes, so keep it on this computer, keyed by service. The dialog shows the kept list at once (surviving a
   restart), and asks again only when it has gone stale. A failed refresh leaves the kept list usable. */
const VOICE_CACHE_KEY = 'openfilm.cut.account-voices';
const VOICE_CACHE_MS = 6 * 60 * 60 * 1000;
type VoiceCache = Record<string, { voices: AccountVoice[]; at: number }>;

function readVoiceCache(): VoiceCache {
  try { return JSON.parse(localStorage.getItem(VOICE_CACHE_KEY) ?? '{}') as VoiceCache; }
  catch { return {}; }
}
function writeVoiceCache(key: string, voices: AccountVoice[]): void {
  try {
    const cache = readVoiceCache();
    cache[key] = { voices, at: Date.now() };
    localStorage.setItem(VOICE_CACHE_KEY, JSON.stringify(cache));
  } catch { /* private window or full storage: kept for this run only */ }
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

export function ChangeVoiceDialog({ block, folder, folderUrl, onUse, onClose }: {
  block: TimelineBlock;
  /** the project's folder, as `openfilm get` is run in it */
  folder: string;
  /** where its files are heard from (the projects' origin) */
  folderUrl: string;
  /** The new sound put in the clip's place (`seconds`: as long as the part was): null, or why not. */
  onUse: (made: { src: string; seconds: number }) => Promise<string | null>;
  onClose: () => void;
}) {
  const t = useT();
  const library = useLibraryVoices();
  const own = usePrivateVoices();
  const { state } = useProviders();
  const way = voiceChangeWay(state);
  const service = way ? state?.providers.find((p) => p.id === way.maker)?.name ?? way.maker : 'ElevenLabs';
  const [query, setQuery] = React.useState('');
  const [picked, setPicked] = React.useState<string | null>(null);
  const [making, setMaking] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [made, setMade] = React.useState<{ src: string; url: string; key: string } | null>(null);
  const [sounding, setSounding] = React.useState<string | null>(null);
  const player = React.useRef<HTMLAudioElement | null>(null);
  const field = React.useRef<HTMLInputElement>(null);
  const run = React.useRef<AbortController | null>(null);
  const seconds = voiceChangeSeconds(block);
  const long = tooLongToChange(block);

  /* The person's own voices at the service (e.g. a clone they made on ElevenLabs' site). These are not in
     the shared library (library/voices.json), so `get voice` asks the connected service for them. */
  const [accountVoices, setAccountVoices] = React.useState<AccountVoice[]>([]);
  /* null: no error; string: why the lookup failed (the service's own words, when it said). Keeping the reason lets
     the person tell an expired key from a rate limit or a network blip, instead of a dead-end hint. */
  const [accountError, setAccountError] = React.useState<string | null>(null);
  /* Depend on the service id, not `way` itself: voiceChangeWay builds a fresh object each render, so keying on the
     object re-runs this on every keystroke and every state change, aborting the request in flight. */
  const accountVia = way && way.via !== 'openfilm' ? way.via : '';
  React.useEffect(() => {
    /* Only a service the person connected with their own key has "their" voices; OpenFilm's shared service does not. */
    if (!accountVia) { setAccountVoices([]); setAccountError(null); return; }
    /* Show what was kept before, at once — including across a restart — so the dialog never blanks while asking. */
    const kept = readVoiceCache()[accountVia];
    const fresh = kept && Array.isArray(kept.voices) && Date.now() - kept.at < VOICE_CACHE_MS;
    if (kept && Array.isArray(kept.voices)) { setAccountVoices(kept.voices); setAccountError(null); }
    /* Still fresh: nothing to ask. This is what makes repeated opens (and restarts) instant and offline. */
    if (fresh) return;

    const controller = new AbortController();
    /* The dialog can open while Studio is still unwrapping the service key, or during a short rate limit/network
       blip. One failed attempt must not leave a permanent error: try once more after a beat before giving up. */
    const load = async (retry: boolean) => {
      try {
        /* get's args are CLI-style strings: a numeric limit parses as a flag with no value ("--limit needs a value"). */
        const text = await makeMedia(folder, 'voice', { limit: '100' }, { via: accountVia, yes: true }, controller.signal);
        if (controller.signal.aborted) return;
        const receipt = receiptOf<{ voices?: AccountVoice[] }>(text);
        const voices = Array.isArray(receipt?.voices) ? receipt.voices : [];
        setAccountVoices(voices);
        writeVoiceCache(accountVia, voices);
        setAccountError(null);
      } catch (error) {
        /* An abort is our own cleanup (re-render / dialog close / retry), never a failed lookup. */
        if (controller.signal.aborted) return;
        if (!retry) {
          await new Promise((done) => setTimeout(done, 1200));
          if (!controller.signal.aborted) return load(true);
          return;
        }
        /* A failed refresh must not take away a list we already have: keep it and stay quiet. Only complain when
           there is nothing kept to fall back on. */
        if (!kept || !Array.isArray(kept.voices) || !kept.voices.length) {
          setAccountVoices([]);
          setAccountError(error instanceof Error && error.message ? error.message.slice(0, 300) : '');
        }
      }
    };
    void load(false);
    return () => controller.abort();
  }, [accountVia, folder]);

  const choices = React.useMemo<{ mine: Choice[]; account: Choice[]; theirs: Choice[] }>(() => {
    const words = query.trim().toLowerCase();
    const fits = (v: LibraryVoice) => !words || [v.name, v.description ?? '', v.accent ?? '', ...v.tags].some((w) => w.toLowerCase().includes(words));
    const mine = own.voices.filter((v: PrivateVoice) => v.status === 'ready' && fits(v))
      .map((v) => ({ key: `my:${v.uid}`, voice: v as LibraryVoice, id: `my:${v.uid}`, mine: true }));
    /* voices from the person's own service account; a cloned one such as "女生常用" lives here, not in the library */
    const account = (way ? accountVoices : []).filter((v) => !words || [v.name, v.description ?? '', v.language ?? ''].some((w) => w.toLowerCase().includes(words)))
      .map((v) => {
        const voice: LibraryVoice = {
          provider: way!.maker, id: v.voiceId, name: v.name, description: v.description, gender: v.gender,
          age: null, language: v.language, accent: null, tags: [], sample: null,
        };
        return { key: `account:${v.voiceId}`, voice, id: v.voiceId, mine: false };
      });
    const theirs = (way ? (library?.voices ?? []).filter((v) => v.provider === way.maker && !v.pair && fits(v)) : [])
      .sort((a, b) => Number(Boolean(b.featured)) - Number(Boolean(a.featured)) || (b.uses ?? 0) - (a.uses ?? 0))
      .slice(0, SHOWN)
      .map((v) => ({ key: `${v.provider}/${v.id}`, voice: v, id: v.id, mine: false }));
    return { mine, account, theirs };
  }, [own.voices, library, accountVoices, way, query]);
  const all = [...choices.mine, ...choices.account, ...choices.theirs];
  const chosen = all.find((c) => c.key === picked) ?? null;

  React.useEffect(() => { field.current?.focus(); }, []);
  /* the sample playing stops with the dialog, and a run still going is let go of */
  React.useEffect(() => () => { player.current?.pause(); run.current?.abort(); }, []);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !making) { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [making, onClose]);

  const hear = (key: string, src: string | null) => {
    const el = player.current ?? (player.current = new Audio());
    if (sounding === key) { el.pause(); setSounding(null); return; }
    if (!src) return;
    el.src = src;
    el.onended = () => setSounding(null);
    void el.play().then(() => setSounding(key), () => setSounding(null));
  };
  const go = async () => {
    if (!chosen || !way || making || long) return;
    player.current?.pause(); setSounding(null);
    setMaking(true); setProblem(null); setMade(null);
    const controller = new AbortController();
    run.current = controller;
    try {
      const args = voiceChangeArgs(block, chosen.id, '');
      const out = voiceChangeName(block.src!, chosen.voice.name, [way.via, way.model, chosen.id, args.src, args.from, args.to, args.track ?? ''].join('|'));
      const text = await makeMedia(folder, 'sts', { ...args, out }, { via: way.via, model: way.model, yes: true }, controller.signal);
      const receipt = receiptOf<{ src?: string }>(text);
      if (!receipt.src) throw new Error(t('plugin.cut.voiceChange.failed'));
      setMade({ src: receipt.src, url: `${new URL(receipt.src.split('/').map(encodeURIComponent).join('/'), folderUrl).href}?v=${Date.now()}`, key: chosen.key });
    } catch (error) {
      if (!controller.signal.aborted) setProblem(error instanceof Error && error.message ? error.message : t('plugin.cut.voiceChange.failed'));
    } finally {
      run.current = null;
      setMaking(false);
    }
  };
  const use = async () => {
    if (!made || making) return;
    setMaking(true); setProblem(null);
    try {
      const why = await onUse({ src: made.src, seconds });
      if (why) setProblem(why); else onClose();
    } finally { setMaking(false); }
  };

  const row = (c: Choice) => {
    const src = c.mine ? (c.voice as PrivateVoice).previewUrl : sampleUrl(c.voice);
    const on = c.key === picked;
    return (
      <div key={c.key} role="option" aria-selected={on} data-voice-choice={c.key} tabIndex={0}
        onClick={() => { setPicked(c.key); setMade(null); setProblem(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(c.key); setMade(null); } }}
        className={`group grid cursor-default grid-cols-[32px_minmax(0,1fr)] items-center gap-2.5 rounded-md px-2 py-1.5 outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)] ${on ? 'bg-[var(--bg-field)]' : 'hover:bg-[var(--bg-field)]'}`}>
        <button type="button" aria-label={sounding === c.key ? t('plugin.cut.voiceChange.stop') : t('plugin.cut.voiceChange.sample')} disabled={!src}
          onClick={(e) => { e.stopPropagation(); hear(c.key, src ?? null); }}
          className="relative grid h-8 w-8 place-items-center overflow-hidden rounded-full disabled:cursor-default">
          <span className="absolute -inset-1 blur-[3px]" style={voiceLook(c.voice)} />
          {src ? <span className={`absolute inset-0 grid place-items-center bg-black/40 text-white ${sounding === c.key ? '' : 'opacity-0 group-hover:opacity-100'}`}>
            {sounding === c.key ? <Pause size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" className="translate-x-px" />}
          </span> : null}
        </button>
        <span className="min-w-0">
          <span className={`block truncate text-[12.5px] font-medium ${on ? 'text-[var(--accent)]' : 'text-[var(--text)]'}`}>{c.voice.name}</span>
          <span className="block truncate text-[11px] text-[var(--text-faint)]">{c.voice.description ?? (c.voice.tags.join(', ') || c.voice.language || '')}</span>
        </span>
      </div>
    );
  };
  const heading = (words: string) => <p className="px-2 pb-1 pt-2 text-[11px] font-medium text-[var(--text-faint)]">{words}</p>;

  return createPortal(
    <div className="fixed inset-0 z-[10100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]" onClick={() => { if (!making) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={t('plugin.cut.voiceChange.title')} data-change-voice="" className="w-full max-w-[460px]" onClick={(e) => e.stopPropagation()}>
        <Card title={t('plugin.cut.voiceChange.title')} body={`${block.title} · ${clock(seconds)}`} onClose={making ? undefined : onClose}>
          {!way ? (
            <div className="mt-3 rounded-md bg-[var(--bg-field)] px-3 py-2.5 text-[12px] leading-relaxed text-[var(--text)]">
              {t('plugin.cut.voiceChange.needService')}
              <div className="mt-2"><CardButton weight="primary" onClick={() => { connectService('elevenlabs'); onClose(); }}>{t('plugin.cut.voiceChange.connect')}</CardButton></div>
            </div>
          ) : (
            <>
              <label className="mt-3 flex items-center gap-2 rounded-md bg-[var(--bg-field)] px-2.5 py-1.5 focus-within:ring-1 focus-within:ring-[var(--accent)]">
                <Search size={13} className="shrink-0 text-[var(--text-faint)]" />
                <input ref={field} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('plugin.cut.voiceChange.search')} disabled={making}
                  className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--text)] outline-none placeholder:text-[var(--text-faint)]" />
              </label>
              <div role="listbox" aria-label={t('plugin.cut.voiceChange.title')} className="mt-1.5 max-h-[44vh] min-h-[120px] overflow-y-auto">
                {choices.mine.length ? <>{heading(t('plugin.cut.voiceChange.mine'))}{choices.mine.map(row)}</> : null}
                {choices.account.length ? <>{heading(t('plugin.cut.voiceChange.account').replace('{service}', service))}{choices.account.map(row)}</> : null}
                {choices.theirs.length ? <>{heading(t('plugin.cut.voiceChange.service').replace('{service}', service))}{choices.theirs.map(row)}</> : null}
                {!all.length ? <p className="px-2 py-6 text-center text-[11.5px] text-[var(--text-faint)]">{library ? t('plugin.cut.voiceChange.none') : <Loader2 size={14} className="mx-auto animate-spin" />}</p> : null}
              </div>
            </>
          )}
          {accountError !== null ? <p role="status" className="mt-1.5 text-[11px] leading-relaxed text-[var(--err)]">{t('plugin.cut.voiceChange.accountFailed').replace('{service}', service)}{accountError ? ` ${accountError}` : ''}</p> : null}
          <p className="mt-2 text-[11px] leading-relaxed text-[var(--text-faint)]">{long ? t('plugin.cut.voiceChange.tooLong') : t('plugin.cut.voiceChange.note')}</p>
          {way ? <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-faint)]">{way.via === 'openfilm' ? t('plugin.cut.voiceChange.credits') : t('plugin.cut.voiceChange.paid').replace('{service}', service)}</p> : null}
          {made ? (
            <div className="mt-2.5">
              <p className="mb-1 text-[11px] text-[var(--text-muted)]">{t('plugin.cut.voiceChange.result').replace('{voice}', all.find((c) => c.key === made.key)?.voice.name ?? '')}</p>
              <audio controls autoPlay src={made.url} aria-label={t('plugin.cut.voiceChange.result').replace('{voice}', '')} className="h-10 w-full" />
            </div>
          ) : null}
          {problem ? <p role="alert" className="mt-1.5 break-words text-[11.5px] text-[var(--err)]">{problem}</p> : null}
          <CardActions>
            <CardButton weight="quiet" disabled={making} onClick={onClose}>{t('plugin.cut.confirm.cancel')}</CardButton>
            {made ? (
              <>
                <CardButton disabled={making} onClick={() => { setMade(null); }}>{t('plugin.cut.voiceChange.again')}</CardButton>
                <CardButton weight="primary" data-change-voice-use="" disabled={making} onClick={() => void use()}>{t('plugin.cut.voiceChange.use')}</CardButton>
              </>
            ) : (
              <CardButton weight="primary" data-change-voice-go="" disabled={!chosen || !way || making || long} onClick={() => void go()}>
                {making ? <Loader2 size={13} className="animate-spin" /> : null}{t(making ? 'plugin.cut.voiceChange.making' : 'plugin.cut.voiceChange.go')}
              </CardButton>
            )}
          </CardActions>
        </Card>
      </div>
    </div>,
    document.body,
  );
}

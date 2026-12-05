/**
 * The person's own voices at a service (e.g. a clone they made on ElevenLabs' site, "女声常用"): not in the shared
 * library (library/voices.json), so `openfilm get voice --via <service>` asks the service for them. That call is slow
 * and the list rarely changes, so it is kept on this computer by service, shown at once across opens and restarts,
 * and only asked again when it has gone stale. A failed refresh keeps the last good list.
 */
import React from 'react';
import { makeMedia } from '@/studio';
import { receiptOf } from '@/lib/make';
import type { LibraryVoice } from '@/lib/library-voices';

export interface AccountVoice { voiceId: string; name: string; language: string | null; gender: 'm' | 'f' | null; description: string | null }

const CACHE_KEY = 'openfilm.cut.account-voices';
const CACHE_MS = 6 * 60 * 60 * 1000;
type Cache = Record<string, { voices: AccountVoice[]; at: number }>;

function read(): Cache {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Cache; }
  catch { return {}; }
}
function write(provider: string, voices: AccountVoice[]): void {
  try {
    const cache = read();
    cache[provider] = { voices, at: Date.now() };
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch { /* private window or full storage: kept for this run only */ }
}

/** A service's language field can be a comma-separated list ("zh, id, ms, …"); the library takes one BCP47 code.
    Anything that is not a plain language tag becomes null so Intl.DisplayNames never throws on it. */
function firstLanguage(raw: string | null): string | null {
  const first = raw?.split(',')[0]?.trim().split(/[-_]/)[0] ?? '';
  return /^[a-z]{2,3}$/i.test(first) ? first.toLowerCase() : null;
}

/** An account voice as a library voice, so every VoicesPane row (sample, star, "use") works unchanged. */
export function accountVoiceAsLibrary(voice: AccountVoice, provider: string): LibraryVoice {
  const gender = voice.gender === 'm' || voice.gender === 'f' ? voice.gender : null;
  return {
    provider, id: voice.voiceId, name: voice.name, description: voice.description, gender,
    age: null, language: firstLanguage(voice.language), accent: null, tags: [], sample: null,
  };
}

/** Which service ids can have "the person's own voices" worth a tab (the ones with a `get voice` of their own). */
export const ACCOUNT_VOICE_GROUP = (provider: string) => `@account:${provider}`;
export const accountGroupProvider = (group: string): string | null =>
  group.startsWith('@account:') ? group.slice('@account:'.length) || null : null;

/**
 * The person's voices at `provider`, refreshed when stale. `refresh()` asks again regardless of age (a manual retry).
 * Kept per provider; loading/error are for the current ask and never remove a cached list that already works.
 */
export function useAccountVoices(provider: string | null, folder = '', refreshKey = 0) {
  const [voices, setVoices] = React.useState<AccountVoice[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [nonce, setNonce] = React.useState(0);

  const refresh = React.useCallback(() => setNonce((n) => n + 1), []);

  React.useEffect(() => {
    if (!provider) { setVoices([]); setError(null); setLoading(false); return; }
    const kept = read()[provider];
    const stale = !kept || !Array.isArray(kept.voices) || Date.now() - kept.at >= CACHE_MS;
    if (kept && Array.isArray(kept.voices)) { setVoices(kept.voices); setError(null); }
    if (!stale && nonce === 0) { setLoading(false); return; }

    const controller = new AbortController();
    setLoading(true);
    const load = async (retry: boolean) => {
      try {
        /* get's args are CLI-style strings: a numeric limit parses as a flag with no value ("--limit needs a value"). */
        const text = await makeMedia(folder, 'voice', { limit: '100' }, { via: provider, yes: true }, controller.signal);
        if (controller.signal.aborted) return;
        const receipt = receiptOf<{ voices?: AccountVoice[] }>(text);
        const found = Array.isArray(receipt?.voices) ? receipt.voices : [];
        setVoices(found);
        write(provider, found);
        setError(null);
      } catch (e) {
        if (controller.signal.aborted) return;
        if (!retry) {
          await new Promise((done) => setTimeout(done, 1200));
          if (!controller.signal.aborted) return load(true);
          return;
        }
        /* keep whatever we already show if a refresh fails */
        if (!kept || !Array.isArray(kept.voices) || !kept.voices.length) setError(e instanceof Error && e.message ? e.message.slice(0, 300) : '');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load(false);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, folder, nonce, refreshKey]);

  return { voices, loading, error, refresh };
}

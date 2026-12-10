import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { storedPreferences } from '@patrick/contracts/resources';
import { useScopedSnapshot } from '../api/query.js';
import { getLocalStorage } from '../state/browserStorage.js';
import { browserLanguages, isLocaleMode, message, resolveLocale } from './locale.js';
import type { Locale, LocaleMode, MessageKey } from './locale.js';

type Preference = {
  locale: Locale;
  mode: LocaleMode;
  presentation_epoch: number;
  reducedMotion: boolean;
  storageFailed: boolean;
  t: (key: MessageKey) => string;
  setMode: (mode: LocaleMode) => void;
  setReducedMotion: (enabled: boolean) => void;
  acknowledgePresentation: (changes: { mode?: LocaleMode; reduced_motion?: boolean }) => void;
};

const LocaleContext = createContext<Preference | null>(null);

type LocalPresentation = { mode?: LocaleMode; reduced?: boolean };
type LocaleProviderProps = { account: string | null; children: ReactNode };
type AccountPresentation = { mode: LocaleMode; reduced_motion: boolean };

function initialPreferences(account: string | null): LocalPresentation {
  if (!account) return {};
  try {
    const data: unknown = JSON.parse(getLocalStorage()?.getItem(preferenceKey(account)) ?? 'null');
    if (data && typeof data === 'object') {
      return {
        mode: 'mode' in data && isLocaleMode(data.mode) ? data.mode : undefined,
        reduced: 'reduced' in data && typeof data.reduced === 'boolean' ? data.reduced : undefined,
      };
    }
  } catch { /* Unavailable local preferences fall back to the system. */ }
  return {};
}

function preferenceKey(account: string): string {
  return `patrick:preferences:v1:${encodeURIComponent(account)}`;
}

export function LocaleProvider(props: LocaleProviderProps) {
  return props.account && props.account !== 'demo'
    ? <AccountLocaleProvider {...props} />
    : <PresentationProvider {...props} />;
}

function AccountLocaleProvider(props: LocaleProviderProps) {
  const preferences = useScopedSnapshot('getPreferences', {}, storedPreferences.parse);
  return <PresentationProvider {...props} saved={preferences.data?.data} />;
}

function PresentationProvider({ account, children, saved }: LocaleProviderProps & { saved?: AccountPresentation }) {
  const [local, setLocal] = useState(() => initialPreferences(account));
  const localEdits = useRef(local);
  const mode = local.mode ?? saved?.mode ?? 'system';
  const reduced = local.reduced ?? saved?.reduced_motion ?? false;
  const [storageFailed, setStorageFailed] = useState(false);
  const [languages, setLanguages] = useState(() => browserLanguages(navigator));
  const locale = resolveLocale(mode, languages);
  const [presentation, setPresentation] = useState({ locale, epoch: 0 });
  if (presentation.locale !== locale) setPresentation({ locale, epoch: presentation.epoch + 1 });
  useEffect(() => {
    const onChange = () => setLanguages(browserLanguages(navigator));
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.reducedMotion = String(reduced);
  }, [locale, reduced]);

  function saveLocal(next: LocalPresentation) {
    localEdits.current = next;
    setLocal(next);
    try {
      const storage = getLocalStorage();
      if (account && storage) {
        storage.setItem(preferenceKey(account), JSON.stringify(next));
        setStorageFailed(false);
        return;
      }
    } catch { /* Keep the user's choice in memory for this session. */ }
    setStorageFailed(true);
  }

  function acknowledgePresentation(changes: { mode?: LocaleMode; reduced_motion?: boolean }) {
    const current = localEdits.current;
    const mode = changes.mode === current.mode ? undefined : current.mode;
    const reduced = changes.reduced_motion === current.reduced ? undefined : current.reduced;
    if (mode !== current.mode || reduced !== current.reduced) saveLocal({ mode, reduced });
  }

  return <LocaleContext.Provider value={{
    locale, mode, presentation_epoch: presentation.epoch, reducedMotion: reduced, storageFailed,
    t: (key) => message(locale, key),
    setMode: (mode) => saveLocal({ ...localEdits.current, mode }),
    setReducedMotion: (reduced) => saveLocal({ ...localEdits.current, reduced }),
    acknowledgePresentation,
  }}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Preference {
  const context = useContext(LocaleContext);
  if (!context) throw new Error('LocaleProvider is required');
  return context;
}

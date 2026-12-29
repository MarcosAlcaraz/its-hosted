import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiFailure, ownerApi, type OwnerApi } from './api.js';
import { AuditPage } from './audit-page.js';
import { Entry } from './entry.js';
import { failureText, LanguageContext, useTexts } from './language.js';
import { LanguageSelect, Problem } from './parts.js';
import { ServerPage } from './server-page.js';
import { storedLanguage, storedSession } from './storage.js';
import { isLanguage, preferredLanguage, type Language } from './texts.js';
import { TokensPage } from './tokens-page.js';

const NAME = "It's Hosted";

/** The pages, by the part of the address after `#`. */
const PAGES = { server: ServerPage, tokens: TokensPage, audit: AuditPage } as const;
type PageName = keyof typeof PAGES;
const PAGE_NAMES = Object.keys(PAGES) as PageName[];

export function App() {
  const [language, setLanguage] = useState<Language>(() => {
    const chosen = storedLanguage.get();
    return isLanguage(chosen) ? chosen : preferredLanguage(navigator.languages);
  });
  const [session, setSession] = useState(() => storedSession.get());
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  /** The session in use now. Answers to requests of an earlier one can still arrive. */
  const live = useRef(session);
  const start = (value: string): void => {
    live.current = value;
    storedSession.set(value);
    setEnded(false);
    setSession(value);
  };
  /** Forgets a session, unless it is over already: a late answer neither ends a newer one nor says that it ended. */
  const finish = useCallback((value: string, unexpected: boolean): void => {
    if (live.current !== value) return;
    live.current = null;
    storedSession.set(null);
    setSession(null);
    setEnded(unexpected);
  }, []);

  return (
    <LanguageContext value={language}>
      {session === null ? (
        <SignedOut ended={ended} onSignedIn={start} />
      ) : (
        <SignedIn key={session} session={session} onFinished={finish} />
      )}
      <footer>
        <LanguageSelect
          language={language}
          onChange={(chosen) => {
            storedLanguage.set(chosen);
            setLanguage(chosen);
          }}
        />
      </footer>
    </LanguageContext>
  );
}

function SignedOut(props: { ended: boolean; onSignedIn: (session: string) => void }) {
  const t = useTexts();
  return (
    <>
      <header>
        <strong>{NAME}</strong>
      </header>
      <Entry onSignedIn={props.onSignedIn} notice={props.ended ? t.sessionEnded : null} />
    </>
  );
}

interface SignedInProps {
  session: string;
  onFinished: (session: string, unexpected: boolean) => void;
}

function SignedIn({ session, onFinished }: SignedInProps) {
  const t = useTexts();
  const api = useMemo<OwnerApi>(
    () => ownerApi(session, () => onFinished(session, true)),
    [session, onFinished],
  );
  const [problem, setProblem] = useState<string | null>(null);
  const signOut = async (): Promise<void> => {
    setProblem(null);
    try {
      await api.signOut();
      onFinished(session, false);
    } catch (error) {
      // The session is still valid on the server, so the owner has to know. One that had ended is handled already.
      if (!(error instanceof ApiFailure && error.code === 'unauthorized')) {
        setProblem(failureText(t, error));
      }
    }
  };

  const page = usePage();
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(page);
  useEffect(() => {
    // After a change of page, the keyboard and screen readers go on from its title.
    if (shown.current !== page) heading.current?.focus();
    shown.current = page;
  }, [page]);

  const Page = PAGES[page];
  return (
    <>
      <header>
        <strong>{NAME}</strong>
        <nav aria-label={t.sections}>
          {PAGE_NAMES.map((name) => (
            <a key={name} href={`#${name}`} aria-current={name === page ? 'page' : undefined}>
              {t[name]}
            </a>
          ))}
        </nav>
        <button type="button" onClick={() => void signOut()}>
          {t.signOut}
        </button>
      </header>
      <main>
        <Problem text={problem} />
        <h1 ref={heading} tabIndex={-1}>
          {t[page]}
        </h1>
        <Page api={api} />
      </main>
    </>
  );
}

function usePage(): PageName {
  const hash = useSyncExternalStore(
    (changed) => {
      window.addEventListener('hashchange', changed);
      return () => window.removeEventListener('hashchange', changed);
    },
    () => window.location.hash,
  );
  return PAGE_NAMES.find((name) => `#${name}` === hash) ?? 'server';
}

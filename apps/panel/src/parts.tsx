import { useCallback, useEffect, useId, useState, type InputHTMLAttributes } from 'react';
import { failureText, useTexts } from './language.js';
import { isLanguage, LANGUAGES, type Language } from './texts.js';

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  help?: string;
}

/** An input with its label and its help, which a screen reader reads with it. */
export function Field({ label, help, ...input }: FieldProps) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        {...input}
        id={id}
        {...(help === undefined ? {} : { 'aria-describedby': `${id}-help` })}
      />
      {help !== undefined && (
        <p className="help" id={`${id}-help`}>
          {help}
        </p>
      )}
    </div>
  );
}

export function Problem({ text }: { text: string | null }) {
  return text === null ? null : (
    <p className="problem" role="alert">
      {text}
    </p>
  );
}

export function LanguageSelect(props: { language: Language; onChange: (to: Language) => void }) {
  const t = useTexts();
  return (
    <select
      aria-label={t.language}
      value={props.language}
      onChange={({ target }) => {
        if (isLanguage(target.value)) props.onChange(target.value);
      }}
    >
      {Object.entries(LANGUAGES).map(([language, name]) => (
        <option key={language} value={language} lang={language}>
          {name}
        </option>
      ))}
    </select>
  );
}

export interface Loaded<T> {
  value?: T;
  error?: unknown;
  loading: boolean;
  reload: () => void;
}

/** Loads something when the component appears, and again with `reload`. `load` must stay the same function. */
export function useLoaded<T>(load: () => Promise<T>): Loaded<T> {
  const [state, setState] = useState<Omit<Loaded<T>, 'reload'>>({ loading: true });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let current = true;
    load().then(
      (value) => {
        if (current) setState({ value, loading: false });
      },
      (error: unknown) => {
        if (current) setState((previous) => ({ ...previous, error, loading: false }));
      },
    );
    return () => {
      current = false;
    };
  }, [load, turn]);
  const reload = useCallback(() => {
    setState((previous) => ({ ...previous, loading: true }));
    setTurn((previous) => previous + 1);
  }, []);
  return { ...state, reload };
}

/** What a page shows about its loading: that it runs, or why it failed. */
export function LoadState({ loaded }: { loaded: Loaded<unknown> }) {
  const t = useTexts();
  if (loaded.loading) return <p role="status">{t.loading}</p>;
  if (loaded.error === undefined) return null;
  return (
    <div>
      <Problem text={failureText(t, loaded.error)} />
      <button type="button" onClick={loaded.reload}>
        {t.retry}
      </button>
    </div>
  );
}

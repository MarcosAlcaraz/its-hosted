import { OWNER_PASSWORD_MAX, OWNER_PASSWORD_MIN } from '@its-hosted/contracts';
import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiFailure, setUpOwner, signIn } from './api.js';
import { failureText, useTexts } from './language.js';
import { Field, Problem } from './parts.js';

interface EntryProps {
  onSignedIn: (session: string) => void;
}

/** One request at a time, with its problem. `refused` is the text for a wrong password or code. */
function useEntry(onSignedIn: (session: string) => void, refused: string) {
  const t = useTexts();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (request: () => Promise<{ session: string }>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const { session } = await request();
      onSignedIn(session);
    } catch (error) {
      const wrong = error instanceof ApiFailure && error.code === 'unauthorized';
      setProblem(wrong ? refused : failureText(t, error));
      setBusy(false);
    }
  };
  return { busy, problem, setProblem, run };
}

/** What is outside the session: the sign-in, or the setup of the password. */
export function Entry({ onSignedIn, notice }: EntryProps & { notice: string | null }) {
  const [setup, setSetup] = useState(false);
  const t = useTexts();
  const other = (
    <button type="button" className="link" onClick={() => setSetup(!setup)}>
      {setup ? t.goToSignIn : t.goToSetup}
    </button>
  );
  return (
    <main className="entry">
      {notice !== null && <p role="status">{notice}</p>}
      {setup ? (
        <SetupForm onSignedIn={onSignedIn}>{other}</SetupForm>
      ) : (
        <SignInForm onSignedIn={onSignedIn}>{other}</SignInForm>
      )}
    </main>
  );
}

function SignInForm({ onSignedIn, children }: EntryProps & { children: ReactNode }) {
  const t = useTexts();
  const [password, setPassword] = useState('');
  const { busy, problem, run } = useEntry(onSignedIn, t.wrongPassword);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void run(() => signIn(password));
  };
  return (
    <form onSubmit={submit}>
      <h1>{t.signIn}</h1>
      <Field
        label={t.password}
        type="password"
        autoComplete="current-password"
        required
        autoFocus
        value={password}
        onChange={({ target }) => setPassword(target.value)}
      />
      <Problem text={problem} />
      <button type="submit" className="main" disabled={busy}>
        {t.signIn}
      </button>
      {children}
    </form>
  );
}

function SetupForm({ onSignedIn, children }: EntryProps & { children: ReactNode }) {
  const t = useTexts();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [repeated, setRepeated] = useState('');
  const { busy, problem, setProblem, run } = useEntry(onSignedIn, t.wrongCode);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    // As the server counts them.
    const { length } = [...password.normalize('NFC')];
    if (length < OWNER_PASSWORD_MIN || length > OWNER_PASSWORD_MAX) setProblem(t.passwordRule);
    else if (password !== repeated) setProblem(t.passwordsDiffer);
    else void run(() => setUpOwner(code, password));
  };
  return (
    <form onSubmit={submit}>
      <h1>{t.setupTitle}</h1>
      <p>{t.setupHelp}</p>
      <Field
        label={t.code}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        required
        autoFocus
        maxLength={100}
        value={code}
        onChange={({ target }) => setCode(target.value)}
      />
      <Field
        label={t.newPassword}
        help={t.passwordRule}
        type="password"
        autoComplete="new-password"
        required
        value={password}
        onChange={({ target }) => setPassword(target.value)}
      />
      <Field
        label={t.repeatPassword}
        type="password"
        autoComplete="new-password"
        required
        value={repeated}
        onChange={({ target }) => setRepeated(target.value)}
      />
      <Problem text={problem} />
      <button type="submit" className="main" disabled={busy}>
        {t.setPassword}
      </button>
      {children}
    </form>
  );
}

import {
  TOKEN_NAME_PATTERN,
  type ClientToken,
  type CreatedToken,
  type Scope,
} from '@its-hosted/contracts';
import { useState, type FormEvent } from 'react';
import { ApiFailure, type OwnerApi } from './api.js';
import { failureText, useFormats, useTexts } from './language.js';
import { Field, LoadState, Problem, useLoaded } from './parts.js';

const SCOPES: readonly Scope[] = ['read', 'deploy'];

export function TokensPage({ api }: { api: OwnerApi }) {
  const t = useTexts();
  const loaded = useLoaded(api.tokens);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const tokens = loaded.value?.tokens;
  return (
    <>
      <p>{t.tokensHelp}</p>
      {/* The value stays until the owner says it is stored: another new token would take its place. */}
      {created === null ? (
        <NewToken api={api} onCreated={setCreated} onChange={loaded.reload} />
      ) : (
        <NewValue created={created} onClose={() => setCreated(null)} />
      )}
      {tokens?.length === 0 && <p>{t.noTokens}</p>}
      {tokens !== undefined && tokens.length > 0 && (
        <TokenTable tokens={tokens} api={api} onChange={loaded.reload} />
      )}
      <LoadState loaded={loaded} />
    </>
  );
}

interface NewTokenProps {
  api: OwnerApi;
  onCreated: (created: CreatedToken) => void;
  onChange: () => void;
}

function NewToken({ api, onCreated, onChange }: NewTokenProps) {
  const t = useTexts();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Scope>('read');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const create = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      onCreated(await api.createToken({ name, scope }));
    } catch (error) {
      const taken = error instanceof ApiFailure && error.code === 'conflict';
      setProblem(taken ? t.nameTaken : failureText(t, error));
      setBusy(false);
    }
    // Also after a failure: the token exists when only its answer was lost.
    onChange();
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy) return;
    if (TOKEN_NAME_PATTERN.test(name)) void create();
    else setProblem(t.nameRule);
  };
  return (
    <form className="card" onSubmit={submit}>
      <h2>{t.newToken}</h2>
      <Field
        label={t.name}
        help={t.nameRule}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        required
        value={name}
        onChange={({ target }) => setName(target.value)}
      />
      <fieldset>
        <legend>{t.access}</legend>
        {SCOPES.map((option) => (
          <label key={option}>
            <input
              type="radio"
              name="scope"
              checked={scope === option}
              onChange={() => setScope(option)}
            />
            {t.scopes[option]}
          </label>
        ))}
      </fieldset>
      <Problem text={problem} />
      <button type="submit" className="main" disabled={busy}>
        {t.createToken}
      </button>
    </form>
  );
}

function NewValue({ created, onClose }: { created: CreatedToken; onClose: () => void }) {
  const t = useTexts();
  return (
    <section className="card">
      <h2 role="status">{t.tokenCreated(created.token.name)}</h2>
      <Field
        label={t.tokenValue}
        help={t.tokenOnce}
        className="value"
        readOnly
        autoFocus
        value={created.value}
        onFocus={({ target }) => target.select()}
      />
      <button type="button" className="main" onClick={onClose}>
        {t.close}
      </button>
    </section>
  );
}

interface TokenTableProps {
  tokens: readonly ClientToken[];
  api: OwnerApi;
  onChange: () => void;
}

function TokenTable({ tokens, api, onChange }: TokenTableProps) {
  const t = useTexts();
  const { time } = useFormats();
  /** The token that the owner was asked about. By id: its name can be given to another one. */
  const [asked, setAsked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const revoke = async (id: number): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await api.revokeToken(id);
    } catch (error) {
      const gone = error instanceof ApiFailure && error.code === 'not_found';
      setProblem(gone ? t.alreadyRevoked : failureText(t, error));
    }
    setBusy(false);
    setAsked(null);
    onChange();
  };
  return (
    <>
      <Problem text={problem} />
      <table>
        <thead>
          <tr>
            <th scope="col">{t.name}</th>
            <th scope="col">{t.access}</th>
            <th scope="col">{t.created}</th>
            <th scope="col">{t.lastUsed}</th>
            <th scope="col">{t.state}</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map(({ id, name, scope, createdAt, lastUsedAt, revokedAt }) => (
            <tr key={id}>
              <th scope="row">{name}</th>
              <td data-label={t.access}>{t.scopes[scope]}</td>
              <td data-label={t.created}>{time(createdAt)}</td>
              <td data-label={t.lastUsed}>{lastUsedAt === null ? t.never : time(lastUsedAt)}</td>
              <td data-label={t.state}>
                {revokedAt !== null ? (
                  t.revoked
                ) : asked === id ? (
                  <div role="group" aria-label={t.revokeNamed(name)}>
                    <p role="alert">{t.revokeQuestion(name)}</p>
                    <button
                      type="button"
                      className="danger"
                      disabled={busy}
                      onClick={() => void revoke(id)}
                    >
                      {t.revoke}
                    </button>
                    <button type="button" autoFocus disabled={busy} onClick={() => setAsked(null)}>
                      {t.cancel}
                    </button>
                  </div>
                ) : (
                  <>
                    <span>{t.active}</span>
                    <button
                      type="button"
                      aria-label={t.revokeNamed(name)}
                      disabled={busy}
                      onClick={() => setAsked(id)}
                    >
                      {t.revoke}
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

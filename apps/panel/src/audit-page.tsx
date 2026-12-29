import type { AuditEvent, AuditPage as Page } from '@its-hosted/contracts';
import { useCallback, useState } from 'react';
import type { OwnerApi } from './api.js';
import { useFormats, useTexts } from './language.js';
import { LoadState, useLoaded } from './parts.js';

export function AuditPage({ api }: { api: OwnerApi }) {
  const t = useTexts();
  /** Where each page that was opened after the newest one starts. The last one is shown. */
  const [starts, setStarts] = useState<readonly number[]>([]);
  const before = starts.at(-1) ?? null;
  return (
    <>
      <p>{t.auditHelp}</p>
      <AuditEvents
        key={before}
        api={api}
        before={before}
        onNewer={() => setStarts(starts.slice(0, -1))}
        onOlder={(older) => setStarts([...starts, older])}
      />
    </>
  );
}

interface AuditEventsProps {
  api: OwnerApi;
  before: number | null;
  onNewer: () => void;
  onOlder: (before: number) => void;
}

function AuditEvents({ api, before, onNewer, onOlder }: AuditEventsProps) {
  const t = useTexts();
  const loaded = useLoaded<Page>(useCallback(() => api.audit(before), [api, before]));
  const page = loaded.value;
  const older = page?.older ?? null;
  return (
    <>
      {page !== undefined &&
        (page.events.length === 0 ? <p>{t.noEvents}</p> : <EventTable events={page.events} />)}
      <LoadState loaded={loaded} />
      <nav className="pages" aria-label={t.audit}>
        {before === null ? (
          <button type="button" disabled={loaded.loading} onClick={loaded.reload}>
            {t.refresh}
          </button>
        ) : (
          <button type="button" onClick={onNewer}>
            {t.newer}
          </button>
        )}
        {older !== null && (
          <button type="button" onClick={() => onOlder(older)}>
            {t.older}
          </button>
        )}
      </nav>
    </>
  );
}

function EventTable({ events }: { events: readonly AuditEvent[] }) {
  const t = useTexts();
  const { time } = useFormats();
  const who = ({ source, tokenName }: AuditEvent): string =>
    source === 'api' ? (tokenName ?? t.unknownClient) : t.sources[source];
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{t.time}</th>
          <th scope="col">{t.who}</th>
          <th scope="col">{t.action}</th>
          <th scope="col">{t.target}</th>
          <th scope="col">{t.outcome}</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => (
          <tr key={event.id}>
            <td data-label={t.time}>
              <time dateTime={event.time}>{time(event.time)}</time>
            </td>
            <td data-label={t.who}>{who(event)}</td>
            <td data-label={t.action}>
              <code>{event.action}</code>
            </td>
            <td data-label={t.target}>
              <code>{event.target}</code>
            </td>
            <td data-label={t.outcome}>
              <span className={`outcome ${event.outcome}`}>{t.outcomes[event.outcome]}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

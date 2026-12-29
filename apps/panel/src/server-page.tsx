import type { OwnerApi } from './api.js';
import { useFormats, useTexts } from './language.js';
import { LoadState, useLoaded } from './parts.js';

export function ServerPage({ api }: { api: OwnerApi }) {
  const t = useTexts();
  const { gib, duration } = useFormats();
  const loaded = useLoaded(api.server);
  const status = loaded.value;
  const space = (label: string, { freeBytes, totalBytes }: Space) => (
    <div>
      <dt>{label}</dt>
      <dd>
        {t.freeOf(gib(freeBytes), gib(totalBytes))}
        <meter aria-hidden="true" max={totalBytes} value={totalBytes - freeBytes} />
      </dd>
    </div>
  );
  return (
    <>
      {status !== undefined && (
        <dl className="facts">
          {space(t.memory, status.memory)}
          {space(t.disk, status.disk)}
          <div>
            <dt>{t.uptime}</dt>
            <dd>{duration(status.uptimeSeconds)}</dd>
          </div>
          <div>
            <dt>{t.version}</dt>
            <dd>{status.version}</dd>
          </div>
        </dl>
      )}
      <LoadState loaded={loaded} />
      {status !== undefined && !loaded.loading && (
        <button type="button" onClick={loaded.reload}>
          {t.refresh}
        </button>
      )}
    </>
  );
}

interface Space {
  freeBytes: number;
  totalBytes: number;
}

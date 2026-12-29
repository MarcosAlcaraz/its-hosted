/**
 * What the browser keeps for the panel. Storage belongs to one origin, which includes the port, so apps on other ports of
 * the same address cannot read it. A browser that refuses storage only forgets it when the page is loaded again.
 */
export interface Stored {
  get(): string | null;
  set(value: string | null): void;
}

function stored(storage: () => Storage, key: string): Stored {
  return {
    get: () => {
      try {
        return storage().getItem(key);
      } catch {
        return null;
      }
    },
    set: (value) => {
      try {
        if (value === null) storage().removeItem(key);
        else storage().setItem(key, value);
      } catch {
        // Kept in the page only.
      }
    },
  };
}

/** The value of the owner's session. It ends with the tab, and is never in a cookie, which other ports would receive. */
export const storedSession = stored(() => window.sessionStorage, 'its-hosted.session');
export const storedLanguage = stored(() => window.localStorage, 'its-hosted.language');

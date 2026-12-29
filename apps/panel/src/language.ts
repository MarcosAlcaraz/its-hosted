import { createContext, use } from 'react';
import { ApiFailure } from './api.js';
import { TEXTS, type Language, type Texts } from './texts.js';

export const LanguageContext = createContext<Language>('en');

export function useTexts(): Texts {
  return TEXTS[use(LanguageContext)];
}

const GIB = 1024 ** 3;

/** Dates and numbers as the language writes them. */
export function useFormats() {
  const language = use(LanguageContext);
  const t = TEXTS[language];
  return {
    time: (value: string) =>
      new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' }).format(
        new Date(value),
      ),
    gib: (bytes: number) =>
      `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(bytes / GIB)} GiB`,
    /** The two largest units: `3 days, 4 hours`. */
    duration: (seconds: number) => {
      const minutes = Math.floor(seconds / 60);
      const [days, hours] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24];
      if (days > 0) return `${t.days(days)}, ${t.hours(hours)}`;
      if (hours > 0) return `${t.hours(hours)}, ${t.minutes(minutes % 60)}`;
      return t.minutes(minutes);
    },
  };
}

/** What to tell the owner about a request that failed for a reason the page does not know better. */
export function failureText(t: Texts, error: unknown): string {
  if (!(error instanceof ApiFailure)) return t.failed;
  if (error.code === 'unreachable') return t.unreachable;
  if (error.code === 'too_many_attempts') {
    const seconds = error.retryAfterSeconds ?? 60;
    const wait = seconds <= 90 ? t.waitSeconds(seconds) : t.waitMinutes(Math.ceil(seconds / 60));
    return `${wait} ${t.waitHelp}`;
  }
  return t.failed;
}

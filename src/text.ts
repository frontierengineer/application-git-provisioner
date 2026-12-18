import type { Failure, ToastInput, Unavailable } from '../../application';

export interface Translator {
  translate(token: string, language?: string): string;
}

export type Translate = (token: string, values?: Record<string, string | number>) => string;

export function text(context: Translator, token: string, values: Record<string, string | number> = {}): string {
  return context.translate(token).replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}

// Said as a sentence of its own: a capital first where it begins with a plain
// word, never in a path or a name such as src/login.ts, and a full stop last.
export function sentence(said: string): string {
  const plain = said.trim();
  const trimmed = /^[a-z]+(?![\w./-])/.test(plain) ? `${plain.charAt(0).toUpperCase()}${plain.slice(1)}` : plain;
  return trimmed === '' || /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// What to say of an act that failed: what was not done, why, and to try again
// where the same act can succeed as it is and the reason does not say so. One
// where something has to change first stays until the person dismisses it, as
// does one that came of work the person may have looked away from (`stays`).
export function failedToast(t: Translate, undone: string, answer: Failure | Unavailable, stays = false): ToastInput {
  const kept = stays || (!answer.unavailable && !answer.retriable);
  const again = !answer.unavailable && answer.retriable && !/\bagain\b/i.test(answer.message);
  const said = [undone, sentence(answer.message), again ? t('toast.try_again') : ''].filter((each) => each !== '').join(' ');
  return kept ? { text: said, tone: 'danger', priority: 'high' } : { text: said, tone: 'danger' };
}

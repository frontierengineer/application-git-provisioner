import type { Failure, ToastInput, Unavailable } from '../../application';

export interface Translator {
  translate(token: string, language?: string): string;
}

export function text(context: Translator, token: string, values: Record<string, string | number> = {}): string {
  return context.translate(token).replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
}

export function failure(message: string, retriable: boolean, field?: string): Failure {
  return field === undefined ? { ok: false, message, retriable } : { ok: false, message, retriable, field };
}

const sentence = (said: string): string => {
  const trimmed = `${said.trim().charAt(0).toUpperCase()}${said.trim().slice(1)}`;
  return trimmed === '' || /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

// What to say of an act that failed: what was not done, why, and to try again
// where the same act can succeed as it is and the reason does not say so. One
// where something has to change first stays until the person dismisses it.
export function failedToast(t: (token: string) => string, undone: string, answer: Failure | Unavailable): ToastInput {
  const stays = !answer.unavailable && !answer.retriable;
  const again = !answer.unavailable && answer.retriable && !/\bagain\b/i.test(answer.message);
  const said = [undone, sentence(answer.message), again ? t('toast.try_again') : ''].filter((each) => each !== '').join(' ');
  return stays ? { text: said, tone: 'danger', priority: 'high' } : { text: said, tone: 'danger' };
}

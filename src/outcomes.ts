import type { Result, ToastInput, WorkspaceFileChange } from '../../application';
import { type Translate, failedToast, sentence } from './text.ts';

// The paths a commit or a discard names for these files: a renamed file's
// original path beside its own, so the rename is committed or discarded whole
// and its old path is not left behind.
export function pathsOf(files: readonly Pick<WorkspaceFileChange, 'path' | 'originalPath' | 'kind'>[]): string[] {
  return [...new Set(files.flatMap((file) => (file.kind === 'renamed' && file.originalPath !== null ? [file.path, file.originalPath] : [file.path])))];
}

// What came of a commit: a toast, or what the message field says, where the
// message was what did not fit.
export type CommitOutcome = { toast: ToastInput } | { field: 'message'; text: string };

export function commitOutcome(t: Translate, name: string, answer: Result<{ hash: string; paths: string[] }>): CommitOutcome {
  if (answer.ok) {
    const hash = answer.value.hash.slice(0, 7);
    const count = answer.value.paths.length;
    return { toast: { text: count === 1 ? t('changes.committed_one', { name, hash }) : t('changes.committed', { name, hash, count }), tone: 'success', priority: 'low' } };
  }
  // The worker was lost before it answered, perhaps after git committed:
  // what changed, read again, shows whether it did.
  if (answer.unavailable) {
    return { toast: { text: [t('changes.commit_unknown', { name }), sentence(answer.message), t('changes.commit_unknown_after')].join(' '), tone: 'warning', priority: 'high' } };
  }
  if (answer.field === 'message') return { field: 'message', text: sentence(answer.message) };
  // A commit waits on the repository's hooks, so the person may have looked
  // away: why it failed stays, whether or not trying again can help.
  return { toast: failedToast(t, t('changes.commit_failed', { name }), answer, true) };
}

// What came of discarding `files`, named to the worker as `named` paths. Git
// stopping after some were returned leaves the rest with their changes: the
// list, read again, shows which remain to discard again.
export function discardOutcome(t: Translate, files: readonly string[], named: number, answer: Result<{ discarded: number }>): ToastInput {
  const one = files.length === 1 ? files[0]! : null;
  if (answer.ok) {
    return { text: one !== null ? t('changes.discarded', { path: one }) : t('changes.discarded_many', { count: files.length }), tone: 'success', priority: 'low' };
  }
  const detail = answer.unavailable ? undefined : answer.detail;
  if (detail?.kind === 'partlyDiscarded') {
    const done = Array.isArray(detail.discarded) ? detail.discarded.filter((path) => typeof path === 'string').length : 0;
    return { text: [t('changes.partly_discarded', { done, count: named }), sentence(answer.message)].join(' '), tone: 'danger', priority: 'high' };
  }
  return failedToast(t, one !== null ? t('changes.discard_failed', { path: one }) : t('changes.discard_many_failed', { count: files.length }), answer);
}

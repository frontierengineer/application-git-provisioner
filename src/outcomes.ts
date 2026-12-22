import type { Result, ToastInput, WorkspaceFileChange } from '../../application';
import { type Translate, failedToast, sentence } from './text.ts';

// The paths a commit or a discard names for these files, each once: a
// renamed file by its path alone, Frontier taking the path it came from with
// it.
export function pathsOf(files: readonly Pick<WorkspaceFileChange, 'path'>[]): string[] {
  return [...new Set(files.map((file) => file.path))];
}

// Each changed file once, though Frontier gives a file staged and changed
// again twice, as what it is against the last commit: in conflict, gone from
// the workspace, or as it was staged.
export function filesOf(changes: readonly WorkspaceFileChange[]): WorkspaceFileChange[] {
  return pathsOf(changes).map((path) => {
    const ofPath = changes.filter((change) => change.path === path);
    const staged = ofPath.find((change) => change.staged);
    const kind = ofPath.find((change) => change.kind === 'conflicted')?.kind ?? ofPath.find((change) => !change.staged && change.kind === 'deleted')?.kind;
    const shown = staged ?? ofPath[0]!;
    return { ...shown, kind: kind ?? shown.kind, staged: staged !== undefined };
  });
}

// What the person is asked before these files are discarded: a renamed
// file's, among the changes of its path, says the file it came from comes
// back.
export function discardQuestion(t: Translate, files: readonly Pick<WorkspaceFileChange, 'path' | 'originalPath' | 'kind'>[]): string {
  const paths = pathsOf(files);
  if (paths.length !== 1) return t('changes.discard_chosen_message', { count: paths.length });
  const renamed = files.find((file) => file.kind === 'renamed' && file.originalPath !== null);
  if (renamed !== undefined) return t('changes.discard_renamed', { path: renamed.path, original: renamed.originalPath ?? '' });
  return t(files.every((file) => file.kind === 'untracked') ? 'changes.discard_untracked' : 'changes.discard_message', { path: paths[0]! });
}

// What came of a commit of `files`: a toast, counting a renamed file once
// though the commit holds both its paths, or what the message field says,
// where the message was what did not fit.
export type CommitOutcome = { toast: ToastInput } | { field: 'message'; text: string };

export function commitOutcome(t: Translate, name: string, answer: Result<{ hash: string; paths: string[] }>, files: readonly Pick<WorkspaceFileChange, 'path' | 'originalPath' | 'kind'>[] = []): CommitOutcome {
  if (answer.ok) {
    const hash = answer.value.hash.slice(0, 7);
    const { paths } = answer.value;
    const renamedFrom = new Set(files.filter((file) => file.kind === 'renamed' && file.originalPath !== null && paths.includes(file.path)).map((file) => file.originalPath));
    const count = paths.filter((path) => !renamedFrom.has(path)).length;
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

// What came of discarding the paths `files`. Git stopping after some were
// returned leaves the rest with their changes: the list, read again, shows
// which remain to discard again.
export function discardOutcome(t: Translate, files: readonly string[], answer: Result<{ discarded: number }>): ToastInput {
  const one = files.length === 1 ? files[0]! : null;
  if (answer.ok) {
    return { text: one !== null ? t('changes.discarded', { path: one }) : t('changes.discarded_many', { count: files.length }), tone: 'success', priority: 'low' };
  }
  const detail = answer.unavailable ? undefined : answer.detail;
  if (detail?.kind === 'partlyDiscarded') {
    const done = Array.isArray(detail.discarded) ? detail.discarded.filter((path) => typeof path === 'string').length : 0;
    return { text: [t('changes.partly_discarded', { done, count: files.length }), sentence(answer.message)].join(' '), tone: 'danger', priority: 'high' };
  }
  return failedToast(t, one !== null ? t('changes.discard_failed', { path: one }) : t('changes.discard_many_failed', { count: files.length }), answer);
}

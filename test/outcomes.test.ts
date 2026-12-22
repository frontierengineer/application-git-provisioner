import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { WorkspaceFileChange } from '../../application';
import { commitOutcome, discardOutcome, discardQuestion, filesOf, pathsOf } from '../src/outcomes.ts';
import { text } from '../src/text.ts';
import { parseDiff, withoutLines } from '../src/view/changes.ts';

const translations = JSON.parse(readFileSync(new URL('../translations.json', import.meta.url), 'utf8')) as { en: Record<string, string> };
const t = (token: string, values: Record<string, string | number> = {}) => text({ translate: (each: string, values: Record<string, string | number> = {}) => (translations.en[each] ?? each).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)) }, token, values);

test('each file is named by its path alone, once, a rename by its new path, as Frontier takes the path it came from with it', () => {
  const files: Omit<WorkspaceFileChange, 'staged'>[] = [
    { path: 'src/login.ts', originalPath: null, kind: 'modified' },
    { path: 'src/session.ts', originalPath: 'src/auth.ts', kind: 'renamed' },
    { path: 'src/session.ts', originalPath: null, kind: 'modified' },
    { path: 'src/copy.ts', originalPath: 'src/login.ts', kind: 'copied' },
  ];
  assert.deepEqual(pathsOf(files), ['src/login.ts', 'src/session.ts', 'src/copy.ts']);
});

test('a file staged and changed again is one file, shown as what it is against the last commit', () => {
  const file = (path: string, kind: WorkspaceFileChange['kind'], staged: boolean, originalPath: string | null = null): WorkspaceFileChange => ({ path, originalPath, kind, staged });
  assert.deepEqual(filesOf([
    file('src/login.ts', 'modified', true),
    file('src/login.ts', 'modified', false),
    file('src/new.ts', 'added', true),
    file('src/new.ts', 'modified', false),
    file('src/session.ts', 'renamed', true, 'src/auth.ts'),
    file('src/session.ts', 'modified', false),
    file('src/gone.ts', 'modified', true),
    file('src/gone.ts', 'deleted', false),
    file('src/merge.ts', 'modified', true),
    file('src/merge.ts', 'conflicted', false),
    file('notes.md', 'untracked', false),
  ]), [
    file('src/login.ts', 'modified', true),
    file('src/new.ts', 'added', true),
    file('src/session.ts', 'renamed', true, 'src/auth.ts'),
    file('src/gone.ts', 'deleted', true),
    file('src/merge.ts', 'conflicted', true),
    file('notes.md', 'untracked', false),
  ]);
});

test('a commit that succeeds says how many files it holds and its short hash', () => {
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: true, value: { hash: 'b'.repeat(40), paths: ['a.ts'] } }), { toast: { text: 'Committed 1 changed file in fix-login, as bbbbbbb.', tone: 'success', priority: 'low' } });
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: true, value: { hash: 'c'.repeat(40), paths: ['a.ts', 'b.ts'] } }), { toast: { text: 'Committed 2 changed files in fix-login, as ccccccc.', tone: 'success', priority: 'low' } });
  const renamed = [{ path: 'src/session.ts', originalPath: 'src/auth.ts', kind: 'renamed' as const }, { path: 'src/copy.ts', originalPath: 'src/login.ts', kind: 'copied' as const }];
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: true, value: { hash: 'd'.repeat(40), paths: ['src/session.ts', 'src/auth.ts'] } }, renamed), { toast: { text: 'Committed 1 changed file in fix-login, as ddddddd.', tone: 'success', priority: 'low' } }, 'a rename is one changed file, though the commit holds both its paths');
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: true, value: { hash: 'e'.repeat(40), paths: ['src/copy.ts', 'src/auth.ts'] } }, renamed), { toast: { text: 'Committed 2 changed files in fix-login, as eeeeeee.', tone: 'success', priority: 'low' } }, 'a path a renamed file came from counts where the renamed file was not committed');
});

test('a commit that failed stays, saying why, with try again only where trying again can help', () => {
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: false, retriable: true, message: 'the pre-commit hook exited with 1' }), {
    toast: { text: 'The commit in fix-login did not finish. The pre-commit hook exited with 1. Trying again can work.', tone: 'danger', priority: 'high' },
  }, 'a hook refusing, which can pass the next time, stays all the same: the person may have looked away while it ran');
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: false, retriable: false, message: 'There is nothing to commit.' }), {
    toast: { text: 'The commit in fix-login did not finish. There is nothing to commit.', tone: 'danger', priority: 'high' },
  });
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: false, retriable: false, message: 'src/gone.ts matches nothing', field: 'paths' }), {
    toast: { text: 'The commit in fix-login did not finish. src/gone.ts matches nothing.', tone: 'danger', priority: 'high' },
  });
});

test('a message refused is said by the message field, not in a toast', () => {
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: false, retriable: false, message: 'the message is empty', field: 'message' }), { field: 'message', text: 'The message is empty.' });
});

test('a commit whose worker was lost before it answered is not called failed: what changed, read again, shows whether git made it', () => {
  assert.deepEqual(commitOutcome(t, 'fix-login', { ok: false, unavailable: true, message: 'the worker Laptop was lost' }), {
    toast: { text: 'Whether the commit in fix-login finished is not known. The worker Laptop was lost. What changed shows here as it is now.', tone: 'warning', priority: 'high' },
  });
});

test('a discard says what it returned, or why it did not, and one cut short by git says how far it went', () => {
  assert.deepEqual(discardOutcome(t, ['src/login.ts'], { ok: true, value: { discarded: 1 } }), { text: 'Discarded the changes to src/login.ts.', tone: 'success', priority: 'low' });
  assert.deepEqual(discardOutcome(t, ['a.ts', 'b.ts'], { ok: true, value: { discarded: 2 } }), { text: 'Discarded the changes to 2 files.', tone: 'success', priority: 'low' });
  assert.deepEqual(discardOutcome(t, ['src/login.ts'], { ok: false, retriable: true, message: 'the index is locked' }), {
    text: 'The changes to src/login.ts were not discarded. The index is locked. Trying again can work.', tone: 'danger',
  }, 'git refusing before returning any can be tried again, and leaves by itself');
  assert.deepEqual(discardOutcome(t, ['a.ts', 'b.ts'], { ok: false, retriable: false, message: 'b.ts matches nothing', field: 'paths' }), {
    text: 'The changes to 2 files were not discarded. b.ts matches nothing.', tone: 'danger', priority: 'high',
  });
  assert.deepEqual(discardOutcome(t, ['a.ts', 'b.ts', 'c.ts'], { ok: false, retriable: false, message: 'unable to unlink c.ts', detail: { kind: 'partlyDiscarded', discarded: ['a.ts', 'b.ts'] } }), {
    text: 'Git stopped after discarding 2 of the 3 paths, and the rest keep their changes. Unable to unlink c.ts.', tone: 'danger', priority: 'high',
  });
  assert.deepEqual(discardOutcome(t, ['src/login.ts'], { ok: false, unavailable: true, message: 'the worker Laptop is offline' }), {
    text: 'The changes to src/login.ts were not discarded. The worker Laptop is offline.', tone: 'danger',
  });
});

test("a diff is read from its first hunk, each line by its sign", () => {
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n\\ No newline at end of file\n';
  assert.deepEqual(parseDiff(diff), [
    { sign: '@', line: '@@ -1,2 +1,2 @@' },
    { sign: ' ', line: ' one' },
    { sign: '-', line: '-two' },
    { sign: '+', line: '+three' },
    { sign: 'h', line: '\\ No newline at end of file' },
  ]);
  assert.deepEqual(parseDiff('Binary files /dev/null and b/logo.png differ\n'), []);
});

test('a diff with no lines says why: a binary file, a file renamed alone, renamed with its mode changed, or its mode alone', () => {
  assert.equal(t(withoutLines('diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n', true)), 'A binary file, so there are no lines to show.');
  assert.equal(t(withoutLines('diff --git a/src/auth.ts b/src/session.ts\nsimilarity index 100%\nrename from src/auth.ts\nrename to src/session.ts\n', false)), "No line changes, only the file's name.");
  assert.equal(t(withoutLines('diff --git a/run.sh b/go.sh\nold mode 100644\nnew mode 100755\nsimilarity index 100%\nrename from run.sh\nrename to go.sh\n', false)), "No line changes, only the file's name and mode.");
  assert.equal(t(withoutLines('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n', false)), "No line changes, only the file's mode.");
});

test('the person is asked of a renamed file that the file it came from comes back, staged or with more changes on top; of a file never committed that it goes; of several, how many', () => {
  const renamed = { path: 'src/session.ts', originalPath: 'src/auth.ts', kind: 'renamed' } as const;
  const changedOnTop = { path: 'src/session.ts', originalPath: null, kind: 'modified' } as const;
  assert.equal(discardQuestion(t, [renamed]), 'This brings back src/auth.ts in place of src/session.ts and throws away its changes. It cannot be undone.');
  assert.equal(discardQuestion(t, [changedOnTop, renamed]), 'This brings back src/auth.ts in place of src/session.ts and throws away its changes. It cannot be undone.');
  assert.equal(discardQuestion(t, [changedOnTop]), 'This returns src/session.ts to its last commit and throws away its changes. It cannot be undone.');
  assert.equal(discardQuestion(t, [{ path: 'notes.md', originalPath: null, kind: 'untracked' }]), 'This deletes notes.md, which was never committed. It cannot be undone.');
  assert.equal(discardQuestion(t, [{ path: 'src/copy.ts', originalPath: 'src/login.ts', kind: 'copied' }]), 'This returns src/copy.ts to its last commit and throws away its changes. It cannot be undone.');
  assert.equal(discardQuestion(t, [changedOnTop, renamed, { path: 'notes.md', originalPath: null, kind: 'untracked' }]), 'This returns the 2 chosen files to their last commit, deletes any that were never committed, and throws their changes away. It cannot be undone.');
});

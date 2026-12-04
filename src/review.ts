import type { BaseApplicationContext, Failure, SpawnedProcess, SubscriptionContext, Unavailable } from '../../application';
import { type CommitOutcome, type HeldWorktree, commitKey, heldKey } from './records.ts';
import { failure, text } from './text.ts';

type Answer<T> = T | Failure | Unavailable;

export type FileKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'conflicted' | 'type-changed';

export type ChangedFile = { path: string; originalPath: string | null; kind: FileKind; staged: boolean };

export type WorkspaceStatus = {
  workspace: HeldWorktree;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: ChangedFile[];
  lastCommit: CommitOutcome | null;
};

export type Commit = { hash: string; shortHash: string; author: string; at: number; subject: string };

// What commit-workspace publishes: `started` at once, a `step` as each part
// begins (each hook its own), then its outcome.
export type CommitMessage =
  | { state: 'started' }
  | { state: 'step'; step: string }
  | { state: 'committed'; commit: string; files: number }
  | { state: 'failed'; message: string };

const quiet = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
const maxDiffBytes = 400_000;
// A method answers within the 30 s a call waits, so each read is cut first.
const readTimeoutMilliseconds = 20_000;
// A commit runs the repository's hooks, which take as long as they take.
const commitTimeoutMilliseconds = 30 * 60 * 1000;

function t(context: BaseApplicationContext, token: string, values: Record<string, string | number> = {}): string {
  return text(context, token, values);
}

function firstLine(output: string): string {
  return (output.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? '').replace(/^(fatal|error):\s*/i, '');
}

async function workspaceOf(context: BaseApplicationContext, sessionId: unknown): Promise<Answer<HeldWorktree>> {
  if (typeof sessionId !== 'string' || sessionId === '') return failure(t(context, 'review.session_required'), false, 'sessionId');
  const record = await context.store.getJson<HeldWorktree>(heldKey(sessionId));
  if (!record.ok) return record;
  if (record.value === null) return failure(t(context, 'review.not_held'), false, 'sessionId');
  return record.value;
}

function refused(context: BaseApplicationContext, stdout: string, stderr: string, exitCode: number | null): Failure {
  if (/Author identity unknown|Please tell me who you are|empty ident name/i.test(stderr)) return failure(t(context, 'review.no_identity'), false);
  const reason = firstLine(stderr) || firstLine(stdout) || (exitCode === null ? t(context, 'review.git_stopped') : `exit code ${exitCode}`);
  return failure(t(context, 'review.git_failed', { reason }), false);
}

// A quick git command, run to completion on the workspace's worker.
async function git(context: BaseApplicationContext, workspace: HeldWorktree, args: string[], okCodes: readonly number[] = [0]): Promise<Answer<string>> {
  const ran = await context.workers.execute(workspace.workerId, { command: 'git', args, cwd: workspace.slotDirectory, environment: quiet, timeoutMilliseconds: readTimeoutMilliseconds });
  // A git that hangs is killed at the deadline, and said so before the call's
  // own wait runs out.
  if (!ran.ok && !ran.unavailable) return failure(t(context, ran.retriable ? 'review.git_could_not_run_again' : 'review.git_could_not_run', { command: `git ${args[0] ?? ''}`, reason: ran.message.replace(/\.$/, '') }), ran.retriable);
  if (!ran.ok) return ran;
  if (!okCodes.includes(ran.value.exitCode)) return refused(context, ran.value.stdout, ran.value.stderr, ran.value.exitCode);
  return ran.value.stdout;
}

async function drain(stream: AsyncIterable<Uint8Array>, into: Uint8Array[]): Promise<void> {
  for await (const chunk of stream) into.push(chunk);
}

function joined(chunks: readonly Uint8Array[]): string {
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join('') + decoder.decode();
}

// git's trace2 events, which it writes to standard error when asked: each hook
// it starts is a `child_start` event naming the hook. Every other line is
// git's own standard error, kept for the message of a failure.
export function readTrace(line: string): { hook: string | null; trace: boolean } {
  if (!line.startsWith('{"event":')) return { hook: null, trace: false };
  try {
    const event = JSON.parse(line) as { event?: unknown; child_class?: unknown; hook_name?: unknown };
    const hook = event.event === 'child_start' && event.child_class === 'hook' && typeof event.hook_name === 'string' ? event.hook_name : null;
    return { hook, trace: true };
  } catch {
    return { hook: null, trace: false };
  }
}

async function drainLines(stream: AsyncIterable<Uint8Array>, kept: string[], onHook: (hook: string) => Promise<void>): Promise<void> {
  const decoder = new TextDecoder();
  let pending = '';
  const take = async (line: string) => {
    const read = readTrace(line);
    if (read.hook !== null) await onHook(read.hook);
    if (!read.trace) kept.push(line);
  };
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = pending.indexOf('\n')) >= 0) {
      await take(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
    }
  }
  pending += decoder.decode();
  if (pending !== '') await take(pending);
}

// A git command that may run past a call's wait, such as a commit running the
// repository's hooks: spawned on the worker and followed to its exit, reached
// again when the connection to it drops. Each hook git starts is told to
// `onHook` as it starts, read from git's trace2 events on standard error.
async function gitLong(context: BaseApplicationContext, workspace: HeldWorktree, args: string[], onHook: (hook: string) => Promise<void> = async () => undefined): Promise<Answer<string>> {
  const environment = { ...quiet, GIT_TRACE2_EVENT: '2', GIT_TRACE2_EVENT_NESTING: '1' };
  const spawned = await context.workers.spawn(workspace.workerId, { command: 'git', args, cwd: workspace.slotDirectory, environment, timeoutMilliseconds: commitTimeoutMilliseconds });
  if (!spawned.ok) return spawned;
  let running: SpawnedProcess = spawned.value;
  for (let attempt = 0; ; attempt += 1) {
    const stdout: Uint8Array[] = [];
    const stderr: string[] = [];
    const [exited] = await Promise.all([running.exited, drain(running.stdout, stdout), drainLines(running.stderr, stderr, onHook)]);
    if (exited.ok) {
      const out = joined(stdout);
      if (exited.value.exitCode !== 0) return refused(context, out, stderr.join('\n'), exited.value.exitCode);
      return out;
    }
    if (exited.unavailable || !exited.retriable || attempt >= 5) return exited;
    const attached = await context.workers.attachProcess(workspace.workerId, running.id);
    if (!attached.ok) return attached;
    running = attached.value;
  }
}

const kinds: Record<string, FileKind> = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type-changed', U: 'conflicted' };

export function parseStatus(output: string): Pick<WorkspaceStatus, 'branch' | 'upstream' | 'ahead' | 'behind' | 'files'> {
  const entries = output.split('\0');
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: ChangedFile[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry === '') continue;
    if (entry.startsWith('## ')) {
      const header = entry.slice(3);
      const match = /^(.*?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(header);
      const name = match?.[1] ?? header;
      branch = name.startsWith('HEAD (no branch)') || name === 'HEAD' ? null : name.replace(/^No commits yet on /, '');
      upstream = match?.[2] ?? null;
      ahead = Number(/ahead (\d+)/.exec(match?.[3] ?? '')?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(match?.[3] ?? '')?.[1] ?? 0);
      continue;
    }
    const x = entry[0] ?? ' ';
    const y = entry[1] ?? ' ';
    const path = entry.slice(3);
    let originalPath: string | null = null;
    if (x === 'R' || x === 'C') {
      originalPath = entries[index + 1] ?? null;
      index += 1;
    }
    const conflicted = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    const kind: FileKind = x === '?' ? 'untracked' : conflicted ? 'conflicted' : kinds[x !== ' ' ? x : y] ?? 'modified';
    files.push({ path, originalPath, kind, staged: x !== ' ' && x !== '?' });
  }
  return { branch, upstream, ahead, behind, files };
}

export async function listWorkspaces(context: BaseApplicationContext): Promise<Answer<{ workspaces: HeldWorktree[] }>> {
  const keys = await context.store.list('held/');
  if (!keys.ok) return keys;
  const workspaces: HeldWorktree[] = [];
  for (const key of keys.value) {
    const record = await context.store.getJson<HeldWorktree>(key);
    if (!record.ok) return record;
    if (record.value) workspaces.push(record.value);
  }
  workspaces.sort((a, b) => b.takenAt - a.takenAt);
  return { workspaces };
}

export async function workspaceStatus(context: BaseApplicationContext, input: Record<string, unknown>): Promise<Answer<WorkspaceStatus>> {
  const workspace = await workspaceOf(context, input.sessionId);
  if ('ok' in workspace) return workspace;
  const status = await git(context, workspace, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--branch']);
  if (typeof status !== 'string') return status;
  const lastCommit = await context.store.getJson<CommitOutcome>(commitKey(workspace.sessionId));
  return { workspace, ...parseStatus(status), lastCommit: lastCommit.ok ? lastCommit.value : null };
}

export async function workspaceDiff(context: BaseApplicationContext, input: Record<string, unknown>): Promise<Answer<{ diff: string; truncated: boolean; binary: boolean }>> {
  const workspace = await workspaceOf(context, input.sessionId);
  if ('ok' in workspace) return workspace;
  if (typeof input.path !== 'string' || input.path === '') return failure(t(context, 'review.path_required'), false, 'path');
  const path = input.path;
  const untracked = await git(context, workspace, ['ls-files', '--others', '--exclude-standard', '--', path]);
  if (typeof untracked !== 'string') return untracked;
  const diff = untracked.trim() !== ''
    ? await git(context, workspace, ['diff', '--no-index', '--no-color', '--', '/dev/null', path], [0, 1])
    : await git(context, workspace, ['diff', '--no-color', '--find-renames', 'HEAD', '--', path]);
  if (typeof diff !== 'string') return diff;
  const binary = !diff.includes('\n@@') && /^Binary files .* differ$/m.test(diff);
  return diff.length > maxDiffBytes ? { diff: diff.slice(0, maxDiffBytes), truncated: true, binary } : { diff, truncated: false, binary };
}

export async function workspaceLog(context: BaseApplicationContext, input: Record<string, unknown>): Promise<Answer<{ commits: Commit[] }>> {
  const workspace = await workspaceOf(context, input.sessionId);
  if ('ok' in workspace) return workspace;
  const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(200, Math.floor(input.limit)) : 30;
  const log = await git(context, workspace, ['log', `-n${limit}`, '--format=%H%x1f%h%x1f%an%x1f%at%x1f%s%x1e']);
  if (typeof log !== 'string') return log;
  const commits = log.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [hash = '', shortHash = '', author = '', at = '0', subject = ''] = record.split('\x1f');
    return { hash, shortHash, author, at: Number(at) * 1000, subject };
  });
  return { commits };
}

function paths(input: Record<string, unknown>): string[] | null {
  if (input.paths === undefined) return [];
  if (!Array.isArray(input.paths) || !input.paths.every((path) => typeof path === 'string' && path !== '')) return null;
  return input.paths as string[];
}

async function commit(context: BaseApplicationContext, workspace: HeldWorktree, message: string, chosen: string[], step: (text: string) => Promise<void>): Promise<Answer<{ commit: string; files: number }>> {
  await step(t(context, 'review.step_adding'));
  const added = await gitLong(context, workspace, ['add', '-A', '--', ...(chosen.length > 0 ? chosen : ['.'])]);
  if (typeof added !== 'string') return added;
  const staged = await git(context, workspace, ['diff', '--cached', '--name-only', '-z']);
  if (typeof staged !== 'string') return staged;
  const files = staged.split('\0').filter(Boolean).length;
  if (files === 0) return failure(t(context, 'review.nothing_to_commit'), false);
  await step(t(context, 'review.step_committing'));
  const committed = await gitLong(context, workspace, ['commit', '--quiet', '-m', message], (hook) => step(t(context, 'review.step_hook', { hook })));
  if (typeof committed !== 'string') return committed;
  const head = await git(context, workspace, ['rev-parse', 'HEAD']);
  if (typeof head !== 'string') return head;
  return { commit: head.trim(), files };
}

// Commits as a publication, since the repository's hooks may run past a call's
// wait: `started` at once, a step as it adds, as it commits, and as each of
// the repository's hooks starts, then `committed` or `failed`. The commit runs to its
// end when the subscriber leaves, and its outcome is kept for workspace-status.
export async function commitWorkspace(context: SubscriptionContext<CommitMessage>, input: Record<string, unknown>): Promise<Answer<void>> {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (message === '') return failure(t(context, 'review.message_required'), false, 'message');
  const chosen = paths(input);
  if (chosen === null) return failure(t(context, 'review.paths_shape'), false, 'paths');
  const workspace = await workspaceOf(context, input.sessionId);
  if ('ok' in workspace) return workspace;
  const key = commitKey(workspace.sessionId);
  const kept = await context.store.putJson({ key, value: { state: 'committing', at: Date.now() } satisfies CommitOutcome });
  if (!kept.ok) return kept;
  void (async () => {
    await context.subscription.publish({ state: 'started' });
    const outcome = await commit(context, workspace, message, chosen, async (step) => {
      await context.subscription.publish({ state: 'step', step });
    });
    const ended: CommitMessage = 'ok' in outcome ? { state: 'failed', message: outcome.message } : { state: 'committed', ...outcome };
    const recorded = await context.store.putJson({ key, value: { ...ended, at: Date.now() } satisfies CommitOutcome });
    if (!recorded.ok) void context.logger.warn('The outcome of a commit was not kept', { sessionId: workspace.sessionId, reason: recorded.message });
    await context.subscription.publish(ended);
    context.subscription.end();
  })();
}

export async function discardChanges(context: BaseApplicationContext, input: Record<string, unknown>): Promise<Answer<{ discarded: number }>> {
  const chosen = paths(input);
  if (chosen === null || chosen.length === 0) return failure(t(context, 'review.paths_required'), false, 'paths');
  const status = await workspaceStatus(context, input);
  if ('ok' in status) return status;
  const wanted = new Set(chosen);
  const files = status.files.filter((file) => wanted.has(file.path));
  const untracked = files.filter((file) => file.kind === 'untracked').map((file) => file.path);
  const tracked = files.filter((file) => file.kind !== 'untracked');
  if (untracked.length > 0) {
    const cleaned = await git(context, status.workspace, ['clean', '-f', '--', ...untracked]);
    if (typeof cleaned !== 'string') return cleaned;
  }
  const added = tracked.filter((file) => file.kind === 'added').map((file) => file.path);
  if (added.length > 0) {
    const removed = await git(context, status.workspace, ['rm', '-f', '--quiet', '--', ...added]);
    if (typeof removed !== 'string') return removed;
  }
  const restore = tracked.filter((file) => file.kind !== 'added').flatMap((file) => (file.originalPath ? [file.path, file.originalPath] : [file.path]));
  if (restore.length > 0) {
    const restored = await git(context, status.workspace, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...restore]);
    if (typeof restored !== 'string') return restored;
  }
  return { discarded: files.length };
}

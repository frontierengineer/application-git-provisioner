import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type {
  Failure,
  ProvisionedSlots,
  ProvisionedWorkspace,
  ProvisionerMeasureInput,
  ProvisionerProvisionInput,
  ProvisionerReleaseInput,
  ProvisionerTakeInput,
  ProvisionerTeardownInput,
  Slot,
  SlotDisplayEntry,
  SlotsLeft,
  Unavailable,
  WorkspaceMeasure,
  WorkspaceProvisionerContext,
  WorkspaceProvisionerImplementation,
} from '../../application';
import { git, gitOk, runGit } from './git.ts';
import { failure, text } from './text.ts';
import { type HeldWorktree, commitKey, heldKey } from './records.ts';

export interface Settings {
  repository: string;
  base: string;
  branchPrefix: string;
  poolRoot: string;
}

interface Worktree {
  path: string;
  head: string | null;
  branch: string | null;
}

const committer = {
  GIT_AUTHOR_NAME: 'Frontier',
  GIT_AUTHOR_EMAIL: 'frontier@localhost',
  GIT_COMMITTER_NAME: 'Frontier',
  GIT_COMMITTER_EMAIL: 'frontier@localhost',
};

// The trailer that marks a commit Frontier made of a session's uncommitted
// work as it released its worktree, undone when a session takes the branch
// again.
export const workInProgressTrailer = 'Frontier-Work-In-Progress';

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

export function settingsOf(workspace: ProvisionedWorkspace): Settings | null {
  const value = (key: string) => {
    const raw = workspace.configuration[key];
    return typeof raw === 'string' ? raw.trim() : '';
  };
  const repositoryText = value('repository');
  if (repositoryText === '') return null;
  const repository = resolve(expandHome(repositoryText));
  const pool = value('poolDirectory');
  return {
    repository,
    base: value('base'),
    branchPrefix: workspace.configuration.branchPrefix === undefined ? 'frontier/' : value('branchPrefix'),
    poolRoot: pool === '' ? join(dirname(repository), '.frontier-worktrees', basename(repository)) : resolve(expandHome(pool)),
  };
}

export function branchFor(prefix: string, name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .split('/')
    .map((segment) => segment.replace(/^[.-]+|[.]+$/g, '').replace(/\.lock$/i, '-lock').replace(/\.{2,}/g, '.'))
    .filter((segment) => segment.length > 0)
    .join('/')
    .replace(/-{2,}/g, '-');
  const safe = cleaned.length > 0 ? cleaned : `workspace-${createHash('sha1').update(name).digest('hex').slice(0, 10)}`;
  return `${prefix}${safe}`;
}

export async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

function inside(root: string, path: string): boolean {
  const between = relative(root, path);
  return between !== '' && !between.startsWith('..') && !isAbsolute(between);
}

function overlaps(a: string, b: string): boolean {
  return a === b || inside(a, b) || inside(b, a);
}

export function parseWorktrees(porcelain: string): Worktree[] {
  const worktrees: Worktree[] = [];
  let current: Worktree | null = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), head: null, branch: null };
      worktrees.push(current);
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  return worktrees;
}

// measure() answers within a call's wait, so a worktree too large to measure
// in this long is reported with no size.
const measureTimeoutMilliseconds = 10_000;

async function directorySizeBytes(path: string): Promise<number | null> {
  if (!existsSync(path)) return null;
  return new Promise((done) => {
    const child = spawn('du', ['-sk', path], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const deadline = setTimeout(() => child.kill('SIGKILL'), measureTimeoutMilliseconds);
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    child.on('error', () => {
      clearTimeout(deadline);
      done(null);
    });
    child.on('close', (code) => {
      clearTimeout(deadline);
      const kib = Number(out.split('\t')[0]);
      done(code === null || !Number.isFinite(kib) || kib < 0 ? null : kib * 1024);
    });
  });
}

class Mutex {
  private tails = new Map<string, Promise<void>>();
  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((done) => (release = done));
    const tail = previous.then(() => next);
    this.tails.set(key, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

type Answer<T> = T | Failure | Unavailable;

// measure() answers within a call's wait.
const checkTimeoutMilliseconds = 10_000;

export function createGitWorktreeProvisioner(context: WorkspaceProvisionerContext): WorkspaceProvisionerImplementation {
  const mutex = new Mutex();
  const t = (token: string, values: Record<string, string | number> = {}) => text(context, token, values);

  const settingsOrFailure = (workspace: ProvisionedWorkspace): Settings | Failure =>
    settingsOf(workspace) ?? failure(t('error.repository_required'), false, 'repository');

  const isRepository = async (path: string) => existsSync(path) && (await gitOk(['rev-parse', '--is-inside-work-tree'], { cwd: path, timeoutMilliseconds: checkTimeoutMilliseconds }));

  // Frontier assumes git on a worker but never installs it, so the
  // Provisioner says so itself before git's absence reads as anything else.
  const gitMissing = async (): Promise<Failure | null> => {
    const run = await runGit(['--version'], { cwd: tmpdir(), timeoutMilliseconds: checkTimeoutMilliseconds });
    return run.code === null && /ENOENT/.test(run.stderr) ? failure(t('error.git_missing'), false) : null;
  };

  // Never clones: a directory with no repository is given a new one, its
  // first commit a README saying why, and the person's files left as they are.
  async function ensureRepository(settings: Settings): Promise<Failure | null> {
    const noGit = await gitMissing();
    if (noGit) return noGit;
    if (await isRepository(settings.repository)) return null;
    await mkdir(settings.repository, { recursive: true });
    const existing = new Set(await readdir(settings.repository));
    const readme = existing.has('README.md') ? 'FRONTIER-README.md' : 'README.md';
    await git(['init', '--quiet'], { cwd: settings.repository });
    await writeFile(join(settings.repository, readme), t('readme.text', { repository: settings.repository }));
    await git(['add', '--', readme], { cwd: settings.repository });
    await git(['commit', '--quiet', '--no-verify', '-m', t('readme.commit')], { cwd: settings.repository, env: committer });
    void context.logger.info('Made a repository where there was none', { repository: settings.repository });
    return null;
  }

  async function worktreesOf(repository: string): Promise<Worktree[]> {
    const worktrees = parseWorktrees(await git(['worktree', 'list', '--porcelain'], { cwd: repository }));
    return Promise.all(worktrees.map(async (worktree) => ({ ...worktree, path: await canonical(worktree.path) })));
  }

  async function revision(repository: string, name: string): Promise<string | null> {
    const run = await runGit(['rev-parse', '--verify', '--quiet', `${name}^{commit}`], { cwd: repository });
    return run.code === 0 ? run.stdout.trim() : null;
  }

  async function startPoint(settings: Settings): Promise<string | Failure> {
    if (settings.base !== '') {
      return (await revision(settings.repository, settings.base))
        ?? failure(t('error.unknown_base', { base: settings.base, repository: settings.repository }), false, 'base');
    }
    return (await revision(settings.repository, 'HEAD')) ?? failure(t('error.empty_repository', { repository: settings.repository }), false, 'repository');
  }

  async function isDirty(directory: string): Promise<boolean> {
    const status = await git(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: directory });
    return status.trim().length > 0;
  }

  async function currentBranch(directory: string): Promise<string | null> {
    const run = await runGit(['symbolic-ref', '--short', '--quiet', 'HEAD'], { cwd: directory });
    return run.code === 0 ? run.stdout.trim() : null;
  }

  // Every uncommitted change, untracked files included, as one marked commit
  // on the branch checked out, so nothing is lost and the next session on the
  // branch has it back.
  async function keepWork(directory: string, name: string): Promise<void> {
    for (const step of [['rebase', '--quit'], ['cherry-pick', '--quit'], ['am', '--quit'], ['merge', '--quit']]) await runGit(step, { cwd: directory });
    await git(['add', '-A', '.'], { cwd: directory });
    await git(['commit', '--quiet', '--no-verify', '-m', `${t('wip.subject', { name })}\n\n${workInProgressTrailer}: ${name}`], { cwd: directory, env: committer });
  }

  // Work found in a worktree as it is taken, left there by a session that
  // never released it: kept on its branch, or on a branch of its own when
  // it was on none.
  async function keepLeftovers(settings: Settings, directory: string): Promise<void> {
    if (!(await isDirty(directory))) return;
    let branch = await currentBranch(directory);
    if (branch === null) {
      branch = branchFor(settings.branchPrefix, `leftover-${basename(directory)}-${Date.now()}`);
      await git(['checkout', '--quiet', '-b', branch], { cwd: directory });
    }
    await keepWork(directory, branch);
    void context.logger.warn('Kept uncommitted work left in a worktree', { directory, branch });
  }

  async function isWorkInProgress(directory: string): Promise<boolean> {
    const message = await runGit(['log', '-1', '--format=%B'], { cwd: directory });
    const parent = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD^'], { cwd: directory });
    return message.code === 0 && parent.code === 0 && new RegExp(`^${workInProgressTrailer}: `, 'm').test(message.stdout);
  }

  function gitFailure(token: string, values: Record<string, string>, error: unknown): Failure {
    const reason = error instanceof Error ? error.message : String(error);
    return failure(t(token, { ...values, reason }), true);
  }

  async function display(directory: string, branch: string | null): Promise<SlotDisplayEntry[]> {
    const commit = (await git(['rev-parse', '--short', 'HEAD'], { cwd: directory })).trim();
    return [
      { label: t('display.worktree'), value: basename(directory) },
      { label: t('display.branch'), value: branch ?? t('display.free') },
      { label: t('display.commit'), value: commit },
    ];
  }

  async function shownOrPlain(directory: string): Promise<SlotDisplayEntry[]> {
    try {
      return await display(directory, await currentBranch(directory));
    } catch {
      return [{ label: t('display.worktree'), value: basename(directory) }];
    }
  }

  async function poolRoot(settings: Settings): Promise<string | Failure> {
    const root = await canonical(settings.poolRoot);
    return overlaps(root, await canonical(settings.repository))
      ? failure(t('error.pool_overlap', { root, repository: settings.repository }), false, 'poolDirectory')
      : root;
  }

  async function provision(input: ProvisionerProvisionInput): Promise<Answer<ProvisionedSlots>> {
    const settings = settingsOrFailure(input.workspace);
    if ('ok' in settings) return settings;
    return mutex.run(settings.repository, async () => {
      const kept: Slot[] = [];
      const fresh: string[] = [];
      let handedInDone = 0;
      try {
        const missing = await ensureRepository(settings);
        if (missing) return missing;
        const root = await poolRoot(settings);
        if (typeof root !== 'string') return root;
        const start = await startPoint(settings);
        if (typeof start !== 'string') return start;
        await git(['worktree', 'prune'], { cwd: settings.repository });
        await mkdir(root, { recursive: true });
        const wanted = Math.max(input.slotCount ?? 1, 1);
        const registered = new Map((await worktreesOf(settings.repository)).map((worktree) => [worktree.path, worktree]));
        const ready = async (directory: string, found: boolean): Promise<boolean> => {
          const path = await canonical(directory);
          const worktree = registered.get(path);
          if (worktree && existsSync(path)) {
            if (found && worktree.branch !== null && !(await isDirty(path))) await git(['checkout', '--quiet', '--detach'], { cwd: path });
            return true;
          }
          if (existsSync(path) && (await readdir(path)).length > 0) {
            void context.logger.warn('A directory where a worktree goes holds files, so it is left alone', { directory: path });
            return false;
          }
          await git(['worktree', 'add', '--quiet', '--detach', path, start], { cwd: settings.repository });
          registered.set(path, { path, head: start, branch: null });
          return true;
        };
        for (const slot of input.slots) {
          if (await ready(slot.slotDirectory, false)) kept.push({ slotDirectory: slot.slotDirectory, display: await display(slot.slotDirectory, await currentBranch(slot.slotDirectory)) });
          handedInDone += 1;
        }
        const used = new Set(await Promise.all(kept.map((slot) => canonical(slot.slotDirectory))));
        for (let number = 1; kept.length + fresh.length < wanted; number += 1) {
          const directory = join(root, `slot-${number}`);
          if (used.has(directory)) continue;
          if (!(await ready(directory, true))) continue;
          used.add(directory);
          fresh.push(directory);
        }
        const made = await Promise.all(fresh.map(async (directory) => ({ slotDirectory: directory, display: await display(directory, await currentBranch(directory)) })));
        return { slots: [...kept, ...made] };
      } catch (error) {
        const failed = gitFailure('error.provision_failed', { repository: settings.repository }, error);
        if (fresh.length === 0) return failed;
        const standing = [...kept, ...input.slots.slice(handedInDone)];
        for (const directory of fresh) standing.push({ slotDirectory: directory, display: await shownOrPlain(directory) });
        return { slots: standing, problem: failed.message };
      }
    });
  }

  async function take(input: ProvisionerTakeInput): Promise<Answer<Slot>> {
    const settings = settingsOrFailure(input.workspace);
    if ('ok' in settings) return settings;
    const directory = input.slot.slotDirectory;
    const branch = branchFor(settings.branchPrefix, input.holder.name);
    return mutex.run(settings.repository, async () => {
      try {
        const noGit = await gitMissing();
        if (noGit) return noGit;
        if (!existsSync(directory) || !(await isRepository(directory))) return failure(t('error.worktree_gone', { path: directory }), false);
        if (!(await gitOk(['check-ref-format', '--branch', branch], { cwd: settings.repository }))) {
          return failure(t('error.bad_branch', { branch }), false);
        }
        const here = await canonical(directory);
        const holder = (await worktreesOf(settings.repository)).find((worktree) => worktree.branch === branch && worktree.path !== here);
        if (holder) return failure(t('error.branch_elsewhere', { branch, path: holder.path }), false);
        await keepLeftovers(settings, directory);
        const exists = await gitOk(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: settings.repository });
        if (exists) {
          await git(['checkout', '--quiet', branch], { cwd: directory });
        } else {
          const start = await startPoint(settings);
          if (typeof start !== 'string') return start;
          await git(['checkout', '--quiet', '-b', branch, start], { cwd: directory });
        }
        if (await isWorkInProgress(directory)) await git(['reset', '--quiet', '--mixed', 'HEAD~1'], { cwd: directory });
        const record: HeldWorktree = {
          sessionId: input.holder.sessionId,
          workName: input.holder.name,
          branch,
          workerId: context.currentWorker.id,
          slotDirectory: directory,
          repository: settings.repository,
          workspaceId: input.workspace.id,
          takenAt: Date.now(),
        };
        const remembered = await context.store.putJson({ key: heldKey(input.holder.sessionId), value: record });
        if (!remembered.ok) void context.logger.warn('The held worktree was not recorded for review', { sessionId: input.holder.sessionId, reason: remembered.message });
        return { slotDirectory: directory, display: await display(directory, branch) };
      } catch (error) {
        return gitFailure('error.take_failed', { name: input.holder.name, path: directory }, error);
      }
    });
  }

  async function release(input: ProvisionerReleaseInput): Promise<Answer<void>> {
    const directory = input.slot.slotDirectory;
    const forget = async () => {
      await context.store.delete(heldKey(input.holder.sessionId));
      await context.store.delete(commitKey(input.holder.sessionId));
    };
    if (directory === '' || !existsSync(directory)) {
      await forget();
      return;
    }
    const settings = settingsOrFailure(input.workspace);
    if ('ok' in settings) return settings;
    return mutex.run(settings.repository, async () => {
      try {
        if (await isDirty(directory)) {
          if ((await currentBranch(directory)) === null) {
            await git(['checkout', '--quiet', '-b', branchFor(settings.branchPrefix, `${input.holder.name}-detached-${Date.now()}`)], { cwd: directory });
          }
          await keepWork(directory, input.holder.name);
        }
        await git(['checkout', '--quiet', '--detach'], { cwd: directory });
        await forget();
      } catch (error) {
        return gitFailure('error.release_failed', { path: directory }, error);
      }
    });
  }

  async function teardown(input: ProvisionerTeardownInput): Promise<Answer<void | SlotsLeft>> {
    const settings = settingsOrFailure(input.workspace);
    if ('ok' in settings) return settings;
    if (!(await isRepository(settings.repository))) return;
    return mutex.run(settings.repository, async (): Promise<Answer<void | SlotsLeft>> => {
      let removed = 0;
      try {
        const root = await poolRoot(settings);
        if (typeof root !== 'string') return root;
        await runGit(['worktree', 'prune'], { cwd: settings.repository });
        const registered = new Set((await worktreesOf(settings.repository)).map((worktree) => worktree.path));
        const removable: string[] = [];
        const dirty: string[] = [];
        for (const slot of input.slots) {
          const path = await canonical(slot.slotDirectory);
          if (!registered.has(path) || !existsSync(path)) continue;
          if (await isDirty(path)) dirty.push(path);
          else removable.push(path);
        }
        if (dirty.length > 0) return failure(t('error.teardown_dirty', { paths: dirty.join(', ') }), false);
        for (const path of removable) {
          await git(['worktree', 'remove', '--force', path], { cwd: settings.repository });
          removed += 1;
        }
        await runGit(['worktree', 'prune'], { cwd: settings.repository });
        if (existsSync(root) && (await readdir(root)).length === 0) {
          await rmdir(root);
          const parent = dirname(root);
          if (basename(parent) === '.frontier-worktrees' && (await readdir(parent)).length === 0) await rmdir(parent);
        }
      } catch (error) {
        const failed = gitFailure('error.teardown_failed', { repository: settings.repository }, error);
        if (removed === 0) return failed;
        return { slots: input.slots.filter((slot) => existsSync(slot.slotDirectory)), problem: failed.message };
      }
    });
  }

  async function newestChange(directory: string): Promise<number | null> {
    const status = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: directory, timeoutMilliseconds: checkTimeoutMilliseconds });
    let newest: number | null = null;
    for (const entry of status.stdout.split('\0')) {
      const path = entry.slice(3);
      if (path === '') continue;
      try {
        const info = await stat(join(directory, path));
        newest = Math.max(newest ?? 0, info.mtimeMs);
      } catch {
        continue;
      }
    }
    return newest === null ? null : Math.round(newest);
  }

  async function measure(input: ProvisionerMeasureInput): Promise<Answer<WorkspaceMeasure>> {
    const directory = input.slot.slotDirectory;
    if (directory === '' || !existsSync(directory)) return { sizeBytes: null, lastUsedAt: null };
    const tip = await runGit(['log', '-1', '--format=%ct'], { cwd: directory, timeoutMilliseconds: checkTimeoutMilliseconds });
    const seconds = Number(tip.stdout.trim());
    const committed = tip.code === 0 && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
    const changed = await newestChange(directory);
    const times = [committed, changed].filter((time): time is number => time !== null);
    return { sizeBytes: await directorySizeBytes(directory), lastUsedAt: times.length > 0 ? Math.max(...times) : null };
  }

  return { provision, take, release, teardown, measure };
}

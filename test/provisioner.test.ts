import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Failure, ProvisionedSlots, Slot, WorkspaceProvisionerImplementation } from '../../application';
import { registration } from '../worker.ts';
import { branchFor } from '../src/provisioner.ts';
import { fakeContext, makeRepository, sh, workspace } from './context.ts';

function provisioner(): { impl: WorkspaceProvisionerImplementation; base: string; repository: string; logs: { level: string; message: string }[]; stored: (key: string) => unknown } {
  const { context, base, logs } = fakeContext();
  const impl = registration.workspaceProvisioner.mount(context);
  assert.ok(!('ok' in impl));
  const stored = (key: string) => (context.store as unknown as { peek(key: string): unknown }).peek(key);
  return { impl: impl as WorkspaceProvisionerImplementation, base, repository: makeRepository(base), logs, stored };
}

function failureOf(answer: unknown): Failure {
  assert.ok(answer && typeof answer === 'object' && 'ok' in answer && answer.ok === false && !('unavailable' in answer && answer.unavailable), `expected a failure, got ${JSON.stringify(answer)}`);
  return answer as Failure;
}

function slotOf(answer: unknown): Slot {
  assert.ok(answer && typeof answer === 'object' && 'slotDirectory' in answer, `expected a slot, got ${JSON.stringify(answer)}`);
  return answer as Slot;
}

function slotsOf(answer: unknown): Slot[] {
  assert.ok(answer && typeof answer === 'object' && 'slots' in answer, `expected slots, got ${JSON.stringify(answer)}`);
  return (answer as ProvisionedSlots).slots;
}

const holder = (name: string, sessionId = `session-${name}`) => ({ sessionId, name });

async function provisioned(impl: WorkspaceProvisionerImplementation, configuration: Record<string, string>, slotCount: number, slots: Slot[] = []): Promise<Slot[]> {
  return slotsOf(await impl.provision({ workspace: workspace(configuration), slotCount, slots }));
}

test('provision makes every worktree ahead of any session, detached at the base, and called again makes only what is missing', async () => {
  const { impl, base, repository } = provisioner();
  const slots = await provisioned(impl, { repository }, 3);
  assert.deepEqual(slots.map((slot) => slot.slotDirectory), [1, 2, 3].map((number) => join(base, '.frontier-worktrees', 'project', `slot-${number}`)));
  for (const slot of slots) {
    assert.equal(sh(slot.slotDirectory, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD');
    assert.equal(readFileSync(join(slot.slotDirectory, 'a.txt'), 'utf8'), 'one\n');
  }
  assert.deepEqual(slots[0]?.display.map((entry) => [entry.label, entry.value.length > 0]), [['Worktree', true], ['Branch', true], ['Commit', true]]);
  assert.equal(slots[0]?.display[1]?.value, 'Free');
  writeFileSync(join(slots[0]!.slotDirectory, 'kept.txt'), 'never removed\n');
  const raised = await provisioned(impl, { repository }, 5, slots);
  assert.deepEqual(raised.slice(0, 3).map((slot) => slot.slotDirectory), slots.map((slot) => slot.slotDirectory));
  assert.equal(raised.length, 5);
  assert.equal(readFileSync(join(slots[0]!.slotDirectory, 'kept.txt'), 'utf8'), 'never removed\n');
  const again = await provisioned(impl, { repository }, 5, raised);
  assert.deepEqual(again.map((slot) => slot.slotDirectory), raised.map((slot) => slot.slotDirectory));
});

test('provision takes a worktree already where a slot goes as that slot, and leaves a directory of other files alone', async () => {
  const { impl, base, repository } = provisioner();
  const root = join(base, '.frontier-worktrees', 'project');
  mkdirSync(root, { recursive: true });
  sh(repository, 'git', 'worktree', 'add', '-q', '-b', 'frontier/old', join(root, 'slot-1'));
  mkdirSync(join(root, 'slot-2'));
  writeFileSync(join(root, 'slot-2', 'mine.txt'), 'a person\'s file\n');
  const slots = await provisioned(impl, { repository }, 2);
  assert.deepEqual(slots.map((slot) => slot.slotDirectory), [join(root, 'slot-1'), join(root, 'slot-3')]);
  assert.equal(sh(join(root, 'slot-1'), 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD', 'a clean worktree found there is detached');
  assert.ok(sh(repository, 'git', 'rev-parse', 'refs/heads/frontier/old'), 'its branch stays');
  assert.equal(readFileSync(join(root, 'slot-2', 'mine.txt'), 'utf8'), 'a person\'s file\n');
});

test('a directory with no repository is given one, its first commit a README saying why, and nothing is cloned', async () => {
  const { impl, base } = provisioner();
  const empty = join(base, 'fresh');
  const slots = await provisioned(impl, { repository: empty }, 1);
  assert.equal(slots.length, 1);
  assert.match(readFileSync(join(empty, 'README.md'), 'utf8'), /Frontier made this repository at .*fresh because a git workspace was set up here[\s\S]*clone the repository you want in its place/);
  assert.equal(sh(empty, 'git', 'log', '--format=%s').trim(), 'Make a repository for Frontier');
  assert.equal(existsSync(join(slots[0]!.slotDirectory, 'README.md')), true);

  const withFiles = join(base, 'notes');
  mkdirSync(withFiles);
  writeFileSync(join(withFiles, 'README.md'), 'mine\n');
  await provisioned(impl, { repository: withFiles }, 1);
  assert.equal(readFileSync(join(withFiles, 'README.md'), 'utf8'), 'mine\n');
  assert.equal(sh(withFiles, 'git', 'ls-files').trim(), 'FRONTIER-README.md');
  assert.equal(failureOf(await impl.provision({ workspace: workspace({}), slotCount: 1, slots: [] })).field, 'repository');
});

test('take puts a session on its own branch from the base, and release keeps its uncommitted work as a marked commit that the next take undoes', async () => {
  const { impl, repository, stored } = provisioner();
  sh(repository, 'git', 'checkout', '-q', '-b', 'release');
  writeFileSync(join(repository, 'release.txt'), 'r\n');
  sh(repository, 'git', 'add', '-A');
  sh(repository, 'git', 'commit', '-q', '-m', 'release');
  sh(repository, 'git', 'checkout', '-q', 'main');
  const configuration = { repository, base: 'release' };
  const [first, second] = await provisioned(impl, configuration, 2);
  const taken = slotOf(await impl.take({ workspace: workspace(configuration), slot: first!, holder: holder('feature-x') }));
  assert.equal(taken.slotDirectory, first!.slotDirectory);
  assert.equal(sh(taken.slotDirectory, 'git', 'symbolic-ref', '--short', 'HEAD').trim(), 'frontier/feature-x');
  assert.equal(taken.display[1]?.value, 'frontier/feature-x');
  assert.equal(existsSync(join(taken.slotDirectory, 'release.txt')), true, 'a new branch starts from the base');
  assert.deepEqual({ ...(stored('held/session-feature-x') as Record<string, unknown>), takenAt: 0 }, {
    sessionId: 'session-feature-x',
    workName: 'feature-x',
    branch: 'frontier/feature-x',
    workerId: 'worker-1',
    slotDirectory: taken.slotDirectory,
    repository,
    workspaceId: 'workspace-1',
    takenAt: 0,
  });

  sh(taken.slotDirectory, 'git', 'commit', '-q', '--allow-empty', '-m', 'agent work');
  const committedTip = sh(taken.slotDirectory, 'git', 'rev-parse', 'HEAD').trim();
  writeFileSync(join(taken.slotDirectory, 'a.txt'), 'three\n');
  writeFileSync(join(taken.slotDirectory, 'untracked.txt'), 'u\n');
  rmSync(join(taken.slotDirectory, 'b.txt'));
  mkdirSync(join(taken.slotDirectory, 'node_modules'));
  writeFileSync(join(taken.slotDirectory, 'node_modules', 'ignored.js'), 'x');
  assert.equal(await impl.release({ workspace: workspace(configuration), slot: taken, holder: holder('feature-x') }), undefined);
  assert.equal(stored('held/session-feature-x'), undefined);
  assert.equal(sh(taken.slotDirectory, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD', 'the worktree is detached, so the branch is free');
  assert.equal(sh(taken.slotDirectory, 'git', 'status', '--porcelain').trim(), '');
  const marked = sh(repository, 'git', 'log', '-1', '--format=%B', 'frontier/feature-x');
  assert.match(marked, /^Work in progress of feature-x, kept by Frontier\n\nFrontier-Work-In-Progress: feature-x/);
  assert.equal(sh(repository, 'git', 'rev-parse', 'frontier/feature-x^').trim(), committedTip);
  assert.equal(sh(repository, 'git', 'show', 'frontier/feature-x:untracked.txt'), 'u\n');

  const back = slotOf(await impl.take({ workspace: workspace(configuration), slot: second!, holder: holder('feature-x', 'session-later') }));
  assert.equal(back.slotDirectory, second!.slotDirectory, 'the work follows the branch into whichever worktree is taken');
  assert.equal(sh(back.slotDirectory, 'git', 'rev-parse', 'HEAD').trim(), committedTip, 'the marked commit is undone');
  assert.equal(readFileSync(join(back.slotDirectory, 'a.txt'), 'utf8'), 'three\n');
  assert.deepEqual(sh(back.slotDirectory, 'git', 'status', '--porcelain').split('\n').filter(Boolean).sort(), [' D b.txt', ' M a.txt', '?? untracked.txt']);
  assert.equal(sh(repository, 'git', 'for-each-ref', 'refs/frontier').trim(), '', 'no ref outside the branch is used');
});

test('a branch another worktree has checked out is refused, and an unknown base or a gone worktree says so', async () => {
  const { impl, repository } = provisioner();
  const [first, second] = await provisioned(impl, { repository }, 2);
  slotOf(await impl.take({ workspace: workspace({ repository }), slot: first!, holder: holder('busy') }));
  const twice = failureOf(await impl.take({ workspace: workspace({ repository }), slot: second!, holder: holder('busy', 'session-other') }));
  assert.match(twice.message, /^The branch frontier\/busy is checked out at /);
  sh(repository, 'git', 'checkout', '-q', '-b', 'frontier/home');
  assert.match(failureOf(await impl.take({ workspace: workspace({ repository }), slot: second!, holder: holder('home') })).message, /^The branch frontier\/home is checked out at /);
  assert.deepEqual(await impl.take({ workspace: workspace({ repository, base: 'no-such-branch' }), slot: second!, holder: holder('other') }), {
    ok: false,
    message: `There is no branch or commit named no-such-branch in ${repository}. Name one that exists.`,
    retriable: false,
    field: 'base',
  });
  rmSync(second!.slotDirectory, { recursive: true, force: true });
  assert.match(failureOf(await impl.take({ workspace: workspace({ repository }), slot: second!, holder: holder('third') })).message, /^The worktree .* is not there/);
});

test('work left uncommitted in a worktree no session released is kept on its branch before the worktree is taken', async () => {
  const { impl, repository, logs } = provisioner();
  const [slot] = await provisioned(impl, { repository }, 1);
  const crashed = slotOf(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('crashed') }));
  writeFileSync(join(crashed.slotDirectory, 'precious.txt'), 'do not lose\n');
  const next = slotOf(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('next') }));
  assert.equal(sh(next.slotDirectory, 'git', 'symbolic-ref', '--short', 'HEAD').trim(), 'frontier/next');
  assert.equal(sh(repository, 'git', 'show', 'frontier/crashed:precious.txt'), 'do not lose\n');
  assert.ok(logs.some((line) => line.message === 'Kept uncommitted work left in a worktree'));
  await impl.release({ workspace: workspace({ repository }), slot: next, holder: holder('next') });
  const back = slotOf(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('crashed') }));
  assert.equal(readFileSync(join(back.slotDirectory, 'precious.txt'), 'utf8'), 'do not lose\n');
  assert.equal(sh(back.slotDirectory, 'git', 'status', '--porcelain').trim(), '?? precious.txt');
});

test('with no git on the worker, provision and take say so, before anything else is judged', async () => {
  const { impl, base, repository } = provisioner();
  const [slot] = await provisioned(impl, { repository }, 1);
  const path = process.env.PATH;
  process.env.PATH = join(base, 'no-git-here');
  try {
    const expected = {
      ok: false,
      message: 'git is not installed on this worker, or not on the PATH its Worker runs with. Git provisioner runs git for every workspace: install git there, then try again.',
      retriable: false,
    };
    assert.deepEqual(await impl.provision({ workspace: workspace({ repository }), slotCount: 1, slots: [] }), expected);
    assert.deepEqual(await impl.provision({ workspace: workspace({ repository: join(base, 'nowhere') }), slotCount: 1, slots: [] }), expected);
    assert.deepEqual(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('x') }), expected);
  } finally {
    process.env.PATH = path;
  }
});

test('teardown removes the free worktrees it is given and keeps every branch, but removes nothing while one holds uncommitted changes', async () => {
  const { impl, base, repository } = provisioner();
  const slots = await provisioned(impl, { repository }, 3);
  const taken = slotOf(await impl.take({ workspace: workspace({ repository }), slot: slots[0]!, holder: holder('kept') }));
  await impl.release({ workspace: workspace({ repository }), slot: taken, holder: holder('kept') });
  writeFileSync(join(slots[2]!.slotDirectory, 'left.txt'), 'left behind\n');
  const refused = failureOf(await impl.teardown!({ workspace: workspace({ repository }), slots: slots.slice(1) }));
  assert.match(refused.message, new RegExp(`uncommitted changes no session kept, so nothing was removed: ${slots[2]!.slotDirectory}\\.`));
  assert.ok(slots.every((slot) => existsSync(slot.slotDirectory)));
  rmSync(join(slots[2]!.slotDirectory, 'left.txt'));
  assert.equal(await impl.teardown!({ workspace: workspace({ repository }), slots: slots.slice(1) }), undefined);
  assert.deepEqual(slots.map((slot) => existsSync(slot.slotDirectory)), [true, false, false]);
  assert.equal(await impl.teardown!({ workspace: workspace({ repository }), slots }), undefined);
  assert.equal(existsSync(join(base, '.frontier-worktrees')), false);
  assert.ok(sh(repository, 'git', 'rev-parse', 'refs/heads/frontier/kept'), 'a session\'s branch stays');
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'one\n', 'the repository stays');
  const overlap = await impl.teardown!({ workspace: workspace({ repository, poolDirectory: join(repository, 'pool') }), slots: [] });
  assert.equal(failureOf(overlap).field, 'poolDirectory');
});

test('provision that makes some worktrees and then fails answers those that stand with a problem, and a Failure when it made none', async () => {
  const { impl, base, repository } = provisioner();
  const root = join(base, '.frontier-worktrees', 'project');
  const first = await provisioned(impl, { repository }, 1);
  writeFileSync(join(root, 'slot-3'), 'a file where a worktree would go\n');
  const partial = await impl.provision({ workspace: workspace({ repository }), slotCount: 4, slots: first });
  assert.ok(partial && typeof partial === 'object' && 'slots' in partial, `expected slots, got ${JSON.stringify(partial)}`);
  assert.deepEqual(partial.slots.map((slot) => slot.slotDirectory), [join(root, 'slot-1'), join(root, 'slot-2')]);
  assert.match(partial.problem ?? '', /^Adding worktrees for .* did not finish: /);
  assert.equal(sh(join(root, 'slot-2'), 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD');
  const none = failureOf(await impl.provision({ workspace: workspace({ repository }), slotCount: 4, slots: partial.slots }));
  assert.match(none.message, /^Adding worktrees for .* did not finish: /);
  assert.equal(none.retriable, true);
  assert.deepEqual(partial.slots.map((slot) => existsSync(slot.slotDirectory)), [true, true]);
});

test('teardown that removes some worktrees and then fails answers those still standing and why', async () => {
  const { impl, repository } = provisioner();
  const slots = await provisioned(impl, { repository }, 3);
  sh(repository, 'git', 'worktree', 'lock', slots[1]!.slotDirectory);
  const left = await impl.teardown!({ workspace: workspace({ repository }), slots });
  assert.ok(left && typeof left === 'object' && 'slots' in left && !('ok' in left), `expected slots left, got ${JSON.stringify(left)}`);
  assert.deepEqual(left.slots.map((slot) => slot.slotDirectory), [slots[1]!.slotDirectory, slots[2]!.slotDirectory]);
  assert.match(left.problem, /^Removing the worktrees of .* did not finish: /);
  assert.deepEqual(slots.map((slot) => existsSync(slot.slotDirectory)), [false, true, true]);
  sh(repository, 'git', 'worktree', 'unlock', slots[1]!.slotDirectory);
  assert.equal(await impl.teardown!({ workspace: workspace({ repository }), slots: left.slots }), undefined);
  assert.deepEqual(slots.map((slot) => existsSync(slot.slotDirectory)), [false, false, false]);
});

test('measure reports a worktree\'s size and last change, held or free', async () => {
  const { impl, repository } = provisioner();
  const [slot] = await provisioned(impl, { repository }, 1);
  writeFileSync(join(slot!.slotDirectory, 'big.txt'), 'x'.repeat(5000));
  const measured = await impl.measure!({ workspace: workspace({ repository }), slot: slot! });
  assert.ok(measured && 'sizeBytes' in measured && (measured.sizeBytes ?? 0) > 5000);
  assert.ok(measured && 'lastUsedAt' in measured && (measured.lastUsedAt ?? 0) > Date.now() - 60_000);
  rmSync(slot!.slotDirectory, { recursive: true, force: true });
  assert.deepEqual(await impl.measure!({ workspace: workspace({ repository }), slot: slot! }), { sizeBytes: null, lastUsedAt: null });
});

test('a stale lock left by a killed git is cleared, and a fresh one is reported as retriable', async () => {
  const { impl, repository } = provisioner();
  const [slot] = await provisioned(impl, { repository }, 1);
  const lock = join(repository, '.git', 'refs', 'heads', 'frontier', 'blocked.lock');
  mkdirSync(join(repository, '.git', 'refs', 'heads', 'frontier'), { recursive: true });
  writeFileSync(lock, '');
  const blocked = failureOf(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('blocked') }));
  assert.equal(blocked.retriable, true);
  assert.match(blocked.message, /^Setting blocked up in the worktree /);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, old, old);
  const unblocked = slotOf(await impl.take({ workspace: workspace({ repository }), slot: slot!, holder: holder('blocked') }));
  assert.equal(sh(unblocked.slotDirectory, 'git', 'symbolic-ref', '--short', 'HEAD').trim(), 'frontier/blocked');
  assert.equal(existsSync(lock), false);
});

test('a work name is cleaned into a valid branch name', () => {
  assert.equal(branchFor('frontier/', 'Fix login bug'), 'frontier/Fix-login-bug');
  assert.equal(branchFor('frontier/', 'team/.hidden..x.lock'), 'frontier/team/hidden.x-lock');
  assert.match(branchFor('frontier/', '...'), /^frontier\/workspace-[0-9a-f]{10}$/);
  assert.equal(branchFor('', 'plain'), 'plain');
});

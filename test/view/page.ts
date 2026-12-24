import type { Failure, PanelContext, Project, ProjectChange, ToastInput, Unavailable, WorkspaceChanges, WorkspaceFileChange } from '../../../application';
import { registration } from '../../surface.ts';
import translations from '../../translations.json';

const ok = <T>(value: T) => ({ ok: true as const, value });
const ready = { state: 'ready' as const, problem: null, setupTerminalId: null, runTerminalId: null };
const projects: Project[] = [
  {
    id: 'p-app', name: 'app', workerId: 'w1', directory: '/home/me/app', base: 'main', setupCommands: [], teardownCommands: [], runCommands: [], sparsePaths: [], problem: null,
    workspaces: [
      { id: 'c-app', kind: 'checkout', directory: '/home/me/app', branch: null, sessionIds: [], ...ready },
      { id: 'wt-login', kind: 'worktree', directory: '/home/me/.frontier/worktrees/app/fix-login', branch: 'fix-login', sessionIds: ['session-1'], ...ready },
      { id: 'wt-docs', kind: 'worktree', directory: '/home/me/.frontier/worktrees/app/write-docs', branch: 'write-docs', sessionIds: ['session-2'], ...ready, state: 'making', problem: 'It is being made.' },
    ],
  },
  {
    id: 'p-notes', name: 'notes', workerId: 'w1', directory: '/home/me/notes', base: 'main', setupCommands: [], teardownCommands: [], runCommands: [], sparsePaths: [],
    problem: 'Its directory /home/me/notes is gone from Laptop.',
    workspaces: [{ id: 'c-notes', kind: 'checkout', directory: '/home/me/notes', branch: null, sessionIds: [], ...ready }],
  },
];
// src/login.ts is staged and changed again, so Frontier gives it twice.
let files: WorkspaceFileChange[] = [
  { path: 'src/login.ts', originalPath: null, kind: 'modified', staged: true },
  { path: 'src/login.ts', originalPath: null, kind: 'modified', staged: false },
  { path: 'test/login.test.ts', originalPath: null, kind: 'untracked', staged: false },
  { path: 'src/session.ts', originalPath: 'src/auth.ts', kind: 'renamed', staged: true },
];
const changesOf = (workspaceId: string): WorkspaceChanges => (workspaceId === 'wt-login'
  ? { branch: 'fix-login', upstream: null, ahead: 0, behind: 0, unpushed: 0, noRemote: false, aheadOfBase: null, changes: files }
  : { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 2, unpushed: 0, noRemote: false, aheadOfBase: null, changes: [] });
const calls: { method: string; workspaceId: string; input?: unknown }[] = [];
const toasts: ToastInput[] = [];
// What discarding answers in place of discarding; null discards, 'partly'
// returns the first path named, then stops.
let discarding: Failure | Unavailable | 'partly' | null = null;
const commits = [{ hash: 'a'.repeat(40), shortHash: 'aaaaaaa', author: 'Claude', authoredAt: Date.parse('2026-11-17T10:00:00Z'), subject: 'Wait for the redirect before checking the user' }];
let confirmAnswer: boolean | Failure = true;
// A commit held under way until released, to see the view while it commits.
let held: (() => void) | null = null;
let holding = false;
const projectHandlers: ((change: ProjectChange) => void)[] = [];
// What the view keeps for this Surface.
const preferences = new Map<string, unknown>();
const subscription = { unsubscribe() {} };

const context = {
  applicationId: 'github.com/frontierengineer/application-git-provisioner',
  translate: (token: string, values: Record<string, string | number> = {}) => ((translations.en as Record<string, string>)[token] ?? token).replace(/\{([a-z]\w*)\}/g, (whole: string, name: string) => (name in values ? String(values[name]) : whole)),
  currentSurface: { id: 's', title: () => 'Laptop', type: 'workstation', language: () => 'en-US', inputs: () => ['pointer'] },
  surfacePreferences: {
    get: (key: string, fallback?: unknown) => (preferences.has(key) ? preferences.get(key) : fallback ?? null),
    set: (key: string, value: unknown) => { preferences.set(key, value); },
    delete: (key: string) => { preferences.delete(key); },
  },
  workers: { list: async () => ok([{ id: 'w1', title: () => 'Laptop', isConnected: () => true }]), onChanged: () => subscription },
  lifecycle: { onFocus: () => subscription, onBlur: () => subscription, isFocused: () => false, onUnmount: () => subscription },
  toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return ok(undefined); } },
  modals: {
    confirm: async (input: { message: string }) => {
      calls.push({ method: 'confirm', workspaceId: '', input: input.message });
      return typeof confirmAnswer === 'boolean' ? ok(confirmAnswer) : confirmAnswer;
    },
  },
  projects: {
    list: async () => ok(structuredClone(projects)),
    onChanged: (handler: (change: ProjectChange) => void) => {
      projectHandlers.push(handler);
      return subscription;
    },
    changes: async (workspaceId: string) => {
      calls.push({ method: 'changes', workspaceId });
      return ok(structuredClone(changesOf(workspaceId)));
    },
    log: async (workspaceId: string) => {
      calls.push({ method: 'log', workspaceId });
      return ok(commits);
    },
    diff: async (workspaceId: string, path: string) => {
      calls.push({ method: 'diff', workspaceId, input: path });
      if (path === 'src/session.ts') return ok({ diff: 'diff --git a/src/auth.ts b/src/session.ts\nsimilarity index 100%\nrename from src/auth.ts\nrename to src/session.ts\n', truncated: false, binary: false });
      return ok({ diff: 'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,3 @@\n await page.click(login);\n+await page.waitForURL("/home");\n expect(user).toBe(1);\n', truncated: false, binary: false });
    },
    discard: async (workspaceId: string, paths: string[]) => {
      calls.push({ method: 'discard', workspaceId, input: paths });
      if (discarding === 'partly') {
        files = files.filter((file) => file.path !== paths[0]);
        return { ok: false, retriable: false, message: `unable to unlink ${paths[1] ?? ''}`, detail: { kind: 'partlyDiscarded', discarded: [paths[0]] } };
      }
      if (discarding !== null) return discarding;
      const returned = files.filter((file) => paths.includes(file.path));
      files = files.filter((file) => !paths.includes(file.path));
      return ok({ discarded: returned.length });
    },
    commit: (workspaceId: string, input: { message: string; paths?: string[] }, onStep?: (step: string) => void) => {
      calls.push({ method: 'commit', workspaceId, input });
      return new Promise((resolve) => {
        setTimeout(() => {
          onStep?.('adding the changes');
          onStep?.('running the pre-commit hook');
          const finish = () => {
            if (input.message === 'fail') return resolve({ ok: false, retriable: true, message: 'the pre-commit hook exited with 1' });
            if (input.message === 'lost') return resolve({ ok: false, unavailable: true, message: 'the worker Laptop was lost before it answered' });
            if (input.message === 'refused') return resolve({ ok: false, retriable: false, message: 'a commit message needs words', field: 'message' });
            const named = input.paths ?? files.map((file) => file.path);
            const committed = files.filter((file) => named.includes(file.path)).flatMap((file) => (file.originalPath && file.kind === 'renamed' ? [file.path, file.originalPath] : [file.path]));
            files = files.filter((file) => !named.includes(file.path));
            resolve(ok({ hash: 'b'.repeat(40), paths: committed }));
          };
          if (holding) held = finish;
          else setTimeout(finish, 30);
        }, 10);
      });
    },
  },
} as unknown as PanelContext;

Object.assign(window, {
  calls,
  toasts,
  preferences: () => Object.fromEntries(preferences),
  setPreference: (key: string, value: unknown) => preferences.set(key, value),
  setDiscarding: (answer: Failure | Unavailable | 'partly' | null) => (discarding = answer),
  setConfirm: (answer: boolean | Failure) => (confirmAnswer = answer),
  mountView: () => registration.panels.changes.mount(context),
  mountPanel: () => registration.panels['changes-compact'].mount(context),
  // An installation with no Project yet.
  mountWithNoProject: () => { projects.length = 0; registration.panels.changes.mount(context); },
  // As a Frontier older than Projects gives the context.
  mountWithoutProjects: () => registration.panels.changes.mount({ ...context, projects: undefined } as unknown as PanelContext),
  holdCommit: () => (holding = true),
  releaseCommit: () => {
    holding = false;
    held?.();
    held = null;
  },
  // A worktree made for a new session, told as Frontier tells it.
  // The worker of the first project removed, as Frontier tells of it.
  loseWorker: () => {
    projects[0]!.problem = 'Its worker Laptop was removed.';
    for (const handler of projectHandlers) handler({ id: 'p-app', kind: 'changed' });
  },
  addWorktree: () => {
    projects[0]!.workspaces.push({ id: 'wt-search', kind: 'worktree', directory: '/home/me/.frontier/worktrees/app/add-search', branch: 'add-search', sessionIds: ['session-3'], ...ready });
    for (const handler of projectHandlers) handler({ id: 'p-app', kind: 'changed' });
  },
});

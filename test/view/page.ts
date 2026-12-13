import type { Failure, PanelContext, ToastInput, Unavailable } from '../../../application';
import { registration } from '../../surface.ts';
import translations from '../../translations.json';

const ok = <T>(value: T) => ({ ok: true as const, value });
const workspaces = [
  { sessionId: 'session-1', workName: 'fix-login', branch: 'frontier/fix-login', workerId: 'w1', slotDirectory: '/home/me/.frontier-worktrees/app/slot-1', repository: '/home/me/app', workspaceId: 'workspace-1', takenAt: 2 },
  { sessionId: 'session-2', workName: 'docs', branch: 'frontier/docs', workerId: 'w1', slotDirectory: '/home/me/.frontier-worktrees/app/slot-2', repository: '/home/me/app', workspaceId: 'workspace-1', takenAt: 1 },
];
let files = [
  { path: 'src/login.ts', originalPath: null, kind: 'modified', staged: false },
  { path: 'test/login.test.ts', originalPath: null, kind: 'untracked', staged: false },
];
const calls: { method: string; input: Record<string, unknown> }[] = [];
const toasts: ToastInput[] = [];
// What discarding answers in place of discarding; null discards.
let discarding: Failure | Unavailable | null = null;
const commits = [{ hash: 'a'.repeat(40), shortHash: 'aaaaaaa', author: 'Claude', at: Date.parse('2026-11-17T10:00:00Z'), subject: 'Wait for the redirect before checking the user' }];
let confirmAnswer = true;
// A commit held under way until released, to see the view while it commits.
let held: (() => void) | null = null;
let holding = false;

const context = {
  applicationId: 'github.com/frontierengineer/application-git-provisioner',
  translate: (token: string) => (translations.en as Record<string, string>)[token] ?? token,
  currentSurface: { id: 's', title: () => 'Laptop', type: 'workstation', language: () => 'en-US', display: () => null },
  surfacePreferences: { get: (_key: string, fallback?: unknown) => fallback ?? null, set: () => undefined, delete: () => undefined },
  store: { watch: () => ({ unsubscribe() {} }) },
  workers: { list: async () => ok([{ id: 'w1', title: () => 'Laptop', isConnected: () => true }]) },
  lifecycle: { onFocus: () => ({ unsubscribe() {} }), onBlur: () => ({ unsubscribe() {} }), isFocused: () => false, onUnmount: () => ({ unsubscribe() {} }) },
  toasts: { show: async (toast: ToastInput) => { toasts.push(toast); return ok(undefined); } },
  modals: { confirm: async () => ok(confirmAnswer) },
  methods: {
    call: async (_application: string, method: string, input: Record<string, unknown>) => {
      calls.push({ method, input });
      switch (method) {
        case 'list-workspaces': return ok({ workspaces });
        case 'workspace-status': return ok({ workspace: workspaces.find((entry) => entry.sessionId === input.sessionId), branch: input.sessionId === 'session-1' ? 'frontier/fix-login' : 'frontier/docs', upstream: input.sessionId === 'session-1' ? 'origin/frontier/fix-login' : null, ahead: 1, behind: 0, files: input.sessionId === 'session-1' ? files : [], lastCommit: null });
        case 'workspace-log': return ok({ commits });
        case 'workspace-diff': return ok({ diff: 'diff --git a/src/login.ts b/src/login.ts\n--- a/src/login.ts\n+++ b/src/login.ts\n@@ -1,2 +1,3 @@\n await page.click(login);\n+await page.waitForURL("/home");\n expect(user).toBe(1);\n', truncated: false });
        case 'discard-changes': {
          if (discarding !== null) return discarding;
          files = files.filter((file) => !(input.paths as string[]).includes(file.path));
          return ok({ discarded: 1 });
        }
        default: return { ok: false, unavailable: true, message: 'No such method.' };
      }
    },
    subscribe: async (_application: string, method: string, input: Record<string, unknown>, handler: (message: unknown) => void) => {
      calls.push({ method, input });
      if (method !== 'commit-workspace') return { ok: false, unavailable: true, message: 'No such method.' };
      setTimeout(() => {
        handler({ state: 'started' });
        handler({ state: 'step', step: 'Committing the changes' });
        const finish = () => {
          if (input.message === 'fail') {
            handler({ state: 'failed', message: 'Git refused: the pre-commit hook failed. Put that right, then try again.' });
            return;
          }
          const count = files.length;
          files = [];
          handler({ state: 'committed', commit: 'b'.repeat(40), files: count });
        };
        if (holding) held = finish;
        else setTimeout(finish, 50);
      }, 10);
      return ok({ unsubscribe() {} });
    },
  },
} as unknown as PanelContext;

Object.assign(window, {
  calls,
  toasts,
  // As a Frontier older than toasts gives the context.
  withoutToasts: () => Reflect.deleteProperty(context, 'toasts'),
  setDiscarding: (answer: Failure | Unavailable | null) => (discarding = answer),
  mountView: () => registration.panels.changes.mount(context),
  mountPanel: () => registration.panels['changes-compact'].mount(context),
  setConfirm: (value: boolean) => (confirmAnswer = value),
  holdCommit: () => (holding = true),
  releaseCommit: () => {
    holding = false;
    held?.();
    held = null;
  },
});

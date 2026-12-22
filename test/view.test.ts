import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DesignSystemPage, frameDocument, loadDesignSystem } from './view/design-system.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const frontier = process.env.FRONTIER_REPO || join(root, '..', '..', 'frontier');
const playwrightEntry = join(frontier, 'node_modules', 'playwright', 'index.mjs');
const esbuildEntry = join(frontier, 'node_modules', 'esbuild', 'lib', 'main.js');
const available = existsSync(playwrightEntry) && existsSync(esbuildEntry);

type Locator = { textContent(): Promise<string | null>; click(): Promise<void>; fill(value: string): Promise<void>; waitFor(): Promise<void>; count(): Promise<number>; first(): Locator; isDisabled(): Promise<boolean>; isChecked(): Promise<boolean>; uncheck(): Promise<void>; getByRole(role: string, options?: Record<string, unknown>): Locator };
type Page = {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<T>(code: string): Promise<T>;
  locator(selector: string, options?: Record<string, unknown>): Locator;
  getByRole(role: string, options?: Record<string, unknown>): Locator;
  getByText(text: string, options?: Record<string, unknown>): Locator;
  getByLabel(text: string, options?: Record<string, unknown>): Locator;
  screenshot(options: { path: string }): Promise<unknown>;
};

// Frontier's one check that every control shown says what it does in data-info, run in the page.
let undescribedSource = '';
const undescribed = (page: Page): Promise<string[]> => page.evaluate<string[]>(`(${undescribedSource})(document)`);

let browser: { newPage(options?: Record<string, unknown>): Promise<Page>; close(): Promise<void> } | null = null;
let bundle = '';
let designSystem: DesignSystemPage = { stylesheet: '', behaviorsScript: '' };
// A directory to keep screenshots of the views in, in each colour scheme.
const shots = process.env.VIEW_SHOTS;

before(async () => {
  if (!available) return;
  const { buildSync } = (await import(esbuildEntry)) as { buildSync: (options: Record<string, unknown>) => { outputFiles: { text: string }[] } };
  designSystem = await loadDesignSystem(frontier, buildSync);
  const { undescribedIn } = (await import(join(frontier, 'scripts', 'tools', 'ui', 'undescribed.ts'))) as { undescribedIn: (root: unknown) => string[] };
  undescribedSource = undescribedIn.toString();
  bundle = buildSync({ entryPoints: [join(root, 'test', 'view', 'page.ts')], bundle: true, format: 'iife', platform: 'browser', write: false, absWorkingDir: root }).outputFiles[0]!.text;
  const { chromium } = (await import(playwrightEntry)) as { chromium: { launch(): Promise<typeof browser> } };
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
});

async function open(mode: 'dark' | 'light', viewport: { width: number; height: number }, mount: string): Promise<Page> {
  const page = await browser!.newPage({ viewport });
  await page.setContent(frameDocument(designSystem, mode));
  await page.addScriptTag({ content: designSystem.behaviorsScript });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(mount);
  return page;
}

interface Toasted { text: string; tone: string; priority?: string }
// The toast the view asks for next after doing something, the only one of it, with nothing said inline instead.
async function toastOf(page: Page, act: () => Promise<unknown>): Promise<Toasted> {
  const before = await page.evaluate<number>('window.toasts.length');
  await act();
  for (let attempt = 0; attempt < 100 && (await page.evaluate<number>('window.toasts.length')) === before; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const [toast, ...more] = await page.evaluate<Toasted[]>(`window.toasts.slice(${before})`);
  assert.ok(toast, 'a toast is asked for');
  assert.deepEqual(more, [], 'and only one');
  assert.equal(await page.locator('[role="alert"], [role="status"]').count(), 0, 'nothing is said of it inline');
  return toast;
}

const skip = available ? false : 'Playwright or esbuild is not in the Frontier checkout';

type Call = { method: string; workspaceId: string; input?: unknown };
const callsOf = async (page: Page, method: string): Promise<Call[]> => (await page.evaluate<Call[]>('window.calls')).filter((call) => call.method === method);
const badges = (page: Page): Promise<string[]> => page.evaluate<string[]>("[...document.querySelectorAll('frontier-tree li .count')].map((element) => element.textContent)");

for (const mode of ['dark', 'light'] as const) {
  test(`Changes lists every project's workspaces, shows a file's diff, discards after confirming, and commits all or the chosen files (${mode})`, { skip }, async () => {
    const page = await open(mode, { width: 1280, height: 860 }, 'window.mountView()');
    await page.getByRole('heading', { name: 'Own checkout, on main' }).waitFor();
    assert.deepEqual(await badges(page), ['0 changes', '3 changes', 'Being made', 'Not ready'], 'each workspace says how many changes it has, or why it cannot say');
    assert.deepEqual((await callsOf(page, 'changes')).map((call) => call.workspaceId).sort(), ['c-app', 'wt-login'], 'a workspace being made, or of a project that is gone, is not asked');
    assert.equal(await page.evaluate<string>("document.querySelector('frontier-tree').getAttribute('selected')"), 'w:c-app', "the first workspace is shown: the first project's own checkout");
    assert.equal(await page.getByText('Tracks origin/main: 0 ahead, 2 behind').count(), 1);
    assert.deepEqual(await undescribed(page), [], 'a clean checkout shown: every control says what it does');

    await page.locator('frontier-tree li[data-key="w:wt-login"] > .entry').click();
    await page.getByRole('heading', { name: 'fix-login' }).waitFor();
    assert.equal(await page.evaluate<string>("document.querySelector('frontier-tree').getAttribute('selected')"), 'w:wt-login');
    assert.equal(await page.getByText('Changed files (3)').count(), 1);
    assert.equal(await page.getByRole('button', { name: 'Commit 3 changes' }).count(), 1, 'every file is chosen at first');
    assert.deepEqual(await undescribed(page), [], 'a worktree shown: every control says what it does');
    await page.locator('summary', { hasText: 'login.ts' }).first().click();
    await page.locator('.diff [data-sign="+"]').first().waitFor();
    assert.deepEqual(await undescribed(page), [], "a file's diff open: every control says what it does");
    assert.equal(await page.locator('.diff [data-sign="+"]').first().textContent(), '+await page.waitForURL("/home");');
    assert.deepEqual((await callsOf(page, 'diff')).pop(), { method: 'diff', workspaceId: 'wt-login', input: 'src/login.ts' });
    if (shots) await page.screenshot({ path: join(shots, `changes-wide-${mode}.png`) });
    const renamed = page.locator('summary', { hasText: 'session.ts' });
    await renamed.click();
    await page.getByText("No line changes, only the file's name.").waitFor();
    if (shots) await page.screenshot({ path: join(shots, `changes-renamed-${mode}.png`) });
    assert.deepEqual((await callsOf(page, 'diff')).pop(), { method: 'diff', workspaceId: 'wt-login', input: 'src/session.ts' }, 'a renamed file is asked for by its path, Frontier showing it against the file it came from');
    await page.evaluate('window.setConfirm(false)');
    await page.locator('.file', { has: renamed }).getByRole('button', { name: 'Discard changes' }).click();
    assert.deepEqual((await callsOf(page, 'confirm')).pop()?.input, 'This brings back src/auth.ts in place of src/session.ts and throws away its changes. It cannot be undone.', 'the person is told the file it came from comes back');
    await renamed.click();

    await page.evaluate('window.setConfirm(false)');
    await page.getByRole('button', { name: 'Discard changes' }).first().click();
    assert.deepEqual(await callsOf(page, 'discard'), [], 'nothing is discarded until the person confirms');
    await page.evaluate('window.setConfirm(true)');
    const discard = () => page.getByRole('button', { name: 'Discard changes' }).first().click();
    await page.evaluate("window.setDiscarding({ ok: false, retriable: true, message: 'the index is locked' })");
    assert.deepEqual(await toastOf(page, discard), { text: 'The changes to src/login.ts were not discarded. The index is locked. Try again.', tone: 'danger' }, 'one that can be tried again leaves by itself');
    await page.evaluate("window.setDiscarding({ ok: false, retriable: false, message: 'src/login.ts matches nothing', field: 'paths' })");
    assert.deepEqual(await toastOf(page, discard), { text: 'The changes to src/login.ts were not discarded. src/login.ts matches nothing.', tone: 'danger', priority: 'high' }, 'one where something has to change first stays');
    await page.evaluate('window.setDiscarding(null)');
    assert.deepEqual(await toastOf(page, discard), { text: 'Discarded the changes to src/login.ts.', tone: 'success', priority: 'low' });
    await page.getByText('Changed files (2)').waitFor();
    assert.deepEqual((await callsOf(page, 'discard')).pop(), { method: 'discard', workspaceId: 'wt-login', input: ['src/login.ts'] });

    await page.getByRole('checkbox', { name: 'Choose test/login.test.ts' }).uncheck();
    assert.equal(await page.getByRole('button', { name: 'Commit 1 of 2 changes' }).count(), 1, 'a file left out is not committed');
    assert.equal(await page.evaluate<boolean>("document.querySelector('[aria-label=\"Choose every file\"]').indeterminate"), true);
    const missing = page.getByText('Write a commit message to commit.');
    assert.equal(await missing.count(), 0);
    await page.getByRole('button', { name: 'Commit 1 of 2 changes' }).click();
    await missing.waitFor();
    assert.equal(await page.evaluate<string>("document.activeElement.name + ' ' + document.activeElement.getAttribute('aria-invalid') + ' ' + document.activeElement.closest('label').querySelector('small').textContent"), 'message true Write a commit message to commit.', 'a missing message is said by its field, which takes the focus');
    if (shots) await page.screenshot({ path: join(shots, `changes-message-missing-${mode}.png`) });
    assert.deepEqual(await undescribed(page), [], 'a commit refused: every control says what it does');
    await page.getByLabel('Commit message').fill('fail');
    assert.equal(await missing.count(), 0, 'and no longer once one is written');
    await page.evaluate('window.holdCommit()');
    await page.getByRole('button', { name: 'Commit 1 of 2 changes' }).click();
    await page.getByText('Running the pre-commit hook.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Discard chosen' }).isDisabled(), true, 'nothing is discarded while a commit runs');
    if (shots) await page.screenshot({ path: join(shots, `changes-committing-${mode}.png`) });
    assert.deepEqual(await undescribed(page), [], 'committing: every control says what it does');
    assert.deepEqual(await toastOf(page, () => page.evaluate('window.releaseCommit()')), { text: 'The commit in fix-login did not finish. The pre-commit hook exited with 1. Try again.', tone: 'danger', priority: 'high' }, 'a commit that failed stays, as the person may have looked away');
    assert.deepEqual((await callsOf(page, 'commit')).pop(), { method: 'commit', workspaceId: 'wt-login', input: { message: 'fail', paths: ['src/session.ts'] } }, 'the chosen rename is named by its path alone');

    await page.getByLabel('Commit message').fill('Rename the auth module to session');
    assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Commit 1 of 2 changes' }).click()), { text: 'Committed 1 changed file in fix-login, as bbbbbbb.', tone: 'success', priority: 'low' });
    await page.getByText('Changed files (1)').waitFor();
    assert.equal(await page.getByRole('checkbox', { name: 'Choose test/login.test.ts' }).isChecked(), true, 'after a commit every file is chosen again');
    await page.getByLabel('Commit message').fill('Add the login test');
    assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Commit 1 change' }).click()), { text: 'Committed 1 changed file in fix-login, as bbbbbbb.', tone: 'success', priority: 'low' });
    assert.deepEqual((await callsOf(page, 'commit')).pop(), { method: 'commit', workspaceId: 'wt-login', input: { message: 'Add the login test' } }, 'every file chosen commits every change');
    await page.getByText('Every change is committed.').waitFor();
    assert.deepEqual(await undescribed(page), [], 'every change committed: every control says what it does');
    assert.equal(await page.getByRole('button', { name: 'Commit 0 changes' }).isDisabled(), true);
  });

  test(`Changes one at a time lists the projects' workspaces, then shows one with a way back (${mode})`, { skip }, async () => {
    const page = await open(mode, { width: 390, height: 844 }, 'window.mountPanel()');
    await page.locator('frontier-tree li').first().waitFor();
    if (shots) await page.screenshot({ path: join(shots, `changes-compact-list-${mode}.png`) });
    assert.deepEqual(await undescribed(page), [], 'the compact list: every control says what it does');
    await page.getByText('fix-login').first().click();
    await page.getByRole('heading', { name: 'fix-login' }).waitFor();
    if (shots) await page.screenshot({ path: join(shots, `changes-compact-workspace-${mode}.png`) });
    assert.deepEqual(await undescribed(page), [], 'the compact workspace: every control says what it does');
    await page.getByRole('button', { name: 'Back to workspaces' }).click();
    await page.locator('frontier-tree li').first().waitFor();
  });
}

test('a commit refused for its message is said by the field, one whose worker was lost is not called failed, and a discard git cut short says how far it went', { skip }, async () => {
  const page = await open('light', { width: 1280, height: 860 }, 'window.mountView()');
  await page.locator('frontier-tree li[data-key="w:wt-login"] > .entry').click();
  await page.getByRole('heading', { name: 'fix-login' }).waitFor();

  await page.getByLabel('Commit message').fill('refused');
  await page.getByRole('button', { name: 'Commit 3 changes' }).click();
  await page.getByText('A commit message needs words.').waitFor();
  assert.equal(await page.evaluate<number>('window.toasts.length'), 0, 'said by its field, not in a toast');

  await page.getByLabel('Commit message').fill('lost');
  assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Commit 3 changes' }).click()), {
    text: 'Whether the commit in fix-login finished is not known. The worker Laptop was lost before it answered. What changed shows here as it is now, so look there before committing again.', tone: 'warning', priority: 'high',
  });
  assert.equal(await page.getByText('Changed files (3)').count(), 1);

  await page.evaluate("window.setDiscarding('partly')");
  await page.getByRole('checkbox', { name: 'Choose src/login.ts' }).uncheck();
  assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Discard chosen' }).click()), {
    text: 'Git stopped after discarding 1 of the 2 paths, and the rest keep their changes. Unable to unlink src/session.ts.', tone: 'danger', priority: 'high',
  });
  assert.deepEqual((await callsOf(page, 'discard')).pop(), { method: 'discard', workspaceId: 'wt-login', input: ['test/login.test.ts', 'src/session.ts'] });
  await page.getByText('Changed files (2)').waitFor();

  await page.evaluate("window.setConfirm({ ok: false, retriable: false, message: 'no modal can open on this surface' })");
  assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Discard chosen' }).click()), {
    text: 'The changes to src/session.ts were not discarded. No modal can open on this surface.', tone: 'danger', priority: 'high',
  }, 'where the person cannot be asked, nothing is discarded');
  assert.equal((await callsOf(page, 'discard')).length, 1);
});

test('a worktree made for a new session shows as Frontier tells of it, and a workspace that cannot be worked in says why', { skip }, async () => {
  const page = await open('light', { width: 1280, height: 860 }, 'window.mountView()');
  await page.getByRole('heading', { name: 'Own checkout, on main' }).waitFor();
  await page.evaluate('window.addWorktree()');
  await page.locator('frontier-tree li[data-key="w:wt-search"]').waitFor();
  assert.deepEqual(await badges(page), ['0 changes', '3 changes', 'Being made', '0 changes', 'Not ready']);

  await page.locator('frontier-tree li[data-key="w:c-notes"] > .entry').click();
  await page.getByRole('heading', { name: 'Own checkout', exact: true }).waitFor();
  assert.equal(await page.locator('[role="status"]').first().textContent(), 'Its directory /home/me/notes is gone from Laptop.');
  assert.equal(await page.getByLabel('Commit message').count(), 0, 'there is nothing to commit in it');
  assert.deepEqual(await undescribed(page), [], 'a workspace that cannot be worked in: every control says what it does');
  if (shots) await page.screenshot({ path: join(shots, 'changes-gone.png') });
});

test('on a Frontier older than Projects the panel says so in place of the view', { skip }, async () => {
  const page = await open('light', { width: 1280, height: 860 }, 'window.answer = window.mountWithoutProjects()');
  assert.deepEqual(await page.evaluate('window.answer'), { ok: false, unavailable: true, message: 'This Frontier is older than Projects, so it has no workspace changes to show. Update Frontier to use Changes.' });
});

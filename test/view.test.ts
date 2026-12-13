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

type Locator = { textContent(): Promise<string | null>; click(): Promise<void>; fill(value: string): Promise<void>; waitFor(): Promise<void>; count(): Promise<number>; first(): Locator; isDisabled(): Promise<boolean> };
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

for (const mode of ['dark', 'light'] as const) {
  test(`Changes lists the git worktrees sessions work in, shows a file's diff, discards after confirming, and commits (${mode})`, { skip }, async () => {
    const page = await open(mode, { width: 1280, height: 860 }, 'window.mountView()');
    await page.getByRole('heading', { name: 'fix-login' }).waitFor();
    assert.deepEqual(await page.evaluate<string[]>("[...document.querySelectorAll('frontier-tree li .count')].map((element) => element.textContent)"), ['2 changes', '0 changes']);
    assert.equal(await page.evaluate<string>("document.querySelector('frontier-tree').getAttribute('selected')"), 'session-1');
    assert.equal(await page.getByText('Changed files (2)').count(), 1);
    assert.deepEqual(await undescribed(page), [], 'a workspace shown: every control says what it does');
    await page.locator('summary', { hasText: 'login.ts' }).first().click();
    await page.locator('.diff [data-sign="+"]').first().waitFor();
    assert.deepEqual(await undescribed(page), [], "a file's diff open: every control says what it does");
    assert.equal(await page.locator('.diff [data-sign="+"]').first().textContent(), '+await page.waitForURL("/home");');
    if (shots) await page.screenshot({ path: join(shots, `changes-wide-${mode}.png`) });

    await page.evaluate('window.setConfirm(false)');
    await page.getByRole('button', { name: 'Discard changes' }).first().click();
    assert.equal((await page.evaluate<{ method: string }[]>('window.calls')).some((call) => call.method === 'discard-changes'), false);
    await page.evaluate('window.setConfirm(true)');
    const discard = () => page.getByRole('button', { name: 'Discard changes' }).first().click();
    await page.evaluate("window.setDiscarding({ ok: false, retriable: true, message: 'the worker did not answer' })");
    assert.deepEqual(await toastOf(page, discard), { text: 'The changes to src/login.ts were not discarded. The worker did not answer. Try again.', tone: 'danger' }, 'one that can be tried again leaves by itself');
    await page.evaluate("window.setDiscarding({ ok: false, retriable: false, message: 'Git refused: the index is locked. Put that right, then try again.' })");
    assert.deepEqual(await toastOf(page, discard), { text: 'The changes to src/login.ts were not discarded. Git refused: the index is locked. Put that right, then try again.', tone: 'danger', priority: 'high' }, 'one where something has to change first stays');
    await page.evaluate('window.setDiscarding(null)');
    assert.deepEqual(await toastOf(page, discard), { text: 'Discarded the changes to src/login.ts.', tone: 'success', priority: 'low' });
    await page.getByText('Changed files (1)').waitFor();

    const missing = page.getByText('Write a commit message to commit.');
    assert.equal(await missing.count(), 0);
    await page.getByRole('button', { name: 'Commit 1 change' }).click();
    await missing.waitFor();
    assert.equal(await page.evaluate<string>("document.activeElement.name + ' ' + document.activeElement.getAttribute('aria-invalid') + ' ' + document.activeElement.closest('label').querySelector('small').textContent"), 'message true Write a commit message to commit.', 'a missing message is said by its field, which takes the focus');
    if (shots) await page.screenshot({ path: join(shots, `changes-message-missing-${mode}.png`) });
    assert.deepEqual(await undescribed(page), [], 'a commit refused: every control says what it does');
    await page.getByLabel('Commit message').fill('fail');
    assert.equal(await missing.count(), 0, 'and no longer once one is written');
    await page.evaluate('window.holdCommit()');
    await page.getByRole('button', { name: 'Commit 1 change' }).click();
    await page.getByText('Committing the changes.').waitFor();
    assert.deepEqual(await undescribed(page), [], 'committing: every control says what it does');
    assert.deepEqual(await toastOf(page, () => page.evaluate('window.releaseCommit()')), { text: 'The commit in fix-login did not finish. Git refused: the pre-commit hook failed. Put that right, then try again.', tone: 'danger', priority: 'high' }, 'a commit that failed stays, as the person may have looked away');
    await page.getByLabel('Commit message').fill('Add the login test');
    assert.deepEqual(await toastOf(page, () => page.getByRole('button', { name: 'Commit 1 change' }).click()), { text: 'Committed 1 changed file in fix-login, as bbbbbbb.', tone: 'success', priority: 'low' });
    await page.getByText('Every change is committed.').waitFor();
    assert.deepEqual(await undescribed(page), [], 'every change committed: every control says what it does');
    assert.equal(await page.getByRole('button', { name: 'Commit 0 changes' }).isDisabled(), true);
    const commit = (await page.evaluate<{ method: string; input: Record<string, unknown> }[]>('window.calls')).filter((call) => call.method === 'commit-workspace').pop();
    assert.deepEqual(commit?.input, { sessionId: 'session-1', message: 'Add the login test' });
  });

  test(`Changes one at a time lists the worktrees, then shows one with a way back (${mode})`, { skip }, async () => {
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

test('on a Frontier older than toasts a discard and a commit finish all the same, whether or not they succeed', { skip }, async () => {
  const page = await open('light', { width: 1280, height: 860 }, 'window.withoutToasts(); window.mountView()');
  await page.locator('summary', { hasText: 'login.ts' }).first().click();
  await page.getByRole('button', { name: 'Discard changes' }).first().click();
  await page.getByText('Changed files (1)').waitFor();

  await page.getByLabel('Commit message').fill('fail');
  await page.getByRole('button', { name: 'Commit 1 change' }).click();
  // The button takes no press while a commit runs, so a second press that commits shows the failed one ended.
  await page.getByLabel('Commit message').fill('Add the login test');
  await page.getByRole('button', { name: 'Commit 1 change' }).click();
  await page.getByText('Every change is committed.').waitFor();
  assert.equal(await page.getByText('Committing', { exact: false }).count(), 0, 'no commit is left running');
  assert.equal(await page.evaluate<number>('window.toasts.length'), 0);
});

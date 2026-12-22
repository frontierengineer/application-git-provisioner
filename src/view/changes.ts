import type { PanelContext, PanelMountAnswer, Project, ProjectWorkspace, Result, WorkspaceChanges, WorkspaceCommit, WorkspaceFileChange } from '../../../application';
import { commitOutcome, discardOutcome, discardQuestion, filesOf, pathsOf } from '../outcomes.ts';
import { sentence, text } from '../text.ts';
import { fill, h, icon, style } from './dom.ts';
import { css } from './styles.ts';

const projectIcon = ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'];
const refreshIcon = ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'];
const backIcon = ['m15 18-6-6 6-6'];
type Kind = WorkspaceFileChange['kind'];
const kindLetters: Record<Kind, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', copied: 'C', untracked: 'U', conflicted: '!', type_changed: 'T' };
const kindTones: Record<Kind, string> = { modified: 'info', added: 'success', deleted: 'danger', renamed: 'info', copied: 'info', untracked: 'success', conflicted: 'danger', type_changed: 'info' };
// What a control says it does, for the info bar: its name first, then one sentence.
const said = (title: string, description: string): Record<string, string> => ({ 'data-info-title': title, 'data-info': description });

// The Design System's frontier-list as this view holds it: its interface
// gives these shapes, which an Application copies into its own code.
interface ListOrder { readonly name: string; readonly title: string; readonly by: 'group' | 'newest' | 'alphabetical'; readonly none?: string; readonly info?: string }
interface ListItem {
  readonly key: string;
  readonly title: string;
  readonly detail?: string;
  readonly badge?: { readonly text: string; readonly tone?: string; readonly state?: string };
  readonly info: string;
  readonly values: Readonly<Record<string, { readonly key: string; readonly title: string } | number | string | null>>;
}
type FrontierList = HTMLElement & { orders: readonly ListOrder[]; items: readonly ListItem[] };

export function parseDiff(diff: string): { sign: '+' | '-' | '@' | 'h' | ' '; line: string }[] {
  const lines = diff.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const start = lines.findIndex((line) => line.startsWith('@@'));
  if (start === -1) return [];
  return lines.slice(start).map((line) => {
    if (line.startsWith('@@')) return { sign: '@' as const, line };
    if (line.startsWith('\\')) return { sign: 'h' as const, line };
    const first = line[0];
    return { sign: first === '+' || first === '-' ? first : ' ', line };
  });
}

// Why a diff shows no lines, as a translation token: a binary file, or a
// file only renamed, its mode changed, or both.
export function withoutLines(diff: string, binary: boolean): string {
  if (binary) return 'changes.binary';
  if (!/^rename from /m.test(diff)) return 'changes.no_diff';
  return /^old mode /m.test(diff) ? 'changes.renamed_and_mode' : 'changes.renamed_only';
}

// A long path keeps its file name whole: the directory before it is muted and
// gives way first.
function pathElement(path: string): HTMLElement {
  const slash = path.lastIndexOf('/');
  return h('span', { class: 'path', title: path },
    slash === -1 ? null : h('span', { class: 'directory' }, path.slice(0, slash + 1)),
    h('span', {}, path.slice(slash + 1)),
  );
}

/** Wide shows the list beside the workspace chosen; compact shows one, then the other. */
export type Layout = 'wide' | 'compact';

type Entry = { project: Project; workspace: ProjectWorkspace };
// A commit under way in a workspace, and the step it last said it took.
type Committing = { name: string; step: string };
// The controls that follow which files are chosen, changed in place as a box
// is ticked, so ticking one never redraws the list under the pointer.
type Choice = { files: WorkspaceFileChange[]; busy: boolean; commit: HTMLButtonElement; discard: HTMLButtonElement; all: HTMLInputElement };

export class ChangesApp {
  private readonly context: PanelContext;
  private readonly layout: Layout;
  private projects: Project[] = [];
  private reads = new Map<string, Result<WorkspaceChanges>>();
  private workerTitles = new Map<string, string>();
  private selected: string | null;
  private log: WorkspaceCommit[] = [];
  private loadProblem = '';
  private readonly committing = new Map<string, Committing>();
  // The chosen workspace's files left out of a commit or a discard; every
  // other file, a new one included, is chosen.
  private readonly excluded = new Set<string>();
  private choice: Choice | null = null;
  private drawn = '';
  private loading = false;
  private reloadAgain = false;
  private readonly root: HTMLElement;
  private readonly list: FrontierList;
  private readonly nav: HTMLElement;
  private readonly detail = h('main', {});
  private readonly message = h('textarea', { name: 'message', rows: '3', 'aria-describedby': 'message-missing' });
  private readonly messageMissing = h('small', { id: 'message-missing', hidden: true });
  private readonly openDiffs = new Set<string>();

  constructor(context: PanelContext, layout: Layout) {
    this.context = context;
    this.layout = layout;
    this.selected = context.surfacePreferences.get<string | null>('selected', null);
    this.message.placeholder = this.t('changes.message_placeholder');
    this.message.addEventListener('input', () => this.wantMessage(''));
    // Grouped by project at first, or by worker, or listed by name; the way
    // the person lists them, and the groups they shut, are kept for this
    // Surface.
    const order = context.surfacePreferences.get<string | null>('order', null);
    const collapsed = context.surfacePreferences.get<string | null>('collapsed', null);
    this.list = h('frontier-list', {
      label: this.t('changes.workspaces'),
      order: order ?? undefined,
      collapsed: collapsed ?? undefined,
      'order-label': this.t('changes.list_by'),
      'order-info': this.t('info.list_by'),
    }) as FrontierList;
    this.list.orders = [
      { name: 'project', title: this.t('changes.order_project'), by: 'group', info: this.t('info.project') },
      { name: 'worker', title: this.t('changes.order_worker'), by: 'group', info: this.t('info.worker') },
      { name: 'name', title: this.t('changes.order_name'), by: 'alphabetical' },
    ];
    this.list.addEventListener('frontier-select', (event) => {
      const id = (event as CustomEvent<{ key: string }>).detail.key;
      if (id !== this.selected) this.select(id);
    });
    this.list.addEventListener('frontier-order', (event) => {
      context.surfacePreferences.set('order', (event as CustomEvent<{ order: string }>).detail.order);
      this.draw(true);
    });
    this.list.addEventListener('frontier-toggle', (event) => {
      const { key, expanded } = (event as CustomEvent<{ key: string; expanded: boolean }>).detail;
      const shut = (this.list.getAttribute('collapsed') ?? '').split(' ').filter((each) => each !== '' && each !== key);
      context.surfacePreferences.set('collapsed', (expanded ? shut : [...shut, key]).join(' '));
    });
    this.nav = h('nav', { class: 'workspaces', 'aria-label': this.t('changes.workspaces'), 'data-size': '300px', 'data-min': '220px', 'data-max': '480px' },
      h('frontier-stack', { fill: true, gap: '0' },
        h('frontier-row', { padding: '3' },
          h('h2', {}, this.t('changes.heading')),
          h('frontier-spacer'),
          h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small', 'aria-label': this.t('changes.refresh'), ...said(this.t('changes.refresh'), this.t('info.refresh')), onclick: () => void this.reload() }, icon(...refreshIcon)),
        ),
        h('frontier-scroll', {}, h('frontier-stack', { padding: '2', gap: '2' }, this.list)),
      ),
    );
    this.root = layout === 'wide'
      ? h('frontier-split', { class: 'changes wide' }, this.nav, h('hr', said(this.t('info.split_title'), this.t('info.split'))), this.detail)
      : h('div', { class: 'changes compact' });
  }

  private readonly t = (token: string, values: Record<string, string | number> = {}): string => text(this.context, token, values);

  async start(): Promise<void> {
    document.body.append(style(css), this.root);
    // A project added, changed or removed, or a workspace of one made, joined,
    // left or removed, is told; a file changed in a workspace is not, so what
    // is shown is also read again while the person looks at it.
    this.context.projects.onChanged(() => void this.reload());
    this.context.workers.onChanged(() => void this.reload());
    this.context.lifecycle.onFocus(() => void this.reload());
    const timer = window.setInterval(() => {
      if (this.context.lifecycle.isFocused()) void this.reload();
    }, 10_000);
    this.context.lifecycle.onUnmount(() => window.clearInterval(timer));
    await this.reload();
  }

  // A reload asked for while one runs runs again after it, so what it was
  // asked for after is always read.
  async reload(): Promise<void> {
    if (this.loading) {
      this.reloadAgain = true;
      return;
    }
    this.loading = true;
    try {
      await this.read();
    } finally {
      this.loading = false;
    }
    if (this.reloadAgain) {
      this.reloadAgain = false;
      await this.reload();
    }
  }

  private entries(): Entry[] {
    return this.projects.flatMap((project) => project.workspaces.map((workspace) => ({ project, workspace })));
  }

  private async read(): Promise<void> {
    const listed = await this.context.projects.list();
    if (!listed.ok) {
      this.loadProblem = listed.message;
      this.draw();
      return;
    }
    this.projects = listed.value;
    this.loadProblem = '';
    const workers = await this.context.workers.list();
    if (workers.ok) for (const worker of workers.value) this.workerTitles.set(worker.id, worker.title());
    const entries = this.entries();
    // A workspace that cannot be worked in now says why without being asked.
    const readable = entries.filter((entry) => this.problemOf(entry) === null);
    this.reads = new Map(await Promise.all(readable.map(async ({ workspace }) => [workspace.id, await this.context.projects.changes(workspace.id)] as const)));
    if (this.selected !== null && !entries.some(({ workspace }) => workspace.id === this.selected)) this.selected = null;
    if (this.selected === null && this.layout === 'wide') this.selected = entries[0]?.workspace.id ?? null;
    this.log = [];
    if (this.selected !== null && this.reads.get(this.selected)?.ok) {
      const log = await this.context.projects.log(this.selected, 15);
      if (log.ok) this.log = log.value;
    }
    this.draw();
  }

  private wantMessage(said: string): void {
    this.messageMissing.textContent = said;
    this.messageMissing.hidden = said === '';
    this.message.setAttribute('aria-invalid', String(said !== ''));
  }

  private select(workspaceId: string | null): void {
    this.selected = workspaceId;
    this.context.surfacePreferences.set('selected', workspaceId);
    this.wantMessage('');
    this.openDiffs.clear();
    this.excluded.clear();
    this.message.value = '';
    this.draw(true);
    void this.reload();
  }

  private workerOf(project: Project): string {
    return this.workerTitles.get(project.workerId) ?? this.t('changes.unknown_worker');
  }

  // A worktree by its branch, named once; the project's own checkout by what
  // it has checked out, where that was read.
  private nameOf(workspace: ProjectWorkspace): string {
    if (workspace.branch !== null) return workspace.branch;
    const read = this.reads.get(workspace.id);
    const branch = read?.ok ? read.value.branch : null;
    return branch ? this.t('changes.checkout_on', { branch }) : this.t('changes.checkout');
  }

  // Why a workspace cannot be worked in now: its own problem, else its
  // project's, which alone tells of the project's worker removed.
  private problemOf({ project, workspace }: Entry): string | null {
    return workspace.problem ?? project.problem;
  }

  // How many changes a workspace has, or why it cannot say; its state
  // names which, for the view's tests.
  private badgeOf({ project, workspace }: Entry): NonNullable<ListItem['badge']> {
    const t = this.t;
    if (this.problemOf({ project, workspace }) !== null) {
      const state = workspace.state === 'making' || workspace.state === 'removing' ? workspace.state : 'problem';
      return { text: t(`changes.state_${state}`), tone: 'muted', state };
    }
    const read = this.reads.get(workspace.id);
    if (read === undefined) return { text: t('changes.unknown'), tone: 'muted', state: 'unread' };
    if (!read.ok) return read.unavailable ? { text: t('changes.unavailable'), tone: 'muted', state: 'unavailable' } : { text: t('changes.unknown'), tone: 'danger', state: 'refused' };
    const count = filesOf(read.value.changes).length;
    return { text: t(count === 1 ? 'changes.one_change' : 'changes.count', { count }), tone: count > 0 ? 'warning' : 'muted', state: count > 0 ? 'changed' : 'clean' };
  }

  // Each workspace as the list shows it, saying its project where it is not
  // under its project's heading.
  private itemOf({ project, workspace }: Entry, underProject: boolean): ListItem {
    const name = this.nameOf(workspace);
    return {
      key: workspace.id,
      title: name,
      ...(underProject ? {} : { detail: project.name }),
      badge: this.badgeOf({ project, workspace }),
      info: this.t('info.workspace'),
      values: { project: { key: project.id, title: project.name }, worker: { key: project.workerId, title: this.workerOf(project) }, name },
    };
  }

  // Redraws only when what is shown changed, so a background refresh keeps
  // open diffs, their scroll and the focus where they are.
  private draw(force = false): void {
    const shown = JSON.stringify([this.projects, [...this.reads], [...this.workerTitles], this.selected, this.log, this.loadProblem, [...this.committing]]);
    if (!force && shown === this.drawn) return;
    this.drawn = shown;
    const t = this.t;
    const underProject = !['worker', 'name'].includes(this.list.getAttribute('order') ?? '');
    this.list.setAttribute('selected', this.selected ?? '');
    this.list.items = this.entries().map((entry) => this.itemOf(entry, underProject));
    const entry = this.entries().find(({ workspace }) => workspace.id === this.selected) ?? null;
    this.choice = null;
    if (this.loadProblem !== '' && this.projects.length === 0) {
      fill(this.detail, h('frontier-empty', {},
        icon(...projectIcon),
        h('h2', {}, t('changes.unread_heading')),
        h('p', {}, sentence(this.loadProblem)),
        h('button', { type: 'button', ...said(t('changes.check_again'), t('info.check_again')), onclick: () => void this.reload() }, t('changes.check_again')),
      ));
    } else if (this.projects.length === 0) {
      fill(this.detail, h('frontier-empty', {},
        icon(...projectIcon),
        h('h2', {}, t('changes.empty_heading')),
        h('p', {}, t('changes.empty')),
        h('button', { type: 'button', ...said(t('changes.check_again'), t('info.check_again')), onclick: () => void this.reload() }, t('changes.check_again')),
      ));
    } else if (entry) {
      this.drawWorkspace(entry);
    }
    if (this.layout === 'compact') fill(this.root, entry || this.projects.length === 0 ? this.detail : this.nav);
  }

  private drawWorkspace(entry: Entry): void {
    const t = this.t;
    const { project, workspace } = entry;
    const problem = this.problemOf(entry);
    const read = problem === null ? this.reads.get(workspace.id) ?? null : null;
    const changes = read?.ok ? read.value : null;
    const files = filesOf(changes?.changes ?? []);
    const committing = this.committing.get(workspace.id) ?? null;
    const busy = committing !== null;
    const name = this.nameOf(workspace);
    // Why it cannot be read: worked in by nobody now, or its worker away, said
    // calmly; a refusal said as one.
    const why = problem ?? (read && !read.ok ? read.message : this.loadProblem);
    const tone = problem !== null || (read && !read.ok && read.unavailable) ? 'warning' : 'danger';
    const commitButton = h('button', { type: 'button', 'data-variant': 'primary', 'aria-busy': busy ? 'true' : undefined, ...said(t('changes.commit_section'), t('info.commit')) });
    commitButton.addEventListener('click', () => void this.commit(entry, files));
    const discardChosen = h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small', 'data-tone': 'danger', ...said(t('changes.discard_chosen'), t('info.discard_chosen')) }, t('changes.discard_chosen'));
    discardChosen.addEventListener('click', () => void this.discard(entry, files.filter((file) => !this.excluded.has(file.path))));
    const all = h('input', { type: 'checkbox', 'aria-label': t('changes.choose_all'), ...said(t('changes.choose_all'), t('info.choose_all')) });
    all.addEventListener('change', () => {
      if (all.checked) this.excluded.clear();
      else for (const file of files) this.excluded.add(file.path);
      for (const box of this.detail.querySelectorAll<HTMLInputElement>('input.choose')) box.checked = all.checked;
      this.showChoice();
    });
    this.message.disabled = files.length === 0 || busy;
    fill(this.detail, h('frontier-stack', { fill: true, gap: '0' },
      h('frontier-row', { padding: '4', gap: '3' },
        this.layout === 'compact' ? h('button', { type: 'button', 'data-variant': 'ghost', 'aria-label': t('changes.back'), ...said(t('changes.back'), t('info.back')), onclick: () => this.select(null) }, icon(...backIcon)) : null,
        h('frontier-stack', { gap: '1' },
          h('h2', {}, name),
          h('frontier-row', { wrap: true, gap: '2' },
            changes ? h('frontier-badge', { 'data-tone': files.length > 0 ? 'warning' : 'success' }, t(files.length === 1 ? 'changes.one_change' : 'changes.count', { count: files.length })) : null,
            h('small', {}, t('changes.meta', { project: project.name, worker: this.workerOf(project) })),
          ),
        ),
      ),
      h('frontier-scroll', {}, h('frontier-stack', { class: 'detail', padding: '4', gap: '5' },
        why ? h('div', { role: 'status', 'data-tone': tone }, sentence(why)) : null,
        committing ? h('div', { role: 'status', 'data-tone': 'info' }, committing.step ? sentence(committing.step) : t('changes.committing')) : null,
        h('dl', {},
          h('dt', {}, t('changes.branch')), h('dd', {}, changes ? (changes.branch !== null ? h('code', {}, changes.branch) : t('changes.detached')) : workspace.branch !== null ? h('code', {}, workspace.branch) : t('changes.unread')),
          changes ? [h('dt', {}, t('changes.upstream')), h('dd', {}, changes.upstream !== null ? t('changes.tracking', { upstream: changes.upstream, ahead: changes.ahead, behind: changes.behind }) : t('changes.no_upstream'))] : null,
          h('dt', {}, t('changes.directory')), h('dd', {}, h('code', {}, workspace.directory)),
          h('dt', {}, t('changes.sessions')), h('dd', {}, workspace.sessionIds.length === 0 ? t('changes.no_sessions') : t(workspace.sessionIds.length === 1 ? 'changes.one_session' : 'changes.session_count', { count: workspace.sessionIds.length })),
        ),
        changes ? h('section', { 'aria-label': t('changes.commit_section') },
          h('frontier-card', {},
            h('frontier-stack', { gap: '3' },
              h('label', said(t('changes.message'), t('info.message')), t('changes.message'), this.message, this.messageMissing),
              h('frontier-row', { wrap: true },
                files.length === 0 ? h('small', {}, t('changes.clean')) : null,
                h('frontier-spacer'),
                commitButton,
              ),
            ),
          ),
        ) : null,
        changes ? h('section', { 'aria-labelledby': 'files-heading' },
          h('frontier-stack', { gap: '2' },
            h('frontier-row', { gap: '2', class: 'files-heading' },
              files.length > 0 ? all : null,
              h('h3', { id: 'files-heading' }, t('changes.files', { count: files.length })),
              h('frontier-spacer'),
              files.length > 0 ? discardChosen : null,
            ),
            ...files.map((file) => this.fileElement(entry, file, busy)),
          ),
        ) : null,
        this.log.length > 0 && changes ? h('section', { 'aria-labelledby': 'log-heading' },
          h('frontier-stack', { gap: '2' },
            h('h3', { id: 'log-heading' }, t('changes.log')),
            h('table', { class: 'log' },
              h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, t('changes.log_commit')), h('th', { scope: 'col' }, t('changes.log_subject')), h('th', { scope: 'col' }, t('changes.log_author')), h('th', { scope: 'col' }, t('changes.log_when')))),
              h('tbody', {}, ...this.log.map((commit) => h('tr', {},
                h('td', {}, h('code', {}, commit.shortHash)),
                h('td', {}, commit.subject),
                h('td', {}, commit.author),
                h('td', {}, new Intl.DateTimeFormat(this.context.currentSurface.language(), { dateStyle: 'medium', timeStyle: 'short' }).format(commit.authoredAt)),
              ))),
            ),
          ),
        ) : null,
      )),
    ));
    this.choice = { files, busy, commit: commitButton, discard: discardChosen, all };
    this.showChoice();
  }

  // The commit button and Discard chosen say and allow what the ticked boxes choose.
  private showChoice(): void {
    if (this.choice === null) return;
    const { files, busy, commit, discard, all } = this.choice;
    const chosen = files.filter((file) => !this.excluded.has(file.path)).length;
    const total = files.length;
    commit.textContent = chosen < total
      ? this.t('changes.commit_chosen', { count: chosen, total })
      : this.t(total === 1 ? 'changes.commit_one' : 'changes.commit', { count: total });
    commit.disabled = busy || chosen === 0;
    discard.disabled = busy || chosen === 0;
    all.checked = total > 0 && chosen === total;
    all.indeterminate = chosen > 0 && chosen < total;
    all.disabled = busy;
  }

  private fileElement(entry: Entry, file: WorkspaceFileChange, busy: boolean): HTMLElement {
    const t = this.t;
    const workspaceId = entry.workspace.id;
    const diff = h('pre', { class: 'diff', tabindex: '0', role: 'region', 'aria-label': t('changes.diff_of', { path: file.path }), 'aria-busy': 'true', ...said(t('changes.diff_of', { path: file.path }), t('info.diff')) }, t('changes.loading'));
    const discard = h('button', { type: 'button', 'data-variant': 'ghost', 'data-size': 'small', 'data-tone': 'danger', disabled: busy, ...said(t('changes.discard'), t('info.discard')) }, t('changes.discard'));
    discard.addEventListener('click', () => void this.discard(entry, [file]));
    const box = h('input', { type: 'checkbox', class: 'choose', 'aria-label': t('changes.choose', { path: file.path }), disabled: busy, ...said(t('changes.choose_title'), t('info.choose')) });
    box.checked = !this.excluded.has(file.path);
    box.addEventListener('change', () => {
      if (box.checked) this.excluded.delete(file.path);
      else this.excluded.add(file.path);
      this.showChoice();
    });
    const details = h('details', { open: this.openDiffs.has(file.path) },
      h('summary', said(file.originalPath ? `${file.originalPath} → ${file.path}` : file.path, t('info.file')),
        h('frontier-badge', { 'data-tone': kindTones[file.kind], title: t(`kind.${file.kind}`), 'aria-hidden': 'true' }, kindLetters[file.kind]),
        h('span', { class: 'visually-hidden' }, t(`kind.${file.kind}`)),
        file.originalPath ? pathElement(`${file.originalPath} → ${file.path}`) : pathElement(file.path),
      ),
      h('frontier-card', { 'data-variant': 'sunken' },
        h('frontier-stack', { gap: '2' },
          h('frontier-row', { justify: 'end' }, discard),
          diff,
        ),
      ),
    );
    const load = async () => {
      const answer = await this.context.projects.diff(workspaceId, file.path);
      diff.removeAttribute('aria-busy');
      if (!answer.ok) {
        diff.textContent = sentence(answer.message);
        return;
      }
      const lines = parseDiff(answer.value.diff);
      const empty = t(withoutLines(answer.value.diff, answer.value.binary));
      fill(diff, ...(lines.length === 0 ? [h('span', { 'data-sign': 'h' }, empty)] : lines.map((line) => h('span', { 'data-sign': line.sign }, line.line))),
        answer.value.truncated ? h('span', { 'data-sign': 'h' }, t('changes.truncated')) : null);
    };
    details.addEventListener('toggle', () => {
      if (details.open) {
        this.openDiffs.add(file.path);
        void load();
      } else {
        this.openDiffs.delete(file.path);
      }
    });
    if (details.open) void load();
    return h('div', { class: 'file' }, box, details);
  }

  // Commits the chosen files, or every change where every file is chosen,
  // following each step and hook as it starts.
  private async commit(entry: Entry, files: readonly WorkspaceFileChange[]): Promise<void> {
    const workspaceId = entry.workspace.id;
    if (this.message.value.trim() === '') {
      this.wantMessage(this.t('changes.message_required'));
      this.message.focus();
      return;
    }
    const chosen = files.filter((file) => !this.excluded.has(file.path));
    if (chosen.length === 0 || this.committing.has(workspaceId)) return;
    const committing: Committing = { name: this.nameOf(entry.workspace), step: '' };
    this.committing.set(workspaceId, committing);
    this.draw(true);
    const message = this.message.value;
    const input = chosen.length === files.length ? { message } : { message, paths: pathsOf(chosen) };
    const answer = await this.context.projects.commit(workspaceId, input, (step) => {
      committing.step = step;
      this.draw();
    });
    this.committing.delete(workspaceId);
    const outcome = commitOutcome(this.t, committing.name, answer, chosen);
    const here = this.selected === workspaceId;
    if (answer.ok && here) {
      this.message.value = '';
      this.excluded.clear();
      this.openDiffs.clear();
    }
    this.draw(true);
    if ('field' in outcome) {
      if (here) {
        this.wantMessage(outcome.text);
        this.message.focus();
      } else {
        void this.context.toasts.show({ text: `${this.t('changes.commit_failed', { name: committing.name })} ${outcome.text}`, tone: 'danger', priority: 'high' });
      }
    } else {
      void this.context.toasts.show(outcome.toast);
    }
    await this.reload();
  }

  // Discarding cannot be undone, so the person is asked first; where they
  // cannot be asked, nothing is discarded.
  private async discard(entry: Entry, files: readonly WorkspaceFileChange[]): Promise<void> {
    if (files.length === 0) return;
    const paths = pathsOf(files);
    const confirmed = await this.context.modals.confirm({
      title: this.t('changes.discard_title'),
      message: discardQuestion(this.t, files),
      confirmLabel: this.t('changes.discard'),
      danger: true,
    });
    if (!confirmed.ok) {
      void this.context.toasts.show(discardOutcome(this.t, paths, confirmed));
      return;
    }
    if (confirmed.value !== true) return;
    const answer = await this.context.projects.discard(entry.workspace.id, paths);
    void this.context.toasts.show(discardOutcome(this.t, paths, answer));
    for (const name of paths) {
      this.openDiffs.delete(name);
      if (answer.ok) this.excluded.delete(name);
    }
    await this.reload();
  }
}

export function mountChanges(context: PanelContext, layout: Layout): PanelMountAnswer {
  // A Frontier older than Projects has no version control to show.
  if (!('projects' in context) || context.projects === undefined) return { ok: false, unavailable: true, message: text(context, 'changes.older_frontier') };
  return new ChangesApp(context, layout).start();
}

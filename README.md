# Git provisioner

A Frontier Workspace Provisioner for git repositories: a person makes the
directory of a repository on a worker a Workspace, and each session in it works
in a worktree of its own. It is one of
Frontier's Initial Applications, written against Frontier's Application
Interface (`interfaces/application.d.ts`) like any other Application.

Its id is `github.com/frontierengineer/application-git-provisioner`, the repository it
is published from.

## What it does

A person chooses a directory on a worker, and how many sessions may work in it
at once, eight by default. Frontier chooses which free slot a session takes; the
provisioner only makes the slots and sets a session's work up in one.

- **Assess** answers 1 for the top of a git repository, and proposes its default
  branch as the base and `.frontier-worktrees/<name>` beside it, written out in
  full, as the worktree directory. It answers 0 for any other directory. A
  repository with no commits, or one git cannot read, is a failure saying why.
- **Provision** makes every worktree as the workspace is set up and as its
  number of slots is raised, in a pool beside the repository, each detached at
  the base. It never makes or clones a repository, or makes the directory: one
  that is no repository is refused. A worktree
  already where a slot goes is taken as that slot, and none is ever removed.
  When git fails after some new worktrees are made, those that stand are
  answered with the failure as the workspace's problem; when none was made,
  it is a failure.
- **Take** checks out the session's own branch in the worktree,
  `<branch prefix><work name>`, `frontier/<work name>` by default, made from the
  base when it is new. When the branch's tip is a commit Frontier made of
  uncommitted work, marked with a `Frontier-Work-In-Progress` trailer, it is
  undone with a mixed reset, so that work is back as uncommitted changes.
- **Release** keeps everything uncommitted, untracked files included, as such a
  marked commit on the session's branch, then detaches the worktree so the
  branch is free for the next session that takes it. If keeping fails, the
  session keeps the worktree.
- **Teardown** removes the free worktrees it is given, when the number of slots
  is lowered or the workspace is removed. A worktree with uncommitted changes
  fails it, naming the worktree, and nothing is removed. Each is removed from the repository it
  belongs to. When git fails after
  some are removed, those still standing are answered with why. It never
  touches the repository itself or any branch.
- **Measure** reports a worktree's size on disk and its last change, within a
  call's wait: what cannot be read in 10 seconds is reported as unknown.

Every git run has a deadline of 10 minutes, so a git that hangs never holds the
repository. Uncommitted work found in a worktree as it is taken, left by a
session that never released it, is kept as a marked commit on its branch, or on
a branch of its own when it was on none. Git locks left behind by a killed git
process are cleared once they are two minutes old.

## Reviewing changes

The Application also contributes **Changes**, two panels a person places in a
deck that list every git worktree a session works in, with what changed in each.
For the chosen one it shows the branch and where it tracks, each changed file
with its diff, and the latest commits. A person commits every change with a
message, or discards one file's changes after confirming, since that cannot be
undone. Each worktree a session takes is recorded in the Application's store
under `held/`, by the session's id, and removed as the session releases it, so
the views and methods know where each one is.
Changes is plain HTML and `frontier-*` elements, drawn by Frontier's Design
System in the person's own appearance. The wide panel needs a pointer and at
least 640 by 360 pixels, and shows the list beside the chosen worktree; the
one-at-a-time panel fits 320 by 320 and works by touch, showing the list, then
one worktree. The **Review changes** action opens Changes in a target of the
deck shown, the area a person marks for what opens, or brings it forward where
it is already open there; a deck with no target says so.

The work is done by host methods that agents and other Applications call too,
running git in the session's worktree on its worker through the context. A read is cut at 20
seconds, inside the 30 seconds a call waits: the git is killed, and the answer
says what did not finish and whether trying again can help. A commit runs the repository's
hooks, which can take longer, so `commit-workspace` is a publication: it says
it started at once, then each step (adding, committing, and each hook as git
starts it, read from git's trace2 events), then how it ended, and runs to its end if its subscriber
leaves; `workspace-status` reports how the last one ended.

| Method | What it does |
| --- | --- |
| `list-workspaces` | Every git worktree a session works in. |
| `workspace-status` | A session's worktree: its branch, upstream, and every changed file with its kind. Each method but the list names the session by `sessionId`. |
| `workspace-diff` | One file's changes against its last commit, untracked files included. |
| `workspace-log` | The branch's latest commits. |
| `commit-workspace` | A subscription: commits every change, or the given files, with a message, publishing `started`, each `step`, then `committed` or `failed`. |
| `discard-changes` | Returns the given files to their last commit. |

## Configuration

| Field | Meaning |
| --- | --- |
| Base | The branch or commit each session's new branch starts from. Default the repository's current commit. |
| Branch prefix | Put before the name of each session's work to make its branch. Default `frontier/`. |
| Worktree directory | Where the worktrees live. Default `.frontier-worktrees/<repository name>` beside the repository. |

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data: its provisioner, configuration fields and slots. |
| `worker.ts` | The worker bundle's registration. |
| `src/provisioner.ts` | The provisioner's hooks. |
| `host.ts`, `src/review.ts` | The review methods. |
| `surface.ts`, `src/view/` | The two Changes panels. |
| `src/git.ts` | Running git, with stale lock recovery. |
| `translations.json` | Every message a person reads, by token. |
| `test/` | Unit tests against real git repositories in temporary directories, and a browser test of Changes. |

## Developing

The Application is checked the way it ships, against a Frontier checkout:

```sh
npm test            # or: node scripts/check.mjs
```

It type-checks every bundle against the checkout's Application Interface
(`interfaces/application.d.ts`), runs the tests with Node's test runner, and
bundles each entry file the way the Host does. It finds the checkout at
`../../frontier` (a `frontier` beside the directory holding this repository), or
at `FRONTIER_REPO`, and borrows TypeScript, esbuild, Playwright and Node's types from it,
so that checkout's dependencies must be installed. It needs Node.js 22.6 or
later and git. No test reaches the network; the tests work on real git repositories in a temporary directory.

The browser test draws both Changes panels inside the Design
System the checkout provides, in the dark and the light scheme; with
`VIEW_SHOTS=<directory>` it keeps a screenshot of each.

To try it in Frontier itself, put this repository in the `applications`
directory beside a Frontier checkout, as `git-provisioner`; a Source Build of that
checkout carries every Application there as an Initial Application, so a new
installation starts with it. From the checkout, `bash modcon/scripts/tool.sh ui
--remake --applications <that directory>` makes the Electron app with them and
photographs it.

## License

MIT, as `LICENSE` states.

# Changes

What changed in each workspace of a project, to review file by file, commit or
discard. It is one of Frontier's Initial Applications, written against
Frontier's Application Interface (`interfaces/application.d.ts`) like any other
Application.

Its id is `github.com/frontierengineer/application-git-provisioner`, the
repository it is published from. It was once Frontier's Workspace Provisioner
for git repositories; Frontier's Projects took that work over, making each
project's worktrees itself, and the Application kept its id and repository.

## What it does

Two panels a person places in a deck list every project, each with its
workspaces under it by name: its own checkout and its worktrees, as Frontier
reads them. A person shuts a project by its heading, or groups the workspaces
by worker or lists them all by name instead, and the panel keeps both for
their Surface. Each workspace says how many changed files it has, a file
staged and changed again counting once, or why it cannot say: being made or
removed, not ready for a problem of its own or of its project, such as its
directory or its worker gone, or its worker out of reach; the chosen one
says the problem in words. For the chosen one it shows its branch and where
it tracks, how many sessions work in it, each changed file with its diff, a
renamed file's against the file it came from, and the latest commits.

- **Commit**: every changed file is chosen at first, and a person leaves files
  out by their boxes, writes a message and commits. With every file chosen it
  commits every change; with some, those paths, a renamed file by its new
  path, which Frontier commits with the path it came from so the rename goes
  in whole. Each step, and each of the repository's hooks, shows as it
  starts. A commit that failed stays as a toast until the person dismisses
  it, since the hooks may have run while they looked away; one refused for
  its message is said by the message field. When the worker was lost before
  it answered, git may still have committed, so the toast says it is not
  known and the list, read again, shows whether it did.
- **Discard**: one file's changes, or every chosen file's, after the person
  confirms, since it cannot be undone. A renamed file discarded brings back
  the file it came from. Where the person cannot be asked, nothing is
  discarded. When git stops after returning some, the toast says how many of
  the paths were returned, and the list, read again, shows the rest to
  discard again.

A project added, changed or removed, or a workspace of one made, joined, left
or removed, shows as Frontier tells of it. A file changed in a workspace is not
told, so what is shown is read again as the panel comes in front, and every 10
seconds while it is.

Version control is Frontier's: every read, commit and discard goes through
`context.projects`, and the Application runs git nowhere. It has no worker or
host bundle and no methods of its own; an agent or another Application reads,
commits and discards a workspace's changes through Frontier itself.

Changes is plain HTML and `frontier-*` elements, drawn by Frontier's Design
System in the person's own appearance; its workspaces are a `frontier-list`,
grouped and listed as every Application's lists are. The wide panel needs a pointer and at
least 640 by 360 pixels, and shows the list beside the chosen workspace; the
one-at-a-time panel fits 320 by 320 and works by touch, showing the list, then
one workspace. The **Review changes** action opens Changes in a target of the
deck shown, the area a person marks for what opens, or brings it forward where
it is already open there; a deck with no target says so. On a Frontier older
than Projects, the panels say so in place of the view.

## Layout

| Path | What |
| --- | --- |
| `contributions.json` | The Application as data: its two panels and its action. |
| `surface.ts` | The panels' registration and the Review changes action. |
| `src/view/` | The Changes view. |
| `src/outcomes.ts` | What a commit or a discard is said to have come to, and the paths it names. |
| `src/text.ts` | Translating and wording. |
| `translations.json` | Every message a person reads, by token. |
| `test/` | Unit tests of the contributions, the action and the outcomes, and a browser test of both panels against a stand-in for Frontier's Projects. |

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
later. No test reaches the network.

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

# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/), and the project uses [Semantic Versioning](https://semver.org/) once it reaches a first release.

## Unreleased

Changes are listed under the day they landed, newest first. There is no tagged release yet.

### 2026-12-04

#### Added
- A *Compare with* menu in the toolbar chooses what counts as changed: the last commit (HEAD, as before), the session start (the files as they were when you first opened the panel in this window), or a snapshot you took. The graph, the status bar and *Log Changes* all use the same choice, and it is remembered per workspace. The status bar says what it compares with when it is not the last commit, e.g. `Vibe Review: 3 changed since snapshot 14:32`. The menu is hidden in a folder that is not a git repository.
- **Vibe Review: Take Snapshot** (also *Take snapshot now* in the menu) saves the files as they are and shows only what changes from there. Snapshots are kept in git under a private ref (`refs/vibe-review/snapshots/`) without touching your staging area, branches, stash or files. The newest 20 are kept, plus the 3 newest session starts, so reloading the window never pushes out a snapshot you took.

#### Changed
- For developers: each window now runs a local bridge, a small HTTP server on `127.0.0.1` with a random port and token, that Claude Code hooks and the MCP endpoint will use in coming steps. Tools find it through a file in the extension's storage. Nothing user-visible yet; *Show Bridge Info (debug)* prints how to reach it. See *Local bridge* in CONTRIBUTING.md.

#### Fixed
- Temporary index folders (`vibe-review-index-*` in the system temp folder) left behind by a crashed VS Code are deleted the next time the extension starts. The folder name now holds the id of the process that made it, so a running window's folders are never touched.

### 2026-10-27

#### Added
- Frameworks are a second strategy next to languages (`FrameworkStrategy`, registered in `src/frameworks/index.ts`). A framework finds the project folders that use it (so monorepos work) and labels notable files. Next.js is the first one: App Router files (page, layout, route handler, loading, error, not-found, template, default), Pages Router files (page, API route, `_app`, `_document`), middleware/proxy/instrumentation and `next.config` get a chip on their card.
- A Routes view for Next.js (pick it in the new *View* menu, which appears when a project has routes). One card per URL segment lists the files that make it up (layout, template, loading, error, page, route handler, `pages/` files), with the segments below it to its right; click a card's title to fold the routes below it. Route groups `(shop)` and parallel-route slots `@modal` are not part of the URL, a private `_folder` is not a route, and the same URL in two projects of a monorepo stays apart. Files outside every route (components, libraries) sit in a "Not in a route" card that lists the ones that changed or touch a change, so no change is out of sight.
- Framework roles have colors. A framework maps its files onto a small shared vocabulary (page, layout, api, boundary, middleware, config) with the optional `role(path)` of `FrameworkStrategy`, and the diagram colors the role label of a file card and of the rows of a route card, and tints the header of both (page blue, layout purple, API green, loading/error orange, middleware red, config grey). The colors come from the VS Code theme, and the same role has the same color in every framework.
- A framework can say which URL a file belongs to: the optional `route(path)` of `FrameworkStrategy`. The core carries it, with the project folder, on the file's node (`route`, `project`) and never interprets it.
- Full System groups files into folder boxes, one per parent folder (`web/components` and `admin/components` stay separate; a label gets enough of the path to tell same-named folders apart). A folder with a changed file is open as a frame around its file cards; the others are collapsed into one small card with the file count and the number of changed files. Click a box to open or close it. Arrows that reach a collapsed folder end at its card, and arrows between the same two ends are merged, so the overview shows a few dozen arrows instead of one per symbol link. The Changes view is not grouped. Picking a file in the sidebar opens its folder first.

#### Changed
- Views are pluggable. A `ViewRenderer` (`webview/src/views/`) says where everything goes for one way of drawing the graph, keeps the reader's choices (which folders are open) as plain state, and is made of pure functions that are unit tested. The two existing views, *files* (Changes) and *folders* (Full System), are the first renderers; the app no longer knows about folders. A new kind of view is one file plus one line in `views/index.ts`. A renderer also names itself for the picker (`label`), says when it can show a graph (`isAvailable`) and which node shows a file for the camera (`nodeFor`).
- The layout uses ELK's network-simplex layering and placement, which cut the height of a 74-file Full System diagram by about 30%.

#### Fixed
- CI failed at `npm run typecheck` because three files left over from an abandoned branch (`webview/src/folders.ts`, `webview/src/FolderOverview.tsx`, `test/folders.test.ts`) were committed. They are removed.

### 2026-10-19 to 2026-10-23: first alpha

TypeScript, JavaScript and Next.js projects.

#### Added
- A diagram of the git working tree: one card per changed file with its symbols (classes with members, components, hooks, functions, types), and arrows from the symbol that uses something to the symbol it uses. A "Full system" view shows the whole workspace.
- Where to start: changed files are grouped into features (files that import each other), each with its own reading order, a "start here" mark, numbered badges, and a reason per file.
- Hover a card or symbol to light up everything it uses and is used by, with the rows on the route marked.
- Click a symbol to open it beside the graph on its first changed line, with the symbol, the changed lines and the exact words that depend on it marked in color; links in the editor hover walk the route.
- Live refresh when files change, a status bar item (`Vibe Review: N changed`), an "editing" indicator, placeholder cards for files that are being created, and a follow mode for the view (with *Resume follow*).
- Large changed files collapse to what changed; *Full view* opens everything.
- Cards stand out from the canvas; the colors follow the VS Code theme.
- `npm run install:vscode` builds a `.vsix` and installs it into your normal VS Code, and the README has an install and quick start guide.
- A `Ctrl+Shift+B` task that opens the development window without a debugger (avoids the F5 "extension host did not start in 10 seconds" error).


#### Changed
- Bigger text and cards, higher contrast for secondary text, thicker arrows and larger connection points, so the diagram is easier to read.

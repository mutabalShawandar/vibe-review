# Vibe Review — VS Code extension plan

## Context
AI-generated ("vibe coded") changes land fast and reviewers don't know where to start. The extension shows the current git changes as a live dependency diagram (files, with their classes/interfaces/functions inside), highlights what changed, what depends on it, and suggests a review order. Empty project, built from scratch.

## Vision
The ultimate goal: an extension that runs next to Claude Code (or any coding agent) and makes vibe coding a **visual process**. While an agent edits the project, the reviewer watches the change appear as a live class-diagram-like graph and always knows where to start reviewing.

What this means for the design:
- **Works with any agent, knows the one you use.** Changes still come from git, so any tool that writes files works. On top, an agent connection (Claude Code first, through hooks and MCP) tells us which prompt caused which change, what the agent is touching right now, and why. See *Phase 2*.
- **Live is the point.** Step 8 (live refresh) is core, not polish: the graph must update as files change, without losing the reviewer's place (selected card, "reviewed" marks, zoom).
- **Clear at first sight.** The code analysis decides what exists (files, symbols, links); an AI decides how to tell it (groups, colors, order, what to fold). A reviewer should understand what happened from the first look, and ask the agent about any change.

## Working rule
Every step below is small, runnable, and reviewed before the next one starts.

## Decisions (confirmed)
- Changes = git working tree vs HEAD (+ untracked), refreshed on file save/change.
- Graph = file nodes, import edges; symbols listed inside nodes, changed ones highlighted (via diff hunk line ranges).
- Parsing = tree-sitter (WASM, `web-tree-sitter`) for every language; per-language grammar + `.scm` query files.
- v1 stacks: TypeScript/Next.js and Python/FastAPI. New stacks must be a drop-in.

## Architecture (Strategy pattern)
One interface, one folder per language; core never mentions a language.

```
src/
  core/
    types.ts             FileAnalysis, SymbolInfo, GraphModel, ChangeSet
    LanguageStrategy.ts  interface: id, extensions, grammarWasm,
                         extract(tree, source) -> {symbols, imports}
                         resolveImport(spec, fromFile, ctx) -> file | undefined
                         isEntryPoint?(file) -> hint (Next page/route, FastAPI router)
    StrategyRegistry.ts  register/lookup by extension
    GraphBuilder.ts      files -> nodes/edges, marks changed/dependent/dependency, review order
  changes/
    GitChangeProvider.ts `git diff -U0 --relative HEAD` + untracked -> ChangeSet (file -> line ranges)
  languages/
    typescript/          TypeScriptStrategy.ts, queries/*.scm, tsconfig path-alias resolution
    python/              PythonStrategy.ts, queries/*.scm, package/relative import resolution
    index.ts             the ONLY place strategies are registered
  ui/
    ReviewPanel.ts       webview host, debounced refresh, open-file messages
  extension.ts           activate, command `vibeReview.open`, file watcher wiring
webview/                 React app (React Flow + elkjs); consumes GraphModel JSON only, knows nothing about languages
test/                    per-strategy fixtures + GraphBuilder tests
```
Adding a stack = new folder in `languages/` + one line in `languages/index.ts`. Nothing else changes.

## Open-source contribution setup
Project is open source, so contributor conventions exist from day one:
- `CONTRIBUTING.md`: setup, F5 debugging, tests, and a "how to add a language" pointer.
- `.github/PULL_REQUEST_TEMPLATE.md`: summary, linked issue, type of change, how it was tested, screenshots of the diagram if UI changed, checklist (tests, docs, no language-specific code in `core/`).
- `.github/ISSUE_TEMPLATE/`: `bug_report.md`, `feature_request.md`, `new_language_support.md`.
- Commit convention: Conventional Commits (`feat(python): ...`, `fix(core): ...`), documented in CONTRIBUTING.md; enforced by commitlint + husky (added in step 0b, optional to turn on).
- `CODE_OF_CONDUCT.md` (Contributor Covenant), `LICENSE` (Apache 2.0) and `NOTICE`, `.editorconfig`, `.gitignore`, `CHANGELOG.md`.
- CI (`.github/workflows/ci.yml`): lint, typecheck, test on PRs.

## Incremental steps
0. **Repo hygiene** (before any code): `git init`, LICENSE, .gitignore, .editorconfig, CONTRIBUTING, PR/issue templates, commit convention doc, CODE_OF_CONDUCT. *Check: you read the templates and adjust wording.*
   - 0b (later, after scaffold): commitlint/husky and CI workflow, since they need package.json.
1. **Scaffold**: package.json, tsconfig, esbuild bundling, F5 launch config, `Vibe Review: Open` command showing an empty panel. *Check: panel opens.*
2. **Core types + Strategy interface + registry** (no logic). *Check: review the interface together — the key design point.*
3. **GitChangeProvider**, output to an output channel. *Check: edit a file, see it listed with line ranges.*
4. **Tree-sitter loader + TypeScript strategy**: symbols and imports for one file, logged. *Check: run on a real Next.js file.*
5. **TS import resolution** (relative, tsconfig `paths`/`@/`, index files).
6. **GraphBuilder** over the TS strategy: nodes/edges/status/review order as JSON. Unit tests.
7. **Webview graph** (React Flow + elkjs), in small sub-steps:
   - 7a. Webview app scaffold (React + `@xyflow/react`, bundled locally with esbuild, no CDN). *Done.*
   - 7b. Auto layout with `elkjs` (left-to-right: dependencies left, dependents right). *Done.*
   - 7c. **Richer extraction, so cards can look like a class diagram** (core + strategy, no UI yet):
     - 7c-1. Members and kinds: `SymbolInfo.members` (methods and properties of classes, members of interfaces), new kinds `method`, `property`, `component` (PascalCase function or arrow that returns JSX) and `hook` (`useX`).
     - 7c-2. Import bindings: each import records which names it brings in (named, default, namespace, type-only), not just the module.
     - 7c-3. Usage inside files: for each top-level symbol, which imported names it references. The strategy reports raw references; core matches them against the bindings, so the matching logic is language-independent.
     - 7c-4. GraphBuilder produces symbol-to-symbol links (`GraphEdge.uses: { fromSymbol, toSymbol }[]`) and applies relevance: changed files list all their symbols (changed ones flagged), connected files list only the symbols used by or from the change.
   - 7d. **Class-diagram cards** (webview): header with file name and folder, compartments by kind (classes with methods and properties, components, hooks, functions, types), changed symbols highlighted, a connection point per symbol so arrows run from the exact symbol that uses something to the exact symbol it uses. Card height computed for elkjs.
   - 7e. **Where to start**: review-order sidebar (one-line reason per file), number badges and a "start here" mark on the graph, "reviewed" checkmarks, click a file or symbol to open it at that line. Connected (dependent/dependency) files drawn dimmer. *Done, except the "reviewed" checkmarks.*
   - 7f. Interaction: hover highlights a chain of arrows and dims the rest, filters by status, minimap, collapsible folder groups in the full-system view, scope toggle polish. *Hover highlights the whole route and click opens the code; filters, minimap and folder groups are still open.*
8. **Live refresh**: file watcher + debounce + analysis cache (by mtime). *Done, with follow mode, an editing indicator and placeholders for new files.*
9. **Python strategy** (imports, relative imports, classes/functions, FastAPI router hints). Proves the pattern with a second stack.
10. **Polish/docs**: "how to add a language" guide, README, packaging with vsce.

## Phase 2: agent-aware, AI-shaped review

**Goal.** The diagram stops being a raw dependency graph that the reviewer has to decode. It becomes a short visual story of what the agent did for each prompt: named, colored groups in reading order, with mechanical edits folded away and an *Ask* button on every change that goes back to the agent that made it.

**Scope for now:** Claude Code and MCP only. Codex, Copilot and others come later through the same MCP server. No research step: unknowns are checked inside the step that needs them.

### Principles
- **Git stays the source of truth for changes.** Baselines per prompt are git snapshots, so nothing new has to be trusted.
- **The code decides what exists, the AI decides how to tell it.** The AI returns a structured *review plan*, never a drawing. The extension checks the plan against the real graph before using it: unknown files or links are rejected, and every changed file must land in a group. A missing or invalid plan falls back to today's views.
- **The agent adds meaning, never facts.** What an agent reports (intent, notes) is shown as the agent's words, next to what git and the analysis say.
- **Everything agent-specific is an adapter** (`src/agents/<agent>/`), the same plug-in idea as languages and frameworks.

### Pieces
- **Git snapshots.** At a prompt boundary, the working tree (with untracked files, minus ignored ones) is written to a git tree through a temporary index (`GIT_INDEX_FILE`), so the user's index, branches and stash are never touched. The tree is kept under a private ref (`refs/vibe-review/...`) so git does not garbage-collect it. Baselines: `HEAD` (today), *session start*, *last prompt*.
- **Local bridge.** The extension runs one small HTTP server on `127.0.0.1` (random port, random token, written to a file in the extension's storage). It serves the MCP endpoint and receives hook events.
- **Claude Code hooks.** A command *Vibe Review: Connect Claude Code* adds hooks to the project's `.claude/settings.local.json` (after showing the user what it writes). A tiny hook script forwards each event to the bridge:
  - `SessionStart`: remember the session id, take the *session start* snapshot.
  - `UserPromptSubmit`: take the *last prompt* snapshot, remember the prompt text.
  - `PostToolUse` (Edit, Write, MultiEdit): mark the file as "agent is editing" right away (before the file watcher notices).
  - `Stop`: the prompt is finished; ask for a review plan.
- **MCP server.** Registered for Claude Code (`.mcp.json` or `claude mcp add`). First tools: `get_review_state` (baseline, changed files, current plan), `annotate_change(file, lines, note)` (the agent explains a change), `submit_review_plan(plan)` (the agent itself can hand in the plan).
- **Review plan** (`core/ReviewPlan.ts`): groups `{ id, title, summary, color, files, kind: feature | mechanical | config | test }`, a story order of groups, per-file one-line notes, emphasized links, risk marks `{ file, symbol?, reason }`. Pure types plus a pure validator, tested without any AI.
- **Story view** (`webview/src/views/storyView.ts`): a new `ViewRenderer`. One colored frame per group in story order, mechanical groups folded into one card ("+20 renames"), links outside the story faded, risk marks on cards, the group summary as the frame's caption.
- **Ask the agent.** An *Ask* button on a highlighted change opens a small chat beside the code, filled with the file, the changed lines and the prompt that caused them. It runs `claude -p` on the agent's own session (resumed and forked, so the live session is untouched), so the answer comes from the agent that knows why. Answers are saved next to the change.

### Steps
11. **Baselines from git snapshots** (no agent yet). *Done.*
    - 11a. `GitSnapshot`: write the working tree to a tree object through a temporary index, keep it under a private ref, list and prune old ones. Unit tests on a temporary repo. *Check: your index and `git status` are unchanged after a snapshot.*
    - 11b. `GitChangeProvider` diffs against any baseline (a commit or a snapshot tree), not only `HEAD`.
    - 11c. A *Compare with* menu in the toolbar: `HEAD`, *session start*, *last prompt*, plus a command to take a snapshot by hand. *Check: take a snapshot, edit, see only the new edit.*
12. **Local bridge**: HTTP server on `127.0.0.1` with token auth, start and stop with the extension, port file. *Check: `curl` a health endpoint.* *Built; your `curl` check is still open.*
13. **Claude Code adapter** (`src/agents/claude/`).
    - 13a. Hook script + *Connect Claude Code* command that writes the hooks (shows the diff, asks first).
    - 13b. Events wired in: prompt boundaries move the *last prompt* baseline, the session id is stored, `PostToolUse` lights up the file being edited.
    - 13c. A prompt timeline in the sidebar: one row per prompt (its text, files changed); click one to see only that prompt's changes. *Check: run two prompts in Claude Code, switch between them.*
14. **MCP server** on the bridge, registered for Claude Code: `get_review_state`, `annotate_change`. Agent notes show on the cards. *Check: ask Claude to explain a change through the tool, see the note appear.*
15. **Review plan**: types + validator in core, with hand-written plans as test fixtures (one taken from a real messy diff). No UI.
16. **Story view**: draw a valid plan (colored groups, story order, folded mechanical groups, faded side links, risk marks). Shown with a hand-written plan first. *Check: you judge whether it is clearer than today's view; we iterate here until it is.*
17. **AI writes the plan.**
    - 17a. On `Stop`, run `claude -p` headless with the raw graph, the diff and the prompt, asking for JSON in the plan format; validate, then show it. Falls back to today's view on any failure.
    - 17b. `submit_review_plan` MCP tool, so the agent can hand in the plan itself; compare the two routes and keep the better one as the default.
18. **Ask the agent**: the *Ask* button and side chat, resuming and forking the agent's session; answers saved per change.
19. **Later**: Codex, Copilot and others through the MCP server; symbols and links from VS Code's language servers so languages need no code; an AI-inferred project profile (routes, roles) so frameworks need no code.

## Two views: changes and full system
The diagram has a toggle between two scopes (`GraphScope` in `core/types.ts`):
- **changes** (default): changed files + direct dependents/dependencies.
- **full**: every analyzed file in the workspace, with changed files highlighted and untouched ones as `unchanged`.

`GraphBuilder.build(changes, scope)` produces either model from the same cached analysis, so toggling is cheap and the logic stays in core (testable), not in the webview. The webview sends a `setScope` message; the host rebuilds and replies. Implemented in step 6 (builder) and 7d (toggle). The full scope needs a workspace scan, so it relies on the step 8 analysis cache and excludes `node_modules`, build output and anything in `.gitignore`.

**Large graphs:** in the full view, files are grouped by folder (collapsible groups, collapsed by default beyond a size threshold). Grouping is derived from the node `id` path in the webview, and elkjs supports hierarchical layout, so no extra data is needed in `GraphModel`. Done in step 7.

## Class-diagram view (decided)
Arrows are **symbol to symbol**: an arrow starts at the function/class/component that uses something and ends at the symbol it uses in the other file. Cards are **relevance-based**: changed files show everything they declare; connected files show only the symbols involved in the link to the change. Usage is detected by scanning the identifiers inside each symbol for imported names (approximate: it does not model shadowing or dynamic access, and it will be documented as such). Strategies stay language-specific only where they must be (reading the syntax tree); linking and filtering live in core.

## Review-order heuristic (step 6)
Changed files ordered dependencies-first (understand foundations before consumers), ties broken by number of dependents (largest blast radius first); strategy entry-point hints surface routes/pages.

## Verification
- Unit tests (vitest) per strategy with fixture files, and for GraphBuilder.
- Manual: F5 Extension Development Host on a sample Next.js app and a FastAPI app; edit files, confirm graph updates within ~1s and highlights correct nodes/symbols.

## Graph rendering decision
React Flow renders custom card nodes (file + symbols inside) and gives zoom/pan/minimap/selection for free. Layout is done by `elkjs` (chosen over dagre for better results on larger graphs; may run in a web worker if slow). The webview only receives plain `GraphModel` JSON from the extension host, so the UI library can be swapped without touching any language code.

## Risks to watch
- elkjs and React add bundle size to the webview (not the extension host); keep the webview a separate esbuild entry.
- WASM grammar bundling in a VS Code extension (tackled early in step 4, isolated).
- Large repos: scope analysis to changed files + 1 hop, cache parses.

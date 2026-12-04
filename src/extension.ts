import * as path from 'node:path';
import * as vscode from 'vscode';
import { BridgeServer } from './bridge/BridgeServer';
import { GitChangeProvider } from './changes/GitChangeProvider';
import { snapshotIndexCache } from './changes/SnapshotIndexCache';
import { sweepTempFolders } from './changes/tempFolderSweep';
import type { GraphScope } from './core/types';
import { createFrameworkRegistry } from './frameworks';
import { createRegistry } from './languages';
import { formatTime } from './ui/compareWith';
import { ReviewPanel } from './ui/ReviewPanel';
import { ReviewStatusBar } from './ui/ReviewStatusBar';
import { ChangeWatcher } from './workspace/ChangeWatcher';
import { ParserLoader } from './parser/ParserLoader';
import { NodeResolveContext } from './workspace/NodeResolveContext';
import { BaselineService } from './workspace/BaselineService';
import { GraphService } from './workspace/GraphService';

/** The local bridge of this window (see src/bridge/BridgeServer.ts); stopped in deactivate. */
let bridge: BridgeServer | undefined;

export function activate(context: vscode.ExtensionContext): void {
  // The "Vibe Review" tab in the Output panel; we log what the extension finds there.
  const output = vscode.window.createOutputChannel('Vibe Review');
  context.subscriptions.push(output);

  // The .wasm files are copied to dist/grammars by the build (see esbuild.mjs).
  const parser = new ParserLoader((fileName) => path.join(context.extensionPath, 'dist', 'grammars', fileName));

  // Knows which language strategy handles which file; see src/languages/index.ts.
  const registry = createRegistry();

  // A crashed VS Code leaves its private git index folders in the temp folder; delete those
  // of windows that are gone. In the background: it must never slow down or break startup.
  void sweepTempFolders().catch(() => undefined);

  // What the changes are compared with (HEAD or a snapshot), per workspace folder. The graph,
  // the status bar and Log Changes all ask it, so they always agree. The choice is
  // remembered per workspace (workspaceState).
  const baselines = new BaselineService(context.workspaceState);

  // Scans the workspace and builds graphs; its cache is shared by the panel and the debug commands.
  const graphService = new GraphService(registry, parser, createFrameworkRegistry(), baselines);

  // The local bridge: a small HTTP server on 127.0.0.1 that tools on this machine (Claude Code
  // hook scripts, later an MCP client) talk to. One per window, for the first workspace folder,
  // like everything else here. Its port and token go to a discovery file in globalStorage
  // (`bridges/<folder id>.json`), where the tools find them. Started in the background: a
  // failure is logged and must never break activation.
  const bridgeFolder = vscode.workspace.workspaceFolders?.[0];
  if (bridgeFolder) {
    const started = new BridgeServer({
      folder: bridgeFolder.uri.fsPath,
      version: String(context.extension.packageJSON.version ?? 'unknown'),
      discoveryDir: path.join(context.globalStorageUri.fsPath, 'bridges'),
      onError: (error) =>
        output.appendLine(`Bridge: a request failed: ${error instanceof Error ? error.stack : error}`),
    });
    bridge = started;
    started.start().then(
      (info) => output.appendLine(`Bridge listening on 127.0.0.1:${info.port}`),
      (error) => output.appendLine(`Bridge could not start: ${error instanceof Error ? error.message : error}`),
    );
  }

  // Notices file changes from any tool; the panel and the status bar both listen to it.
  const watcher = new ChangeWatcher();
  context.subscriptions.push(watcher, new ReviewStatusBar(watcher, baselines));

  context.subscriptions.push(
    vscode.commands.registerCommand('vibeReview.open', () => {
      ReviewPanel.show(context, graphService, watcher, baselines);
      // The session starts when this window first opens the panel: save the files as they are
      // now, so "Session start" can be picked in the Compare with menu. Only once per window
      // (later calls do nothing), and not on activation, so people who never open the panel
      // pay nothing. When agent sessions are known (Claude Code hooks), they start it instead.
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (folder) {
        void baselines.startSession(folder.uri.fsPath);
      }
    }),

    // Save the files as they are now and compare with them from here on. Also run by the
    // "Take snapshot now" entry of the Compare with menu.
    vscode.commands.registerCommand('vibeReview.takeSnapshot', async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        vscode.window.showWarningMessage('Vibe Review: open a folder first.');
        return;
      }
      try {
        const snapshot = await baselines.takeSnapshot(folder.uri.fsPath);
        vscode.window.setStatusBarMessage(
          `Vibe Review: snapshot ${formatTime(new Date(snapshot.createdAt))} taken; showing changes since then`,
          4000,
        );
      } catch (error) {
        // Most likely the folder is not a git repository, or git is missing.
        const reason = error instanceof Error ? error.message : String(error);
        vscode.window.showWarningMessage(`Vibe Review: could not take a snapshot. Is this folder a git repository? (${reason})`);
      }
    }),

    // Temporary step 3 command: prints git's view of the changes so we can verify them.
    vscode.commands.registerCommand('vibeReview.logChanges', async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        vscode.window.showWarningMessage('Vibe Review: open a folder first.');
        return;
      }

      output.show(true); // reveal the channel without stealing focus from the editor
      output.appendLine(`--- Changes in ${folder.uri.fsPath} ---`);
      try {
        // The same baseline as the graph and the status bar.
        const baseline = await baselines.baselineFor(folder.uri.fsPath);
        output.appendLine(`Compared with: ${baseline.kind === 'head' ? 'HEAD' : `snapshot tree ${baseline.tree}`}`);
        const changes = await new GitChangeProvider(folder.uri.fsPath, baseline).getChanges();
        if (changes.length === 0) {
          output.appendLine('(no changes)');
        }
        for (const change of changes) {
          const ranges = change.ranges.map((r) => `${r.start}-${r.end}`).join(', ');
          output.appendLine(`${change.kind.padEnd(8)} ${change.path}  [${ranges}]`);
        }
      } catch (error) {
        // Most likely git is missing or the folder is not a git repository.
        output.appendLine(`Failed to read git changes: ${error instanceof Error ? error.message : error}`);
      }
    }),

    // Temporary step 4c command: runs the real pipeline (registry -> parser -> strategy)
    // on the open file so the result can be compared with the file by eye.
    vscode.commands.registerCommand('vibeReview.analyzeActiveFile', async () => {
      const document = vscode.window.activeTextEditor?.document;
      output.show(true);
      if (!document) {
        output.appendLine('Open a file first.');
        return;
      }

      const strategy = registry.forFile(document.fileName);
      if (!strategy) {
        output.appendLine(`No language strategy for ${path.basename(document.fileName)}`);
        return;
      }

      // Imports are resolved relative to the workspace folder, with forward-slash paths.
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      if (!folder) {
        output.appendLine(
          'The file is not inside an open workspace folder. Open the project folder that contains it (File > Open Folder) and try again.',
        );
        return;
      }
      const relativePath = path.relative(folder.uri.fsPath, document.fileName).split(path.sep).join('/');
      const resolveContext = new NodeResolveContext(folder.uri.fsPath);

      try {
        const started = Date.now();
        const source = document.getText();
        const tree = await parser.parse(strategy.grammarFor(document.fileName), source);
        try {
          const analysis = strategy.extract({ path: relativePath, source, tree });
          output.appendLine(
            `--- ${path.basename(document.fileName)} (${strategy.id}, ${Date.now() - started} ms, ` +
              `syntax errors: ${tree.rootNode.hasError}) ---`,
          );
          output.appendLine(`Symbols (${analysis.symbols.length}):`);
          for (const symbol of analysis.symbols) {
            const uses = (names?: string[]) => (names ? `  uses: ${names.join(', ')}` : '');
            const defaultMark = symbol.isDefault ? '  (default export)' : '';
            output.appendLine(
              `  ${symbol.kind.padEnd(9)} ${symbol.name}  [lines ${symbol.startLine}-${symbol.endLine}]${defaultMark}${uses(symbol.references)}`,
            );
            for (const member of symbol.members ?? []) {
              output.appendLine(
                `      ${member.kind.padEnd(9)} ${member.name}  [lines ${member.startLine}-${member.endLine}]${uses(member.references)}`,
              );
            }
          }
          output.appendLine(`Imports (${analysis.imports.length}):`);
          for (const imported of analysis.imports) {
            const target = strategy.resolveImport(imported.specifier, relativePath, resolveContext);
            output.appendLine(
              `  line ${String(imported.line).padEnd(4)} ${imported.specifier}  ->  ${target ?? '(external or not found)'}`,
            );
            // The names this import takes, e.g. "getUsers, User (type), default as Page, * as db".
            if (imported.bindings.length > 0) {
              const names = imported.bindings.map((binding) => {
                const name = binding.imported === '*' ? '*' : binding.imported;
                const alias = binding.local && binding.local !== binding.imported ? ` as ${binding.local}` : '';
                return `${name}${alias}${binding.typeOnly ? ' (type)' : ''}${binding.reexport ? ' (re-export)' : ''}`;
              });
              output.appendLine(`        names: ${names.join(', ')}`);
            }
          }
        } finally {
          tree.delete(); // free WASM memory, even if extraction threw
        }
      } catch (error) {
        output.appendLine(`Analysis failed: ${error instanceof Error ? error.stack : error}`);
      }
    }),

    // Debug command: how to reach this window's bridge by hand. It prints the token too; that
    // is fine, the output channel is only shown on the user's own machine, and anyone who can
    // read it can read the discovery file (in their own profile) anyway.
    vscode.commands.registerCommand('vibeReview.showBridgeInfo', () => {
      output.show(true);
      const info = bridge?.info;
      if (!info) {
        output.appendLine(
          bridge ? 'Bridge: not running (still starting, or it failed: see the messages above).' : 'Bridge: not running; open a folder first.',
        );
        return;
      }
      // Windows PowerShell 5 has a `curl` alias for Invoke-WebRequest; curl.exe is the real one.
      const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
      output.appendLine('--- Vibe Review bridge ---');
      output.appendLine(`Folder:         ${info.folder}`);
      output.appendLine(`Port:           ${info.port} (on 127.0.0.1 only)`);
      output.appendLine(`Started:        ${info.startedAt}`);
      output.appendLine(`Discovery file: ${info.discoveryFile ?? '(none)'}`);
      output.appendLine('Health check (paste into a terminal):');
      output.appendLine(`  ${curl} -s -H "Authorization: Bearer ${info.token}" http://127.0.0.1:${info.port}/health`);
    }),

    // Temporary step 6 command: runs the whole pipeline on the workspace and shows the
    // diagram data (what the webview will receive) as JSON, so it can be checked by eye.
    vscode.commands.registerCommand('vibeReview.buildGraph', async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        vscode.window.showWarningMessage('Vibe Review: open a folder first.');
        return;
      }
      const scope = (await vscode.window.showQuickPick(['changes', 'full'], {
        placeHolder: 'Which view? "changes" = changed files and their neighbours, "full" = every file',
      })) as GraphScope | undefined;
      if (!scope) {
        return;
      }

      try {
        const { graph, changeCount, analysis } = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Vibe Review: analyzing workspace' },
          async (progress) => {
            let lastPercent = 0;
            return graphService.build(folder.uri.fsPath, scope, (done, total) => {
              const percent = Math.floor((done / total) * 100);
              progress.report({ increment: percent - lastPercent, message: `${done}/${total} files` });
              lastPercent = percent;
            });
          },
        );

        const { files, skipped, stats } = analysis;
        output.appendLine(`Analyzed ${files.length} files, ${skipped.length} skipped, ${changeCount} changed.`);
        output.appendLine(
          `  list files: ${stats.listMs} ms | parse: ${stats.parseMs} ms (${stats.parsedFiles} parsed, ${stats.cachedFiles} from cache) | resolve imports: ${stats.resolveMs} ms`,
        );
        for (const problem of skipped) {
          output.appendLine(`  skipped ${problem.path}: ${problem.reason}`);
        }

        const summary = graph.nodes.reduce<Record<string, number>>((counts, node) => {
          counts[node.status] = (counts[node.status] ?? 0) + 1;
          return counts;
        }, {});
        output.appendLine(
          `Graph (${scope}): ${graph.nodes.length} nodes ${JSON.stringify(summary)}, ${graph.edges.length} edges, review order: ${graph.reviewOrder.length} files`,
        );

        // Review order and symbol-level links as plain text, to compare with the code by eye.
        output.appendLine('Review order:');
        graph.reviewOrder.forEach((file, index) => output.appendLine(`  ${index + 1}. ${file}`));

        const name = (ref?: { symbol: string; member?: string }) =>
          ref ? (ref.member ? `${ref.symbol}.${ref.member}` : ref.symbol) : '(file)';
        const links = graph.edges.flatMap((edge) =>
          edge.uses
            .filter((use) => use.from || use.to)
            .map((use) => `  ${edge.from} :: ${name(use.from)}  ->  ${edge.to} :: ${name(use.to)}`),
        );
        output.appendLine(`Symbol links (${links.length}${links.length > 80 ? ', first 80' : ''}):`);
        links.slice(0, 80).forEach((line) => output.appendLine(line));
        output.show(true);

        const document = await vscode.workspace.openTextDocument({
          language: 'json',
          content: JSON.stringify(graph, null, 2),
        });
        await vscode.window.showTextDocument(document, { preview: false });
      } catch (error) {
        output.appendLine(`Build graph failed: ${error instanceof Error ? error.stack : error}`);
        output.show(true);
      }
    }),
  );

}

/**
 * Called when VS Code shuts the extension down. Deletes the kept snapshot indexes (see
 * SnapshotIndexCache), stops the bridge and deletes its discovery file if it is still ours.
 * VS Code waits for the returned promise for a short while. Neither step rejects.
 */
export async function deactivate(): Promise<void> {
  await Promise.all([snapshotIndexCache.dispose(), bridge?.dispose()]);
  bridge = undefined;
}

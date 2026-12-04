import * as vscode from 'vscode';
import { GitChangeProvider } from '../changes/GitChangeProvider';
import type { BaselineService } from '../workspace/BaselineService';
import type { ChangeWatcher } from '../workspace/ChangeWatcher';
import { describeBaseline } from './compareWith';

/**
 * A status bar item that is always there: how many files changed, one click opens the review.
 * It keeps the extension visible without opening anything on its own. The count is against
 * the same baseline as the graph (BaselineService), and the text says which one when it is
 * not the last commit.
 */
export class ReviewStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  private readonly subscriptions: { dispose(): void }[];

  constructor(
    watcher: ChangeWatcher,
    private readonly baselines: BaselineService,
  ) {
    this.item.command = 'vibeReview.open';
    this.subscriptions = [
      watcher.onDidChange(() => void this.update()),
      // A pick in the "Compare with" menu or a new snapshot changes the count and the text.
      baselines.onDidChange((change) => {
        if (change.baselineChanged) {
          void this.update();
        }
      }),
    ];
    void this.update();
  }

  private async update(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      this.item.hide();
      return;
    }
    const root = folder.uri.fsPath;
    try {
      const count = (await new GitChangeProvider(root, await this.baselines.baselineFor(root)).getChanges()).length;
      // "3 changed" against the last commit, as always; "3 changed since snapshot 14:32" otherwise.
      const since = describeBaseline(await this.baselines.infoFor(root));
      this.item.text = `$(git-compare) Vibe Review: ${count} changed${since ? ` since ${since}` : ''}`;
      this.item.tooltip = count === 0 ? 'No changes yet. Click to open Vibe Review.' : 'Click to review the changes as a diagram.';
      this.item.show();
    } catch {
      this.item.hide(); // not a git repository, or git is missing
    }
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.item.dispose();
  }
}

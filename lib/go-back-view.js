const SymbolListView = require("./symbol-list-view");

// TODO: Does this really need to extend SymbolListView?
module.exports = class GoBackView extends SymbolListView {
  constructor(stack, service, { claimDefinitionNavigation, ...options } = {}) {
    super(stack, service, options);
    this.claimDefinitionNavigation = claimDefinitionNavigation;
  }

  async toggle() {
    if (this.destroyed || this.window.isDestroyed()) return;
    const previous = this.stack.pop();
    if (!previous) return;

    const pending = this.abortController;
    const controller = new AbortController();
    this.abortController = controller;
    if (this.claimDefinitionNavigation) this.claimDefinitionNavigation(controller);
    else pending?.abort();

    try {
      const { signal } = controller;
      if (signal.aborted) return;
      const workspace = lumine.workspace;
      const candidate = previous.editorRef?.deref();
      const editor =
        candidate && !candidate.isDestroyed() && workspace.paneForItem(candidate)
          ? candidate
          : null;
      const target = editor ?? previous.file;
      if (!target) return;

      const pane = editor ? null : this.window.getEditorContainer().getActivePane();
      if (!editor && (!pane || pane.isDestroyed())) return;
      const position = previous.position;
      await workspace.open(target, {
        ...(editor ? { searchAllPanes: true } : { pane }),
        ...(position ? { initialLine: position.row, initialColumn: position.column } : {}),
        signal,
      });
    } finally {
      if (this.abortController === controller) this.abortController = null;
    }
  }
};

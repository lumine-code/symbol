const { CompositeDisposable } = require("lumine");
const SymbolListView = require("./symbol-list-view");

module.exports = class GoToView extends SymbolListView {
  constructor(stack, service, { claimDefinitionNavigation, ...options } = {}) {
    super(stack, service, options);
    this.claimDefinitionNavigation = claimDefinitionNavigation;
  }

  toggle(editor = lumine.workspace.getActiveTextEditor(), pane) {
    if (this.isVisible()) {
      this.cancel();
    } else {
      return this.populate(editor, pane);
    }
  }

  cancel() {
    this.navigation?.controller.abort();
    return super.cancel();
  }

  handleHide() {
    if (this.navigation?.showing) this.navigation.controller.abort();
    return super.handleHide();
  }

  populate(editor = lumine.workspace.getActiveTextEditor(), pane) {
    return this.navigate(editor, pane, (navigation) =>
      this.service.findDefinitions(editor, {
        signal: navigation.controller.signal,
        onStatus: ({ state }) => {
          navigation.status = state;
        },
      }),
    );
  }

  presentSymbols(editor, symbols, pane) {
    return this.navigate(editor, pane, () => symbols);
  }

  async navigate(editor, pane, readSymbols) {
    if (this.destroyed || !editor || editor.isDestroyed()) return;
    pane ??=
      lumine.workspace.paneForItem(editor) ??
      lumine.workspace.resolveCommandContext(editor.getElement()).documentPane;
    if (!pane || pane.isDestroyed()) return;

    const previous = this.navigation;
    const controller = new AbortController();
    const history = {
      editorId: editor.id,
      editorRef: new WeakRef(editor),
      position: editor.getCursorBufferPosition(),
      file: editor.getURI(),
    };
    const navigation = { editor, pane, history, controller };
    this.navigation = navigation;
    // Keep cancellation local to this invocation, including the displayed list.
    const subscriptions = new CompositeDisposable(
      editor.onDidDestroy(() => controller.abort()),
      pane.onDidDestroy(() => controller.abort()),
    );
    const release = () => {
      subscriptions.dispose();
      controller.signal.removeEventListener("abort", release);
      if (this.navigation === navigation) this.navigation = null;
    };
    controller.signal.addEventListener("abort", release, { once: true });
    if (this.claimDefinitionNavigation) this.claimDefinitionNavigation(controller);
    else previous?.controller.abort();
    if (controller.signal.aborted) return;
    try {
      const symbols = await readSymbols(navigation);
      if (!symbols || controller.signal.aborted) return;
      await this.showDefinitions(navigation, symbols);
    } catch (error) {
      if (!controller.signal.aborted) {
        controller.abort();
        throw error;
      }
    } finally {
      if (!navigation.showing) release();
    }
  }

  async showDefinitions(navigation, symbols) {
    const { editor, pane, history, controller, status } = navigation;
    const { signal } = controller;
    this.sourceEditor = editor;
    if (symbols.length === 0) {
      if (status === "unavailable") {
        lumine.notifications.addWarning(
          "No active language backend can resolve definitions for this document.",
        );
      } else if (status === "error") {
        lumine.notifications.addWarning("The language backend could not retrieve a definition.");
      } else {
        lumine.notifications.addInfo("No definition found for the symbol under the cursor.");
      }
      return;
    }

    if (symbols.length === 1) {
      const opened = await this.openTag(symbols[0], {
        pending: true,
        pane,
        sourceEditor: editor,
        history,
        signal,
      });
      if (opened || signal.aborted) return;
    }

    await this.updateView({ items: symbols });
    if (signal.aborted) return;
    navigation.showing = true;
    await this.attach(undefined, pane);
  }

  openSelectedSymbol(tag, options = {}) {
    const navigation = this.navigation;
    if (!navigation || !navigation.showing) return false;
    const { editor, pane, history, controller } = navigation;
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    return super.openSelectedSymbol(tag, {
      ...options,
      pane,
      sourceEditor: editor,
      history,
      signal,
    });
  }

  shouldBePending() {
    return true;
  }

  getSourceEditor() {
    const editor = this.sourceEditor;
    return editor && !editor.isDestroyed() ? editor : null;
  }
};

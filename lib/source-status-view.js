const { CompositeDisposable, Disposable } = require("lumine");

module.exports = class SourceStatusView {
  constructor(statusBar, registry, onShow, context) {
    this.window = context?.window ?? lumine.workspace.getMainWindow();
    this.document = context?.document ?? this.window.getDocument();
    this.statusBar = statusBar;
    this.editorContainer = context?.editorContainer ?? lumine.workspace;
    this.registry = registry;
    this.onShow = onShow;
    this.destroyed = false;
    this.enabled = lumine.config.get("symbol.showStatusBarItem") !== false;
    this.readySources = new WeakMap();
    this.subscriptions = new CompositeDisposable();
    this.editorSubscriptions = new CompositeDisposable();

    this.element = this.document.createElement("status-bar-tile");
    this.element.classList.add("symbol-source-status");
    this.element.setAttribute("data-context-menu-boundary", "");
    this.button = this.document.createElement("button");
    this.button.type = "button";
    this.button.classList.add("symbol-source-button");
    this.button.setAttribute("aria-haspopup", "dialog");
    this.element.appendChild(this.button);
    this.tooltipContent = this.document.createElement("div");
    this.tooltip = lumine.tooltips.add(this.element, {
      title: () => this.tooltipContent.textContent,
      html: false,
      keyBindingCommand: "symbol:select-document-source",
      keyBindingTarget: () => this.editor?.getElement() ?? this.window.getElement(),
    });

    const click = (event) => {
      if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
      event.preventDefault();
      // The picker can move focus to its mini editor. Keep the editor this
      // tile describes, including an active notebook cell, as the target.
      const editor = this.editor;
      if (editor && !editor.isDestroyed()) this.onShow(editor);
    };
    const preserveEditorFocus = (event) => {
      if (event.button === 0) event.preventDefault();
    };
    this.element.addEventListener("click", click);
    this.element.addEventListener("mousedown", preserveEditorFocus);
    const view = this;
    this.subscriptions.add(
      lumine.contextMenu.add({
        ".symbol-source-status": {
          commandTarget: "focus",
          items: [
            { type: "separator" },
            {
              label: "Choose Symbol Source…",
              command: "symbol:select-document-source",
              keyBindingCommand: "symbol:select-document-source",
              keyBindingTarget: () => view.editor?.getElement() ?? null,
              shouldDisplay: (event) =>
                event.target.closest?.(".symbol-source-status") === this.element,
              created() {
                this.enabled = Boolean(view.editor && !view.editor.isDestroyed());
                this.commandDetail = { editor: view.editor, window: view.window };
              },
            },
            {
              label: "Show Active Providers",
              command: "symbol:show-active-providers",
              shouldDisplay: (event) =>
                event.target.closest?.(".symbol-source-status") === this.element,
            },
            { type: "separator" },
          ],
        },
      }),
      new Disposable(() => this.element.removeEventListener("click", click)),
      new Disposable(() => this.element.removeEventListener("mousedown", preserveEditorFocus)),
      registry.onDidChangeDocumentSource(({ editor }) => {
        if (!editor || editor === this.editor) this.update();
      }),
      registry.onDidInvalidateFileSymbols(({ editor }) => {
        if (!editor || editor === this.editor) {
          this.update();
          this.fetch();
        }
      }),
      lumine.config.onDidChange("symbol.showStatusBarItem", ({ newValue }) => {
        this.enabled = newValue !== false;
        this.attach();
        if (this.destroyed) return;
        if (!this.enabled) {
          this.updateSubscription?.dispose();
          this.updateSubscription = null;
          this.element.style.display = "none";
          return;
        }
        this.update();
        // A tab switch while the tile was disabled did not start a lookup.
        // Reusing a ready source should not cause another provider request.
        if (
          this.editor &&
          !this.editor.isDestroyed() &&
          this.registry.getDocumentSourceState(this.editor).status === "idle"
        )
          this.fetch();
      }),
      lumine.config.onDidChange("grammar-selector.showOnRightSideOfStatusBar", () => this.attach()),
      this.editorContainer.observeActiveEmbeddedTextEditor(() => this.observeEditor()),
    );
    this.attach();
  }

  attach() {
    if (this.destroyed) return;
    this.attachRequested = true;
    if (this.attaching) return;
    this.attaching = true;
    try {
      while (this.attachRequested && !this.destroyed) {
        this.attachRequested = false;
        const right = Boolean(lumine.config.get("grammar-selector.showOnRightSideOfStatusBar"));
        // Config observers run immediately during construction, followed by
        // the consumer's attach. Keep an already correct tile in place.
        if (!this.enabled && !this.tile) continue;
        if (this.enabled && this.tile && this.tileOnRight === right) continue;
        const previous = this.tile;
        this.tile = null;
        this.tileOnRight = null;
        previous?.destroy();
        if (this.destroyed) break;
        if (this.attachRequested || !this.enabled) continue;
        // Directly after the grammar tile in either file-identity band.
        const tile = right
          ? this.statusBar.addRightTile({ item: this.element, priority: 405 })
          : this.statusBar.addLeftTile({ item: this.element, priority: 330 });
        if (
          this.destroyed ||
          !this.enabled ||
          Boolean(lumine.config.get("grammar-selector.showOnRightSideOfStatusBar")) !== right
        ) {
          tile.destroy();
        } else {
          this.tile = tile;
          this.tileOnRight = right;
        }
      }
    } finally {
      this.attaching = false;
    }
  }

  observeEditor() {
    if (this.destroyed) return;
    const active = this.editorContainer.getActiveEmbeddedTextEditor();
    const editor = active && !active.isDestroyed() ? active : null;
    if (editor === this.editor) return;
    this.editorSubscriptions.dispose();
    this.editorSubscriptions = new CompositeDisposable();
    this.editor = editor;
    if (editor) {
      this.editorSubscriptions.add(
        editor.onDidChangeGrammar(() => {
          this.update();
          this.fetch();
        }),
        editor.onDidDestroy(() => this.observeEditor()),
      );
    }
    this.update();
    this.fetch();
  }

  fetch() {
    const editor = this.editor;
    if (this.destroyed || !this.enabled || !editor || editor.isDestroyed()) return;
    if (this.registry.peekFileSymbols?.(editor)) return;
    // Share the registry's cache and in-flight request with every consumer.
    // Do not fetch every source just to display the source selector.
    Promise.resolve(this.registry.getFileSymbols(editor)).then(
      () => {
        if (!this.destroyed && this.editor === editor) this.update();
      },
      () => {
        if (!this.destroyed && this.editor === editor) this.update();
      },
    );
  }

  titleForState(state) {
    const name = state.source?.name;
    if (state.status === "ready" && name) return `This file uses ${name} symbols`;
    let title;
    if (state.status === "error") {
      title = name
        ? `Could not load ${name} symbols for this file.`
        : "Could not load symbols for this file.";
    } else if (state.status === "unavailable" || state.status === "ready") {
      title = name
        ? `${name} symbols are unavailable for this file.`
        : "No symbol source is available for this file.";
    } else if (state.status === "starting" && name) {
      title = `Waiting for ${name} symbols for this file…`;
    } else {
      title = "Loading symbols for this file…";
    }
    return (state.message ? `${title} ${state.message}` : title).replace(/\.$/, "");
  }

  update() {
    if (this.destroyed || !this.enabled) return;
    this.updateSubscription?.dispose();
    this.updateSubscription = lumine.views.updateDocument(() => {
      this.updateSubscription = null;
      if (this.destroyed || !this.enabled) return;
      const editor = this.editor;
      if (!editor || editor.isDestroyed()) {
        this.element.style.display = "none";
        return;
      }
      const state = this.registry.getDocumentSourceState(editor);
      const pending = ["idle", "loading", "starting"].includes(state.status);
      const grammar = editor.getGrammar();
      const previous = this.readySources.get(editor);
      if (state.status === "ready" && state.source) {
        this.readySources.set(editor, { grammar, source: state.source });
      }
      const source = pending
        ? state.source || (previous?.grammar === grammar ? previous.source : null)
        : state.source;
      const label =
        state.status === "ready" || pending ? source?.shortLabel || (pending ? "" : "—") : "—";
      this.element.style.display = pending && !label ? "none" : "";
      const title =
        pending && source
          ? this.titleForState({ source, status: "ready" })
          : this.titleForState(state);
      if (this.button.textContent !== label) this.button.textContent = label;
      if (this.button.getAttribute("aria-label") !== title) {
        this.button.setAttribute("aria-label", title);
        this.tooltipContent.textContent = `${/[.!?]$/.test(title) ? title : `${title}.`} Click to choose the symbol source.`;
      }
      if (this.element.dataset.status !== state.status) this.element.dataset.status = state.status;
      if (this.element.dataset.mode !== state.mode) this.element.dataset.mode = state.mode;
    });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.updateSubscription?.dispose();
    this.updateSubscription = null;
    this.subscriptions.dispose();
    this.editorSubscriptions.dispose();
    this.tile?.destroy();
    this.tile = null;
    this.tileOnRight = null;
    this.tooltip?.dispose();
    this.tooltip = null;
    this.editor = null;
    this.element.remove();
  }
};

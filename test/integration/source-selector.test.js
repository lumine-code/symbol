const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");
let SourceStatusView, SourceListView;

const treeSitter = {
  id: "symbol-tree-sitter",
  name: "Tree-sitter",
  shortLabel: "TS",
  packageName: "symbol-tree-sitter",
  score: 0.999,
  state: "ready",
};
const languageServer = {
  id: "ide-sofistik",
  name: "SOFiSTiK Language Server",
  shortLabel: "LS",
  packageName: "ide",
  score: 1,
  state: "ready",
};

function registryStub() {
  const emitter = new Emitter();
  const states = new Map();
  return {
    emitter,
    sources: [treeSitter, languageServer],
    getDocumentSourceState(editor) {
      return (
        states.get(editor) || { mode: "auto", sourceId: null, source: treeSitter, status: "ready" }
      );
    },
    setState(editor, state) {
      states.set(editor, state);
      emitter.emit("source", { editor, state });
    },
    setDocumentSource(editor, id, options) {
      this.setState(editor, {
        mode: id == null ? "auto" : "manual",
        scope: options?.scope || "file",
        sourceId: id,
        source: this.sources.find((source) => source.id === id) || treeSitter,
        status: "ready",
      });
    },
    listDocumentSources() {
      return Promise.resolve(this.sources);
    },
    getFileSymbols() {
      return Promise.resolve([]);
    },
    onDidChangeDocumentSource(callback) {
      return emitter.on("source", callback);
    },
    onDidInvalidateFileSymbols(callback) {
      return emitter.on("invalidate", callback);
    },
    onDidChangeProviders(callback) {
      return emitter.on("providers", callback);
    },
  };
}

async function render() {
  await new Promise((resolve) => lumine.views.updateDocument(resolve));
}

function enterIn(list, { alt = false } = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    altKey: alt,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "target", { value: list.getQueryEditor().getElement() });
  lumine.keymaps.handleKeyboardEvent(event);
}

describe("document symbol source selector", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, registry, statusView, listView, statusBar;

  beforeEach(async (t) => {
    SourceStatusView = require("../../lib/source-status-view");
    SourceListView = require("../../lib/source-list-view");
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.config.set("symbol.showStatusBarItem", true);
    lumine.config.set("grammar-selector.showOnRightSideOfStatusBar", true);
    await lumine.packages.activatePackage("status-bar");
    await lumine.packages.activatePackage("grammar-selector");
    statusBar = lumine.packages
      .getActivePackage("status-bar")
      .mainModule.provideStatusBar()
      .forWindow(lumine.workspace.getMainWindow());
    editor = await lumine.workspace.open();
    registry = registryStub();
    t.mock.method(registry, "getFileSymbols");
    t.mock.method(registry, "setDocumentSource");
  });

  afterEach(async () => {
    statusView?.destroy();
    await listView?.destroy();
    registry.emitter.dispose();
    statusView = null;
    listView = null;
  });

  it("shows a source-loading failure and clears it after recovery", async (t) => {
    t.mock.method(
      registry,
      "listDocumentSources",
      globalThis.mockResult.reject(new Error("backend unavailable")),
    );
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    assert.deepEqual(listView.selectList.getStatus(), {
      type: "error",
      message: "Unable to list symbol sources.",
    });
    registry.listDocumentSources.mock.mockImplementation(
      globalThis.mockResult.resolve(registry.sources),
    );
    await listView.refresh();
    assert.equal(listView.selectList.getStatus(), null);
  });

  it("places the source directly after the grammar tile on either side", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    const grammar = document.querySelector(".grammar-status");
    assert.equal(grammar.nextElementSibling, statusView.element);
    assert.equal(statusView.tile.getPriority(), 405);
    assert.ok(
      statusBar
        .getRightTiles()
        .map((tile) => tile.getItem())
        .includes(statusView.element),
    );

    lumine.config.set("grammar-selector.showOnRightSideOfStatusBar", false);
    assert.equal(grammar.nextElementSibling, statusView.element);
    assert.equal(statusView.tile.getPriority(), 330);
    assert.ok(
      statusBar
        .getLeftTiles()
        .map((tile) => tile.getItem())
        .includes(statusView.element),
    );
    assert.ok(
      !statusBar
        .getRightTiles()
        .map((tile) => tile.getItem())
        .includes(statusView.element),
    );
  });

  it("keeps the effective source visible for a successful empty symbol result", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    globalThis.assertCalledWith(registry.getFileSymbols, editor);
    assert.deepEqual(await registry.getFileSymbols(editor), []);
    assert.equal(statusView.button.textContent, "TS");
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses Tree-sitter symbols",
    );
    assert.equal(registry.getDocumentSourceState(editor).mode, "auto");
  });

  it("toggles the tile setting without requesting any symbols", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    registry.getFileSymbols.mock.resetCalls();
    lumine.config.set("symbol.showStatusBarItem", false);
    assert.equal(statusView.tile, null);
    assert.equal(statusView.element.isConnected, false);
    lumine.config.set("symbol.showStatusBarItem", true);
    await render();
    assert.equal(statusView.element.isConnected, true);
    assert.equal(statusView.button.textContent, "TS");
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
  });

  it("requests a cold editor source when the tile returns after a tab switch", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    lumine.config.set("symbol.showStatusBarItem", false);
    registry.getFileSymbols.mock.resetCalls();
    const other = await lumine.workspace.open();
    try {
      registry.setState(other, { mode: "auto", sourceId: null, source: null, status: "idle" });
      await render();
      assert.equal(registry.getFileSymbols.mock.callCount(), 0);
      lumine.config.set("symbol.showStatusBarItem", true);
      await render();
      assert.equal(registry.getFileSymbols.mock.callCount(), 1);
      assert.equal(registry.getFileSymbols.mock.calls[0].arguments[0], other);
      registry.setState(other, { mode: "auto", source: languageServer, status: "ready" });
      await render();
      assert.equal(statusView.button.textContent, "LS");
      assert.equal(statusView.element.style.display, "");
    } finally {
      other.destroy();
    }
  });

  it("keeps the existing label and attributes while equivalent source states arrive", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    observer.observe(statusView.element, { attributes: true, childList: true, subtree: true });
    try {
      for (let i = 0; i < 3; i++) {
        registry.setState(editor, {
          mode: "auto",
          sourceId: null,
          source: treeSitter,
          status: "ready",
        });
        await render();
      }
      assert.equal(writes.length + observer.takeRecords().length, 0);
    } finally {
      observer.disconnect();
    }
  });

  it("uses a ready cached empty result without a second symbol request", async () => {
    registry.peekFileSymbols = () => [];
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    assert.equal(statusView.button.textContent, "TS");
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
  });

  it("updates the short label and full tooltip after a source selection changes", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    registry.setDocumentSource(editor, languageServer.id);
    await render();
    assert.equal(statusView.button.textContent, "LS");
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses SOFiSTiK Language Server symbols",
    );
    assert.equal(registry.getDocumentSourceState(editor).mode, "manual");
    assert.equal(registry.getDocumentSourceState(editor).scope, "file");
    assert.equal(statusView.button.getAttribute("aria-haspopup"), "dialog");
  });

  it("distinguishes pending, unavailable and failed source states", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    for (const [status, label, text] of [
      ["loading", "LS", "This file uses SOFiSTiK Language Server symbols"],
      ["starting", "LS", "This file uses SOFiSTiK Language Server symbols"],
      ["unavailable", "—", "unavailable"],
      ["error", "—", "Could not load"],
    ]) {
      registry.setState(editor, {
        mode: "manual",
        sourceId: languageServer.id,
        source: languageServer,
        status,
        message: "Details",
      });
      await render();
      assert.equal(statusView.button.textContent, label);
      assert.ok(statusView.button.getAttribute("aria-label").includes(text));
      if (["unavailable", "error"].includes(status)) {
        assert.ok(statusView.button.getAttribute("aria-label").includes("Details"));
      } else {
        assert.equal(statusView.button.getAttribute("aria-label"), text);
      }
    }
  });

  it("retains the previous label until a synchronous source candidate is known", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    assert.equal(statusView.button.textContent, "TS");
    for (const [status, source, label, name] of [
      ["idle", null, "TS", "Tree-sitter"],
      ["loading", languageServer, "LS", "SOFiSTiK Language Server"],
      ["starting", treeSitter, "TS", "Tree-sitter"],
    ]) {
      registry.setState(editor, { mode: "auto", sourceId: null, source, status });
      await render();
      assert.equal(statusView.button.textContent, label);
      assert.equal(statusView.element.style.display, "");
      assert.equal(statusView.button.getAttribute("aria-label"), `This file uses ${name} symbols`);
    }
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    await render();
    assert.equal(statusView.button.textContent, "LS");
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses SOFiSTiK Language Server symbols",
    );
  });

  it("hides an unknown cold source and shows a metadata source before extraction finishes", async () => {
    registry.setState(editor, { mode: "auto", sourceId: null, source: null, status: "loading" });
    statusView = new SourceStatusView(statusBar, registry, () => {});
    await render();
    assert.equal(statusView.element.style.display, "none");
    assert.equal(statusView.button.textContent, "");
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: treeSitter,
      status: "loading",
    });
    await render();
    assert.equal(statusView.element.style.display, "");
    assert.equal(statusView.button.textContent, "TS");
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses Tree-sitter symbols",
    );
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    await render();
    assert.equal(statusView.button.textContent, "LS");
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses SOFiSTiK Language Server symbols",
    );
  });

  it("describes the active notebook cell and hides without a text editor", async () => {
    statusView = new SourceStatusView(statusBar, registry, () => {});
    const embedded = lumine.workspace.buildTextEditor({ autoHeight: true });
    registry.setState(embedded, {
      mode: "manual",
      sourceId: languageServer.id,
      source: languageServer,
      status: "ready",
    });
    const item = document.createElement("div");
    item.getTitle = () => "Notebook";
    item.canCopy = () => false;
    item.getActiveEmbeddedTextEditor = () => embedded;
    item.onDidChangeActiveTextEditors = () => ({ dispose() {} });
    const pane = lumine.workspace.getCenter().getActivePane();
    try {
      pane.activateItem(item);
      await render();
      assert.equal(lumine.workspace.getActiveTextEditor(), undefined);
      assert.equal(statusView.editor, embedded);
      assert.equal(statusView.button.textContent, "LS");
      globalThis.assertCalledWith(registry.getFileSymbols, embedded);
      const noEditor = document.createElement("div");
      noEditor.getTitle = () => "Preview";
      noEditor.canCopy = () => false;
      pane.activateItem(noEditor);
      await render();
      assert.equal(statusView.element.style.display, "none");
    } finally {
      pane.activateItem(editor);
      embedded.destroy();
    }
  });

  it("ignores completion of a previous editor request", async () => {
    let finish;
    registry.getFileSymbols.mock.mockImplementation((target) =>
      target === editor ? new Promise((resolve) => (finish = resolve)) : Promise.resolve([]),
    );
    statusView = new SourceStatusView(statusBar, registry, () => {});
    const other = await lumine.workspace.open();
    registry.setState(other, {
      mode: "manual",
      sourceId: languageServer.id,
      source: languageServer,
      status: "ready",
    });
    await render();
    finish([]);
    await render();
    assert.equal(statusView.editor, other);
    assert.equal(statusView.button.textContent, "LS");
  });

  it("opens the selector for the editor the tile describes and disposes its hooks", async (t) => {
    const show = t.mock.fn();
    statusView = new SourceStatusView(statusBar, registry, show);
    await render();
    statusView.button.click();
    globalThis.assertCalledWith(show, editor);
    registry.getFileSymbols.mock.resetCalls();
    const element = statusView.element;
    statusView.destroy();
    registry.emitter.emit("invalidate", { editor });
    lumine.config.set("grammar-selector.showOnRightSideOfStatusBar", false);
    await render();
    assert.equal(element.isConnected, false);
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
  });

  it("opens once from the whole tile or its keyboard button and preserves editor focus", async (t) => {
    const show = t.mock.fn();
    statusView = new SourceStatusView(statusBar, registry, show);
    await render();
    statusView.element.click();
    assert.deepEqual(globalThis.callArgs(show), [[editor]]);
    statusView.button.click();
    assert.equal(show.mock.callCount(), 2);
    statusView.button.dispatchEvent(
      new MouseEvent("click", { bubbles: true, button: 0, detail: 0 }),
    );
    assert.equal(show.mock.callCount(), 3);
    assert.deepEqual(globalThis.callArgs(show), [[editor], [editor], [editor]]);
    statusView.element.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 2 }));
    assert.equal(show.mock.callCount(), 3);

    editor.getElement().focus();
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, button: 0, cancelable: true });
    statusView.element.dispatchEvent(mouseDown);
    assert.equal(mouseDown.defaultPrevented, true);
    assert.equal(editor.getElement().contains(document.activeElement), true);
    statusView.destroy();
    statusView.element.click();
    statusView.button.click();
    assert.equal(show.mock.callCount(), 3);
  });

  it("checks Auto and marks its effective source separately with one keyboard selection", async () => {
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    const items = listView.selectList.getDisplayedItems();
    assert.deepEqual(
      items.map((source) => source.name),
      ["Auto detect", "Tree-sitter", "SOFiSTiK Language Server"],
    );
    const element = listView.selectList.getElement();
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.active"), (row) => row.dataset.sourceId),
      ["symbol:auto"],
    );
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.auto-selected"), (row) => row.dataset.sourceId),
      [treeSitter.id],
    );
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.selected"), (row) => row.dataset.sourceId),
      ["symbol:auto"],
    );
    assert.equal(element.querySelector(".select-list-separator"), null);
    assert.deepEqual(
      Array.from(element.querySelectorAll(".badge"), (badge) => badge.textContent),
      ["TS", "LS"],
    );
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
    assert.equal(element.querySelector('[data-source-id="symbol:auto"] .secondary-line'), null);
    assert.equal(element.querySelector(".select-list-info, .info-message"), null);
    assert.equal(listView.selectList.getInfoMessage(), null);
    assert.doesNotMatch(element.textContent, /\bide\b/);
  });

  it("keeps a short source list in provider order while marking the effective Auto source", async () => {
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    assert.deepEqual(
      listView.selectList.getDisplayedItems().map((source) => source.id),
      ["symbol:auto", treeSitter.id, languageServer.id],
    );
    const element = listView.selectList.getElement();
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.active"), (row) => row.dataset.sourceId),
      ["symbol:auto"],
    );
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.auto-selected"), (row) => row.dataset.sourceId),
      [languageServer.id],
    );
    assert.equal(element.querySelector("li.selected").dataset.sourceId, "symbol:auto");
    assert.equal(element.querySelector(".select-list-separator"), null);
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
  });

  it("hoists the effective Auto source only when the source list scrolls", async () => {
    const alternatives = Array.from({ length: 10 }, (_, index) => ({
      ...languageServer,
      id: `source-${index}`,
      name: `Additional Source ${index}`,
    }));
    registry.sources = [treeSitter, ...alternatives, languageServer];
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    const element = listView.selectList.getElement();
    const scroller = element.querySelector("ol.list-group");
    scroller.style.maxHeight = "80px";
    scroller.style.overflowY = "auto";
    await conditionPromise(async () => {
      await render();
      return listView.selectList.getDisplayedItems()[1]?.id === languageServer.id;
    }, "effective source pinned in an overflowing list");
    assert.ok(scroller.scrollHeight > scroller.clientHeight);
    assert.equal(
      element.querySelector(`[data-source-id="${languageServer.id}"]`).nextElementSibling,
      element.querySelector(".select-list-separator"),
    );
    assert.equal(element.querySelector("li.auto-selected").dataset.sourceId, languageServer.id);
    assert.equal(element.querySelector("li.selected").dataset.sourceId, "symbol:auto");

    scroller.style.maxHeight = "1000px";
    await conditionPromise(async () => {
      await render();
      return listView.selectList.getDisplayedItems()[1]?.id === treeSitter.id;
    }, "natural source order after the list stops scrolling");
    assert.equal(element.querySelector(".select-list-separator"), null);
    assert.deepEqual(
      listView.selectList.getDisplayedItems().map((source) => source.id),
      ["symbol:auto", ...registry.sources.map((source) => source.id)],
    );
  });

  for (const status of ["idle", "loading", "starting", "unavailable", "error"]) {
    it(`does not mark a candidate as an effective Auto source while ${status}`, async () => {
      registry.setState(editor, {
        mode: "auto",
        sourceId: null,
        source: languageServer,
        status,
      });
      listView = new SourceListView(registry);
      await listView.toggle(editor);
      const element = listView.selectList.getElement();
      assert.deepEqual(
        Array.from(element.querySelectorAll("li.active"), (row) => row.dataset.sourceId),
        ["symbol:auto"],
      );
      assert.equal(element.querySelector("li.auto-selected"), null);
      assert.deepEqual(
        listView.selectList.getDisplayedItems().map((source) => source.id),
        ["symbol:auto", treeSitter.id, languageServer.id],
      );
    });
  }

  it("updates the effective Auto source without moving the keyboard selection", async () => {
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    await listView.selectList.selectItemById(languageServer.id);
    registry.setState(editor, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    await render();
    const element = listView.selectList.getElement();
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.active"), (row) => row.dataset.sourceId),
      ["symbol:auto"],
    );
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.auto-selected"), (row) => row.dataset.sourceId),
      [languageServer.id],
    );
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.selected"), (row) => row.dataset.sourceId),
      [languageServer.id],
    );
  });

  it("selects the manual source when an opening refresh is superseded", async (t) => {
    registry.setDocumentSource(editor, languageServer.id);
    const pending = [];
    t.mock.method(
      registry,
      "listDocumentSources",
      () => new Promise((resolve) => pending.push(resolve)),
    );
    listView = new SourceListView(registry);
    const opening = listView.toggle(editor);
    await conditionPromise(() => pending.length === 1, "opening source list request");
    registry.emitter.emit("providers");
    await conditionPromise(() => pending.length === 2, "replacement source list request");
    for (const resolve of pending) resolve(registry.sources);
    await opening;
    await render();
    assert.equal(
      listView.selectList.getElement().querySelector("li.selected").dataset.sourceId,
      languageServer.id,
    );
  });

  it("applies selection to the opening editor and returns its focus", async () => {
    listView = new SourceListView(registry);
    editor.getElement().focus();
    await listView.toggle(editor);
    assert.equal(
      listView.selectList.getQueryEditor().getElement().contains(document.activeElement),
      true,
    );
    await listView.selectList.selectItemById(languageServer.id);
    await listView.selectList.confirmSelection();
    globalThis.assertCalledWith(registry.setDocumentSource, editor, languageServer.id);
    assert.equal(listView.selectListHost.isVisible(), false);
    assert.equal(editor.getElement().contains(document.activeElement), true);
  });

  it("marks the manual choice and lets Auto remove it", async () => {
    registry.setDocumentSource(editor, languageServer.id);
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    const element = listView.selectList.getElement();
    assert.deepEqual(
      Array.from(element.querySelectorAll("li.active"), (row) => row.dataset.sourceId),
      [languageServer.id],
    );
    assert.equal(element.querySelector("li.auto-selected"), null);
    assert.equal(element.querySelector("li.selected").dataset.sourceId, languageServer.id);
    assert.deepEqual(
      listView.selectList.getDisplayedItems().map((source) => source.id),
      ["symbol:auto", treeSitter.id, languageServer.id],
    );
    assert.equal(element.querySelector(".select-list-separator"), null);
    await listView.selectList.selectItemById("symbol:auto");
    await listView.selectList.confirmSelection();
    globalThis.assertCalledWith(registry.setDocumentSource, editor, null);
  });

  it("dispatches Enter for this file and Alt-Enter for the grammar", async () => {
    // The package's scoped keymap belongs to the real package generation.
    await lumine.packages.activatePackage("symbol");
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    await listView.selectList.selectItemById(languageServer.id);
    enterIn(listView.selectList);
    await render();
    globalThis.assertCalledWith(registry.setDocumentSource, editor, languageServer.id);
    await listView.toggle(editor);
    await listView.selectList.selectItemById(treeSitter.id);
    enterIn(listView.selectList, { alt: true });
    await render();
    globalThis.assertCalledWith(registry.setDocumentSource, editor, treeSitter.id, {
      scope: "grammar",
    });
  });

  it("keeps an inherited Grammar choice in state without an information banner", async () => {
    registry.setState(editor, {
      mode: "manual",
      scope: "grammar",
      sourceId: languageServer.id,
      source: languageServer,
      status: "ready",
    });
    statusView = new SourceStatusView(statusBar, registry, () => {});
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    await render();
    assert.equal(
      statusView.button.getAttribute("aria-label"),
      "This file uses SOFiSTiK Language Server symbols",
    );
    assert.equal(registry.getDocumentSourceState(editor).scope, "grammar");
    assert.equal(
      listView.selectList.getElement().querySelector(".select-list-info, .info-message"),
      null,
    );
    assert.equal(listView.selectList.getInfoMessage(), null);
  });

  it("keeps an unavailable manual source checked and disabled until Auto is chosen", async () => {
    registry.sources = [treeSitter];
    registry.setState(editor, {
      mode: "manual",
      sourceId: languageServer.id,
      source: languageServer,
      status: "unavailable",
    });
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    const element = listView.selectList.getElement();
    const row = element.querySelector(`[data-source-id="${languageServer.id}"]`);
    assert.equal(row.classList.contains("active"), true);
    assert.equal(row.classList.contains("unavailable"), true);
    assert.equal(row.getAttribute("aria-disabled"), "true");
    assert.equal(
      row.querySelector(".secondary-line").textContent,
      "This source is unavailable for this document.",
    );
    assert.equal(element.querySelector("li.selected").dataset.sourceId, languageServer.id);
    assert.equal(element.querySelector(".select-list-info, .info-message"), null);
    assert.equal(listView.selectList.getInfoMessage(), null);
    assert.equal(registry.getDocumentSourceState(editor).sourceId, languageServer.id);
    assert.equal(registry.getDocumentSourceState(editor).mode, "manual");
    await listView.selectList.confirmSelection();
    assert.equal(registry.setDocumentSource.mock.callCount(), 0);
    assert.equal(listView.selectListHost.isVisible(), true);
    await listView.selectList.selectItemById("symbol:auto");
    await listView.selectList.confirmSelection();
    globalThis.assertCalledWith(registry.setDocumentSource, editor, null);
  });

  it("always lists Tree-sitter while excluding language servers without symbol capability", async () => {
    registry.sources = [treeSitter, { ...languageServer, score: 0, state: "unavailable" }];
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    assert.deepEqual(
      listView.selectList.getDisplayedItems().map((source) => source.id),
      ["symbol:auto", "symbol-tree-sitter"],
    );
    const row = listView.selectList
      .getElement()
      .querySelector(`[data-source-id="${treeSitter.id}"]`);
    assert.equal(row.getAttribute("aria-disabled"), "false");
  });

  it("refreshes source availability while the selector is open", async () => {
    listView = new SourceListView(registry);
    await listView.toggle(editor);
    registry.sources = [
      treeSitter,
      { ...languageServer, score: 0, state: "starting", message: "Starting SOFiSTiK" },
    ];
    registry.emitter.emit("providers");
    await render();
    const row = listView.selectList
      .getElement()
      .querySelector(`[data-source-id="${languageServer.id}"]`);
    assert.equal(row, null);
    assert.equal(registry.getFileSymbols.mock.callCount(), 0);
  });

  it("drops late source lists after cancellation and a new editor opening", async (t) => {
    let finish;
    t.mock.method(registry, "listDocumentSources", (target) =>
      target === editor
        ? new Promise((resolve) => (finish = resolve))
        : Promise.resolve([languageServer]),
    );
    listView = new SourceListView(registry);
    const first = listView.toggle(editor);
    await render();
    listView.selectListHost.cancel();
    const other = await lumine.workspace.open();
    registry.setState(other, {
      mode: "auto",
      sourceId: null,
      source: languageServer,
      status: "ready",
    });
    await listView.toggle(other);
    finish([treeSitter]);
    await first;
    assert.equal(listView.editor, other);
    assert.deepEqual(
      listView.selectList.getDisplayedItems().map((source) => source.name),
      ["Auto detect", "SOFiSTiK Language Server"],
    );
  });

  it("releases an editor destroyed before the initial view update finishes", async (t) => {
    listView = new SourceListView(registry);
    let release, entered;
    const gate = new Promise((resolve) => (release = resolve));
    const started = new Promise((resolve) => (entered = resolve));
    const update = listView.selectList.update.bind(listView.selectList);
    let initial = true;
    t.mock.method(listView.selectList, "update", async (props) => {
      const held = initial;
      initial = false;
      await update(props);
      if (held) {
        entered();
        await gate;
      }
    });
    const opening = listView.toggle(editor);
    await started;
    editor.destroy();
    assert.equal(listView.editor, null);
    release();
    await opening;
    assert.equal(listView.selectListHost.isVisible(), false);

    const other = await lumine.workspace.open();
    try {
      await listView.toggle(other);
      assert.equal(listView.editor, other);
      assert.equal(listView.selectListHost.isVisible(), true);
    } finally {
      other.destroy();
    }
  });

  it("does not reopen a destroyed selector when metadata arrives late", async (t) => {
    let finish;
    t.mock.method(
      registry,
      "listDocumentSources",
      globalThis.mockResult.value(new Promise((resolve) => (finish = resolve))),
    );
    listView = new SourceListView(registry);
    const opening = listView.toggle(editor);
    await render();
    await listView.destroy();
    finish([treeSitter]);
    await opening;
    assert.equal(listView.selectListHost.isVisible(), false);
    assert.equal(listView.editor, null);
  });
});

describe("document symbol source selector integration", () => {
  let editor,
    main,
    service,
    providerEdge,
    invalidationSubscription,
    invalidations,
    languageProvider;
  const sourceId = "ui-test:language-server";

  async function readySource(id) {
    await conditionPromise(async () => {
      await render();
      const state = service.getDocumentSourceState(editor);
      return state.status === "ready" && state.source?.id === id;
    }, `effective document source ${id}`);
  }

  async function openListFromTile() {
    const tile = document.querySelector(".symbol-source-status .symbol-source-button");
    tile.click();
    await conditionPromise(async () => {
      await render();
      return (
        main.sourceListView?.selectListHost.isVisible() &&
        main.sourceListView.selectList.getDisplayedItems().some((source) => source.id === sourceId)
      );
    }, "document source selector from its status tile");
    return main.sourceListView.selectList;
  }

  beforeEach(async (t) => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    lumine.config.set("grammar-selector.showOnRightSideOfStatusBar", true);
    lumine.config.set("symbol.showStatusBarItem", true);
    await lumine.packages.activatePackage("status-bar");
    await lumine.packages.activatePackage("grammar-selector");
    await lumine.packages.activatePackage("language-javascript");
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    editor.setText("function SourceSelectorIntegration() {}\n");
    await editor.whenGrammarSettled();
    await lumine.packages.activatePackage("symbol");
    main = lumine.packages.getActivePackage("symbol").mainModule;
    service = main.provideSymbolRegistry();
    await lumine.packages.activatePackage("symbol-tree-sitter");
    const treeProvider = lumine.packages
      .getActivePackage("symbol-tree-sitter")
      .mainModule.provideDocumentSymbolProvider();
    assert.equal(typeof treeProvider.getDocumentSymbolSources, "function");
    assert.equal(treeProvider.canProvideDocumentSymbols, undefined);
    languageProvider = {
      name: "UI Test Language Server",
      packageName: "ui-test-language-server",
      getDocumentSymbolSources(target, { signal }) {
        signal.throwIfAborted();
        return target.getGrammar().scopeName === "source.js"
          ? [
              {
                id: sourceId,
                name: "UI Test Language Server",
                shortLabel: "LS",
                score: 1,
                state: "ready",
              },
            ]
          : [];
      },
      getDocumentSymbols(_target, { sourceId: selected, signal }) {
        signal.throwIfAborted();
        if (selected !== sourceId) throw new Error("Incorrect document source ID");
        return [];
      },
    };
    t.mock.method(languageProvider, "getDocumentSymbols");
    providerEdge = main.consumeDocumentSymbolProvider(languageProvider);
    invalidations = [];
    invalidationSubscription = service.onDidInvalidateFileSymbols((event) =>
      invalidations.push(event),
    );
    await readySource(sourceId);
  });

  afterEach(() => {
    invalidationSubscription.dispose();
    providerEdge.dispose();
  });

  it("switches actual sources from the tile and exposes ready empty answers", async () => {
    assert.deepEqual(await service.getFileSymbols(editor), []);
    const tile = document.querySelector(".symbol-source-status .symbol-source-button");
    assert.equal(tile.textContent, "LS");
    assert.equal(tile.getAttribute("aria-label"), "This file uses UI Test Language Server symbols");
    assert.equal(service.getDocumentSourceState(editor).mode, "auto");
    let list = await openListFromTile();
    await list.selectItemById("symbol-tree-sitter");
    enterIn(list);
    await readySource("symbol-tree-sitter");
    assert.equal(tile.textContent, "TS");
    assert.equal(service.getDocumentSourceState(editor).scope, "file");
    assert.ok(
      (await service.getFileSymbols(editor))
        .map((symbol) => symbol.name)
        .includes("SourceSelectorIntegration"),
    );
    assert.equal(
      invalidations.some((event) => event.editor === editor),
      true,
    );

    list = await openListFromTile();
    await list.selectItemById(sourceId);
    enterIn(list);
    await readySource(sourceId);
    assert.equal(tile.textContent, "LS");
    assert.deepEqual(await service.getFileSymbols(editor), []);
    assert.equal(tile.getAttribute("aria-label"), "This file uses UI Test Language Server symbols");
    assert.equal(service.getDocumentSourceState(editor).mode, "manual");
    assert.equal(service.getDocumentSourceState(editor).scope, "file");

    list = await openListFromTile();
    await list.selectItemById("symbol:auto");
    enterIn(list);
    await readySource(sourceId);
    assert.equal(service.getDocumentSourceState(editor).mode, "auto");
    assert.equal(tile.textContent, "LS");
    assert.equal(tile.getAttribute("aria-label"), "This file uses UI Test Language Server symbols");
    assert.equal(service.getDocumentSourceState(editor).scope, "file");
  });

  it("keeps the workspace command available when the tile setting is disabled", async () => {
    lumine.config.set("symbol.showStatusBarItem", false);
    assert.equal(document.querySelector(".symbol-source-status"), null);
    lumine.commands.dispatch(
      lumine.views.getView(lumine.workspace),
      "symbol:select-document-source",
    );
    await conditionPromise(async () => {
      await render();
      return (
        main.sourceListView?.selectListHost.isVisible() &&
        main.sourceListView.selectList.getDisplayedItems().some((source) => source.id === sourceId)
      );
    }, "document source command without a visible status tile");
    assert.equal(main.sourceListView.editor, editor);
    await main.sourceListView.selectList.selectItemById("symbol-tree-sitter");
    enterIn(main.sourceListView.selectList, { alt: true });
    await conditionPromise(
      () => service.getDocumentSourceState(editor).sourceId === "symbol-tree-sitter",
      "grammar choice from the alternate picker action",
    );
    await service.getFileSymbols(editor);
    assert.equal(service.getDocumentSourceState(editor).scope, "grammar");
    assert.equal(service.getDocumentSourceState(editor).sourceId, "symbol-tree-sitter");
  });

  it("retains a project file choice across package generations", async () => {
    const list = await openListFromTile();
    await list.selectItemById("symbol-tree-sitter");
    enterIn(list);
    await readySource("symbol-tree-sitter");
    const previousMain = main;
    const previousService = service;
    const previousTile = document.querySelector(".symbol-source-status");
    await conditionPromise(() =>
      main.workspaceState
        .get("documentSources", [])
        .some((entry) => entry[1] === "symbol-tree-sitter"),
    );
    assert.equal(lumine.config.get("symbol.documentSource", { scope: ["source.js"] }), "auto");

    invalidationSubscription.dispose();
    providerEdge.dispose();
    await lumine.packages.unloadPackage("symbol");
    await lumine.packages.activatePackage("symbol");
    main = lumine.packages.getActivePackage("symbol").mainModule;
    service = main.provideSymbolRegistry();
    assert.notEqual(main, previousMain);
    assert.notEqual(service, previousService);
    await readySource("symbol-tree-sitter");
    assert.equal(service.getDocumentSourceState(editor).scope, "file");
    assert.equal(service.getDocumentSourceState(editor).sourceId, "symbol-tree-sitter");
    const tile = document.querySelector(".symbol-source-status");
    assert.notEqual(tile, previousTile);
    assert.equal(previousTile.isConnected, false);
    assert.equal(tile.textContent, "TS");
    assert.equal(
      tile.querySelector("button").getAttribute("aria-label"),
      "This file uses Tree-sitter symbols",
    );
    const flat = await service.getFileSymbols(editor);
    const tree = await service.getFileSymbolTree(editor);
    assert.equal(
      flat.some((symbol) => symbol.name === "SourceSelectorIntegration"),
      true,
    );
    assert.equal(
      tree.some((symbol) => symbol.name === "SourceSelectorIntegration"),
      true,
    );
  });

  it("shares extraction with a consumer that requests symbols from a source-state event", async () => {
    const reentrant = [];
    const subscription = service.onDidChangeDocumentSource(({ editor: target, state }) => {
      if (target === editor && state.status === "loading")
        reentrant.push(service.getFileSymbols(editor));
    });
    try {
      languageProvider.getDocumentSymbols.mock.resetCalls();
      editor.setText("function UpdatedSourceSelector() {}\n");
      const result = await service.getFileSymbols(editor);
      const observed = await Promise.all(reentrant);
      assert.equal(languageProvider.getDocumentSymbols.mock.callCount(), 1);
      assert.ok(observed.length > 0);
      assert.equal(
        observed.every((symbols) => symbols === result),
        true,
      );
    } finally {
      subscription.dispose();
    }
  });

  it("updates project source choices from storage without reactivating the package", async () => {
    const list = await openListFromTile();
    await list.selectItemById("symbol-tree-sitter");
    enterIn(list);
    await readySource("symbol-tree-sitter");
    await conditionPromise(() =>
      main.workspaceState
        .get("documentSources", [])
        .some((entry) => entry[1] === "symbol-tree-sitter"),
    );
    const saved = main.workspaceState.get("documentSources");
    await main.workspaceState.update("documentSources", undefined);
    await readySource(sourceId);
    assert.equal(lumine.packages.getActivePackage("symbol").mainModule, main);
    assert.equal(main.provideSymbolRegistry(), service);
    assert.equal(service.getDocumentSourceState(editor).mode, "auto");
    assert.equal(service.getDocumentSourceState(editor).scope, "grammar");
    assert.equal(document.querySelector(".symbol-source-status").textContent, "LS");

    await main.workspaceState.update("documentSources", saved);
    await readySource("symbol-tree-sitter");
    assert.equal(lumine.packages.getActivePackage("symbol").mainModule, main);
    assert.equal(main.provideSymbolRegistry(), service);
    assert.equal(service.getDocumentSourceState(editor).mode, "manual");
    assert.equal(service.getDocumentSourceState(editor).scope, "file");
    assert.equal(service.getDocumentSourceState(editor).sourceId, "symbol-tree-sitter");
    assert.equal(document.querySelector(".symbol-source-status").textContent, "TS");
    assert.equal(lumine.workspace.getActiveTextEditor(), editor);
  });

  for (const failure of ["reject", "timeout"]) {
    it(`keeps slow local Tree-sitter symbols pending after a remote source ${failure}`, async (t) => {
      const remoteBudget = 25;
      lumine.config.set("symbol.providerTimeout", remoteBudget);
      await service.getFileSymbols(editor);
      const stopped = new Promise((resolve) => {
        const subscription = editor.getBuffer().onDidStopChanging(() => {
          subscription.dispose();
          resolve();
        });
      });
      editor.setText("function SlowFallbackSymbols() {}\n");
      await stopped;
      // A ready empty remote answer does not wait for the local parser. Settle
      // it before holding extraction so its readiness invalidation cannot
      // cancel the query whose timeout behavior this test is checking.
      assert.equal(await editor.whenGrammarSettled(), true);
      assert.equal(editor.hasGrammarQuery("tagsQuery"), true);
      await service.getFileSymbols(editor);

      const sources = await service.listDocumentSources(editor);
      assert.equal(sources.find((source) => source.id === "symbol-tree-sitter").execution, "local");
      const analyzeSyntax = editor.analyzeSyntax.bind(editor);
      let release, started;
      const captureStarted = new Promise((resolve) => (started = resolve));
      const captureHold = new Promise((resolve) => (release = resolve));
      t.mock.method(editor, "analyzeSyntax", async (...args) => {
        started(args[3]);
        await captureHold;
        return analyzeSyntax(...args);
      });
      t.mock.method(console, "error", () => {});
      languageProvider.getDocumentSymbols.mock.resetCalls();
      languageProvider.getDocumentSymbols.mock.mockImplementation(() =>
        failure === "reject"
          ? Promise.reject(new Error("Remote language server failed"))
          : new Promise(() => {}),
      );

      // Re-register the public service edge to invalidate the preceding
      // successful empty answer without reaching into the registry cache.
      providerEdge.dispose();
      providerEdge = main.consumeDocumentSymbolProvider(languageProvider);
      const flatRequest = service.getFileSymbols(editor);
      const treeRequest = service.getFileSymbolTree(editor);
      try {
        const options = await captureStarted;
        const originalText = editor.getText();
        editor.setSoftWrapped(!editor.isSoftWrapped());
        assert.equal(editor.getText(), originalText);
        await new Promise((resolve) => setTimeout(resolve, remoteBudget * 3));
        await render();
        const state = service.getDocumentSourceState(editor);
        assert.equal(state.status, "loading");
        assert.equal(state.source.id, "symbol-tree-sitter");
        assert.equal(options.signal.aborted, false);
        const tile = document.querySelector(".symbol-source-status");
        assert.equal(tile.style.display, "");
        assert.equal(tile.textContent, "TS");
        assert.equal(
          tile.querySelector("button").getAttribute("aria-label"),
          "This file uses Tree-sitter symbols",
        );
        if (failure === "timeout") {
          assert.equal(
            languageProvider.getDocumentSymbols.mock.calls.at(0).arguments[1].signal.aborted,
            true,
          );
        }
      } finally {
        release();
      }
      const [flat, tree] = await Promise.all([flatRequest, treeRequest]);
      await readySource("symbol-tree-sitter");
      assert.ok(flat?.map((symbol) => symbol.name).includes("SlowFallbackSymbols"));
      assert.equal(
        tree?.some((symbol) => symbol.name === "SlowFallbackSymbols"),
        true,
      );
      assert.equal(
        flat?.every((symbol) => symbol.providerId === "symbol-tree-sitter"),
        true,
      );
      assert.equal(service.peekFileSymbols(editor), flat);
      assert.equal(document.querySelector(".symbol-source-status").textContent, "TS");
      assert.equal(editor.analyzeSyntax.mock.callCount(), 1);
      assert.equal(editor.analyzeSyntax.mock.calls.at(0).arguments[1], "symbols");
    });
  }
});

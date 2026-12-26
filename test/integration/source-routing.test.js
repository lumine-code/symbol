const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
let SymbolRegistry;

const sourceProvider = (t, id, score, load = () => [{ name: id, position: [0, 0] }]) => ({
  name: id,
  packageName: id,
  getDocumentSymbolSources: () => [
    { id, name: id, shortLabel: id === "syntax" ? "TS" : "LS", score, state: "ready" },
  ],
  getDocumentSymbols: t.mock.fn(load),
});

describe("document source routing", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let registry, editor, syntax, semantic, detached, storage;
  beforeEach(async (t) => {
    lumine.config.set("symbol.providerTimeout", 1000);
    lumine.config.unset("symbol.documentSource", { scopeSelector: ".text.plain" });
    lumine.config.set("symbol.documentSource", "auto");
    lumine.config.set("symbol.preferCertainProviders", []);
    storage = (await lumine.packages.activatePackage("symbol")).mainModule.workspaceState;
    SymbolRegistry = require("../../lib/registry");
    await storage.update("documentSources", undefined);
    registry = new SymbolRegistry(storage);
    editor = await lumine.workspace.open();
    syntax = sourceProvider(t, "syntax", 0.999);
    semantic = sourceProvider(t, "semantic", 1);
    registry.addDocumentProviders(syntax, semantic);
  });
  afterEach(() => {
    registry.destroy();
    detached?.destroy();
    detached = null;
    lumine.config.unset("symbol.documentSource", { scopeSelector: ".text.plain" });
    lumine.config.set("symbol.documentSource", "auto");
  });

  it("lists metadata without extraction and identifies a ready empty source", async () => {
    semantic.getDocumentSymbols.mock.mockImplementation(
      ((value) => () => {
        return value;
      })([]),
    );
    assert.deepEqual(
      (await registry.listDocumentSources(editor)).map(({ id }) => id),
      ["semantic", "syntax"],
    );
    assert.equal(semantic.getDocumentSymbols.mock.callCount(), 0);
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 0);
    assert.deepEqual(await registry.getFileSymbols(editor), []);
    const state = registry.getDocumentSourceState(editor);
    assert.equal(state.status, "ready");
    assert.equal(state.mode, "auto");
    assert.equal(state.source.id, "semantic");
    assert.equal(state.source.shortLabel, "LS");
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 0);
  });

  it("honors the selected source for a local path and reuses a completed full tree", async (t) => {
    syntax.getDocumentSymbolPath = t.mock.fn(
      ((value) => () => {
        return value;
      })([
        {
          name: "local",
          range: [
            [0, 0],
            [0, 3],
          ],
        },
      ]),
    );
    const auto = await registry.getFileSymbolPath(editor, [0, 1]);
    assert.deepEqual(
      auto.tree.map(({ name }) => name),
      ["semantic"],
    );
    assert.equal(syntax.getDocumentSymbolPath.mock.callCount(), 0);
    await registry.setDocumentSource(editor, "syntax");
    const local = await registry.getFileSymbolPath(editor, [0, 1]);
    assert.deepEqual(
      local.path.map(({ name }) => name),
      ["local"],
    );
    assert.equal(local.path[0].providerId, "syntax");
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 0);
    assert.equal(registry.peekFileSymbolTree(editor), null);
    const tree = await registry.getFileSymbolTree(editor);
    assert.deepEqual(await registry.getFileSymbolPath(editor, [0, 1]), { tree });
    assert.equal(syntax.getDocumentSymbolPath.mock.callCount(), 1);
  });

  it("aborts a pending local path when the source text changes", async () => {
    await registry.setDocumentSource(editor, "syntax");
    let requestedSignal;
    syntax.getDocumentSymbolPath = (_editor, _point, { signal }) => {
      requestedSignal = signal;
      return new Promise(() => {});
    };
    const result = registry.getFileSymbolPath(editor, [0, 0]);
    await conditionPromise(() => requestedSignal);
    editor.setText("updated");
    assert.equal(requestedSignal.aborted, true);
    assert.equal(await result, null);
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 0);
  });

  it("releases a cancelled cursor lookup without stopping the shared tree fetch", async () => {
    const symbols = Promise.withResolvers();
    semantic.getDocumentSymbols.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(symbols.promise),
    );
    const tree = registry.getFileSymbolTree(editor);
    await conditionPromise(() => semantic.getDocumentSymbols.mock.callCount() > 0);
    const { signal } = semantic.getDocumentSymbols.mock.calls.at(0).arguments[1];
    const cursor = new AbortController();
    const pending = registry.getFileSymbolPath(editor, [0, 0], { signal: cursor.signal });
    cursor.abort();
    try {
      assert.equal(await pending, null);
      assert.equal(signal.aborted, false);
    } finally {
      symbols.resolve([{ name: "shared", position: [0, 0] }]);
    }
    assert.equal((await tree)[0].name, "shared");
    assert.equal(semantic.getDocumentSymbols.mock.callCount(), 1);
  });

  it("reuses each unchanged source snapshot and clears all snapshots on text edits", async (t) => {
    const first = await registry.getFileSymbols(editor);
    await registry.setDocumentSource(editor, "syntax");
    const second = await registry.getFileSymbols(editor);
    await registry.setDocumentSource(editor, "semantic");
    assert.equal(await registry.getFileSymbols(editor), first);
    await registry.setDocumentSource(editor, "syntax");
    assert.equal(await registry.getFileSymbols(editor), second);
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 1);
    assert.equal(semantic.getDocumentSymbols.mock.callCount(), 1);
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("changed");
    editor.getBuffer().emitDidStopChangingEvent();
    assert.notEqual(await registry.getFileSymbols(editor), second);
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 2);
    await registry.setDocumentSource(editor, "semantic");
    assert.notEqual(await registry.getFileSymbols(editor), first);
    assert.equal(semantic.getDocumentSymbols.mock.callCount(), 2);
  });

  it("lets a file Auto choice override a manual grammar choice", async () => {
    await registry.setDocumentSource(editor, "syntax", { scope: "grammar" });
    assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
    await registry.setDocumentSource(editor, null);
    assert.equal((await registry.getFileSymbols(editor))[0].name, "semantic");
    assert.equal(registry.getDocumentSourceState(editor).scope, "file");
    assert.equal(
      lumine.config.get("symbol.documentSource", { scope: [editor.getGrammar().scopeName] }),
      "syntax",
    );
  });

  it("shares a session choice between views of the same unsaved buffer and restores it", async () => {
    detached = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
    await registry.getFileSymbols(detached);
    await registry.setDocumentSource(editor, "syntax");
    assert.equal((await registry.getFileSymbols(detached))[0].name, "syntax");
    const saved = storage.get("documentSources", []);
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(saved, [
        `buffer:${editor.getBuffer().getId()}`,
        "syntax",
      ]),
    );
    registry.destroy();
    registry = new SymbolRegistry(storage);
    registry.addDocumentProviders(syntax, semantic);
    assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
    assert.equal(registry.getDocumentSourceState(editor).scope, "file");
  });

  it("keeps a source choice when an unsaved buffer acquires a file URI", async () => {
    await registry.setDocumentSource(editor, "syntax");
    const directory = require("@lumine-code/fs-temp").mkdirSync("symbol-source-save-");
    editor.getBuffer().setPath(require("node:path").join(directory, "saved.txt"));
    assert.equal(registry.getDocumentSourceState(editor).sourceId, "syntax");
    await conditionPromise(() =>
      storage
        .get("documentSources", [])
        .some(([key, source]) => key === `uri:${editor.getURI()}` && source === "syntax"),
    );
    registry.destroy();
    registry = new SymbolRegistry(storage);
    registry.addDocumentProviders(syntax, semantic);
    assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
  });

  it("cancels an obsolete source and prevents its late response from replacing the new source", async () => {
    let finish, request;
    semantic.getDocumentSymbols.mock.mockImplementation((_editor, options) => {
      request = options;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const old = registry.getFileSymbols(editor);
    await conditionPromise(() => finish);
    await registry.setDocumentSource(editor, "syntax");
    assert.equal(request.signal.aborted, true);
    assert.equal(await old, null);
    const current = await registry.getFileSymbols(editor);
    finish([{ name: "obsolete", position: [0, 0] }]);
    await Promise.resolve();
    assert.equal(registry.peekFileSymbols(editor), current);
    assert.equal(registry.getDocumentSourceState(editor).source.id, "syntax");
    assert.equal(syntax.getDocumentSymbols.mock.calls.at(0).arguments[1].sourceId, "syntax");
  });

  it("retains the full name of a withdrawn manual source without silently falling back", async () => {
    await registry.setDocumentSource(editor, "semantic");
    await registry.getFileSymbols(editor);
    registry.removeDocumentProviders(semantic);
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(registry.getDocumentSourceState(editor).status, "unavailable");
    const selected = (await registry.listDocumentSources(editor)).find(
      ({ id }) => id === "semantic",
    );
    assert.equal(selected.name, "semantic");
    assert.equal(selected.state, "unavailable");
    assert.equal(syntax.getDocumentSymbols.mock.callCount(), 0);
  });

  it("drops obsolete metadata after the buffer invalidates its discovery generation", async () => {
    let finish;
    semantic.getDocumentSymbolSources = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const pending = registry.listDocumentSources(editor);
    await conditionPromise(() => finish);
    editor.setText("changed");
    finish([{ id: "obsolete", name: "Old", shortLabel: "LS", score: 1, state: "ready" }]);
    assert.deepEqual(await pending, []);
    assert.notEqual(registry.sourceDescriptors.get(editor)?.has("obsolete"), true);
  });

  it("shares the request with a consumer that reacts synchronously to loading state", async () => {
    let reentrant;
    registry.onDidChangeDocumentSource(({ editor: changed, state }) => {
      if (changed === editor && state.status === "loading")
        reentrant = registry.getFileSymbols(editor);
    });
    const first = registry.getFileSymbols(editor);
    const symbols = await first;
    assert.equal(await reentrant, symbols);
    assert.equal(semantic.getDocumentSymbols.mock.callCount(), 1);
  });

  it("restores incoming project choices without replacing the registry or its consumers", async (t) => {
    await registry.setDocumentSource(editor, "syntax");
    const saved = storage.get("documentSources", []);
    const syntaxSnapshot = await registry.getFileSymbols(editor);
    const changed = t.mock.fn();
    registry.onDidInvalidateFileSymbols(changed);
    await storage.update("documentSources", undefined);
    assert.equal((await registry.getFileSymbols(editor))[0].name, "semantic");
    await storage.update("documentSources", saved);
    assert.equal(await registry.getFileSymbols(editor), syntaxSnapshot);
    assert.equal(registry.getDocumentSourceState(editor).scope, "file");
    assert.equal(changed.mock.callCount(), 2);
    await storage.update("documentSources", saved);
    assert.equal(changed.mock.callCount(), 2);
  });

  it("does not replay an older source choice when rapid local choices are committed", async () => {
    const choices = [];
    registry.onDidInvalidateFileSymbols(({ editor: changed }) => {
      if (changed === editor) choices.push(registry.choiceFor(editor));
    });

    const first = registry.setDocumentSource(editor, "syntax");
    const second = registry.setDocumentSource(editor, "semantic");
    assert.equal(registry.choiceFor(editor), "semantic");
    await Promise.all([first, second]);

    assert.deepEqual(choices, ["syntax", "semantic"]);
    assert.equal(registry.choiceFor(editor), "semantic");
    assert.ok(
      ((items, expected) => items.some((item) => isDeepStrictEqual(item, expected)))(
        storage.get("documentSources"),
        [`buffer:${editor.getBuffer().getId()}`, "semantic"],
      ),
    );
  });

  it("keeps an incoming project choice when an outgoing choice finishes saving", async (t) => {
    const paths = lumine.project.getPaths();
    const key = `buffer:${editor.getBuffer().getId()}`;
    lumine.project.setPaths([path.resolve(__dirname, "..")]);
    await storage.update("documentSources", [[key, "semantic"]]);
    lumine.project.setPaths(paths);
    const mutate = storage.mutate.bind(storage);
    let release;
    let didCommit;
    const committed = new Promise((resolve) => (didCommit = resolve));
    t.mock.method(storage, "mutate", (...args) =>
      mutate(...args).then(
        (value) =>
          new Promise((resolve) => {
            release = () => resolve(value);
            didCommit();
          }),
      ),
    );
    const saving = registry.setDocumentSource(editor, "syntax");
    await committed;
    try {
      lumine.project.setPaths([path.resolve(__dirname, "..")]);
      assert.equal(registry.choiceFor(editor), "semantic");
      release();
      await saving;
      assert.equal(registry.choiceFor(editor), "semantic");
      assert.deepEqual(storage.get("documentSources"), [[key, "semantic"]]);
    } finally {
      release();
      await saving;
      lumine.project.setPaths(paths);
    }
  });

  it("restores the committed source after a local source choice fails to save", async (t) => {
    await registry.setDocumentSource(editor, "semantic");
    t.mock.method(lumine.notifications, "addError", () => {});
    t.mock.method(
      storage,
      "mutate",
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("storage unavailable")),
    );

    await assert.rejects(
      registry.setDocumentSource(editor, "syntax"),
      (error) => error instanceof Error && error.message === "storage unavailable",
    );

    assert.equal(registry.choiceFor(editor), "semantic");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("lets a local fallback finish after the remote response deadline", async () => {
    lumine.config.set("symbol.providerTimeout", 5);
    syntax.getDocumentSymbolSources = () => [
      {
        id: "syntax",
        name: "syntax",
        shortLabel: "TS",
        score: 0.999,
        state: "ready",
        execution: "local",
      },
    ];
    semantic.getDocumentSymbols.mock.mockImplementation(() => new Promise(() => {}));
    syntax.getDocumentSymbols.mock.mockImplementation((_editor, request) => {
      assert.equal(request.timeoutMs, 0);
      return new Promise((resolve) =>
        setTimeout(() => resolve([{ name: "local", position: [0, 0] }]), 25),
      );
    });
    const found = await registry.getFileSymbols(editor);
    assert.deepEqual(
      found.map(({ name }) => name),
      ["local"],
    );
    assert.equal(semantic.getDocumentSymbols.mock.calls.at(0).arguments[1].signal.aborted, true);
    assert.equal(syntax.getDocumentSymbols.mock.calls.at(0).arguments[1].signal.aborted, false);
    assert.equal(registry.getDocumentSourceState(editor).source.id, "syntax");
    assert.equal(registry.getDocumentSourceState(editor).status, "ready");
  });

  it("withdraws a local fallback when the buffer changes while extraction is pending", async (t) => {
    lumine.config.set("symbol.providerTimeout", 5);
    syntax.getDocumentSymbolSources = () => [
      {
        id: "syntax",
        name: "syntax",
        shortLabel: "TS",
        score: 0.999,
        state: "ready",
        execution: "local",
      },
    ];
    semantic.getDocumentSymbols.mock.mockImplementation(() => null);
    let finish, localRequest;
    syntax.getDocumentSymbols.mock.mockImplementation((_editor, request) => {
      localRequest = request;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = registry.getFileSymbols(editor);
    await conditionPromise(() => finish);
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("updated");
    assert.equal(localRequest.signal.aborted, true);
    assert.equal(await pending, null);
    finish([{ name: "obsolete", position: [0, 0] }]);
    await Promise.resolve();
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.equal(registry.getDocumentSourceState(editor).status, "idle");
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const temp = require("@lumine-code/fs-temp");
const { Emitter, Range } = require("lumine");
const Registry = require("../../lib/registry");

const documentProvider = (t, name, score, getDocumentSymbols) => ({
  name,
  packageName: name,
  getDocumentSymbolSources: () => [
    { id: name, name, shortLabel: "SP", score, state: score > 0 ? "ready" : "unavailable" },
  ],
  getDocumentSymbols: t.mock.fn(getDocumentSymbols),
});
const workspaceProvider = (t, name, searchWorkspaceSymbols) => ({
  name,
  packageName: name,
  searchWorkspaceSymbols: t.mock.fn(searchWorkspaceSymbols),
});

describe("separate symbol provider roles", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let registry, editor, root;
  beforeEach(async () => {
    root = temp.mkdirSync("symbol-roles-");
    lumine.project.setPaths([root]);
    lumine.config.set("symbol.providerTimeout", 100);
    lumine.config.set("symbol.preferCertainProviders", []);
    const storage = (await lumine.packages.activatePackage("symbol")).mainModule.workspaceState;
    await storage.update("documentSources", undefined);
    registry = new Registry(storage);
    editor = await lumine.workspace.open();
  });
  afterEach(() => registry.destroy());
  const local = (name) => [{ name, position: [0, 0] }];
  const located = (name, extra = {}) => [
    { name, position: [0, 0], path: path.join(root, "source.js"), ...extra },
  ];

  it("chooses LSP over Tree-sitter and never combines document sources", async (t) => {
    const treeSitter = documentProvider(t, "Tree-sitter", 0.999, () => local("syntax"));
    const lsp = documentProvider(t, "Language Server", 1, () => local("semantic"));
    registry.addDocumentProviders(treeSitter, lsp);
    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map(({ name }) => name),
      ["semantic"],
    );
    assert.equal(treeSitter.getDocumentSymbols.mock.callCount(), 0);
    assert.equal(lsp.getDocumentSymbols.mock.callCount(), 1);
  });
  it("retires pending workspace symbol resolution when its provider goes away", async (t) => {
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    let complete;
    const finish = new Promise((resolve) => {
      complete = resolve;
    });
    const resolveLocation = t.mock.fn(({ signal }) => {
      started(signal);
      return finish;
    });
    const source = { name: "Lazy", path: path.join(root, "source.js"), resolveLocation };
    const provider = workspaceProvider(t, "workspace", () => [source]);
    registry.addWorkspaceProviders(provider);
    const [item] = await registry.searchWorkspace();
    assert.equal(resolveLocation.mock.callCount(), 0);
    const resolving = registry.resolveWorkspaceSymbol(item);
    const signal = await ready;
    registry.removeWorkspaceProviders(provider);
    assert.equal(signal.aborted, true);
    assert.equal(await resolving, null);
    complete({ ...source, position: [2, 3] });
    assert.equal(await registry.resolveWorkspaceSymbol(item), null);
    assert.equal(resolveLocation.mock.callCount(), 1);
  });
  it("honours an explicit provider preference before numerical score", async (t) => {
    lumine.config.set("symbol.preferCertainProviders", ["Tree-sitter"]);
    registry.addDocumentProviders(
      documentProvider(t, "Language Server", 1, () => local("semantic")),
      documentProvider(t, "Tree-sitter", 0.999, () => local("syntax")),
    );
    assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
  });
  for (const failure of ["throw", "reject", "null", "timeout"]) {
    it(`falls back after a document provider ${failure}`, async (t) => {
      t.mock.method(console, "error", () => {});
      const first = documentProvider(t, "Language Server", 1, () => {
        if (failure === "throw") throw new Error("server failed");
        if (failure === "reject") return Promise.reject(new Error("server failed"));
        if (failure === "null") return null;
        return new Promise(() => {});
      });
      const fallback = documentProvider(t, "Tree-sitter", 0.999, () => local("syntax"));
      registry.addDocumentProviders(first, fallback);
      assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
      assert.equal(fallback.getDocumentSymbols.mock.callCount(), 1);
      if (failure === "timeout")
        assert.equal(first.getDocumentSymbols.mock.calls.at(0).arguments[1].signal.aborted, true);
    });
  }
  it("caches a valid empty answer without invoking fallback", async (t) => {
    const empty = documentProvider(t, "Language Server", 1, () => []);
    const fallback = documentProvider(t, "Tree-sitter", 0.999, () => local("syntax"));
    registry.addDocumentProviders(empty, fallback);
    assert.deepEqual(await registry.getFileSymbols(editor), []);
    assert.deepEqual(await registry.getFileSymbolTree(editor), []);
    assert.equal(empty.getDocumentSymbols.mock.callCount(), 1);
    assert.equal(fallback.getDocumentSymbols.mock.callCount(), 0);
  });

  it("falls back when a nonempty document response contains only malformed records", async (t) => {
    t.mock.method(console, "warn", () => {});
    const fallback = documentProvider(t, "Tree-sitter", 0.999, () => local("syntax"));
    registry.addDocumentProviders(
      documentProvider(t, "Language Server", 1, () => [null, { position: [0, 0] }]),
      fallback,
    );
    assert.equal((await registry.getFileSymbols(editor))[0].name, "syntax");
    assert.equal(fallback.getDocumentSymbols.mock.callCount(), 1);
  });

  it("keeps valid records from a mixed response without invoking another document source", async (t) => {
    t.mock.method(console, "warn", () => {});
    const fallback = documentProvider(t, "Tree-sitter", 0.999, () => local("syntax"));
    registry.addDocumentProviders(
      documentProvider(t, "Language Server", 1, () => [
        null,
        { position: [0, 0] },
        ...local("valid"),
      ]),
      fallback,
    );
    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map(({ name }) => name),
      ["valid"],
    );
    assert.equal(fallback.getDocumentSymbols.mock.callCount(), 0);
  });
  it("never caches a late timed-out response over the chosen fallback", async (t) => {
    let finish;
    const late = documentProvider(
      t,
      "Language Server",
      1,
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    registry.addDocumentProviders(
      late,
      documentProvider(t, "Tree-sitter", 0.999, () => local("syntax")),
    );
    const accepted = await registry.getFileSymbols(editor);
    finish(local("late"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(registry.peekFileSymbols(editor), accepted);
    assert.equal(accepted[0].name, "syntax");
  });
  it("invalidates only the named editor and treats null as every document", async (t) => {
    const emitter = new Emitter();
    const provider = documentProvider(t, "source", 1, () => local("one"));
    provider.onDidInvalidateDocumentSymbols = (callback) => emitter.on("invalidate", callback);
    registry.addDocumentProviders(provider);
    const other = await lumine.workspace.open();
    await registry.getFileSymbols(editor);
    await registry.getFileSymbols(other);
    emitter.emit("invalidate", { editor });
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.notEqual(registry.peekFileSymbols(other), null);
    emitter.emit("invalidate", { editor: null });
    assert.equal(registry.peekFileSymbols(other), null);
  });
  it("does not destroy a package-owned provider when its registration is removed", (t) => {
    const provider = documentProvider(t, "source", 1, () => []);
    provider.destroy = t.mock.fn();
    registry.addDocumentProviders(provider);
    registry.removeDocumentProviders(provider);
    registry.destroy();
    assert.equal(provider.destroy.mock.callCount(), 0);
  });
  it("searches workspace providers without an editor or capability-selection call", async (t) => {
    const provider = workspaceProvider(t, "workspace", (_query, request) => {
      assert.equal(request.editor, undefined);
      assert.deepEqual(request.paths, [root]);
      return located("result");
    });
    t.mock.method(
      registry.broker,
      "select",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("document selection must not run"),
    );
    registry.addWorkspaceProviders(provider);
    editor.destroy();
    const symbols = await registry.searchWorkspace("res");
    assert.equal(symbols[0].name, "result");
    assert.equal(provider.searchWorkspaceSymbols.mock.calls.at(0).arguments[0], "res");
  });
  it("preserves other workspace results and reports a partial failure", async (t) => {
    t.mock.method(console, "error", () => {});
    registry.addWorkspaceProviders(
      workspaceProvider(t, "good", () => located("good")),
      workspaceProvider(t, "bad", () => Promise.reject(new Error("backend failed"))),
    );
    const onStatus = t.mock.fn();
    const onSymbols = t.mock.fn();
    assert.deepEqual(
      (await registry.searchWorkspace("", { onStatus, onSymbols })).map(({ name }) => name),
      ["good"],
    );
    assert.deepEqual(onStatus.mock.calls.at(-1).arguments[0], { state: "partial" });
    assert.equal(onSymbols.mock.calls.at(-1).arguments[0][0].name, "good");
  });
  it("deduplicates the same location while keeping different notebook cells and URIs", async (t) => {
    const cell = (index) => ({
      name: "same",
      path: path.join(root, "book.ipynb"),
      uri: `vscode-notebook-cell:/book#${index}`,
      cell: index,
      position: [0, 0],
    });
    registry.addWorkspaceProviders(
      workspaceProvider(t, "one", () => [
        cell(1),
        cell(2),
        { name: "remote", uri: "custom:/a", position: [0, 0] },
      ]),
      workspaceProvider(t, "two", () => [
        cell(1),
        { name: "remote", uri: "custom:/b", position: [0, 0] },
      ]),
    );
    const found = await registry.searchWorkspace();
    assert.equal(found.length, 4);
    assert.deepEqual(
      found.filter(({ cell }) => cell).map(({ cell }) => cell),
      [1, 2],
    );
    assert.deepEqual(
      found.filter(({ name }) => name === "remote").map(({ uri }) => uri),
      ["custom:/a", "custom:/b"],
    );
  });
  for (const state of ["ready", "unavailable", "starting", "error"]) {
    it(`keeps an empty ${state} workspace response distinguishable`, async (t) => {
      registry.addWorkspaceProviders(
        workspaceProvider(t, state, (_query, { onStatus }) => {
          onStatus({ state });
          return [];
        }),
      );
      const onStatus = t.mock.fn();
      assert.deepEqual(await registry.searchWorkspace("", { onStatus }), []);
      assert.deepEqual(onStatus.mock.calls.at(-1).arguments[0], { state });
    });
  }
  it("reports unavailable without calling a backend when no project roots exist", async (t) => {
    const provider = workspaceProvider(t, "workspace", () => located("one"));
    registry.addWorkspaceProviders(provider);
    lumine.project.setPaths([]);
    const onStatus = t.mock.fn();
    assert.deepEqual(await registry.searchWorkspace("", { onStatus }), []);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        onStatus.mock.calls,
        [{ state: "unavailable" }],
      ),
    );
    assert.equal(provider.searchWorkspaceSymbols.mock.callCount(), 0);
  });

  it("reports an invalid nonempty workspace response as an error rather than a ready empty result", async (t) => {
    t.mock.method(console, "warn", () => {});
    registry.addWorkspaceProviders(
      workspaceProvider(t, "broken", () => [null, { position: [0, 0] }]),
    );
    const onStatus = t.mock.fn();
    assert.deepEqual(await registry.searchWorkspace("", { onStatus }), []);
    assert.deepEqual(onStatus.mock.calls.at(-1).arguments[0], { state: "error" });
  });
  it("suppresses workspace callbacks after completion and after caller cancellation", async (t) => {
    lumine.config.set("symbol.providerTimeout", 1000);
    let completedRequest;
    registry.addWorkspaceProviders(
      workspaceProvider(t, "source", (_query, request) => {
        completedRequest = request;
        return located("one");
      }),
    );
    const onSymbols = t.mock.fn();
    const onStatus = t.mock.fn();
    await registry.searchWorkspace("", { onSymbols, onStatus });
    onSymbols.mock.resetCalls();
    onStatus.mock.resetCalls();
    completedRequest.onSymbols(located("late"));
    completedRequest.onStatus({ state: "error" });
    assert.equal(onSymbols.mock.callCount(), 0);
    assert.equal(onStatus.mock.callCount(), 0);
    let finish, pendingRequest;
    registry.broker.providers.workspace[0].searchWorkspaceSymbols.mock.mockImplementation(
      (_query, request) => {
        pendingRequest = request;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const controller = new AbortController();
    const pending = registry.searchWorkspace("", {
      signal: controller.signal,
      onSymbols,
      onStatus,
    });
    await conditionPromise(() => finish);
    controller.abort();
    assert.equal(await pending, null);
    pendingRequest.onSymbols(located("stale"));
    pendingRequest.onStatus({ state: "ready" });
    finish(located("stale"));
    await Promise.resolve();
    assert.equal(onSymbols.mock.callCount(), 0);
    assert.equal(onStatus.mock.callCount(), 0);
  });
  it("exposes role descriptors without provider internals", (t) => {
    registry.addDocumentProviders(documentProvider(t, "doc", 1, () => []));
    registry.addWorkspaceProviders(workspaceProvider(t, "work", () => []));
    registry.addDefinitionProviders({
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: () => [],
    });
    assert.deepEqual(registry.providerDescriptors(), [
      { name: "doc", packageName: "doc", role: "document" },
      { name: "work", packageName: "work", role: "workspace" },
      { name: "definition", packageName: "definition", role: "definition" },
    ]);
  });
  it("passes the requested range only to a definition provider", async (t) => {
    const range = new Range([2, 3], [2, 8]);
    const definition = {
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: t.mock.fn(
        ((value) => () => {
          return value;
        })(located("one")),
      ),
    };
    const document = documentProvider(t, "document", 1, () => local("syntax"));
    registry.addDocumentProviders(document);
    registry.addDefinitionProviders(definition);
    assert.equal((await registry.findDefinitions(editor, { range }))[0].name, "one");
    assert.equal(definition.getDefinitions.mock.calls.at(0).arguments[0], editor);
    assert.equal(definition.getDefinitions.mock.calls.at(0).arguments[1].range, range);
    assert.equal(document.getDocumentSymbols.mock.callCount(), 0);
  });
  it("abandons definition replies after the source document changes", async () => {
    let finish, request;
    registry.addDefinitionProviders({
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: (_editor, options) => {
        request = options;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const pending = registry.findDefinitions(editor);
    await conditionPromise(() => finish);
    editor.setText("changed");
    assert.equal(request.signal.aborted, true);
    assert.equal(await pending, null);
    finish(located("late"));
  });

  it("abandons definition replies after the source path changes", async () => {
    lumine.config.set("symbol.providerTimeout", 1000);
    let finish, request;
    registry.addDefinitionProviders({
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: (_editor, options) => {
        request = options;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const pending = registry.findDefinitions(editor);
    await conditionPromise(() => finish);
    editor.getBuffer().setPath(path.join(root, "renamed.js"));
    assert.equal(request.signal.aborted, true);
    finish(located("old-path"));
    assert.equal(await pending, null);
  });

  it("withdraws a definition provider removed while its request is running", async () => {
    lumine.config.set("symbol.providerTimeout", 1000);
    let finish, request;
    const provider = {
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: (_editor, options) => {
        request = options;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    };
    registry.addDefinitionProviders(provider);
    const pending = registry.findDefinitions(editor);
    await conditionPromise(() => finish);
    registry.removeDefinitionProviders(provider);
    assert.equal(request.signal.aborted, true);
    finish(located("removed"));
    assert.equal(await pending, null);
  });

  it("invalidates workspace requests without cancelling a simultaneous definition lookup", async (t) => {
    lumine.config.set("symbol.providerTimeout", 1000);
    const emitter = new Emitter();
    let workspaceRequest, finishWorkspace, definitionRequest, finishDefinition;
    const workspace = workspaceProvider(t, "workspace", (_query, request) => {
      workspaceRequest = request;
      return new Promise((resolve) => {
        finishWorkspace = resolve;
      });
    });
    workspace.onDidInvalidateWorkspaceSymbols = (callback) => emitter.on("invalidate", callback);
    registry.addWorkspaceProviders(workspace);
    registry.addDefinitionProviders({
      name: "definition",
      packageName: "definition",
      canProvideDefinitions: () => true,
      getDefinitions: (_editor, request) => {
        definitionRequest = request;
        return new Promise((resolve) => {
          finishDefinition = resolve;
        });
      },
    });
    const workspacePending = registry.searchWorkspace("one");
    const definitionPending = registry.findDefinitions(editor);
    await conditionPromise(() => finishWorkspace && finishDefinition);
    emitter.emit("invalidate");
    assert.equal(workspaceRequest.signal.aborted, true);
    assert.equal(definitionRequest.signal.aborted, false);
    assert.equal(await workspacePending, null);
    finishDefinition(located("definition"));
    assert.equal((await definitionPending)[0].name, "definition");
    finishWorkspace(located("stale"));
  });

  it("retains progressively published workspace results when that backend fails later", async (t) => {
    t.mock.method(console, "error", () => {});
    registry.addWorkspaceProviders(
      workspaceProvider(t, "partial", (_query, { onSymbols }) => {
        onSymbols(located("available"));
        return Promise.reject(new Error("index stopped"));
      }),
    );
    const onStatus = t.mock.fn();
    assert.equal((await registry.searchWorkspace("", { onStatus }))[0].name, "available");
    assert.deepEqual(onStatus.mock.calls.at(-1).arguments[0], { state: "partial" });
  });
});

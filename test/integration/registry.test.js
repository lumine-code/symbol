const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Emitter, Point, Range } = require("lumine");
const temp = require("@lumine-code/fs-temp");

const ProviderBroker = require("../../lib/provider-broker");

function makeProvider(overrides = {}) {
  return {
    packageName: "symbol-provider-stub",
    name: "Stub",
    score() {
      return true;
    },
    async getDocumentSymbolSources(editor) {
      const score = Number(await this.score(editor));
      return [
        {
          id: this.packageName,
          name: this.name,
          shortLabel: "SP",
          score,
          state: score > 0 ? "ready" : "unavailable",
        },
      ];
    },
    getDocumentSymbols() {
      return [{ name: "one", position: new Point(0, 0) }];
    },
    ...overrides,
  };
}

describe("symbol registry", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let registry, editor;

  beforeEach(async () => {
    lumine.config.set("symbol.providerTimeout", 1000);
    const storage = (await lumine.packages.activatePackage("symbol")).mainModule.workspaceState;
    await storage.update("documentSources", undefined);
    // Lifecycle specs can unload the package before this suite. Keep this
    // isolated registry and any spied helpers in the same module generation.
    const Registry = require("../../lib/registry");
    registry = new Registry(storage);
    editor = await lumine.workspace.open();
  });

  afterEach(() => {
    registry.destroy();
  });

  it("does not request sources or definitions for None and resumes after grammar selection", async (t) => {
    const grammar = editor.getGrammar();
    const provider = makeProvider();
    t.mock.method(provider, "getDocumentSymbolSources");
    t.mock.method(provider, "getDocumentSymbols");
    const definitions = {
      name: "Definitions",
      packageName: "null-grammar-definitions-spec",
      canProvideDefinitions: t.mock.fn(() => 1),
      getDefinitions: t.mock.fn(
        ((value) => () => {
          return value;
        })([]),
      ),
    };
    registry.addDocumentProviders(provider);
    registry.addDefinitionProviders(definitions);
    await registry.getFileSymbols(editor);
    assert.equal(registry.peekFileSymbols(editor).length, 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    provider.getDocumentSymbolSources.mock.resetCalls();
    provider.getDocumentSymbols.mock.resetCalls();
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(await registry.findDefinitions(editor), null);
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.equal(provider.getDocumentSymbolSources.mock.callCount(), 0);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 0);
    assert.equal(definitions.canProvideDefinitions.mock.callCount(), 0);
    editor.setGrammar(grammar);
    assert.equal((await registry.getFileSymbols(editor)).length, 1);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
  });

  it("does not invoke later source probes after a synchronous switch to None", async (t) => {
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbolSources() {
          editor.setGrammar(lumine.grammars.nullGrammar);
          return [];
        },
      }),
    );
    const probe = t.mock.fn(
      ((value) => () => {
        return value;
      })([]),
    );
    registry.addDocumentProviders(makeProvider({ getDocumentSymbolSources: probe }));
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(probe.mock.callCount(), 0);
  });

  it("does not invoke later definition probes after a synchronous switch to None", async (t) => {
    registry.addDefinitionProviders({
      name: "first",
      packageName: "first",
      getDefinitions() {
        return [];
      },
      canProvideDefinitions() {
        editor.setGrammar(lumine.grammars.nullGrammar);
        return 1;
      },
    });
    const probe = t.mock.fn(() => 1);
    registry.addDefinitionProviders({
      name: "second",
      packageName: "second",
      getDefinitions() {
        return [];
      },
      canProvideDefinitions: probe,
    });
    const onStatus = t.mock.fn();
    assert.equal(await registry.findDefinitions(editor, { onStatus }), null);
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(onStatus.mock.callCount(), 0);
  });

  it("cancels public source discovery across None without reviving its old probe", async (t) => {
    const grammar = editor.getGrammar();
    let release, oldSignal;
    const probe = t.mock.fn((_editor, { signal }) => {
      oldSignal = signal;
      return new Promise((resolve) => (release = resolve));
    });
    registry.addDocumentProviders(makeProvider({ getDocumentSymbolSources: probe }));
    const pending = registry.listDocumentSources(editor);
    await Promise.resolve();
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(oldSignal.aborted, true);
    probe.mock.mockImplementation(
      ((value) => () => {
        return value;
      })([]),
    );
    assert.deepEqual(await registry.listDocumentSources(editor), []);
    release([]);
    assert.deepEqual(await pending, []);
  });

  it("does not discard a revision fetched before the stop-changing debounce", async (t) => {
    const provider = makeProvider();
    t.mock.method(provider, "getDocumentSymbols");
    registry.addDocumentProviders(provider);
    await registry.getFileSymbols(editor);
    editor.insertText("x");
    const fresh = await registry.getFileSymbols(editor);
    const updated = t.mock.fn();
    const subscription = registry.onDidInvalidateFileSymbols(updated);
    editor.getBuffer().emitDidStopChangingEvent();
    assert.ok(updated.mock.callCount() > 0);
    subscription.dispose();
    assert.equal(await registry.getFileSymbols(editor), fresh);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 2);
    registry.invalidateEditor(editor);
    await registry.getFileSymbols(editor);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 3);
  });

  it("joins a current in-flight request across the stop-changing debounce", async (t) => {
    let resolve;
    const provider = makeProvider({
      getDocumentSymbols: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    t.mock.method(provider, "getDocumentSymbols");
    registry.addDocumentProviders(provider);
    editor.insertText("x");
    const pending = registry.getFileSymbols(editor);
    await conditionPromise(() => resolve);
    const signal = registry.inflight.get(editor).controller.signal;
    editor.getBuffer().emitDidStopChangingEvent();
    assert.equal(signal.aborted, false);
    const second = registry.getFileSymbols(editor);
    resolve([{ name: "current", position: [0, 0] }]);
    assert.equal(await second, await pending);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
  });

  it("keeps one buffer observer and independent symbol results across split closure and reuse", async (t) => {
    const buffer = editor.getBuffer();
    const split = lumine.workspace.buildTextEditor({ buffer });
    registry.forgetEditor(editor);
    registry.forgetEditor(split);
    const observe = t.mock.method(buffer, "onDidApplyChanges");
    const original = makeProvider({ score: (candidate) => candidate === editor });
    const sibling = makeProvider({
      name: "Sibling",
      packageName: "sibling-symbols",
      score: (candidate) => candidate === split,
      getDocumentSymbols: () => [{ name: "split", position: [0, 0] }],
    });
    registry.addDocumentProviders(original, sibling);
    try {
      const [first, second] = await Promise.all([
        registry.getFileSymbols(editor),
        registry.getFileSymbols(split),
      ]);
      assert.equal(observe.mock.callCount(), 1);
      assert.deepEqual(
        first.map(({ name }) => name),
        ["one"],
      );
      assert.deepEqual(
        second.map(({ name }) => name),
        ["split"],
      );

      editor.destroy();
      split.insertText("x");
      assert.deepEqual(second[0].position, new Point(0, 1));
      assert.deepEqual(
        (await registry.getFileSymbols(split)).map(({ name }) => name),
        ["split"],
      );
      assert.equal(observe.mock.callCount(), 1);

      registry.forgetEditor(split);
      assert.equal(registry.bufferSubscriptions.has(buffer), false);
      assert.deepEqual(
        (await registry.getFileSymbols(split)).map(({ name }) => name),
        ["split"],
      );
      assert.equal(observe.mock.callCount(), 2);
    } finally {
      split.destroy();
    }
  });

  for (const reason of ["edit", "provider removal"]) {
    it(`retires a sibling cache before abort observers can request it after ${reason}`, async () => {
      const split = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
      const started = Promise.withResolvers();
      const restarted = Promise.withResolvers();
      const provider = makeProvider({
        getDocumentSymbols(candidate, { signal }) {
          if (candidate === split)
            return [{ name: candidate.getText() || "old", position: [0, 0] }];
          signal.addEventListener("abort", () => restarted.resolve(registry.getFileSymbols(split)));
          started.resolve();
          return new Promise(() => {});
        },
      });
      registry.addDocumentProviders(provider);
      try {
        assert.equal((await registry.getFileSymbols(split))[0].name, "old");
        const obsolete = registry.getFileSymbols(editor);
        await started.promise;
        if (reason === "edit") editor.setText("new");
        else registry.removeDocumentProviders(provider);
        const replacement = await restarted.promise;
        assert.equal(await obsolete, null);
        if (reason === "edit")
          assert.deepEqual(
            replacement?.map(({ name }) => name),
            ["new"],
          );
        else assert.equal(replacement, null);
      } finally {
        split.destroy();
      }
    });
  }

  it("discards a result when its ready notification withdraws the provider", async () => {
    const provider = makeProvider();
    registry.addDocumentProviders(provider);
    const subscription = registry.onDidChangeDocumentSource(({ state }) => {
      if (state.status === "ready") registry.removeDocumentProviders(provider);
    });
    try {
      assert.equal(await registry.getFileSymbols(editor), null);
      assert.equal(registry.peekFileSymbols(editor), null);
    } finally {
      subscription.dispose();
    }
  });

  it("shares one in-flight run and caches the completed result", async (t) => {
    let calls = 0;
    let resolveSymbols;
    let provider = makeProvider({
      getDocumentSymbols() {
        calls++;
        return new Promise((resolve) => (resolveSymbols = resolve));
      },
    });
    registry.addDocumentProviders(provider);

    let first = registry.getFileSymbols(editor);
    let second = registry.getFileSymbols(editor);
    await conditionPromise(() => resolveSymbols);
    resolveSymbols([{ name: "one", position: new Point(0, 0) }]);

    let [a, b] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(a.length, 1);
    assert.equal(b, a);

    // The completed run is cached even though nobody is waiting any more.
    assert.equal(registry.peekFileSymbols(editor), a);
    t.mock.method(provider, "getDocumentSymbols");
    assert.equal(await registry.getFileSymbols(editor), a);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 0);
  });

  it("shares one provider run between flat and tree requests", async () => {
    let calls = 0;
    let resolveSymbols;
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols() {
          calls++;
          return new Promise((resolve) => (resolveSymbols = resolve));
        },
      }),
    );

    let flatPromise = registry.getFileSymbols(editor);
    let treePromise = registry.getFileSymbolTree(editor);
    await conditionPromise(() => resolveSymbols);
    resolveSymbols([
      { name: "Outer", tag: "class", range: new Range([0, 0], [10, 0]) },
      {
        name: "inner",
        icon: "book",
        position: new Point(2, 4),
        range: new Range([2, 0], [4, 0]),
      },
    ]);

    let [flat, tree] = await Promise.all([flatPromise, treePromise]);
    assert.equal(calls, 1);
    assert.deepEqual(
      flat.map((symbol) => symbol.name),
      ["Outer", "inner"],
    );
    assert.deepEqual(
      tree.map((symbol) => symbol.name),
      ["Outer"],
    );
    assert.deepEqual(
      tree[0].children.map((symbol) => symbol.name),
      ["inner"],
    );
    assert.equal(tree[0].tag, "class");
    assert.equal(tree[0].children[0].icon, "book");
    assert.equal(registry.peekFileSymbolTree(editor), tree);
  });

  it("builds and memoizes the tree only when a tree consumer asks for it", async (t) => {
    registry.addDocumentProviders(makeProvider());
    t.mock.method(registry, "buildFileSymbolTree");

    await registry.getFileSymbols(editor);
    assert.equal(registry.buildFileSymbolTree.mock.callCount(), 0);

    let first = await registry.getFileSymbolTree(editor);
    let second = registry.peekFileSymbolTree(editor);
    assert.equal(registry.buildFileSymbolTree.mock.callCount(), 1);
    assert.equal(second, first);
  });

  it("tracks shared symbol coordinates before edit-driven cursor events without changing provider results", async (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("class Outer {\n  first() { return 1; }\n  second() {}\n}\n");
    const firstEnd = editor.lineTextForBufferRow(1).length;
    const supplied = [
      Object.freeze({
        name: "Outer",
        position: new Point(0, 6).freeze(),
        range: new Range([0, 0], [3, 1]).freeze(),
      }),
      Object.freeze({
        name: "first",
        position: new Point(1, 2).freeze(),
        range: new Range([1, 2], [1, firstEnd]).freeze(),
      }),
      Object.freeze({
        name: "second",
        position: new Point(2, 2).freeze(),
        range: new Range([2, 2], [2, 13]).freeze(),
      }),
    ];
    const provider = makeProvider({ getDocumentSymbols: () => supplied });
    t.mock.method(provider, "getDocumentSymbols");
    registry.addDocumentProviders(provider);
    const flat = await registry.getFileSymbols(editor);
    const tree = await registry.getFileSymbolTree(editor);
    const first = tree[0].children[0];
    const observed = [];
    editor.setCursorBufferPosition([1, firstEnd - 1]);
    const subscription = editor.onDidChangeCursorPosition(({ textChanged, newBufferPosition }) => {
      if (textChanged) observed.push(first.range.containsPoint(newBufferPosition));
    });
    try {
      for (const character of "   added text") editor.insertText(character);
      assert.ok(observed.length > 1);
      assert.equal(observed.every(Boolean), true);
      assert.equal(first.range.end.isEqual([1, firstEnd + 13]), true);
      assert.equal(flat[1].range, first.range);
      assert.equal(flat[1].position, first.position);
      assert.equal(supplied[1].range.end.isEqual([1, firstEnd]), true);
      assert.equal(supplied[1].position.isEqual([1, 2]), true);
      assert.equal(registry.peekFileSymbolTree(editor), null);
      assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
    } finally {
      subscription.dispose();
    }
  });

  it("preserves cached symbol coordinates when text is replaced by identical text", async (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("Outer\n  inner text\n  following\nEnd\n");
    const provider = makeProvider({
      getDocumentSymbols: () => [
        { name: "Outer", range: new Range([0, 0], [3, 3]) },
        { name: "inner", position: [1, 2], range: new Range([1, 2], [1, 12]) },
      ],
    });
    t.mock.method(provider, "getDocumentSymbols");
    registry.addDocumentProviders(provider);
    const flat = await registry.getFileSymbols(editor);
    const tree = await registry.getFileSymbolTree(editor);
    const inner = tree[0].children[0];
    const applied = t.mock.fn();
    const consolidated = t.mock.fn();
    const subscriptions = [buffer.onDidApplyChanges(applied), buffer.onDidChangeText(consolidated)];
    try {
      editor.setText(editor.getText());
      editor.setTextInBufferRange(
        [
          [1, 2],
          [1, 12],
        ],
        "inner text",
      );
      assert.equal(applied.mock.callCount(), 2);
      for (const [{ changes }] of applied.mock.calls.map((call) => call.arguments)) {
        assert.equal(changes.length, 1);
        assert.equal(changes[0].oldText, changes[0].newText);
      }
      assert.equal(consolidated.mock.callCount(), 2);
      assert.equal(inner.position.isEqual([1, 2]), true);
      assert.equal(
        inner.range.isEqual([
          [1, 2],
          [1, 12],
        ]),
        true,
      );
      assert.equal(flat[0].position.isEqual([0, 0]), true);
      assert.equal(
        flat[0].range.isEqual([
          [0, 0],
          [3, 3],
        ]),
        true,
      );
      assert.equal(registry.peekFileSymbols(editor), null);
      assert.equal(registry.peekFileSymbolTree(editor), null);
      assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
    } finally {
      subscriptions.forEach((subscription) => subscription.dispose());
    }
  });

  it("tracks retained trees through multiline transaction edits, undo, and redo while refreshing", async (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("Outer\n  inner text\n  following\nEnd\n");
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () => [
          { name: "Outer", range: new Range([0, 0], [3, 3]) },
          { name: "inner", position: [1, 2], range: new Range([1, 2], [1, 12]) },
          { name: "following", position: [2, 2], range: new Range([2, 2], [2, 11]) },
        ],
      }),
    );
    const tree = await registry.getFileSymbolTree(editor);
    const inner = tree[0].children[0];
    const following = tree[0].children[1];
    // Consumers keep this tree while an idle refresh replaces its contents.
    registry.invalidateEditor(editor);
    editor.transact(() => {
      editor.setTextInBufferRange(
        [
          [1, 7],
          [1, 7],
        ],
        "\nnew ",
      );
      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "prefix\n",
      );
    });
    assert.equal(inner.position.isEqual([2, 2]), true);
    assert.equal(
      inner.range.isEqual([
        [2, 2],
        [3, 9],
      ]),
      true,
    );
    assert.equal(following.position.isEqual([4, 2]), true);
    assert.equal(
      following.range.isEqual([
        [4, 2],
        [4, 11],
      ]),
      true,
    );
    editor.undo();
    assert.equal(inner.position.isEqual([1, 2]), true);
    assert.equal(
      inner.range.isEqual([
        [1, 2],
        [1, 12],
      ]),
      true,
    );
    assert.equal(following.position.isEqual([2, 2]), true);
    editor.redo();
    assert.equal(
      inner.range.isEqual([
        [2, 2],
        [3, 9],
      ]),
      true,
    );
    assert.equal(following.position.isEqual([4, 2]), true);
  });

  it("moves point-only symbols once and releases retired generations", async (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
    editor.setText("before\npoint\nafter\n");
    const providerPoint = new Point(1, 0).freeze();
    registry.addDocumentProviders(
      makeProvider({ getDocumentSymbols: () => [{ name: "point", position: providerPoint }] }),
    );
    const first = await registry.getFileSymbols(editor);
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "\n",
    );
    assert.equal(first[0].position.isEqual([2, 0]), true);
    assert.equal(
      first[0].range.isEqual([
        [2, 0],
        [2, 0],
      ]),
      true,
    );
    assert.equal(providerPoint.isEqual([1, 0]), true);

    registry.invalidateEditor(editor);
    const replacement = await registry.getFileSymbols(editor);
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "\n",
    );
    assert.equal(first[0].position.isEqual([2, 0]), true);
    assert.equal(replacement[0].position.isEqual([2, 0]), true);
    registry.destroy();
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "\n",
    );
    assert.equal(replacement[0].position.isEqual([2, 0]), true);
  });

  it("assembles ordinary lexical hierarchies in linear containment work", async (t) => {
    const count = 1000;
    const symbols = [];
    for (let index = 0; index < count; index++) {
      symbols.push({
        name: `scope-${index}`,
        position: new Point(index, 0),
        range: new Range([index, 0], [count * 2 - index, 0]),
      });
    }
    t.mock.method(Range.prototype, "containsRange");

    let tree = await registry.buildFileSymbolTree(symbols);

    assert.equal(tree.length, 1);
    assert.ok(Range.prototype.containsRange.mock.callCount() < count * 2);
  });

  it("assembles point-only symbols by context and caches empty results", async (t) => {
    let provider = makeProvider({
      getDocumentSymbols: () => [
        { name: "Outer", position: [0, 0] },
        { name: "inner", context: "Outer", position: [2, 0] },
      ],
    });
    registry.addDocumentProviders(provider);

    let tree = await registry.getFileSymbolTree(editor);
    assert.equal(tree[0].children[0].name, "inner");
    assert.equal(tree[0].range.isEmpty(), true);

    registry.invalidateEditor(editor);
    provider.getDocumentSymbols = t.mock.fn(
      ((value) => () => {
        return value;
      })([]),
    );
    assert.deepEqual(await registry.getFileSymbols(editor), []);
    assert.deepEqual(await registry.getFileSymbolTree(editor), []);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
  });

  it("uses the latest matching name or short name for context", async () => {
    let tree = await registry.buildFileSymbolTree([
      {
        name: "Old",
        shortName: "Scope",
        position: new Point(0, 0),
        range: new Range([0, 0], [0, 0]),
      },
      {
        name: "Scope",
        position: new Point(1, 0),
        range: new Range([1, 0], [1, 0]),
      },
      {
        name: "child",
        context: "Scope",
        position: new Point(2, 0),
        range: new Range([2, 0], [2, 0]),
      },
    ]);

    assert.deepEqual(tree[0].children, []);
    assert.deepEqual(
      tree[1].children.map((symbol) => symbol.name),
      ["child"],
    );
  });

  it("preserves equal-range and non-monotonic-range parent semantics", async (t) => {
    let equalTree = await registry.buildFileSymbolTree([
      { name: "first", position: new Point(0, 0), range: new Range([0, 0], [10, 0]) },
      { name: "second", position: new Point(0, 0), range: new Range([0, 0], [10, 0]) },
      { name: "child", position: new Point(1, 0), range: new Range([1, 0], [2, 0]) },
    ]);
    assert.deepEqual(
      equalTree[0].children.map((symbol) => symbol.name),
      ["child"],
    );
    assert.deepEqual(equalTree[1].children, []);

    t.mock.method(registry, "buildFileSymbolTreeByScan");
    let irregularTree = await registry.buildFileSymbolTree([
      { name: "narrow", position: new Point(0, 0), range: new Range([5, 0], [20, 0]) },
      { name: "wide", position: new Point(1, 0), range: new Range([0, 0], [30, 0]) },
      { name: "child", position: new Point(2, 0), range: new Range([6, 0], [7, 0]) },
    ]);
    assert.equal(registry.buildFileSymbolTreeByScan.mock.callCount(), 1);
    assert.deepEqual(
      irregularTree[0].children.map((symbol) => symbol.name),
      ["child"],
    );
  });

  it("skips completed sibling ranges even after a provider reports an out-of-order start", async (t) => {
    const count = 2048;
    const entry = (name, start, end) => ({
      name,
      position: new Point(start, 0),
      range: new Range([start, 0], [end, 0]),
    });
    const symbols = [
      entry("scope", 0, count + 5),
      entry("later", 3, 4),
      entry("earlier", 1, 2),
      ...Array.from({ length: count }, (_, row) => entry(String(row), row + 4, row + 5)),
      { ...entry("point", count + 6, count + 6), context: "earlier" },
    ];
    const checks = t.mock.method(Range.prototype, "containsRange");
    const [scope] = await registry.buildFileSymbolTree(symbols);
    assert.equal(scope.children.length, count + 2);
    assert.equal(scope.children[1].children[0].name, "point");
    assert.ok(checks.mock.callCount() < count * 3);
  });

  it("keeps peek passive while a large hierarchy is being prepared", async (t) => {
    const supplied = Array.from({ length: 10000 }, (_, row) => ({
      name: `symbol-${row}`,
      position: [row, 0],
    }));
    registry.addDocumentProviders(makeProvider({ getDocumentSymbols: () => supplied }));
    await registry.getFileSymbols(editor);
    t.mock.method(registry, "buildFileSymbolTree");
    assert.equal(registry.peekFileSymbolTree(editor), null);
    assert.equal(registry.buildFileSymbolTree.mock.callCount(), 0);
    const first = registry.getFileSymbolTree(editor);
    const second = registry.getFileSymbolTree(editor);
    await Promise.resolve();
    assert.equal(registry.peekFileSymbolTree(editor), null);
    const [tree, shared] = await Promise.all([first, second]);
    assert.equal(tree.length, supplied.length);
    assert.equal(shared, tree);
    assert.equal(registry.peekFileSymbolTree(editor), tree);
    assert.equal(registry.buildFileSymbolTree.mock.callCount(), 1);
  });

  it("discards document normalization interrupted by a new edit", async (t) => {
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 10000 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    const normalize = registry.normalizeSymbol;
    let scheduled = false;
    t.mock.method(registry, "normalizeSymbol", function (...args) {
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => editor.insertText(" "));
      }
      return normalize.apply(this, args);
    });
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.ok(registry.normalizeSymbol.mock.callCount() < 10000);
  });

  it("does not publish coordinates prepared for a revision invalidated during indexing", async (t) => {
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 512 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    const track = require("../../lib/track-symbol-coordinates");
    const prepare = track.prepare;
    t.mock.method(track, "prepare", function* (symbols) {
      const iterator = prepare(symbols);
      try {
        yield iterator.next().value;
        editor.insertText(" ");
        return yield* iterator;
      } finally {
        iterator.return();
      }
    });
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.equal(registry.trackedBundles.has(editor), false);
  });

  it("discards an interrupted hierarchy without publishing a partial tree", async (t) => {
    t.mock.method(editor.getBuffer(), "debouncedEmitDidStopChangingEvent", () => {});
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 10000 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    await registry.getFileSymbols(editor);
    const build = registry.buildFileSymbolTree;
    t.mock.method(registry, "buildFileSymbolTree", (symbols, options) =>
      build.call(registry, symbols, {
        ...options,
        yieldTask: async () => editor.insertText(" "),
      }),
    );
    assert.equal(await registry.getFileSymbolTree(editor), null);
    assert.equal(registry.peekFileSymbols(editor), null);
    assert.equal(registry.peekFileSymbolTree(editor), null);
    assert.equal(registry.trackedBundles.get(editor).tree, null);
  });

  it("rebuilds an unchanged source hierarchy after switching away during preparation", async (t) => {
    registry.addDocumentProviders(
      makeProvider({
        packageName: "source-a",
        getDocumentSymbols: () =>
          Array.from({ length: 10000 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
      makeProvider({ packageName: "source-b" }),
    );
    await registry.setDocumentSource(editor, "source-a");
    const flat = await registry.getFileSymbols(editor);
    const build = registry.buildFileSymbolTree;
    t.mock.method(registry, "buildFileSymbolTree", (symbols, options) =>
      build.call(registry, symbols, {
        ...options,
        yieldTask: () => registry.setDocumentSource(editor, "source-b"),
      }),
    );
    assert.equal(await registry.getFileSymbolTree(editor), null);
    registry.buildFileSymbolTree.mock.mockImplementation(build);
    await registry.setDocumentSource(editor, "source-a");
    assert.equal(await registry.getFileSymbols(editor), flat);
    assert.equal((await registry.getFileSymbolTree(editor)).length, flat.length);
    assert.equal(registry.buildFileSymbolTree.mock.callCount(), 2);
  });

  it("aborts the in-flight run on invalidation and resolves it null", async () => {
    let provider = makeProvider({
      getDocumentSymbols(_editor, request) {
        return new Promise((resolve) => {
          request.signal.addEventListener("abort", () => resolve(null), { once: true });
        });
      },
    });
    registry.addDocumentProviders(provider);

    let events = [];
    registry.onDidInvalidateFileSymbols((bundle) => events.push(bundle));

    let promise = registry.getFileSymbols(editor);
    assert.equal(registry.inflight.has(editor), true);
    registry.invalidateEditor(editor);

    assert.equal(await promise, null);
    assert.equal(events.length, 1);
    assert.equal(events[0].editor, editor);
    assert.equal(events[0].provider, null);
  });

  for (const outcome of ["rejects a stale projection", "returns stale symbols"]) {
    it(`aborts on the first text edit when a provider ${outcome}`, async (t) => {
      const buffer = editor.getBuffer();
      // Drive the idle event explicitly so the response settles while the
      // buffer is still changing, regardless of the test machine's speed.
      t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
      t.mock.method(console, "error", () => {});
      let providerSignal, resolveSymbols, rejectSymbols;
      const provider = makeProvider({
        getDocumentSymbols(_editor, { signal }) {
          providerSignal = signal;
          return new Promise((resolve, reject) => {
            resolveSymbols = resolve;
            rejectSymbols = reject;
          });
        },
      });
      registry.addDocumentProviders(provider);
      const events = [];
      registry.onDidInvalidateFileSymbols((bundle) => events.push(bundle));

      const pending = registry.getFileSymbols(editor);
      await conditionPromise(() => resolveSymbols);
      buffer.append("updated");

      assert.equal(providerSignal.aborted, true);
      assert.deepEqual(events, []);
      if (outcome === "rejects a stale projection") {
        rejectSymbols(Object.assign(new Error("projection changed"), { code: "PROJECTION_STALE" }));
      } else {
        resolveSymbols([{ name: "stale", position: new Point(0, 0) }]);
      }
      assert.equal(await pending, null);
      assert.equal(registry.peekFileSymbols(editor), null);
      assert.equal(registry.inflight.has(editor), false);
      assert.equal(console.error.mock.callCount(), 0);
      assert.deepEqual(events, []);

      buffer.emitDidStopChangingEvent();
      assert.deepEqual(events, [{ editor, provider: null }]);
      t.mock.method(provider, "getDocumentSymbols", (currentEditor) => [
        { name: currentEditor.getText(), position: new Point(0, 0) },
      ]);
      const current = await registry.getFileSymbols(editor);
      assert.deepEqual(
        current.map(({ name }) => name),
        ["updated"],
      );
      assert.equal(registry.peekFileSymbols(editor), current);
      assert.equal(await registry.getFileSymbols(editor), current);
      assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
    });
  }

  it("cancels pending provider selection on a text edit before requesting symbols", async (t) => {
    const buffer = editor.getBuffer();
    t.mock.method(buffer, "debouncedEmitDidStopChangingEvent", () => {});
    let resolveCapability;
    const provider = makeProvider({
      score: () => new Promise((resolve) => (resolveCapability = resolve)),
    });
    t.mock.method(provider, "getDocumentSymbols");
    registry.addDocumentProviders(provider);

    const pending = registry.getFileSymbols(editor);
    await conditionPromise(() => resolveCapability);
    buffer.append("updated");
    resolveCapability(true);

    assert.equal(await pending, null);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 0);
    assert.equal(registry.peekFileSymbols(editor), null);

    buffer.emitDidStopChangingEvent();
    t.mock.method(provider, "score", () => true);
    const current = await registry.getFileSymbols(editor);
    assert.deepEqual(
      current.map(({ name }) => name),
      ["one"],
    );
    assert.equal(registry.peekFileSymbols(editor), current);
    assert.equal(provider.getDocumentSymbols.mock.callCount(), 1);
  });

  it("invalidates on save through the editor wiring", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    assert.notEqual(registry.peekFileSymbols(editor), null);

    let events = [];
    registry.onDidInvalidateFileSymbols((bundle) => events.push(bundle));
    await editor.saveAs(path.join(temp.mkdirSync("symbol-registry-"), "sample.txt"));

    assert.equal(registry.peekFileSymbols(editor), null);
    assert.ok(events.length > 0);
    assert.equal(
      events.every((bundle) => bundle.editor === editor),
      true,
    );
  });

  it("replaces a removed chosen provider with the next contender", async () => {
    let first = makeProvider({
      packageName: "first",
      name: "First",
      score: () => 1,
      getDocumentSymbols: () => [{ name: "first", position: new Point(0, 0) }],
    });
    let second = makeProvider({
      packageName: "second",
      name: "Second",
      score: () => 0.5,
      getDocumentSymbols: () => [{ name: "second", position: new Point(0, 0) }],
    });
    registry.addDocumentProviders(first, second);
    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map((symbol) => symbol.name),
      ["first"],
    );

    registry.removeDocumentProviders(first);

    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map((symbol) => symbol.name),
      ["second"],
    );
  });

  it("replaces the cached chosen when a stronger contender arrives", async () => {
    let first = makeProvider({
      packageName: "first",
      name: "First",
      score: () => 0.5,
      getDocumentSymbols: () => [{ name: "first", position: new Point(0, 0) }],
    });
    registry.addDocumentProviders(first);
    await registry.getFileSymbols(editor);

    let second = makeProvider({
      packageName: "second",
      name: "Second",
      score: () => 1,
      getDocumentSymbols: () => [{ name: "second", position: new Point(0, 0) }],
    });
    registry.addDocumentProviders(second);

    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map((symbol) => symbol.name),
      ["second"],
    );
  });

  it("reselects the chosen winner after its own invalidation", async () => {
    let emitter = new Emitter();
    let firstScore = 1;
    let first = makeProvider({
      packageName: "first",
      name: "First",
      score: () => firstScore,
      onDidInvalidateDocumentSymbols: (callback) => emitter.on("clear", callback),
      getDocumentSymbols: () => [{ name: "first", position: new Point(0, 0) }],
    });
    let second = makeProvider({
      packageName: "second",
      name: "Second",
      score: () => 0.5,
      getDocumentSymbols: () => [{ name: "second", position: new Point(0, 0) }],
    });
    registry.addDocumentProviders(first, second);
    await registry.getFileSymbols(editor);

    firstScore = 0;
    emitter.emit("clear", { editor });

    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map((symbol) => symbol.name),
      ["second"],
    );
  });

  it("does not cache a provider failure as an empty file", async (t) => {
    let fail = true;
    const provider = makeProvider({
      getDocumentSymbols() {
        if (fail) throw new Error("server document is not ready");
        return [{ name: "recovered", position: new Point(2, 0) }];
      },
    });
    registry.addDocumentProviders(provider);
    t.mock.method(console, "error", () => {});

    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(registry.peekFileSymbols(editor), null);
    fail = false;
    assert.deepEqual(
      (await registry.getFileSymbols(editor)).map(({ name }) => name),
      ["recovered"],
    );
  });

  it("derives a position for range-only symbols and sorts file results", async () => {
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () => [
          { name: "later", range: new Range([5, 0], [5, 4]) },
          { name: "earlier", position: new Point(1, 0) },
        ],
      }),
    );

    let symbols = await registry.getFileSymbols(editor);
    assert.deepEqual(
      symbols.map((s) => s.name),
      ["earlier", "later"],
    );
    assert.equal(symbols[1].position.isEqual(new Point(5, 0)), true);
    assert.equal(symbols[0].providerId, "symbol-provider-stub");
  });

  it("accepts Point/Range-compatible spellings and normalizes to instances", async (t) => {
    let warnings = t.mock.method(console, "warn", () => {});
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () => [
          // The spellings a provider that does not share this window's
          // `Point` class sends — ide's contract uses arrays.
          { name: "array", position: [2, 4] },
          { name: "object", position: { row: 1, column: 0 } },
          {
            name: "array-range",
            range: [
              [3, 0],
              [3, 5],
            ],
          },
          // Still rejected: no name, no location, garbage location.
          { position: [0, 0] },
          { name: "nowhere" },
          { name: "garbage", position: { line: 5 } },
        ],
      }),
    );

    let symbols = await registry.getFileSymbols(editor);
    assert.deepEqual(
      symbols.map((s) => s.name),
      ["object", "array", "array-range"],
    );
    for (let symbol of symbols) assert.equal(symbol.position instanceof Point, true);
    for (let symbol of symbols) assert.equal(symbol.range instanceof Range, true);
    assert.equal(symbols[1].position.isEqual(new Point(2, 4)), true);
    assert.equal(symbols[2].range instanceof Range, true);
    assert.equal(symbols[2].position.isEqual(new Point(3, 0)), true);
    assert.equal(warnings.mock.callCount(), 3);
  });

  it("drops editor state and listeners when the editor is destroyed", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    assert.equal(registry.editorSubscriptions.has(editor), true);
    assert.equal(registry.cache.has(editor), true);

    editor.destroy();

    assert.equal(registry.editorSubscriptions.has(editor), false);
    assert.equal(registry.cache.has(editor), false);
    assert.equal(registry.stale.has(editor), false);
    assert.equal(registry.inflight.has(editor), false);
    registry.getDocumentSourceState(editor);
    assert.equal(registry.editorSourceKeys.has(editor), false);
  });

  it("stops listening to a removed provider's cache-clear events", async () => {
    let emitter = new Emitter();
    let provider = makeProvider({
      onDidInvalidateDocumentSymbols: (callback) => emitter.on("clear", callback),
    });
    registry.addDocumentProviders(provider);
    registry.removeDocumentProviders(provider);

    let events = [];
    registry.onDidInvalidateFileSymbols((bundle) => events.push(bundle));
    emitter.emit("clear", { editor });
    assert.ok(events.length === 0);
  });

  it("is inert after destroy", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    registry.destroy();
    assert.ok(registry.editorSubscriptions.size === 0);
    assert.ok(registry.cache.size === 0);
    assert.ok(registry.stale.size === 0);
    assert.ok(registry.inflight.size === 0);
    assert.equal(await registry.getFileSymbols(editor), null);
    assert.equal(await registry.searchWorkspace("que"), null);
    assert.equal(await registry.findDefinitions(editor), null);
  });
});

describe("symbol provider broker selection", () => {
  const editor = { getGrammar: () => ({ scopeName: "text.plain" }) };

  it("keeps provider outcomes aligned when registration changes mid-selection", async () => {
    const broker = new ProviderBroker();
    let answer;
    const first = makeProvider({
      packageName: "first",
      score: () => new Promise((resolve) => (answer = resolve)),
    });
    const second = makeProvider({ packageName: "second" });
    broker.add("document", first);

    const selection = broker.documentSources(editor);
    await conditionPromise(() => answer);
    broker.add("document", second);
    answer(true);

    assert.deepEqual(
      (await selection).map((source) => source.provider),
      [first],
    );
    broker.destroy();
  });

  it("contains a synchronous score failure", async () => {
    const broker = new ProviderBroker();
    const broken = makeProvider({
      packageName: "broken",
      score() {
        throw new Error("broken provider");
      },
    });
    broker.add("document", broken);
    assert.deepEqual(await broker.documentSources(editor), []);
    broker.destroy();
  });

  it("releases provider subscriptions and references on destroy", () => {
    const broker = new ProviderBroker();
    let emitter = new Emitter();
    let provider = makeProvider({
      onDidInvalidateDocumentSymbols: (callback) => emitter.on("clear", callback),
    });
    broker.add("document", provider);

    broker.destroy();

    assert.ok(broker.subscriptions.document.size === 0);
    assert.deepEqual(broker.providers.document, []);
  });
});

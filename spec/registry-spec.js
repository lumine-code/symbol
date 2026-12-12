const path = require("path");
const { Emitter, Point, Range } = require("lumine");
const temp = require("@lumine-code/fs-temp");

const ProviderBroker = require("../lib/provider-broker");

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
    // The runner freezes timers by default; the registry's timeout budgets
    // and `conditionPromise` polling both need them live.
    jasmine.unspy(Date, "now");
    jasmine.unspy(global, "setTimeout");

    lumine.config.set("symbol.providerTimeout", 1000);
    const storage = (await lumine.packages.activatePackage("symbol")).mainModule.workspaceState;
    await storage.update("documentSources", undefined);
    // Lifecycle specs can unload the package before this suite. Keep this
    // isolated registry and any spied helpers in the same module generation.
    const Registry = require("../lib/registry");
    registry = new Registry(storage);
    editor = await lumine.workspace.open();
  });

  afterEach(() => {
    registry.destroy();
  });

  it("does not request sources or definitions for None and resumes after grammar selection", async () => {
    const grammar = editor.getGrammar();
    const provider = makeProvider();
    spyOn(provider, "getDocumentSymbolSources").and.callThrough();
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    const definitions = {
      name: "Definitions",
      packageName: "null-grammar-definitions-spec",
      canProvideDefinitions: jasmine.createSpy("capability").and.returnValue(1),
      getDefinitions: jasmine.createSpy("definitions").and.returnValue([]),
    };
    registry.addDocumentProviders(provider);
    registry.addDefinitionProviders(definitions);
    await registry.getFileSymbols(editor);
    expect(registry.peekFileSymbols(editor).length).toBe(1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    provider.getDocumentSymbolSources.calls.reset();
    provider.getDocumentSymbols.calls.reset();
    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(await registry.findDefinitions(editor)).toBeNull();
    expect(registry.peekFileSymbols(editor)).toBeNull();
    expect(provider.getDocumentSymbolSources).not.toHaveBeenCalled();
    expect(provider.getDocumentSymbols).not.toHaveBeenCalled();
    expect(definitions.canProvideDefinitions).not.toHaveBeenCalled();
    editor.setGrammar(grammar);
    expect((await registry.getFileSymbols(editor)).length).toBe(1);
    expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
  });

  it("does not invoke later source probes after a synchronous switch to None", async () => {
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbolSources() {
          editor.setGrammar(lumine.grammars.nullGrammar);
          return [];
        },
      }),
    );
    const probe = jasmine.createSpy("later source probe").and.returnValue([]);
    registry.addDocumentProviders(makeProvider({ getDocumentSymbolSources: probe }));
    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it("does not invoke later definition probes after a synchronous switch to None", async () => {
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
    const probe = jasmine.createSpy("later definition probe").and.returnValue(1);
    registry.addDefinitionProviders({
      name: "second",
      packageName: "second",
      getDefinitions() {
        return [];
      },
      canProvideDefinitions: probe,
    });
    const onStatus = jasmine.createSpy("definition status");
    expect(await registry.findDefinitions(editor, { onStatus })).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("cancels public source discovery across None without reviving its old probe", async () => {
    const grammar = editor.getGrammar();
    let release, oldSignal;
    const probe = jasmine.createSpy("sources").and.callFake((_editor, { signal }) => {
      oldSignal = signal;
      return new Promise((resolve) => (release = resolve));
    });
    registry.addDocumentProviders(makeProvider({ getDocumentSymbolSources: probe }));
    const pending = registry.listDocumentSources(editor);
    await Promise.resolve();
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    expect(oldSignal.aborted).toBeTrue();
    probe.and.returnValue([]);
    expect(await registry.listDocumentSources(editor)).toEqual([]);
    release([]);
    expect(await pending).toEqual([]);
  });

  it("does not discard a revision fetched before the stop-changing debounce", async () => {
    const provider = makeProvider();
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    registry.addDocumentProviders(provider);
    await registry.getFileSymbols(editor);
    editor.insertText("x");
    const fresh = await registry.getFileSymbols(editor);
    const updated = jasmine.createSpy("updated");
    const subscription = registry.onDidInvalidateFileSymbols(updated);
    editor.getBuffer().emitDidStopChangingEvent();
    expect(updated).toHaveBeenCalled();
    subscription.dispose();
    expect(await registry.getFileSymbols(editor)).toBe(fresh);
    expect(provider.getDocumentSymbols.calls.count()).toBe(2);
    registry.invalidateEditor(editor);
    await registry.getFileSymbols(editor);
    expect(provider.getDocumentSymbols.calls.count()).toBe(3);
  });

  it("joins a current in-flight request across the stop-changing debounce", async () => {
    let resolve;
    const provider = makeProvider({
      getDocumentSymbols: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    registry.addDocumentProviders(provider);
    editor.insertText("x");
    const pending = registry.getFileSymbols(editor);
    await conditionPromise(() => resolve);
    const signal = registry.inflight.get(editor).controller.signal;
    editor.getBuffer().emitDidStopChangingEvent();
    expect(signal.aborted).toBeFalse();
    const second = registry.getFileSymbols(editor);
    resolve([{ name: "current", position: [0, 0] }]);
    expect(await second).toBe(await pending);
    expect(provider.getDocumentSymbols.calls.count()).toBe(1);
  });

  it("keeps one buffer observer and independent symbol results across split closure and reuse", async () => {
    const buffer = editor.getBuffer();
    const split = lumine.workspace.buildTextEditor({ buffer });
    registry.forgetEditor(editor);
    registry.forgetEditor(split);
    const observe = spyOn(buffer, "onDidApplyChanges").and.callThrough();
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
      expect(observe).toHaveBeenCalledTimes(1);
      expect(first.map(({ name }) => name)).toEqual(["one"]);
      expect(second.map(({ name }) => name)).toEqual(["split"]);

      editor.destroy();
      split.insertText("x");
      expect(second[0].position).toEqual(new Point(0, 1));
      expect((await registry.getFileSymbols(split)).map(({ name }) => name)).toEqual(["split"]);
      expect(observe).toHaveBeenCalledTimes(1);

      registry.forgetEditor(split);
      expect(registry.bufferSubscriptions.has(buffer)).toBeFalse();
      expect((await registry.getFileSymbols(split)).map(({ name }) => name)).toEqual(["split"]);
      expect(observe).toHaveBeenCalledTimes(2);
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
        expect((await registry.getFileSymbols(split))[0].name).toBe("old");
        const obsolete = registry.getFileSymbols(editor);
        await started.promise;
        if (reason === "edit") editor.setText("new");
        else registry.removeDocumentProviders(provider);
        const replacement = await restarted.promise;
        expect(await obsolete).toBeNull();
        if (reason === "edit") expect(replacement?.map(({ name }) => name)).toEqual(["new"]);
        else expect(replacement).toBeNull();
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
      expect(await registry.getFileSymbols(editor)).toBeNull();
      expect(registry.peekFileSymbols(editor)).toBeNull();
    } finally {
      subscription.dispose();
    }
  });

  it("shares one in-flight run and caches the completed result", async () => {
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
    expect(calls).toBe(1);
    expect(a.length).toBe(1);
    expect(b).toBe(a);

    // The completed run is cached even though nobody is waiting any more.
    expect(registry.peekFileSymbols(editor)).toBe(a);
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    expect(await registry.getFileSymbols(editor)).toBe(a);
    expect(provider.getDocumentSymbols).not.toHaveBeenCalled();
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
    expect(calls).toBe(1);
    expect(flat.map((symbol) => symbol.name)).toEqual(["Outer", "inner"]);
    expect(tree.map((symbol) => symbol.name)).toEqual(["Outer"]);
    expect(tree[0].children.map((symbol) => symbol.name)).toEqual(["inner"]);
    expect(tree[0].tag).toBe("class");
    expect(tree[0].children[0].icon).toBe("book");
    expect(registry.peekFileSymbolTree(editor)).toBe(tree);
  });

  it("builds and memoizes the tree only when a tree consumer asks for it", async () => {
    registry.addDocumentProviders(makeProvider());
    spyOn(registry, "buildFileSymbolTree").and.callThrough();

    await registry.getFileSymbols(editor);
    expect(registry.buildFileSymbolTree).not.toHaveBeenCalled();

    let first = await registry.getFileSymbolTree(editor);
    let second = registry.peekFileSymbolTree(editor);
    expect(registry.buildFileSymbolTree).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it("tracks shared symbol coordinates before edit-driven cursor events without changing provider results", async () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "debouncedEmitDidStopChangingEvent");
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
    spyOn(provider, "getDocumentSymbols").and.callThrough();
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
      expect(observed.length).toBeGreaterThan(1);
      expect(observed.every(Boolean)).toBe(true);
      expect(first.range.end.isEqual([1, firstEnd + 13])).toBe(true);
      expect(flat[1].range).toBe(first.range);
      expect(flat[1].position).toBe(first.position);
      expect(supplied[1].range.end.isEqual([1, firstEnd])).toBe(true);
      expect(supplied[1].position.isEqual([1, 2])).toBe(true);
      expect(registry.peekFileSymbolTree(editor)).toBeNull();
      expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
    } finally {
      subscription.dispose();
    }
  });

  it("preserves cached symbol coordinates when text is replaced by identical text", async () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "debouncedEmitDidStopChangingEvent");
    editor.setText("Outer\n  inner text\n  following\nEnd\n");
    const provider = makeProvider({
      getDocumentSymbols: () => [
        { name: "Outer", range: new Range([0, 0], [3, 3]) },
        { name: "inner", position: [1, 2], range: new Range([1, 2], [1, 12]) },
      ],
    });
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    registry.addDocumentProviders(provider);
    const flat = await registry.getFileSymbols(editor);
    const tree = await registry.getFileSymbolTree(editor);
    const inner = tree[0].children[0];
    const applied = jasmine.createSpy("applied changes");
    const consolidated = jasmine.createSpy("consolidated changes");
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
      expect(applied).toHaveBeenCalledTimes(2);
      for (const [{ changes }] of applied.calls.allArgs()) {
        expect(changes.length).toBe(1);
        expect(changes[0].oldText).toBe(changes[0].newText);
      }
      expect(consolidated).toHaveBeenCalledTimes(2);
      expect(inner.position.isEqual([1, 2])).toBe(true);
      expect(
        inner.range.isEqual([
          [1, 2],
          [1, 12],
        ]),
      ).toBe(true);
      expect(flat[0].position.isEqual([0, 0])).toBe(true);
      expect(
        flat[0].range.isEqual([
          [0, 0],
          [3, 3],
        ]),
      ).toBe(true);
      expect(registry.peekFileSymbols(editor)).toBeNull();
      expect(registry.peekFileSymbolTree(editor)).toBeNull();
      expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
    } finally {
      subscriptions.forEach((subscription) => subscription.dispose());
    }
  });

  it("tracks retained trees through multiline transaction edits, undo, and redo while refreshing", async () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "debouncedEmitDidStopChangingEvent");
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
    expect(inner.position.isEqual([2, 2])).toBe(true);
    expect(
      inner.range.isEqual([
        [2, 2],
        [3, 9],
      ]),
    ).toBe(true);
    expect(following.position.isEqual([4, 2])).toBe(true);
    expect(
      following.range.isEqual([
        [4, 2],
        [4, 11],
      ]),
    ).toBe(true);
    editor.undo();
    expect(inner.position.isEqual([1, 2])).toBe(true);
    expect(
      inner.range.isEqual([
        [1, 2],
        [1, 12],
      ]),
    ).toBe(true);
    expect(following.position.isEqual([2, 2])).toBe(true);
    editor.redo();
    expect(
      inner.range.isEqual([
        [2, 2],
        [3, 9],
      ]),
    ).toBe(true);
    expect(following.position.isEqual([4, 2])).toBe(true);
  });

  it("moves point-only symbols once and releases retired generations", async () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "debouncedEmitDidStopChangingEvent");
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
    expect(first[0].position.isEqual([2, 0])).toBe(true);
    expect(
      first[0].range.isEqual([
        [2, 0],
        [2, 0],
      ]),
    ).toBe(true);
    expect(providerPoint.isEqual([1, 0])).toBe(true);

    registry.invalidateEditor(editor);
    const replacement = await registry.getFileSymbols(editor);
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "\n",
    );
    expect(first[0].position.isEqual([2, 0])).toBe(true);
    expect(replacement[0].position.isEqual([2, 0])).toBe(true);
    registry.destroy();
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "\n",
    );
    expect(replacement[0].position.isEqual([2, 0])).toBe(true);
  });

  it("assembles ordinary lexical hierarchies in linear containment work", async () => {
    const count = 1000;
    const symbols = [];
    for (let index = 0; index < count; index++) {
      symbols.push({
        name: `scope-${index}`,
        position: new Point(index, 0),
        range: new Range([index, 0], [count * 2 - index, 0]),
      });
    }
    spyOn(Range.prototype, "containsRange").and.callThrough();

    let tree = await registry.buildFileSymbolTree(symbols);

    expect(tree.length).toBe(1);
    expect(Range.prototype.containsRange.calls.count()).toBeLessThan(count * 2);
  });

  it("assembles point-only symbols by context and caches empty results", async () => {
    let provider = makeProvider({
      getDocumentSymbols: () => [
        { name: "Outer", position: [0, 0] },
        { name: "inner", context: "Outer", position: [2, 0] },
      ],
    });
    registry.addDocumentProviders(provider);

    let tree = await registry.getFileSymbolTree(editor);
    expect(tree[0].children[0].name).toBe("inner");
    expect(tree[0].range.isEmpty()).toBe(true);

    registry.invalidateEditor(editor);
    provider.getDocumentSymbols = jasmine.createSpy("getDocumentSymbols").and.returnValue([]);
    expect(await registry.getFileSymbols(editor)).toEqual([]);
    expect(await registry.getFileSymbolTree(editor)).toEqual([]);
    expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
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

    expect(tree[0].children).toEqual([]);
    expect(tree[1].children.map((symbol) => symbol.name)).toEqual(["child"]);
  });

  it("preserves equal-range and non-monotonic-range parent semantics", async () => {
    let equalTree = await registry.buildFileSymbolTree([
      { name: "first", position: new Point(0, 0), range: new Range([0, 0], [10, 0]) },
      { name: "second", position: new Point(0, 0), range: new Range([0, 0], [10, 0]) },
      { name: "child", position: new Point(1, 0), range: new Range([1, 0], [2, 0]) },
    ]);
    expect(equalTree[0].children.map((symbol) => symbol.name)).toEqual(["child"]);
    expect(equalTree[1].children).toEqual([]);

    spyOn(registry, "buildFileSymbolTreeByScan").and.callThrough();
    let irregularTree = await registry.buildFileSymbolTree([
      { name: "narrow", position: new Point(0, 0), range: new Range([5, 0], [20, 0]) },
      { name: "wide", position: new Point(1, 0), range: new Range([0, 0], [30, 0]) },
      { name: "child", position: new Point(2, 0), range: new Range([6, 0], [7, 0]) },
    ]);
    expect(registry.buildFileSymbolTreeByScan).toHaveBeenCalledTimes(1);
    expect(irregularTree[0].children.map((symbol) => symbol.name)).toEqual(["child"]);
  });

  it("skips completed sibling ranges even after a provider reports an out-of-order start", async () => {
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
    const checks = spyOn(Range.prototype, "containsRange").and.callThrough();
    const [scope] = await registry.buildFileSymbolTree(symbols);
    expect(scope.children.length).toBe(count + 2);
    expect(scope.children[1].children[0].name).toBe("point");
    expect(checks.calls.count()).toBeLessThan(count * 3);
  });

  it("keeps peek passive while a large hierarchy is being prepared", async () => {
    const supplied = Array.from({ length: 10000 }, (_, row) => ({
      name: `symbol-${row}`,
      position: [row, 0],
    }));
    registry.addDocumentProviders(makeProvider({ getDocumentSymbols: () => supplied }));
    await registry.getFileSymbols(editor);
    spyOn(registry, "buildFileSymbolTree").and.callThrough();
    expect(registry.peekFileSymbolTree(editor)).toBeNull();
    expect(registry.buildFileSymbolTree).not.toHaveBeenCalled();
    const first = registry.getFileSymbolTree(editor);
    const second = registry.getFileSymbolTree(editor);
    await Promise.resolve();
    expect(registry.peekFileSymbolTree(editor)).toBeNull();
    const [tree, shared] = await Promise.all([first, second]);
    expect(tree.length).toBe(supplied.length);
    expect(shared).toBe(tree);
    expect(registry.peekFileSymbolTree(editor)).toBe(tree);
    expect(registry.buildFileSymbolTree).toHaveBeenCalledTimes(1);
  });

  it("discards document normalization interrupted by a new edit", async () => {
    spyOn(editor.getBuffer(), "debouncedEmitDidStopChangingEvent");
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 10000 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    const normalize = registry.normalizeSymbol;
    let scheduled = false;
    spyOn(registry, "normalizeSymbol").and.callFake(function (...args) {
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => editor.insertText(" "));
      }
      return normalize.apply(this, args);
    });
    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(registry.peekFileSymbols(editor)).toBeNull();
    expect(registry.normalizeSymbol.calls.count()).toBeLessThan(10000);
  });

  it("does not publish coordinates prepared for a revision invalidated during indexing", async () => {
    spyOn(editor.getBuffer(), "debouncedEmitDidStopChangingEvent");
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 512 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    const track = require("../lib/track-symbol-coordinates");
    const prepare = track.prepare;
    spyOn(track, "prepare").and.callFake(function* (symbols) {
      const iterator = prepare(symbols);
      try {
        yield iterator.next().value;
        editor.insertText(" ");
        return yield* iterator;
      } finally {
        iterator.return();
      }
    });
    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(registry.peekFileSymbols(editor)).toBeNull();
    expect(registry.trackedBundles.has(editor)).toBeFalse();
  });

  it("discards an interrupted hierarchy without publishing a partial tree", async () => {
    spyOn(editor.getBuffer(), "debouncedEmitDidStopChangingEvent");
    registry.addDocumentProviders(
      makeProvider({
        getDocumentSymbols: () =>
          Array.from({ length: 10000 }, (_, row) => ({ name: `s-${row}`, position: [row, 0] })),
      }),
    );
    await registry.getFileSymbols(editor);
    const build = registry.buildFileSymbolTree;
    spyOn(registry, "buildFileSymbolTree").and.callFake((symbols, options) =>
      build.call(registry, symbols, {
        ...options,
        yieldTask: async () => editor.insertText(" "),
      }),
    );
    expect(await registry.getFileSymbolTree(editor)).toBeNull();
    expect(registry.peekFileSymbols(editor)).toBeNull();
    expect(registry.peekFileSymbolTree(editor)).toBeNull();
    expect(registry.trackedBundles.get(editor).tree).toBeNull();
  });

  it("rebuilds an unchanged source hierarchy after switching away during preparation", async () => {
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
    spyOn(registry, "buildFileSymbolTree").and.callFake((symbols, options) =>
      build.call(registry, symbols, {
        ...options,
        yieldTask: () => registry.setDocumentSource(editor, "source-b"),
      }),
    );
    expect(await registry.getFileSymbolTree(editor)).toBeNull();
    registry.buildFileSymbolTree.and.callThrough();
    await registry.setDocumentSource(editor, "source-a");
    expect(await registry.getFileSymbols(editor)).toBe(flat);
    expect((await registry.getFileSymbolTree(editor)).length).toBe(flat.length);
    expect(registry.buildFileSymbolTree).toHaveBeenCalledTimes(2);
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
    expect(registry.inflight.has(editor)).toBe(true);
    registry.invalidateEditor(editor);

    expect(await promise).toBeNull();
    expect(events.length).toBe(1);
    expect(events[0].editor).toBe(editor);
    expect(events[0].provider).toBeNull();
  });

  for (const outcome of ["rejects a stale projection", "returns stale symbols"]) {
    it(`aborts on the first text edit when a provider ${outcome}`, async () => {
      const buffer = editor.getBuffer();
      // Drive the idle event explicitly so the response settles while the
      // buffer is still changing, regardless of the test machine's speed.
      spyOn(buffer, "debouncedEmitDidStopChangingEvent");
      spyOn(console, "error");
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

      expect(providerSignal.aborted).toBe(true);
      expect(events).toEqual([]);
      if (outcome === "rejects a stale projection") {
        rejectSymbols(Object.assign(new Error("projection changed"), { code: "PROJECTION_STALE" }));
      } else {
        resolveSymbols([{ name: "stale", position: new Point(0, 0) }]);
      }
      expect(await pending).toBeNull();
      expect(registry.peekFileSymbols(editor)).toBeNull();
      expect(registry.inflight.has(editor)).toBe(false);
      expect(console.error).not.toHaveBeenCalled();
      expect(events).toEqual([]);

      buffer.emitDidStopChangingEvent();
      expect(events).toEqual([{ editor, provider: null }]);
      spyOn(provider, "getDocumentSymbols").and.callFake((currentEditor) => [
        { name: currentEditor.getText(), position: new Point(0, 0) },
      ]);
      const current = await registry.getFileSymbols(editor);
      expect(current.map(({ name }) => name)).toEqual(["updated"]);
      expect(registry.peekFileSymbols(editor)).toBe(current);
      expect(await registry.getFileSymbols(editor)).toBe(current);
      expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
    });
  }

  it("cancels pending provider selection on a text edit before requesting symbols", async () => {
    const buffer = editor.getBuffer();
    spyOn(buffer, "debouncedEmitDidStopChangingEvent");
    let resolveCapability;
    const provider = makeProvider({
      score: () => new Promise((resolve) => (resolveCapability = resolve)),
    });
    spyOn(provider, "getDocumentSymbols").and.callThrough();
    registry.addDocumentProviders(provider);

    const pending = registry.getFileSymbols(editor);
    await conditionPromise(() => resolveCapability);
    buffer.append("updated");
    resolveCapability(true);

    expect(await pending).toBeNull();
    expect(provider.getDocumentSymbols).not.toHaveBeenCalled();
    expect(registry.peekFileSymbols(editor)).toBeNull();

    buffer.emitDidStopChangingEvent();
    spyOn(provider, "score").and.returnValue(true);
    const current = await registry.getFileSymbols(editor);
    expect(current.map(({ name }) => name)).toEqual(["one"]);
    expect(registry.peekFileSymbols(editor)).toBe(current);
    expect(provider.getDocumentSymbols).toHaveBeenCalledTimes(1);
  });

  it("invalidates on save through the editor wiring", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    expect(registry.peekFileSymbols(editor)).not.toBeNull();

    let events = [];
    registry.onDidInvalidateFileSymbols((bundle) => events.push(bundle));
    await editor.saveAs(path.join(temp.mkdirSync("symbol-registry-"), "sample.txt"));

    expect(registry.peekFileSymbols(editor)).toBeNull();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((bundle) => bundle.editor === editor)).toBe(true);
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
    expect((await registry.getFileSymbols(editor)).map((symbol) => symbol.name)).toEqual(["first"]);

    registry.removeDocumentProviders(first);

    expect((await registry.getFileSymbols(editor)).map((symbol) => symbol.name)).toEqual([
      "second",
    ]);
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

    expect((await registry.getFileSymbols(editor)).map((symbol) => symbol.name)).toEqual([
      "second",
    ]);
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

    expect((await registry.getFileSymbols(editor)).map((symbol) => symbol.name)).toEqual([
      "second",
    ]);
  });

  it("does not cache a provider failure as an empty file", async () => {
    let fail = true;
    const provider = makeProvider({
      getDocumentSymbols() {
        if (fail) throw new Error("server document is not ready");
        return [{ name: "recovered", position: new Point(2, 0) }];
      },
    });
    registry.addDocumentProviders(provider);
    spyOn(console, "error");

    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(registry.peekFileSymbols(editor)).toBeNull();
    fail = false;
    expect((await registry.getFileSymbols(editor)).map(({ name }) => name)).toEqual(["recovered"]);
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
    expect(symbols.map((s) => s.name)).toEqual(["earlier", "later"]);
    expect(symbols[1].position.isEqual(new Point(5, 0))).toBe(true);
    expect(symbols[0].providerId).toBe("symbol-provider-stub");
  });

  it("accepts Point/Range-compatible spellings and normalizes to instances", async () => {
    let warnings = spyOn(console, "warn");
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
    expect(symbols.map((s) => s.name)).toEqual(["object", "array", "array-range"]);
    for (let symbol of symbols) expect(symbol.position instanceof Point).toBe(true);
    for (let symbol of symbols) expect(symbol.range instanceof Range).toBe(true);
    expect(symbols[1].position.isEqual(new Point(2, 4))).toBe(true);
    expect(symbols[2].range instanceof Range).toBe(true);
    expect(symbols[2].position.isEqual(new Point(3, 0))).toBe(true);
    expect(warnings).toHaveBeenCalledTimes(3);
  });

  it("drops editor state and listeners when the editor is destroyed", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    expect(registry.editorSubscriptions.has(editor)).toBe(true);
    expect(registry.cache.has(editor)).toBe(true);

    editor.destroy();

    expect(registry.editorSubscriptions.has(editor)).toBe(false);
    expect(registry.cache.has(editor)).toBe(false);
    expect(registry.stale.has(editor)).toBe(false);
    expect(registry.inflight.has(editor)).toBe(false);
    registry.getDocumentSourceState(editor);
    expect(registry.editorSourceKeys.has(editor)).toBe(false);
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
    expect(events.length).toBe(0);
  });

  it("is inert after destroy", async () => {
    registry.addDocumentProviders(makeProvider());
    await registry.getFileSymbols(editor);
    registry.destroy();
    expect(registry.editorSubscriptions.size).toBe(0);
    expect(registry.cache.size).toBe(0);
    expect(registry.stale.size).toBe(0);
    expect(registry.inflight.size).toBe(0);
    expect(await registry.getFileSymbols(editor)).toBeNull();
    expect(await registry.searchWorkspace("que")).toBeNull();
    expect(await registry.findDefinitions(editor)).toBeNull();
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

    expect((await selection).map((source) => source.provider)).toEqual([first]);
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
    expect(await broker.documentSources(editor)).toEqual([]);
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

    expect(broker.subscriptions.document.size).toBe(0);
    expect(broker.providers.document).toEqual([]);
  });
});

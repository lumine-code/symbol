const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Range } = require("lumine");

beforeEach(() => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    if (!jasmine.isSpy(lumine.shell[method])) spyOn(lumine.shell, method).and.resolveTo();
  if (!jasmine.isSpy(lumine.application.openWindow))
    spyOn(lumine.application, "openWindow").and.resolveTo();
});

describe("Symbol command editor targets", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, first, second, scratch, temporary, leases, calls;
  beforeEach(async () => {
    jasmine.useRealClock();
    if (lumine.packages.isPackageLoaded("symbol")) await lumine.packages.unloadPackage("symbol");
    temporary = fs.realpathSync.native(os.tmpdir());
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(temporary, "symbol-targets-")));
    for (const name of ["first.txt", "second.txt"])
      fs.writeFileSync(path.join(scratch, name), "call\nbody\nbody\ndefinition\n");
    lumine.project.setPaths([scratch]);
    lumine.config.set("symbol.showStatusBarItem", false);
    lumine.config.set("symbol.quickJumpToFileSymbol", false);
    jasmine.attachToDOM(lumine.workspace.getElement());
    first = await lumine.workspace.open(path.join(scratch, "first.txt"));
    const pane = lumine.workspace.paneForItem(first);
    pane.splitRight();
    second = await lumine.workspace.open(path.join(scratch, "second.txt"));
    pane.activate();
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
    calls = jasmine.createSpy("lookup command editor");
    leases = [
      lumine.packages.serviceHub.provide("symbol.document-provider", "1.0.0", {
        name: "Owned document symbols",
        packageName: "owned-document-symbols",
        getDocumentSymbolSources: () => [
          {
            id: "owned",
            name: "Owned",
            shortLabel: "OS",
            score: 1,
            state: "ready",
            execution: "local",
          },
        ],
        getDocumentSymbols: (editor) => {
          calls(editor);
          return [{ name: path.basename(editor.getPath()), position: [3, 0] }];
        },
      }),
      lumine.packages.serviceHub.provide("symbol.definition-provider", "1.0.0", {
        name: "Owned definitions",
        packageName: "owned-definitions",
        canProvideDefinitions: () => true,
        getDefinitions: (editor) => {
          calls(editor);
          return [{ name: "definition", path: editor.getPath(), position: [3, 0] }];
        },
      }),
    ];
  });
  afterEach(async () => {
    for (const lease of leases ?? []) lease.dispose();
    if (lumine.packages.isPackageLoaded("symbol")) await lumine.packages.unloadPackage("symbol");
    first?.destroy();
    second?.destroy();
    for (const editor of lumine.workspace.getTextEditors())
      if (path.dirname(editor.getPath() ?? "") === scratch) editor.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    if (path.dirname(fs.realpathSync.native(scratch)) !== temporary)
      throw Error("Symbol target cleanup escaped its private root");
    await fs.promises.rm(scratch, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });
  it("lists the symbols of the inactive dispatch editor", async () => {
    expect(lumine.workspace.getActiveTextEditor()).toBe(first);
    await lumine.commands.dispatch(second.getElement(), "symbol:toggle-file-symbols");
    await conditionPromise(
      () =>
        main.fileView?.selectList.getItems().length === 1 && !main.fileView.selectList.isLoading(),
    );
    expect(calls.calls.mostRecent().args[0]).toBe(second);
    expect(main.fileView.sourceEditor).toBe(second);
    expect(main.fileView.selectList.getItems()[0].name).toBe("second.txt");
  });
  it("keeps the file-symbol toggle available inside its own modal list", async () => {
    await lumine.commands.dispatch(first.element, "symbol:toggle-file-symbols");
    await conditionPromise(() => main.fileView?.selectListHost.isVisible());
    const target = main.fileView.getElement();
    expect(lumine.commands.canDispatch(target, "symbol:toggle-file-symbols")).toBe(true);
    await lumine.commands.dispatch(target, "symbol:toggle-file-symbols");
    expect(main.fileView.selectListHost.isVisible()).toBe(false);
  });
  it("resolves a definition from the inactive dispatch editor and records that origin", async () => {
    await lumine.commands.dispatch(second.getElement(), "symbol:go-to-definition");
    await conditionPromise(() => calls.calls.count() === 1 && main.stack.length === 1);
    expect(calls.calls.mostRecent().args[0]).toBe(second);
    const destination = lumine.workspace.getActiveTextEditor();
    expect(destination.getPath()).toBe(second.getPath());
    expect(lumine.workspace.paneForItem(destination)).toBe(lumine.workspace.paneForItem(second));
    expect(destination.getCursorBufferPosition()).toEqual([3, 0]);
    expect(first.getCursorBufferPosition()).toEqual([0, 0]);
    expect(main.stack[0].editorId).toBe(second.id);
  });

  for (const phase of ["canProvideDefinitions", "getDefinitions"]) {
    it(`cancels only the superseded hyperclick during ${phase}`, async () => {
      leases[1].dispose();
      const stalled = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const sibling = Promise.withResolvers();
      const siblingEntered = Promise.withResolvers();
      const hold = jasmine.createSpy(phase).and.callFake((_editor, { signal }) => {
        if (hold.calls.count() === 1) {
          entered.resolve(signal);
          return stalled.promise;
        }
        siblingEntered.resolve(signal);
        return sibling.promise;
      });
      const definitions = [{ name: "definition", path: second.getPath(), position: [3, 0] }];
      leases.push(
        main.consumeDefinitionProvider({
          name: "Deferred definitions",
          packageName: "deferred-definitions",
          canProvideDefinitions: () => true,
          getDefinitions: () => definitions,
          [phase]: hold,
        }),
      );
      const controller = new AbortController();
      const provider = main.provideHyperclick();
      const range = new Range([0, 0], [0, 4]);
      const lookup = (signal) => provider.getSuggestionForWord(second, "call", range, { signal });
      const pending = lookup(controller.signal);
      const retiring = await entered.promise;
      const live = lookup();
      const retained = await siblingEntered.promise;
      try {
        controller.abort();
        expect(retiring.aborted).toBeTrue();
        expect(retained.aborted).toBeFalse();
        expect(await pending).toBeUndefined();
        expect(await lookup(controller.signal)).toBeUndefined();
        expect(hold).toHaveBeenCalledTimes(2);
        sibling.resolve(phase === "getDefinitions" ? definitions : true);
        const suggestion = await live;
        expect(lumine.workspace.getActiveTextEditor()).toBe(first);
        await suggestion.callback();
        expect(second.getCursorBufferPosition()).toEqual([3, 0]);
        expect(first.getCursorBufferPosition()).toEqual([0, 0]);
        expect(main.registry.queries.size).toBe(0);
      } finally {
        stalled.reject(new Error("Late definition failure"));
        sibling.resolve(null);
      }
    });
  }

  it("retires a hyperclick when the source has moved to another pane", async () => {
    const suggestion = await main
      .provideHyperclick()
      .getSuggestionForWord(second, "call", new Range([0, 0], [0, 4]));
    const pane = lumine.workspace.paneForItem(second);
    pane.moveItemToPane(second, lumine.workspace.paneForItem(first));
    await suggestion.callback();
    expect(second.getCursorBufferPosition()).toEqual([0, 0]);
    expect(main.stack).toEqual([]);
  });

  it("does not revive an offered definition after package reactivation", async () => {
    const provider = main.provideHyperclick();
    const range = new Range([0, 0], [0, 4]);
    const suggestion = await provider.getSuggestionForWord(second, "call", range);
    await lumine.packages.deactivatePackage("symbol");
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
    await suggestion.callback();
    expect(await provider.getSuggestionForWord(second, "call", range)).toBeUndefined();
    expect(second.getCursorBufferPosition()).toEqual([0, 0]);
    expect(main.stack).toEqual([]);
  });

  it("keeps the original pane and cursor in history when focus moves during lookup", async () => {
    const sourcePane = lumine.workspace.paneForItem(first);
    const otherPane = lumine.workspace.paneForItem(second);
    const target = path.join(scratch, "destination.txt");
    fs.writeFileSync(target, "definition\nbody\n");
    first.setCursorBufferPosition([1, 1]);
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    leases[1].dispose();
    leases.push(
      lumine.packages.serviceHub.provide("symbol.definition-provider", "1.0.0", {
        name: "Deferred definitions",
        packageName: "deferred-definitions",
        canProvideDefinitions: () => true,
        getDefinitions: () => {
          entered.resolve();
          return gate.promise;
        },
      }),
    );
    const pending = lumine.commands.dispatch(first.getElement(), "symbol:go-to-definition");
    await entered.promise;
    otherPane.activate();
    first.setCursorBufferPosition([2, 1]);
    gate.resolve([{ name: "definition", path: target, position: [1, 1] }]);
    await pending;
    await conditionPromise(() => main.stack.length === 1);

    const destination = lumine.workspace.getActiveTextEditor();
    expect(destination.getPath()).toBe(target);
    expect(lumine.workspace.paneForItem(destination)).toBe(sourcePane);
    expect(destination.getCursorBufferPosition()).toEqual([1, 1]);
    expect(main.stack[0].editorId).toBe(first.id);
    expect(main.stack[0].position).toEqual([1, 1]);
  });

  it("does not commit a superseded definition after its cell reveal finishes", async () => {
    const sourcePane = lumine.workspace.paneForItem(first);
    const target = path.join(scratch, "cell.txt");
    fs.writeFileSync(target, "definition\nbody\n");
    const targetEditor = await lumine.workspace.open(target, {
      pane: sourcePane,
      activateItem: false,
    });
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    targetEditor.revealCell = async (_index, _position, options) => {
      entered.resolve(options);
      await gate.promise;
    };
    leases[1].dispose();
    leases.push(
      lumine.packages.serviceHub.provide("symbol.definition-provider", "1.0.0", {
        name: "Cell definitions",
        packageName: "cell-definitions",
        canProvideDefinitions: () => true,
        getDefinitions: (editor) =>
          editor === first
            ? [{ name: "cell", path: target, position: [1, 0], cell: 1 }]
            : [{ name: "definition", path: second.getPath(), position: [3, 0] }],
      }),
    );

    const view = main.createGoToView();
    const retired = view.populate(first);
    try {
      const { signal, pane } = await entered.promise;
      expect(pane).toBe(sourcePane);
      targetEditor.setCursorBufferPosition([0, 1]);
      await view.populate(second);
      expect(signal.aborted).toBeTrue();
    } finally {
      gate.resolve();
      await retired;
    }

    expect(targetEditor.getCursorBufferPosition()).toEqual([0, 1]);
    expect(lumine.workspace.getActiveTextEditor()).toBe(second);
    expect(view.stack.map(({ editorId }) => editorId)).toEqual([second.id]);
    expect(view.isVisible()).toBeFalse();
  });

  it("passes cancellation to a superseded workspace opening", async () => {
    const workspace = lumine.workspace;
    first.setCursorBufferPosition([0, 1]);
    const open = workspace.open.bind(workspace);
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    spyOn(workspace, "open").and.callFake(async (target, options) => {
      if (target === first.getPath()) {
        entered.resolve(options);
        await gate.promise;
      }
      return open(target, options);
    });

    const view = main.createGoToView();
    const retired = view.populate(first);
    try {
      const { pane, signal } = await entered.promise;
      expect(pane).toBe(workspace.paneForItem(first));
      await view.populate(second);
      expect(signal.aborted).toBeTrue();
    } finally {
      gate.resolve();
      await retired;
    }

    expect(first.getCursorBufferPosition()).toEqual([0, 1]);
    expect(workspace.getActiveTextEditor()).toBe(second);
    expect(view.stack.map(({ editorId }) => editorId)).toEqual([second.id]);
  });
  it("keeps the ordinary active editor definition lookup", async () => {
    await lumine.commands.dispatch(first.getElement(), "symbol:go-to-definition");
    await conditionPromise(() => main.stack.length === 1);
    expect(calls.calls.mostRecent().args[0]).toBe(first);
    expect(first.getCursorBufferPosition()).toEqual([3, 0]);
    expect(main.stack[0].editorId).toBe(first.id);
  });
  it("does not borrow the active editor from an unrelated focused surface", async () => {
    const button = document.createElement("button");
    lumine.workspace.getElement().appendChild(button);
    try {
      button.focus();
      await lumine.commands.dispatch(button, "symbol:toggle-file-symbols");
      expect(lumine.commands.canDispatch(button, "symbol:toggle-file-symbols")).toBe(false);
      expect(calls).not.toHaveBeenCalled();
    } finally {
      button.remove();
    }
  });
});

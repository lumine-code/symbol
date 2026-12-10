const path = require("node:path");

describe("Return from a definition after its provider disappears", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor, provider, definitionPosition;
  async function waitForPosition(row, column) {
    const deadline = Date.now() + 1000;
    while (!editor.getCursorBufferPosition().isEqual([row, column]) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
  }

  beforeEach(async () => {
    jasmine.useRealClock();
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.returnValue(Promise.resolve());
    spyOn(lumine.application, "openWindow").and.returnValue(Promise.resolve());
    jasmine.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("call\nline\nline\ndefinition\n");
    editor.setCursorBufferPosition([0, 2]);
    definitionPosition = [3, 0];
    provider = lumine.packages.serviceHub.provide("symbol.definition-provider", "1.0.0", {
      name: "Owned Definition",
      packageName: "owned-definition",
      canProvideDefinitions: () => true,
      getDefinitions: () => [{ name: "definition", position: definitionPosition }],
    });
    await lumine.commands.dispatch(editor.getElement(), "symbol:go-to-definition");
    await waitForPosition(3, 0);
    expect(editor.getCursorBufferPosition()).toEqual([3, 0]);
    expect(main.stack.length).toBe(1);
  });

  afterEach(async () => {
    provider?.dispose();
    if (lumine.packages.isPackageActive("symbol"))
      await lumine.packages.deactivatePackage("symbol");
    if (lumine.packages.isPackageLoaded("symbol")) await lumine.packages.unloadPackage("symbol");
    editor?.destroy();
    main = editor = provider = null;
  });

  it("returns through the normal command using its existing history after provider disposal", async () => {
    provider.dispose();
    expect(main.registry.hasProviders("definition")).toBe(false);
    spyOn(lumine.notifications, "addWarning");
    await lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");
    await waitForPosition(0, 2);
    expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
    expect(main.stack.length).toBe(0);
    expect(lumine.notifications.addWarning).not.toHaveBeenCalled();
  });

  it("keeps return navigation working while the provider remains connected", async () => {
    await lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");
    await waitForPosition(0, 2);
    expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
    expect(main.stack.length).toBe(0);
  });

  it("keeps the newest return position when an older open resumes last", async () => {
    const workspace = lumine.workspace;
    main.stack.push({
      editorId: editor.id,
      editorRef: new WeakRef(editor),
      position: { row: 2, column: 1 },
    });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const open = workspace.open.bind(workspace);
    let first = true;
    const requests = spyOn(workspace, "open").and.callFake(async (target, options) => {
      if (first) {
        first = false;
        started.resolve();
        await gate.promise;
      }
      return open(target, options);
    });
    const goBack = () =>
      lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");

    const older = goBack();
    try {
      await Promise.race([
        started.promise,
        Promise.resolve(older).then(() => {
          throw new Error("Return finished before reaching the held workspace open");
        }),
      ]);
      await goBack();
      expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
      expect(main.stack.length).toBe(0);
      const [[olderTarget, olderOptions], [newerTarget, newerOptions]] = requests.calls.allArgs();
      expect(olderTarget).toBe(editor);
      expect(newerTarget).toBe(editor);
      expect(olderOptions.initialLine).toBe(2);
      expect(olderOptions.signal?.aborted).toBeTrue();
      expect(newerOptions.initialLine).toBe(0);
      expect(newerOptions.signal?.aborted).toBeFalse();
    } finally {
      gate.resolve();
      await older;
    }
    expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
  });

  it("keeps a newer in-editor definition jump when an older return to a closed file resumes", async () => {
    const workspace = lumine.workspace;
    const closedFile = path.join(__dirname, "fixtures", "js", "sample.js");
    main.stack.push({ file: closedFile, position: { row: 1, column: 0 } });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const open = workspace.open.bind(workspace);
    const requests = spyOn(workspace, "open").and.callFake(async (target, options) => {
      if (target === closedFile) {
        started.resolve();
        await gate.promise;
      }
      return open(target, options);
    });

    const older = lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");
    try {
      await Promise.race([
        started.promise,
        Promise.resolve(older).then(() => {
          throw new Error("Return finished before reaching the held workspace open");
        }),
      ]);
      definitionPosition = [2, 1];
      await lumine.commands.dispatch(editor.getElement(), "symbol:go-to-definition");
      expect(editor.getCursorBufferPosition()).toEqual([2, 1]);
      expect(requests).toHaveBeenCalledTimes(1);
      expect(requests.calls.mostRecent().args[1].signal.aborted).toBeTrue();
    } finally {
      gate.resolve();
      await older;
    }

    expect(workspace.getActivePaneItem()).toBe(editor);
    expect(editor.getCursorBufferPosition()).toEqual([2, 1]);
    expect(
      workspace.getTextEditors().some((candidate) => candidate.getPath() === closedFile),
    ).toBeFalse();
    expect(main.stack.length).toBe(2);
    expect(main.stack.at(-1).editorRef.deref()).toBe(editor);
    expect(main.stack.at(-1).position).toEqual([3, 0]);
  });

  it("returns to the exact previous editor after it moves to an auxiliary window", async () => {
    const workspace = lumine.workspace;
    const sourcePane = workspace.paneForItem(editor);
    const otherEditor = await workspace.open(null, { pane: sourcePane });
    otherEditor.setText("stay here");
    otherEditor.setCursorBufferPosition([0, 1]);
    const extra = await workspace.openEditorWindow({ show: false });
    const destination = extra.getEditorContainer().getActivePane();
    try {
      await workspace.movePaneItem(editor, { targetPane: destination });
      const open = spyOn(workspace, "open").and.callThrough();

      await lumine.commands.dispatch(otherEditor.getElement(), "symbol:return-from-definition");

      expect(open.calls.mostRecent().args[0]).toBe(editor);
      expect(workspace.paneForItem(editor)).toBe(destination);
      expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
      expect(otherEditor.getCursorBufferPosition()).toEqual([0, 1]);
      expect(main.stack.length).toBe(0);
    } finally {
      await workspace.discardEditorWindows();
      otherEditor.destroy();
    }
  });
});

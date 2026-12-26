const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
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

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(
        lumine.shell,
        method,
        ((value) => () => {
          return value;
        })(Promise.resolve()),
      );
    t.mock.method(
      lumine.application,
      "openWindow",
      ((value) => () => {
        return value;
      })(Promise.resolve()),
    );
    globalThis.attachToDOM(lumine.workspace.getElement());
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
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 0]);
    assert.equal(main.stack.length, 1);
  });

  afterEach(async () => {
    provider?.dispose();
    if (lumine.packages.isPackageActive("symbol"))
      await lumine.packages.deactivatePackage("symbol");
    if (lumine.packages.isPackageLoaded("symbol")) await lumine.packages.unloadPackage("symbol");
    editor?.destroy();
    main = editor = provider = null;
  });

  it("returns through the normal command using its existing history after provider disposal", async (t) => {
    provider.dispose();
    assert.equal(main.registry.hasProviders("definition"), false);
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");
    await waitForPosition(0, 2);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
    assert.ok(main.stack.length === 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("keeps return navigation working while the provider remains connected", async () => {
    await lumine.commands.dispatch(editor.getElement(), "symbol:return-from-definition");
    await waitForPosition(0, 2);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
    assert.ok(main.stack.length === 0);
  });

  it("keeps the newest return position when an older open resumes last", async (t) => {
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
    const requests = t.mock.method(workspace, "open", async (target, options) => {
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
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
      assert.ok(main.stack.length === 0);
      const [[olderTarget, olderOptions], [newerTarget, newerOptions]] = requests.mock.calls.map(
        (call) => call.arguments,
      );
      assert.equal(olderTarget, editor);
      assert.equal(newerTarget, editor);
      assert.equal(olderOptions.initialLine, 2);
      assert.equal(olderOptions.signal?.aborted, true);
      assert.ok(newerOptions.initialLine === 0);
      assert.equal(newerOptions.signal?.aborted, false);
    } finally {
      gate.resolve();
      await older;
    }
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
  });

  it("keeps a newer in-editor definition jump when an older return to a closed file resumes", async (t) => {
    const workspace = lumine.workspace;
    const closedFile = path.join(__dirname, "../fixtures", "js", "sample.js");
    main.stack.push({ file: closedFile, position: { row: 1, column: 0 } });
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const open = workspace.open.bind(workspace);
    const requests = t.mock.method(workspace, "open", async (target, options) => {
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
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 1]);
      assert.equal(requests.mock.callCount(), 1);
      assert.equal(requests.mock.calls.at(-1).arguments[1].signal.aborted, true);
    } finally {
      gate.resolve();
      await older;
    }

    assert.equal(workspace.getActivePaneItem(), editor);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 1]);
    assert.equal(
      workspace.getTextEditors().some((candidate) => candidate.getPath() === closedFile),
      false,
    );
    assert.equal(main.stack.length, 2);
    assert.equal(main.stack.at(-1).editorRef.deref(), editor);
    assert.deepEqual(main.stack.at(-1).position.serialize(), [3, 0]);
  });

  it("returns to the exact previous editor after it moves to an auxiliary window", async (t) => {
    const workspace = lumine.workspace;
    const sourcePane = workspace.paneForItem(editor);
    const otherEditor = await workspace.open(null, { pane: sourcePane });
    otherEditor.setText("stay here");
    otherEditor.setCursorBufferPosition([0, 1]);
    const extra = await workspace.openEditorWindow({ show: false });
    const destination = extra.getEditorContainer().getActivePane();
    try {
      await workspace.movePaneItem(editor, { targetPane: destination });
      const open = t.mock.method(workspace, "open");

      await lumine.commands.dispatch(otherEditor.getElement(), "symbol:return-from-definition");

      assert.equal(open.mock.calls.at(-1).arguments[0], editor);
      assert.equal(workspace.paneForItem(editor), destination);
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
      assert.deepEqual(otherEditor.getCursorBufferPosition().serialize(), [0, 1]);
      assert.ok(main.stack.length === 0);
    } finally {
      await workspace.discardEditorWindows();
      otherEditor.destroy();
    }
  });
});

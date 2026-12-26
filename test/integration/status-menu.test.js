const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("symbol source status action menu", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, view, lease, editor;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("symbol.showStatusBarItem", true);
    editor = await lumine.workspace.open();
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
    const addTile = ({ item }) => {
      lumine.workspace.getElement().appendChild(item);
      return { destroy: () => item.remove() };
    };
    lease = main.consumeStatusBar({
      observeWindows: (create) =>
        create(
          { addLeftTile: addTile, addRightTile: addTile },
          {
            window: lumine.workspace.getMainWindow(),
            document,
            editorContainer: lumine.workspace.getMainWindow().getEditorContainer(),
          },
        ),
    });
    view = [...main.sourceStatusViews].at(-1);
  });
  afterEach(async () => {
    lease.dispose();
    await lumine.packages.deactivatePackage("symbol");
  });
  it("offers the primary picker and providers report, preserving the described editor", async (t) => {
    const items = lumine.contextMenu
      .templateForElement(view.element)
      .filter((item) => item.command);
    assert.deepEqual(
      items.map((item) => item.command),
      ["symbol:select-document-source", "symbol:show-active-providers"],
    );
    assert.equal(items[0].commandDetail.editor, editor);
    await lumine.workspace.open();
    const show = t.mock.method(main, "showDocumentSourceSelector", () => {});
    await lumine.commands.dispatch(view.element, items[0].command, items[0].commandDetail);
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        show.mock.calls,
        [editor, lumine.workspace.getMainWindow()],
      ),
    );
  });
  it("does not run on right click and retires its menu with the tile", (t) => {
    const show = t.mock.method(main, "showDocumentSourceSelector", () => {});
    view.element.dispatchEvent(new MouseEvent("click", { button: 2 }));
    assert.equal(show.mock.callCount(), 0);
    lease.dispose();
    assert.deepEqual(lumine.contextMenu.templateForElement(view.element), []);
  });
  it("shows a real custom source-picker binding despite its context-only detail", async () => {
    const keys = lumine.keymaps.add("symbol-source-status-shortcut-spec", {
      'lumine-text-editor[data-menu-owner="source"]': {
        "ctrl-alt-1": "symbol:select-document-source",
      },
    });
    editor.getElement().setAttribute("data-menu-owner", "source");
    try {
      const menu = lumine.contextMenu.templateForElement(view.element);
      const label = process.platform === "darwin" ? "⌃⌥1" : "Ctrl+Alt+1";
      assert.equal(menu[0].commandDetail.editor, editor);
      assert.equal(menu[0].keyBindingLabel, label);
      const popup = lumine.contextMenu.show(view.element, menu);
      try {
        assert.equal(popup.element.querySelector(".menu-item-keystroke").textContent, label);
      } finally {
        popup.close();
      }
      await lumine.workspace.open({
        getTitle: () => "Preview",
        element: document.createElement("div"),
      });
      assert.equal(lumine.contextMenu.templateForElement(view.element)[0].keyBindingLabel, "");
    } finally {
      keys.dispose();
    }
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const { CompositeDisposable } = require("lumine");

describe("symbol file opening actions", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let view, source, pane, stack, leases, external;
  const filename = path.join(__dirname, "../fixtures", "js", "sample.js");
  const tag = { name: "Selected Symbol", path: filename, position: { row: 2, column: 1 } };

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const main = (await lumine.packages.activatePackage("symbol")).mainModule;
    external = (await lumine.packages.activatePackage("open-external")).mainModule;
    source = await lumine.workspace.open(filename, { opener: "text-editor" });
    pane = lumine.workspace.getActivePane().splitRight();
    pane.activate();
    stack = [];
    const SymbolListView = require("../../lib/symbol-list-view");
    view = new SymbolListView(stack, {}, main.windowState().symbolListOptions);
    view.getSourceEditor = () => source;
    leases = new CompositeDisposable();
    await view.updateView({ items: [tag] });
    await view.attach();
  });

  afterEach(async () => {
    leases.dispose();
    await view.destroy();
  });

  async function click(modifiers) {
    const done = new Promise((resolve) => {
      const lease = view.selectList.onDidFinishAction((result) => {
        lease.dispose();
        resolve(result);
      });
    });
    view.selectList
      .getElement()
      .querySelector('[role="option"]')
      .dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
          ...modifiers,
        }),
      );
    return done;
  }

  it("passes the file, symbol position and captured pane to Launcher", async (t) => {
    await lumine.packages.deactivatePackage("launcher");
    const choose = t.mock.fn();
    leases.add(lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: choose }));
    assert.equal((await click({ altKey: true })).status, "success");
    assert.deepEqual(
      choose.mock.calls.map((call) => call.arguments),
      [
        [
          {
            path: filename,
            pane,
            initialLine: 2,
            initialColumn: 1,
          },
        ],
      ],
    );
  });

  it("uses a replacement Launcher provider for an already open symbol list", async (t) => {
    await lumine.packages.deactivatePackage("launcher");
    const old = t.mock.fn();
    const open = t.mock.fn();
    const previous = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open: old });
    const current = lumine.packages.serviceHub.provide("launcher", "1.0.0", { open });
    leases.add(previous, current);
    previous.dispose();

    await view.performFileAction(tag, "with");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          {
            path: filename,
            pane,
            initialLine: 2,
            initialColumn: 1,
          },
        ],
      ],
    );
    assert.equal(old.mock.callCount(), 0);

    current.dispose();
    await assert.rejects(
      view.performFileAction(tag, "with"),
      (error) =>
        error instanceof Error && error.message === "The Launcher package is not available.",
    );
  });

  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true, shiftKey: true }]) {
    it(`selects without opening for ${modifiers.ctrlKey ? "Ctrl+Shift" : "Shift"}-click`, async (t) => {
      const list = view.selectList;
      const selected = list.getItems()[0];
      await list.selectNone();
      const open = t.mock.method(lumine.workspace, "open");
      const action = t.mock.method(list, "runAction");
      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...modifiers,
      });
      list.getElement().querySelector('[role="option"]').dispatchEvent(event);
      await Promise.resolve();

      assert.equal(event.defaultPrevented, true);
      assert.equal(list.getSelectedItem(), selected);
      assert.equal(action.mock.callCount(), 0);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(view.selectListHost.isVisible(), true);
    });
  }

  it("honors a registered default viewer on an ordinary click", async () => {
    const viewer = {
      element: document.createElement("div"),
      getURI: () => filename,
      getPath: () => filename,
      getTitle: () => "Symbol Viewer",
    };
    leases.add(
      lumine.workspace.addPathOpener({
        id: "symbol-test-default",
        label: "Symbol Viewer",
        canOpen: (uri) => uri === filename,
        open: () => viewer,
      }),
    );
    lumine.config.set("core.allowPendingPaneItems", true);
    assert.equal((await click({})).status, "success");
    assert.equal(pane.getActiveItem(), viewer);
    assert.equal(pane.getPendingItem(), viewer);
    assert.equal(stack.length, 1);
  });

  it("routes system gestures to external handlers", async (t) => {
    const open = t.mock.method(
      external,
      "openExternal",
      ((value) => () => {
        return Promise.resolve(value);
      })(""),
    );
    const show = t.mock.method(
      external,
      "showInFolder",
      ((value) => () => {
        return Promise.resolve(value);
      })(""),
    );
    const workspaceOpen = t.mock.method(lumine.workspace, "open", () => {});
    assert.equal((await click({ ctrlKey: true, altKey: true })).status, "success");
    await view.updateView({ items: [tag] });
    await view.attach();
    assert.equal((await click({ altKey: true, shiftKey: true })).status, "success");
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
    assert.deepEqual(
      show.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
    assert.equal(workspaceOpen.mock.callCount(), 0);
  });

  it("keeps the captured path while resolving the current Open External provider", async (t) => {
    await lumine.packages.deactivatePackage("open-external");
    const hub = lumine.packages.serviceHub;
    const olderOpen = t.mock.fn();
    const olderShow = t.mock.fn();
    const replacementOpen = t.mock.fn();
    const older = hub.provide("open-external", "1.0.0", {
      openExternal: olderOpen,
      showInFolder: olderShow,
    });
    leases.add(older);
    const { promise, resolve } = Promise.withResolvers();
    const stat = t.mock.method(
      require("node:fs").promises,
      "stat",
      ((value) => () => {
        return value;
      })(promise),
    );
    const opening = view.performFileAction({ name: tag.name, position: tag.position }, "external");
    assert.deepEqual(
      stat.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
    view.getSourceEditor = () => null;

    const replacement = hub.provide("open-external", "1.0.0", { openExternal: replacementOpen });
    leases.add(replacement);
    resolve({ isFile: () => true });
    await opening;
    assert.deepEqual(
      replacementOpen.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
    assert.equal(olderOpen.mock.callCount(), 0);

    replacement.dispose();
    await view.performFileAction(tag, "show");
    assert.deepEqual(
      olderShow.mock.calls.map((call) => call.arguments),
      [[filename]],
    );

    older.dispose();
    const command = "symbol:open-selected-external";
    assert.equal((await view.selectList.getActionAvailability(command)).status, "available");
    await assert.rejects(
      view.selectList.runAction(command),
      (error) =>
        error instanceof Error && error.message === "The Open External service is not available.",
    );
    assert.equal(olderOpen.mock.callCount(), 0);
    assert.deepEqual(
      replacementOpen.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
  });

  it("drops a system action if its captured pane closes during file validation", async (t) => {
    const open = t.mock.method(
      external,
      "openExternal",
      ((value) => () => {
        return Promise.resolve(value);
      })(""),
    );
    const { promise, resolve } = Promise.withResolvers();
    t.mock.method(
      require("node:fs").promises,
      "stat",
      ((value) => () => {
        return value;
      })(promise),
    );
    const opening = view.performFileAction(tag, "external");
    await pane.destroy();
    assert.equal(pane.isDestroyed(), true);
    resolve({ isFile: () => true });

    await opening;
    assert.equal(open.mock.callCount(), 0);
  });

  it("retains virtual notebook navigation and does not stat its URI as a local file target", async (t) => {
    const uri = "jupyter://notebook/spec-cell";
    const virtual = {
      name: "Notebook Symbol",
      uri,
      cell: "cell-id",
      position: { row: 1, column: 0 },
    };
    const viewer = {
      element: document.createElement("div"),
      getURI: () => uri,
      getTitle: () => "Cell",
    };
    leases.add(lumine.workspace.addOpener((value) => (value === uri ? viewer : undefined)));
    const stat = t.mock.method(fs, "isFileSync");
    await view.updateView({ items: [virtual] });
    assert.equal(
      (await view.selectList.runAction("symbol:open-selected-with")).status,
      "unavailable",
    );
    assert.equal((await view.selectList.confirmSelection()).status, "success");
    assert.equal(pane.getActiveItem(), viewer);
    assert.equal(
      stat.mock.calls.map((call) => call.arguments).some(([value]) => value === uri),
      false,
    );
  });

  it("describes file actions without consulting the filesystem", async (t) => {
    const stat = t.mock.method(
      fs,
      "isFileSync",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("Unexpected presentation stat"),
    );
    const asyncStat = t.mock.method(
      require("node:fs").promises,
      "stat",
      ((value) => () => {
        throw typeof value === "string" ? new Error(value) : value;
      })("Unexpected presentation stat"),
    );
    assert.equal(view.fileTarget(tag).path, filename);
    for (const command of [
      "symbol:open-selected-with",
      "symbol:open-selected-external",
      "symbol:show-selected-in-folder",
    ]) {
      assert.equal((await view.selectList.getActionAvailability(command)).status, "available");
    }
    assert.equal(stat.mock.callCount(), 0);
    assert.equal(asyncStat.mock.callCount(), 0);
  });

  it("validates the current file only when an action is executed", async (t) => {
    const stat = t.mock.method(
      require("node:fs").promises,
      "stat",
      ((value) => () => {
        return Promise.reject(value);
      })(new Error("missing")),
    );
    assert.equal(view.fileTarget(tag).path, filename);
    assert.equal(stat.mock.callCount(), 0);
    await assert.rejects(
      view.performFileAction(tag, "external"),
      (error) => error instanceof Error && error.message === "Selected file does not exist",
    );
    assert.deepEqual(
      stat.mock.calls.map((call) => call.arguments),
      [[filename]],
    );
  });

  it("resolves chooser, external and reveal keys without a separate pending binding", () => {
    const target = view.selectList.getQueryEditor().getElement();
    for (const [keystrokes, command] of [
      ["alt-enter", "symbol:open-selected-with"],
      ["ctrl-alt-enter", "symbol:open-selected-external"],
      ["alt-shift-enter", "symbol:show-selected-in-folder"],
    ]) {
      assert.equal(lumine.keymaps.findKeyBindings({ target, keystrokes })[0]?.command, command);
      assert.equal(lumine.commands.canDispatch(source.getElement(), command), false);
    }
    for (const keystrokes of ["shift-enter", "ctrl-shift-enter"])
      assert.equal(
        lumine.keymaps
          .findKeyBindings({ target, keystrokes })
          .some((binding) => binding.command.startsWith("symbol:")),
        false,
      );
  });
});

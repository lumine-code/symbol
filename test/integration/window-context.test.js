const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("symbol presentation windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
  });
  afterEach(async () => {
    await lumine.workspace.discardEditorWindows();
  });

  it("shares the registry while keeping picker hosts and navigation stacks local", async (t) => {
    const workspace = lumine.workspace;
    const primary = workspace.getMainWindow();
    const extra = await workspace.openEditorWindow({ show: false });
    const first = main.createFileView(primary);
    const second = main.createFileView(extra);
    assert.equal(first.service, second.service);
    assert.notEqual(first.stack, second.stack);
    assert.equal(first.selectListHost.getPanel().getElement().ownerDocument, document);
    assert.equal(second.selectListHost.getPanel().getElement().ownerDocument, extra.getDocument());
    const owned = t.mock.method(second, "destroy");
    await extra.close();
    assert.equal(owned.mock.callCount(), 1);
    assert.equal(main.createFileView(primary), first);
  });
});

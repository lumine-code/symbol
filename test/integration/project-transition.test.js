const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("Symbol workspace queries during project restoration", () => {
  let directory, roots, main, lease, finish, requested, request;

  beforeEach(async () => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "symbol-project-owner-")));
    roots = [path.join(directory, "a"), path.join(directory, "b")];
    roots.forEach((root) => fs.mkdirSync(root));
    lumine.project.setPaths([roots[0]]);
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
    requested = new Promise((resolve) => {
      lease = lumine.packages.serviceHub.provide("symbol.workspace-provider", "1.0.0", {
        packageName: "symbol-transition-provider",
        name: "Transition provider",
        searchWorkspaceSymbols(_query, options) {
          request = options;
          resolve();
          return new Promise((done) => (finish = done));
        },
      });
    });
  });

  afterEach(async () => {
    finish?.([]);
    lease?.dispose();
    await lumine.packages.deactivatePackage("symbol");
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    const real = fs.realpathSync(directory);
    if (
      path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(real).startsWith("symbol-project-owner-")
    )
      throw new Error("Unsafe symbol project fixture cleanup");
    fs.rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const symbolAt = (root) => ({
    name: "owned symbol",
    path: path.join(root, "file.js"),
    position: [0, 0],
  });

  it("preserves a query while its project remains current", async (t) => {
    const published = t.mock.fn();
    const pending = main.provideSymbolRegistry().searchWorkspace("owned", { onSymbols: published });
    await requested;
    assert.deepEqual(request.paths, [roots[0]]);
    finish([symbolAt(roots[0])]);
    const symbols = await pending;
    assert.equal(symbols[0].name, "owned symbol");
    assert.ok(published.mock.callCount() > 0);
  });

  it("retires the outgoing query before incoming storage precedes its restored roots", async (t) => {
    const published = t.mock.fn();
    const pending = main.provideSymbolRegistry().searchWorkspace("owned", { onSymbols: published });
    await requested;
    let reached, resume;
    const rebound = new Promise((resolve) => (reached = resolve));
    const held = new Promise((resolve) => (resume = resolve));
    const switchProject = lumine.packages.storage.switchProject.bind(lumine.packages.storage);
    t.mock.method(lumine.packages.storage, "switchProject", async (paths) => {
      await switchProject(paths);
      reached();
      await held;
    });
    const transition = lumine.project.setState([roots[1]]);
    try {
      await rebound;
      assert.deepEqual(lumine.project.getPaths(), [roots[0]]);
      assert.equal(request.signal.aborted, true);
      finish([symbolAt(roots[0])]);
      assert.equal(await pending, null);
      assert.equal(published.mock.callCount(), 0);
    } finally {
      resume();
      await transition;
    }
  });
});

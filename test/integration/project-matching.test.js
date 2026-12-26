const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Workspace symbol matching", () => {
  let main;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("symbol")).mainModule;
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("symbol");
  });
  it("reuses prepared names while attaching highlights to each fresh provider object", (t) => {
    // Reacquire this generation's constructor after activation.
    const ProjectView = require("../../lib/project-view");
    const view = Object.create(ProjectView.prototype);
    const prepare = t.mock.method(lumine.tools.fuzzyMatcher, "setCandidates");
    const first = [{ name: "alpha" }, { name: "beta" }];
    assert.deepEqual(view.filterProjectSymbols(first, "al"), [first[0]]);
    const second = [{ name: "alpha" }, { name: "beta" }];
    assert.deepEqual(view.filterProjectSymbols(second, "alp"), [second[0]]);
    assert.deepEqual(view.getSourceMatchIndices(second[0]), [0, 1, 2]);
    assert.equal(view.getSourceMatchIndices(first[0]), undefined);
    assert.equal(prepare.mock.callCount(), 1);
    second[0].name = "gamma";
    assert.deepEqual(view.filterProjectSymbols(second, "alpha"), []);
    assert.equal(prepare.mock.callCount(), 1);
    assert.notEqual(main, undefined);
  });
  it("traces only requested visible symbols and refreshes traces on query changes", (t) => {
    const ProjectView = require("../../lib/project-view");
    const view = Object.create(ProjectView.prototype);
    const symbols = Array.from({ length: 1000 }, (_, i) => ({ name: `alpha${i}` }));
    assert.equal(view.filterProjectSymbols(symbols, "al").length, 1000);
    const trace = t.mock.method(view.sourceMatcher, "getMatchIndexes");
    assert.equal(view.sourceMatchIndices.get(symbols[0]), undefined);
    assert.deepEqual(view.getSourceMatchIndices(symbols[0]), [0, 1]);
    assert.deepEqual(view.getSourceMatchIndices(symbols[0]), [0, 1]);
    assert.equal(trace.mock.callCount(), 1);
    view.filterProjectSymbols(symbols, "alp");
    assert.equal(trace.mock.callCount(), 1);
    assert.deepEqual(view.getSourceMatchIndices(symbols[0]), [0, 1, 2]);
    assert.equal(trace.mock.callCount(), 2);
  });
});

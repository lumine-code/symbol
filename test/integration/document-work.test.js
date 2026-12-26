const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");
const DocumentWork = require("../../lib/document-work");

describe("document snapshot work", () => {
  it("sorts unordered results stably across tasks", async () => {
    const symbols = Array.from({ length: 10000 }, (_, index) => ({
      name: String(index),
      position: new Point(999 - (index % 1000), 0),
    }));
    let yields = 0;
    const result = await DocumentWork.run(DocumentWork.sort(symbols), {
      yieldTask: async () => yields++,
    });
    assert.ok(yields > 1);
    for (let index = 1; index < result.length; index++) {
      assert.ok(result[index - 1].position.compare(result[index].position) <= 0);
      if (result[index - 1].position.isEqual(result[index].position)) {
        assert.ok(Number(result[index - 1].name) < Number(result[index].name));
      }
    }
    assert.equal(new Set(result).size, symbols.length);
  });

  it("closes cancelled work without exposing a partial result", async () => {
    const controller = new AbortController();
    let visited = 0;
    let closed = false;
    function* work() {
      try {
        while (visited < 10000) {
          visited++;
          yield;
        }
        return "complete";
      } finally {
        closed = true;
      }
    }
    const result = await DocumentWork.run(work(), {
      signal: controller.signal,
      yieldTask: async () => controller.abort(),
    });
    assert.equal(result, null);
    assert.ok(visited < 10000);
    assert.equal(closed, true);
  });

  it("stops a provider that cancels synchronously before reading another symbol", async () => {
    const controller = new AbortController();
    function* work() {
      controller.abort();
      yield;
      throw new Error("Read a retired symbol");
    }
    assert.equal(await DocumentWork.run(work(), { signal: controller.signal }), null);
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");

describe("symbol engine module identity", () => {
  let pack, cachedBeforeActivation;
  const currentRequire = () => createRequire(path.join(pack.path, "package.json"));

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("symbol")) await lumine.packages.unloadPackage("symbol");
    // Other spec files import helpers during collection, before the package
    // owns that graph. A bootstrap must not evaluate any additional helper.
    cachedBeforeActivation = new Set(Object.values(require.cache));
    pack = await lumine.packages.activatePackage("symbol");
  });

  afterEach(async () => {
    await lumine.packages.unloadPackage("symbol");
  });

  it("publishes the synchronous registry without evaluating additional compatibility modules", () => {
    for (const name of ["config", "provider-broker"]) {
      const filename = path.join(pack.path, "lib", `${name}.js`);
      const added = Object.values(require.cache).filter(
        (entry) => entry?.filename === filename && !cachedBeforeActivation.has(entry),
      );
      assert.ok(added.length === 0, name);
    }
    const Registry = currentRequire()("./lib/registry");
    const broker = currentRequire()("./lib/provider-broker");
    const config = currentRequire()("./lib/config");
    assert.equal(pack.mainModule.provideSymbolRegistry(), pack.mainModule.service);
    assert.equal(pack.mainModule.registry instanceof Registry, true);
    assert.equal(pack.mainModule.registry.broker instanceof broker, true);
    assert.equal(config, Registry.Config);
    assert.equal(config.activated, true);
    assert.deepEqual(Object.keys(Registry), []);
  });

  for (const helper of ["config", "provider-broker"]) {
    it(`shares the engine when ${helper} is required before the package main module`, async () => {
      await lumine.packages.unloadPackage("symbol");
      const early = currentRequire()(`./lib/${helper}`);
      pack = await lumine.packages.activatePackage("symbol");
      const Registry = currentRequire()("./lib/registry");
      assert.equal(pack.mainModule.registry instanceof Registry, true);
      if (helper === "config") {
        assert.equal(Registry.Config, early);
        assert.equal(early.activated, true);
      } else {
        assert.equal(Registry.ProviderBroker, early);
        assert.equal(pack.mainModule.registry.broker instanceof early, true);
      }
    });
  }

  it("retires the old registry and reacquires the config singleton and broker after reload", async () => {
    const old = currentRequire()("./lib/registry");
    const registry = pack.mainModule.registry;
    await lumine.packages.unloadPackage("symbol");
    assert.equal(registry.destroyed, true);
    assert.equal(old.Config.activated, false);
    pack = await lumine.packages.activatePackage("symbol");
    const fresh = currentRequire()("./lib/registry");
    assert.notEqual(fresh, old);
    assert.notEqual(fresh.Config, old.Config);
    assert.notEqual(fresh.ProviderBroker, old.ProviderBroker);
    assert.equal(currentRequire()("./lib/config"), fresh.Config);
    assert.equal(currentRequire()("./lib/provider-broker"), fresh.ProviderBroker);
    assert.equal(fresh.Config.activated, true);
    assert.equal(pack.mainModule.registry.broker instanceof fresh.ProviderBroker, true);
  });
});

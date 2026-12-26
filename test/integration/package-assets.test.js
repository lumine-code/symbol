const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Keep the split provider roles and their public documentation in sync.
describe("symbol package assets", () => {
  it("ships the renamed keymap and stylesheet", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("keymaps/symbols-view.json"), false);
    assert.equal(exists("styles/symbols-view.css"), false);
  });

  it("uses the symbol: command prefix in the keymap", () => {
    const keymap = read("keymaps/main.json");
    assert.ok(keymap.includes("symbol:toggle-file-symbols"));
    assert.ok(keymap.includes("symbol:toggle-project-symbols"));
    assert.ok(!keymap.includes("symbols-view:"));
  });

  it("scopes the stylesheet to the renamed class root", () => {
    const css = read("styles/main.css");
    assert.ok(css.includes("lumine-panel.modal.symbol"));
    assert.ok(css.includes(".symbol-badge-variant-0"));
    assert.ok(css.includes(".symbol-badge-variant-f"));
    assert.ok(!css.includes("symbols-view"));
  });

  it("is named `symbol` and points its metadata at the renamed repository", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "symbol");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/symbol");
    assert.equal(pkg.bugs.url, "https://github.com/lumine-code/symbol/issues");
    assert.equal(pkg.main, "./lib/main");
    const contribution = require("../../lib/main").provideBackgroundTips();
    assert.equal(contribution.packageName, "symbol");
    assert.ok(contribution.tips.join("").includes("symbol:toggle-file-symbols"));
  });

  it("provides the registry and consumes separate document, workspace and definition roles", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.providedServices["symbol.registry"].versions["1.2.0"],
      "provideSymbolRegistry",
    );
    assert.equal(
      pkg.providedServices["hyperclick.provider"].versions["1.0.0"],
      "provideHyperclick",
    );
    assert.equal(
      pkg.providedServices["background-tips.provider"].versions["1.0.0"],
      "provideBackgroundTips",
    );
    for (const [role, method] of [
      ["document", "consumeDocumentSymbolProvider"],
      ["workspace", "consumeWorkspaceSymbolProvider"],
      ["definition", "consumeDefinitionProvider"],
    ])
      assert.equal(pkg.consumedServices[`symbol.${role}-provider`].versions["^1.0.0"], method);
    assert.equal(pkg.consumedServices.launcher.versions["^1.0.0"], "consumeLauncher");
    assert.equal(pkg.consumedServices["open-external"].versions["^1.0.0"], "consumeOpenExternal");
    assert.deepEqual(Object.keys(pkg.consumedServices), [
      "launcher",
      "open-external",
      "status-bar",
      "symbol.document-provider",
      "symbol.workspace-provider",
      "symbol.definition-provider",
    ]);
  });

  it("defines the config schema under the symbol namespace without order keys", () => {
    const pkg = JSON.parse(read("package.json"));
    const schema = pkg.configSchema;
    assert.deepEqual(Object.keys(schema).sort(), [
      "documentSource",
      "enableDebugLogging",
      "preferCertainProviders",
      "prefillSelectedText",
      "providerTimeout",
      "quickJumpToFileSymbol",
      "showIcons",
      "showProviderNames",
      "showStatusBarItem",
      "useBadgeColors",
    ]);
    assert.equal(schema.showStatusBarItem.default, true);
    for (const entry of Object.values(schema)) {
      assert.equal(entry.order, undefined);
      assert.notEqual(entry.title, undefined);
      assert.notEqual(entry.description, undefined);
      assert.notEqual(entry.type, undefined);
      // `default` must be the last key of every entry.
      const keys = Object.keys(entry);
      assert.equal(keys[keys.length - 1], "default");
    }
  });

  it("keeps the README description in sync with package.json", () => {
    const pkg = JSON.parse(read("package.json"));
    const lines = read("README.md").split(/\r?\n/);
    assert.equal(lines[0], "# symbol");
    const sentence = lines.find((line, index) => index > 0 && line.trim().length > 0);
    assert.equal(sentence, pkg.description);
  });

  it("ships a contract document for every owned service", () => {
    assert.equal(exists("docs/symbol.document-provider.md"), true);
    assert.equal(exists("docs/symbol.workspace-provider.md"), true);
    assert.equal(exists("docs/symbol.definition-provider.md"), true);
    assert.equal(exists("docs/symbol.registry.md"), true);
    // `hyperclick.provider` is owned by its consumer, the hyperclick package.
    assert.equal(exists("docs/hyperclick.provider.md"), false);
  });

  it("has no leftover symbols-view references in lib", () => {
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      assert.ok(!src.includes("symbols-view"));
    }
  });
});

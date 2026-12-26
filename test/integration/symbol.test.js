const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createRequire } = require("node:module");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp");
const { Icon } = require("lumine");
let SymbolListView;

const DummyProvider = require("../fixtures/providers/dummy-provider");
const SecondDummyProvider = require("../fixtures/providers/second-dummy-provider");
const QuicksortProvider = require("../fixtures/providers/quicksort-provider.js");
const VerySlowProvider = require("../fixtures/providers/very-slow-provider");
const HangingProvider = require("../fixtures/providers/hanging-provider");
const UselessProvider = require("../fixtures/providers/useless-provider.js");
const EmptyProvider = require("../fixtures/providers/empty-provider.js");
const TaggedProvider = require("../fixtures/providers/tagged-provider.js");
const PreferredProvider = require("../fixtures/providers/preferred-provider.js");
const AbortHonoringProvider = require("../fixtures/providers/abort-honoring-provider.js");
const LateProvider = require("../fixtures/providers/late-provider.js");

async function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Wait on the editor's document update registry so every scheduled list render
// has reached the DOM before an assertion counts its rows.
function getOrScheduleUpdatePromise() {
  return new Promise((resolve) => lumine.views.updateDocument(resolve));
}

function choiceCount(symbolsView) {
  return symbolsView.getElement().querySelectorAll("li").length;
}

function getWorkspaceView() {
  return lumine.views.getView(lumine.workspace);
}

function getEditor() {
  return lumine.workspace.getActiveTextEditor();
}

function getEditorView() {
  return lumine.views.getView(lumine.workspace.getActiveTextEditor());
}

function getDocumentSymbolsView() {
  const list = lumine.workspace.getModalPanels()[0]?.item;
  const main = lumine.packages.getActivePackage("symbol")?.mainModule;
  return [main?.fileView, main?.projectView, main?.goToView].find(
    (symbolsView) => symbolsView?.selectList === list,
  );
}

// A toggle empties the list before it repopulates it, but that teardown is an
// etch update, so it only reaches the DOM on an animation frame. A poll that
// starts before that frame counts the rows of the *previous* toggle and
// resolves on them — with this toggle's providers not yet asked for anything.
// Flushing the document on the way in, and again on every poll, is what makes
// a rendered row mean that this dispatch rendered it: the wait then cannot
// outrun the fetch behind it, however hard the host is throttling frames.
async function dispatchAndWaitForChoices(commandName) {
  await getOrScheduleUpdatePromise();
  lumine.commands.dispatch(getEditorView(), commandName);
  let symbolsView = getDocumentSymbolsView();
  await conditionPromise(async () => {
    await getOrScheduleUpdatePromise();
    let count = symbolsView.getElement().querySelectorAll("li").length;
    return count > 0 && !symbolsView.selectList.isLoading();
  }, `choices to render for ${commandName}`);
}

// A provider that clears its own cached results does so from a timer it starts
// inside `getDocumentSymbols`, so the invalidation lands some time after the list that
// prompted it has rendered. Wait for the registry to actually be in that state
// rather than for a duration that guesses at it.
function registerRoles(main, provider) {
  if (provider.getDocumentSymbols) main.consumeDocumentSymbolProvider(provider);
  if (provider.searchWorkspaceSymbols) main.consumeWorkspaceSymbolProvider(provider);
  if (provider.getDefinitions) main.consumeDefinitionProvider(provider);
}

function registerProvider(...args) {
  let pkg = lumine.packages.getActivePackage("symbol");
  let main = pkg?.mainModule;
  if (!main) {
    let disposable = lumine.packages.onDidActivatePackage((pack) => {
      if (pack.name !== "symbol") return;
      for (let provider of args) {
        registerRoles(pack.mainModule, provider);
      }
      disposable.dispose();
    });
    // If we let the package lazy-activate the first time a command is invoked,
    // we lose an opportunity to add mock providers. So we should activate it
    // manually.
    lumine.packages.activatePackage("symbol").catch((error) => assert.fail(error));
  } else {
    for (let provider of args) {
      registerRoles(main, provider);
    }
  }
}

describe("symbol", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let symbolsView, activationPromise, editor, directory, mainModule, languageMode, iconRegistration;

  beforeEach(async () => {
    lumine.project.setPaths([temp.mkdirSync("other-dir-"), temp.mkdirSync("symbol-spec-")]);

    directory = lumine.project.getDirectories()[1];

    fs.copySync(path.join(__dirname, "../fixtures", "js"), lumine.project.getPaths()[1]);

    lumine.config.set("symbol.showProviderNames", false);
    lumine.config.set("symbol.showIcons", false);

    activationPromise = lumine.packages.activatePackage("symbol");
    await activationPromise.then((pack) => {
      mainModule = pack.mainModule;
      SymbolListView = createRequire(path.join(pack.path, "package.json"))(
        "./lib/symbol-list-view",
      );
    });
    await lumine.packages.activatePackage("language-javascript");
    globalThis.attachToDOM(getWorkspaceView());
  });

  afterEach(async () => {
    iconRegistration?.dispose();
    await lumine.packages.deactivatePackage("symbol");
  });

  it("keeps an old registration disposable from changing a new package generation", async () => {
    const provider = {
      name: "Persistent backend",
      packageName: "persistent-backend",
      getDocumentSymbolSources: () => [
        {
          id: "persistent-backend",
          name: "Persistent backend",
          shortLabel: "SP",
          score: 1,
          state: "ready",
        },
      ],
      getDocumentSymbols: () => [],
    };
    const oldRegistration = mainModule.consumeDocumentSymbolProvider(provider);
    await lumine.packages.deactivatePackage("symbol");
    await lumine.packages.activatePackage("symbol");
    mainModule = lumine.packages.getActivePackage("symbol").mainModule;
    mainModule.consumeDocumentSymbolProvider(provider);
    oldRegistration.dispose();
    assert.ok(mainModule.registry.broker.providers.document.includes(provider));
  });

  describe("when toggling file symbols", () => {
    beforeEach(async () => {
      lumine.config.set("symbol.providerTimeout", 500);
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = lumine.workspace.getActiveTextEditor();
      languageMode = editor.getBuffer().getLanguageMode();
      if (languageMode.ready) await languageMode.ready;
    });

    it("displays all symbols with line numbers", async () => {
      registerProvider(DummyProvider);
      await activationPromise;
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

      const panelElement = symbolsView.selectListHost.getPanel().getElement();
      const firstPrimaryLine = symbolsView
        .getElement()
        .querySelector("li:first-child .primary-line");
      assert.equal(panelElement.matches("lumine-panel.modal.symbol"), true);
      assert.equal(getComputedStyle(firstPrimaryLine).display, "flex");

      assert.equal(firstPrimaryLine.textContent, "Symbol on Row 1");
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        "Line 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        "Line 13",
      );

      // No icon-related classes should be added when `showIconsInSymbolsView`
      // is false.
      assert.equal(
        symbolsView
          .getElement()
          .querySelector("li:first-child .primary-line")
          .classList.contains("icon"),
        false,
      );
      assert.equal(
        symbolsView
          .getElement()
          .querySelector("li:first-child .primary-line")
          .classList.contains("no-icon"),
        false,
      );
    });

    it("prefills the query field if `prefillSelectedText` is `true`", async (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", true);
      registerProvider(DummyProvider);
      await activationPromise;
      testContext.mock.method(editor, "getSelectedText", () => "Symbol on Row 13");
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 1);

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        "Line 13",
      );

      // The full SelectList model publicly exposes its query TextEditor so we
      // can assert that the prefilled query is selected.
      // This allows the user to start typing and replace the prefilled
      // selection if they didn't mean to prefill the query.
      assert.equal(symbolsView.selectList.getQueryEditor().getSelectedText(), "Symbol on Row 13");
    });

    it("does not use a mini editor's selection as a symbol query", (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", true);
      const miniEditor = lumine.workspace.buildTextEditor({ mini: true });
      const miniElement = lumine.views.getView(miniEditor);
      miniEditor.setText("mini selection");
      miniEditor.selectAll();
      getWorkspaceView().appendChild(miniElement);
      const toggle = testContext.mock.method(mainModule.createProjectView(), "toggle", () => {});
      try {
        lumine.commands.dispatch(miniElement, "symbol:toggle-project-symbols");
        assert.deepEqual(
          toggle.mock.calls.map((call) => call.arguments),
          [[""]],
        );
      } finally {
        miniElement.remove();
        miniEditor.destroy();
      }
    });

    it("limits the symbol query to one line of 4096 UTF-16 units before reading text", (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", true);
      const toggle = testContext.mock.method(mainModule.createProjectView(), "toggle", () => {});
      const seed = "😀".repeat(2048);
      editor.setText(seed + "x\ny");
      const read = testContext.mock.method(editor.getBuffer(), "getTextInRange");
      for (const end of [
        [0, 4097],
        [1, 1],
        [0, 4096],
      ]) {
        editor.setSelectedBufferRange([[0, 0], end]);
        read.mock.resetCalls();
        lumine.commands.dispatch(editor.getElement(), "symbol:toggle-project-symbols");
        const accepted = end[1] === 4096;
        assert.equal(toggle.mock.calls.at(-1).arguments[0], accepted ? seed : "");
        assert.equal(read.mock.callCount(), accepted ? 1 : 0);
      }
    });

    it("does not prefill the query field if `prefillSelectedText` is `false`", async (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", false);
      registerProvider(DummyProvider);
      await activationPromise;
      testContext.mock.method(editor, "getSelectedText", () => "Symbol on Row 13");
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        "Line 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        "Line 13",
      );
    });

    it("does not wait for providers that take too long", async () => {
      registerProvider(VerySlowProvider, DummyProvider);
      await activationPromise;
      assert.equal(mainModule.registry.broker.providers.document.length, 2);
      lumine.commands.dispatch(getEditorView(), "symbol:toggle-file-symbols");

      symbolsView = getDocumentSymbolsView();
      await conditionPromise(async () => {
        await getOrScheduleUpdatePromise();
        let count = symbolsView.getElement().querySelectorAll("li").length;
        return count > 0;
      });

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        "Line 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        "Line 13",
      );
    });

    it("does not report a provider for honoring the timeout we set for it", async (testContext) => {
      // `AbortHonoringProvider` does what the document provider contract asks of a
      // cancelled provider: it stops and comes back with nothing. Cancelling it
      // was our decision, so empty hands are the contract working rather than a
      // provider failing us, and saying otherwise blames it for our own budget.
      registerProvider(AbortHonoringProvider, DummyProvider);
      await activationPromise;
      testContext.mock.method(console, "error");

      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();
      assert.equal(choiceCount(symbolsView), 5);

      // Wait for the moment it gives up rather than sleeping past it.
      await AbortHonoringProvider.answered;
      await getOrScheduleUpdatePromise();

      assert.equal(console.error.mock.callCount(), 0);
    });

    it("ignores symbols that arrive after it has given up on the provider", async () => {
      // `LateProvider` ignores its signal and answers long after the budget has
      // run out — the one way symbols can still show up once the list has been
      // rendered and stored. Taking them would leave the straggler out of order
      // on screen, or invisible until the cached list is served again.
      registerProvider(LateProvider, DummyProvider);
      await activationPromise;

      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();
      assert.equal(choiceCount(symbolsView), 5);

      await LateProvider.answered;
      await getOrScheduleUpdatePromise();

      assert.equal(choiceCount(symbolsView), 5);
      assert.equal(mainModule.registry.cache.get(editor).flat.length, 5);
    });

    it("skips providers that hang while answering getDocumentSymbolSources", async () => {
      // `VerySlowProvider` answers `getDocumentSymbolSources` instantly; only its
      // `getDocumentSymbols` is slow. `HangingProvider` never resolves
      // `getDocumentSymbolSources`, so the broker must time it out and still return the
      // responsive provider rather than waiting forever.
      registerProvider(VerySlowProvider, HangingProvider);
      await activationPromise;
      assert.equal(mainModule.registry.broker.providers.document.length, 2);

      let selected = await mainModule.registry.broker.documentSources(editor);
      let names = selected.map((provider) => provider.name);

      assert.ok(names.includes("Very Slow"));
      assert.ok(!names.includes("Hanging"));
    });

    it("caches tags until the editor changes", async (testContext) => {
      registerProvider(DummyProvider);
      await activationPromise;
      editor = lumine.workspace.getActiveTextEditor();
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();
      await symbolsView.cancel();

      testContext.mock.method(DummyProvider, "getDocumentSymbols");

      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      assert.equal(choiceCount(symbolsView), 5);
      assert.equal(DummyProvider.getDocumentSymbols.mock.callCount(), 0);
      await symbolsView.cancel();

      await editor.save();
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(choiceCount(symbolsView), 5);
      assert.ok(DummyProvider.getDocumentSymbols.mock.callCount() > 0);
      editor.destroy();
      assert.equal(mainModule.registry.cache.get(editor), undefined);
    });

    it("displays a message when no tags match text in mini-editor", async () => {
      registerProvider(DummyProvider);
      await activationPromise;
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");

      symbolsView = getDocumentSymbolsView();
      symbolsView.selectList.getQueryEditor().setText("nothing will match this");

      await conditionPromise(() => symbolsView.getElement().querySelector(".empty-message"));
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.ok(choiceCount(symbolsView) === 0);

      assert.ok(symbolsView.getElement().querySelector(".empty-message").textContent.length > 0);

      symbolsView.selectList.getQueryEditor().setText("");
      await conditionPromise(() => choiceCount(symbolsView) > 0);
      assert.equal(choiceCount(symbolsView), 5);
      assert.equal(symbolsView.getElement().querySelector(".empty-message"), null);
    });

    it("moves the cursor to the selected function", async () => {
      registerProvider(DummyProvider);
      await activationPromise;
      editor = lumine.workspace.getActiveTextEditor();
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
      await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
      symbolsView = getDocumentSymbolsView();

      symbolsView.getElement().querySelectorAll("li")[1].click();
      await conditionPromise(() => editor.getCursorBufferPosition().row === 3);
      // It'll move to the first non-whitespace character on the line.
      assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 0]);
    });

    describe("when there are multiple document providers", () => {
      describe("and none have priority in the user's settings", () => {
        it("prefers the one with the highest score", async (testContext) => {
          registerProvider(DummyProvider, PreferredProvider);
          testContext.mock.method(PreferredProvider, "getDocumentSymbols");
          testContext.mock.method(DummyProvider, "getDocumentSymbols");
          await activationPromise;
          await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
          symbolsView = getDocumentSymbolsView();
          assert.equal(choiceCount(symbolsView), 5);
          assert.ok(DummyProvider.getDocumentSymbols.mock.callCount() > 0);
          assert.equal(PreferredProvider.getDocumentSymbols.mock.callCount(), 0);
        });
      });

      describe("and one is listed in `preferCertainProviders`", () => {
        beforeEach(() => {
          lumine.config.set("symbol.preferCertainProviders", ["symbol-provider-preferred"]);
        });

        it("prefers the one with the highest score (providers listed beating those not listed)", async (testContext) => {
          registerProvider(DummyProvider, PreferredProvider);
          testContext.mock.method(PreferredProvider, "getDocumentSymbols");
          testContext.mock.method(DummyProvider, "getDocumentSymbols");
          await activationPromise;
          await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
          symbolsView = getDocumentSymbolsView();
          assert.equal(choiceCount(symbolsView), 5);
          assert.equal(DummyProvider.getDocumentSymbols.mock.callCount(), 0);
          assert.ok(PreferredProvider.getDocumentSymbols.mock.callCount() > 0);
        });
      });

      describe("and more than one is listed in `preferCertainProviders`", () => {
        beforeEach(() => {
          // Last time we referred to this one by its package name; now we use
          // its human-friendly name. They should be interchangeable.
          lumine.config.set("symbol.preferCertainProviders", [
            "Preferred",
            "symbol-provider-dummy",
          ]);
        });

        it("prefers the one with the highest score (providers listed earlier beating those listed later)", async (testContext) => {
          registerProvider(DummyProvider, PreferredProvider);
          testContext.mock.method(PreferredProvider, "getDocumentSymbols");
          testContext.mock.method(DummyProvider, "getDocumentSymbols");
          await activationPromise;
          await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
          symbolsView = getDocumentSymbolsView();
          assert.equal(choiceCount(symbolsView), 5);
          assert.equal(DummyProvider.getDocumentSymbols.mock.callCount(), 0);
          assert.ok(PreferredProvider.getDocumentSymbols.mock.callCount() > 0);
        });
      });

      describe("and one has a scope-specific `preferCertainProviders` setting", () => {
        beforeEach(() => {
          // Last time we referred to this one by its package name; now we use
          // its human-friendly name. They should be interchangeable.
          lumine.config.set(
            "symbol.preferCertainProviders",
            ["Preferred", "symbol-provider-dummy"],
            { scopeSelector: ".source.js" },
          );

          lumine.config.set("symbol.preferCertainProviders", ["symbol-provider-dummy"]);
        });

        it("prefers the one with the highest score (providers listed earlier beating those listed later)", async (testContext) => {
          registerProvider(DummyProvider, PreferredProvider);
          testContext.mock.method(PreferredProvider, "getDocumentSymbols");
          testContext.mock.method(DummyProvider, "getDocumentSymbols");
          await activationPromise;
          await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
          symbolsView = getDocumentSymbolsView();
          assert.equal(choiceCount(symbolsView), 5);
          assert.equal(DummyProvider.getDocumentSymbols.mock.callCount(), 0);
          assert.ok(PreferredProvider.getDocumentSymbols.mock.callCount() > 0);
        });
      });
    });

    describe("when no symbols are found", () => {
      it("shows the list view with an error message", async () => {
        registerProvider(EmptyProvider);
        await activationPromise;
        lumine.commands.dispatch(getEditorView(), "symbol:toggle-file-symbols");
        await conditionPromise(
          () =>
            !getDocumentSymbolsView()?.selectList.isLoading() &&
            getDocumentSymbolsView()?.getElement().querySelector(".empty-message"),
        );
        symbolsView = getDocumentSymbolsView();

        assert.equal(document.body.contains(symbolsView.getElement()), true);
        assert.ok(choiceCount(symbolsView) === 0);
        const emptyMessage = symbolsView.getElement().querySelector(".empty-message");
        assert.ok(emptyMessage.offsetWidth || emptyMessage.offsetHeight);
        assert.ok(emptyMessage.textContent.length > 0);
        assert.equal(symbolsView.selectList.getLoadingState(), null);
      });
    });

    describe("when symbols can't be generated for a file", () => {
      it("does not show the list view", async () => {
        registerProvider(UselessProvider);
        await activationPromise;
        assert.equal(mainModule.registry.broker.providers.document.length, 1);
        lumine.commands.dispatch(getEditorView(), "symbol:toggle-file-symbols");

        await wait(1000);
        symbolsView = getDocumentSymbolsView();

        // List view should not be visible, nor should it have any options.
        assert.ok(symbolsView.getElement().querySelectorAll("li").length === 0);
        assert.ok(!(symbolsView.getElement().offsetWidth || symbolsView.getElement().offsetHeight));
      });
    });

    describe("when the user has enabled icons in the symbols list", () => {
      beforeEach(() => {
        lumine.config.set("symbol.showIcons", true);
      });

      it("shows icons in the symbols list", async () => {
        registerProvider(DummyProvider);
        await activationPromise;
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();

        assert.equal(symbolsView.selectList.getLoadingState(), null);
        assert.equal(document.body.contains(symbolsView.getElement()), true);
        assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:first-child .primary-line")
            .classList.contains("icon-package"),
          true,
        );
        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:first-child .secondary-line")
            .classList.contains("no-icon"),
          true,
        );

        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:nth-child(2) .primary-line")
            .classList.contains("icon-key"),
          true,
        );
        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:nth-child(3) .primary-line")
            .classList.contains("icon-gear"),
          true,
        );
        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:nth-child(4) .primary-line")
            .classList.contains("icon-tag"),
          true,
        );

        // Simulate lack of icon on a random element.
        assert.equal(
          symbolsView
            .getElement()
            .querySelector("li:nth-child(5) .primary-line")
            .classList.contains("no-icon"),
          true,
        );
      });

      it("routes a provider's explicit icon through the shared name registry", async () => {
        registerProvider(DummyProvider);
        await activationPromise;
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();
        assert.ok(
          symbolsView.getElement().querySelector("li:first-child .icon-package") instanceof
            HTMLElement,
        );

        iconRegistration = lumine.icons.addProvider(
          {
            id: "symbol-spec",
            handles: ["name"],
            usesContext: true,
            iconFor(target) {
              return target.context === "symbol" && target.name === "package"
                ? Icon.classes(["icon-flame"])
                : null;
            },
          },
          { priority: 100 },
        );
        assert.ok(
          symbolsView.getElement().querySelector("li:first-child .icon-flame") instanceof
            HTMLElement,
        );
      });
    });
  });

  describe("when going to definition", () => {
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
    });

    it("opens the definitions already fetched for hyperclick without another provider request", async (testContext) => {
      registerProvider(TaggedProvider);
      editor = lumine.workspace.getActiveTextEditor();
      testContext.mock.method(mainModule.registry, "findDefinitions");
      const range = new (require("lumine").Range)([0, 1], [0, 3]);
      const suggestion = await mainModule
        .provideHyperclick()
        .getSuggestionForWord(editor, "call", range);
      assert.equal(suggestion.range, range);
      await suggestion.callback();
      assert.equal(mainModule.registry.findDefinitions.mock.callCount(), 1);
      assert.equal(getEditor().getPath(), directory.resolve("tagged.js"));
      assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [2, 0]);
    });

    describe("when no definition is found", () => {
      beforeEach(async () => {
        registerProvider(EmptyProvider);
        editor = lumine.workspace.getActiveTextEditor();
      });

      it("doesn't move the cursor", async () => {
        await activationPromise;
        editor.setCursorBufferPosition([0, 2]);
        lumine.commands.dispatch(getEditorView(), "symbol:toggle-project-symbols");
        await wait(100);

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 2]);
      });
    });

    describe("when there is a single matching definition", () => {
      beforeEach(async () => {
        registerProvider(TaggedProvider);
        await lumine.workspace.open(directory.resolve("tagged.js"));
        editor = lumine.workspace.getActiveTextEditor();
      });

      it("moves the cursor to the definition", async (testContext) => {
        editor.setCursorBufferPosition([6, 24]);
        testContext.mock.method(SymbolListView.prototype, "moveToPosition");
        lumine.config.set("editor.scrollZone", [20, 75]);
        const scrollRequests = [];
        const subscription = editor.onDidRequestAutoscroll((request) =>
          scrollRequests.push(request),
        );

        lumine.commands.dispatch(getEditorView(), "symbol:go-to-definition");

        await conditionPromise(() => {
          return SymbolListView.prototype.moveToPosition.mock.callCount() === 1;
        });
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [2, 0]);
        assert.deepEqual(
          scrollRequests.map((request) => request.options.mode),
          [[20, 75]],
        );
        subscription.dispose();
      });
    });

    describe("when there is more than one matching definition", () => {
      beforeEach(async () => {
        registerProvider(TaggedProvider);
        TaggedProvider.mockResultCount = 2;
        TaggedProvider.mockFileName = "other-file.js";
        await lumine.workspace.open(directory.resolve("tagged.js"));
        editor = lumine.workspace.getActiveTextEditor();
        await activationPromise;
      });

      afterEach(() => {
        TaggedProvider.reset();
      });

      it("displays matches and opens the selected match", async (testContext) => {
        editor.setCursorBufferPosition([8, 14]);
        lumine.commands.dispatch(getEditorView(), "symbol:go-to-definition");
        symbolsView = getDocumentSymbolsView();

        await conditionPromise(() => {
          return symbolsView.getElement().querySelectorAll("li").length > 0;
        });

        assert.equal(choiceCount(symbolsView), 2);
        assert.ok(symbolsView.getElement().offsetWidth || symbolsView.getElement().offsetHeight);
        testContext.mock.method(SymbolListView.prototype, "moveToPosition");
        symbolsView.selectList.confirmSelection();

        await conditionPromise(() => {
          return SymbolListView.prototype.moveToPosition.mock.callCount() === 1;
        });

        editor = lumine.workspace.getActiveTextEditor();

        assert.equal(
          lumine.workspace.getActiveTextEditor().getPath(),
          directory.resolve("other-file.js"),
        );

        assert.deepEqual(
          lumine.workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
          [2, 0],
        );
      });
    });
  });

  describe("when returning from definition", () => {
    describe("in the same file", () => {
      beforeEach(async () => {
        registerProvider(TaggedProvider);
        await lumine.workspace.open(directory.resolve("tagged.js"));
        await activationPromise;
        editor = lumine.workspace.getActiveTextEditor();
      });

      it("doesn't do anything when no go-tos have been triggered", async () => {
        editor.setCursorBufferPosition([6, 0]);
        lumine.commands.dispatch(getEditorView(), "symbol:return-from-definition");

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [6, 0]);
      });

      it("returns to the previous row and column", async (testContext) => {
        editor.setCursorBufferPosition([6, 24]);
        editor = lumine.workspace.getActiveTextEditor();
        testContext.mock.method(SymbolListView.prototype, "moveToPosition");
        lumine.commands.dispatch(getEditorView(), "symbol:go-to-definition");

        await conditionPromise(() => {
          return SymbolListView.prototype.moveToPosition.mock.callCount() === 1;
        });

        assert.equal(getEditor(), editor);

        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [2, 0]);
        await lumine.commands.dispatch(getEditorView(), "symbol:return-from-definition");

        assert.equal(SymbolListView.prototype.moveToPosition.mock.callCount(), 1);
        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [6, 24]);
      });
    });

    describe("in a different file", () => {
      beforeEach(async () => {
        registerProvider(TaggedProvider);
        await lumine.workspace.open(directory.resolve("sample.js"));
        await activationPromise;
        editor = lumine.workspace.getActiveTextEditor();
      });

      it("doesn't do anything when no go-tos have been triggered", async () => {
        editor.setCursorBufferPosition([6, 0]);
        lumine.commands.dispatch(getEditorView(), "symbol:return-from-definition");

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [6, 0]);
      });

      it("returns to the previous row and column", async (testContext) => {
        editor.setCursorBufferPosition([6, 24]);
        editor = lumine.workspace.getActiveTextEditor();
        testContext.mock.method(SymbolListView.prototype, "moveToPosition");
        lumine.commands.dispatch(getEditorView(), "symbol:go-to-definition");

        await conditionPromise(() => {
          return SymbolListView.prototype.moveToPosition.mock.callCount() === 1;
        });

        assert.notEqual(getEditor(), editor);

        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [2, 0]);
        const reopen = testContext.mock.method(lumine.workspace, "open");
        await lumine.commands.dispatch(getEditorView(), "symbol:return-from-definition");

        assert.equal(SymbolListView.prototype.moveToPosition.mock.callCount(), 1);
        const [target, options] = reopen.mock.calls.at(-1).arguments;
        assert.equal(target, editor);
        assert.equal(options.searchAllPanes, true);
        assert.equal(options.initialLine, 6);
        assert.equal(options.initialColumn, 24);
        assert.equal(options.signal?.aborted, false);
        assert.equal(getEditor(), editor);
        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [6, 24]);
      });

      it("returns to the saved file after its previous editor has closed", async (testContext) => {
        editor.setCursorBufferPosition([6, 24]);
        editor = lumine.workspace.getActiveTextEditor();
        testContext.mock.method(SymbolListView.prototype, "moveToPosition");
        lumine.commands.dispatch(getEditorView(), "symbol:go-to-definition");

        await conditionPromise(() => {
          return SymbolListView.prototype.moveToPosition.mock.callCount() === 1;
        });

        assert.notEqual(getEditor(), editor);
        let editorPath = editor.getPath();
        let editorId = editor.id;
        await lumine.workspace.getActivePane().destroyItem(editor);

        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [2, 0]);
        await lumine.commands.dispatch(getEditorView(), "symbol:return-from-definition");

        assert.equal(SymbolListView.prototype.moveToPosition.mock.callCount(), 1);

        // Make sure this is a different instance of TextEditor for the same
        // path.
        assert.equal(getEditor().getPath(), editorPath);
        assert.notEqual(getEditor().id, editorId);
        assert.deepEqual(getEditor().getCursorBufferPosition().serialize(), [6, 24]);
      });
    });
  });

  describe("when toggling project symbols", () => {
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = lumine.workspace.getActiveTextEditor();
    });

    it("opens workspace search when no editor is active", async () => {
      editor.destroy();
      registerProvider(DummyProvider);
      lumine.commands.dispatch(getWorkspaceView(), "symbol:toggle-project-symbols");
      await conditionPromise(async () => {
        await getOrScheduleUpdatePromise();
        return getDocumentSymbolsView() && choiceCount(getDocumentSymbolsView()) > 0;
      });
      symbolsView = getDocumentSymbolsView();
      assert.equal(choiceCount(symbolsView), 5);
    });

    it("debounces workspace queries while a user continues typing", async (testContext) => {
      const searches = testContext.mock.fn(
        ((value) => () => {
          return value;
        })([]),
      );
      registerProvider({
        name: "Workspace",
        packageName: "workspace-fixture",
        searchWorkspaceSymbols: searches,
      });
      lumine.commands.dispatch(getWorkspaceView(), "symbol:toggle-project-symbols");
      await conditionPromise(() => searches.mock.callCount() === 1);
      symbolsView = getDocumentSymbolsView();
      const queryEditor = symbolsView.selectList.getQueryEditor();
      queryEditor.setText("a");
      await wait(50);
      queryEditor.setText("ab");
      await wait(100);
      assert.equal(searches.mock.callCount(), 1);
      await conditionPromise(() => searches.mock.callCount() === 2);
      assert.equal(searches.mock.calls.at(-1).arguments[0], "ab");
      assert.ok(
        !searches.mock.calls
          .map((call) => call.arguments)
          .map(([query]) => query)
          .includes("a"),
      );
    });

    it("displays a deferred workspace symbol and resolves its position when opened", async (testContext) => {
      const path = directory.resolve("other-file.js");
      const resolveLocation = testContext.mock.fn(
        ((value) => () => {
          return Promise.resolve(value);
        })({ name: "Deferred target", path, position: [6, 2] }),
      );
      registerProvider({
        name: "Workspace",
        packageName: "workspace-fixture",
        searchWorkspaceSymbols: () => [{ name: "Deferred target", path, resolveLocation }],
      });
      await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
      symbolsView = getDocumentSymbolsView();
      assert.match(
        symbolsView.getElement().querySelector("li .location").textContent,
        /other-file\.js$/,
      );
      assert.equal(resolveLocation.mock.callCount(), 0);
      const item = symbolsView.selectList.getSelectedItem();
      assert.equal(await symbolsView.openSelectedSymbol(item), true);
      assert.equal(resolveLocation.mock.callCount(), 1);
      assert.equal(lumine.workspace.getActiveTextEditor().getPath(), path);
      assert.deepEqual(
        lumine.workspace.getActiveTextEditor().getCursorBufferPosition().serialize(),
        [6, 2],
      );
    });
    it("displays all symbols", async () => {
      registerProvider(DummyProvider);
      await activationPromise;
      await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

      let root = lumine.project.getPaths()[1];
      let resolved = directory.resolve("other-file.js");
      let relative = `${path.basename(root)}${resolved.replace(root, "")}`;

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        `${relative}:1`,
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        `${relative}:13`,
      );
    });

    it("prefills the query field if `prefillSelectedText` is `true`", async (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", true);
      registerProvider(DummyProvider);
      await activationPromise;
      testContext.mock.method(editor, "getSelectedText", () => "Symbol on Row 13");
      await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 1);

      let root = lumine.project.getPaths()[1];
      let resolved = directory.resolve("other-file.js");
      let relative = `${path.basename(root)}${resolved.replace(root, "")}`;

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        `${relative}:13`,
      );
    });

    it("includes results from every workspace provider", async () => {
      registerProvider(DummyProvider);
      registerProvider(SecondDummyProvider);

      await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 10);

      let root = lumine.project.getPaths()[1];
      let resolved = directory.resolve("other-file.js");
      let relative = `${path.basename(root)}${resolved.replace(root, "")}`;

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        `${relative}:1`,
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "(Second) Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        `${relative}:13`,
      );
    });

    it("does not prefill the query field if `prefillSelectedText` is `false`", async (testContext) => {
      lumine.config.set("symbol.prefillSelectedText", false);
      registerProvider(DummyProvider);
      await activationPromise;
      testContext.mock.method(editor, "getSelectedText", () => "Symbol on Row 13");
      await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
      symbolsView = getDocumentSymbolsView();

      assert.equal(symbolsView.selectList.getLoadingState(), null);
      assert.equal(document.body.contains(symbolsView.getElement()), true);
      assert.equal(symbolsView.getElement().querySelectorAll("li").length, 5);

      let root = lumine.project.getPaths()[1];
      let resolved = directory.resolve("other-file.js");
      let relative = `${path.basename(root)}${resolved.replace(root, "")}`;

      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
        "Symbol on Row 1",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
        `${relative}:1`,
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .primary-line").textContent,
        "Symbol on Row 13",
      );
      assert.equal(
        symbolsView.getElement().querySelector("li:last-child .secondary-line").textContent,
        `${relative}:13`,
      );
    });

    describe("when there is only one project", () => {
      beforeEach(() => {
        lumine.project.setPaths([directory.getPath()]);
      });

      it("does not include the root directory's name when displaying the symbol's filename", async () => {
        registerProvider(TaggedProvider);
        await lumine.workspace.open(directory.resolve("tagged.js"));
        await activationPromise;
        assert.equal(getWorkspaceView().querySelector(".symbol"), null);
        await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
        symbolsView = getDocumentSymbolsView();

        assert.equal(choiceCount(symbolsView), 1);

        assert.equal(
          symbolsView.getElement().querySelector("li:first-child .primary-line").textContent,
          "callMeMaybe",
        );
        assert.equal(
          symbolsView.getElement().querySelector("li:first-child .secondary-line").textContent,
          "tagged.js:3",
        );
      });
    });

    describe("when selecting a tag", () => {
      describe("when the file doesn't exist", () => {
        beforeEach(async () => fs.removeSync(directory.resolve("tagged.js")));

        it("doesn't open the editor", async (testContext) => {
          registerProvider(TaggedProvider);
          await activationPromise;
          await dispatchAndWaitForChoices("symbol:toggle-project-symbols");
          symbolsView = getDocumentSymbolsView();

          testContext.mock.method(lumine.workspace, "open");

          symbolsView.getElement().querySelector("li:first-child").click();

          await conditionPromise(() => symbolsView.selectList.getStatus());

          assert.equal(lumine.workspace.open.mock.callCount(), 0);
          const status = symbolsView.selectList.getStatus();
          assert.ok(status.message.length > 0);
          assert.equal(status.type, "error");
        });
      });
    });

    describe("match highlighting", () => {
      beforeEach(async () => {
        await lumine.workspace.open(directory.resolve("sample.js"));
        editor = lumine.workspace.getActiveTextEditor();
        registerProvider(QuicksortProvider);
      });

      it("highlights an exact match", async () => {
        await activationPromise;
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");

        symbolsView = getDocumentSymbolsView();
        await symbolsView.selectList.setQuery("quicksort");
        let resultView = symbolsView.getElement().querySelector(".selected");
        let matches = resultView.querySelectorAll(".character-match");
        assert.equal(matches.length, 1);
        assert.equal(matches[0].textContent, "quicksort");
      });

      it("highlights a partial match", async () => {
        await activationPromise;
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();

        await symbolsView.selectList.setQuery("quick");

        let resultView = symbolsView.getElement().querySelector(".selected");
        let matches = resultView.querySelectorAll(".character-match");
        assert.equal(matches.length, 1);
        assert.equal(matches[0].textContent, "quick");
      });

      it("highlights multiple matches in the symbol name", async () => {
        await activationPromise;
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();

        await symbolsView.selectList.setQuery("quicort");

        let resultView = symbolsView.getElement().querySelector(".selected");
        let matches = resultView.querySelectorAll(".character-match");
        assert.equal(matches.length, 2);
        assert.equal(matches[0].textContent, "quic");
        assert.equal(matches[1].textContent, "ort");
      });
    });

    describe("when quickJumpToSymbol is true", () => {
      beforeEach(async () => {
        await lumine.workspace.open(directory.resolve("sample.js"));
        editor = lumine.workspace.getActiveTextEditor();
        languageMode = editor.getBuffer().getLanguageMode();
        if (languageMode.ready) await languageMode.ready;
      });

      it("jumps to the selected function", async () => {
        registerProvider(DummyProvider);
        await activationPromise;
        editor = lumine.workspace.getActiveTextEditor();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();

        symbolsView.selectList.selectNext();

        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 0]);
      });

      // NOTE: If this test fails, could it have been because you opened the
      // dev tools console? That seems to break it on a reliable basis. Not
      // sure why yet.
      it("restores previous editor state on cancel", async () => {
        lumine.config.set("symbol.prefillSelectedText", false);
        registerProvider(DummyProvider);
        await activationPromise;
        const bufferRanges = [
          [
            [0, 0],
            [0, 3],
          ],
        ];
        editor = lumine.workspace.getActiveTextEditor();
        editor.setSelectedBufferRanges(bufferRanges);

        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();

        symbolsView.selectList.selectNext();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [3, 0]);

        symbolsView.selectListHost.cancel();
        assert.deepEqual(
          editor.getSelectedBufferRanges().map((range) => range.serialize()),
          bufferRanges,
        );
      });
    });

    describe("when quickJumpToSymbol is false", () => {
      beforeEach(async () => {
        lumine.config.set("symbol.quickJumpToFileSymbol", false);
        await lumine.workspace.open(directory.resolve("sample.js"));
      });

      it("won't jump to the selected function", async () => {
        registerProvider(DummyProvider);
        await activationPromise;
        editor = lumine.workspace.getActiveTextEditor();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);

        await dispatchAndWaitForChoices("symbol:toggle-file-symbols");
        symbolsView = getDocumentSymbolsView();
        symbolsView.selectList.selectNext();
        assert.deepEqual(editor.getCursorBufferPosition().serialize(), [0, 0]);
      });
    });
  });
});

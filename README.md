# symbol

Jump to a function, method, or symbol in the current editor or across the project.

File-symbol and definition commands use the editor that received the command, including an inactive split. Definition return history records that same source editor.

Fork of [pulsar-edit/pulsar](https://github.com/pulsar-edit/pulsar) (`packages/symbols-view`).

The hub of the symbol domain: it gathers symbols from every separate document, workspace and definition providers, caches them per editor, and serves them — to its own pickers and, through the `symbol.registry` service, to any other package that wants them.

## Features

- **File symbols**: browse and jump to any symbol in the active editor.
- **Source selection**: choose a document source from the TS or LS status item, keep the choice for one file in the session, or save it for the grammar.
- **Project symbols**: search symbols supplied by active language backends.
- **Go to definition**: navigate to the definition of the symbol under the cursor.
- **Return from definition**: jump back to where you were before following a definition.
- **Pluggable providers**: gather symbols from any package that supplies a symbol provider.
- **Shared registry**: one fetch per editor serves both flat symbol lists and hierarchical trees through the `symbol.registry` service.
- **Hyperclick support**: follow a symbol to its definition with a click.

![Browse the functions and symbols of a JavaScript file.](.github/demo.png)

## Installation

To install `symbol` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/symbol`.

## Commands

Commands available in `lumine-workspace`:

- `symbol:toggle-project-symbols`: search symbols from active language backends,
- `symbol:select-document-source`: choose a source for this file or its grammar,
- `symbol:show-active-providers`: list the symbol providers currently available,
- `symbol:return-from-definition`: return to the position before the last definition jump.

Commands available in `lumine-text-editor:not([mini])`:

- `symbol:toggle-file-symbols`: browse the symbols in the active editor,
- `symbol:go-to-definition`: jump to the definition of the symbol under the cursor.

Commands available in the file-symbol list:

- `symbol:toggle-file-symbols`: close the list without choosing a symbol.

Commands available in `.symbol-source-selector`:

- `symbol:use-document-source`: use the selected source for this file in the current session,
- `symbol:use-document-source-for-grammar`: save the selected source for the grammar.

Commands available in `.symbol`:

- `symbol:open-selected-symbol`: open the selected symbol with its default opener,
- `symbol:open-selected-with`: choose an opener for the symbol's saved local file,
- `symbol:open-selected-external`: open that file in its external application,
- `symbol:show-selected-in-folder`: reveal that file in the system file manager.

## Usage

Left click the source status item to choose its symbol source. Its context menu offers the same selector and the active-provider report, preserving the editor and window shown by the item.

Install [symbol-tree-sitter](https://github.com/lumine-code/symbol-tree-sitter#readme) for symbols from the current buffer, including unsaved changes. A supporting language backend takes precedence in Auto detect.

The status item beside the grammar selector shows the document source, including a successful empty result. Its tooltip names the source. In the selector, Auto detect has a checkmark and its effective source has an icon for automatic selection. Short lists keep their natural provider order. When the list scrolls, the current source appears directly below Auto detect, followed by a separator before the remaining sources. A manual choice has one checkmark. Auto detect tries eligible sources in preference order and falls back after an unavailable, failed or timed-out source. The selector lists language servers only when they support document symbols, while Tree-sitter remains available even when the grammar has no tags. A manual choice uses exactly that source and reports its failure; an unavailable manual source remains visible and disabled. File choices are kept in project storage and update across windows and project switches, and take precedence over grammar settings; saving a grammar choice removes this file's override while preserving overrides belonging to other files. Outline, breadcrumbs and the file-symbol picker share the selected source and cache.

Remote document sources use the configured response timeout. Local Tree-sitter extraction can finish large buffers without that deadline; editing the buffer or changing its source still cancels obsolete work.

A language server serving embedded fragments does not automatically own the host document's outline. Document-source eligibility follows the host grammar, while embedded completion, hover, definitions and workspace search keep their separate routing. See the [language-server guide](https://github.com/lumine-code/ide/blob/master/docs/language-servers.md) for setup.

Workspace symbols and definitions require a backend supporting the corresponding feature. Workspace search combines already-active backends, including closed files in projects they have loaded; searching does not launch additional servers or index source files itself.

Selection-based query prefills use only the last selection, require one buffer line and accept at most 4,096 UTF-16 units. Larger selections leave the query unfilled instead of reading the selected document into the picker.

## Services

- `launcher`: consumed to choose an opener for a symbol's local file.
- `open-external`: consumed to open a symbol's local file in its default application or reveal it in the file manager.
- [`symbol.document-provider`](docs/symbol.document-provider.md): consumed to obtain symbols for the current buffer.
- [`symbol.workspace-provider`](docs/symbol.workspace-provider.md): consumed to search active language backends.
- [`symbol.definition-provider`](docs/symbol.definition-provider.md): consumed to resolve definitions.
- [`symbol.registry`](docs/symbol.registry.md): provided to serve aggregated, cached symbols to other packages.
- `hyperclick.provider`: provided to let you follow a symbol to its definition with a click.
- `status-bar`: consumed to show the current document source and open its selector.
- `background-tips.provider`: provided to explain symbol navigation and source selection.

## Customization

Restyle the symbols list by adding CSS to your `styles.css`. For example, to enlarge the entries and loosen their spacing:

```css
.symbol .list-group li {
  font-size: 14px;
  padding: 6px 10px;
}
```

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!

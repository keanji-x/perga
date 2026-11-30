# Style boundary tools

These checks make cascade boundaries observable: `entry.css` supplies the only layer order, PostCSS AST traversal rejects rules outside known layers, CodeMirror exceptions stay scoped by their rightmost compound selector, and extracted global classes must equal the manifest in both directions.

Path ownership must always use anchored prefixes, never substring matching such as `includes`.

`npm run lint:css` runs standard Stylelint checks. The repository audit rejects
unlayered rules; the retired empty exception list and its no-op plugin are removed.
The two local aggregate imports in entry.css are inspected at their top-level
layer positions. All other imports still require an explicit layer.
The sole systems CSS Module, `workspace-file-view.module.css`, belongs to the
shared file content renderer in `systems/fs-viewers` and must declare `@layer ui`.
Only `workspace-file-view.tsx` may import it from the systems layer. Allowing its
whole directory would silently admit unrelated systems modules and imports.

The runtime page is a harness, not a full-site scan. It deliberately injects one unlayered `<style>` rule so the test proves the audit fails when runtime CSS escapes the layer system. The audit function also checks readable `document.styleSheets` and `[style]` elements.

## Known escapes

- Cross-origin stylesheets can deny `cssRules`; this is reported but the harness cannot inspect their contents.
- Dynamic selector construction outside CSS and semantic selector/property exception ownership need separate architecture rules and the P8b manifests.
- The lightweight selector lexer supports ordinary CSS class identifiers but does not decode escaped identifiers.
- Runtime text/CSSOM de-duplication canonicalizes comments, whitespace, and trailing semicolons only; other formatting differences can duplicate a report, but cannot hide one.
- Nested named layers inherit their top-level parent (for example `@layer ui { @layer alien {} }` belongs to `ui`); accepting the parent name is intentional because the entry order governs top-level layers.
- Unlayered exception files waive only the requirement that rules belong to a layer; layer statements and layered imports must still name a layer from the entry order.
- ID selectors are rejected only when unlayered. A selector such as `@layer ui { #some-id {} }` is allowed; the DOM-locator gate is concerned with runtime class lookup, not layered CSS specificity.
- The production build cascade-order gate (`vite-cascade-order.ts`, run during `vite build`) inspects `<link rel="stylesheet">` and inline `<style>` tags in built `web/dist/index.html` and verifies top-level `@layer` registration order; runtime JS-injected `<style>` tags, dynamically appended stylesheets, unlayered selectors, and unbundled external `@import` contents remain covered by `auditStyleRepository` / `auditRuntimeStyles`.

## Stage 2 connection

After a runnable application exists, call `auditRuntimeStyles` from Playwright on every routed page and relevant theme/state combination. Feed real `entry.css`, the named unlayered exception files, and the P8b global-class manifest into the static/build audit in CI.

The repository audit rejects both undeclared unlayered declarations and unused manifest entries, so the exception set remains bidirectional when the first exception is introduced.
## CSS source-entry syntax matrix

| Form axis | Covered syntax |
| --- | --- |
| `static-import` | Static side-effect or binding `import` |
| `re-export` | `export ... from` |
| `dynamic-import` | Nested, conditional, or awaited `import()` |
| `commonjs-require` | Nested or top-level `require()` |
| suffix `plain` | A pathname ending in `.css` |
| suffix `query` | A `.css?inline` Vite request |
| suffix `fragment` | A `.css#fragment` request |
| suffix `query-fragment` | A `.css?inline#fragment` request |
| suffix `raw` | A `.css?raw` Vite request |

The fixture keys and `CSS_SOURCE_ENTRY_FORMS` are asserted equal in both directions across the full 4 × 5 product, so adding or dropping a recognized source-entry form or suffix requires an explicit table and test update.

## data-* attribute source matrix

| Form | Result |
| --- | --- |
| JSX literal attribute | Checked |
| JSX spread with a literal key | Checked |
| Object literal with a literal key | Checked |
| Computed static string | Checked |
| Computed no-substitution template | Checked |
| `setAttribute` with a static string | Checked |
| Variable key | Known static-analysis escape |

Every row has one fixture. Its keys and `DATA_ATTRIBUTE_SOURCE_FORMS` are asserted equal in both directions; the variable-key row explicitly locks the static-analysis boundary instead of silently falling outside the table.

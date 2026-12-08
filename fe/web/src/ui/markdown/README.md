# Markdown presentation

`MarkdownBlocks` renders an already sanitized Markdown AST. The caller owns parsing,
raw HTML policy, destination admission, image loading and heading identity. Callback
outputs are rendered as React content; the component does not infer application
routes or workspace access. Existing callers keep their own heading and image
presentation while sharing block, inline, code and formula rendering.

Math uses KaTeX with untrusted commands disabled and expansion and size bounds.
Invalid expressions remain visible as source. The resulting HTML is produced by
KaTeX rather than interpolating Markdown source into the DOM directly. Display
math scrolls horizontally when it is wider than the available reading column.
`MathCopy` / `installMathCopy` intercepts document `copy` events containing
rendered `[data-nc-math]` nodes and replaces them with editable TeX from KaTeX's
MathML annotation.

Callers provide heading IDs when their surface needs navigation anchors. The
report and conversation each retain their own existing heading identity policy.

The conversation opts in to an action that copies each table as tab-separated
plain text. The action stays outside the table's horizontal scroll area.

Mermaid fences and `html preview` / `svg preview` fences open in Preview mode.
`html-preview` and `svg-preview` are aliases. Plain `html` and `svg` fences
open in Source mode and return to Source when their code changes. Both modes
share Copy code. Fences over 65,536 characters and presentations with
`codePreviews: false` use the ordinary source renderer.
Report hover cards and inert report prose use source-only presentation.

Mermaid loads on demand in strict mode. It rejects diagrams with external image
nodes, actor icons, or CSS resource references before rendering, and sanitizes
the SVG before display.
If an edit fails to render, the last valid diagram stays visible with a status
notice.

HTML runs inside an iframe with `sandbox="allow-scripts"`. The opaque origin
blocks access to the embedding page's DOM, cookies, and storage. The sandbox
also blocks top navigation, popups, forms, and modals. The initial `srcdoc` CSP
blocks network subresources, including fetch, XHR, WebSockets, and external
scripts, images, stylesheets, fonts, media, objects, and frames. The policy also
blocks base URLs and form submissions. Inline scripts and styles and the
listed data and blob resources can run or display locally.

Browsers have no shipped CSP `navigate-to` directive. A preview can navigate
its own frame, and the destination remains inside the opaque sandbox. Theme
and height bridging is scoped to the initial document. Workspace HTML served
by `/files/raw` uses the same sandbox and subresource boundary.

SVG previews display self-contained images. Sanitization preserves local `#`
references such as gradients and `<use href="#shape">` and strips external URLs
and embedded `data:` sub-images. Browsers disable scripts and external resource
loads in image documents.

# Frontend dependency patches

`npm ci` applies these patches through `postinstall`. The patched versions are pinned in `package.json`.

- `micromark-extension-gfm-autolink-literal` recognizes Unicode punctuation as a bare-link boundary during tokenization, including in the development build.
- `mdast-util-gfm-autolink-literal` applies the same boundary during fallback linkification and leaves trailing Markdown markers outside the link.

The approach follows the [DeepSeek Harness dependency patches](https://github.com/deepseek-ai/deepseek-harness/commit/ca40dc544e1734ea1da6984e4d06d75ed40d11d9). Recheck both patches together when updating either package. The autolink regression cases in `core/markdown/autolink.test.ts` cover both paths.

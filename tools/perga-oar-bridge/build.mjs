import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);

await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: "dist/perga-oar-bridge.mjs",
  external: ["@cursor/sdk", "@earendil-works/pi-durable", "@earendil-works/chord"],
  banner: {
    js: "import { createRequire as __pergaCreateRequire } from 'node:module'; const require = __pergaCreateRequire(import.meta.url);",
  },
  plugins: [{
    name: "jsonc-parser-esm",
    setup(build) {
      // Its UMD factory calls require through a parameter, hiding the relative imports from esbuild.
      build.onResolve({ filter: /^jsonc-parser$/ }, ({ resolveDir }) => {
        const manifest = require.resolve("jsonc-parser/package.json", { paths: [resolveDir] });
        const { module: entry } = JSON.parse(readFileSync(manifest, "utf8"));
        if (typeof entry !== "string" || !entry.trim()) {
          throw new Error('jsonc-parser/package.json must declare a non-empty "module" entry for the OAR bridge bundle');
        }
        return { path: resolve(dirname(manifest), entry) };
      });
    },
  }],
});

import { markdownRuntimeAliases } from './tools/architecture/markdown-runtime-resolution.ts';
import { execFileSync } from 'node:child_process';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';

import { defineConfig, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';

import { pdfAssets } from './tools/pdf/vite-assets.ts';
import { pwaManifestLink } from './tools/pwa/vite-plugin.ts';
import { cascadeLayerOrderPlugin } from './tools/styles/vite-cascade-order.ts';
import { OPTIMIZED_DEPENDENCIES } from './tools/vitest/optimized-dependencies.ts';

const apiProxyTarget = process.env.FE_API_PROXY_TARGET ?? 'http://127.0.0.1:4041';
const devPort = Number(process.env.FE_DEV_PORT ?? 5180);
const devHost = process.env.FE_DEV_HOST ?? 'localhost';

// Perga rejects cookie-authenticated writes and WS upgrades whose Origin is not
// its own (#1780). A page served by this dev server is presented as the proxy
// target; any other Origin is forwarded unchanged so Perga still rejects it.
const apiProxyOrigin = new URL(apiProxyTarget).origin;
function presentOwnOriginAsTarget(proxyReq: ClientRequest, req: IncomingMessage): void {
  if (req.headers.origin === `http://${req.headers.host}`) {
    proxyReq.setHeader('origin', apiProxyOrigin);
  }
}

let webCommit: string | null = null;
try {
  const [prefix, commit] = execFileSync('git', ['rev-parse', '--show-prefix', 'HEAD'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trimEnd().split(/\r?\n/);
  // A source archive may be inside a different Git worktree.
  if (prefix === '') webCommit = commit ?? null;
} catch {
  // Builds from source archives may lack Git metadata.
}

// This repository builds the web client.
type Platform = 'web';
interface PlatformDelivery {
  /** Relative to `root`; `false` copies no public files. */
  readonly publicDir: string | false;
  readonly plugins: () => PluginOption[];
  readonly target: string | undefined;
}
const entryCssPath = fileURLToPath(new URL('./web/src/styles/entry.css', import.meta.url));
const PLATFORMS: Readonly<Record<Platform, PlatformDelivery>> = Object.freeze({
  web: Object.freeze({
    publicDir: 'public',
    plugins: () => [react(), pwaManifestLink(), cascadeLayerOrderPlugin(entryCssPath), pdfAssets()],
    target: undefined,
  }),
});

// Refuse unsupported build modes explicitly.
const PLATFORM_BY_MODE: Readonly<Record<string, Platform>> = Object.freeze({
  development: 'web',
  production: 'web',
});
function platformFor(mode: string): PlatformDelivery {
  if (!Object.hasOwn(PLATFORM_BY_MODE, mode)) {
    throw new Error(`Unknown Vite mode "${mode}"; expected one of: ${Object.keys(PLATFORM_BY_MODE).join(', ')}`);
  }
  return PLATFORMS[PLATFORM_BY_MODE[mode]];
}

export default defineConfig(({ mode }) => {
  const platform = platformFor(mode);
  return {
    // `vite <root>` resolves its config file *inside* that root, so passing the
    // root on the command line silently dropped this file — and the React plugin
    // with it. Declaring the root here keeps dev and build on this config.
    root: 'web',
    base: '/',
    publicDir: platform.publicDir,
    build: {
      target: platform.target,
      // Keep all CSS in one bundle to avoid split chunk stylesheets; `cascadeLayerOrderPlugin`
      // restores and verifies the authoritative `@layer` preamble against LightningCSS elision
      // and single-bundle concatenation order.
      cssCodeSplit: false,
    },
    plugins: platform.plugins(),
    resolve: {
      alias: markdownRuntimeAliases(),
      dedupe: ['react', 'react-dom'],
    },
    optimizeDeps: {
      include: [...OPTIMIZED_DEPENDENCIES],
    },
    define: {
      __NC_WEB_COMMIT__: JSON.stringify(webCommit),
    },
    server: {
      host: devHost,
      port: devPort,
      strictPort: true,
      proxy: {
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
          ws: true,
          configure: (proxy) => {
            proxy.on('proxyReq', presentOwnOriginAsTarget);
            proxy.on('proxyReqWs', presentOwnOriginAsTarget);
          },
        },
      },
    },
  };
});

import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import type { Plugin } from 'vite';

const mime = Object.freeze({
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.icc': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.js': 'text/javascript',
});

/** Keep PDF.js resources out of JS chunks and let the worker request them as needed. */
export function pdfAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  async function assets() {
    return (await Promise.all(['cmaps', 'standard_fonts', 'wasm', 'iccs'].map(async directory =>
      (await readdir(join(root, directory))).map(name => ({
        file: join(root, directory, name),
        url: `/pdfjs/${directory}/${name}`,
        type: mime[extname(name) as keyof typeof mime],
      })),
    ))).flat().filter(asset => asset.type !== undefined);
  }

  return {
    name: 'perga-pdf-assets',
    async configureServer(server) {
      const files = new Map((await assets()).map(asset => [asset.url, asset]));
      server.middlewares.use((request, response, next) => {
        const asset = files.get(request.url?.split('?')[0] ?? '');
        if (asset === undefined || (request.method !== 'GET' && request.method !== 'HEAD')) return next();
        void readFile(asset.file).then(bytes => {
          response.setHeader('Content-Type', asset.type);
          response.end(bytes);
        }, next);
      });
    },
    async generateBundle() {
      for (const asset of await assets()) {
        this.emitFile({ type: 'asset', fileName: asset.url.slice(1), source: await readFile(asset.file) });
      }
    },
  };
}

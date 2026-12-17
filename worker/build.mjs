import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

export async function buildWorker(entryPoint = 'worker/index.ts', outfile = 'worker/dist/index.mjs') {
  await mkdir(dirname(outfile), { recursive: true });
  await copyFile(
    'worker/generated/prisma/internal/query_compiler_fast_bg.wasm',
    resolve(dirname(outfile), 'query_compiler_fast_bg.wasm'),
  );
  await build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    conditions: ['workerd'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire('/worker/index.js');" },
    plugins: [{
      name: 'prisma-compiled-wasm',
      setup(builder) {
        builder.onResolve({ filter: /query_compiler_fast_bg\.wasm\?module$/ }, () => ({
          path: './query_compiler_fast_bg.wasm',
          external: true,
        }));
      },
    }, {
      name: 'worker-service-compat',
      setup(builder) {
        builder.onResolve({ filter: /^@nestjs\/common$/ }, () => ({
          path: resolve('worker/finance/nest-common.ts'),
        }));
        builder.onResolve({ filter: /^pdfkit$/ }, () => ({
          path: resolve('node_modules/pdfkit/js/pdfkit.standalone.js'),
        }));
        builder.onResolve({ filter: /^\.\.\/database\/database\.js$/ }, (args) => {
          if (!/src[\\/](?:invoices|payments|calendar)[\\/]/.test(args.importer)) return;
          return { path: resolve('worker/finance/database-token.ts') };
        });
      },
    }],
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await buildWorker();

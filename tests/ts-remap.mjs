// Remap `./x.js` specifiers inside TypeScript sources to `./x.ts` so that
// node:test can import the un-transpiled sources directly (type stripping).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js') && context.parentURL) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const ts = path.resolve(parentDir, specifier).replace(/\.js$/, '.ts');
    if (existsSync(ts)) return next(pathToFileURL(ts).href, context);
  }
  return next(specifier, context);
}

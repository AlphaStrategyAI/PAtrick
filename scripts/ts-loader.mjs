import { registerHooks } from 'node:module';

// The repository uses JS specifiers in TypeScript ESM sources; map them to .ts on native Node.
const repository = new URL('../', import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'ERR_MODULE_NOT_FOUND' &&
        context.parentURL?.startsWith(repository) &&
        !context.parentURL.includes('/node_modules/') &&
        specifier.startsWith('.') &&
        specifier.endsWith('.js')
      ) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
      throw error;
    }
  },
});

import ResolverImport from '@forge/resolver';
import { base, receipts, decisionHandlers } from '../runtime.js';

// @forge/resolver is CommonJS with its class at exports.default. In a "type": "module" package the default
// import can arrive as the whole exports object, which made `new Resolver()` fail at runtime with
// "is not a constructor". Accept either shape.
const Resolver = typeof ResolverImport === 'function' ? ResolverImport : ResolverImport.default;

const handlers = { ...base, ...receipts, ...decisionHandlers };
const resolver = new Resolver();

for (const [name, fn] of Object.entries(handlers)) {
  resolver.define(name, ({ payload, context }) => fn(payload ?? {}, context ?? {}));
}

export const handler = resolver.getDefinitions();

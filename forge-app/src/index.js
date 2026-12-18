export { handler } from './resolvers/index.js';
export { listReceipts, getReceipt, checkDelivery, checkClaim, investigateGap } from './rovo/index.js';

import { runMonitor } from './runtime.js';
export const monitor = async () => {
  try {
    await runMonitor();
  } catch (e) {
    console.error('monitor failed', e instanceof Error ? e.message : String(e));
  }
};

import { AsyncLocalStorage } from 'node:async_hooks';

const ownerCanary = new AsyncLocalStorage<true>();

export function withOwnerCanarySpend<T>(run: () => T): T {
  return ownerCanary.run(true, run);
}

export function ownerCanarySpendActive(): boolean {
  return ownerCanary.getStore() === true;
}

/** Managed stages still need their own validated permit and durable reservation. */
export function requireManagedOwnerCanarySpend(managed = false): void {
  if (ownerCanarySpendActive() && !managed) throw new Error('owner_canary_unmanaged_ai');
}

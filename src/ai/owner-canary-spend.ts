import { AsyncLocalStorage } from 'node:async_hooks';

type MetaSpend = {
  businessId: number;
  requestKey: string;
  current: () => Promise<boolean>;
  failed: boolean;
};

const ownerCanary = new AsyncLocalStorage<true | MetaSpend>();

export function withOwnerCanarySpend<T>(run: () => T): T {
  return ownerCanary.run(true, run);
}

export function ownerCanarySpendActive(): boolean {
  return ownerCanary.getStore() !== undefined;
}

export function withMetaOwnerCanarySpend<T>(
  evidence: Readonly<Omit<MetaSpend, 'failed'>>, run: () => T,
): T {
  return ownerCanary.run({ ...evidence, failed: false }, run);
}

function metaSpend(): MetaSpend | undefined {
  const scope = ownerCanary.getStore();
  return scope === true ? undefined : scope;
}

export function metaOwnerCanarySpendActive(): boolean {
  return metaSpend() !== undefined;
}

export function assertMetaCanarySpendKey(businessId: number, requestKey: string, projectId?: string): void {
  const scope = metaSpend();
  if (scope && (scope.failed || scope.businessId !== businessId || scope.requestKey !== requestKey ||
      !projectId || !/^proj_[A-Za-z0-9_-]+$/u.test(projectId))) {
    scope.failed = true;
    throw new Error('meta_canary_spend_authority');
  }
}

export async function assertMetaCanaryDispatchCurrent(): Promise<void> {
  const scope = metaSpend();
  if (scope && (scope.failed || !await scope.current() || scope.failed)) {
    scope.failed = true;
    throw new Error('meta_canary_binding_changed');
  }
}

/** Delivery authority for an unpaid reply under the Meta owner scope: the same exact binding, 24-hour event window and intake
 * deadline proof as dispatch. Independent of `failed`, which only refuses further paid stages; false outside a Meta scope. */
export async function metaCanaryDeliveryCurrent(): Promise<boolean> {
  const scope = metaSpend();
  return scope ? await scope.current() : false;
}

export function metaOwnerCanaryPaidStageFailed(): boolean {
  return metaSpend()?.failed === true;
}

export function failMetaCanaryPaidStage(): void {
  const scope = metaSpend();
  if (scope) scope.failed = true;
}

export async function runMetaCanaryPaidStage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    failMetaCanaryPaidStage();
    throw error;
  }
}

/** Managed stages still need their own validated permit and durable reservation. */
export function requireManagedOwnerCanarySpend(managed = false): void {
  if (ownerCanarySpendActive() && !managed) throw new Error('owner_canary_unmanaged_ai');
}

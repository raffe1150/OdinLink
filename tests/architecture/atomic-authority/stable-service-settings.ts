import { randomUUID } from 'node:crypto';
import { reconcileServiceSettings as reconcile, type Selector } from '../../../src/business/stable-service-settings';

export { bindDashboardService, type StableService } from '../../../src/business/stable-service-settings';

export function reconcileServiceSettings(tenant: number, stored: Parameters<typeof reconcile>[1],
  submitted: Parameters<typeof reconcile>[2], normalized: Parameters<typeof reconcile>[3],
  removed: readonly Selector[] = [], allocateId: () => string = randomUUID) {
  return reconcile(tenant, stored, submitted, normalized, removed, allocateId);
}

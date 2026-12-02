import assert from 'node:assert/strict';
import test from 'node:test';
import { matchConfiguredServiceRequest } from '../../../src/ai/direct-service-planning';
import { bookingServiceIdentity, currentDashboardServices, currentSettingsNormalizer, type EditableService } from './settings-normalizer.test-helper';
import { bindDashboardService, reconcileServiceSettings } from './stable-service-settings';

const normalizer = currentSettingsNormalizer();
const known = { id: 'consultation', name: 'Video Consultation', aliases: ['Online Visit'], service_aliases: ['Remote Visit'],
  durationMinutes: 45, price: 700, currency: 'SEK', active: true };
const legacy = { name: 'Skin Assessment', durationMinutes: 30, price: null, currency: 'SEK', active: true };
const foreign = { ...known, id: 'foreign-service', businessId: 99 };
type DashboardEdit = EditableService & {
  id?: string; legacyName?: string; businessId?: number; serviceId?: string | number; aliases?: readonly string[];
};
const normalize = (rows: readonly DashboardEdit[]) => normalizer({ services: rows });
const save = (stored: Parameters<typeof reconcileServiceSettings>[1], rows: Parameters<typeof normalize>[0],
  removed?: Parameters<typeof reconcileServiceSettings>[4]) => {
  let index = 0;
  return reconcileServiceSettings(77, stored, rows as Parameters<typeof reconcileServiceSettings>[2], normalize(rows), removed,
    () => `issued-${++index}`);
};

test('dashboard read retains the stable selector before legacy editable-field normalization', () => {
  const submitted = [{ ...known, price: 800 }];
  const actual = normalize(submitted);
  const dashboard = currentDashboardServices()({ services: [known] });
  assert.equal(dashboard[0].id, known.id);
  assert.equal(actual[0].price, 800);
  assert.deepEqual(Object.keys(actual[0]).sort(), ['active', 'currency', 'durationMinutes', 'name', 'price']);
});

test('server-owned ID and aliases survive dashboard-style edits, renaming and reordering', () => {
  const submitted = [{ ...legacy, legacyName: legacy.name, name: 'Skin Review' }, {
    ...known, name: 'Video Review', price: 725.5, currency: 'EUR', durationMinutes: 55, active: false, aliases: ['client-injected'],
  }];
  const output = save([known, legacy], submitted);
  assert.deepEqual(output, [{ ...legacy, name: 'Skin Review', id: 'issued-1' },
    { ...known, name: 'Video Review', price: 725.5, currency: 'EUR', durationMinutes: 55, active: false }]);
  assert.deepEqual(save(output, output), output);
  const oldClient = output.map(({ id, ...editable }) => editable);
  assert.deepEqual(save(output, oldClient), output);
  const matching = save([known], [{ ...known, price: 750 }]);
  assert.equal(matchConfiguredServiceRequest('How much does Video Consultation cost?', 77, matching, true)?.outcome, 'matched');
  assert.equal(matching[0].durationMinutes, 45);
});

test('adopts idless records once, allocates new records server-side, and requires explicit removal', () => {
  const [adopted] = save([legacy], [{ ...legacy, price: 600 }]);
  assert.equal(adopted.id, 'issued-1');
  assert.deepEqual(save([adopted], [adopted]), [adopted]);
  assert.deepEqual(save([known, legacy], [known], [{ legacyName: legacy.name }]), [known]);
  assert.deepEqual(save([known], [], [{ id: known.id }]), []);
  assert.equal(save([], [legacy])[0].id, 'issued-1');
  assert.throws(() => save([known, legacy], [known]), /unacknowledged_service_removal/);
  const renamedLegacy = { ...legacy, name: 'Different Service' };
  assert.throws(() => save([legacy], [renamedLegacy]), /unacknowledged_service_removal/);
});

test('rejects foreign, fabricated and duplicate IDs, name collisions, wrong selectors and unsafe stored catalog', () => {
  const duplicate = { ...known, name: 'Different Service' };
  const collision = { ...known, name: legacy.name };
  assert.throws(() => save([known], [foreign]), /invalid_service_owner/);
  assert.throws(() => save([known], [{ ...known, id: foreign.id }]), /unknown_submitted_service_id/);
  assert.throws(() => save([known], [known, duplicate]), /service_reused_or_removed/);
  assert.throws(() => save([known, legacy], [collision], [{ legacyName: legacy.name }]), /service_rename_collides/);
  const wrongLegacySelector = { ...legacy, legacyName: known.name };
  assert.throws(() => save([known], [wrongLegacySelector]), /legacy_selector_requires_idless_service/);
  assert.throws(() => save([foreign], [foreign]), /foreign_stored_service/);
  assert.throws(() => save([known, duplicate], [known]), /invalid_stored_service_id/);
  assert.throws(() => save([known], [known], [{ id: known.id }]), /service_reused_or_removed/);
});

test('candidate dashboard binding and real booking identity lookup retain legacy identifier spellings on rename', () => {
  const ident = bookingServiceIdentity();
  const existing = { ...known, id: undefined, serviceId: known.id, businessId: 77 };
  const existingLookup = ident.findCatalogServiceByIdentity({ businessId: 77, services: [existing] }, existing.name, known.id);
  assert.ok(existingLookup);
  const fromDashboard = bindDashboardService(existing, currentDashboardServices()({ services: [existing] })[0]);
  const renamed = save([existing], [{ ...fromDashboard, name: 'Video Review' }]);
  assert.equal(renamed[0].serviceId, known.id);
  assert.equal(renamed[0].businessId, 77);
  const after = ident.findCatalogServiceByIdentity({ businessId: 77, services: renamed }, existing.name, known.id);
  assert.ok(after);
  assert.equal(after.name, 'Video Review');
  assert.ok(ident.sameCatalogService(existingLookup, after));
  const nonbookable = { ...existing, bookable: false };
  const saved = save([nonbookable], [{ ...fromDashboard, name: 'Remote Review' }]);
  assert.equal(saved[0].bookable, false);
  assert.equal(ident.findCatalogServiceByIdentity({ businessId: 77, services: saved }, saved[0].name, known.id), null);
  assert.throws(() => save([{ ...existing, service_id: 'unrelated' }], [fromDashboard]), /invalid_stored_service_id/);
});

test('idless dashboard adoption supplies the prior label while keeping historical name-based booking lookup', () => {
  const fromDashboard = bindDashboardService(legacy, currentDashboardServices()({ services: [legacy] })[0]);
  assert.deepEqual(fromDashboard, { ...legacy, legacyName: legacy.name });
  const result = save([legacy], [fromDashboard]);
  const lookup = bookingServiceIdentity().findCatalogServiceByIdentity;
  assert.equal(lookup({ businessId: 77, services: result }, legacy.name)?.id, result[0].id);
});

test('numeric legacy IDs keep the booking lookup identity when normalized into the editable catalog', () => {
  const numeric = { ...known, id: 713, service_id: 713 };
  const display = currentDashboardServices()({ services: [numeric] })[0];
  assert.equal(display.id, '713');
  assert.equal(save([numeric], [display])[0].id, '713');
  assert.equal(save([numeric], [display])[0].service_id, 713);
});

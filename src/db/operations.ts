import { getDB, type UserProtocol, type ScheduledDose, type DoseLog, type Vial, type HealthMarker, type DeletionRecord } from './schema';
import type { UserName } from '../data/users';
import { USERS } from '../data/users';
import { filterByOwner, type ViewFilter } from '../context/ownerFilter';
import { format } from 'date-fns';
import { planDoseDedupe } from '../utils/dedupeDoses';
import { generateSchedule } from '../utils/scheduleEngine';
import { cycleTotalWeeks } from '../utils/cycleForm';
import type { Cycle } from '../utils/cycle';
import { suspendSync, resetSyncCursor } from './sync';

function genId(): string {
  return crypto.randomUUID();
}

/** Ledger entry for a just-deleted record so cloud sync pushes an explicit
 *  tombstone (see db/sync.ts). Must run inside the same tx as the delete. */
function ledgerEntry(kind: DeletionRecord['kind'], id: string): DeletionRecord {
  return { id, kind, deletedAt: new Date().toISOString() };
}

interface VialStore {
  index(name: 'by-peptide'): { getAll(key: string): Promise<Vial[]> };
  put(value: Vial): unknown;
}

/** Draws down one dose from the active vial for a peptide, on an
 *  already-open vials store — shared by decrementVialDose (own transaction)
 *  and logDose (same tx as the doseLogs/scheduledDoses writes, so a thrown
 *  error can never leave inventory desynced from logged history). */
async function drawDownVial(store: VialStore, peptideId: string, owner?: UserName): Promise<void> {
  const vials = await store.index('by-peptide').getAll(peptideId);
  const active = vials.find(
    v => v.status === 'active' && v.dosesRemaining > 0 && (!owner || v.owner === owner),
  );
  if (active) {
    const remaining = active.dosesRemaining - 1;
    void store.put({
      ...active,
      dosesRemaining: remaining,
      status: remaining <= 0 ? 'empty' : 'active',
      updatedAt: new Date().toISOString(),
    });
  }
}

// --- Protocols ---

export async function saveProtocol(protocol: Omit<UserProtocol, 'id' | 'createdAt' | 'updatedAt'>): Promise<UserProtocol> {
  const db = await getDB();
  const full: UserProtocol = {
    ...protocol,
    id: genId(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await db.put('protocols', full);
  return full;
}

export async function updateProtocol(id: string, updates: Partial<UserProtocol>): Promise<void> {
  const db = await getDB();
  const existing = await db.get('protocols', id);
  if (!existing) return;
  await db.put('protocols', { ...existing, ...updates, updatedAt: new Date().toISOString() });
}

/** Rebuild a protocol's upcoming doses from its settings (start date, doses, cycles, breaks). Logged, skipped and
 *  missed doses are never touched. The caller stores the protocol itself afterwards. */
export async function rebuildUpcomingDoses(proto: UserProtocol): Promise<void> {
  // Regenerate the full schedule from the start date so titration week-alignment is preserved, then keep only the
  // upcoming portion.
  const fullDoses = proto.doses.flatMap(d =>
    generateSchedule({
      peptideId: d.peptideId,
      dose: d.dose,
      unit: d.unit,
      frequency: d.frequency,
      customFrequencyDays: d.customFrequencyDays,
      daysOfWeek: d.daysOfWeek,
      timesPerDay: d.timesPerDay,
      timeOfDay: d.timeOfDay,
      startDate: proto.startDate,
      durationWeeks: d.durationWeeks ?? proto.durationWeeks,
      schedulePhases: d.schedulePhases,
      protocolBreaks: proto.breaks,
      protocolId: proto.id,
      cycle: d.cycle,
    })
  );
  const today = format(new Date(), 'yyyy-MM-dd');
  const slot = (d: Pick<ScheduledDose, 'peptideId' | 'date' | 'time'>) => `${d.peptideId}|${d.date}|${d.time}`;
  const stamp = new Date().toISOString();
  // One transaction for read, delete and save: a tab close or quota error midway must never leave the protocol
  // without its upcoming doses.
  const db = await getDB();
  const tx = db.transaction(['scheduledDoses', 'deletions'], 'readwrite');
  const store = tx.objectStore('scheduledDoses');
  const ledger = tx.objectStore('deletions');
  const existing = await store.index('by-protocol').getAll(proto.id);
  const preserved = new Set(existing.filter(d => d.status !== 'upcoming').map(slot));
  const regen = fullDoses.filter(d => d.date >= today && !preserved.has(slot(d)));
  const upcoming = existing.filter(d => d.status === 'upcoming' && d.date >= today);
  const bySlot = new Map(upcoming.map(d => [slot(d), d]));
  const reused = new Set<string>();
  for (const d of regen) {
    // A regenerated dose takes over the id of the upcoming row in its slot, so an edit updates that row (or leaves it
    // alone when nothing changed) instead of tombstoning and re-pushing every future dose under a new id.
    const prev = bySlot.get(slot(d));
    const reuse = !!prev && !reused.has(prev.id);
    const next = { ...d, id: reuse ? prev.id : d.id, owner: proto.owner };
    if (reuse) {
      reused.add(prev.id);
      const keys = Object.keys({ ...prev, ...next }) as (keyof ScheduledDose)[];
      if (keys.every(k => k === 'createdAt' || k === 'updatedAt' || prev[k] === next[k])) continue;
    }
    await store.put({ createdAt: stamp, updatedAt: stamp, ...next });
  }
  for (const d of upcoming) {
    if (reused.has(d.id)) continue;
    await store.delete(d.id);
    await ledger.put(ledgerEntry('scheduledDoses', d.id));
  }
  await tx.done;
}

/** The protocol as it would be after giving one peptide a cycle (or removing it with null). The course never gets
 *  shorter than it is now, and never shorter than the cycle needs. */
export function withCycle(proto: UserProtocol, peptideId: string, cycle: Cycle | null): UserProtocol {
  const doses = proto.doses.map(d => {
    if (d.peptideId !== peptideId) {
      // Pin the course of the other peptides so raising the protocol length cannot stretch them.
      return d.durationWeeks === undefined ? { ...d, durationWeeks: proto.durationWeeks } : d;
    }
    const { cycle: _old, ...rest } = d;
    if (!cycle) return rest;
    return { ...rest, cycle, durationWeeks: Math.max(d.durationWeeks ?? proto.durationWeeks, cycleTotalWeeks(cycle.onWeeks, cycle.offWeeks)) };
  });
  return { ...proto, doses, durationWeeks: Math.max(...doses.map(d => d.durationWeeks ?? proto.durationWeeks)) };
}

/** Give one peptide in a saved protocol a cycle: rebuild its upcoming doses, then store the protocol. */
export async function applyCycleToProtocol(protocolId: string, peptideId: string, cycle: Cycle | null): Promise<void> {
  const db = await getDB();
  const proto = await db.get('protocols', protocolId);
  if (!proto) throw new Error('Protocol not found');
  const next = withCycle(proto, peptideId, cycle);
  await rebuildUpcomingDoses(next);
  await updateProtocol(protocolId, { doses: next.doses, durationWeeks: next.durationWeeks });
}

export async function getProtocols(status?: string): Promise<UserProtocol[]> {
  const db = await getDB();
  if (status) return db.getAllFromIndex('protocols', 'by-status', status);
  return db.getAll('protocols');
}

export async function getProtocol(id: string): Promise<UserProtocol | undefined> {
  const db = await getDB();
  return db.get('protocols', id);
}

export async function deleteProtocol(id: string): Promise<void> {
  const db = await getDB();
  // One transaction across both stores so a protocol can never be removed
  // while its scheduled doses survive as orphans (or vice versa).
  const tx = db.transaction(['protocols', 'scheduledDoses', 'deletions'], 'readwrite');
  const ledger = tx.objectStore('deletions');
  void tx.objectStore('protocols').delete(id);
  void ledger.put(ledgerEntry('protocols', id));
  const doseStore = tx.objectStore('scheduledDoses');
  const keys = await doseStore.index('by-protocol').getAllKeys(id);
  for (const key of keys) {
    void doseStore.delete(key);
    void ledger.put(ledgerEntry('scheduledDoses', key));
  }
  await tx.done;
}

// --- Scheduled Doses ---

export async function saveScheduledDoses(doses: Omit<ScheduledDose, 'owner'>[], owner: UserName): Promise<void> {
  const db = await getDB();
  // Stamp when the row was written. Without it sync had nothing to date a dose
  // by except `date` — the injection day, which for an upcoming dose is in the
  // future and outranked the delete that replaced it (see db/sync.ts rowTs).
  const createdAt = new Date().toISOString();
  const tx = db.transaction('scheduledDoses', 'readwrite');
  for (const dose of doses) {
    await tx.store.put({ createdAt, updatedAt: createdAt, ...dose, owner });
  }
  await tx.done;
}

/** One-shot cleanup for schedules the old sync bug duplicated. Returns how many
 *  spare rows went; deletes go through the ledger so the cloud drops them too.
 *  Bounded to the last 90 days (+ all upcoming, via the open-ended lowerBound) —
 *  duplicates only ever form around a protocol's active window, and this runs
 *  on every app boot, so scanning the full history every time doesn't pay off. */
export async function repairDuplicateScheduledDoses(): Promise<number> {
  const db = await getDB();
  const startDate = format(new Date(Date.now() - 90 * 86_400_000), 'yyyy-MM-dd');
  const [doses, protocols] = await Promise.all([
    db.getAllFromIndex('scheduledDoses', 'by-date', IDBKeyRange.lowerBound(startDate)),
    db.getAll('protocols'),
  ]);
  const spare = planDoseDedupe(doses, protocols);
  if (spare.length === 0) return 0;

  const tx = db.transaction(['scheduledDoses', 'deletions'], 'readwrite');
  const store = tx.objectStore('scheduledDoses');
  const ledger = tx.objectStore('deletions');
  for (const id of spare) {
    await store.delete(id);
    await ledger.put(ledgerEntry('scheduledDoses', id));
  }
  await tx.done;
  return spare.length;
}

/** One-shot repair for protocols saved while the plain 5-days-a-week schedule
 *  generated nothing (GLOW/KLOW, 2026-11-03/04): active, no doses, no logs.
 *  Rebuilds their doses from the saved config. Idempotent. */
export async function repairEmptyFiveDayProtocols(): Promise<number> {
  const db = await getDB();
  let rebuilt = 0;
  for (const p of await db.getAll('protocols')) {
    if (p.status !== 'active' || !p.doses.some(d => d.frequency === '5x_week' && !d.schedulePhases?.length)) continue;
    if ((await getScheduledDosesForProtocol(p.id)).length > 0) continue;
    if ((await getDoseLogsForProtocol(p.id)).length > 0) continue;
    const doses = p.doses.flatMap(c => generateSchedule({
      peptideId: c.peptideId, dose: c.dose, unit: c.unit, frequency: c.frequency,
      customFrequencyDays: c.customFrequencyDays, daysOfWeek: c.daysOfWeek, timesPerDay: c.timesPerDay,
      timeOfDay: c.timeOfDay, startDate: p.startDate, durationWeeks: c.durationWeeks ?? p.durationWeeks,
      schedulePhases: c.schedulePhases, protocolBreaks: p.breaks, protocolId: p.id,
      cycle: c.cycle,
    }));
    await saveScheduledDoses(doses, p.owner);
    rebuilt++;
  }
  return rebuilt;
}

export async function getScheduledDosesForDate(date: string): Promise<ScheduledDose[]> {
  const db = await getDB();
  return db.getAllFromIndex('scheduledDoses', 'by-date', date);
}

export async function getScheduledDosesForProtocol(protocolId: string): Promise<ScheduledDose[]> {
  const db = await getDB();
  return db.getAllFromIndex('scheduledDoses', 'by-protocol', protocolId);
}

// Indexed reads in one transaction: only the wanted protocols' doses are deserialised.
export async function getScheduledDosesForProtocols(protocolIds: string[]): Promise<ScheduledDose[]> {
  if (protocolIds.length === 0) return [];
  const db = await getDB();
  const index = db.transaction('scheduledDoses').store.index('by-protocol');
  return (await Promise.all([...new Set(protocolIds)].map(id => index.getAll(id)))).flat();
}

export async function getScheduledDosesInRange(startDate: string, endDate: string): Promise<ScheduledDose[]> {
  const db = await getDB();
  return db.getAllFromIndex('scheduledDoses', 'by-date', IDBKeyRange.bound(startDate, endDate));
}

export async function updateScheduledDose(id: string, updates: Partial<ScheduledDose>): Promise<void> {
  const db = await getDB();
  const existing = await db.get('scheduledDoses', id);
  if (!existing) return;
  await db.put('scheduledDoses', { ...existing, ...updates, updatedAt: new Date().toISOString() });
}

export async function deleteUpcomingDosesFrom(protocolId: string, fromDate: string): Promise<void> {
  const db = await getDB();
  const doses = await db.getAllFromIndex('scheduledDoses', 'by-protocol', protocolId);
  const tx = db.transaction(['scheduledDoses', 'deletions'], 'readwrite');
  const store = tx.objectStore('scheduledDoses');
  const ledger = tx.objectStore('deletions');
  for (const dose of doses) {
    if (dose.status === 'upcoming' && dose.date >= fromDate) {
      await store.delete(dose.id);
      await ledger.put(ledgerEntry('scheduledDoses', dose.id));
    }
  }
  await tx.done;
}

export async function deleteScheduledDosesForProtocol(protocolId: string): Promise<void> {
  const db = await getDB();
  const doses = await db.getAllFromIndex('scheduledDoses', 'by-protocol', protocolId);
  const tx = db.transaction(['scheduledDoses', 'deletions'], 'readwrite');
  const store = tx.objectStore('scheduledDoses');
  const ledger = tx.objectStore('deletions');
  for (const dose of doses) {
    await store.delete(dose.id);
    await ledger.put(ledgerEntry('scheduledDoses', dose.id));
  }
  await tx.done;
}

// --- Dose Logs ---

export async function logDose(log: Omit<DoseLog, 'id' | 'createdAt'>): Promise<DoseLog> {
  const db = await getDB();
  const now = new Date().toISOString();
  const full: DoseLog = { ...log, id: genId(), createdAt: now, updatedAt: now };

  // One transaction across all three stores so a thrown error can never leave
  // vial inventory desynced from logged history (a partial log with no draw-down).
  const tx = db.transaction(['doseLogs', 'scheduledDoses', 'vials'], 'readwrite');

  if (log.scheduledDoseId) {
    const doseStore = tx.objectStore('scheduledDoses');
    const existing = await doseStore.get(log.scheduledDoseId);
    // Checked inside the tx, before any write, so concurrent calls can't both pass.
    if (existing?.status === 'logged') throw new Error('This dose is already logged.');
    if (existing) void doseStore.put({ ...existing, status: 'logged', updatedAt: now });
  }
  void tx.objectStore('doseLogs').put(full);

  // Draw down inventory for the peptide's active vial so "doses remaining"
  // and the run-out forecast actually track logged injections.
  await drawDownVial(tx.objectStore('vials'), log.peptideId, log.owner);

  await tx.done;
  return full;
}

export async function getDoseLogsForDate(date: string): Promise<DoseLog[]> {
  const db = await getDB();
  return db.getAllFromIndex('doseLogs', 'by-date', date);
}

export async function getDoseLogsForPeptide(peptideId: string): Promise<DoseLog[]> {
  const db = await getDB();
  return db.getAllFromIndex('doseLogs', 'by-peptide', peptideId);
}

export async function getDoseLogsForProtocol(protocolId: string): Promise<DoseLog[]> {
  const db = await getDB();
  return db.getAllFromIndex('doseLogs', 'by-protocol', protocolId);
}

export async function updateDoseLog(id: string, updates: Partial<DoseLog>): Promise<void> {
  const db = await getDB();
  const existing = await db.get('doseLogs', id);
  if (!existing) return;
  await db.put('doseLogs', { ...existing, ...updates, updatedAt: new Date().toISOString() });
}

export async function getAllDoseLogs(): Promise<DoseLog[]> {
  const db = await getDB();
  return db.getAll('doseLogs');
}

export async function getDoseLogsInRange(startDate: string, endDate: string): Promise<DoseLog[]> {
  const db = await getDB();
  return db.getAllFromIndex('doseLogs', 'by-date', IDBKeyRange.bound(startDate, endDate));
}

export async function getDoseLogsSince(days: number): Promise<DoseLog[]> {
  const db = await getDB();
  const startDate = format(new Date(Date.now() - days * 86_400_000), 'yyyy-MM-dd');
  return db.getAllFromIndex('doseLogs', 'by-date', IDBKeyRange.lowerBound(startDate));
}

export async function deleteDoseLog(id: string): Promise<void> {
  const db = await getDB();
  const log = await db.get('doseLogs', id);
  if (log?.scheduledDoseId) {
    await updateScheduledDose(log.scheduledDoseId, { status: 'upcoming' });
  }
  const tx = db.transaction(['doseLogs', 'deletions'], 'readwrite');
  void tx.objectStore('doseLogs').delete(id);
  if (log) void tx.objectStore('deletions').put(ledgerEntry('doseLogs', id));
  await tx.done;
  // Return the drawn-down dose to inventory so deleting a log is fully reversible.
  if (log) await incrementVialDose(log.peptideId, log.owner);
}

// --- Vials ---

export async function saveVial(vial: Omit<Vial, 'id' | 'createdAt'>): Promise<Vial> {
  const db = await getDB();
  const now = new Date().toISOString();
  const full: Vial = { ...vial, id: genId(), createdAt: now, updatedAt: now };
  await db.put('vials', full);
  return full;
}

export async function getVials(peptideId?: string): Promise<Vial[]> {
  const db = await getDB();
  if (peptideId) return db.getAllFromIndex('vials', 'by-peptide', peptideId);
  return db.getAll('vials');
}

export async function updateVial(id: string, updates: Partial<Vial>): Promise<void> {
  const db = await getDB();
  const existing = await db.get('vials', id);
  if (!existing) return;
  await db.put('vials', { ...existing, ...updates, updatedAt: new Date().toISOString() });
}

export async function decrementVialDose(peptideId: string, owner?: UserName): Promise<void> {
  const db = await getDB();
  // Read + write inside one readwrite transaction so two concurrent logs can't
  // both read the same dosesRemaining and lose a draw-down.
  const tx = db.transaction('vials', 'readwrite');
  await drawDownVial(tx.store, peptideId, owner);
  await tx.done;
}

export async function incrementVialDose(peptideId: string, owner?: UserName): Promise<void> {
  const db = await getDB();
  const tx = db.transaction('vials', 'readwrite');
  const vials = await tx.store.index('by-peptide').getAll(peptideId);
  // Prefer an active vial with headroom; fall back to the most recent one that
  // was emptied (so undoing a log that emptied a vial restores it).
  const candidates = vials
    .filter(v => (!owner || v.owner === owner) && v.status !== 'expired')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const target = candidates.find(v => v.status === 'active' && v.dosesRemaining < v.totalDoses)
    ?? candidates.find(v => v.status === 'empty');
  if (target) {
    void tx.store.put({
      ...target,
      dosesRemaining: target.dosesRemaining + 1,
      status: 'active',
      updatedAt: new Date().toISOString(),
    });
  }
  await tx.done;
}

// --- Health Markers ---

export async function saveHealthMarker(marker: Omit<HealthMarker, 'id' | 'createdAt'>): Promise<HealthMarker> {
  const db = await getDB();
  const now = new Date().toISOString();
  const full: HealthMarker = { ...marker, id: genId(), createdAt: now, updatedAt: now };
  await db.put('healthMarkers', full);
  return full;
}

export async function getHealthMarkers(startDate?: string, endDate?: string): Promise<HealthMarker[]> {
  const db = await getDB();
  if (startDate && endDate) {
    return db.getAllFromIndex('healthMarkers', 'by-date', IDBKeyRange.bound(startDate, endDate));
  }
  return db.getAllFromIndex('healthMarkers', 'by-date');
}

// --- Export / Import ---

const BACKUP_VERSION = 1;

/** `filter` is the active view filter: a backup taken while viewing one
 *  profile must not hand that profile the other one's rows. Required, not
 *  defaulted — an unscoped export is exactly the leak this guards against. */
export async function exportAllData(filter: ViewFilter): Promise<string> {
  const db = await getDB();
  const data = {
    protocols: filterByOwner(await db.getAll('protocols'), filter),
    scheduledDoses: filterByOwner(await db.getAll('scheduledDoses'), filter),
    doseLogs: filterByOwner(await db.getAll('doseLogs'), filter),
    vials: filterByOwner(await db.getAll('vials'), filter),
    healthMarkers: filterByOwner(await db.getAll('healthMarkers'), filter),
    exportDate: new Date().toISOString(),
    version: BACKUP_VERSION,
  };
  return JSON.stringify(data, null, 2);
}

const IMPORT_STORES = ['protocols', 'scheduledDoses', 'doseLogs', 'vials', 'healthMarkers'] as const;

// Minimal per-store required string fields — enough to catch a wrong/garbled
// file before anything touches IndexedDB (every store also requires string id).
const IMPORT_REQUIRED: Record<(typeof IMPORT_STORES)[number], string[]> = {
  protocols: ['name', 'startDate'],
  scheduledDoses: ['protocolId', 'peptideId', 'date'],
  doseLogs: ['peptideId', 'date'],
  vials: ['peptideId'],
  healthMarkers: ['date'],
};

// Numeric fields per store (from schema.ts) — absent stays legal, but a present
// value must be a finite number, or NaN/strings poison vial decrement, charts
// and pen-click math downstream.
const IMPORT_NUMERIC: Record<(typeof IMPORT_STORES)[number], string[]> = {
  protocols: ['durationWeeks'],
  scheduledDoses: ['dose', 'weekNumber'],
  doseLogs: ['dose'],
  vials: ['amountMg', 'bacWaterMl', 'dosesRemaining', 'totalDoses'],
  healthMarkers: ['weight', 'bodyFatPct', 'bloodPressureSys', 'bloodPressureDia', 'restingHR', 'fastingGlucose', 'mood', 'energy', 'sleepQuality'],
};

// Allowed values of the enum fields (from schema.ts); absent stays legal.
const IMPORT_STATUS: Partial<Record<(typeof IMPORT_STORES)[number], string[]>> = {
  protocols: ['active', 'paused', 'completed', 'archived'],
  scheduledDoses: ['upcoming', 'logged', 'missed', 'skipped'],
  vials: ['unreconstituted', 'active', 'empty', 'expired'],
};
const IMPORT_UNITS = ['mcg', 'mg', 'IU'];

function assertOneOf(value: unknown, allowed: string[], label: string): void {
  if (value !== undefined && !allowed.includes(value as string)) {
    throw new Error(`${label} entry has invalid value: ${String(value)}`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An optional list field: when present it must be an array whose every entry passes. */
function optionalList<T>(value: unknown, isEntry: (v: unknown) => v is T, label: string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isEntry)) throw new Error(`${label} is malformed`);
  return value;
}

function assertNumericFields(rec: Record<string, unknown>, fields: string[], label: string): void {
  for (const field of fields) {
    if (rec[field] !== undefined && !Number.isFinite(rec[field])) {
      throw new Error(`${label} entry has non-numeric field: ${field}`);
    }
  }
}

/** Shape check for one record of a store; throws on a malformed row. Shared by
 *  backup import and cloud pull so both entry points enforce the same rules. */
export function validateRecord(storeName: (typeof IMPORT_STORES)[number], item: unknown): void {
  if (!isObject(item)) {
    throw new Error(`${storeName} contains a non-object entry`);
  }
  const rec = item;
  for (const field of ['id', ...IMPORT_REQUIRED[storeName]]) {
    if (typeof rec[field] !== 'string' || rec[field] === '') {
      throw new Error(`${storeName} entry missing required field: ${field}`);
    }
  }
  assertNumericFields(rec, IMPORT_NUMERIC[storeName], storeName);
  if (rec.owner !== undefined && !USERS.includes(rec.owner as UserName)) {
    throw new Error(`${storeName} entry has unknown owner: ${rec.owner}`);
  }
  const statuses = IMPORT_STATUS[storeName];
  if (statuses) assertOneOf(rec.status, statuses, `${storeName} status`);
  if (storeName === 'scheduledDoses' || storeName === 'doseLogs') {
    assertOneOf(rec.unit, IMPORT_UNITS, `${storeName} unit`);
  }
  // Nested fields the top-level tables can't reach: a protocol's per-peptide
  // dose configs (feed pen clicks / schedule math) and a dose log's symptom
  // severities (feed the symptom-trend charts).
  if (storeName === 'protocols') {
    optionalList(rec.peptideIds, (v): v is string => typeof v === 'string', 'protocols peptideIds');
    optionalList(rec.breaks, isObject, 'protocols breaks');
    for (const cfg of optionalList(rec.doses, isObject, 'protocols doses')) {
      assertOneOf(cfg.unit, IMPORT_UNITS, 'protocols doses unit');
      assertNumericFields(cfg, ['dose', 'timesPerDay', 'durationWeeks', 'customFrequencyDays'], 'protocols doses');
      if (isObject(cfg.recon)) {
        assertNumericFields(cfg.recon, ['vialAmount', 'bacWaterMl'], 'protocols doses recon');
      }
    }
  }
  if (storeName === 'doseLogs') {
    for (const symptom of optionalList(rec.symptoms, isObject, 'doseLogs symptoms')) {
      assertNumericFields(symptom, ['severity'], 'doseLogs symptoms');
    }
  }
}

// Non-store keys a real export carries; early exports also had editHistory,
// which importData never writes.
const IMPORT_HEADER = ['version', 'exportDate', 'editHistory'];

/** Validates a parsed backup's shape. Throws (before any write) on anything
 *  that isn't a pepdose export, so a bad file can't corrupt existing state. */
export function validateImport(data: unknown): asserts data is Record<string, unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new Error('Backup must be a JSON object');
  }
  const obj = data as Record<string, unknown>;
  for (const storeName of IMPORT_STORES) {
    const rows = obj[storeName];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error(`${storeName} must be an array`);
    for (const item of rows) validateRecord(storeName, item);
  }
  const known: readonly string[] = [...IMPORT_STORES, ...IMPORT_HEADER];
  const unknown = Object.keys(obj).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new Error(`Backup contains unknown store: ${unknown}`);
  if (obj.version !== BACKUP_VERSION) {
    throw new Error(`Unsupported backup version: ${String(obj.version)}`);
  }
}

/** `owner` claims records from pre-two-user backups, which carry no owner field.
 *  The caller passes the profile active on this device — a hardcoded name would
 *  silently mis-own the other user's restore and hide it behind owner filtering. */
export async function importData(jsonString: string, owner: UserName): Promise<void> {
  const data = JSON.parse(jsonString);
  validateImport(data);
  // Same race as clearAllData: a background sync pass interleaving with the
  // per-store writes would push a half-restored snapshot or pull stale rows
  // over the restore, so hold it off until every store is written.
  const resumeSync = await suspendSync();
  try {
    const db = await getDB();

    const ownedStores = new Set(['protocols', 'scheduledDoses', 'doseLogs', 'vials', 'healthMarkers']);
    const now = new Date().toISOString();
    // One transaction across every store so a mid-restore failure (quota,
    // tab close) rolls back instead of leaving a half-restored device.
    const tx = db.transaction([...IMPORT_STORES, 'deletions'], 'readwrite');
    const ledger = tx.objectStore('deletions');
    try {
      for (const storeName of IMPORT_STORES) {
        if (data[storeName]) {
          const store = tx.objectStore(storeName);
          for (const item of data[storeName] as Record<string, unknown>[]) {
            if (ownedStores.has(storeName) && !item.owner) item.owner = owner;
            // Keep the backup's own stamp so an old backup can't win LWW over newer
            // cloud edits. Re-stamp only when it's missing or a local pending delete
            // is newer — that restore is an explicit resurrection. A stamp ahead of
            // the clock would outrank every other device's edit, so it counts as now.
            const pending = await ledger.get(item.id as string);
            const backupTs = typeof item.updatedAt === 'string' ? item.updatedAt : '';
            if (!backupTs || Date.parse(backupTs) > Date.parse(now) || (pending && pending.deletedAt >= backupTs)) item.updatedAt = now;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await store.put(item as any);
            // Restoring a record cancels any pending delete of it.
            await ledger.delete(item.id as string);
          }
        }
      }
    } catch (err) {
      // A failed request already aborts the transaction; a thrown error would
      // otherwise let the partial writes auto-commit.
      try { tx.abort(); } catch { /* already aborted */ }
      await tx.done.catch(() => {});
      throw err;
    }
    await tx.done;
    // Restored rows keep old updatedAt stamps, so a delta pass would skip them;
    // force the next sync to be a full pass so the restore reaches the cloud.
    resetSyncCursor();
  } finally {
    resumeSync();
  }
}

export async function clearAllData(): Promise<void> {
  // A background sync pass writing pulled rows after the wipe would silently
  // repopulate the device, so hold it off for the duration of the clear.
  const resumeSync = await suspendSync();
  try {
    const db = await getDB();
    // NOTE: deliberately does NOT write deletion-ledger entries — "clear all data"
    // means wipe this device, not delete the cloud copy; sync re-pulls afterwards.
    // One transaction across every store: a per-store loop can abort partway
    // (e.g. a concurrent tab holding a lock) and leave the device half-wiped.
    const stores = ['protocols', 'scheduledDoses', 'doseLogs', 'vials', 'healthMarkers', 'deletions'] as const;
    const tx = db.transaction(stores, 'readwrite');
    await Promise.all(stores.map((storeName) => tx.objectStore(storeName).clear()));
    await tx.done;
  } finally {
    resumeSync();
  }
}

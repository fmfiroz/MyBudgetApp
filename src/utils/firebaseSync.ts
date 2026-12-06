import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  setDoc,
} from 'firebase/firestore';
import { AppState, AppStateStatus, DeviceEventEmitter } from 'react-native';
import { auth, db } from '../firebase';

export const DATA_SYNCED_EVENT = '@mybudget_data_synced_v1';
const INITIAL_CLOUD_READ_TIMEOUT_MS = 10000;
const INITIAL_SYNC_RETRY_DELAY_MS = 30000;

const STATIC_SYNC_KEYS = [
  '@mybudget_app_language_v1',
  '@mybudget_dashboard_modules_v1',
  '@mybudget_debt_shops_v2',
  '@mybudget_budget_rows_meta_v3',
  '@mybudget_budget_rows_meta_v4',
  '@mybudget_savings_plans_v1',
  '@mybudget_welfare_fund_v1',
  '@vehicle_logsheet_table_v7',
  '@vehicle_saved_items_v1',
  '@mybudget_shop_product_catalog_v2',
  '@mybudget_shop_unit_usage_v1',
];

const SYNC_PREFIXES = [
  '@income_fy_',
  '@mybudget_budget_v3_',
  '@mybudget_budget_shop_debt_link_',
  '@mybudget_savings_monthly_v1_',
  '@mybudget_savings_',
  '@mybudget_shop_debt_v2_',
  '@mybudget_shop_debt_v3_',
  '@mybudget_welfare_',
  '@vehicle_',
  '@MyBudgetApp_SocialReligious_',
];

const PENDING_PREFIX = '@mybudget_sync_pending_v1_';
const META_TIME_PREFIX = '@mybudget_sync_ts_v1_';
const PROFILE_SNAPSHOT_PREFIX = '@mybudget_profile_snapshot_v1_';
const LOCAL_DATA_OWNER_KEY = '@mybudget_local_data_owner_v1';
const USER_SNAPSHOT_PREFIX = '@mybudget_user_snapshot_v1_';
const PRESERVED_UNOWNED_BACKUP_KEY = '@mybudget_preserved_unowned_v1';

const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const initialSyncRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const syncQueues = new Map<string, Promise<void>>();
let unsubscribeSnapshot: (() => void) | null = null;
let unsubscribeAppState: { remove: () => void } | null = null;
let activeSyncUid: string | null = null;
let cloudInitializedUid: string | null = null;
let syncSessionToken = 0;
let accountTransitionEpoch = 0;
let accountTransitionQueue: Promise<void> = Promise.resolve();

// কোটা শেষ হয়ে গেলে অ্যাপ ওপেন বা রিলোড না করা পর্যন্ত Firestore সিঙ্ক পজ রাখা হয়
let quotaBlockedForSession = false;

function isQuotaExhausted(error: unknown): boolean {
  const err = error as { code?: string; message?: string };
  return (
    err?.code === 'resource-exhausted' ||
    String(err?.message || '').toLowerCase().includes('quota exceeded')
  );
}

function tripQuotaBreaker(): void {
  quotaBlockedForSession = true;
  if (unsubscribeSnapshot) {
    try {
      unsubscribeSnapshot();
    } catch {
      // ignore
    }
    unsubscribeSnapshot = null;
  }
  for (const timer of retryTimers.values()) {
    clearTimeout(timer);
  }
  retryTimers.clear();
  for (const timer of initialSyncRetryTimers.values()) {
    clearTimeout(timer);
  }
  initialSyncRetryTimers.clear();
}

function resetQuotaBreaker(): void {
  quotaBlockedForSession = false;
}

function canUseFirestore(): boolean {
  return !quotaBlockedForSession;
}

function profileSnapshotKey(profileId: string): string {
  return `${PROFILE_SNAPSHOT_PREFIX}${profileId}`;
}

function toSafeDocId(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function pendingKey(uid: string, key: string): string {
  return `${PENDING_PREFIX}${uid}_${encodeURIComponent(key)}`;
}

function isPendingKeyForUid(value: string, uid: string): boolean {
  return value.startsWith(`${PENDING_PREFIX}${uid}_`);
}

function localTimestampKey(uid: string, key: string): string {
  return `${META_TIME_PREFIX}${uid}_${encodeURIComponent(key)}`;
}

function enqueueAccountOperation<T>(operation: () => Promise<T>): Promise<T> {
  const transition = accountTransitionQueue
    .catch(() => undefined)
    .then(operation);
  accountTransitionQueue = transition.then(() => undefined);
  return transition;
}

export function isSyncKey(key: string): boolean {
  return (
    STATIC_SYNC_KEYS.includes(key) ||
    SYNC_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

function userSnapshotKey(uid: string, storageKey: string): string {
  return `${USER_SNAPSHOT_PREFIX}${uid}_${encodeURIComponent(storageKey)}`;
}

function isUserSnapshotKeyForUid(value: string, uid: string): boolean {
  return value.startsWith(`${USER_SNAPSHOT_PREFIX}${uid}_`);
}

async function snapshotLocalSyncData(ownerUid: string): Promise<void> {
  const allKeys = await AsyncStorage.getAllKeys();
  const syncKeys = allKeys.filter(isSyncKey);
  const pairs = syncKeys.length ? await AsyncStorage.multiGet(syncKeys) : [];
  const entries: [string, string][] = [];

  for (const [key, raw] of pairs) {
    if (raw !== null) {
      entries.push([userSnapshotKey(ownerUid, key), raw]);
    }
  }

  if (entries.length) {
    await AsyncStorage.multiSet(entries);
  }
}

async function clearLocalSyncData(): Promise<void> {
  const allKeys = await AsyncStorage.getAllKeys();
  const syncKeys = allKeys.filter(isSyncKey);
  if (syncKeys.length) {
    await AsyncStorage.multiRemove(syncKeys);
  }
}

async function restoreUserSnapshot(uid: string): Promise<void> {
  const allKeys = await AsyncStorage.getAllKeys();
  const snapshotKeys = allKeys.filter((key) =>
    isUserSnapshotKeyForUid(key, uid)
  );
  const pairs = snapshotKeys.length
    ? await AsyncStorage.multiGet(snapshotKeys)
    : [];
  const entries: [string, string][] = [];

  for (const [snapshotKey, raw] of pairs) {
    if (raw === null) continue;
    const prefix = `${USER_SNAPSHOT_PREFIX}${uid}_`;
    const encodedKey = snapshotKey.slice(prefix.length);
    const storageKey = decodeURIComponent(encodedKey);
    if (isSyncKey(storageKey)) {
      entries.push([storageKey, raw]);
    }
  }

  if (entries.length) {
    await AsyncStorage.multiSet(entries);
  }
}

async function snapshotIsVerified(ownerUid: string): Promise<boolean> {
  const allKeys = await AsyncStorage.getAllKeys();
  const syncKeys = allKeys.filter(isSyncKey);
  const activePairs = syncKeys.length
    ? await AsyncStorage.multiGet(syncKeys)
    : [];

  for (const [storageKey, activeRaw] of activePairs) {
    const snapshotRaw = await AsyncStorage.getItem(
      userSnapshotKey(ownerUid, storageKey)
    );
    if (snapshotRaw !== activeRaw) {
      return false;
    }
  }
  return true;
}

async function preserveUnownedLocalData(): Promise<void> {
  const existing = await AsyncStorage.getItem(PRESERVED_UNOWNED_BACKUP_KEY);
  const allKeys = await AsyncStorage.getAllKeys();
  const syncKeys = allKeys.filter(isSyncKey);
  const pairs = syncKeys.length ? await AsyncStorage.multiGet(syncKeys) : [];
  const entries: Record<string, string> = {};
  const snapshots: Record<string, string> = {};

  if (existing) {
    try {
      const parsed = JSON.parse(existing) as { entries?: Record<string, string> };
      if (parsed.entries && typeof parsed.entries === 'object') {
        Object.assign(entries, parsed.entries);
      }
    } catch {
      // Existing malformed backup is left intact and no data is added until it is recoverable.
      return;
    }
  }

  for (const [key, raw] of pairs) {
    if (raw !== null) entries[key] = raw;
  }

  const guestSnapshotKeys = allKeys.filter((key) =>
    key.startsWith(`${USER_SNAPSHOT_PREFIX}guest_`)
  );
  const guestSnapshotPairs = guestSnapshotKeys.length
    ? await AsyncStorage.multiGet(guestSnapshotKeys)
    : [];
  for (const [key, raw] of guestSnapshotPairs) {
    if (raw !== null) snapshots[key] = raw;
  }

  await AsyncStorage.setItem(
    PRESERVED_UNOWNED_BACKUP_KEY,
    JSON.stringify({
      app: 'My Budget',
      preservedAt: new Date().toISOString(),
      entries,
      guestSnapshots: snapshots,
    })
  );
}

export async function verifyPreservedUnownedBackup(): Promise<boolean> {
  const raw = await AsyncStorage.getItem(PRESERVED_UNOWNED_BACKUP_KEY);
  if (!raw) return true;
  try {
    const parsed = JSON.parse(raw) as { entries?: Record<string, string> };
    return !!parsed.entries && typeof parsed.entries === 'object';
  } catch {
    return false;
  }
}

export async function createPreservedLocalDataBackupJson(): Promise<string> {
  const raw = await AsyncStorage.getItem(PRESERVED_UNOWNED_BACKUP_KEY);
  if (raw) {
    try {
      JSON.parse(raw);
      return raw;
    } catch {
      // Continue below and preserve available live local data instead.
    }
  }

  await preserveUnownedLocalData();
  const preserved = await AsyncStorage.getItem(PRESERVED_UNOWNED_BACKUP_KEY);
  if (!preserved) {
    throw new Error('Unable to create a recoverable local backup.');
  }
  return preserved;
}

export async function prepareForLogout(targetUid: string): Promise<void> {
  if (!targetUid || auth.currentUser?.uid !== targetUid) {
    throw new Error('Logout UID no longer matches the authenticated user.');
  }
  const ownerUid = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
  if (!ownerUid) return;
  if (ownerUid !== targetUid) {
    throw new Error('Logout owner no longer matches the authenticated user.');
  }
  await snapshotLocalSyncData(ownerUid);
  if (!(await snapshotIsVerified(ownerUid))) {
    throw new Error('Unable to verify the previous user snapshot.');
  }
}

export async function activateSignedOutStorage(): Promise<void> {
  const epoch = ++accountTransitionEpoch;
  stopFirebaseSync();

  const transition = accountTransitionQueue
    .catch(() => undefined)
    .then(async () => {
      if (epoch !== accountTransitionEpoch) return;

      const ownerUid = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
      if (ownerUid) {
        await snapshotLocalSyncData(ownerUid);
        if (!(await snapshotIsVerified(ownerUid))) {
          throw new Error('Unable to verify the signed-out user snapshot.');
        }
      } else {
        await preserveUnownedLocalData();
      }

      if (epoch !== accountTransitionEpoch) return;
      await clearLocalSyncData();
      await AsyncStorage.removeItem(LOCAL_DATA_OWNER_KEY);
    });

  accountTransitionQueue = transition;
  await transition;
}

export async function activateUserStorage(uid: string): Promise<void> {
  if (!uid || auth.currentUser?.uid !== uid) return;

  const epoch = ++accountTransitionEpoch;
  stopFirebaseSync();

  const transition = accountTransitionQueue
    .catch(() => undefined)
    .then(async () => {
      if (epoch !== accountTransitionEpoch) return;
      if (auth.currentUser?.uid !== uid) return;

      const ownerUid = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
      if (ownerUid === uid) {
        if (epoch !== accountTransitionEpoch) return;
        if (auth.currentUser?.uid !== uid) return;
        return;
      }

      if (!ownerUid) {
        await preserveUnownedLocalData();
      } else {
        await snapshotLocalSyncData(ownerUid);
        if (!(await snapshotIsVerified(ownerUid))) {
          throw new Error('Unable to verify the previous user snapshot.');
        }
      }

      if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
        return;
      }

      await clearLocalSyncData();
      await AsyncStorage.setItem(LOCAL_DATA_OWNER_KEY, uid);
      await restoreUserSnapshot(uid);

      if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
        return;
      }
    });

  accountTransitionQueue = transition;
  await transition;
}

function parseStoredValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function toEpochMs(ts: unknown): number {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 0) return ts;
  if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return Number.isFinite(numeric) ? numeric : 0;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  if (ts && typeof ts === 'object') {
    const value = ts as {
      toDate?: () => Date;
      seconds?: number;
      nanoseconds?: number;
    };
    if (typeof value.toDate === 'function') {
      const parsed = value.toDate().getTime();
      if (Number.isFinite(parsed)) return parsed;
    }
    if (typeof value.seconds === 'number') {
      const timestamp =
        value.seconds * 1000 + (value.nanoseconds || 0) / 1_000_000;
      if (Number.isFinite(timestamp) && timestamp >= 0) return timestamp;
    }
  }
  return 0;
}

async function getLocalUpdatedAt(uid: string, key: string): Promise<number> {
  const raw = await AsyncStorage.getItem(localTimestampKey(uid, key));
  const timestamp = raw ? Number(raw) : 0;
  return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : 0;
}

async function setLocalUpdatedAt(
  uid: string,
  key: string,
  ts: number
): Promise<void> {
  await AsyncStorage.setItem(localTimestampKey(uid, key), String(ts));
}

export async function collectLocalSyncData(): Promise<Record<string, unknown>> {
  const allKeys = await AsyncStorage.getAllKeys();
  const keys = allKeys.filter(isSyncKey);
  const pairs = keys.length ? await AsyncStorage.multiGet(keys) : [];
  const data: Record<string, unknown> = {};

  for (const [key, raw] of pairs) {
    if (raw !== null) data[key] = parseStoredValue(raw);
  }

  return data;
}

export async function saveProfileSnapshot(
  profileId: string,
  _customData?: Record<string, unknown>
): Promise<void> {
  await AsyncStorage.removeItem(profileSnapshotKey(profileId)).catch(() => {});
}

export async function loadProfileSnapshot(
  profileId: string
): Promise<Record<string, unknown> | null> {
  const raw = await AsyncStorage.getItem(profileSnapshotKey(profileId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function getPendingLocalChangesForUser(
  uid: string
): Promise<Record<string, unknown>> {
  const allKeys = await AsyncStorage.getAllKeys();
  const keys = allKeys.filter((key) => isPendingKeyForUid(key, uid));
  const pairs = keys.length ? await AsyncStorage.multiGet(keys) : [];
  const changes: Record<string, unknown> = {};

  for (const [, raw] of pairs) {
    if (!raw) continue;
    try {
      const entry = JSON.parse(raw) as { key?: string; value?: unknown };
      if (entry.key && isSyncKey(entry.key) && entry.value !== undefined) {
        changes[entry.key] = entry.value;
      }
    } catch (error) {
      console.error('Unable to read a pending Firebase change:', error);
    }
  }

  return changes;
}

export async function fetchAllFirebaseData(
  targetUid: string
): Promise<Record<string, unknown>> {
  if (auth.currentUser?.uid !== targetUid) {
    console.warn('[FirebaseSync] Skipped fetch because the authenticated UID does not match.', {
      targetUid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return {};
  }
  if (!canUseFirestore()) return {};

  try {
    const snap = await getDocs(
      collection(db, 'users', targetUid, 'mybudget_backup')
    );
    if (auth.currentUser?.uid !== targetUid) {
      console.warn('[FirebaseSync] UID changed while fetching cloud data.', {
        targetUid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return {};
    }
    const data: Record<string, unknown> = {};

    for (const item of snap.docs) {
      const payload = item.data() as { key?: string; value?: unknown };
      if (payload.key && payload.value !== undefined && isSyncKey(payload.key)) {
        data[payload.key] = payload.value;
      } else {
        console.warn('[FirebaseSync] Skipped an unsupported or malformed cloud record.', {
          uid: targetUid,
          documentId: item.id,
          key: payload.key ?? null,
        });
      }
    }

    console.info('[FirebaseSync] Fetched cloud records.', {
      uid: targetUid,
      path: `users/${targetUid}/mybudget_backup`,
      count: Object.keys(data).length,
    });
    return data;
  } catch (error) {
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
      console.error('[FirebaseSync] Cloud fetch stopped by Firestore quota.', {
        uid: targetUid,
        error,
      });
      return {};
    }
    console.error('[FirebaseSync] Cloud fetch failed.', {
      uid: targetUid,
      path: `users/${targetUid}/mybudget_backup`,
      error,
    });
    throw error;
  }
}

export async function saveSnapshotToFirebase(
  targetUid: string,
  data: Record<string, unknown>
): Promise<number> {
  if (auth.currentUser?.uid !== targetUid) {
    console.warn('[FirebaseSync] Skipped cloud save because the authenticated UID does not match.', {
      targetUid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }
  if (!canUseFirestore()) return 0;

  let count = 0;
  for (const [key, value] of Object.entries(data)) {
    if (auth.currentUser?.uid !== targetUid || !canUseFirestore()) {
      break;
    }
    if (!isSyncKey(key) || value === undefined || value === null) continue;

    const nowMs = Date.now();
    try {
      await setDoc(
        doc(db, 'users', targetUid, 'mybudget_backup', toSafeDocId(key)),
        {
          key,
          value,
          updatedAt: new Date(nowMs).toISOString(),
          updatedAtMs: nowMs,
        },
        { merge: true }
      );
      await setLocalUpdatedAt(targetUid, key, nowMs);
      count++;
    } catch (error) {
      if (isQuotaExhausted(error)) {
        tripQuotaBreaker();
      }
      console.error('[FirebaseSync] Cloud write failed.', {
        uid: targetUid,
        key,
        error,
      });
      throw error;
    }
  }

  return count;
}

async function queuePendingChange(
  uid: string,
  key: string,
  value: unknown,
  updatedAtMs: number
): Promise<void> {
  await AsyncStorage.setItem(
    pendingKey(uid, key),
    JSON.stringify({ key, value, updatedAtMs })
  );
}

export async function saveLocalData(
  storageKey: string,
  value: unknown
): Promise<void> {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  const parsed = parseStoredValue(serialized);
  const nowMs = Date.now();

  if (!isSyncKey(storageKey)) {
    await AsyncStorage.setItem(storageKey, serialized);
    return;
  }

  const uid = auth.currentUser?.uid;
  if (!uid) {
    await AsyncStorage.setItem(storageKey, serialized);
    return;
  }

  await enqueueAccountOperation(async () => {
    if (auth.currentUser?.uid !== uid) {
      console.warn('[FirebaseSync] Skipped local save because the authenticated UID changed.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
        storageKey,
      });
      return;
    }

    const ownerUid = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
    if (ownerUid !== uid) {
      console.warn('[FirebaseSync] Skipped local save because storage ownership does not match.', {
        uid,
        ownerUid,
        storageKey,
      });
      return;
    }

    await AsyncStorage.setItem(storageKey, serialized);
    await setLocalUpdatedAt(uid, storageKey, nowMs);
    await queuePendingChange(uid, storageKey, parsed, nowMs);

    if (auth.currentUser?.uid === uid && canUseFirestore()) {
      void syncLocalToFirebaseSafely(uid);
    }
  });
}

export async function pushAllLocalToFirebase(
  targetUid?: string
): Promise<number> {
  const uid = targetUid || auth.currentUser?.uid;
  if (!uid) return 0;
  if (auth.currentUser?.uid !== uid) {
    console.warn('[FirebaseSync] Skipped full local upload because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }
  if (!canUseFirestore()) return 0;
  let snapshot;
  try {
    snapshot = await getDocs(
      collection(db, 'users', uid, 'mybudget_backup')
    );
  } catch (error) {
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
    }
    console.error('[FirebaseSync] Failed to inspect cloud records before a full local upload.', {
      uid,
      path: `users/${uid}/mybudget_backup`,
      error,
    });
    throw error;
  }
  if (auth.currentUser?.uid !== uid) {
    console.warn('[FirebaseSync] Skipped full local upload after the authenticated UID changed.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }
  if (snapshot.metadata.fromCache) {
    console.warn('[FirebaseSync] Skipped full local upload because cloud records are not confirmed by the server.', {
      uid,
      path: `users/${uid}/mybudget_backup`,
    });
    return 0;
  }
  const records = snapshot.docs.map((document) => {
    const payload = document.data() as Partial<FirebaseSyncRecord>;
    return {
      ...payload,
      key: typeof payload.key === 'string' ? payload.key : '',
      documentId: document.id,
    } as FirebaseSyncRecord;
  });
  return queueLocalValuesMissingFromCloud(uid, records);
}

interface FirebaseSyncRecord {
  key: string;
  value: unknown;
  updatedAt?: unknown;
  updatedAtMs?: unknown;
  documentId?: string;
}

function scheduleInitialSyncRetry(uid: string): void {
  if (initialSyncRetryTimers.has(uid)) return;
  initialSyncRetryTimers.set(
    uid,
    setTimeout(() => {
      initialSyncRetryTimers.delete(uid);
      if (auth.currentUser?.uid === uid) {
        void startFirebaseSync(uid);
      }
    }, INITIAL_SYNC_RETRY_DELAY_MS)
  );
}

function clearInitialSyncRetry(uid: string): void {
  const timer = initialSyncRetryTimers.get(uid);
  if (timer) clearTimeout(timer);
  initialSyncRetryTimers.delete(uid);
}

async function restoreCloudRecords(
  uid: string,
  records: FirebaseSyncRecord[]
): Promise<number> {
  if (auth.currentUser?.uid !== uid || !canUseFirestore()) {
    console.warn('[FirebaseSync] Skipped restore because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }

  const epoch = accountTransitionEpoch;
  let restoredCount = 0;
  const transition = enqueueAccountOperation(async () => {
    if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
      console.warn('[FirebaseSync] Skipped restore after an account transition.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }

    const validRecords = records.filter((record) => {
      const valid =
        isSyncKey(record.key) &&
        record.value !== undefined &&
        record.value !== null;
      if (!valid) {
        console.warn('[FirebaseSync] Skipped an unsupported or empty cloud record.', {
          uid,
          key: record.key,
        });
      }
      return valid;
    });
    if (!validRecords.length) return 0;

    const pending = await getPendingLocalChangesForUser(uid);
    if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
      return 0;
    }

    const localPairs = await AsyncStorage.multiGet(
      validRecords.map((record) => record.key)
    );
    const localValues = new Map(localPairs);
    const storageEntries: [string, string][] = [];
    const timestampEntries: [string, string][] = [];
    const futureTimestampLimit = Date.now() + 5 * 60 * 1000;

    for (const record of validRecords) {
      const remoteTimestamp = toEpochMs(
        record.updatedAtMs ?? record.updatedAt
      );
      const localTimestamp = await getLocalUpdatedAt(uid, record.key);
      const localRaw = localValues.get(record.key) ?? null;
      const serialized =
        typeof record.value === 'string'
          ? record.value
          : JSON.stringify(record.value);

      if (typeof serialized !== 'string') {
        console.warn('[FirebaseSync] Skipped a cloud value that cannot be serialized.', {
          uid,
          key: record.key,
        });
        continue;
      }

      if (pending[record.key] !== undefined) {
        console.info('[FirebaseSync] Kept a pending local change instead of restoring cloud data.', {
          uid,
          key: record.key,
        });
        continue;
      }

      const localTimestampIsPlausible =
        localTimestamp <= futureTimestampLimit;
      if (
        localRaw !== null &&
        localTimestampIsPlausible &&
        localTimestamp > remoteTimestamp
      ) {
        console.info('[FirebaseSync] Preserved newer local data.', {
          uid,
          key: record.key,
          localTimestamp,
          remoteTimestamp,
        });
        continue;
      }

      if (localRaw !== serialized) {
        storageEntries.push([record.key, serialized]);
        restoredCount++;
      }
      timestampEntries.push([
        localTimestampKey(uid, record.key),
        String(remoteTimestamp),
      ]);
    }

    if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
      console.warn('[FirebaseSync] Aborted restore because the authenticated UID changed.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }

    try {
      if (storageEntries.length) {
        await AsyncStorage.multiSet(storageEntries);
      }
      if (timestampEntries.length) {
        await AsyncStorage.multiSet(timestampEntries);
      }
    } catch (error) {
      console.error('[FirebaseSync] Failed to persist restored cloud data.', {
        uid,
        restoredKeys: storageEntries.map(([key]) => key),
        error,
      });
      throw error;
    }

    if (auth.currentUser?.uid === uid && restoredCount > 0) {
      DeviceEventEmitter.emit(DATA_SYNCED_EVENT, {
        uid,
        count: restoredCount,
      });
    }
    console.info('[FirebaseSync] Cloud restore reconciliation completed.', {
      uid,
      restoredCount,
      skippedCount: validRecords.length - restoredCount,
    });
    return restoredCount;
  });
  return transition;
}

export async function restoreAllFromFirebase(
  targetUid?: string
): Promise<number> {
  const uid = targetUid || auth.currentUser?.uid;
  if (!uid) return 0;
  if (auth.currentUser?.uid !== uid) {
    console.warn('[FirebaseSync] Skipped full cloud restore because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }
  if (!canUseFirestore()) return 0;

  const cloudData = await fetchAllFirebaseData(uid);
  const records = Object.entries(cloudData).map(([key, value]) => ({
    key,
    value,
    updatedAtMs: 0,
  }));
  return restoreCloudRecords(uid, records);
}

async function flushPendingChanges(uid: string): Promise<void> {
  if (auth.currentUser?.uid !== uid || !canUseFirestore()) return;

  const allKeys = await AsyncStorage.getAllKeys();
  const pendingKeys = allKeys.filter((key) => isPendingKeyForUid(key, uid));
  const pairs = pendingKeys.length
    ? await AsyncStorage.multiGet(pendingKeys)
    : [];

  for (const [queueKey, raw] of pairs) {
    if (!raw || auth.currentUser?.uid !== uid || !canUseFirestore()) return;

    const entry = JSON.parse(raw) as {
      key: string;
      value: unknown;
      updatedAtMs?: number;
    };
    if (!isSyncKey(entry.key)) {
      await AsyncStorage.removeItem(queueKey);
      continue;
    }

    const queuedTimestamp = Number(entry.updatedAtMs);
    const localTimestamp = await getLocalUpdatedAt(uid, entry.key);
    const tsMs =
      Number.isFinite(queuedTimestamp) && queuedTimestamp >= 0
        ? queuedTimestamp
        : localTimestamp || Date.now();
    try {
      if (auth.currentUser?.uid !== uid) {
        console.warn('[FirebaseSync] Aborted a pending write after a UID change.', {
          uid,
          authenticatedUid: auth.currentUser?.uid ?? null,
          key: entry.key,
        });
        return;
      }
      await setDoc(
        doc(db, 'users', uid, 'mybudget_backup', toSafeDocId(entry.key)),
        {
          key: entry.key,
          value: entry.value,
          updatedAt: new Date(tsMs).toISOString(),
          updatedAtMs: tsMs,
        },
        { merge: true }
      );
    } catch (error) {
      console.error('[FirebaseSync] Pending cloud write failed; the queue entry was retained.', {
        uid,
        key: entry.key,
        error,
      });
      throw error;
    }
    await setLocalUpdatedAt(uid, entry.key, tsMs);

    if ((await AsyncStorage.getItem(queueKey)) === raw) {
      await AsyncStorage.removeItem(queueKey);
    }
  }
}

export async function syncLocalToFirebaseSafely(
  targetUid?: string
): Promise<void> {
  const uid = targetUid || auth.currentUser?.uid;
  if (!uid) return;
  if (auth.currentUser?.uid !== uid) {
    console.warn('[FirebaseSync] Skipped pending sync because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return;
  }
  if (!canUseFirestore()) return;

  const previousSync = syncQueues.get(uid) || Promise.resolve();
  const currentSync = previousSync
    .catch(() => undefined)
    .then(() => flushPendingChanges(uid));
  syncQueues.set(uid, currentSync);

  try {
    await currentSync;
  } catch (error) {
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
      console.error('[FirebaseSync] Pending sync stopped by Firestore quota.', {
        uid,
        error,
      });
      return;
    }
    console.error('[FirebaseSync] Pending sync failed; a retry will be scheduled.', {
      uid,
      error,
    });
    if (
      auth.currentUser?.uid === uid &&
      !retryTimers.has(uid) &&
      canUseFirestore()
    ) {
      retryTimers.set(
        uid,
        setTimeout(() => {
          retryTimers.delete(uid);
          void syncLocalToFirebaseSafely(uid);
        }, 30000)
      );
    }
  } finally {
    if (syncQueues.get(uid) === currentSync) {
      syncQueues.delete(uid);
    }
  }
}

export function stopFirebaseSync(): void {
  syncSessionToken++;
  unsubscribeSnapshot?.();
  unsubscribeSnapshot = null;
  unsubscribeAppState?.remove();
  unsubscribeAppState = null;
  for (const timer of retryTimers.values()) {
    clearTimeout(timer);
  }
  retryTimers.clear();
  for (const timer of initialSyncRetryTimers.values()) {
    clearTimeout(timer);
  }
  initialSyncRetryTimers.clear();
  activeSyncUid = null;
  cloudInitializedUid = null;
}

async function queueLocalValuesMissingFromCloud(
  uid: string,
  records: FirebaseSyncRecord[]
): Promise<number> {
  return enqueueAccountOperation(async () => {
    if (auth.currentUser?.uid !== uid) {
      console.warn('[FirebaseSync] Skipped local upload because the authenticated UID does not match.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }

    const existingKeys = new Set(
      records.map((record) => record.key).filter((key) => isSyncKey(key))
    );
    const existingDocumentIds = new Set(
      records
        .map((record) => record.documentId)
        .filter((documentId): documentId is string => !!documentId)
    );
    const [localData, pending] = await Promise.all([
      collectLocalSyncData(),
      getPendingLocalChangesForUser(uid),
    ]);
    let queuedCount = 0;

    for (const [key, value] of Object.entries(localData)) {
      if (auth.currentUser?.uid !== uid) {
        console.warn('[FirebaseSync] Aborted local upload after a UID change.', {
          uid,
          authenticatedUid: auth.currentUser?.uid ?? null,
        });
        return queuedCount;
      }
      if (existingKeys.has(key) || existingDocumentIds.has(toSafeDocId(key))) {
        console.info('[FirebaseSync] Skipped local value because a cloud document already exists.', {
          uid,
          key,
        });
        continue;
      }
      if (pending[key] !== undefined) continue;
      if (value === undefined || value === null || value === '') continue;

      const localTimestamp = await getLocalUpdatedAt(uid, key);
      const timestamp = localTimestamp || Date.now();
      await queuePendingChange(uid, key, value, timestamp);
      queuedCount++;
      console.info('[FirebaseSync] Queued existing local data for a missing cloud record.', {
        uid,
        key,
      });
    }

    if (queuedCount > 0) {
      void syncLocalToFirebaseSafely(uid);
    }
    return queuedCount;
  });
}

export async function startFirebaseSync(uid: string): Promise<boolean> {
  if (!uid || auth.currentUser?.uid !== uid) {
    console.warn('[FirebaseSync] Refused to start sync because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return false;
  }

  resetQuotaBreaker();

  if (
    activeSyncUid === uid &&
    unsubscribeSnapshot &&
    cloudInitializedUid === uid
  ) {
    void syncLocalToFirebaseSafely(uid);
    return true;
  }

  stopFirebaseSync();
  const currentToken = syncSessionToken;
  activeSyncUid = uid;

  const isValidSession = () =>
    currentToken === syncSessionToken &&
    auth.currentUser?.uid === uid &&
    canUseFirestore();

  let initialSyncComplete = false;
  let initialFetchSucceeded = false;
  const cloudPath = `users/${uid}/mybudget_backup`;
  let initialReadTimedOut = false;
  let readTimeout: ReturnType<typeof setTimeout> | null = null;
  let didTimeOut = false;

  try {
    const snapshotPromise = getDocs(
      collection(db, 'users', uid, 'mybudget_backup')
    ).catch((error) => {
      if (didTimeOut) {
        console.error('[FirebaseSync] Timed-out cloud read later failed.', {
          uid,
          path: cloudPath,
          error,
        });
      }
      throw error;
    });
    const snap = await Promise.race([
      snapshotPromise,
      new Promise<null>((resolve) => {
        readTimeout = setTimeout(
          () => resolve(null),
          INITIAL_CLOUD_READ_TIMEOUT_MS
        );
      }),
    ]);
    if (readTimeout) clearTimeout(readTimeout);
    if (!snap) {
      didTimeOut = true;
      initialReadTimedOut = true;
      console.warn('[FirebaseSync] Initial cloud read timed out; the app can use local data while sync retries.', {
        uid,
        path: cloudPath,
      });
      scheduleInitialSyncRetry(uid);
    } else {
      if (!isValidSession()) {
        console.warn('[FirebaseSync] Discarded fetched data after a UID or sync-session change.', {
          uid,
          authenticatedUid: auth.currentUser?.uid ?? null,
        });
        return false;
      }

      const records = snap.docs.map((document) => {
        const payload = document.data() as Partial<FirebaseSyncRecord>;
        return {
          ...payload,
          key: typeof payload.key === 'string' ? payload.key : '',
          documentId: document.id,
        } as FirebaseSyncRecord;
      });
      console.info('[FirebaseSync] Fetched initial cloud snapshot.', {
        uid,
        path: cloudPath,
        documentCount: snap.size,
        fromCache: snap.metadata.fromCache,
      });

      await restoreCloudRecords(uid, records);
      if (!isValidSession()) return false;

      if (!snap.metadata.fromCache) {
        await queueLocalValuesMissingFromCloud(uid, records);
        if (!isValidSession()) return false;
        initialFetchSucceeded = true;
        initialSyncComplete = true;
        cloudInitializedUid = uid;
        clearInitialSyncRetry(uid);
      } else {
        console.info('[FirebaseSync] Initial snapshot came from cache; waiting for server data before cloud initialization.', {
          uid,
          path: cloudPath,
        });
        scheduleInitialSyncRetry(uid);
      }
    }
  } catch (error) {
    if (readTimeout) clearTimeout(readTimeout);
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
      console.error('[FirebaseSync] Initial cloud restoration stopped by Firestore quota.', {
        uid,
        path: cloudPath,
        error,
      });
      return false;
    }
    console.error('[FirebaseSync] Initial cloud restoration failed; local data is being retained and server updates will be retried.', {
      uid,
      path: cloudPath,
      error,
    });
    scheduleInitialSyncRetry(uid);
  }

  if (!isValidSession()) return false;

  unsubscribeSnapshot = onSnapshot(
    collection(db, 'users', uid, 'mybudget_backup'),
    async (snapshot) => {
      if (!isValidSession() || snapshot.metadata.fromCache) {
        return;
      }

      try {
        const records = snapshot.docs
          .filter((document) => {
            if (document.metadata.hasPendingWrites) {
              console.info('[FirebaseSync] Skipped a snapshot record with a pending local Firestore write.', {
                uid,
                documentId: document.id,
              });
              return false;
            }
            return true;
          })
          .map((document) => {
            const payload = document.data() as Partial<FirebaseSyncRecord>;
            return {
              ...payload,
              key: typeof payload.key === 'string' ? payload.key : '',
              documentId: document.id,
            } as FirebaseSyncRecord;
          });
        await restoreCloudRecords(uid, records);
        if (!isValidSession()) return;

        if (!initialSyncComplete) {
          await queueLocalValuesMissingFromCloud(uid, records);
          if (!isValidSession()) return;
          initialSyncComplete = true;
          cloudInitializedUid = uid;
          clearInitialSyncRetry(uid);
          console.info('[FirebaseSync] Cloud data initialization completed from the server listener.', {
            uid,
            path: cloudPath,
          });
        }
        void syncLocalToFirebaseSafely(uid);
      } catch (error) {
        console.error('[FirebaseSync] Failed to apply a server snapshot.', {
          uid,
          path: cloudPath,
          error,
        });
        scheduleInitialSyncRetry(uid);
      }
    },
    (error) => {
      if (isQuotaExhausted(error)) {
        tripQuotaBreaker();
      }
      console.error('[FirebaseSync] Cloud snapshot listener failed.', {
        uid,
        path: cloudPath,
        error,
      });
      if (!isQuotaExhausted(error)) {
        scheduleInitialSyncRetry(uid);
      }
    }
  );

  const onAppStateChange = (state: AppStateStatus) => {
    if (state === 'active' && isValidSession()) {
      void syncLocalToFirebaseSafely(uid);
    }
  };
  unsubscribeAppState = AppState.addEventListener('change', onAppStateChange);
  return initialFetchSucceeded && !initialReadTimedOut;
}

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
const syncQueues = new Map<string, Promise<void>>();
let unsubscribeSnapshot: (() => void) | null = null;
let unsubscribeAppState: { remove: () => void } | null = null;
let activeSyncUid: string | null = null;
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
        await startFirebaseSync(uid);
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
      await startFirebaseSync(uid);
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
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

async function getLocalUpdatedAt(uid: string, key: string): Promise<number> {
  const raw = await AsyncStorage.getItem(localTimestampKey(uid, key));
  return raw ? Number(raw) || 0 : 0;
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
  if (auth.currentUser?.uid !== targetUid || !canUseFirestore()) {
    return {};
  }

  try {
    const snap = await getDocs(
      collection(db, 'users', targetUid, 'mybudget_backup')
    );
    if (auth.currentUser?.uid !== targetUid) {
      return {};
    }
    const data: Record<string, unknown> = {};

    for (const item of snap.docs) {
      const payload = item.data() as { key?: string; value?: unknown };
      if (payload.key && payload.value !== undefined && isSyncKey(payload.key)) {
        data[payload.key] = payload.value;
      }
    }

    return data;
  } catch (error) {
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
      return {};
    }
    throw error;
  }
}

export async function saveSnapshotToFirebase(
  targetUid: string,
  data: Record<string, unknown>
): Promise<number> {
  if (auth.currentUser?.uid !== targetUid || !canUseFirestore()) {
    return 0;
  }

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
        break;
      }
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

  await AsyncStorage.setItem(storageKey, serialized);

  if (!isSyncKey(storageKey)) return;

  const uid = auth.currentUser?.uid;
  if (!uid || auth.currentUser?.uid !== uid) return;
  const ownerUid = await AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY);
  if (ownerUid !== uid) return;

  await setLocalUpdatedAt(uid, storageKey, nowMs);
  await queuePendingChange(uid, storageKey, parsed, nowMs);

  if (auth.currentUser?.uid !== uid || !canUseFirestore()) return;
  void syncLocalToFirebaseSafely(uid);
}

export async function pushAllLocalToFirebase(
  targetUid?: string
): Promise<number> {
  const uid = targetUid || auth.currentUser?.uid;
  if (!uid || auth.currentUser?.uid !== uid || !canUseFirestore()) return 0;
  const data = await collectLocalSyncData();
  return saveSnapshotToFirebase(uid, data);
}

export async function restoreAllFromFirebase(
  targetUid?: string
): Promise<number> {
  const uid = targetUid || auth.currentUser?.uid;
  if (!uid || auth.currentUser?.uid !== uid || !canUseFirestore()) return 0;

  const cloudData = await fetchAllFirebaseData(uid);
  if (auth.currentUser?.uid !== uid || !canUseFirestore()) return 0;
  const pending = await getPendingLocalChangesForUser(uid);
  if (auth.currentUser?.uid !== uid) return 0;
  const entries: [string, string][] = [];

  for (const [key, value] of Object.entries(cloudData)) {
    if (pending[key] !== undefined || value === null) continue;
    entries.push([
      key,
      typeof value === 'string' ? value : JSON.stringify(value),
    ]);
  }

  if (entries.length) {
    await AsyncStorage.multiSet(entries);
    DeviceEventEmitter.emit(DATA_SYNCED_EVENT, { uid, count: entries.length });
  }
  return entries.length;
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

    const tsMs =
      entry.updatedAtMs || (await getLocalUpdatedAt(uid, entry.key)) || Date.now();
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
  if (!uid || auth.currentUser?.uid !== uid || !canUseFirestore()) return;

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
      return;
    }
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
  activeSyncUid = null;
}

export async function startFirebaseSync(uid: string): Promise<void> {
  if (!uid || auth.currentUser?.uid !== uid) return;

  resetQuotaBreaker();

  if (activeSyncUid === uid && unsubscribeSnapshot) {
    void syncLocalToFirebaseSafely(uid);
    return;
  }

  stopFirebaseSync();
  const currentToken = syncSessionToken;
  activeSyncUid = uid;

  const isValidSession = () =>
    currentToken === syncSessionToken &&
    auth.currentUser?.uid === uid &&
    canUseFirestore();

  let initialSyncComplete = false;

  try {
    const snap = await getDocs(
      collection(db, 'users', uid, 'mybudget_backup')
    );
    if (!isValidSession()) return;

    const existingKeys = new Set<string>();
    const cloudEntriesToRestore: [string, string][] = [];
    const pending = await getPendingLocalChangesForUser(uid);
    if (!isValidSession()) return;

    for (const d of snap.docs) {
      const p = d.data() as {
        key?: string;
        value?: unknown;
        updatedAt?: unknown;
        updatedAtMs?: unknown;
      };
      if (!p.key || !isSyncKey(p.key)) continue;
      existingKeys.add(p.key);
      const remoteTs =
        toEpochMs(p.updatedAtMs ?? p.updatedAt);
      const localTs =
        await getLocalUpdatedAt(uid, p.key);
      if (
        p.value !== undefined &&
        p.value !== null &&
        pending[p.key] === undefined &&
        remoteTs > localTs
      ) {
        await setLocalUpdatedAt(uid, p.key, remoteTs);
        cloudEntriesToRestore.push([
          p.key,
          typeof p.value === 'string' ? p.value : JSON.stringify(p.value),
        ]);
      }
    }

    if (cloudEntriesToRestore.length) {
      await AsyncStorage.multiSet(cloudEntriesToRestore);
      if (!isValidSession()) return;
      DeviceEventEmitter.emit(DATA_SYNCED_EVENT, {
        uid,
        count: cloudEntriesToRestore.length,
      });
    }

    const localData = await collectLocalSyncData();
    if (!isValidSession()) return;

    for (const [key, value] of Object.entries(localData)) {
      if (!isValidSession()) return;
      if (!existingKeys.has(key) && value !== undefined && value !== null) {
        const tsMs = (await getLocalUpdatedAt(uid, key)) || Date.now();
        await setLocalUpdatedAt(uid, key, tsMs);
        await setDoc(
          doc(db, 'users', uid, 'mybudget_backup', toSafeDocId(key)),
          {
            key,
            value,
            updatedAt: new Date(tsMs).toISOString(),
            updatedAtMs: tsMs,
          },
          { merge: true }
        );
      }
    }

    initialSyncComplete = true;
  } catch (error) {
    if (isQuotaExhausted(error)) {
      tripQuotaBreaker();
      return;
    }
  }

  if (!isValidSession()) return;

  unsubscribeSnapshot = onSnapshot(
    collection(db, 'users', uid, 'mybudget_backup'),
    async (snapshot) => {
      if (!isValidSession() || snapshot.metadata.fromCache) {
        return;
      }

      const pending = await getPendingLocalChangesForUser(uid);
      const entries: [string, string][] = [];

      for (const document of snapshot.docs) {
        if (document.metadata.hasPendingWrites) continue;
        const payload = document.data() as {
          key?: string;
          value?: unknown;
          updatedAt?: unknown;
          updatedAtMs?: unknown;
        };
        if (
          !payload.key ||
          !isSyncKey(payload.key) ||
          payload.value === undefined ||
          payload.value === null ||
          pending[payload.key] !== undefined
        ) {
          continue;
        }

        const remoteTs = toEpochMs(payload.updatedAtMs ?? payload.updatedAt);
        const localTs = await getLocalUpdatedAt(uid, payload.key);

        if (!initialSyncComplete || remoteTs > localTs) {
          await setLocalUpdatedAt(uid, payload.key, remoteTs || Date.now());
          entries.push([
            payload.key,
            typeof payload.value === 'string'
              ? payload.value
              : JSON.stringify(payload.value),
          ]);
        }
      }

      if (!isValidSession()) return;
      if (entries.length) {
        await AsyncStorage.multiSet(entries);
        DeviceEventEmitter.emit(DATA_SYNCED_EVENT, {
          uid,
          count: entries.length,
        });
      }
      if (initialSyncComplete) {
        void syncLocalToFirebaseSafely(uid);
      }
    },
    (error) => {
      if (isQuotaExhausted(error)) {
        tripQuotaBreaker();
      }
    }
  );

  const onAppStateChange = (state: AppStateStatus) => {
    if (state === 'active' && isValidSession()) {
      void syncLocalToFirebaseSafely(uid);
    }
  };
  unsubscribeAppState = AppState.addEventListener('change', onAppStateChange);
}
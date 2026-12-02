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

const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const syncQueues = new Map<string, Promise<void>>();
let unsubscribeSnapshot: (() => void) | null = null;
let unsubscribeAppState: { remove: () => void } | null = null;
let activeSyncUid: string | null = null;
let syncSessionToken = 0;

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
    await setLocalUpdatedAt(targetUid, key, nowMs);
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
  if (activeSyncUid) {
    const timer = retryTimers.get(activeSyncUid);
    if (timer) clearTimeout(timer);
    retryTimers.delete(activeSyncUid);
  }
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
      if (
        p.value !== undefined &&
        p.value !== null &&
        pending[p.key] === undefined
      ) {
        const remoteTs = toEpochMs(p.updatedAtMs ?? p.updatedAt) || Date.now();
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
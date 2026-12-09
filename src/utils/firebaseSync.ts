import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  setDoc,
} from 'firebase/firestore';
import { AppState, AppStateStatus, DeviceEventEmitter } from 'react-native';
import * as Crypto from 'expo-crypto';
import { app, auth, db } from '../firebase';

export const DATA_SYNCED_EVENT = '@mybudget_data_synced_v1';
const INITIAL_CLOUD_READ_TIMEOUT_MS = 10000;
const INITIAL_SYNC_RETRY_DELAY_MS = 30000;
const RESTORE_DIAGNOSTIC_SUMMARY_TIMEOUT_MS = 60000;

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
const syncRequested = new Set<string>();
let unsubscribeSnapshot: (() => void) | null = null;
let unsubscribeAppState: { remove: () => void } | null = null;
let activeSyncUid: string | null = null;
let cloudInitializedUid: string | null = null;
let syncSessionToken = 0;
let accountTransitionEpoch = 0;
let accountTransitionQueue: Promise<void> = Promise.resolve();

type RestoreDiagnosticErrorCategory =
  | 'permission-denied'
  | 'unauthenticated'
  | 'network'
  | 'timeout'
  | 'quota'
  | 'other';
type RestoreDiagnosticErrorCode =
  | 'permission-denied'
  | 'unauthenticated'
  | 'unavailable'
  | 'network-request-failed'
  | 'deadline-exceeded'
  | 'resource-exhausted'
  | 'other';
type RestoreDiagnosticOperation =
  | 'getDocs'
  | 'getDocsFromServer'
  | 'onSnapshot'
  | 'setDoc';
type RestoreDiagnosticModule =
  | 'budget'
  | 'savings'
  | 'income'
  | 'shopDebt'
  | 'socialReligious'
  | 'other';
type RestoreDiagnosticModuleCounts = Record<RestoreDiagnosticModule, number>;
type RestoreDiagnosticScreenModule = Exclude<
  RestoreDiagnosticModule,
  'other'
>;
type RestoreDiagnosticStorageAction =
  | 'active_snapshot_saved'
  | 'active_keys_cleared'
  | 'user_snapshot_restored'
  | 'cloud_values_replaced'
  | 'local_value_saved'
  | 'pending_values_queued'
  | 'screen_value_removed';

interface RestoreDiagnosticStorageObservation {
  phase: 'before_network' | 'after_network';
  signal: string;
  elapsedMs: number;
  ownerUid: string | null;
  authenticatedUid: string | null;
  ownerMatchesAuthenticatedUid: boolean;
  activeModuleKeyCounts: RestoreDiagnosticModuleCounts;
  activeModuleDataCounts: RestoreDiagnosticModuleCounts;
  snapshotModuleKeyCounts: RestoreDiagnosticModuleCounts;
  snapshotModuleDataCounts: RestoreDiagnosticModuleCounts;
}

interface RestoreDiagnosticStorageEvent {
  action: RestoreDiagnosticStorageAction;
  elapsedMs: number;
  keyCount: number;
  moduleKeyCounts: RestoreDiagnosticModuleCounts;
}

interface RestoreDiagnosticFirestoreEvent {
  operation: 'getDocs' | 'getDocsFromServer' | 'onSnapshot';
  event: 'start' | 'result' | 'error' | 'timeout' | 'callback' | 'registered';
  source: 'cache' | 'server' | 'unknown';
  elapsedMs: number;
  durationMs: number | null;
  documentCount: number | null;
  errorCode: RestoreDiagnosticErrorCode | null;
}

interface RestoreDiagnosticListenerCacheTransition {
  fromCache: boolean;
  toFromCache: boolean;
  elapsedMs: number;
}

interface RestoreDiagnosticScreenLoad {
  module: RestoreDiagnosticScreenModule;
  outcome: 'loaded' | 'empty' | 'error';
  hasData: boolean | null;
  itemCount: number | null;
  elapsedMs: number;
}

interface RestoreDiagnosticState {
  backupOwnerUid: string;
  authenticatedUid: string | null;
  projectId: string | null;
  startedAtMs: number;
  activationStatus: 'not_started' | 'resolved' | 'failed';
  activationErrorCategory: RestoreDiagnosticErrorCategory | null;
  localKeyScanStatus: 'not_started' | 'pending' | 'complete' | 'failed';
  activeOwnerUidMatches: boolean | null;
  activeModuleKeyCounts: RestoreDiagnosticModuleCounts | null;
  snapshotModuleKeyCounts: RestoreDiagnosticModuleCounts | null;
  storageObservations: RestoreDiagnosticStorageObservation[];
  storageEvents: RestoreDiagnosticStorageEvent[];
  firestoreEvents: RestoreDiagnosticFirestoreEvent[];
  screenLoads: RestoreDiagnosticScreenLoad[];
  storageScanSequence: number;
  preReadAuthenticatedUid: string | null;
  preReadUidMatchesBackupOwner: boolean | null;
  startAttemptCount: number;
  getDocsDurationMs: number | null;
  getDocsOutcome: string | null;
  getDocsErrorCode: RestoreDiagnosticErrorCode | null;
  getDocsDocumentCount: number | null;
  getDocsFromCache: boolean | null;
  serverReadAttempted: boolean;
  serverReadStatus: 'not_started' | 'pending' | 'success' | 'failure';
  serverReadDurationMs: number | null;
  serverReadDocumentCount: number | null;
  serverReadErrorCode: RestoreDiagnosticErrorCode | null;
  initialSnapshotDocumentCount: number | null;
  initialSnapshotFromCache: boolean | null;
  acceptedRecordCount: number;
  skippedRecordCounts: {
    unsupportedKey: number;
    invalidValue: number;
    pendingLocalChange: number;
    newerLocalTimestamp: number;
    serializationOrParsingError: number;
    uidMismatch: number;
  };
  laterServerSnapshotArrived: boolean;
  restoreCompletedSuccessfully: boolean;
  restoreQueueEnqueuedCount: number;
  restoreQueueStartedCount: number;
  restoreQueueCompletedCount: number;
  restoreQueueLastWaitMs: number | null;
  restoreQueueLastDurationMs: number | null;
  restoreQueueLastOutcome: 'completed' | 'failed' | null;
  onSnapshotRegistrationAttempted: boolean;
  onSnapshotRegistrationSucceeded: boolean | null;
  firstListenerCallbackReceived: boolean;
  firstListenerCallbackFromCache: boolean | null;
  firstListenerCallbackDocumentCount: number | null;
  listenerCacheTransitions: RestoreDiagnosticListenerCacheTransition[];
  listenerErrorCategory: RestoreDiagnosticErrorCategory | null;
  listenerErrorCode: RestoreDiagnosticErrorCode | null;
  retryScheduledCount: number;
  retryAttemptNumber: number;
  retryLastOutcome: string | null;
  operationErrorCounts: Record<
    RestoreDiagnosticOperation,
    Partial<Record<RestoreDiagnosticErrorCategory, number>>
  >;
  lastPermissionDeniedOperation: RestoreDiagnosticOperation | null;
  lastOperationError: {
    operation: RestoreDiagnosticOperation;
    code: RestoreDiagnosticErrorCode;
    category: RestoreDiagnosticErrorCategory;
  } | null;
  emitted: boolean;
  summaryTimer: ReturnType<typeof setTimeout> | null;
}

const restoreDiagnostics = new Map<string, RestoreDiagnosticState>();

function createModuleKeyCounts(): RestoreDiagnosticModuleCounts {
  return {
    budget: 0,
    savings: 0,
    income: 0,
    shopDebt: 0,
    socialReligious: 0,
    other: 0,
  };
}

function createRestoreDiagnosticState(
  backupOwnerUid: string,
  authenticatedUid: string | null
): RestoreDiagnosticState {
  const state: RestoreDiagnosticState = {
    backupOwnerUid,
    authenticatedUid,
    projectId: app.options.projectId ?? null,
    startedAtMs: Date.now(),
    activationStatus: 'not_started',
    activationErrorCategory: null,
    localKeyScanStatus: 'not_started',
    activeOwnerUidMatches: null,
    activeModuleKeyCounts: null,
    snapshotModuleKeyCounts: null,
    storageObservations: [],
    storageEvents: [],
    firestoreEvents: [],
    screenLoads: [],
    storageScanSequence: 0,
    preReadAuthenticatedUid: null,
    preReadUidMatchesBackupOwner: null,
    startAttemptCount: 0,
    getDocsDurationMs: null,
    getDocsOutcome: null,
    getDocsErrorCode: null,
    getDocsDocumentCount: null,
    getDocsFromCache: null,
    serverReadAttempted: false,
    serverReadStatus: 'not_started',
    serverReadDurationMs: null,
    serverReadDocumentCount: null,
    serverReadErrorCode: null,
    initialSnapshotDocumentCount: null,
    initialSnapshotFromCache: null,
    acceptedRecordCount: 0,
    skippedRecordCounts: {
      unsupportedKey: 0,
      invalidValue: 0,
      pendingLocalChange: 0,
      newerLocalTimestamp: 0,
      serializationOrParsingError: 0,
      uidMismatch: 0,
    },
    laterServerSnapshotArrived: false,
    restoreCompletedSuccessfully: false,
    restoreQueueEnqueuedCount: 0,
    restoreQueueStartedCount: 0,
    restoreQueueCompletedCount: 0,
    restoreQueueLastWaitMs: null,
    restoreQueueLastDurationMs: null,
    restoreQueueLastOutcome: null,
    onSnapshotRegistrationAttempted: false,
    onSnapshotRegistrationSucceeded: null,
    firstListenerCallbackReceived: false,
    firstListenerCallbackFromCache: null,
    firstListenerCallbackDocumentCount: null,
    listenerCacheTransitions: [],
    listenerErrorCategory: null,
    listenerErrorCode: null,
    retryScheduledCount: 0,
    retryAttemptNumber: 0,
    retryLastOutcome: null,
    operationErrorCounts: {
      getDocs: {},
      getDocsFromServer: {},
      onSnapshot: {},
      setDoc: {},
    },
    lastPermissionDeniedOperation: null,
    lastOperationError: null,
    emitted: false,
    summaryTimer: null,
  };
  state.summaryTimer = setTimeout(() => {
    void emitRestoreDiagnosticSummary(state);
  }, RESTORE_DIAGNOSTIC_SUMMARY_TIMEOUT_MS);
  return state;
}

function getRestoreDiagnosticState(
  backupOwnerUid: string,
  authenticatedUid: string | null
): RestoreDiagnosticState {
  const existing = restoreDiagnostics.get(backupOwnerUid);
  if (existing) return existing;

  const state = createRestoreDiagnosticState(
    backupOwnerUid,
    authenticatedUid
  );
  restoreDiagnostics.set(backupOwnerUid, state);
  return state;
}

export function beginFirebaseRestoreDiagnostic(uid: string): void {
  const previous = restoreDiagnostics.get(uid);
  if (previous?.summaryTimer) clearTimeout(previous.summaryTimer);
  restoreDiagnostics.set(
    uid,
    createRestoreDiagnosticState(uid, auth.currentUser?.uid ?? null)
  );
}

function getRestoreDiagnosticErrorCategory(
  error: unknown
): RestoreDiagnosticErrorCategory {
  const code = getRestoreDiagnosticErrorCode(error);
  if (code === 'permission-denied') return 'permission-denied';
  if (code === 'unauthenticated') return 'unauthenticated';
  if (code === 'unavailable' || code === 'network-request-failed') {
    return 'network';
  }
  if (code === 'deadline-exceeded') return 'timeout';
  if (code === 'resource-exhausted') return 'quota';

  const value = error as { message?: unknown };
  const message =
    typeof value?.message === 'string' ? value.message.toLowerCase() : '';
  if (message.includes('permission') && message.includes('denied')) {
    return 'permission-denied';
  }
  if (message.includes('unauthenticated')) return 'unauthenticated';
  if (message.includes('network') || message.includes('offline')) {
    return 'network';
  }
  if (message.includes('timeout') || message.includes('timed out')) {
    return 'timeout';
  }
  if (message.includes('quota')) return 'quota';
  return 'other';
}

function getRestoreDiagnosticErrorCode(
  error: unknown
): RestoreDiagnosticErrorCode {
  const value = error as { code?: unknown };
  const code =
    typeof value?.code === 'string'
      ? value.code.toLowerCase().replace(/^firestore\//, '')
      : '';
  if (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    code === 'unavailable' ||
    code === 'network-request-failed' ||
    code === 'deadline-exceeded' ||
    code === 'resource-exhausted'
  ) {
    return code;
  }
  return 'other';
}

function getDiagnosticErrorSource(
  error: unknown
): RestoreDiagnosticFirestoreEvent['source'] {
  return getRestoreDiagnosticErrorCode(error) === 'permission-denied'
    ? 'server'
    : 'unknown';
}

function recordRestoreDiagnosticOperationError(
  uid: string,
  operation: RestoreDiagnosticOperation,
  error: unknown,
  expectedState?: RestoreDiagnosticState
): RestoreDiagnosticErrorCategory {
  const diagnostics = expectedState ?? restoreDiagnostics.get(uid);
  const category = getRestoreDiagnosticErrorCategory(error);
  if (
    !diagnostics ||
    (expectedState && restoreDiagnostics.get(uid) !== expectedState)
  ) {
    return category;
  }

  const counts = diagnostics.operationErrorCounts[operation];
  counts[category] = (counts[category] ?? 0) + 1;
  diagnostics.lastOperationError = {
    operation,
    code: getRestoreDiagnosticErrorCode(error),
    category,
  };
  if (category === 'permission-denied') {
    diagnostics.lastPermissionDeniedOperation = operation;
  }
  return category;
}

function getDiagnosticModule(key: string): RestoreDiagnosticModule {
  if (key.startsWith('@mybudget_budget_')) return 'budget';
  if (key.startsWith('@mybudget_savings_')) return 'savings';
  if (key.startsWith('@income_fy_')) return 'income';
  if (
    key === '@mybudget_debt_shops_v2' ||
    key === '@mybudget_shop_product_catalog_v2' ||
    key === '@mybudget_shop_unit_usage_v1' ||
    key.startsWith('@mybudget_shop_debt_v2_') ||
    key.startsWith('@mybudget_shop_debt_v3_')
  ) {
    return 'shopDebt';
  }
  if (key.startsWith('@MyBudgetApp_SocialReligious_')) {
    return 'socialReligious';
  }
  return 'other';
}

function captureLocalStorageDiagnostics(
  uid: string,
  diagnostics: RestoreDiagnosticState,
  phase: 'before_network' | 'after_network',
  signal: string
): void {
  if (auth.currentUser?.uid !== uid) return;
  diagnostics.localKeyScanStatus = 'pending';
  const sequence = ++diagnostics.storageScanSequence;
  void Promise.resolve()
    .then(async () => {
      const allKeys = await AsyncStorage.getAllKeys();
      const activeKeys = allKeys.filter(isSyncKey);
      const snapshotPrefix = `${USER_SNAPSHOT_PREFIX}${uid}_`;
      const snapshotKeys = allKeys.filter((key) =>
        isUserSnapshotKeyForUid(key, uid)
      );
      const activeDataKeys = activeKeys.filter(
        (key) => getDiagnosticModule(key) !== 'other'
      );
      const snapshotDataKeys = snapshotKeys.filter((key) => {
        try {
          return (
            getDiagnosticModule(
              decodeURIComponent(key.slice(snapshotPrefix.length))
            ) !== 'other'
          );
        } catch {
          return false;
        }
      });
      const [ownerUid, activePairs, snapshotPairs] = await Promise.all([
        AsyncStorage.getItem(LOCAL_DATA_OWNER_KEY),
        activeDataKeys.length
          ? AsyncStorage.multiGet(activeDataKeys)
          : Promise.resolve([]),
        snapshotDataKeys.length
          ? AsyncStorage.multiGet(snapshotDataKeys)
          : Promise.resolve([]),
      ]);

      if (restoreDiagnostics.get(uid) !== diagnostics) return;
      const activeCounts = createModuleKeyCounts();
      const activeDataCounts = createModuleKeyCounts();
      const snapshotCounts = createModuleKeyCounts();
      const snapshotDataCounts = createModuleKeyCounts();

      for (const key of activeKeys) {
        activeCounts[getDiagnosticModule(key)]++;
      }
      for (const [key, raw] of activePairs) {
        if (raw !== null && raw.length > 0) {
          activeDataCounts[getDiagnosticModule(key)]++;
        }
      }
      for (const snapshotKey of snapshotKeys) {
        const encodedKey = snapshotKey.slice(snapshotPrefix.length);
        try {
          const storageKey = decodeURIComponent(encodedKey);
          if (isSyncKey(storageKey)) {
            snapshotCounts[getDiagnosticModule(storageKey)]++;
          }
        } catch {
          snapshotCounts.other++;
        }
      }
      for (const [snapshotKey, raw] of snapshotPairs) {
        const encodedKey = snapshotKey.slice(snapshotPrefix.length);
        try {
          const storageKey = decodeURIComponent(encodedKey);
          if (raw !== null && raw.length > 0) {
            snapshotDataCounts[getDiagnosticModule(storageKey)]++;
          }
        } catch {
          snapshotDataCounts.other++;
        }
      }

      diagnostics.activeOwnerUidMatches = ownerUid === uid;
      diagnostics.activeModuleKeyCounts = activeCounts;
      diagnostics.snapshotModuleKeyCounts = snapshotCounts;
      diagnostics.localKeyScanStatus = 'complete';
      const observation: RestoreDiagnosticStorageObservation = {
        phase,
        signal,
        elapsedMs: Date.now() - diagnostics.startedAtMs,
        ownerUid,
        authenticatedUid: auth.currentUser?.uid ?? null,
        ownerMatchesAuthenticatedUid:
          ownerUid === (auth.currentUser?.uid ?? null),
        activeModuleKeyCounts: activeCounts,
        activeModuleDataCounts: activeDataCounts,
        snapshotModuleKeyCounts: snapshotCounts,
        snapshotModuleDataCounts: snapshotDataCounts,
      };
      if (phase === 'before_network') {
        const existingIndex = diagnostics.storageObservations.findIndex(
          (item) => item.phase === 'before_network'
        );
        if (existingIndex >= 0) {
          diagnostics.storageObservations[existingIndex] = observation;
        } else {
          diagnostics.storageObservations.unshift(observation);
        }
      } else {
        diagnostics.storageObservations.push(observation);
        if (diagnostics.storageObservations.length > 8) {
          diagnostics.storageObservations.splice(1, 1);
        }
      }
    })
    .catch(() => {
      if (
        restoreDiagnostics.get(uid) === diagnostics &&
        sequence === diagnostics.storageScanSequence
      ) {
        diagnostics.localKeyScanStatus = 'failed';
      }
    });
}

function recordDiagnosticStorageOperation(
  uid: string | null,
  action: RestoreDiagnosticStorageAction,
  keys: string[]
): void {
  if (!uid) return;
  const diagnostics = restoreDiagnostics.get(uid);
  if (!diagnostics || diagnostics.emitted) return;
  const moduleKeyCounts = createModuleKeyCounts();
  for (const key of keys) {
    moduleKeyCounts[getDiagnosticModule(key)]++;
  }
  diagnostics.storageEvents.push({
    action,
    elapsedMs: Date.now() - diagnostics.startedAtMs,
    keyCount: keys.length,
    moduleKeyCounts,
  });
  if (diagnostics.storageEvents.length > 30) {
    diagnostics.storageEvents.shift();
  }
}

function recordDiagnosticFirestoreEvent(
  uid: string,
  event: Omit<RestoreDiagnosticFirestoreEvent, 'elapsedMs'>,
  captureStorageAfterNetwork = true
): void {
  const diagnostics = restoreDiagnostics.get(uid);
  if (!diagnostics || diagnostics.emitted) return;
  diagnostics.firestoreEvents.push({
    ...event,
    elapsedMs: Date.now() - diagnostics.startedAtMs,
  });
  if (diagnostics.firestoreEvents.length > 20) {
    diagnostics.firestoreEvents.shift();
  }
  if (
    captureStorageAfterNetwork &&
    (event.source === 'server' ||
      (event.event === 'error' && event.source === 'unknown'))
  ) {
    captureLocalStorageDiagnostics(
      uid,
      diagnostics,
      'after_network',
      `${event.operation}_${event.event}`
    );
  }
}

function startDiagnosticServerRead(
  uid: string,
  diagnostics: RestoreDiagnosticState
): void {
  if (
    diagnostics.serverReadAttempted ||
    diagnostics.emitted ||
    restoreDiagnostics.get(uid) !== diagnostics ||
    auth.currentUser?.uid !== uid
  ) {
    return;
  }

  diagnostics.serverReadAttempted = true;
  diagnostics.serverReadStatus = 'pending';
  const startedAtMs = Date.now();
  recordDiagnosticFirestoreEvent(
    uid,
    {
      operation: 'getDocsFromServer',
      event: 'start',
      source: 'unknown',
      durationMs: null,
      documentCount: null,
      errorCode: null,
    },
    false
  );

  const recordFailure = (error: unknown) => {
    const durationMs = Date.now() - startedAtMs;
    const errorCode = getRestoreDiagnosticErrorCode(error);
    recordRestoreDiagnosticOperationError(
      uid,
      'getDocsFromServer',
      error,
      diagnostics
    );
    if (restoreDiagnostics.get(uid) === diagnostics) {
      diagnostics.serverReadStatus = 'failure';
      diagnostics.serverReadDurationMs = durationMs;
      diagnostics.serverReadErrorCode = errorCode;
    }
    recordDiagnosticFirestoreEvent(
      uid,
      {
        operation: 'getDocsFromServer',
        event: 'error',
        source: getDiagnosticErrorSource(error),
        durationMs,
        documentCount: null,
        errorCode,
      },
      false
    );
  };

  let serverReadPromise: ReturnType<typeof getDocsFromServer>;
  try {
    serverReadPromise = getDocsFromServer(
      collection(db, 'users', uid, 'mybudget_backup')
    );
  } catch (error) {
    recordFailure(error);
    return;
  }

  void serverReadPromise
    .then((snapshot) => {
      const durationMs = Date.now() - startedAtMs;
      if (restoreDiagnostics.get(uid) === diagnostics) {
        diagnostics.serverReadStatus = 'success';
        diagnostics.serverReadDurationMs = durationMs;
        diagnostics.serverReadDocumentCount = snapshot.size;
      }
      recordDiagnosticFirestoreEvent(
        uid,
        {
          operation: 'getDocsFromServer',
          event: 'result',
          source: 'server',
          durationMs,
          documentCount: snapshot.size,
          errorCode: null,
        },
        false
      );
    })
    .catch(recordFailure);
}

export function recordFirebaseModuleLoad(
  module: RestoreDiagnosticScreenModule,
  outcome: RestoreDiagnosticScreenLoad['outcome'],
  hasData: boolean | null,
  itemCount: number | null
): void {
  const uid = auth.currentUser?.uid;
  const diagnostics = uid ? restoreDiagnostics.get(uid) : undefined;
  if (!diagnostics || diagnostics.emitted) return;
  diagnostics.screenLoads.push({
    module,
    outcome,
    hasData,
    itemCount,
    elapsedMs: Date.now() - diagnostics.startedAtMs,
  });
  if (diagnostics.screenLoads.length > 20) {
    diagnostics.screenLoads.shift();
  }
}

export function recordFirebaseDiagnosticStorageRemoval(
  module: RestoreDiagnosticScreenModule
): void {
  const uid = auth.currentUser?.uid;
  const diagnostics = uid ? restoreDiagnostics.get(uid) : undefined;
  if (!diagnostics || diagnostics.emitted) return;
  const moduleKeyCounts = createModuleKeyCounts();
  moduleKeyCounts[module]++;
  diagnostics.storageEvents.push({
    action: 'screen_value_removed',
    elapsedMs: Date.now() - diagnostics.startedAtMs,
    keyCount: 1,
    moduleKeyCounts,
  });
  if (diagnostics.storageEvents.length > 30) {
    diagnostics.storageEvents.shift();
  }
}

export function recordFirebaseRestoreActivation(
  uid: string,
  status: 'resolved' | 'failed',
  error?: unknown
): void {
  const diagnostics = getRestoreDiagnosticState(
    uid,
    auth.currentUser?.uid ?? null
  );
  diagnostics.activationStatus = status;
  diagnostics.activationErrorCategory =
    status === 'failed' ? getRestoreDiagnosticErrorCategory(error) : null;
  captureLocalStorageDiagnostics(uid, diagnostics, 'before_network', 'activation');
}

async function getUidFingerprint(uid: string | null): Promise<string | null> {
  if (!uid) return null;
  try {
    const digest = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      uid
    );
    return digest.slice(0, 12);
  } catch {
    return null;
  }
}

async function emitRestoreDiagnosticSummary(
  state: RestoreDiagnosticState
): Promise<void> {
  if (state.emitted) return;
  state.emitted = true;
  if (state.summaryTimer) {
    clearTimeout(state.summaryTimer);
    state.summaryTimer = null;
  }

  const [authenticatedUidFingerprint, backupOwnerUidFingerprint] =
    await Promise.all([
      getUidFingerprint(state.authenticatedUid),
      getUidFingerprint(state.backupOwnerUid),
    ]);
  const preReadAuthenticatedUidFingerprint = await getUidFingerprint(
    state.preReadAuthenticatedUid
  );
  const storageObservations = await Promise.all(
    state.storageObservations.map(async (observation) => {
      const {
        ownerUid,
        authenticatedUid,
        ...safeObservation
      } = observation;
      const [
        ownerUidFingerprint,
        observationAuthenticatedUidFingerprint,
      ] = await Promise.all([
        getUidFingerprint(ownerUid),
        getUidFingerprint(authenticatedUid),
      ]);
      return {
        ...safeObservation,
        ownerUidFingerprint,
        authenticatedUidFingerprint:
          observationAuthenticatedUidFingerprint,
      };
    })
  );
  const beforeNetworkObservation = state.storageObservations.find(
    (observation) => observation.phase === 'before_network'
  );
  const afterNetworkObservations = state.storageObservations.filter(
    (observation) => observation.phase === 'after_network'
  );
  const afterNetworkObservation =
    afterNetworkObservations[afterNetworkObservations.length - 1];
  const financialModules: RestoreDiagnosticScreenModule[] = [
    'budget',
    'savings',
    'income',
    'shopDebt',
    'socialReligious',
  ];
  const countFinancialDataKeys = (
    counts: RestoreDiagnosticModuleCounts | undefined
  ) =>
    counts
      ? financialModules.reduce((total, module) => total + counts[module], 0)
      : null;
  const dataPresentWhenScreenLoadedEmpty = state.screenLoads.some(
    (load) =>
      load.outcome === 'empty' &&
      ((afterNetworkObservation?.activeModuleDataCounts[load.module] ?? 0) >
        0 ||
        (beforeNetworkObservation?.activeModuleDataCounts[load.module] ?? 0) >
          0)
  );
  const diagnosticSignals = {
    accountOwnershipMismatchObserved: state.storageObservations.some(
      (observation) => !observation.ownerMatchesAuthenticatedUid
    ),
    financialDataKeyCountBeforeNetwork: beforeNetworkObservation
      ? countFinancialDataKeys(beforeNetworkObservation.activeModuleDataCounts)
      : null,
    financialDataKeyCountAfterNetwork: afterNetworkObservation
      ? countFinancialDataKeys(afterNetworkObservation.activeModuleDataCounts)
      : null,
    financialDataKeyCountDropped:
      beforeNetworkObservation && afterNetworkObservation
        ? (countFinancialDataKeys(
            beforeNetworkObservation.activeModuleDataCounts
          ) ?? 0) >
          (countFinancialDataKeys(
            afterNetworkObservation.activeModuleDataCounts
          ) ?? 0)
        : false,
    activeStorageClearObserved: state.storageEvents.some(
      (event) => event.action === 'active_keys_cleared'
    ),
    snapshotRestoreObserved: state.storageEvents.some(
      (event) => event.action === 'user_snapshot_restored'
    ),
    cloudReplacementObserved: state.storageEvents.some(
      (event) => event.action === 'cloud_values_replaced'
    ),
    localValueSaveObserved: state.storageEvents.some(
      (event) => event.action === 'local_value_saved'
    ),
    moduleValueRemovalObserved: state.storageEvents.some(
      (event) => event.action === 'screen_value_removed'
    ),
    firestorePermissionDeniedObserved: state.firestoreEvents.some(
      (event) => event.errorCode === 'permission-denied'
    ),
    screenLoadErrorObserved: state.screenLoads.some(
      (load) => load.outcome === 'error'
    ),
    screenLoadedEmptyWhileLocalDataPresent:
      dataPresentWhenScreenLoadedEmpty,
  };

  console.info(
    '[FirebaseRestoreDiagnostic]',
    JSON.stringify({
      projectId: state.projectId,
      authenticatedUidFingerprint,
      backupOwnerUidFingerprint,
      authenticatedUidMatchesBackupOwner:
        state.authenticatedUid === state.backupOwnerUid,
      activationStatus: state.activationStatus,
      activationErrorCategory: state.activationErrorCategory,
      localKeyScanStatus: state.localKeyScanStatus,
      activeOwnerUidMatches: state.activeOwnerUidMatches,
      activeModuleKeyCounts: state.activeModuleKeyCounts,
      snapshotModuleKeyCounts: state.snapshotModuleKeyCounts,
      storageObservations,
      storageEvents: state.storageEvents,
      firestoreEvents: state.firestoreEvents,
      screenLoads: state.screenLoads,
      diagnosticSignals,
      preReadAuthenticatedUidFingerprint,
      preReadUidMatchesBackupOwner: state.preReadUidMatchesBackupOwner,
      startAttemptCount: state.startAttemptCount,
      getDocsDurationMs: state.getDocsDurationMs,
      getDocsOutcome: state.getDocsOutcome,
      getDocsErrorCode: state.getDocsErrorCode,
      getDocsDocumentCount: state.getDocsDocumentCount,
      getDocsFromCache: state.getDocsFromCache,
      serverReadAttempted: state.serverReadAttempted,
      serverReadStatus: state.serverReadStatus,
      serverReadDurationMs: state.serverReadDurationMs,
      serverReadDocumentCount: state.serverReadDocumentCount,
      serverReadErrorCode: state.serverReadErrorCode,
      initialSnapshotDocumentCount: state.initialSnapshotDocumentCount,
      initialSnapshotFromCache: state.initialSnapshotFromCache,
      acceptedRecordCount: state.acceptedRecordCount,
      skippedRecordCounts: state.skippedRecordCounts,
      laterServerSnapshotArrived: state.laterServerSnapshotArrived,
      restoreCompletedSuccessfully: state.restoreCompletedSuccessfully,
      restoreQueueEnqueuedCount: state.restoreQueueEnqueuedCount,
      restoreQueueStartedCount: state.restoreQueueStartedCount,
      restoreQueueCompletedCount: state.restoreQueueCompletedCount,
      restoreQueueLastWaitMs: state.restoreQueueLastWaitMs,
      restoreQueueLastDurationMs: state.restoreQueueLastDurationMs,
      restoreQueueLastOutcome: state.restoreQueueLastOutcome,
      onSnapshotRegistrationAttempted:
        state.onSnapshotRegistrationAttempted,
      onSnapshotRegistrationSucceeded:
        state.onSnapshotRegistrationSucceeded,
      firstListenerCallbackReceived: state.firstListenerCallbackReceived,
      firstListenerCallbackFromCache:
        state.firstListenerCallbackFromCache,
      firstListenerCallbackDocumentCount:
        state.firstListenerCallbackDocumentCount,
      listenerCacheTransitions: state.listenerCacheTransitions,
      listenerErrorCategory: state.listenerErrorCategory,
      listenerErrorCode: state.listenerErrorCode,
      retryScheduledCount: state.retryScheduledCount,
      retryAttemptNumber: state.retryAttemptNumber,
      retryLastOutcome: state.retryLastOutcome,
      operationErrorCounts: state.operationErrorCounts,
      lastPermissionDeniedOperation: state.lastPermissionDeniedOperation,
      lastOperationError: state.lastOperationError,
    })
  );
}

function resetRestoreDiagnosticRecordCounts(
  state: RestoreDiagnosticState
): void {
  state.acceptedRecordCount = 0;
  state.skippedRecordCounts.unsupportedKey = 0;
  state.skippedRecordCounts.invalidValue = 0;
  state.skippedRecordCounts.pendingLocalChange = 0;
  state.skippedRecordCounts.newerLocalTimestamp = 0;
  state.skippedRecordCounts.serializationOrParsingError = 0;
}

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
    recordDiagnosticStorageOperation(
      ownerUid,
      'active_snapshot_saved',
      pairs.filter(([, raw]) => raw !== null).map(([key]) => key)
    );
  }
}

async function clearLocalSyncData(diagnosticUid: string | null): Promise<void> {
  const allKeys = await AsyncStorage.getAllKeys();
  const syncKeys = allKeys.filter(isSyncKey);
  if (syncKeys.length) {
    await AsyncStorage.multiRemove(syncKeys);
    recordDiagnosticStorageOperation(
      diagnosticUid,
      'active_keys_cleared',
      syncKeys
    );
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
    recordDiagnosticStorageOperation(
      uid,
      'user_snapshot_restored',
      entries.map(([key]) => key)
    );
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
      await clearLocalSyncData(ownerUid);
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

      await clearLocalSyncData(ownerUid ?? uid);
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
  return getPendingChangesFromPairs(pairs);
}

async function getPendingLocalChangesForKeys(
  uid: string,
  storageKeys: string[],
  diagnostics?: RestoreDiagnosticState
): Promise<Record<string, unknown>> {
  const keys = storageKeys.map((key) => pendingKey(uid, key));
  const pairs = keys.length ? await AsyncStorage.multiGet(keys) : [];
  return getPendingChangesFromPairs(pairs, diagnostics);
}

function getPendingChangesFromPairs(
  pairs: readonly (readonly [string, string | null])[],
  diagnostics?: RestoreDiagnosticState
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};

  for (const [, raw] of pairs) {
    if (!raw) continue;
    try {
      const entry = JSON.parse(raw) as { key?: string; value?: unknown };
      if (entry.key && isSyncKey(entry.key) && entry.value !== undefined) {
        changes[entry.key] = entry.value;
      }
    } catch (error) {
      if (diagnostics) {
        diagnostics.skippedRecordCounts.serializationOrParsingError++;
      }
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
      recordRestoreDiagnosticOperationError(targetUid, 'setDoc', error);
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
    recordDiagnosticStorageOperation(uid, 'local_value_saved', [storageKey]);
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

function getFirebaseRecordSignature(record: FirebaseSyncRecord): string {
  const signature = JSON.stringify([
    record.key,
    record.value,
    record.updatedAtMs,
    record.updatedAt,
  ]);
  if (signature === undefined) {
    throw new Error(`Unable to compare cloud record "${record.key}".`);
  }
  return signature;
}

function scheduleInitialSyncRetry(uid: string): void {
  if (initialSyncRetryTimers.has(uid)) return;
  const diagnostics = restoreDiagnostics.get(uid);
  if (diagnostics) diagnostics.retryScheduledCount++;
  initialSyncRetryTimers.set(
    uid,
    setTimeout(() => {
      initialSyncRetryTimers.delete(uid);
      if (auth.currentUser?.uid === uid) {
        const currentDiagnostics = restoreDiagnostics.get(uid);
        if (currentDiagnostics) {
          currentDiagnostics.retryAttemptNumber++;
          currentDiagnostics.retryLastOutcome = 'started';
        }
        void startFirebaseSync(uid);
      } else {
        const currentDiagnostics = restoreDiagnostics.get(uid);
        if (currentDiagnostics) {
          currentDiagnostics.retryLastOutcome = 'skipped_uid_mismatch';
        }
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
  records: FirebaseSyncRecord[],
  diagnostics?: RestoreDiagnosticState
): Promise<number> {
  if (auth.currentUser?.uid !== uid) {
    if (diagnostics) diagnostics.skippedRecordCounts.uidMismatch++;
    console.warn('[FirebaseSync] Skipped restore because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }
  if (!canUseFirestore()) {
    console.warn('[FirebaseSync] Skipped restore because the authenticated UID does not match.', {
      uid,
      authenticatedUid: auth.currentUser?.uid ?? null,
    });
    return 0;
  }

  const epoch = accountTransitionEpoch;
  let restoredCount = 0;
  let operationStartedAt: number | null = null;
  const queuedAt = Date.now();
  if (diagnostics) diagnostics.restoreQueueEnqueuedCount++;
  const transition = enqueueAccountOperation(async () => {
    const startedAt = Date.now();
    operationStartedAt = startedAt;
    if (diagnostics && restoreDiagnostics.get(uid) === diagnostics) {
      diagnostics.restoreQueueStartedCount++;
      diagnostics.restoreQueueLastWaitMs = startedAt - queuedAt;
    }

    if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
      if (diagnostics && auth.currentUser?.uid !== uid) {
        diagnostics.skippedRecordCounts.uidMismatch++;
      }
      console.warn('[FirebaseSync] Skipped restore after an account transition.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }

    const validRecords: FirebaseSyncRecord[] = [];
    for (const record of records) {
      if (!isSyncKey(record.key)) {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.unsupportedKey++;
        }
        console.warn('[FirebaseSync] Skipped an unsupported or empty cloud record.', {
          uid,
          key: record.key,
        });
        continue;
      }
      if (record.value === undefined || record.value === null) {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.invalidValue++;
        }
        console.warn('[FirebaseSync] Skipped an unsupported or empty cloud record.', {
          uid,
          key: record.key,
        });
        continue;
      }
      validRecords.push(record);
    }
    if (!validRecords.length) return 0;

    const [pending, localPairs, timestampPairs] = await Promise.all([
      getPendingLocalChangesForKeys(
        uid,
        validRecords.map((record) => record.key),
        diagnostics
      ),
      AsyncStorage.multiGet(validRecords.map((record) => record.key)),
      AsyncStorage.multiGet(
        validRecords.map((record) => localTimestampKey(uid, record.key))
      ),
    ]);
    if (epoch !== accountTransitionEpoch || auth.currentUser?.uid !== uid) {
      if (diagnostics && auth.currentUser?.uid !== uid) {
        diagnostics.skippedRecordCounts.uidMismatch++;
      }
      return 0;
    }

    const localValues = new Map(localPairs);
    const localTimestamps = new Map(timestampPairs);
    const storageEntries: [string, string][] = [];
    const timestampEntries: [string, string][] = [];
    const futureTimestampLimit = Date.now() + 5 * 60 * 1000;

    for (const record of validRecords) {
      let remoteTimestamp: number;
      try {
        remoteTimestamp = toEpochMs(
          record.updatedAtMs ?? record.updatedAt
        );
      } catch (error) {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.serializationOrParsingError++;
        }
        throw error;
      }
      const localTimestampRaw = localTimestamps.get(
        localTimestampKey(uid, record.key)
      );
      const parsedLocalTimestamp = localTimestampRaw
        ? Number(localTimestampRaw)
        : 0;
      const localTimestamp =
        Number.isFinite(parsedLocalTimestamp) && parsedLocalTimestamp >= 0
          ? parsedLocalTimestamp
          : 0;
      const localRaw = localValues.get(record.key) ?? null;
      let serialized: string | undefined;
      try {
        serialized =
          typeof record.value === 'string'
            ? record.value
            : JSON.stringify(record.value);
      } catch (error) {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.serializationOrParsingError++;
        }
        throw error;
      }

      if (typeof serialized !== 'string') {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.serializationOrParsingError++;
        }
        console.warn('[FirebaseSync] Skipped a cloud value that cannot be serialized.', {
          uid,
          key: record.key,
        });
        continue;
      }

      if (pending[record.key] !== undefined) {
        if (diagnostics) {
          diagnostics.skippedRecordCounts.pendingLocalChange++;
        }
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
        if (diagnostics) {
          diagnostics.skippedRecordCounts.newerLocalTimestamp++;
        }
        console.info('[FirebaseSync] Preserved newer local data.', {
          uid,
          key: record.key,
          localTimestamp,
          remoteTimestamp,
        });
        continue;
      }

      if (diagnostics) diagnostics.acceptedRecordCount++;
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
      if (diagnostics && auth.currentUser?.uid !== uid) {
        diagnostics.skippedRecordCounts.uidMismatch++;
      }
      console.warn('[FirebaseSync] Aborted restore because the authenticated UID changed.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }

    try {
      if (storageEntries.length) {
        await AsyncStorage.multiSet(storageEntries);
        recordDiagnosticStorageOperation(
          uid,
          'cloud_values_replaced',
          storageEntries.map(([key]) => key)
        );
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

    const activeDiagnostics = diagnostics ?? restoreDiagnostics.get(uid);
    if (storageEntries.length && activeDiagnostics) {
      captureLocalStorageDiagnostics(
        uid,
        activeDiagnostics,
        'after_network',
        'cloud_restore'
      );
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
  if (diagnostics) {
    void transition.then(
      () => {
        if (restoreDiagnostics.get(uid) !== diagnostics) return;
        diagnostics.restoreQueueCompletedCount++;
        diagnostics.restoreQueueLastDurationMs = operationStartedAt === null
          ? null
          : Date.now() - operationStartedAt;
        diagnostics.restoreQueueLastOutcome = 'completed';
      },
      () => {
        if (restoreDiagnostics.get(uid) !== diagnostics) return;
        diagnostics.restoreQueueCompletedCount++;
        diagnostics.restoreQueueLastDurationMs = operationStartedAt === null
          ? null
          : Date.now() - operationStartedAt;
        diagnostics.restoreQueueLastOutcome = 'failed';
      }
    );
  }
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
      recordRestoreDiagnosticOperationError(uid, 'setDoc', error);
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

  const activeSync = syncQueues.get(uid);
  if (activeSync) {
    syncRequested.add(uid);
    await activeSync.catch(() => undefined);
    return;
  }

  const currentSync = Promise.resolve().then(async () => {
    do {
      syncRequested.delete(uid);
      await flushPendingChanges(uid);
    } while (
      syncRequested.has(uid) &&
      auth.currentUser?.uid === uid &&
      canUseFirestore()
    );
  });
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
    syncRequested.delete(uid);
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
    if (
      syncRequested.delete(uid) &&
      auth.currentUser?.uid === uid &&
      canUseFirestore()
    ) {
      void syncLocalToFirebaseSafely(uid);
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
    const candidates = Object.entries(localData).filter(([key, value]) => {
      return (
        !existingKeys.has(key) &&
        !existingDocumentIds.has(toSafeDocId(key)) &&
        pending[key] === undefined &&
        value !== undefined &&
        value !== null &&
        value !== ''
      );
    });
    const timestampPairs = candidates.length
      ? await AsyncStorage.multiGet(
          candidates.map(([key]) => localTimestampKey(uid, key))
        )
      : [];
    const localTimestamps = new Map(timestampPairs);
    const queueEntries: [string, string][] = [];

    for (const [key, value] of candidates) {
      if (auth.currentUser?.uid !== uid) {
        console.warn('[FirebaseSync] Aborted local upload after a UID change.', {
          uid,
          authenticatedUid: auth.currentUser?.uid ?? null,
        });
        return 0;
      }

      const localTimestampRaw = localTimestamps.get(localTimestampKey(uid, key));
      const parsedLocalTimestamp = localTimestampRaw
        ? Number(localTimestampRaw)
        : 0;
      const localTimestamp =
        Number.isFinite(parsedLocalTimestamp) && parsedLocalTimestamp >= 0
          ? parsedLocalTimestamp
          : 0;
      const timestamp = localTimestamp || Date.now();
      queueEntries.push([
        pendingKey(uid, key),
        JSON.stringify({ key, value, updatedAtMs: timestamp }),
      ]);
    }

    if (auth.currentUser?.uid !== uid) {
      console.warn('[FirebaseSync] Aborted local upload before queueing after a UID change.', {
        uid,
        authenticatedUid: auth.currentUser?.uid ?? null,
      });
      return 0;
    }
    if (queueEntries.length) {
      await AsyncStorage.multiSet(queueEntries);
      recordDiagnosticStorageOperation(
        uid,
        'pending_values_queued',
        candidates.map(([key]) => key)
      );
      for (const [key] of candidates) {
        console.info('[FirebaseSync] Queued existing local data for a missing cloud record.', {
          uid,
          key,
        });
      }
    }

    const queuedCount = queueEntries.length;
    if (queuedCount > 0) {
      void syncLocalToFirebaseSafely(uid);
    }
    return queuedCount;
  });
}

export async function startFirebaseSync(uid: string): Promise<boolean> {
  const diagnostics = getRestoreDiagnosticState(
    uid,
    auth.currentUser?.uid ?? null
  );
  diagnostics.startAttemptCount++;
  if (diagnostics.startAttemptCount > 1) {
    diagnostics.retryAttemptNumber = Math.max(
      diagnostics.retryAttemptNumber,
      diagnostics.startAttemptCount - 1
    );
    diagnostics.retryLastOutcome = 'started';
  }
  if (!uid || auth.currentUser?.uid !== uid) {
    diagnostics.skippedRecordCounts.uidMismatch++;
    diagnostics.getDocsOutcome = 'uid_mismatch';
    if (diagnostics.startAttemptCount > 1) {
      diagnostics.retryLastOutcome = 'uid_mismatch';
    }
    void emitRestoreDiagnosticSummary(diagnostics);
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
    diagnostics.getDocsOutcome = 'already_initialized';
    if (diagnostics.startAttemptCount > 1) {
      diagnostics.retryLastOutcome = 'already_initialized';
    }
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
  const knownCloudRecords = new Map<string, string>();
  const cloudPath = `users/${uid}/mybudget_backup`;
  let initialReadTimedOut = false;
  let readTimeout: ReturnType<typeof setTimeout> | null = null;
  let didTimeOut = false;
  const authenticatedUidBeforeRead = auth.currentUser?.uid ?? null;
  diagnostics.preReadAuthenticatedUid = authenticatedUidBeforeRead;
  diagnostics.preReadUidMatchesBackupOwner =
    authenticatedUidBeforeRead === uid;
  const readStartedAt = Date.now();
  diagnostics.getDocsOutcome = 'pending';
  diagnostics.getDocsErrorCode = null;
  recordDiagnosticFirestoreEvent(uid, {
    operation: 'getDocs',
    event: 'start',
    source: 'unknown',
    durationMs: null,
    documentCount: null,
    errorCode: null,
  });

  try {
    startDiagnosticServerRead(uid, diagnostics);
    const snapshotPromise = getDocs(
      collection(db, 'users', uid, 'mybudget_backup')
    )
      .then((snapshot) => {
        if (restoreDiagnostics.get(uid) === diagnostics) {
          diagnostics.getDocsDurationMs = Date.now() - readStartedAt;
          diagnostics.getDocsDocumentCount = snapshot.size;
          diagnostics.getDocsFromCache = snapshot.metadata.fromCache;
          diagnostics.getDocsOutcome = didTimeOut
            ? snapshot.metadata.fromCache
              ? 'late_cache_result'
              : 'late_server_result'
            : snapshot.metadata.fromCache
              ? 'cache_result'
              : 'server_result';
          if (diagnostics.startAttemptCount > 1) {
            diagnostics.retryLastOutcome = diagnostics.getDocsOutcome;
          }
        }
        recordDiagnosticFirestoreEvent(uid, {
          operation: 'getDocs',
          event: 'result',
          source: snapshot.metadata.fromCache ? 'cache' : 'server',
          durationMs: Date.now() - readStartedAt,
          documentCount: snapshot.size,
          errorCode: null,
        });
        return snapshot;
      })
      .catch((error) => {
        const category = recordRestoreDiagnosticOperationError(
          uid,
          'getDocs',
          error,
          diagnostics
        );
        if (restoreDiagnostics.get(uid) === diagnostics) {
          diagnostics.getDocsDurationMs = Date.now() - readStartedAt;
          diagnostics.getDocsErrorCode =
            getRestoreDiagnosticErrorCode(error);
          diagnostics.getDocsOutcome = didTimeOut
            ? `late_error_${category}`
            : `error_${category}`;
          if (diagnostics.startAttemptCount > 1) {
            diagnostics.retryLastOutcome = diagnostics.getDocsOutcome;
          }
        }
        recordDiagnosticFirestoreEvent(uid, {
          operation: 'getDocs',
          event: 'error',
          source: getDiagnosticErrorSource(error),
          durationMs: Date.now() - readStartedAt,
          documentCount: null,
          errorCode: getRestoreDiagnosticErrorCode(error),
        });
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
      diagnostics.getDocsDurationMs = Date.now() - readStartedAt;
      diagnostics.getDocsOutcome = 'timeout';
      recordDiagnosticFirestoreEvent(uid, {
        operation: 'getDocs',
        event: 'timeout',
        source: 'unknown',
        durationMs: diagnostics.getDocsDurationMs,
        documentCount: null,
        errorCode: 'deadline-exceeded',
      });
      if (diagnostics.startAttemptCount > 1) {
        diagnostics.retryLastOutcome = 'timeout';
      }
      console.warn('[FirebaseSync] Initial cloud read timed out; the app can use local data while sync retries.', {
        uid,
        path: cloudPath,
      });
      scheduleInitialSyncRetry(uid);
    } else {
      if (diagnostics.initialSnapshotDocumentCount === null) {
        diagnostics.initialSnapshotDocumentCount = snap.size;
        diagnostics.initialSnapshotFromCache = snap.metadata.fromCache;
      }
      if (diagnostics.startAttemptCount > 1) {
        diagnostics.retryLastOutcome = snap.metadata.fromCache
          ? 'cache_result'
          : 'server_result';
      }
      if (!isValidSession()) {
        if (auth.currentUser?.uid !== uid) {
          diagnostics.skippedRecordCounts.uidMismatch++;
        }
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

      resetRestoreDiagnosticRecordCounts(diagnostics);
      await restoreCloudRecords(uid, records, diagnostics);
      if (!isValidSession()) {
        if (auth.currentUser?.uid !== uid) {
          diagnostics.skippedRecordCounts.uidMismatch++;
        }
        return false;
      }

      if (!snap.metadata.fromCache) {
        await queueLocalValuesMissingFromCloud(uid, records);
        if (!isValidSession()) {
          if (auth.currentUser?.uid !== uid) {
            diagnostics.skippedRecordCounts.uidMismatch++;
          }
          return false;
        }
        diagnostics.restoreCompletedSuccessfully = true;
        for (const record of records) {
          if (record.documentId) {
            knownCloudRecords.set(
              record.documentId,
              getFirebaseRecordSignature(record)
            );
          }
        }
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

  if (!isValidSession()) {
    if (auth.currentUser?.uid !== uid) {
      diagnostics.skippedRecordCounts.uidMismatch++;
    }
    return false;
  }

  diagnostics.onSnapshotRegistrationAttempted = true;
  diagnostics.onSnapshotRegistrationSucceeded = null;
  let previousListenerFromCache: boolean | null = null;
  try {
    unsubscribeSnapshot = onSnapshot(
      collection(db, 'users', uid, 'mybudget_backup'),
      { includeMetadataChanges: true },
      async (snapshot) => {
        const priorFromCache = previousListenerFromCache;
        const currentFromCache = snapshot.metadata.fromCache;
        previousListenerFromCache = currentFromCache;
        if (
          priorFromCache !== null &&
          priorFromCache !== currentFromCache &&
          restoreDiagnostics.get(uid) === diagnostics &&
          !diagnostics.emitted
        ) {
          diagnostics.listenerCacheTransitions.push({
            fromCache: priorFromCache,
            toFromCache: currentFromCache,
            elapsedMs: Date.now() - diagnostics.startedAtMs,
          });
          if (diagnostics.listenerCacheTransitions.length > 20) {
            diagnostics.listenerCacheTransitions.shift();
          }
        }
        const metadataOnlyCallback =
          priorFromCache !== null && snapshot.docChanges().length === 0;
        const firstServerSnapshot =
          !currentFromCache &&
          !diagnostics.laterServerSnapshotArrived;
        if (
          restoreDiagnostics.get(uid) === diagnostics &&
          !diagnostics.firstListenerCallbackReceived
        ) {
          diagnostics.firstListenerCallbackReceived = true;
          diagnostics.firstListenerCallbackFromCache = currentFromCache;
          diagnostics.firstListenerCallbackDocumentCount = snapshot.size;
        }
        recordDiagnosticFirestoreEvent(
          uid,
          {
            operation: 'onSnapshot',
            event: 'callback',
            source: currentFromCache ? 'cache' : 'server',
            durationMs: null,
            documentCount: snapshot.size,
            errorCode: null,
          },
          firstServerSnapshot
        );
        if (!isValidSession()) {
          if (auth.currentUser?.uid !== uid) {
            diagnostics.skippedRecordCounts.uidMismatch++;
          }
          return;
        }
        if (currentFromCache) {
          return;
        }
        diagnostics.laterServerSnapshotArrived = true;
        if (diagnostics.startAttemptCount > 1) {
          diagnostics.retryLastOutcome = 'server_listener_snapshot';
        }
        if (metadataOnlyCallback) {
          diagnostics.retryLastOutcome = 'server_metadata_only_callback';
          return;
        }

        try {
          if (initialSyncComplete) {
            const changedRecords: FirebaseSyncRecord[] = [];
            for (const change of snapshot.docChanges()) {
              const document = change.doc;
              if (change.type === 'removed') {
                knownCloudRecords.delete(document.id);
                continue;
              }
              if (document.metadata.hasPendingWrites) {
                console.info('[FirebaseSync] Skipped a snapshot record with a pending local Firestore write.', {
                  uid,
                  documentId: document.id,
                });
                continue;
              }

              const payload = document.data() as Partial<FirebaseSyncRecord>;
              const record = {
                ...payload,
                key: typeof payload.key === 'string' ? payload.key : '',
                documentId: document.id,
              } as FirebaseSyncRecord;
              const signature = getFirebaseRecordSignature(record);
              if (knownCloudRecords.get(document.id) !== signature) {
                changedRecords.push(record);
              }
              knownCloudRecords.set(document.id, signature);
            }
            await restoreCloudRecords(uid, changedRecords);
          } else {
            resetRestoreDiagnosticRecordCounts(diagnostics);
            const records = snapshot.docs
              .filter((document) => {
                if (document.metadata.hasPendingWrites) {
                  diagnostics.skippedRecordCounts.pendingLocalChange++;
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
            await restoreCloudRecords(uid, records, diagnostics);
            if (!isValidSession()) {
              if (auth.currentUser?.uid !== uid) {
                diagnostics.skippedRecordCounts.uidMismatch++;
              }
              return;
            }
            await queueLocalValuesMissingFromCloud(uid, records);
            if (!isValidSession()) {
              if (auth.currentUser?.uid !== uid) {
                diagnostics.skippedRecordCounts.uidMismatch++;
              }
              return;
            }
            initialSyncComplete = true;
            cloudInitializedUid = uid;
            clearInitialSyncRetry(uid);
            diagnostics.restoreCompletedSuccessfully = true;
            for (const record of records) {
              if (record.documentId) {
                knownCloudRecords.set(
                  record.documentId,
                  getFirebaseRecordSignature(record)
                );
              }
            }
            console.info('[FirebaseSync] Cloud data initialization completed from the server listener.', {
              uid,
              path: cloudPath,
            });
          }
          if (!isValidSession()) {
            if (auth.currentUser?.uid !== uid) {
              diagnostics.skippedRecordCounts.uidMismatch++;
            }
            return;
          }
          diagnostics.restoreCompletedSuccessfully = true;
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
        const category = recordRestoreDiagnosticOperationError(
          uid,
          'onSnapshot',
          error,
          diagnostics
        );
        if (restoreDiagnostics.get(uid) === diagnostics) {
          diagnostics.listenerErrorCategory = category;
          diagnostics.listenerErrorCode =
            getRestoreDiagnosticErrorCode(error);
          if (diagnostics.startAttemptCount > 1) {
            diagnostics.retryLastOutcome = `listener_error_${category}`;
          }
        }
        recordDiagnosticFirestoreEvent(uid, {
          operation: 'onSnapshot',
          event: 'error',
          source: getDiagnosticErrorSource(error),
          durationMs: null,
          documentCount: null,
          errorCode: getRestoreDiagnosticErrorCode(error),
        });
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
    diagnostics.onSnapshotRegistrationSucceeded = true;
    recordDiagnosticFirestoreEvent(uid, {
      operation: 'onSnapshot',
      event: 'registered',
      source: 'unknown',
      durationMs: null,
      documentCount: null,
      errorCode: null,
    });
    if (diagnostics.startAttemptCount > 1) {
      diagnostics.retryLastOutcome = 'listener_registered';
    }
  } catch (error) {
    const category = recordRestoreDiagnosticOperationError(
      uid,
      'onSnapshot',
      error,
      diagnostics
    );
    diagnostics.onSnapshotRegistrationSucceeded = false;
    diagnostics.listenerErrorCategory = category;
    diagnostics.listenerErrorCode = getRestoreDiagnosticErrorCode(error);
    recordDiagnosticFirestoreEvent(uid, {
      operation: 'onSnapshot',
      event: 'error',
      source: getDiagnosticErrorSource(error),
      durationMs: null,
      documentCount: null,
      errorCode: getRestoreDiagnosticErrorCode(error),
    });
    if (diagnostics.startAttemptCount > 1) {
      diagnostics.retryLastOutcome = 'listener_registration_failed';
    }
    throw error;
  }

  const onAppStateChange = (state: AppStateStatus) => {
    if (state === 'active' && isValidSession()) {
      const currentDiagnostics = restoreDiagnostics.get(uid);
      if (currentDiagnostics) {
        captureLocalStorageDiagnostics(
          uid,
          currentDiagnostics,
          'after_network',
          'app_resume'
        );
      }
      void syncLocalToFirebaseSafely(uid);
    }
  };
  unsubscribeAppState = AppState.addEventListener('change', onAppStateChange);
  return initialFetchSucceeded && !initialReadTimedOut;
}

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DarkTheme,
  DefaultTheme,
  Stack,
  ThemeProvider,
  useRouter,
  useSegments,
} from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { onAuthStateChanged, User } from 'firebase/auth';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AppState,
  DeviceEventEmitter,
  StyleSheet,
  useColorScheme,
  View,
} from 'react-native';
import ForceUpdateModal from '../components/ForceUpdateModal';
import { auth } from '../firebase';
import {
  activateSignedOutStorage,
  activateUserStorage,
  beginFirebaseRestoreDiagnostic,
  recordFirebaseRestoreActivation,
  startFirebaseSync,
  stopFirebaseSync,
} from '../utils/firebaseSync';

const AUTH_SESSION_KEY = '@mybudget_auth_session_v1';
export const ONBOARDING_COMPLETED_KEY = '@mybudget_onboarding_completed_v1';
export const ONBOARDING_UPDATED_EVENT = '@mybudget_onboarding_updated_v1';

void SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const colorScheme = useColorScheme();
  const router = useRouter();
  const segments = useSegments();

  const lastRedirectRef = useRef<string | null>(null);
  const startedSyncUidRef = useRef<string | null>(null);
  const authCallbackEpochRef = useRef(0);
  const [layoutReady, setLayoutReady] = useState(false);
  const [authInitialized, setAuthInitialized] = useState(false);
  const [currentUser, setCurrentUser] = useState<User | null>(auth.currentUser);
  const [onboardingChecked, setOnboardingChecked] = useState(false);
  const [hasCompletedOnboarding, setHasCompletedOnboarding] = useState(false);

  const refreshOnboardingFlag = useCallback(async (isActive?: () => boolean) => {
    try {
      const done = await AsyncStorage.getItem(ONBOARDING_COMPLETED_KEY);
      if (isActive && !isActive()) return;
      setHasCompletedOnboarding(done === 'true');
      setOnboardingChecked(true);
    } catch {
      if (isActive && !isActive()) return;
      setHasCompletedOnboarding(false);
      setOnboardingChecked(true);
    }
  }, []);

  useEffect(() => {
    let active = true;
    let syncRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let syncRetryUid: string | null = null;
    let syncRetryAttemptedUid: string | null = null;
    void refreshOnboardingFlag(() => active);

    const handleUnexpectedSyncStartFailure = (
      uid: string,
      error: unknown,
      isRetry = false
    ) => {
      console.error('[AppStartup] Background Firebase sync failed.', {
        uid,
        error,
      });
      if (startedSyncUidRef.current === uid) {
        startedSyncUidRef.current = null;
      }

      if (
        isRetry ||
        !active ||
        auth.currentUser?.uid !== uid ||
        syncRetryAttemptedUid === uid ||
        syncRetryTimer !== null
      ) {
        return;
      }

      syncRetryAttemptedUid = uid;
      syncRetryUid = uid;
      syncRetryTimer = setTimeout(() => {
        syncRetryTimer = null;
        syncRetryUid = null;

        if (
          !active ||
          auth.currentUser?.uid !== uid ||
          startedSyncUidRef.current !== null
        ) {
          return;
        }

        startedSyncUidRef.current = uid;
        void startFirebaseSync(uid)
          .then((cloudReady) => {
            if (syncRetryAttemptedUid === uid) {
              syncRetryAttemptedUid = null;
            }
            if (!cloudReady) {
              console.warn('[AppStartup] Cloud restoration is not complete; continuing with the account-isolated local snapshot while sync retries.', {
                uid,
              });
            }
          })
          .catch((retryError) => {
            handleUnexpectedSyncStartFailure(uid, retryError, true);
          });
      }, 5000);
    };

    const onboardingSub = DeviceEventEmitter.addListener(
      ONBOARDING_UPDATED_EVENT,
      () => {
        if (active) {
          void refreshOnboardingFlag(() => active);
        }
      }
    );

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && active) {
        void refreshOnboardingFlag(() => active);
      }
    });

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!active) return;

      const epoch = ++authCallbackEpochRef.current;
      setCurrentUser(user);

      if (syncRetryUid !== user?.uid) {
        if (syncRetryTimer !== null) {
          clearTimeout(syncRetryTimer);
          syncRetryTimer = null;
        }
        syncRetryUid = null;
      }
      if (syncRetryAttemptedUid !== user?.uid) {
        syncRetryAttemptedUid = null;
      }

      if (!user) {
        startedSyncUidRef.current = null;
        stopFirebaseSync();
        try {
          await activateSignedOutStorage();
        } catch (error) {
          console.error('[AppStartup] Failed to activate signed-out storage.', {
            error,
          });
        }
        if (active && epoch === authCallbackEpochRef.current) {
          setAuthInitialized(true);
        }
        return;
      }

      beginFirebaseRestoreDiagnostic(user.uid);
      try {
        try {
          await activateUserStorage(user.uid);
        } catch (activationError) {
          recordFirebaseRestoreActivation(
            user.uid,
            'failed',
            activationError
          );
          throw activationError;
        }
        recordFirebaseRestoreActivation(user.uid, 'resolved');
        if (
          !active ||
          epoch !== authCallbackEpochRef.current ||
          auth.currentUser?.uid !== user.uid
        ) {
          return;
        }

        await AsyncStorage.multiSet([
          [
            AUTH_SESSION_KEY,
            JSON.stringify({
              mode: 'registered',
              userId: user.uid,
              email: user.email ?? null,
              displayName: user.displayName ?? null,
              updatedAt: new Date().toISOString(),
            }),
          ],
          [
            `${AUTH_SESSION_KEY}_${user.uid}`,
            JSON.stringify({
              mode: 'registered',
              userId: user.uid,
              email: user.email ?? null,
              displayName: user.displayName ?? null,
              photoURL: user.photoURL ?? null,
              updatedAt: new Date().toISOString(),
            }),
          ],
          [ONBOARDING_COMPLETED_KEY, 'true'],
        ]);

        if (active) {
          setHasCompletedOnboarding(true);
          setOnboardingChecked(true);
        }

        if (
          active &&
          auth.currentUser?.uid === user.uid &&
          startedSyncUidRef.current !== user.uid &&
          syncRetryTimer === null
        ) {
          startedSyncUidRef.current = user.uid;
          void startFirebaseSync(user.uid)
            .then((cloudReady) => {
              if (syncRetryAttemptedUid === user.uid) {
                syncRetryAttemptedUid = null;
              }
              if (!cloudReady) {
                console.warn('[AppStartup] Cloud restoration is not complete; continuing with the account-isolated local snapshot while sync retries.', {
                  uid: user.uid,
                });
              }
            })
            .catch((error) => {
              handleUnexpectedSyncStartFailure(user.uid, error);
            });
        }
        if (active && epoch === authCallbackEpochRef.current) {
          setAuthInitialized(true);
        }
      } catch (error) {
        console.error('[AppStartup] Failed to initialize authenticated storage.', {
          uid: user.uid,
          error,
        });
        if (active) {
          startedSyncUidRef.current = null;
          stopFirebaseSync();
          setAuthInitialized(true);
        }
      }
    });

    return () => {
      active = false;
      if (syncRetryTimer !== null) {
        clearTimeout(syncRetryTimer);
        syncRetryTimer = null;
      }
      syncRetryUid = null;
      onboardingSub.remove();
      appStateSub.remove();
      unsubscribe();
      startedSyncUidRef.current = null;
      stopFirebaseSync();
    };
  }, [refreshOnboardingFlag]);

  useEffect(() => {
    if (!layoutReady || !authInitialized || !onboardingChecked) return;

    const currentRoute: string = segments[0] ?? '';
    const isAuthScreen =
      currentRoute === 'login' ||
      currentRoute === 'register' ||
      currentRoute === 'forgot-password';
    const isOnboardingScreen = currentRoute === 'onboarding';

    let targetRoute: string | null = null;

    if (currentUser) {
      if (isOnboardingScreen || isAuthScreen) {
        targetRoute = '/';
      }
    } else if (!hasCompletedOnboarding) {
      if (!isOnboardingScreen && !isAuthScreen) {
        targetRoute = '/onboarding';
      }
    } else if (isOnboardingScreen) {
      targetRoute = '/login';
    } else if (!isAuthScreen) {
      targetRoute = '/login';
    }

    const targetSegment = targetRoute ? targetRoute.replace(/^\//, '') : null;

    if (targetRoute && currentRoute !== targetSegment) {
      const redirectKey = `${currentRoute}->${targetRoute}`;
      if (lastRedirectRef.current !== redirectKey) {
        lastRedirectRef.current = redirectKey;
        router.replace(targetRoute as never);
      }
    } else {
      lastRedirectRef.current = null;
    }

    void SplashScreen.hideAsync();
  }, [
    layoutReady,
    authInitialized,
    onboardingChecked,
    currentUser,
    hasCompletedOnboarding,
    segments,
    router,
  ]);

  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      <View style={styles.container} onLayout={() => setLayoutReady(true)}>
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="onboarding" />
          <Stack.Screen name="login" />
          <Stack.Screen name="register" />
          <Stack.Screen name="forgot-password" />
          <Stack.Screen name="dashboard" />
          <Stack.Screen name="budget" />
          <Stack.Screen name="shop-debt" />
          <Stack.Screen name="social-religious" />
          <Stack.Screen name="welfare" />
          <Stack.Screen name="savings" />
          <Stack.Screen name="income" />
          <Stack.Screen name="vehicle-expense" />
          <Stack.Screen name="reports" />
          <Stack.Screen name="settings" />
        </Stack>

        <ForceUpdateModal />
      </View>
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
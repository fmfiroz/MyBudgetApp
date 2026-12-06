import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useRouter } from 'expo-router';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  DeviceEventEmitter,
  Dimensions,
  Image,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { auth } from '../firebase';
import {
  prepareForLogout,
  saveLocalData,
} from '../utils/firebaseSync';

export type AppLanguage = 'en' | 'bn';

export interface DashboardModuleItem {
  id: string;
  titleEn: string;
  titleBn: string;
  descEn: string;
  descBn: string;
  icon: string;
  route: string;
  color: string;
  softBg: string;
  defaultEnabled: boolean;
}

export const LANGUAGE_STORAGE_KEY = '@mybudget_app_language_v1';
export const LANGUAGE_CHANGED_EVENT = 'mybudget_language_changed_v1';
const SESSION_STORAGE_KEY = '@mybudget_auth_session_v1';

interface NativeGoogleSigninModule {
  getCurrentUser: () => { user?: { photo?: string | null } } | null;
  signOut: () => Promise<unknown>;
}

let NativeGoogleSignin: NativeGoogleSigninModule | null = null;

if (Platform.OS !== 'web') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const googleSignInPkg = require('@react-native-google-signin/google-signin');
    NativeGoogleSignin =
      googleSignInPkg.GoogleSignin as NativeGoogleSigninModule;
  } catch (error) {
    console.log('GoogleSignin native module unavailable:', error);
  }
}

function getUserSessionKey(uid: string): string {
  return `${SESSION_STORAGE_KEY}_${uid}`;
}
export const DASHBOARD_ENABLED_MODULES_KEY = '@mybudget_dashboard_modules_v1';

export const ALL_DASHBOARD_MODULES: DashboardModuleItem[] = [
  {
    id: 'budget',
    titleEn: 'Budget',
    titleBn: 'বাজেট',
    descEn: 'Monthly & annual plan',
    descBn: 'মাসিক ও বার্ষিক পরিকল্পনা',
    icon: '📊',
    route: '/budget',
    color: '#2563EB',
    softBg: '#EFF6FF',
    defaultEnabled: true,
  },
  {
    id: 'shop-debt',
    titleEn: 'Shop Debt',
    titleBn: 'দোকানের ধার',
    descEn: 'Dhar & shop ledger',
    descBn: 'বাকি ও মহাজনের হিসাব',
    icon: '📒',
    route: '/shop-debt',
    color: '#0891B2',
    softBg: '#ECFEFF',
    defaultEnabled: true,
  },
  {
    id: 'savings',
    titleEn: 'Savings',
    titleBn: 'সঞ্চয় ও পলিসি',
    descEn: 'Plans & EMI tracking',
    descBn: 'সঞ্চয় স্কিম ও কিস্তি',
    icon: '🏦',
    route: '/savings',
    color: '#059669',
    softBg: '#ECFDF5',
    defaultEnabled: true,
  },
  {
    id: 'income',
    titleEn: 'Income',
    titleBn: 'আয় ও বেতন',
    descEn: 'Salary & daily income',
    descBn: 'বেতন ও দৈনিক আয়',
    icon: '💰',
    route: '/income',
    color: '#16A34A',
    softBg: '#F0FDF4',
    defaultEnabled: true,
  },
  {
    id: 'reports',
    titleEn: 'Reports',
    titleBn: 'রিপোর্টস',
    descEn: 'Insights & summaries',
    descBn: 'সামারি ও বিশ্লেষণ',
    icon: '📈',
    route: '/reports',
    color: '#4F46E5',
    softBg: '#EEF2FF',
    defaultEnabled: true,
  },
  {
    id: 'social-religious',
    titleEn: 'Social & Religious Activity',
    titleBn: 'সামাজিক ও ধর্মীয় কার্যক্রম',
    descEn: 'Daily & monthly log',
    descBn: 'দৈনিক ও মাসিক শিট',
    icon: '🤝',
    route: '/social-religious',
    color: '#7C3AED',
    softBg: '#F5F3FF',
    defaultEnabled: false,
  },
  {
    id: 'welfare',
    titleEn: 'Welfare',
    titleBn: 'কল্যাণ তহবিল',
    descEn: 'Fund & loan returns',
    descBn: 'তহবিল ও ঋণ ফেরত',
    icon: '❤️',
    route: '/welfare',
    color: '#DB2777',
    softBg: '#FDF2F8',
    defaultEnabled: false,
  },
  {
    id: 'vehicle-expense',
    titleEn: "Vehicle's Fuel & Maintenance Expense",
    titleBn: 'যানবাহনের তেল ও রক্ষণাবেক্ষণ খরচ',
    descEn: 'Fuel & service log',
    descBn: 'ফুয়েল ও সার্ভিসিং হিসাব',
    icon: '🏍️',
    route: '/vehicle-expense',
    color: '#EA580C',
    softBg: '#FFF7ED',
    defaultEnabled: false,
  },
];

export const DEFAULT_ENABLED_MODULE_IDS: string[] = ALL_DASHBOARD_MODULES.filter(
  (m) => m.defaultEnabled
).map((m) => m.id);

function ensureHttps(url: string): string {
  return url.replace(/^http:\/\//i, 'https://');
}

function normalizePhotoUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = ensureHttps(rawUrl.trim());
  if (!trimmed) return null;

  if (trimmed.includes('googleusercontent.com')) {
    if (/=s\d+(-c)?/i.test(trimmed)) {
      return trimmed.replace(/=s\d+(-c)?/i, '=s240-c');
    }
    if (!trimmed.includes('=')) {
      return `${trimmed}=s240-c`;
    }
  }
  return trimmed;
}

function getInitials(name?: string | null, email?: string | null): string {
  const source = (name || email || 'U').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

const DRAWER_WIDTH = Math.min(345, Math.round(Dimensions.get('window').width * 0.83));

export default function HomeScreen() {
  const router = useRouter();
  const [lang, setLang] = useState<AppLanguage>('bn');
  const [enabledModuleIds, setEnabledModuleIds] = useState<string[]>(
    DEFAULT_ENABLED_MODULE_IDS
  );
  const [authUser, setAuthUser] = useState<User | null>(auth.currentUser);
  const [primaryPhotoUrl, setPrimaryPhotoUrl] = useState<string | null>(null);
  const [fallbackPhotoUrl, setFallbackPhotoUrl] = useState<string | null>(null);
  const [useFallbackUrl, setUseFallbackUrl] = useState<boolean>(false);
  const [drawerVisible, setDrawerVisible] = useState<boolean>(false);
  const [loggingOut, setLoggingOut] = useState<boolean>(false);
  const [switchingLang, setSwitchingLang] = useState<boolean>(false);
  const [imageError, setImageError] = useState<boolean>(false);
  const [imageLoading, setImageLoading] = useState<boolean>(false);
  const navigatingRef = useRef<boolean>(false);

  const slideAnim = useRef(new Animated.Value(-DRAWER_WIDTH)).current;
  const backdropAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (drawerVisible) {
      slideAnim.setValue(-DRAWER_WIDTH);
      backdropAnim.setValue(0);
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 240,
          useNativeDriver: true,
        }),
        Animated.timing(backdropAnim, {
          toValue: 1,
          duration: 220,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [drawerVisible, slideAnim, backdropAnim]);

  const closeDrawerWithSlide = useCallback(
    (afterClose?: () => void) => {
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: -DRAWER_WIDTH,
          duration: 200,
          useNativeDriver: true,
        }),
        Animated.timing(backdropAnim, {
          toValue: 0,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start(() => {
        setDrawerVisible(false);
        if (afterClose) {
          afterClose();
        }
      });
    },
    [slideAnim, backdropAnim]
  );

  const syncUserProfilePhoto = useCallback(
    async (user: User | null, isActive?: () => boolean) => {
      let rawFound: string | null = null;

      // ১. Firebase Auth User ও providerData থেকে ছবি খোঁজা
      if (user) {
        const providerPhoto = user.providerData?.find((p) => p?.photoURL)?.photoURL;
        rawFound = user.photoURL || providerPhoto || null;

        if (!rawFound) {
          try {
            await user.reload();
            const refreshed = auth.currentUser;
            if (refreshed && (!isActive || isActive())) {
              setAuthUser(refreshed);
              const refreshedProviderPhoto = refreshed.providerData?.find(
                (p) => p?.photoURL
              )?.photoURL;
              rawFound = refreshed.photoURL || refreshedProviderPhoto || null;
            }
          } catch {
            // অফলাইন বা রিলোড ব্যর্থ হলে ইগনোর করা হবে
          }
        }
      }

      // ২. Native GoogleSignin সেশন থেকে ছবি খোঁজা (যদি Firebase-এ না পাওয়া যায়)
      if (!rawFound && Platform.OS !== 'web' && NativeGoogleSignin) {
        try {
          const googleUser = NativeGoogleSignin.getCurrentUser();
          if (googleUser?.user?.photo) {
            rawFound = googleUser.user.photo;
          }
        } catch {
          // GoogleSignin সেশন না থাকলে ইগনোর করা হবে
        }
      }

      // ৩. AsyncStorage সেশন থেকে সংরক্ষিত ছবি পড়া
      if (!rawFound) {
        try {
          const sessionKey = user?.uid
            ? getUserSessionKey(user.uid)
            : SESSION_STORAGE_KEY;
          const rawSession = await AsyncStorage.getItem(sessionKey);
          const parsed = rawSession ? JSON.parse(rawSession) : null;
          if (!user?.uid || parsed?.userId === user.uid) {
            rawFound = parsed?.photoURL || parsed?.photo || null;
          }
        } catch {
          // ignore storage error
        }
      }

      if (isActive && !isActive()) return;

      if (rawFound) {
        const cleanOriginal = ensureHttps(rawFound.trim());
        const normalized = normalizePhotoUrl(cleanOriginal);
        setPrimaryPhotoUrl(normalized);
        setFallbackPhotoUrl(
          normalized !== cleanOriginal ? cleanOriginal : null
        );
        setUseFallbackUrl(false);
        setImageError(false);

        try {
          const sessionKey = user?.uid
            ? getUserSessionKey(user.uid)
            : SESSION_STORAGE_KEY;
          const rawSession = await AsyncStorage.getItem(sessionKey);
          const parsed = rawSession ? JSON.parse(rawSession) : {};
          await AsyncStorage.setItem(
            sessionKey,
            JSON.stringify({
              ...parsed,
              userId: user?.uid,
              photoURL: normalized || cleanOriginal,
            })
          );
        } catch {
          // ignore storage error
        }
      } else {
        setPrimaryPhotoUrl(null);
        setFallbackPhotoUrl(null);
      }
    },
    []
  );

  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (!active) return;
      setAuthUser(user);
      void syncUserProfilePhoto(user, () => active);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [syncUserProfilePhoto]);

  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener(
      LANGUAGE_CHANGED_EVENT,
      (nextLang: AppLanguage) => {
        if (nextLang === 'en' || nextLang === 'bn') {
          setLang(nextLang);
        }
      }
    );
    return () => subscription.remove();
  }, []);

  const loadDashboardPrefs = useCallback(async () => {
    try {
      const [savedLang, savedModules] = await Promise.all([
        AsyncStorage.getItem(LANGUAGE_STORAGE_KEY),
        AsyncStorage.getItem(DASHBOARD_ENABLED_MODULES_KEY),
      ]);

      if (savedLang === 'en' || savedLang === 'bn') {
        setLang(savedLang);
      }

      if (savedModules) {
        const parsed = JSON.parse(savedModules) as string[];
        if (Array.isArray(parsed)) {
          setEnabledModuleIds(parsed);
          return;
        }
      }
      setEnabledModuleIds(DEFAULT_ENABLED_MODULE_IDS);
    } catch {
      setEnabledModuleIds(DEFAULT_ENABLED_MODULE_IDS);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      navigatingRef.current = false;
      void loadDashboardPrefs();
      void syncUserProfilePhoto(auth.currentUser, () => active);
      return () => {
        active = false;
      };
    }, [loadDashboardPrefs, syncUserProfilePhoto])
  );

  const navigateSafe = useCallback(
    (route: string) => {
      if (navigatingRef.current) return;
      navigatingRef.current = true;
      router.push(route as never);
      setTimeout(() => {
        navigatingRef.current = false;
      }, 600);
    },
    [router]
  );

  const handleToggleLanguage = async (targetLang?: AppLanguage) => {
    if (switchingLang) return;
    const nextLang: AppLanguage = targetLang || (lang === 'bn' ? 'en' : 'bn');
    if (nextLang === lang) return;

    setSwitchingLang(true);
    setLang(nextLang);
    try {
      await saveLocalData(LANGUAGE_STORAGE_KEY, nextLang);
      DeviceEventEmitter.emit(LANGUAGE_CHANGED_EVENT, nextLang);
    } catch (error) {
      console.error('Failed to switch language:', error);
    } finally {
      setSwitchingLang(false);
    }
  };

  const visibleMenuItems = useMemo(() => {
    const idSet = new Set(enabledModuleIds);
    return ALL_DASHBOARD_MODULES.filter((item) => idSet.has(item.id));
  }, [enabledModuleIds]);

  const navigateFromDrawer = (route: string) => {
    closeDrawerWithSlide(() => {
      navigateSafe(route);
    });
  };

  const performLogout = async () => {
    try {
      setLoggingOut(true);
      setDrawerVisible(false);
      const uid = auth.currentUser?.uid;
      if (!uid) {
        router.replace('/login');
        return;
      }
      await prepareForLogout(uid);

      if (Platform.OS !== 'web' && NativeGoogleSignin) {
        try {
          await NativeGoogleSignin.signOut();
        } catch {
          // নন-গুগল সেশনে এরর আসলে ইগনোর করা হবে
        }
      }

      await AsyncStorage.multiRemove([
        SESSION_STORAGE_KEY,
        ...(auth.currentUser?.uid
          ? [getUserSessionKey(auth.currentUser.uid)]
          : []),
      ]);
      if (auth.currentUser) {
        await signOut(auth);
      }
      router.replace('/login');
    } catch (error: any) {
      const message = error?.message || 'Unable to logout.';
      if (Platform.OS === 'web') {
        window.alert(message);
      } else {
        Alert.alert('Logout Failed', message);
      }
    } finally {
      setLoggingOut(false);
    }
  };

  const handleLogout = () => {
    if (loggingOut) return;

    const confirmMsg =
      lang === 'bn'
        ? 'আপনি কি অ্যাকাউন্ট থেকে Logout করতে চান?'
        : 'Are you sure you want to logout from your account?';

    if (Platform.OS === 'web') {
      if (window.confirm(confirmMsg)) {
        void performLogout();
      }
    } else {
      Alert.alert('Logout', confirmMsg, [
        { text: lang === 'bn' ? 'বাতিল' : 'Cancel', style: 'cancel' },
        {
          text: 'Logout',
          style: 'destructive',
          onPress: () => void performLogout(),
        },
      ]);
    }
  };

  const displayName =
    authUser?.displayName || authUser?.email?.split('@')[0] || 'User';

  const displaySub = authUser?.email || '';

  const activePhotoUri = useMemo(() => {
    if (useFallbackUrl && fallbackPhotoUrl) {
      return fallbackPhotoUrl;
    }
    return primaryPhotoUrl;
  }, [primaryPhotoUrl, fallbackPhotoUrl, useFallbackUrl]);

  const userInitials = useMemo(
    () => getInitials(displayName, authUser?.email),
    [displayName, authUser?.email]
  );

  const handleAvatarLoadError = () => {
    setImageLoading(false);
    if (!useFallbackUrl && fallbackPhotoUrl) {
      setUseFallbackUrl(true);
    } else {
      setImageError(true);
    }
  };

  const renderUserAvatar = (size: number, fontSize: number) => {
    const showPhoto = Boolean(activePhotoUri) && !imageError;

    return (
      <View
        style={[
          styles.avatarCircle,
          { width: size, height: size, borderRadius: size / 2 },
        ]}
      >
        {showPhoto && activePhotoUri ? (
          <>
            <Image
              key={`${activePhotoUri}-${size}`}
              source={{ uri: activePhotoUri }}
              style={{ width: size, height: size, borderRadius: size / 2 }}
              resizeMode="cover"
              onLoadStart={() => setImageLoading(true)}
              onLoad={() => setImageLoading(false)}
              onError={handleAvatarLoadError}
            />
            {imageLoading && (
              <View style={styles.avatarLoaderOverlay}>
                <ActivityIndicator size="small" color="#FFFFFF" />
              </View>
            )}
          </>
        ) : (
          <Text style={[styles.avatarInitialsText, { fontSize }]}>
            {userInitials}
          </Text>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      {/* Top Bar: ড্রয়ার ওপেনার বাটনের জায়গায় প্রোফাইল ছবি */}
      <View style={styles.topBar}>
        <TouchableOpacity
          style={styles.topProfileTriggerBtn}
          onPress={() => setDrawerVisible(true)}
          accessibilityLabel="Open Navigation Drawer"
          activeOpacity={0.75}
        >
          {renderUserAvatar(40, 14)}
        </TouchableOpacity>

        <View style={styles.brandTitleWrap}>
          <Text style={styles.brandTitle}>
            {lang === 'bn' ? 'আমার বাজেট' : 'My Budget'}
          </Text>
          <View style={styles.statusRow}>
            <View style={[styles.statusDot, { backgroundColor: '#10B981' }]} />
            <Text style={styles.brandSubtitle} numberOfLines={1}>
              {lang === 'bn' ? 'ক্লাউড সিঙ্ক সক্রিয়' : 'Cloud Sync Active'}
            </Text>
          </View>
        </View>

        <TouchableOpacity
          style={styles.topLangBtn}
          onPress={() => void handleToggleLanguage()}
          disabled={switchingLang}
          activeOpacity={0.75}
        >
          <Ionicons name="language" size={14} color="#1E293B" />
          <Text style={styles.topLangBtnText}>
            {lang === 'bn' ? 'EN' : 'বাং'}
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContainer}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Hero Workspace Card */}
        <View style={styles.heroCard}>
          <View style={styles.heroTopRow}>
            <View style={styles.heroBadge}>
              <Ionicons name="sparkles" size={13} color="#93C5FD" />
              <Text style={styles.heroBadgeText}>
                {lang === 'bn'
                  ? 'স্মার্ট ফিন্যান্স ওয়ার্কস্পেস'
                  : 'Smart Finance Workspace'}
              </Text>
            </View>

            <TouchableOpacity
              style={styles.heroLangPill}
              onPress={() => void handleToggleLanguage()}
              disabled={switchingLang}
              activeOpacity={0.75}
            >
              <Ionicons name="language" size={13} color="#E2E8F0" />
              <Text style={styles.heroLangPillText}>
                {lang === 'bn' ? 'English' : 'বাংলা'}
              </Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.heroHeading}>
            {lang === 'bn'
              ? 'আয়, বাজেট, সঞ্চয় ও ধারের হিসাব এক জায়গায়'
              : 'Track Income, Budget, Savings & Debts'}
          </Text>
          <Text style={styles.heroDesc}>
            {lang === 'bn'
              ? 'সহজ ও গোছানো ড্যাশবোর্ড থেকে প্রতিটি হিসাব পরিচালনা করুন। প্রয়োজনমতো মডিউল কাস্টমাইজ করুন Settings থেকে।'
              : 'Manage every financial record cleanly. Customize visible modules anytime in Settings.'}
          </Text>

          <View style={styles.heroStatsStrip}>
            <View style={styles.heroStatItem}>
              <Text style={styles.heroStatValue}>{visibleMenuItems.length}</Text>
              <Text style={styles.heroStatLabel}>
                {lang === 'bn' ? 'সক্রিয় মডিউল' : 'Active Modules'}
              </Text>
            </View>
            <View style={styles.heroStatDivider} />
            <TouchableOpacity
              style={styles.heroStatAction}
              onPress={() => navigateSafe('/settings')}
              activeOpacity={0.75}
            >
              <Ionicons name="options-outline" size={16} color="#93C5FD" />
              <Text style={styles.heroStatActionText}>
                {lang === 'bn' ? 'মডিউল কাস্টমাইজ' : 'Customize'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Modules Grid */}
        <View style={styles.sectionContainer}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionTitle}>
              {lang === 'bn' ? 'হিসাবের মডিউলসমূহ' : 'Finance Modules'}
            </Text>
            <Text style={styles.sectionCount}>
              {visibleMenuItems.length} {lang === 'bn' ? 'টি সক্রিয়' : 'active'}
            </Text>
          </View>

          <View style={styles.menuGrid}>
            {visibleMenuItems.map((item) => {
              const titleText = lang === 'bn' ? item.titleBn : item.titleEn;
              const descText = lang === 'bn' ? item.descBn : item.descEn;

              return (
                <TouchableOpacity
                  key={item.route}
                  style={styles.menuCard}
                  activeOpacity={0.75}
                  onPress={() => navigateSafe(item.route)}
                >
                  <View
                    style={[
                      styles.cardTopAccent,
                      { backgroundColor: item.color },
                    ]}
                  />

                  <View
                    style={[
                      styles.iconContainer,
                      { backgroundColor: item.softBg },
                    ]}
                  >
                    <Text style={styles.menuIcon}>{item.icon}</Text>
                  </View>

                  <View style={{ gap: 3, marginTop: 10 }}>
                    <Text style={styles.menuTitle} numberOfLines={2}>
                      {titleText}
                    </Text>
                    <Text style={styles.menuDesc} numberOfLines={1}>
                      {descText}
                    </Text>
                  </View>

                  <View style={styles.cardFooterHint}>
                    <Text style={[styles.openText, { color: item.color }]}>
                      {lang === 'bn' ? 'খুলুন' : 'Open'}
                    </Text>
                    <View
                      style={[
                        styles.cardArrowCircle,
                        { backgroundColor: item.softBg },
                      ]}
                    >
                      <Ionicons
                        name="chevron-forward"
                        size={13}
                        color={item.color}
                      />
                    </View>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </ScrollView>

      {/* Slide-in Navigation Drawer */}
      <Modal
        visible={drawerVisible}
        transparent
        animationType="none"
        onRequestClose={() => closeDrawerWithSlide()}
      >
        <View style={styles.drawerBackdrop}>
          <Animated.View
            style={[
              styles.drawerDimOverlay,
              { opacity: backdropAnim },
            ]}
            pointerEvents="none"
          />

          <Animated.View
            style={[
              styles.drawerPanel,
              {
                width: DRAWER_WIDTH,
                transform: [{ translateX: slideAnim }],
              },
            ]}
          >
            <ScrollView
              contentContainerStyle={styles.drawerScrollContent}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
            >
              <View style={styles.drawerTopHeader}>
                <Text style={styles.drawerBrandLabel}>My Budget</Text>

                <View style={styles.drawerTopRightRow}>
                  <View style={styles.miniLangSwitch}>
                    <TouchableOpacity
                      style={[
                        styles.miniLangBtn,
                        lang === 'bn' && styles.miniLangBtnActive,
                      ]}
                      onPress={() => void handleToggleLanguage('bn')}
                      disabled={switchingLang}
                      activeOpacity={0.75}
                    >
                      <Text
                        style={[
                          styles.miniLangText,
                          lang === 'bn' && styles.miniLangTextActive,
                        ]}
                      >
                        বাং
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        styles.miniLangBtn,
                        lang === 'en' && styles.miniLangBtnActive,
                      ]}
                      onPress={() => void handleToggleLanguage('en')}
                      disabled={switchingLang}
                      activeOpacity={0.75}
                    >
                      <Text
                        style={[
                          styles.miniLangText,
                          lang === 'en' && styles.miniLangTextActive,
                        ]}
                      >
                        EN
                      </Text>
                    </TouchableOpacity>
                  </View>

                  <TouchableOpacity
                    style={styles.drawerCloseBtn}
                    onPress={() => closeDrawerWithSlide()}
                    accessibilityLabel="Close Drawer"
                  >
                    <Ionicons name="close" size={20} color="#334155" />
                  </TouchableOpacity>
                </View>
              </View>

              {/* Drawer User Profile Card: প্রোফাইল ছবি */}
              <View style={styles.userProfileCard}>
                {renderUserAvatar(54, 19)}
                <View style={{ flex: 1 }}>
                  <Text style={styles.userNameText} numberOfLines={1}>
                    {displayName}
                  </Text>
                  {Boolean(displaySub) && (
                    <Text style={styles.userEmailText} numberOfLines={1}>
                      {displaySub}
                    </Text>
                  )}
                  <View style={styles.modeTagPill}>
                    <Text style={styles.modeTagText}>
                      {lang === 'bn'
                        ? 'Registered Account'
                        : 'Registered Account'}
                    </Text>
                  </View>
                </View>
              </View>

              <View style={styles.navSectionBox}>
                <Text style={styles.infoSectionTitle}>
                  {lang === 'bn' ? 'নেভিগেশন' : 'Navigation'}
                </Text>
                {visibleMenuItems.map((item) => (
                  <TouchableOpacity
                    key={`drawer-${item.route}`}
                    style={styles.drawerNavItem}
                    onPress={() => navigateFromDrawer(item.route)}
                  >
                    <Text style={{ fontSize: 17 }}>{item.icon}</Text>
                    <Text style={styles.drawerNavLabel}>
                      {lang === 'bn' ? item.titleBn : item.titleEn}
                    </Text>
                    <Ionicons
                      name="chevron-forward"
                      size={15}
                      color="#94A3B8"
                    />
                  </TouchableOpacity>
                ))}
                <View style={styles.drawerDivider} />
                <TouchableOpacity
                  style={styles.drawerSettingsBtn}
                  onPress={() => navigateFromDrawer('/settings')}
                >
                  <Ionicons name="settings-outline" size={20} color="#1D4ED8" />
                  <Text style={styles.drawerSettingsText}>
                    {lang === 'bn' ? 'সেটিংস (Settings)' : 'Settings'}
                  </Text>
                </TouchableOpacity>
              </View>

              <View style={styles.infoSectionBox}>
                <Text style={styles.infoSectionTitle}>
                  {lang === 'bn' ? 'অ্যাপ তথ্য' : 'App Information'}
                </Text>

                <View style={styles.infoRow}>
                  <Text style={styles.infoKey}>
                    {lang === 'bn' ? 'অ্যাপ ভার্সন' : 'App Version'}
                  </Text>
                  <Text style={styles.infoBadgeVal}>v1.0.0</Text>
                </View>

                <View style={styles.aboutBlock}>
                  <Text style={styles.infoKey}>
                    {lang === 'bn' ? 'পরিচিতি (About)' : 'About'}
                  </Text>
                  <Text style={styles.aboutParagraph}>
                    {lang === 'bn'
                      ? 'My Budget হলো ব্যক্তিগত আয়, মাসিক বাজেট, সঞ্চয়/পলিসি ও দোকানের ধারের হিসাব সহজে গুছিয়ে রাখার একটি স্মার্ট ফিন্যান্স অ্যাপ।'
                      : 'My Budget is a personal finance companion designed to track monthly income, budgets, savings plans, and shop debts cleanly.'}
                  </Text>
                </View>
              </View>

              <View style={styles.infoSectionBox}>
                <Text style={styles.infoSectionTitle}>
                  {lang === 'bn' ? 'ডেভেলপার তথ্য' : 'Developer Info'}
                </Text>
                <View style={styles.devRow}>
                  <View style={styles.devIconBadge}>
                    <Ionicons
                      name="code-slash-outline"
                      size={18}
                      color="#2563EB"
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.devName}>Firoz Mahmud</Text>
                    <Text style={styles.devSub}>
                      {lang === 'bn'
                        ? 'My Budget Creator & Developer'
                        : 'Creator & Developer • My Budget'}
                    </Text>
                  </View>
                </View>
              </View>

              <TouchableOpacity
                style={styles.drawerLogoutBtn}
                onPress={handleLogout}
                disabled={loggingOut}
                activeOpacity={0.75}
              >
                <Ionicons name="log-out-outline" size={20} color="#DC2626" />
                <Text style={styles.drawerLogoutText}>
                  {loggingOut
                    ? lang === 'bn'
                      ? 'লগআউট হচ্ছে...'
                      : 'Logging out...'
                    : 'Logout'}
                </Text>
              </TouchableOpacity>
            </ScrollView>
          </Animated.View>

          <TouchableOpacity
            style={styles.drawerScrimRest}
            activeOpacity={1}
            onPress={() => closeDrawerWithSlide()}
          />
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F1F5F9',
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 11,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    gap: 10,
  },
  topProfileTriggerBtn: {
    padding: 2,
    borderRadius: 22,
    borderWidth: 1.5,
    borderColor: '#BFDBFE',
    backgroundColor: '#EFF6FF',
  },
  brandTitleWrap: {
    flex: 1,
  },
  brandTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: '#0F172A',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 2,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  brandSubtitle: {
    fontSize: 11.5,
    color: '#64748B',
    fontWeight: '500',
  },
  topLangBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  topLangBtnText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F172A',
  },
  scrollContainer: {
    padding: 16,
    paddingBottom: 32,
    gap: 18,
  },
  heroCard: {
    backgroundColor: '#0F172A',
    borderRadius: 20,
    padding: 18,
    gap: 8,
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  heroBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(59, 130, 246, 0.18)',
    borderWidth: 1,
    borderColor: 'rgba(147, 197, 253, 0.28)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  heroBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#93C5FD',
  },
  heroLangPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#334155',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 20,
  },
  heroLangPillText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#F8FAFC',
  },
  heroHeading: {
    fontSize: 19,
    fontWeight: '800',
    color: '#FFFFFF',
    lineHeight: 25,
    marginTop: 2,
  },
  heroDesc: {
    fontSize: 12.5,
    color: '#CBD5E1',
    lineHeight: 18,
  },
  heroStatsStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#1E293B',
    borderRadius: 13,
    paddingVertical: 10,
    paddingHorizontal: 14,
    marginTop: 6,
  },
  heroStatItem: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
  },
  heroStatValue: {
    fontSize: 17,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  heroStatLabel: {
    fontSize: 12,
    color: '#94A3B8',
    fontWeight: '600',
  },
  heroStatDivider: {
    width: 1,
    height: 20,
    backgroundColor: '#334155',
  },
  heroStatAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  heroStatActionText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#93C5FD',
  },
  sectionContainer: {
    gap: 12,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
  },
  sectionCount: {
    fontSize: 12,
    fontWeight: '600',
    color: '#64748B',
  },
  menuGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 12,
  },
  menuCard: {
    width: '48%',
    minHeight: 152,
    backgroundColor: '#FFFFFF',
    borderRadius: 17,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    justifyContent: 'space-between',
    overflow: 'hidden',
    elevation: 2,
  },
  cardTopAccent: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 4,
  },
  iconContainer: {
    width: 46,
    height: 46,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  menuIcon: {
    fontSize: 23,
  },
  menuTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#0F172A',
    lineHeight: 19,
  },
  menuDesc: {
    fontSize: 11,
    color: '#64748B',
    fontWeight: '500',
  },
  cardFooterHint: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
  },
  openText: {
    fontSize: 12,
    fontWeight: '700',
  },
  cardArrowCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  drawerBackdrop: {
    flex: 1,
    flexDirection: 'row',
  },
  drawerDimOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
  },
  drawerPanel: {
    backgroundColor: '#FFFFFF',
    height: '100%',
    borderTopRightRadius: 22,
    borderBottomRightRadius: 22,
    elevation: 10,
    zIndex: 2,
  },
  drawerScrimRest: {
    flex: 1,
    zIndex: 1,
  },
  drawerScrollContent: {
    padding: 18,
    paddingBottom: 28,
    gap: 16,
  },
  drawerTopHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    gap: 6,
  },
  drawerBrandLabel: {
    fontSize: 17,
    fontWeight: '800',
    color: '#0F172A',
    flexShrink: 1,
  },
  drawerTopRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  miniLangSwitch: {
    flexDirection: 'row',
    backgroundColor: '#F1F5F9',
    borderRadius: 8,
    padding: 2,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  miniLangBtn: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
  },
  miniLangBtnActive: {
    backgroundColor: '#2563EB',
  },
  miniLangText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#475569',
  },
  miniLangTextActive: {
    color: '#FFFFFF',
  },
  drawerCloseBtn: {
    padding: 5,
    borderRadius: 8,
    backgroundColor: '#F8FAFC',
  },
  userProfileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#EFF6FF',
    padding: 14,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: '#BFDBFE',
  },
  avatarCircle: {
    backgroundColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  avatarInitialsText: {
    color: '#FFFFFF',
    fontWeight: '800',
  },
  avatarLoaderOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(15, 23, 42, 0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  userNameText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#0F172A',
  },
  userEmailText: {
    fontSize: 12,
    color: '#475569',
    marginTop: 2,
  },
  modeTagPill: {
    alignSelf: 'flex-start',
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
    marginTop: 6,
  },
  modeTagText: {
    fontSize: 10.5,
    fontWeight: '700',
    color: '#1E40AF',
  },
  navSectionBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 15,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  drawerNavItem: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  drawerNavLabel: {
    flex: 1,
    color: '#1E293B',
    fontSize: 13,
    fontWeight: '600',
  },
  drawerDivider: {
    height: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: 3,
  },
  drawerSettingsBtn: {
    minHeight: 42,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
  },
  drawerSettingsText: {
    color: '#1D4ED8',
    fontSize: 13,
    fontWeight: '700',
  },
  infoSectionBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 15,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  infoSectionTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E293B',
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  infoKey: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#475569',
  },
  infoBadgeVal: {
    fontSize: 12,
    fontWeight: '700',
    color: '#1D4ED8',
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  aboutBlock: {
    gap: 4,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
  },
  aboutParagraph: {
    fontSize: 12,
    color: '#475569',
    lineHeight: 18,
  },
  devRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  devIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: '#DBEAFE',
    alignItems: 'center',
    justifyContent: 'center',
  },
  devName: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#0F172A',
  },
  devSub: {
    fontSize: 11.5,
    color: '#64748B',
    marginTop: 1,
  },
  drawerLogoutBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    paddingVertical: 12,
    borderRadius: 12,
    marginTop: 4,
  },
  drawerLogoutText: {
    color: '#DC2626',
    fontWeight: '700',
    fontSize: 14,
  },
});
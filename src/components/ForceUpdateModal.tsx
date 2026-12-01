import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { doc, getDoc } from 'firebase/firestore';
import { useCallback, useEffect, useState } from 'react';
import {
  AppState,
  Linking,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { db } from '../firebase';

const VERSION_CACHE_KEY = '@mybudget_version_control_cache_v1';
const CHECK_COOLDOWN_MS = 30 * 1000; // ৩০ সেকেন্ড কুলডাউন (টেস্ট ও বাস্তব ব্যবহারে দ্রুত সাড়া দেয়)

interface VersionConfigDoc {
  minRequiredVersion?: string;
  playStoreUrl?: string;
  storeUrl?: string;
  updateMessage?: string;
  forceUpdate?: boolean;
}

function isVersionOutdated(currentVersion: string, minVersion: string): boolean {
  const currentParts = currentVersion.split('.').map((n) => Number(n) || 0);
  const minParts = minVersion.split('.').map((n) => Number(n) || 0);
  const len = Math.max(currentParts.length, minParts.length);

  for (let i = 0; i < len; i++) {
    const curr = currentParts[i] ?? 0;
    const req = minParts[i] ?? 0;
    if (curr < req) return true;
    if (curr > req) return false;
  }
  return false;
}

export default function ForceUpdateModal() {
  const [updateRequired, setUpdateRequired] = useState(false);
  const [storeUrl, setStoreUrl] = useState(
    'https://play.google.com/store/apps/details?id=com.fmfiroz.MyBudgetApp'
  );
  const [message, setMessage] = useState(
    'অ্যাপের নতুন ভার্সন এসেছে। ব্যবহার চালিয়ে যেতে অনুগ্রহ করে অ্যাপটি আপডেট করুন।'
  );

  const currentAppVersion =
    Constants.expoConfig?.version ||
    (
      Constants.manifest2 as {
        extra?: { expoClient?: { version?: string } };
      } | null
    )?.extra?.expoClient?.version ||
    '1.0.0';

  const evaluateConfig = useCallback(
    (data: VersionConfigDoc) => {
      const resolvedUrl = String(
        data.playStoreUrl || data.storeUrl || ''
      ).trim();
      if (resolvedUrl) {
        setStoreUrl(resolvedUrl);
      }

      if (data.updateMessage && String(data.updateMessage).trim()) {
        setMessage(String(data.updateMessage).trim());
      }

      // Firebase-এ স্পষ্টভাবে forceUpdate: false থাকলে আপডেট লক বন্ধ থাকবে
      if (data.forceUpdate === false) {
        setUpdateRequired(false);
        return;
      }

      const minRequired = String(
        data.minRequiredVersion || currentAppVersion
      ).trim();
      const outdatedByVersion = isVersionOutdated(
        currentAppVersion,
        minRequired
      );
      const forcedByFlag = data.forceUpdate === true;

      setUpdateRequired(outdatedByVersion || forcedByFlag);
    },
    [currentAppVersion]
  );

  const runCheck = useCallback(
    async (forceServerFetch = false, isActive?: () => boolean) => {
      try {
        let lastCheckedAt = 0;
        const cachedRaw = await AsyncStorage.getItem(VERSION_CACHE_KEY);

        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw) as {
            checkedAt?: number;
            config?: VersionConfigDoc;
          };
          lastCheckedAt = Number(parsed?.checkedAt) || 0;
          if (parsed?.config && (!isActive || isActive())) {
            evaluateConfig(parsed.config);
          }
        }

        if (
          !forceServerFetch &&
          Date.now() - lastCheckedAt < CHECK_COOLDOWN_MS
        ) {
          return;
        }

        const snap = await getDoc(doc(db, 'appConfig', 'versionControl'));
        if (isActive && !isActive()) return;

        if (!snap.exists()) {
          await AsyncStorage.removeItem(VERSION_CACHE_KEY);
          setUpdateRequired(false);
          return;
        }

        const data = snap.data() as VersionConfigDoc;

        await AsyncStorage.setItem(
          VERSION_CACHE_KEY,
          JSON.stringify({
            checkedAt: Date.now(),
            config: data,
          })
        );

        if (!isActive || isActive()) {
          evaluateConfig(data);
        }
      } catch {
        // নেটওয়ার্ক বা কোটা সমস্যা হলে অ্যাপ আটকে না রেখে স্বাভাবিকভাবে চলতে দিন
      }
    },
    [evaluateConfig]
  );

  useEffect(() => {
    let active = true;
    void runCheck(true, () => active);

    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && active) {
        void runCheck(false, () => active);
      }
    });

    return () => {
      active = false;
      subscription.remove();
    };
  }, [runCheck]);

  const handleOpenStore = async () => {
    if (!storeUrl) return;
    try {
      await Linking.openURL(storeUrl);
    } catch {
      // লিংক ওপেন করতে না পারলে লক ধরে রাখবে
    }
  };

  if (!updateRequired) return null;

  return (
    <Modal
      visible={updateRequired}
      transparent={false}
      animationType="fade"
      onRequestClose={() => {}}
    >
      <View style={styles.container}>
        <View style={styles.card}>
          <View style={styles.iconCircle}>
            <Ionicons name="cloud-download-outline" size={48} color="#1D4ED8" />
          </View>

          <Text style={styles.title}>নতুন আপডেট বাধ্যতামূলক!</Text>
          <Text style={styles.versionBadge}>
            বর্তমান ভার্সন: v{currentAppVersion}
          </Text>

          <Text style={styles.description}>{message}</Text>

          <TouchableOpacity
            style={styles.updateButton}
            activeOpacity={0.85}
            onPress={() => void handleOpenStore()}
          >
            <Ionicons name="logo-google-playstore" size={20} color="#FFF" />
            <Text style={styles.updateButtonText}>এখনই আপডেট করুন</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0F172A',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 24,
    alignItems: 'center',
    elevation: 6,
  },
  iconCircle: {
    width: 84,
    height: 84,
    borderRadius: 42,
    backgroundColor: '#EFF6FF',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 16,
  },
  title: {
    fontSize: 21,
    fontWeight: '800',
    color: '#0F172A',
    marginBottom: 6,
    textAlign: 'center',
  },
  versionBadge: {
    fontSize: 12,
    fontWeight: '700',
    color: '#DC2626',
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    marginBottom: 14,
  },
  description: {
    fontSize: 14,
    color: '#475569',
    textAlign: 'center',
    lineHeight: 22,
    marginBottom: 24,
  },
  updateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    width: '100%',
    paddingVertical: 14,
    borderRadius: 12,
    gap: 8,
  },
  updateButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
});
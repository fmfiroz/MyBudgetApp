import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { doc, getDoc } from 'firebase/firestore';
import { useEffect, useState } from 'react';
import {
  Linking,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { db } from '../firebase';

const VERSION_CACHE_KEY = '@mybudget_version_control_cache_v1';
const CHECK_COOLDOWN_MS = 15 * 60 * 1000; // ১৫ মিনিটে একবার সার্ভার চেক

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
  const [storeUrl, setStoreUrl] = useState('');
  const [message, setMessage] = useState(
    'অ্যাপের নতুন ভার্সন এসেছে। ব্যবহার চালিয়ে যেতে অনুগ্রহ করে অ্যাপটি আপডেট করুন।'
  );

  const currentAppVersion =
    Constants.expoConfig?.version ||
    (Constants.manifest2 as { extra?: { expoClient?: { version?: string } } } | null)
      ?.extra?.expoClient?.version ||
    '1.0.0';

  useEffect(() => {
    let active = true;

    const evaluateConfig = (data: {
      minRequiredVersion?: string;
      playStoreUrl?: string;
      updateMessage?: string;
    }) => {
      if (!active) return;
      const minRequired = String(data.minRequiredVersion || '1.0.0').trim();
      if (isVersionOutdated(currentAppVersion, minRequired)) {
        setStoreUrl(
          String(data.playStoreUrl || '').trim() ||
            'https://play.google.com/store/apps'
        );
        if (data.updateMessage && String(data.updateMessage).trim()) {
          setMessage(String(data.updateMessage).trim());
        }
        setUpdateRequired(true);
      } else {
        setUpdateRequired(false);
      }
    };

    const runCheck = async () => {
      try {
        const cachedRaw = await AsyncStorage.getItem(VERSION_CACHE_KEY);
        let lastCheckedAt = 0;

        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw) as {
            checkedAt?: number;
            config?: {
              minRequiredVersion?: string;
              playStoreUrl?: string;
              updateMessage?: string;
            };
          };
          lastCheckedAt = Number(parsed?.checkedAt) || 0;
          if (parsed?.config) {
            evaluateConfig(parsed.config);
          }
        }

        if (Date.now() - lastCheckedAt < CHECK_COOLDOWN_MS) {
          return;
        }

        const snap = await getDoc(doc(db, 'appConfig', 'versionControl'));
        if (!active || !snap.exists()) return;

        const data = snap.data() as {
          minRequiredVersion?: string;
          playStoreUrl?: string;
          updateMessage?: string;
        };

        await AsyncStorage.setItem(
          VERSION_CACHE_KEY,
          JSON.stringify({
            checkedAt: Date.now(),
            config: data,
          })
        );

        evaluateConfig(data);
      } catch {
        // কোটা শেষ বা নেটওয়ার্ক সমস্যা হলে অ্যাপ আটকে না রেখে স্বাভাবিকভাবে চলতে দিন
      }
    };

    void runCheck();

    return () => {
      active = false;
    };
  }, [currentAppVersion]);

  const handleOpenStore = async () => {
    if (!storeUrl) return;
    try {
      await Linking.openURL(storeUrl);
    } catch {
      // লিংক ওপেন করতে না পারলে কিছু না করে লক ধরে রাখবে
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
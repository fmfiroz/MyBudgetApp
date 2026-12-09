import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Print from 'expo-print';
import { useRouter } from 'expo-router';
import * as Sharing from 'expo-sharing';
import { auth } from '../firebase';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  RELIGION_OPTIONS,
  ReligionType,
  SocialReligiousSheetData,
  createInitialEntries,
} from '../constants/socialReligiousConfig';
import {
  recordFirebaseDiagnosticStorageRemoval,
  recordFirebaseModuleLoad,
  saveLocalData,
} from '../utils/firebaseSync';

interface Props {
  selectedMonthKey?: string;
  userId?: string | null;
}

interface SheetColumnDef {
  id: string;
  label: string;
  orderIndex: number;
  type: 'date' | 'checkbox' | 'number' | 'text' | 'social_dropdown';
  isEnabled: boolean;
  isExtraTogglable?: boolean;
  maxValue?: number;
}

interface DawatiTargetItem {
  id: string;
  serial: number;
  name: string;
  targetAddedDate: string;
  lastContactDate: string;
}

interface KormiTargetItem {
  id: string;
  serial: number;
  name: string;
}

interface SelectedSocialWorkItem {
  name: string;
  count?: string;
  customText?: string;
}

interface ReporterProfile {
  name: string;
  designation: string;
}

const BANGLA_MONTHS = [
  'জানুয়ারি',
  'ফেব্রুয়ারি',
  'মার্চ',
  'এপ্রিল',
  'মে',
  'জুন',
  'জুলাই',
  'আগস্ট',
  'সেপ্টেম্বর',
  'অক্টোবর',
  'নভেম্বর',
  'ডিসেম্বর',
];

const BANGLA_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

const toBanglaDigits = (val: string | number) =>
  String(val).replace(/[0-9]/g, (d) => BANGLA_DIGITS[Number(d)]);

const getCurrentMonthKey = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
};

const shiftMonthKey = (monthKey: string, delta: number) => {
  const [yStr, mStr] = monthKey.split('-');
  const y = Number(yStr) || new Date().getFullYear();
  const m = (Number(mStr) || 1) - 1;
  const shifted = new Date(y, m + delta, 1);
  const outY = shifted.getFullYear();
  const outM = String(shifted.getMonth() + 1).padStart(2, '0');
  return `${outY}-${outM}`;
};

const formatBanglaMonthYear = (monthKey: string) => {
  const [yStr, mStr] = monthKey.split('-');
  const yearNum = Number(yStr) || new Date().getFullYear();
  const monthIdx = Math.max(0, Math.min(11, (Number(mStr) || 1) - 1));
  return `${BANGLA_MONTHS[monthIdx]} ${toBanglaDigits(yearNum)}`;
};

const UPDATED_SOCIAL_WORK_OPTIONS: string[] = [
  'ছোট-ছোট উন্নয়নমূলক কাজ',
  'সামাজিক অনুষ্ঠানে অশংগ্রহণ (সংখ্যা)',
  'সহায়তা প্রদান (কতজনকে)',
  'সামাজিক বিরোধ মীমাংসা',
  'মানবিক সহায়তা প্রদান (কতজনকে)',
  'কর্জে হাসানা প্রদান (কতজনকে)',
  'পরিষ্কার-পরিচ্ছন্নতা',
  'মশক নিধন অভিযান',
  'রোগীর পরিচর্যা (কতজনকে)',
  'চিকিৎসা সহায়তা প্রদান (কতজনকে)',
  'স্বেচ্ছায় রক্ত দান (কতজনকে)',
  'নবজাতককে গিফ্ট প্রদান (কতজনকে)',
  'ভ্রাম্যমান স্কুল/মক্তব চালু',
  'টেকনিক্যাল সেবা প্রদান (কতজনকে)',
  'অনলাইনের মাধ্যমে সেবা প্রদান (কতজনকে)',
  'বৃক্ষরোপন (কতটি)',
  'জনসচেতনতামূলক প্রোগ্রাম (কতটি)',
  'ত্রাণ বিতরণ (কতজনকে)',
  'ভিন্নধর্মাবলম্বীদের সেবা প্রদান (কতজনকে)',
  'মাইয়্যেতের গোসল (কতজনকে)',
  'জানাযায় অংশগ্রহণ',
  'স্বল্প পুঁজিতে কর্মসংস্থানের সহায়তা (কতজনকে)',
  'অন্যান্য...................',
];

const hasCountPrompt = (workLabel: string) =>
  workLabel.includes('(কতজনকে)') ||
  workLabel.includes('(সংখ্যা)') ||
  workLabel.includes('(কতটি)');

const isOtherOption = (workLabel: string) => workLabel.startsWith('অন্যান্য');

const getOrderedColumnsForReligion = (
  religion: ReligionType
): SheetColumnDef[] => {
  const study1Label =
    religion === 'islam'
      ? 'কুরআন অধ্যয়ন'
      : religion === 'hinduism'
        ? 'গীতা/ধর্মগ্রন্থ অধ্যয়ন'
        : religion === 'christianity'
          ? 'বাইবেল অধ্যয়ন'
          : religion === 'buddhism'
            ? 'ত্রিপিটক অধ্যয়ন'
            : 'ধর্মীয় গ্রন্থ অধ্যয়ন';

  const study2Label =
    religion === 'islam' ? 'হাদিস অধ্যয়ন' : 'ধর্মীয় বাণী অধ্যয়ন';

  const study3Label =
    religion === 'islam' ? 'ইসলামী সাহিত্য অধ্যয়ন' : 'ধর্মীয় সাহিত্য অধ্যয়ন';

  const prayerLabel =
    religion === 'islam'
      ? 'জামায়াতে নামাজ'
      : religion === 'hinduism'
        ? 'প্রার্থনা / পূজা'
        : 'প্রার্থনা / উপাসনা';

  return [
    { id: 'date', label: 'তারিখ', orderIndex: 1, type: 'date', isEnabled: true },
    {
      id: 'quran_study',
      label: study1Label,
      orderIndex: 2,
      type: 'checkbox',
      isEnabled: true,
    },
    {
      id: 'hadith_study',
      label: study2Label,
      orderIndex: 3,
      type: 'number',
      isEnabled: true,
    },
    {
      id: 'islamic_literature',
      label: study3Label,
      orderIndex: 4,
      type: 'number',
      isEnabled: true,
    },
    {
      id: 'jamat_salah',
      label: prayerLabel,
      orderIndex: 5,
      type: 'number',
      isEnabled: true,
      maxValue: religion === 'islam' ? 5 : undefined,
    },
    {
      id: 'dawati_target',
      label: 'দাওয়াতি টার্গেট',
      orderIndex: 6,
      type: 'number',
      isEnabled: false,
      isExtraTogglable: true,
    },
    {
      id: 'kormi_target',
      label: 'কর্মী টার্গেট',
      orderIndex: 7,
      type: 'number',
      isEnabled: false,
      isExtraTogglable: true,
    },
    {
      id: 'kormi_contact',
      label: 'কর্মী যোগাযোগ',
      orderIndex: 8,
      type: 'number',
      isEnabled: false,
      isExtraTogglable: true,
    },
    {
      id: 'book_distribution',
      label: 'বই বিলি',
      orderIndex: 9,
      type: 'number',
      isEnabled: false,
      isExtraTogglable: true,
    },
    {
      id: 'social_work',
      label: 'সামাজিক কাজ',
      orderIndex: 10,
      type: 'social_dropdown',
      isEnabled: true,
    },
    {
      id: 'report_kept',
      label: 'রিপোর্ট রাখা',
      orderIndex: 11,
      type: 'checkbox',
      isEnabled: true,
    },
    {
      id: 'self_criticism',
      label: 'আত্মসমালোচনা',
      orderIndex: 12,
      type: 'checkbox',
      isEnabled: true,
    },
    {
      id: 'meeting_participation',
      label: 'বৈঠক বা আলোচনায় অংশগ্রহণ',
      orderIndex: 13,
      type: 'checkbox',
      isEnabled: true,
    },
    {
      id: 'time_spent',
      label: 'সময় দান',
      orderIndex: 14,
      type: 'number',
      isEnabled: true,
    },
    {
      id: 'comment',
      label: 'মন্তব্য',
      orderIndex: 15,
      type: 'text',
      isEnabled: true,
    },
  ];
};

const getTodayDateStr = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const isJamatCol = (id: string) => id === 'jamat_salah' || id === 'jamat_namaz';
const isReportCol = (id: string) => id === 'report_kept';

const buildCleanColumns = (
  religion: ReligionType,
  savedCols?: any[]
): SheetColumnDef[] => {
  const baseCols = getOrderedColumnsForReligion(religion);
  const savedEnabledMap = new Map<string, boolean>();

  if (Array.isArray(savedCols)) {
    savedCols.forEach((sc: any) => {
      if (sc?.id) {
        const mappedId =
          sc.id === 'meeting'
            ? 'meeting_participation'
            : sc.id === 'jamat_namaz'
              ? 'jamat_salah'
              : sc.id === 'boi_bitoron'
                ? 'book_distribution'
                : String(sc.id);
        savedEnabledMap.set(mappedId, Boolean(sc.isEnabled));
      }
    });
  }

  return baseCols
    .map((col) => {
      if (!col.isExtraTogglable) {
        return { ...col, isEnabled: true };
      }
      return {
        ...col,
        isEnabled: savedEnabledMap.has(col.id)
          ? Boolean(savedEnabledMap.get(col.id))
          : false,
      };
    })
    .sort((a, b) => a.orderIndex - b.orderIndex);
};

const hasAnyEntryInRow = (
  values: Record<string, any>,
  cols: SheetColumnDef[],
  socialWorkType?: string
): boolean => {
  return cols.some((col) => {
    if (col.type === 'date' || isReportCol(col.id)) return false;
    const v = values?.[col.id];
    if (col.type === 'checkbox') {
      return v === true;
    }
    if (col.type === 'social_dropdown') {
      return (
        v === true ||
        (typeof socialWorkType === 'string' && socialWorkType.trim().length > 0)
      );
    }
    if (col.type === 'number') {
      const n = Number(v);
      return !Number.isNaN(n) && n > 0;
    }
    if (col.type === 'text') {
      return typeof v === 'string' && v.trim().length > 0;
    }
    return false;
  });
};

const applyAutoReportCheck = (
  entries: SocialReligiousSheetData['entries'],
  cols: SheetColumnDef[]
) => {
  const reportColumn = cols.find((c) => c.isEnabled && isReportCol(c.id));
  if (!reportColumn) return entries;

  return entries.map((entry) => {
    const nextValues = { ...(entry.values || {}) };
    nextValues[reportColumn.id] = hasAnyEntryInRow(
      nextValues,
      cols,
      entry.socialWorkType
    );
    return {
      ...entry,
      values: nextValues,
    };
  });
};

const parseSocialWorkString = (
  raw?: string
): Record<string, SelectedSocialWorkItem> => {
  const map: Record<string, SelectedSocialWorkItem> = {};
  if (!raw || !raw.trim()) return map;

  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  parts.forEach((part) => {
    if (part.startsWith('অন্যান্য:')) {
      const otherOpt =
        UPDATED_SOCIAL_WORK_OPTIONS.find((o) => isOtherOption(o)) ||
        'অন্যান্য...................';
      map[otherOpt] = {
        name: otherOpt,
        customText: part.replace(/^অন্যান্য:\s*/, '').trim(),
      };
      return;
    }

    const matchWithVal = part.match(/^(.+?)\s*\[(.+?)\]$/);
    if (matchWithVal) {
      const baseName = matchWithVal[1].trim();
      const valStr = matchWithVal[2].trim();
      map[baseName] = { name: baseName, count: valStr };
      return;
    }

    map[part] = { name: part };
  });

  return map;
};

const serializeSocialWorkItems = (
  selectedMap: Record<string, SelectedSocialWorkItem>
): string | undefined => {
  const list = Object.values(selectedMap);
  if (list.length === 0) return undefined;

  const formatted = list.map((item) => {
    if (isOtherOption(item.name)) {
      const custom = (item.customText || '').trim();
      return custom ? `অন্যান্য: ${custom}` : 'অন্যান্য';
    }
    if (hasCountPrompt(item.name)) {
      const cnt = (item.count || '').trim();
      return cnt ? `${item.name} [${cnt}]` : item.name;
    }
    return item.name;
  });

  return formatted.join(', ');
};

export default function SocialReligiousPage({
  selectedMonthKey,
  userId = null,
}: Props) {
  const router = useRouter();
  const { width: screenWidth } = useWindowDimensions();

  // Responsive column sizing
  const isCompactScreen = screenWidth < 600;
  const responsiveWidths = useMemo(() => {
    if (screenWidth >= 900) {
      return {
        date: 58,
        standard: 124,
        social: 175,
        comment: 175,
        action: 82,
      };
    }
    if (screenWidth >= 600) {
      return {
        date: 54,
        standard: 116,
        social: 162,
        comment: 162,
        action: 76,
      };
    }
    return {
      date: 48,
      standard: 102,
      social: 146,
      comment: 146,
      action: 70,
    };
  }, [screenWidth]);

  const [activeMonthKey, setActiveMonthKey] = useState<string>(
    () => selectedMonthKey || getCurrentMonthKey()
  );

  useEffect(() => {
    if (selectedMonthKey) {
      setActiveMonthKey(selectedMonthKey);
    }
  }, [selectedMonthKey]);

  const [sheetData, setSheetData] = useState<SocialReligiousSheetData | null>(
    null
  );
  const [savedReligion, setSavedReligion] = useState<ReligionType | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [sharingPdf, setSharingPdf] = useState<boolean>(false);

  // Reporter Name & Designation State (persists across all pages/months)
  const [reporterProfile, setReporterProfile] = useState<ReporterProfile>({
    name: '',
    designation: '',
  });
  const [reporterModalVisible, setReporterModalVisible] = useState(false);
  const [reporterNameInput, setReporterNameInput] = useState('');
  const [reporterDesignationInput, setReporterDesignationInput] = useState('');

  // Modals & Menus State
  const [religionModalVisible, setReligionModalVisible] = useState(false);
  const [settingsMenuVisible, setSettingsMenuVisible] = useState(false);
  const [columnSettingsModalVisible, setColumnSettingsModalVisible] =
    useState(false);
  const [targetTableSettingsVisible, setTargetTableSettingsVisible] =
    useState(false);
  const [addTargetModalType, setAddTargetModalType] = useState<
    'dawati' | 'kormi' | null
  >(null);

  // Multiple Social Work Selection State
  const [socialDropdownModal, setSocialDropdownModal] = useState<{
    visible: boolean;
    day: number | null;
  }>({
    visible: false,
    day: null,
  });
  const [selectedSocialMap, setSelectedSocialMap] = useState<
    Record<string, SelectedSocialWorkItem>
  >({});

  // Single Cell Quick Edit Modal
  const [quickCellModal, setQuickCellModal] = useState<{
    visible: boolean;
    day: number | null;
    col: SheetColumnDef | null;
    value: string;
  }>({
    visible: false,
    day: null,
    col: null,
    value: '',
  });

  // Date Picker Modal State
  const [datePickerTarget, setDatePickerTarget] = useState<
    null | 'dawatiAdded' | 'dawatiContact'
  >(null);
  const [pickerYear, setPickerYear] = useState<number>(2026);
  const [pickerMonth, setPickerMonth] = useState<number>(11);
  const [pickerDay, setPickerDay] = useState<number>(29);

  // Row Edit Modal State
  const [editingDay, setEditingDay] = useState<number | null>(null);
  const [editDraftValues, setEditDraftValues] = useState<Record<string, any>>(
    {}
  );
  const [editDraftSocialType, setEditDraftSocialType] = useState<
    string | undefined
  >(undefined);

  // Target Input States
  const [dawatiName, setDawatiName] = useState('');
  const [dawatiAddedDate, setDawatiAddedDate] = useState(() =>
    getTodayDateStr()
  );
  const [dawatiContactDate, setDawatiContactDate] = useState(() =>
    getTodayDateStr()
  );
  const [kormiName, setKormiName] = useState('');

  const authenticatedUid = auth.currentUser?.uid;
  const userSuffix = authenticatedUid || '__unauthenticated__';
  const monthStoragePrefix = `@MyBudgetApp_SocialReligious_${userSuffix}_`;
  const storageKey = `${monthStoragePrefix}${activeMonthKey}`;
  const globalReligionKey = `@MyBudgetApp_SocialReligious_DefaultReligion_${userSuffix}`;
  const globalReporterKey = `@MyBudgetApp_SocialReligious_Reporter_${userSuffix}`;

  const formattedBanglaMonthYear = useMemo(
    () => formatBanglaMonthYear(activeMonthKey),
    [activeMonthKey]
  );

  const handleGoBack = () => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/' as any);
    }
  };

  const openReporterSettingsModal = () => {
    setReporterNameInput(reporterProfile.name);
    setReporterDesignationInput(reporterProfile.designation);
    setReporterModalVisible(true);
  };

  const handleSaveReporterProfile = async () => {
    const nextProfile: ReporterProfile = {
      name: reporterNameInput.trim(),
      designation: reporterDesignationInput.trim(),
    };
    setReporterProfile(nextProfile);
    setReporterModalVisible(false);
    try {
      await AsyncStorage.setItem(
        globalReporterKey,
        JSON.stringify(nextProfile)
      );
      await saveLocalData(globalReporterKey, nextProfile);
    } catch (error) {
      console.error('Error saving reporter profile:', error);
    }
  };

  const createSheetForMonth = useCallback(
    (monthKey: string, religion: ReligionType): SocialReligiousSheetData => {
      const [yearStr, monthStr] = monthKey.split('-');
      const daysInMonth =
        new Date(Number(yearStr), Number(monthStr), 0).getDate() || 30;
      const cols = buildCleanColumns(religion);
      const entries = createInitialEntries(daysInMonth, cols as any);

      return {
        monthKey,
        religion,
        columns: cols as any,
        entries,
        isDawatiListVisible: false,
        dawatiTargets: [],
        isKormiListVisible: false,
        kormiTargets: [],
      };
    },
    []
  );

  const loadSheetData = useCallback(
    async (isMountedRef?: { current: boolean }) => {
      try {
        if (!isMountedRef || isMountedRef.current) {
          setLoading(true);
        }

        const [localData, storedGlobalReligion, storedReporter] =
          await Promise.all([
            AsyncStorage.getItem(storageKey),
            AsyncStorage.getItem(globalReligionKey),
            AsyncStorage.getItem(globalReporterKey),
          ]);

        if (isMountedRef && !isMountedRef.current) return;

        if (storedReporter) {
          try {
            const parsedRep = JSON.parse(storedReporter) as ReporterProfile;
            setReporterProfile({
              name: parsedRep?.name || '',
              designation: parsedRep?.designation || '',
            });
          } catch {
            // ignore malformed reporter json
          }
        }

        const defaultRel =
          (storedGlobalReligion as ReligionType | null) || null;
        setSavedReligion(defaultRel);

        if (localData) {
          const parsed = JSON.parse(localData) as SocialReligiousSheetData;
          const activeRel = parsed.religion || defaultRel || 'islam';
          if (!defaultRel && parsed.religion) {
            setSavedReligion(parsed.religion);
            await saveLocalData(globalReligionKey, parsed.religion);
          }

          const cols = buildCleanColumns(activeRel, parsed.columns || []);
          const entries = applyAutoReportCheck(parsed.entries || [], cols);
          recordFirebaseModuleLoad(
            'socialReligious',
            entries.length > 0 ? 'loaded' : 'empty',
            Boolean(localData),
            entries.length
          );
          setSheetData({
            ...parsed,
            religion: activeRel,
            columns: cols as any,
            entries,
          });
        } else if (defaultRel) {
          const autoCreatedSheet = createSheetForMonth(
            activeMonthKey,
            defaultRel
          );
          recordFirebaseModuleLoad('socialReligious', 'empty', false, 0);
          setSheetData(autoCreatedSheet);
          await saveLocalData(storageKey, autoCreatedSheet);
        } else {
          recordFirebaseModuleLoad('socialReligious', 'empty', false, 0);
          setSheetData(null);
        }
      } catch (error) {
        recordFirebaseModuleLoad('socialReligious', 'error', null, null);
        console.error('Error loading social-religious data:', error);
      } finally {
        if (!isMountedRef || isMountedRef.current) {
          setLoading(false);
        }
      }
    },
    [
      storageKey,
      globalReligionKey,
      globalReporterKey,
      activeMonthKey,
      createSheetForMonth,
    ]
  );

  useEffect(() => {
    const mountedRef = { current: true };
    void loadSheetData(mountedRef);
    return () => {
      mountedRef.current = false;
    };
  }, [loadSheetData]);

  const saveSheetData = useCallback(
    async (updatedData: SocialReligiousSheetData | null) => {
      try {
        if (!auth.currentUser?.uid) {
          router.replace('/login');
          return;
        }
        setSheetData(updatedData);
        if (updatedData === null) {
          await AsyncStorage.removeItem(storageKey);
          recordFirebaseDiagnosticStorageRemoval('socialReligious');
        } else {
          await saveLocalData(storageKey, updatedData);
        }
      } catch (error) {
        console.error('Error saving social-religious data:', error);
      }
    },
    [storageKey]
  );

  const handleSelectReligion = async (religion: ReligionType) => {
    try {
      await saveLocalData(globalReligionKey, religion);
      setSavedReligion(religion);

      if (sheetData) {
        const cols = buildCleanColumns(religion, sheetData.columns || []);
        const entries = applyAutoReportCheck(sheetData.entries || [], cols);
        await saveSheetData({
          ...sheetData,
          religion,
          columns: cols as any,
          entries,
        });
      } else {
        const newSheet = createSheetForMonth(activeMonthKey, religion);
        await saveSheetData(newSheet);
      }

      const allKeys = await AsyncStorage.getAllKeys();
      const futureKeys = allKeys.filter((k) => {
        if (!k.startsWith(monthStoragePrefix)) return false;
        const mKey = k.slice(monthStoragePrefix.length);
        return /^\d{4}-\d{2}$/.test(mKey) && mKey > activeMonthKey;
      });

      for (const fKey of futureKeys) {
        const raw = await AsyncStorage.getItem(fKey);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as SocialReligiousSheetData;
        const fCols = buildCleanColumns(religion, parsed.columns || []);
        const fEntries = applyAutoReportCheck(parsed.entries || [], fCols);
        await saveLocalData(fKey, {
          ...parsed,
          religion,
          columns: fCols as any,
          entries: fEntries,
        });
      }
    } catch (error) {
      console.error('Error selecting religion:', error);
    } finally {
      setReligionModalVisible(false);
    }
  };

  const allNormalizedColumns = useMemo<SheetColumnDef[]>(() => {
    if (!sheetData) return [];
    return buildCleanColumns(
      sheetData.religion || savedReligion || 'islam',
      sheetData.columns || []
    );
  }, [sheetData, savedReligion]);

  const activeColumns = useMemo<SheetColumnDef[]>(() => {
    return allNormalizedColumns
      .filter((col) => col.isEnabled)
      .sort((a, b) => a.orderIndex - b.orderIndex);
  }, [allNormalizedColumns]);

  const configurableExtraColumns = useMemo<SheetColumnDef[]>(() => {
    return allNormalizedColumns
      .filter((col) => col.isExtraTogglable)
      .sort((a, b) => a.orderIndex - b.orderIndex);
  }, [allNormalizedColumns]);

  const handleToggleExtraColumnFromSettings = (colId: string) => {
    if (!sheetData) return;
    const target = allNormalizedColumns.find((c) => c.id === colId);
    if (!target || !target.isExtraTogglable) return;

    const updatedCols = allNormalizedColumns
      .map((col) =>
        col.id === colId ? { ...col, isEnabled: !col.isEnabled } : col
      )
      .sort((a, b) => a.orderIndex - b.orderIndex);

    const updatedEntries = applyAutoReportCheck(sheetData.entries, updatedCols);
    void saveSheetData({
      ...sheetData,
      columns: updatedCols as any,
      entries: updatedEntries,
    });
  };

  const handleToggleDawatiTableSetting = () => {
    if (!sheetData) return;
    void saveSheetData({
      ...sheetData,
      isDawatiListVisible: !sheetData.isDawatiListVisible,
    });
  };

  const handleToggleKormiTableSetting = () => {
    if (!sheetData) return;
    void saveSheetData({
      ...sheetData,
      isKormiListVisible: !sheetData.isKormiListVisible,
    });
  };

  const openAddTargetModal = (type: 'dawati' | 'kormi') => {
    const today = getTodayDateStr();
    if (type === 'dawati') {
      setDawatiName('');
      setDawatiAddedDate(today);
      setDawatiContactDate(today);
    } else {
      setKormiName('');
    }
    setAddTargetModalType(type);
  };

  const openDatePickerFor = (
    target: 'dawatiAdded' | 'dawatiContact',
    currentVal: string
  ) => {
    const parts = (currentVal || getTodayDateStr()).split('-');
    const y = Number(parts[0]) || new Date().getFullYear();
    const m = Number(parts[1]) || new Date().getMonth() + 1;
    const maxD = new Date(y, m, 0).getDate();
    const d = Math.min(
      maxD,
      Math.max(1, Number(parts[2]) || new Date().getDate())
    );
    setPickerYear(y);
    setPickerMonth(m);
    setPickerDay(d);
    setDatePickerTarget(target);
  };

  const daysInPickerMonth = useMemo(() => {
    return new Date(pickerYear, pickerMonth, 0).getDate();
  }, [pickerYear, pickerMonth]);

  const confirmPickedDate = () => {
    const clampedDay = Math.min(pickerDay, daysInPickerMonth);
    const formatted = `${pickerYear}-${String(pickerMonth).padStart(
      2,
      '0'
    )}-${String(clampedDay).padStart(2, '0')}`;
    if (datePickerTarget === 'dawatiAdded') {
      setDawatiAddedDate(formatted);
    } else if (datePickerTarget === 'dawatiContact') {
      setDawatiContactDate(formatted);
    }
    setDatePickerTarget(null);
  };

  const handleUpdateCell = (
    day: number,
    colId: string,
    value: boolean | number | string | null
  ) => {
    if (!sheetData) return;
    const reportColumn = activeColumns.find((c) => isReportCol(c.id));

    let normalizedValue = value;
    if (
      isJamatCol(colId) &&
      sheetData.religion === 'islam' &&
      typeof value === 'number'
    ) {
      normalizedValue = Math.max(0, Math.min(5, Math.floor(value)));
    }

    const updatedEntries = sheetData.entries.map((entry) => {
      if (entry.day !== day) return entry;

      const nextValues: Record<string, any> = {
        ...entry.values,
        [colId]: normalizedValue,
      };

      const nextSocialType =
        colId === 'social_work'
          ? normalizedValue === true
            ? entry.socialWorkType || UPDATED_SOCIAL_WORK_OPTIONS[0]
            : undefined
          : entry.socialWorkType;

      if (reportColumn && !isReportCol(colId)) {
        nextValues[reportColumn.id] = hasAnyEntryInRow(
          nextValues,
          activeColumns,
          nextSocialType
        );
      }

      return {
        ...entry,
        socialWorkType: nextSocialType,
        values: nextValues,
      };
    });
    void saveSheetData({ ...sheetData, entries: updatedEntries });
  };

  const openSocialWorkModalForDay = (day: number) => {
    if (!sheetData) return;
    const entry = sheetData.entries.find((e) => e.day === day);
    const parsedMap = parseSocialWorkString(entry?.socialWorkType);
    setSelectedSocialMap(parsedMap);
    setSocialDropdownModal({ visible: true, day });
  };

  const toggleSocialWorkOption = (workName: string) => {
    setSelectedSocialMap((prev) => {
      const next = { ...prev };
      if (next[workName]) {
        delete next[workName];
      } else {
        next[workName] = { name: workName, count: '', customText: '' };
      }
      return next;
    });
  };

  const updateSocialWorkExtraField = (
    workName: string,
    field: 'count' | 'customText',
    val: string
  ) => {
    setSelectedSocialMap((prev) => {
      if (!prev[workName]) return prev;
      return {
        ...prev,
        [workName]: {
          ...prev[workName],
          [field]: val,
        },
      };
    });
  };

  const handleSaveMultipleSocialWorks = () => {
    if (!sheetData || socialDropdownModal.day === null) return;
    const targetDay = socialDropdownModal.day;
    const serialized = serializeSocialWorkItems(selectedSocialMap);
    const reportColumn = activeColumns.find((c) => isReportCol(c.id));

    const updatedEntries = sheetData.entries.map((entry) => {
      if (entry.day !== targetDay) return entry;
      const nextValues: Record<string, any> = {
        ...entry.values,
        social_work: Boolean(serialized),
      };
      if (reportColumn) {
        nextValues[reportColumn.id] = hasAnyEntryInRow(
          nextValues,
          activeColumns,
          serialized
        );
      }
      return {
        ...entry,
        socialWorkType: serialized,
        values: nextValues,
      };
    });

    void saveSheetData({ ...sheetData, entries: updatedEntries });
    setSocialDropdownModal({ visible: false, day: null });
  };

  const openQuickCellEditor = (day: number, col: SheetColumnDef) => {
    if (!sheetData) return;
    const entry = sheetData.entries.find((e) => e.day === day);
    const currentVal = entry?.values?.[col.id];
    setQuickCellModal({
      visible: true,
      day,
      col,
      value:
        currentVal !== null && currentVal !== undefined
          ? String(currentVal)
          : '',
    });
  };

  const handleSaveQuickCell = () => {
    if (!quickCellModal.col || quickCellModal.day === null) return;
    const { day, col, value } = quickCellModal;

    if (col.type === 'number') {
      const cleaned = value.replace(/[^0-9]/g, '');
      if (cleaned === '') {
        handleUpdateCell(day, col.id, null);
      } else {
        let num = Number(cleaned);
        if (isJamatCol(col.id) && sheetData?.religion === 'islam') {
          if (num > 5) return;
        }
        handleUpdateCell(day, col.id, num);
      }
    } else {
      handleUpdateCell(day, col.id, value);
    }

    setQuickCellModal({ visible: false, day: null, col: null, value: '' });
  };

  const handleOpenEditRow = (day: number) => {
    if (!sheetData) return;
    const row = sheetData.entries.find((e) => e.day === day);
    if (!row) return;
    setEditingDay(day);
    setEditDraftValues({ ...(row.values || {}) });
    setEditDraftSocialType(row.socialWorkType);
  };

  const handleSaveEditRow = () => {
    if (!sheetData || editingDay === null) return;
    const reportColumn = activeColumns.find((c) => isReportCol(c.id));
    const nextValues = { ...editDraftValues };
    const trimmedSocial = (editDraftSocialType || '').trim();
    const finalSocialType =
      nextValues.social_work === true && trimmedSocial.length > 0
        ? trimmedSocial
        : undefined;

    nextValues.social_work = Boolean(finalSocialType);

    if (reportColumn) {
      nextValues[reportColumn.id] = hasAnyEntryInRow(
        nextValues,
        activeColumns,
        finalSocialType
      );
    }

    const updatedEntries = sheetData.entries.map((entry) => {
      if (entry.day !== editingDay) return entry;
      return {
        ...entry,
        socialWorkType: finalSocialType,
        values: nextValues,
      };
    });

    void saveSheetData({ ...sheetData, entries: updatedEntries });
    setEditingDay(null);
  };

  const handleAddDawatiTarget = (): boolean => {
    if (!sheetData || !dawatiName.trim()) {
      Alert.alert('তথ্য অসম্পূর্ণ', 'অনুগ্রহ করে দাওয়াতি টার্গেটের নাম লিখুন।');
      return false;
    }
    const today = getTodayDateStr();
    const currentList = Array.isArray(sheetData.dawatiTargets)
      ? (sheetData.dawatiTargets as DawatiTargetItem[])
      : [];
    const nextId = `dawati_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newTarget: DawatiTargetItem = {
      id: nextId,
      serial: currentList.length + 1,
      name: dawatiName.trim(),
      targetAddedDate: dawatiAddedDate.trim() || today,
      lastContactDate: dawatiContactDate.trim() || today,
    };
    void saveSheetData({
      ...sheetData,
      dawatiTargets: [...currentList, newTarget],
    });
    setDawatiName('');
    setDawatiAddedDate(today);
    setDawatiContactDate(today);
    return true;
  };

  const executeDawatiDelete = (targetIndex: number) => {
    if (!sheetData) return;
    const currentList = Array.isArray(sheetData.dawatiTargets)
      ? [...(sheetData.dawatiTargets as DawatiTargetItem[])]
      : [];
    if (targetIndex < 0 || targetIndex >= currentList.length) return;

    currentList.splice(targetIndex, 1);
    const reindexed = currentList.map((row, rIdx) => ({
      ...row,
      id:
        row.id && String(row.id).trim().length > 0
          ? String(row.id)
          : `dawati_${Date.now()}_${rIdx}`,
      serial: rIdx + 1,
    }));

    void saveSheetData({
      ...sheetData,
      dawatiTargets: reindexed,
    });
  };

  const confirmAndRemoveDawatiTarget = (item: DawatiTargetItem, idx: number) => {
    if (!sheetData) return;
    Alert.alert(
      'স্থায়ীভাবে ডিলিট করবেন?',
      `"${item.name}" নামটি দাওয়াতি টার্গেট তালিকা থেকে মুছে ফেলতে চান? এটি আর ফিরিয়ে আনা যাবে না।`,
      [
        { text: 'বাতিল', style: 'cancel' },
        {
          text: 'হ্যাঁ, ডিলিট করুন',
          style: 'destructive',
          onPress: () => {
            Alert.alert(
              'চূড়ান্ত নিশ্চিতকরণ',
              `আপনি কি নিশ্চিতভাবে "${item.name}" (ক্রমিক #${idx + 1}) ডিলিট করতে চান?`,
              [
                { text: 'না, রাখুন', style: 'cancel' },
                {
                  text: 'স্থায়ীভাবে ডিলিট করুন',
                  style: 'destructive',
                  onPress: () => executeDawatiDelete(idx),
                },
              ]
            );
          },
        },
      ]
    );
  };

  const handleAddKormiTarget = (): boolean => {
    if (!sheetData || !kormiName.trim()) {
      Alert.alert('তথ্য অসম্পূর্ণ', 'অনুগ্রহ করে কর্মী টার্গেটের নাম লিখুন।');
      return false;
    }
    const currentList = Array.isArray(sheetData.kormiTargets)
      ? (sheetData.kormiTargets as KormiTargetItem[])
      : [];
    const nextId = `kormi_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newTarget: KormiTargetItem = {
      id: nextId,
      serial: currentList.length + 1,
      name: kormiName.trim(),
    };
    void saveSheetData({
      ...sheetData,
      kormiTargets: [...currentList, newTarget],
    });
    setKormiName('');
    return true;
  };

  const executeKormiDelete = (targetIndex: number) => {
    if (!sheetData) return;
    const currentList = Array.isArray(sheetData.kormiTargets)
      ? [...(sheetData.kormiTargets as KormiTargetItem[])]
      : [];
    if (targetIndex < 0 || targetIndex >= currentList.length) return;

    currentList.splice(targetIndex, 1);
    const reindexed = currentList.map((row, rIdx) => ({
      ...row,
      id:
        row.id && String(row.id).trim().length > 0
          ? String(row.id)
          : `kormi_${Date.now()}_${rIdx}`,
      serial: rIdx + 1,
    }));

    void saveSheetData({
      ...sheetData,
      kormiTargets: reindexed,
    });
  };

  const confirmAndRemoveKormiTarget = (item: KormiTargetItem, idx: number) => {
    if (!sheetData) return;
    Alert.alert(
      'স্থায়ীভাবে ডিলিট করবেন?',
      `"${item.name}" নামটি কর্মী টার্গেট তালিকা থেকে মুছে ফেলতে চান? এটি আর ফিরিয়ে আনা যাবে না।`,
      [
        { text: 'বাতিল', style: 'cancel' },
        {
          text: 'হ্যাঁ, ডিলিট করুন',
          style: 'destructive',
          onPress: () => {
            Alert.alert(
              'চূড়ান্ত নিশ্চিতকরণ',
              `আপনি কি নিশ্চিতভাবে "${item.name}" (সিরিয়াল #${idx + 1}) ডিলিট করতে চান?`,
              [
                { text: 'না, রাখুন', style: 'cancel' },
                {
                  text: 'স্থায়ীভাবে ডিলিট করুন',
                  style: 'destructive',
                  onPress: () => executeKormiDelete(idx),
                },
              ]
            );
          },
        },
      ]
    );
  };

  const monthlyTotals = useMemo(() => {
    const totals: Record<string, number | string> = {};
    if (!sheetData) return totals;

    activeColumns.forEach((col) => {
      if (col.type === 'date') {
        totals[col.id] = 'মোট';
      } else if (col.type === 'checkbox' || col.type === 'social_dropdown') {
        const count = sheetData.entries.filter(
          (e) => e.values?.[col.id] === true
        ).length;
        totals[col.id] = `${count} দিন`;
      } else if (col.type === 'number') {
        const sum = sheetData.entries.reduce((acc, e) => {
          const val = Number(e.values?.[col.id]);
          return acc + (Number.isNaN(val) ? 0 : val);
        }, 0);
        totals[col.id] = sum;
      } else {
        totals[col.id] = '-';
      }
    });

    return totals;
  }, [sheetData, activeColumns]);

  const currentReligionConfig = RELIGION_OPTIONS.find(
    (r) => r.key === (sheetData?.religion || savedReligion)
  );

  const getColumnWidthStyle = (col: SheetColumnDef) => {
    if (col.type === 'date') return { width: responsiveWidths.date };
    if (col.type === 'text') return { width: responsiveWidths.comment };
    if (col.type === 'social_dropdown')
      return { width: responsiveWidths.social };
    return { width: responsiveWidths.standard };
  };

  const handleSharePdfReport = async () => {
    if (!sheetData) return;
    try {
      setSharingPdf(true);

      const headerCells = activeColumns
        .map((c) => `<th>${c.label}</th>`)
        .join('');

      const rowsHtml = sheetData.entries
        .map((entry) => {
          const cells = activeColumns
            .map((col) => {
              if (col.type === 'date') {
                return `<td style="text-align:center;font-weight:bold;">${entry.day}</td>`;
              }
              const v = entry.values?.[col.id];
              if (col.type === 'checkbox') {
                return `<td style="text-align:center;">${v === true ? '✓' : '-'}</td>`;
              }
              if (col.type === 'social_dropdown') {
                return `<td>${v === true ? entry.socialWorkType || '✓' : '-'}</td>`;
              }
              if (col.type === 'number') {
                const n = Number(v);
                return `<td style="text-align:center;">${
                  !Number.isNaN(n) && n > 0 ? n : '-'
                }</td>`;
              }
              return `<td>${typeof v === 'string' && v.trim() ? v : '-'}</td>`;
            })
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');

      const footerCells = activeColumns
        .map(
          (col) =>
            `<td style="text-align:center;font-weight:bold;background:#E8F5E9;">${
              monthlyTotals[col.id] ?? '-'
            }</td>`
        )
        .join('');

      const dawatiTableHtml =
        sheetData.isDawatiListVisible && sheetData.dawatiTargets.length > 0
          ? `
          <h3 style="margin-top:18px;">${currentReligionConfig?.dawatiListTitle || 'দাওয়াতি টার্গেট তালিকা'}</h3>
          <table>
            <thead>
              <tr><th>ক্রমিক</th><th>নাম</th><th>টার্গেট তারিখ</th><th>যোগাযোগ তারিখ</th></tr>
            </thead>
            <tbody>
              ${sheetData.dawatiTargets
                .map(
                  (d) =>
                    `<tr><td>${d.serial}</td><td>${d.name}</td><td>${d.targetAddedDate}</td><td>${d.lastContactDate}</td></tr>`
                )
                .join('')}
            </tbody>
          </table>`
          : '';

      const kormiTableHtml =
        sheetData.isKormiListVisible && sheetData.kormiTargets.length > 0
          ? `
          <h3 style="margin-top:18px;">${currentReligionConfig?.kormiListTitle || 'কর্মী টার্গেট তালিকা'}</h3>
          <table>
            <thead>
              <tr><th>সিরিয়াল</th><th>কর্মী টার্গেটের নাম</th></tr>
            </thead>
            <tbody>
              ${sheetData.kormiTargets
                .map(
                  (k) => `<tr><td>${k.serial}</td><td>${k.name}</td></tr>`
                )
                .join('')}
            </tbody>
          </table>`
          : '';

      const reporterHtml =
        reporterProfile.name || reporterProfile.designation
          ? `<p style="margin:0 0 8px 0;font-size:12px;font-weight:bold;color:#0F172A;">রিপোর্টকারী: ${reporterProfile.name}${
              reporterProfile.designation
                ? ` (${reporterProfile.designation})`
                : ''
            }</p>`
          : '';

      const htmlContent = `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8" />
            <style>
              body { font-family: Arial, sans-serif; padding: 12px; color: #1E293B; }
              h2 { margin: 0 0 4px 0; color: #1B5E20; }
              p { margin: 0 0 10px 0; font-size: 12px; color: #475569; }
              table { width: 100%; border-collapse: collapse; font-size: 10px; }
              th, td { border: 1px solid #94A3B8; padding: 5px; }
              th { background: #263238; color: #FFFFFF; }
            </style>
          </head>
          <body>
            <h2>সামাজিক ও ধর্মীয় রিপোর্ট (${formattedBanglaMonthYear})</h2>
            <p>${currentReligionConfig?.label || ''}</p>
            ${reporterHtml}
            <table>
              <thead><tr>${headerCells}</tr></thead>
              <tbody>
                ${rowsHtml}
                <tr>${footerCells}</tr>
              </tbody>
            </table>
            ${dawatiTableHtml}
            ${kormiTableHtml}
          </body>
        </html>
      `;

      if (Platform.OS === 'web') {
        const win = window.open('', '_blank');
        if (win) {
          win.document.write(htmlContent);
          win.document.close();
          win.focus();
          setTimeout(() => win.print(), 250);
        }
        return;
      }

      const { uri } = await Print.printToFileAsync({ html: htmlContent });
      const canShare = await Sharing.isAvailableAsync();
      if (canShare) {
        await Sharing.shareAsync(uri, {
          mimeType: 'application/pdf',
          dialogTitle: `Social_Religious_Report_${activeMonthKey}.pdf`,
          UTI: 'com.adobe.pdf',
        });
      } else {
        Alert.alert('PDF তৈরি হয়েছে', `ফাইলটি সেভ হয়েছে: ${uri}`);
      }
    } catch (error) {
      console.error('PDF share error:', error);
      Alert.alert('সমস্যা হয়েছে', 'PDF তৈরি বা শেয়ার করা যায়নি।');
    } finally {
      setSharingPdf(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.centerContainer}>
        <Text style={styles.loadingText}>লোড হচ্ছে...</Text>
      </View>
    );
  }

  if (!sheetData) {
    return (
      <SafeAreaView style={styles.safeScreen}>
        <View style={styles.emptyTopBackBar}>
          <TouchableOpacity
            style={styles.backBtn}
            onPress={handleGoBack}
            accessibilityLabel="Back"
          >
            <Ionicons name="arrow-back" size={22} color="#1E293B" />
          </TouchableOpacity>
          <Text style={styles.emptyTopBarTitle}>সামাজিক ও ধর্মীয় রিপোর্ট</Text>
        </View>

        <View style={styles.centerContainer}>
          <Ionicons name="book-outline" size={64} color="#2E7D32" />
          <Text style={styles.emptyTitle}>সামাজিক ও ধর্মীয় রিপোর্ট</Text>
          <Text style={styles.emptySubtitle}>
            রিপোর্ট শুরু করতে নিচের বাটনে ক্লিক করে আপনার ধর্ম নির্বাচন করুন।
            একবার নির্বাচন করলে সকল মাসের জন্য শিট স্বয়ংক্রিয়ভাবে তৈরি হয়ে
            যাবে।
          </Text>
          <TouchableOpacity
            style={styles.primaryAddButton}
            onPress={() => setReligionModalVisible(true)}
          >
            <Ionicons name="add-circle-outline" size={22} color="#FFF" />
            <Text style={styles.primaryAddButtonText}>
              নতুন শিট তৈরি করুন (Add)
            </Text>
          </TouchableOpacity>

          <Modal visible={religionModalVisible} transparent animationType="slide">
            <View style={styles.modalOverlay}>
              <View style={styles.modalCard}>
                <Text style={styles.modalTitle}>আপনার ধর্ম নির্বাচন করুন</Text>
                {RELIGION_OPTIONS.map((item) => (
                  <TouchableOpacity
                    key={item.key}
                    style={styles.religionOptionBtn}
                    onPress={() => void handleSelectReligion(item.key)}
                  >
                    <Text style={styles.religionOptionText}>{item.label}</Text>
                    <Ionicons name="chevron-forward" size={20} color="#555" />
                  </TouchableOpacity>
                ))}
                <TouchableOpacity
                  style={styles.modalCloseBtn}
                  onPress={() => setReligionModalVisible(false)}
                >
                  <Text style={styles.modalCloseBtnText}>বাতিল</Text>
                </TouchableOpacity>
              </View>
            </View>
          </Modal>
        </View>
      </SafeAreaView>
    );
  }

  const dawatiRows = Array.isArray(sheetData.dawatiTargets)
    ? (sheetData.dawatiTargets as DawatiTargetItem[])
    : [];
  const kormiRows = Array.isArray(sheetData.kormiTargets)
    ? (sheetData.kormiTargets as KormiTargetItem[])
    : [];

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.headerBar}>
        <TouchableOpacity
          style={styles.backBtn}
          onPress={handleGoBack}
          accessibilityLabel="Back"
        >
          <Ionicons name="arrow-back" size={21} color="#1E293B" />
        </TouchableOpacity>

        <View style={{ flex: 1, marginRight: 6 }}>
          <View style={styles.headerMonthRow}>
            <TouchableOpacity
              style={styles.headerArrowBtn}
              onPress={() =>
                setActiveMonthKey((prev) => shiftMonthKey(prev, -1))
              }
              accessibilityLabel="আগের মাস"
            >
              <Ionicons name="chevron-back" size={16} color="#1E293B" />
            </TouchableOpacity>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {formattedBanglaMonthYear}
            </Text>
            <TouchableOpacity
              style={styles.headerArrowBtn}
              onPress={() =>
                setActiveMonthKey((prev) => shiftMonthKey(prev, 1))
              }
              accessibilityLabel="পরের মাস"
            >
              <Ionicons name="chevron-forward" size={16} color="#1E293B" />
            </TouchableOpacity>
          </View>

          {reporterProfile.name ? (
            <Text style={styles.reporterHeaderText} numberOfLines={1}>
              {reporterProfile.name}
              {reporterProfile.designation
                ? ` • ${reporterProfile.designation}`
                : ''}
            </Text>
          ) : null}

          <Text style={styles.headerSub} numberOfLines={1}>
            {currentReligionConfig?.label}
          </Text>
        </View>

        <View style={styles.headerActions}>
          <TouchableOpacity
            style={styles.sharePdfBtn}
            onPress={() => void handleSharePdfReport()}
            disabled={sharingPdf}
          >
            {sharingPdf ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <>
                <Ionicons name="share-social-outline" size={16} color="#FFF" />
                {!isCompactScreen && (
                  <Text style={styles.sharePdfBtnText}>PDF / Share</Text>
                )}
              </>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.threeDotBtn}
            onPress={() => setSettingsMenuVisible(true)}
            accessibilityLabel="Settings"
          >
            <Ionicons name="ellipsis-vertical" size={20} color="#1E293B" />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        style={styles.mainScroll}
        contentContainerStyle={{ paddingBottom: 32 }}
        keyboardShouldPersistTaps="handled"
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={true}
          nestedScrollEnabled={true}
          directionalLockEnabled={true}
          style={styles.tableWrapper}
        >
          <View>
            <View style={styles.tableHeaderRow}>
              {activeColumns.map((col) => (
                <View
                  key={col.id}
                  style={[styles.cellHeader, getColumnWidthStyle(col)]}
                >
                  <Text
                    style={[
                      styles.headerCellText,
                      isCompactScreen && { fontSize: 11 },
                    ]}
                  >
                    {col.label}
                  </Text>
                </View>
              ))}
              <View
                style={[
                  styles.cellHeader,
                  { width: responsiveWidths.action },
                ]}
              >
                <Text
                  style={[
                    styles.headerCellText,
                    isCompactScreen && { fontSize: 11 },
                  ]}
                >
                  Action
                </Text>
              </View>
            </View>

            {sheetData.entries.map((entry, rowIndex) => (
              <View
                key={entry.day}
                style={[
                  styles.tableRow,
                  rowIndex % 2 === 1 && styles.tableRowAlt,
                ]}
              >
                {activeColumns.map((col) => {
                  const cellVal = entry.values?.[col.id];
                  const colW = getColumnWidthStyle(col);

                  if (col.type === 'date') {
                    return (
                      <View key={col.id} style={[styles.cell, colW]}>
                        <Text style={styles.dateText}>{entry.day}</Text>
                      </View>
                    );
                  }

                  if (col.type === 'checkbox') {
                    const isChecked = cellVal === true;
                    return (
                      <TouchableOpacity
                        key={col.id}
                        style={[styles.cell, colW]}
                        activeOpacity={0.7}
                        onPress={() =>
                          handleUpdateCell(entry.day, col.id, !isChecked)
                        }
                      >
                        <View
                          style={[
                            styles.checkboxBox,
                            isChecked && styles.checkboxBoxChecked,
                          ]}
                        >
                          {isChecked ? (
                            <Ionicons name="checkmark" size={16} color="#FFF" />
                          ) : (
                            <Text style={styles.falseText}>FALSE</Text>
                          )}
                        </View>
                      </TouchableOpacity>
                    );
                  }

                  if (col.type === 'social_dropdown') {
                    const isDone =
                      cellVal === true ||
                      (typeof entry.socialWorkType === 'string' &&
                        entry.socialWorkType.trim().length > 0);
                    return (
                      <TouchableOpacity
                        key={col.id}
                        style={[styles.cell, colW]}
                        activeOpacity={0.7}
                        onPress={() => openSocialWorkModalForDay(entry.day)}
                      >
                        {isDone ? (
                          <View style={styles.socialSelectedBadge}>
                            <Ionicons
                              name="checkmark-circle"
                              size={15}
                              color="#2E7D32"
                            />
                            <Text
                              style={styles.socialSelectedText}
                              numberOfLines={2}
                            >
                              {entry.socialWorkType}
                            </Text>
                          </View>
                        ) : (
                          <Text style={styles.falseText}>FALSE ▾</Text>
                        )}
                      </TouchableOpacity>
                    );
                  }

                  if (col.type === 'number') {
                    const hasVal =
                      cellVal !== null &&
                      cellVal !== undefined &&
                      String(cellVal) !== '';
                    return (
                      <TouchableOpacity
                        key={col.id}
                        style={[styles.cell, colW]}
                        activeOpacity={0.7}
                        onPress={() => openQuickCellEditor(entry.day, col)}
                      >
                        <View style={styles.tapInputBox}>
                          <Text
                            style={
                              hasVal
                                ? styles.tapInputText
                                : styles.tapInputPlaceholder
                            }
                          >
                            {hasVal ? String(cellVal) : '-'}
                          </Text>
                        </View>
                      </TouchableOpacity>
                    );
                  }

                  const hasComment =
                    typeof cellVal === 'string' && cellVal.trim().length > 0;
                  return (
                    <TouchableOpacity
                      key={col.id}
                      style={[styles.cell, colW]}
                      activeOpacity={0.7}
                      onPress={() => openQuickCellEditor(entry.day, col)}
                    >
                      <View style={styles.tapCommentBox}>
                        <Text
                          style={
                            hasComment
                              ? styles.tapCommentText
                              : styles.tapInputPlaceholder
                          }
                          numberOfLines={2}
                        >
                          {hasComment ? cellVal : 'মন্তব্য...'}
                        </Text>
                      </View>
                    </TouchableOpacity>
                  );
                })}

                <View
                  style={[styles.cell, { width: responsiveWidths.action }]}
                >
                  <TouchableOpacity
                    style={styles.rowEditBtn}
                    onPress={() => handleOpenEditRow(entry.day)}
                  >
                    <Ionicons name="create-outline" size={15} color="#1565C0" />
                    <Text style={styles.rowEditBtnText}>Edit</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))}

            <View style={styles.tableFooterRow}>
              {activeColumns.map((col) => (
                <View
                  key={col.id}
                  style={[styles.cellFooter, getColumnWidthStyle(col)]}
                >
                  <Text
                    style={[
                      styles.footerCellText,
                      isCompactScreen && { fontSize: 12 },
                    ]}
                  >
                    {monthlyTotals[col.id]}
                  </Text>
                </View>
              ))}
              <View
                style={[
                  styles.cellFooter,
                  { width: responsiveWidths.action },
                ]}
              >
                <Text style={styles.footerCellText}>-</Text>
              </View>
            </View>
          </View>
        </ScrollView>

        {/* Dawati Target Table */}
        {sheetData.isDawatiListVisible && (
          <View style={styles.fitTableSection}>
            <View style={styles.fitTableTopBar}>
              <Text style={styles.fitTableHeading}>দাওয়াতি টার্গেট তালিকা</Text>
              <TouchableOpacity
                style={styles.inlinePlusBtn}
                onPress={() => openAddTargetModal('dawati')}
                accessibilityLabel="দাওয়াতি টার্গেট যুক্ত করুন"
              >
                <Ionicons name="add" size={18} color="#FFF" />
                <Text style={styles.inlinePlusBtnText}>যুক্ত করুন</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.fitBorderedTable}>
              <View style={styles.subTableHeader}>
                <Text style={[styles.subTh, styles.dawatiSerialW]}>ক্রমিক</Text>
                <Text style={[styles.subTh, styles.dawatiNameW]}>নাম</Text>
                <Text style={[styles.subTh, styles.dawatiDateW]}>টার্গেট</Text>
                <Text style={[styles.subTh, styles.dawatiDateW]}>যোগাযোগ</Text>
                {dawatiRows.length > 0 && (
                  <Text
                    style={[
                      styles.subTh,
                      styles.targetDeleteW,
                      { borderRightWidth: 0 },
                    ]}
                  >
                    ডিলিট
                  </Text>
                )}
              </View>

              {dawatiRows.length === 0 ? (
                <Text style={styles.fitEmptyHint}>
                  এখনো কোনো নাম যুক্ত করা হয়নি।
                </Text>
              ) : (
                dawatiRows.map((item, idx) => (
                  <View
                    key={item.id || `dawati_row_${idx}`}
                    style={[
                      styles.subTableRow,
                      idx % 2 === 1 && styles.tableRowAlt,
                    ]}
                  >
                    <Text
                      style={[
                        styles.subTd,
                        styles.dawatiSerialW,
                        { textAlign: 'center' },
                      ]}
                    >
                      {idx + 1}
                    </Text>
                    <Text
                      style={[
                        styles.subTd,
                        styles.dawatiNameW,
                        { fontWeight: '600' },
                      ]}
                      numberOfLines={2}
                    >
                      {item.name}
                    </Text>
                    <Text
                      style={[
                        styles.subTd,
                        styles.dawatiDateW,
                        { textAlign: 'center', fontSize: 10.5 },
                      ]}
                    >
                      {item.targetAddedDate}
                    </Text>
                    <Text
                      style={[
                        styles.subTd,
                        styles.dawatiDateW,
                        { textAlign: 'center', fontSize: 10.5 },
                      ]}
                    >
                      {item.lastContactDate}
                    </Text>
                    <View style={[styles.subTdCenter, styles.targetDeleteW]}>
                      <TouchableOpacity
                        style={styles.targetDeleteActionBtn}
                        activeOpacity={0.6}
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        onPress={() => confirmAndRemoveDawatiTarget(item, idx)}
                      >
                        <Ionicons
                          name="trash-outline"
                          size={14}
                          color="#DC2626"
                        />
                        <Text style={styles.targetDeleteActionText}>ডিলিট</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))
              )}
            </View>
          </View>
        )}

        {/* Kormi Target Table */}
        {sheetData.isKormiListVisible && (
          <View style={styles.fitTableSection}>
            <View style={styles.fitTableTopBar}>
              <Text style={styles.fitTableHeading}>কর্মী টার্গেট তালিকা</Text>
              <TouchableOpacity
                style={[styles.inlinePlusBtn, { backgroundColor: '#2E7D32' }]}
                onPress={() => openAddTargetModal('kormi')}
                accessibilityLabel="কর্মী টার্গেট যুক্ত করুন"
              >
                <Ionicons name="add" size={18} color="#FFF" />
                <Text style={styles.inlinePlusBtnText}>যুক্ত করুন</Text>
              </TouchableOpacity>
            </View>

            <View style={styles.fitBorderedTable}>
              <View style={styles.subTableHeader}>
                <Text style={[styles.subTh, styles.kormiSerialW]}>সিরিয়াল</Text>
                <Text style={[styles.subTh, styles.kormiNameW]}>নাম</Text>
                {kormiRows.length > 0 && (
                  <Text
                    style={[
                      styles.subTh,
                      styles.targetDeleteW,
                      { borderRightWidth: 0 },
                    ]}
                  >
                    ডিলিট
                  </Text>
                )}
              </View>

              {kormiRows.length === 0 ? (
                <Text style={styles.fitEmptyHint}>
                  এখনো কোনো নাম যুক্ত করা হয়নি।
                </Text>
              ) : (
                kormiRows.map((item, idx) => (
                  <View
                    key={item.id || `kormi_row_${idx}`}
                    style={[
                      styles.subTableRow,
                      idx % 2 === 1 && styles.tableRowAlt,
                    ]}
                  >
                    <Text
                      style={[
                        styles.subTd,
                        styles.kormiSerialW,
                        { textAlign: 'center' },
                      ]}
                    >
                      {idx + 1}
                    </Text>
                    <Text
                      style={[
                        styles.subTd,
                        styles.kormiNameW,
                        { fontWeight: '600' },
                      ]}
                      numberOfLines={2}
                    >
                      {item.name}
                    </Text>
                    <View style={[styles.subTdCenter, styles.targetDeleteW]}>
                      <TouchableOpacity
                        style={styles.targetDeleteActionBtn}
                        activeOpacity={0.6}
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        onPress={() => confirmAndRemoveKormiTarget(item, idx)}
                      >
                        <Ionicons
                          name="trash-outline"
                          size={14}
                          color="#DC2626"
                        />
                        <Text style={styles.targetDeleteActionText}>ডিলিট</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))
              )}
            </View>
          </View>
        )}
      </ScrollView>

      {/* Single Cell Quick Edit Modal */}
      <Modal
        visible={quickCellModal.visible}
        transparent
        animationType="fade"
        onRequestClose={() =>
          setQuickCellModal({ visible: false, day: null, col: null, value: '' })
        }
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              তারিখ {quickCellModal.day} — {quickCellModal.col?.label}
            </Text>
            <TextInput
              style={styles.formInput}
              autoFocus
              keyboardType={
                quickCellModal.col?.type === 'number' ? 'numeric' : 'default'
              }
              placeholder={
                quickCellModal.col?.type === 'number'
                  ? 'সংখ্যা লিখুন'
                  : 'মন্তব্য লিখুন...'
              }
              value={quickCellModal.value}
              onChangeText={(txt) => {
                if (quickCellModal.col?.type === 'number') {
                  const cleaned = txt.replace(/[^0-9]/g, '');
                  if (cleaned === '') {
                    setQuickCellModal((prev) => ({ ...prev, value: '' }));
                    return;
                  }
                  let num = Number(cleaned);
                  if (
                    isJamatCol(quickCellModal.col.id) &&
                    sheetData.religion === 'islam'
                  ) {
                    if (num > 5) return;
                  }
                  setQuickCellModal((prev) => ({
                    ...prev,
                    value: String(num),
                  }));
                } else {
                  setQuickCellModal((prev) => ({ ...prev, value: txt }));
                }
              }}
            />

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
              <TouchableOpacity
                style={[styles.modalCloseBtn, { flex: 1, marginTop: 0 }]}
                onPress={() =>
                  setQuickCellModal({
                    visible: false,
                    day: null,
                    col: null,
                    value: '',
                  })
                }
              >
                <Text style={styles.modalCloseBtnText}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalCloseBtn,
                  { flex: 1, marginTop: 0, backgroundColor: '#2E7D32' },
                ]}
                onPress={handleSaveQuickCell}
              >
                <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                  সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Add Dawati / Kormi Target Modal */}
      <Modal
        visible={addTargetModalType !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setAddTargetModalType(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {addTargetModalType === 'dawati'
                ? 'দাওয়াতি টার্গেট তালিকায় নাম যুক্ত করুন'
                : 'কর্মী টার্গেট তালিকায় নাম যুক্ত করুন'}
            </Text>

            {addTargetModalType === 'dawati' ? (
              <View style={{ gap: 10, marginTop: 8 }}>
                <Text style={styles.editModalLabel}>নাম</Text>
                <TextInput
                  style={styles.formInput}
                  placeholder="নাম লিখুন"
                  value={dawatiName}
                  onChangeText={setDawatiName}
                />

                <Text style={styles.editModalLabel}>টার্গেট তারিখ</Text>
                <TouchableOpacity
                  style={styles.datePickerTriggerFull}
                  onPress={() => openDatePickerFor('dawatiAdded', dawatiAddedDate)}
                >
                  <Ionicons name="calendar-outline" size={16} color="#1565C0" />
                  <Text style={styles.datePickerTriggerText}>
                    {dawatiAddedDate}
                  </Text>
                </TouchableOpacity>

                <Text style={styles.editModalLabel}>যোগাযোগ তারিখ</Text>
                <TouchableOpacity
                  style={styles.datePickerTriggerFull}
                  onPress={() =>
                    openDatePickerFor('dawatiContact', dawatiContactDate)
                  }
                >
                  <Ionicons name="calendar-outline" size={16} color="#1565C0" />
                  <Text style={styles.datePickerTriggerText}>
                    {dawatiContactDate}
                  </Text>
                </TouchableOpacity>

                <View style={{ flexDirection: 'row', gap: 10, marginTop: 6 }}>
                  <TouchableOpacity
                    style={[styles.modalCloseBtn, { flex: 1, marginTop: 0 }]}
                    onPress={() => setAddTargetModalType(null)}
                  >
                    <Text style={styles.modalCloseBtnText}>বাতিল</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalCloseBtn,
                      { flex: 1, marginTop: 0, backgroundColor: '#1565C0' },
                    ]}
                    onPress={() => {
                      if (handleAddDawatiTarget()) {
                        setAddTargetModalType(null);
                      }
                    }}
                  >
                    <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                      যুক্ত করুন
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : (
              <View style={{ gap: 10, marginTop: 8 }}>
                <Text style={styles.editModalLabel}>কর্মী টার্গেটের নাম</Text>
                <TextInput
                  style={styles.formInput}
                  placeholder="নাম লিখুন"
                  value={kormiName}
                  onChangeText={setKormiName}
                />

                <View style={{ flexDirection: 'row', gap: 10, marginTop: 6 }}>
                  <TouchableOpacity
                    style={[styles.modalCloseBtn, { flex: 1, marginTop: 0 }]}
                    onPress={() => setAddTargetModalType(null)}
                  >
                    <Text style={styles.modalCloseBtnText}>বাতিল</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalCloseBtn,
                      { flex: 1, marginTop: 0, backgroundColor: '#2E7D32' },
                    ]}
                    onPress={() => {
                      if (handleAddKormiTarget()) {
                        setAddTargetModalType(null);
                      }
                    }}
                  >
                    <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                      যুক্ত করুন
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            )}
          </View>
        </View>
      </Modal>

      {/* Settings Menu Modal */}
      <Modal
        visible={settingsMenuVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setSettingsMenuVisible(false)}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setSettingsMenuVisible(false)}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>সেটিংস</Text>

            <TouchableOpacity
              style={styles.menuRowBtn}
              onPress={() => {
                setSettingsMenuVisible(false);
                openReporterSettingsModal();
              }}
            >
              <Ionicons name="person-outline" size={20} color="#0F766E" />
              <Text style={styles.menuRowText}>
                রিপোর্টধারীর নাম ও পদবি সেটিংস
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.menuRowBtn}
              onPress={() => {
                setSettingsMenuVisible(false);
                setColumnSettingsModalVisible(true);
              }}
            >
              <Ionicons name="options-outline" size={20} color="#1565C0" />
              <Text style={styles.menuRowText}>
                কলাম সেটিংস (দাওয়াতি, কর্মী, যোগাযোগ, বই বিলি)
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.menuRowBtn}
              onPress={() => {
                setSettingsMenuVisible(false);
                setTargetTableSettingsVisible(true);
              }}
            >
              <Ionicons name="list-outline" size={20} color="#2E7D32" />
              <Text style={styles.menuRowText}>
                টার্গেট টেবিল সেটিংস (দাওয়াতি ও কর্মী টার্গেট)
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.menuRowBtn}
              onPress={() => {
                setSettingsMenuVisible(false);
                setReligionModalVisible(true);
              }}
            >
              <Ionicons name="sync-outline" size={20} color="#B45309" />
              <Text style={styles.menuRowText}>আপনার নির্বাচিত ধর্ম</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.modalCloseBtn}
              onPress={() => setSettingsMenuVisible(false)}
            >
              <Text style={styles.modalCloseBtnText}>বন্ধ করুন</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>

      {/* Reporter Name & Designation Modal */}
      <Modal
        visible={reporterModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setReporterModalVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>রিপোর্টধারীর নাম ও পদবি</Text>
            <Text style={styles.modalSub}>
              এখানে সংরক্ষিত নাম ও পদবি প্রতিটি মাসের পেজে দেখাবে।
            </Text>

            <View style={{ gap: 10 }}>
              <Text style={styles.editModalLabel}>রিপোর্টধারীর নাম</Text>
              <TextInput
                style={styles.formInput}
                placeholder="যেমন: ফিরোজ মাহমুদ"
                value={reporterNameInput}
                onChangeText={setReporterNameInput}
              />

              <Text style={styles.editModalLabel}>পদবি (Designation)</Text>
              <TextInput
                style={styles.formInput}
                placeholder="যেমন: সদস্য / দায়িত্বশীল"
                value={reporterDesignationInput}
                onChangeText={setReporterDesignationInput}
              />
            </View>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 14 }}>
              <TouchableOpacity
                style={[styles.modalCloseBtn, { flex: 1, marginTop: 0 }]}
                onPress={() => setReporterModalVisible(false)}
              >
                <Text style={styles.modalCloseBtnText}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalCloseBtn,
                  { flex: 1, marginTop: 0, backgroundColor: '#0F766E' },
                ]}
                onPress={() => void handleSaveReporterProfile()}
              >
                <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                  সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Religion Correction Modal */}
      <Modal
        visible={religionModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setReligionModalVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>নির্বাচন করুন</Text>
            <Text style={styles.modalSub}>
              নির্বাচিত ধর্মটি {formattedBanglaMonthYear} এবং পরবর্তী সকল মাসের
              শিটের জন্য প্রযোজ্য হবে।
            </Text>
            {RELIGION_OPTIONS.map((item) => {
              const isCurrent = sheetData.religion === item.key;
              return (
                <TouchableOpacity
                  key={item.key}
                  style={styles.religionOptionBtn}
                  onPress={() => void handleSelectReligion(item.key)}
                >
                  <Text
                    style={[
                      styles.religionOptionText,
                      isCurrent && { color: '#1B5E20', fontWeight: '700' },
                    ]}
                  >
                    {item.label}
                  </Text>
                  <Ionicons
                    name={isCurrent ? 'checkmark-circle' : 'chevron-forward'}
                    size={20}
                    color={isCurrent ? '#2E7D32' : '#555'}
                  />
                </TouchableOpacity>
              );
            })}
            <TouchableOpacity
              style={styles.modalCloseBtn}
              onPress={() => setReligionModalVisible(false)}
            >
              <Text style={styles.modalCloseBtnText}>বাতিল</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Extra Columns Settings Modal */}
      <Modal
        visible={columnSettingsModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setColumnSettingsModalVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>অতিরিক্ত কলাম সেটিংস</Text>
            <Text style={styles.modalSub}>
              সেটিংস থেকে কলাম যুক্ত করুন বা তুলে নিন:
            </Text>

            {configurableExtraColumns.map((col) => (
              <TouchableOpacity
                key={col.id}
                style={styles.toggleSettingRow}
                onPress={() => handleToggleExtraColumnFromSettings(col.id)}
              >
                <Text style={styles.religionOptionText}>{col.label}</Text>
                <View
                  style={[
                    styles.statusBadge,
                    col.isEnabled
                      ? styles.statusBadgeActive
                      : styles.statusBadgeInactive,
                  ]}
                >
                  <Ionicons
                    name={
                      col.isEnabled ? 'checkmark-circle' : 'add-circle-outline'
                    }
                    size={16}
                    color={col.isEnabled ? '#1B5E20' : '#475569'}
                  />
                  <Text
                    style={[
                      styles.statusBadgeText,
                      col.isEnabled
                        ? styles.statusBadgeTextActive
                        : styles.statusBadgeTextInactive,
                    ]}
                  >
                    {col.isEnabled ? 'যুক্ত আছে (তুলে নিন)' : 'যুক্ত করুন'}
                  </Text>
                </View>
              </TouchableOpacity>
            ))}

            <TouchableOpacity
              style={styles.modalCloseBtn}
              onPress={() => setColumnSettingsModalVisible(false)}
            >
              <Text style={styles.modalCloseBtnText}>সম্পন্ন (Done)</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Bottom Target Tables Settings Modal */}
      <Modal
        visible={targetTableSettingsVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setTargetTableSettingsVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>টার্গেট টেবিল সেটিংস</Text>
            <Text style={styles.modalSub}>
              নিচের দাওয়াতি ও কর্মী টার্গেট টেবিল যুক্ত বা তুলে নিন:
            </Text>

            <TouchableOpacity
              style={styles.toggleSettingRow}
              onPress={handleToggleDawatiTableSetting}
            >
              <Text style={styles.religionOptionText}>দাওয়াতি টার্গেট তালিকা</Text>
              <View
                style={[
                  styles.statusBadge,
                  sheetData.isDawatiListVisible
                    ? styles.statusBadgeActive
                    : styles.statusBadgeInactive,
                ]}
              >
                <Text
                  style={[
                    styles.statusBadgeText,
                    sheetData.isDawatiListVisible
                      ? styles.statusBadgeTextActive
                      : styles.statusBadgeTextInactive,
                  ]}
                >
                  {sheetData.isDawatiListVisible
                    ? 'যুক্ত আছে (তুলে নিন)'
                    : 'যুক্ত করুন'}
                </Text>
              </View>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.toggleSettingRow}
              onPress={handleToggleKormiTableSetting}
            >
              <Text style={styles.religionOptionText}>কর্মী টার্গেট তালিকা</Text>
              <View
                style={[
                  styles.statusBadge,
                  sheetData.isKormiListVisible
                    ? styles.statusBadgeActive
                    : styles.statusBadgeInactive,
                ]}
              >
                <Text
                  style={[
                    styles.statusBadgeText,
                    sheetData.isKormiListVisible
                      ? styles.statusBadgeTextActive
                      : styles.statusBadgeTextInactive,
                  ]}
                >
                  {sheetData.isKormiListVisible
                    ? 'যুক্ত আছে (তুলে নিন)'
                    : 'যুক্ত করুন'}
                </Text>
              </View>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.modalCloseBtn}
              onPress={() => setTargetTableSettingsVisible(false)}
            >
              <Text style={styles.modalCloseBtnText}>সম্পন্ন (Done)</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Date Picker Modal */}
      <Modal
        visible={datePickerTarget !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDatePickerTarget(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>তারিখ নির্বাচন করুন</Text>
            <Text style={styles.modalSub}>
              নির্বাচিত তারিখ:{' '}
              {`${pickerYear}-${String(pickerMonth).padStart(2, '0')}-${String(
                Math.min(pickerDay, daysInPickerMonth)
              ).padStart(2, '0')}`}
            </Text>

            <View style={styles.pickerColumns}>
              <View style={styles.pickerCol}>
                <Text style={styles.pickerColLabel}>বছর</Text>
                <ScrollView style={styles.pickerScroll}>
                  {[2025, 2026, 2027, 2028].map((y) => (
                    <TouchableOpacity
                      key={y}
                      style={[
                        styles.pickerOption,
                        pickerYear === y && styles.pickerOptionSelected,
                      ]}
                      onPress={() => setPickerYear(y)}
                    >
                      <Text
                        style={[
                          styles.pickerOptionText,
                          pickerYear === y && styles.pickerOptionTextSelected,
                        ]}
                      >
                        {y}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </View>

              <View style={styles.pickerCol}>
                <Text style={styles.pickerColLabel}>মাস</Text>
                <ScrollView style={styles.pickerScroll}>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <TouchableOpacity
                      key={m}
                      style={[
                        styles.pickerOption,
                        pickerMonth === m && styles.pickerOptionSelected,
                      ]}
                      onPress={() => setPickerMonth(m)}
                    >
                      <Text
                        style={[
                          styles.pickerOptionText,
                          pickerMonth === m && styles.pickerOptionTextSelected,
                        ]}
                      >
                        {String(m).padStart(2, '0')}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </View>

              <View style={styles.pickerCol}>
                <Text style={styles.pickerColLabel}>দিন</Text>
                <ScrollView style={styles.pickerScroll}>
                  {Array.from({ length: daysInPickerMonth }, (_, i) => i + 1).map(
                    (d) => (
                      <TouchableOpacity
                        key={d}
                        style={[
                          styles.pickerOption,
                          pickerDay === d && styles.pickerOptionSelected,
                        ]}
                        onPress={() => setPickerDay(d)}
                      >
                        <Text
                          style={[
                            styles.pickerOptionText,
                            pickerDay === d && styles.pickerOptionTextSelected,
                          ]}
                        >
                          {String(d).padStart(2, '0')}
                        </Text>
                      </TouchableOpacity>
                    )
                  )}
                </ScrollView>
              </View>
            </View>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
              <TouchableOpacity
                style={[styles.modalCloseBtn, { flex: 1 }]}
                onPress={() => setDatePickerTarget(null)}
              >
                <Text style={styles.modalCloseBtnText}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalCloseBtn,
                  { flex: 1, backgroundColor: '#1565C0' },
                ]}
                onPress={confirmPickedDate}
              >
                <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                  তারিখ সেট করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Multiple Social Work Selection Modal */}
      <Modal
        visible={socialDropdownModal.visible}
        transparent
        animationType="slide"
        onRequestClose={() =>
          setSocialDropdownModal({ visible: false, day: null })
        }
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <Text style={styles.modalTitle}>
              সামাজিক কাজ নির্বাচন করুন (তারিখ: {socialDropdownModal.day})
            </Text>
            <Text style={styles.modalSub}>
              একাধিক কাজ সিলেক্ট করতে পারবেন:
            </Text>

            <ScrollView style={{ maxHeight: 360 }}>
              {UPDATED_SOCIAL_WORK_OPTIONS.map((work) => {
                const selectedItem = selectedSocialMap[work];
                const isSelected = Boolean(selectedItem);
                const needsCount = hasCountPrompt(work);
                const needsCustom = isOtherOption(work);

                return (
                  <View key={work} style={styles.socialOptionBlock}>
                    <TouchableOpacity
                      style={styles.socialOptionRow}
                      onPress={() => toggleSocialWorkOption(work)}
                    >
                      <Ionicons
                        name={isSelected ? 'checkbox' : 'square-outline'}
                        size={21}
                        color={isSelected ? '#2E7D32' : '#64748B'}
                      />
                      <Text style={styles.socialOptionText}>{work}</Text>
                    </TouchableOpacity>

                    {isSelected && needsCount && (
                      <View style={styles.socialSubInputRow}>
                        <Text style={styles.socialSubInputLabel}>
                          সংখ্যা লিখুন:
                        </Text>
                        <TextInput
                          style={styles.socialSubInput}
                          keyboardType="numeric"
                          placeholder="যেমন: ২"
                          value={selectedItem.count || ''}
                          onChangeText={(txt) =>
                            updateSocialWorkExtraField(work, 'count', txt)
                          }
                        />
                      </View>
                    )}

                    {isSelected && needsCustom && (
                      <View style={styles.socialSubInputRow}>
                        <TextInput
                          style={[styles.socialSubInput, { flex: 1 }]}
                          placeholder="অন্যান্য কাজের বিবরণ লিখুন..."
                          value={selectedItem.customText || ''}
                          onChangeText={(txt) =>
                            updateSocialWorkExtraField(work, 'customText', txt)
                          }
                        />
                      </View>
                    )}
                  </View>
                );
              })}
            </ScrollView>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 12 }}>
              <TouchableOpacity
                style={[styles.modalCloseBtn, { flex: 1, marginTop: 0 }]}
                onPress={() =>
                  setSocialDropdownModal({ visible: false, day: null })
                }
              >
                <Text style={styles.modalCloseBtnText}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalCloseBtn,
                  { flex: 1.3, backgroundColor: '#2E7D32', marginTop: 0 },
                ]}
                onPress={handleSaveMultipleSocialWorks}
              >
                <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                  সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Full Row Edit Modal */}
      <Modal
        visible={editingDay !== null}
        transparent
        animationType="slide"
        onRequestClose={() => setEditingDay(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { maxHeight: '85%' }]}>
            <Text style={styles.modalTitle}>
              তারিখ {editingDay} — এডিট করুন
            </Text>
            <ScrollView style={{ marginVertical: 8 }}>
              {activeColumns.map((col) => {
                if (col.type === 'date' || isReportCol(col.id)) {
                  return null;
                }
                const val = editDraftValues[col.id];

                if (col.type === 'checkbox') {
                  const checked = val === true;
                  return (
                    <TouchableOpacity
                      key={col.id}
                      style={styles.editModalRow}
                      onPress={() =>
                        setEditDraftValues((prev) => ({
                          ...prev,
                          [col.id]: !checked,
                        }))
                      }
                    >
                      <Text style={styles.editModalLabel}>{col.label}</Text>
                      <Ionicons
                        name={checked ? 'checkbox' : 'square-outline'}
                        size={22}
                        color="#2E7D32"
                      />
                    </TouchableOpacity>
                  );
                }

                if (col.type === 'social_dropdown') {
                  const hasSocial =
                    val === true ||
                    (typeof editDraftSocialType === 'string' &&
                      editDraftSocialType.trim().length > 0);
                  return (
                    <View key={col.id} style={styles.editModalField}>
                      <TouchableOpacity
                        style={styles.editModalRow}
                        onPress={() => {
                          if (hasSocial) {
                            setEditDraftValues((prev) => ({
                              ...prev,
                              [col.id]: false,
                            }));
                            setEditDraftSocialType(undefined);
                          } else {
                            setEditDraftValues((prev) => ({
                              ...prev,
                              [col.id]: true,
                            }));
                            setEditDraftSocialType(
                              editDraftSocialType ||
                                UPDATED_SOCIAL_WORK_OPTIONS[0]
                            );
                          }
                        }}
                      >
                        <Text style={styles.editModalLabel}>{col.label}</Text>
                        <Ionicons
                          name={hasSocial ? 'checkbox' : 'square-outline'}
                          size={22}
                          color="#2E7D32"
                        />
                      </TouchableOpacity>
                      {hasSocial && (
                        <TextInput
                          style={styles.formInput}
                          placeholder="সামাজিক কাজের বিবরণ"
                          value={editDraftSocialType || ''}
                          onChangeText={(txt) => {
                            setEditDraftSocialType(txt);
                            setEditDraftValues((prev) => ({
                              ...prev,
                              [col.id]: txt.trim().length > 0,
                            }));
                          }}
                        />
                      )}
                    </View>
                  );
                }

                const isJamat =
                  isJamatCol(col.id) && sheetData.religion === 'islam';
                return (
                  <View key={col.id} style={styles.editModalField}>
                    <Text style={styles.editModalLabel}>{col.label}</Text>
                    <TextInput
                      style={styles.formInput}
                      keyboardType={col.type === 'number' ? 'numeric' : 'default'}
                      value={
                        val !== null && val !== undefined ? String(val) : ''
                      }
                      onChangeText={(txt) => {
                        if (col.type === 'number') {
                          const cleaned = txt.replace(/[^0-9]/g, '');
                          if (cleaned === '') {
                            setEditDraftValues((prev) => ({
                              ...prev,
                              [col.id]: null,
                            }));
                            return;
                          }
                          let num = Number(cleaned);
                          if (isJamat && num > 5) return;
                          setEditDraftValues((prev) => ({
                            ...prev,
                            [col.id]: num,
                          }));
                        } else {
                          setEditDraftValues((prev) => ({
                            ...prev,
                            [col.id]: txt,
                          }));
                        }
                      }}
                    />
                  </View>
                );
              })}
            </ScrollView>

            <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
              <TouchableOpacity
                style={[styles.modalCloseBtn, { flex: 1 }]}
                onPress={() => setEditingDay(null)}
              >
                <Text style={styles.modalCloseBtnText}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalCloseBtn,
                  { flex: 1, backgroundColor: '#2E7D32' },
                ]}
                onPress={handleSaveEditRow}
              >
                <Text style={[styles.modalCloseBtnText, { color: '#FFF' }]}>
                  সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeScreen: {
    flex: 1,
    backgroundColor: '#F5F7FA',
    paddingTop: Platform.OS === 'android' ? 28 : 0,
  },
  emptyTopBackBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E0E0E0',
    gap: 10,
  },
  emptyTopBarTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#1E293B',
  },
  container: {
    flex: 1,
    backgroundColor: '#F5F7FA',
    paddingTop: Platform.OS === 'android' ? 28 : 0,
  },
  centerContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
    backgroundColor: '#F5F7FA',
  },
  loadingText: { fontSize: 16, color: '#555' },
  emptyTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#1B5E20',
    marginTop: 14,
  },
  emptySubtitle: {
    fontSize: 14,
    color: '#666',
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 20,
    lineHeight: 20,
  },
  primaryAddButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2E7D32',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 10,
    gap: 8,
  },
  primaryAddButtonText: { color: '#FFF', fontSize: 16, fontWeight: '600' },

  headerBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#FFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E0E0E0',
    gap: 8,
  },
  backBtn: {
    padding: 5,
    borderRadius: 6,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  headerMonthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  headerArrowBtn: {
    padding: 4,
    backgroundColor: '#F1F5F9',
    borderRadius: 5,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  headerTitle: { fontSize: 15, fontWeight: '700', color: '#1A1A1A' },
  reporterHeaderText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#0F766E',
    marginTop: 2,
  },
  headerSub: {
    fontSize: 11.5,
    color: '#2E7D32',
    fontWeight: '600',
    marginTop: 2,
  },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  sharePdfBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1565C0',
    paddingHorizontal: 9,
    paddingVertical: 7,
    borderRadius: 6,
    gap: 4,
  },
  sharePdfBtnText: { color: '#FFF', fontSize: 12, fontWeight: '600' },
  threeDotBtn: {
    padding: 7,
    backgroundColor: '#F1F5F9',
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },

  mainScroll: { flex: 1 },
  tableWrapper: {
    margin: 10,
    backgroundColor: '#FFF',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CFD8DC',
  },
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: '#263238',
  },
  cellHeader: {
    paddingVertical: 10,
    paddingHorizontal: 5,
    borderRightWidth: 1,
    borderRightColor: '#37474F',
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerCellText: {
    color: '#FFF',
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#ECEFF1',
    backgroundColor: '#FFF',
  },
  tableRowAlt: {
    backgroundColor: '#FAFAFA',
  },
  cell: {
    minHeight: 42,
    paddingHorizontal: 5,
    paddingVertical: 4,
    borderRightWidth: 1,
    borderRightColor: '#ECEFF1',
    justifyContent: 'center',
    alignItems: 'center',
  },

  dateText: { fontSize: 13, fontWeight: '700', color: '#37474F' },
  checkboxBox: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 4,
    backgroundColor: '#F1F3F4',
  },
  checkboxBoxChecked: {
    backgroundColor: '#2E7D32',
  },
  falseText: { fontSize: 11, color: '#9E9E9E', fontWeight: '600' },

  socialSelectedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E8F5E9',
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: 5,
    gap: 4,
    maxWidth: '100%',
  },
  socialSelectedText: {
    fontSize: 11.5,
    color: '#1B5E20',
    fontWeight: '600',
    flexShrink: 1,
  },

  tapInputBox: {
    width: '100%',
    minHeight: 28,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 4,
  },
  tapInputText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#0F172A',
  },
  tapInputPlaceholder: {
    fontSize: 11.5,
    color: '#94A3B8',
  },
  tapCommentBox: {
    width: '100%',
    minHeight: 28,
    justifyContent: 'center',
    backgroundColor: '#F8FAFC',
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  tapCommentText: {
    fontSize: 12,
    color: '#1E293B',
  },

  rowEditBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#E3F2FD',
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 5,
  },
  rowEditBtnText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#1565C0',
  },

  tableFooterRow: {
    flexDirection: 'row',
    backgroundColor: '#E8F5E9',
    borderTopWidth: 2,
    borderTopColor: '#2E7D32',
  },
  cellFooter: {
    paddingVertical: 10,
    paddingHorizontal: 5,
    borderRightWidth: 1,
    borderRightColor: '#C8E6C9',
    justifyContent: 'center',
    alignItems: 'center',
  },
  footerCellText: {
    fontSize: 13,
    fontWeight: '800',
    color: '#1B5E20',
  },

  fitTableSection: {
    marginHorizontal: 10,
    marginTop: 14,
  },
  fitTableTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  fitTableHeading: {
    fontSize: 14.5,
    fontWeight: '700',
    color: '#1E293B',
  },
  inlinePlusBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1565C0',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    gap: 4,
  },
  inlinePlusBtnText: {
    color: '#FFF',
    fontSize: 12,
    fontWeight: '600',
  },
  fitBorderedTable: {
    width: '100%',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#FFFFFF',
  },
  subTableHeader: {
    flexDirection: 'row',
    backgroundColor: '#334155',
    alignItems: 'center',
  },
  subTh: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#FFFFFF',
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRightWidth: 1,
    borderRightColor: '#475569',
    textAlign: 'center',
  },
  subTableRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#CBD5E1',
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
  },
  subTd: {
    fontSize: 12,
    color: '#1E293B',
    paddingVertical: 8,
    paddingHorizontal: 5,
    borderRightWidth: 1,
    borderRightColor: '#CBD5E1',
  },
  subTdCenter: {
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 4,
  },

  dawatiSerialW: { width: 46 },
  dawatiNameW: { flex: 1, minWidth: 80 },
  dawatiDateW: { width: 76 },
  kormiSerialW: { width: 56 },
  kormiNameW: { flex: 1, minWidth: 110 },
  targetDeleteW: { width: 62 },

  targetDeleteActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    backgroundColor: '#FEF2F2',
    paddingHorizontal: 6,
    paddingVertical: 5,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: '#FCA5A5',
  },
  targetDeleteActionText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#DC2626',
  },
  fitEmptyHint: {
    fontSize: 12,
    color: '#64748B',
    textAlign: 'center',
    paddingVertical: 12,
  },

  formInput: {
    borderWidth: 1,
    borderColor: '#CFD8DC',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    backgroundColor: '#FAFAFA',
    color: '#1A1A1A',
  },
  datePickerTriggerText: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#1E3A8A',
  },
  datePickerTriggerFull: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    backgroundColor: '#EFF6FF',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },

  socialOptionBlock: {
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    paddingVertical: 8,
    paddingHorizontal: 6,
  },
  socialOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  socialOptionText: {
    fontSize: 14,
    color: '#1E293B',
    fontWeight: '500',
    flex: 1,
  },
  socialSubInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
    marginLeft: 31,
  },
  socialSubInputLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    color: '#475569',
  },
  socialSubInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    fontSize: 13,
    minWidth: 90,
    backgroundColor: '#F8FAFC',
    color: '#0F172A',
  },

  menuRowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  menuRowText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#1E293B',
    flex: 1,
  },

  toggleSettingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
    gap: 8,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
  },
  statusBadgeActive: {
    backgroundColor: '#E8F5E9',
  },
  statusBadgeInactive: {
    backgroundColor: '#F1F5F9',
  },
  statusBadgeText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  statusBadgeTextActive: {
    color: '#1B5E20',
  },
  statusBadgeTextInactive: {
    color: '#334155',
  },

  pickerColumns: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  pickerCol: {
    flex: 1,
  },
  pickerColLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#334155',
    textAlign: 'center',
    marginBottom: 4,
  },
  pickerScroll: {
    maxHeight: 160,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 6,
    backgroundColor: '#F8FAFC',
  },
  pickerOption: {
    paddingVertical: 8,
    alignItems: 'center',
  },
  pickerOptionSelected: {
    backgroundColor: '#1565C0',
  },
  pickerOptionText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#1E293B',
  },
  pickerOptionTextSelected: {
    color: '#FFFFFF',
  },

  editModalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  editModalField: {
    marginVertical: 6,
    gap: 5,
  },
  editModalLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: '#334155',
  },

  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: '#FFF',
    borderRadius: 12,
    padding: 18,
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#1A1A1A',
    marginBottom: 6,
  },
  modalSub: { fontSize: 13, color: '#666', marginBottom: 12 },
  religionOptionBtn: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#F0F0F0',
  },
  religionOptionText: { fontSize: 15, color: '#212121', fontWeight: '500' },
  modalCloseBtn: {
    marginTop: 12,
    backgroundColor: '#ECEFF1',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center',
  },
  modalCloseBtnText: { fontSize: 14, fontWeight: '600', color: '#37474F' },
});
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useRouter } from 'expo-router';
import { onAuthStateChanged, User } from 'firebase/auth';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  DeviceEventEmitter,
  InteractionManager,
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
  AppLanguage,
  LANGUAGE_CHANGED_EVENT,
  LANGUAGE_STORAGE_KEY,
} from './dashboard';

type ModuleCategoryKey =
  | 'all'
  | 'income'
  | 'budget'
  | 'shop-debt'
  | 'savings'
  | 'welfare'
  | 'vehicle'
  | 'social-religious';

interface ReportEntryItem {
  id: string;
  moduleKey: Exclude<ModuleCategoryKey, 'all'>;
  moduleLabelBn: string;
  moduleLabelEn: string;
  titleBn: string;
  titleEn: string;
  amount: number | null;
  year: number | null;
  month: number | null;
  day: number | null;
  dateLabel: string;
}

interface DropdownOption {
  value: string;
  labelBn: string;
  labelEn: string;
}

interface PrintModule {
  printToFileAsync: (options: {
    html: string;
    base64?: boolean;
  }) => Promise<{ uri: string }>;
  printAsync?: (options: { html: string }) => Promise<void>;
}

interface SharingModule {
  isAvailableAsync: () => Promise<boolean>;
  shareAsync: (
    uri: string,
    options?: {
      mimeType?: string;
      dialogTitle?: string;
      UTI?: string;
    }
  ) => Promise<void>;
}

let ExpoPrint: PrintModule | null = null;
let ExpoSharing: SharingModule | null = null;

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ExpoPrint = require('expo-print') as PrintModule;
} catch {
  ExpoPrint = null;
}

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ExpoSharing = require('expo-sharing') as SharingModule;
} catch {
  ExpoSharing = null;
}

const PAGE_SIZE = 50;

const MONTH_NAMES_BN = [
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

const MONTH_NAMES_EN = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function safeParseJson(raw: string | null): unknown {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function escapeHtml(text: unknown): string {
  const safe = String(text ?? '');
  return safe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatMoney(amount: unknown, lang: AppLanguage): string {
  const num = typeof amount === 'number' && Number.isFinite(amount) ? amount : 0;
  const rounded = Math.round(num * 100) / 100;
  try {
    const formatted = rounded.toLocaleString(
      lang === 'bn' ? 'bn-BD' : 'en-US',
      { maximumFractionDigits: 2 }
    );
    return `৳ ${formatted}`;
  } catch {
    return `৳ ${rounded}`;
  }
}

function parseNumberValue(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[,৳$]/g, '').trim();
    if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

function extractAmountFromObject(obj: Record<string, unknown>): number | null {
  const keys = [
    'amount',
    'total',
    'totalAmount',
    'budgetAmount',
    'allocated',
    'spent',
    'expense',
    'cost',
    'fuelCost',
    'maintenanceCost',
    'due',
    'dueAmount',
    'balance',
    'installmentAmount',
    'monthlyAmount',
    'deposited',
    'loanAmount',
    'returnedAmount',
    'incomeAmount',
    'salary',
    'value',
  ];
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      const parsed = parseNumberValue(obj[k]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function isReasonableYear(y: number): boolean {
  const maxYear = new Date().getFullYear() + 1;
  return Number.isFinite(y) && y >= 2020 && y <= maxYear;
}

function parseMonthValue(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 1 && val <= 12) {
    return Math.floor(val);
  }
  if (typeof val === 'string') {
    const cleaned = val.trim().toLowerCase();
    const num = Number(cleaned);
    if (Number.isInteger(num) && num >= 1 && num <= 12) return num;

    const ymMatch = cleaned.match(/^20\d{2}[-_](0?[1-9]|1[0-2])$/);
    if (ymMatch) return Number(ymMatch[1]);

    const enMonths = [
      'jan',
      'feb',
      'mar',
      'apr',
      'may',
      'jun',
      'jul',
      'aug',
      'sep',
      'oct',
      'nov',
      'dec',
    ];
    const idx = enMonths.findIndex((m) => cleaned.startsWith(m));
    if (idx >= 0) return idx + 1;
  }
  return null;
}

function parseDateParts(
  obj: Record<string, unknown>,
  fallbackKey?: string
): {
  year: number | null;
  month: number | null;
  day: number | null;
  label: string;
} {
  const now = new Date();
  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;

  const explicitYear = parseNumberValue(obj.year);
  if (explicitYear !== null && isReasonableYear(explicitYear)) {
    year = Math.floor(explicitYear);
  }

  const explicitMonth = parseMonthValue(obj.month);
  if (explicitMonth !== null) {
    month = explicitMonth;
  }

  const explicitDay = parseNumberValue(obj.day);
  if (explicitDay !== null && explicitDay >= 1 && explicitDay <= 31) {
    day = Math.floor(explicitDay);
  }

  const dateCandidates = [
    obj.date,
    obj.entryDate,
    obj.transactionDate,
    obj.createdAt,
    obj.updatedAt,
    obj.monthKey,
    obj.period,
  ];

  for (const input of dateCandidates) {
    if (typeof input === 'string' && input.trim()) {
      const str = input.trim();
      const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      const ymMatch = str.match(/^(\d{4})[-/](\d{1,2})$/);
      const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);

      if (ymdMatch) {
        const y = Number(ymdMatch[1]);
        if (!year && isReasonableYear(y)) year = y;
        if (!month) month = Number(ymdMatch[2]);
        if (!day) day = Number(ymdMatch[3]);
        break;
      }
      if (ymMatch) {
        const y = Number(ymMatch[1]);
        if (!year && isReasonableYear(y)) year = y;
        if (!month) month = Number(ymMatch[2]);
        break;
      }
      if (dmyMatch) {
        if (!day) day = Number(dmyMatch[1]);
        if (!month) month = Number(dmyMatch[2]);
        const y = Number(dmyMatch[3]);
        if (!year && isReasonableYear(y)) year = y;
        break;
      }

      const parsed = Date.parse(str);
      if (!Number.isNaN(parsed)) {
        const d = new Date(parsed);
        const y = d.getFullYear();
        if (!year && isReasonableYear(y)) year = y;
        if (!month) month = d.getMonth() + 1;
        if (!day) day = d.getDate();
        break;
      }
    }
  }

  if ((!year || !month) && fallbackKey) {
    const yrMatch = fallbackKey.match(/(20\d{2})/);
    if (!year && yrMatch) {
      const y = Number(yrMatch[1]);
      if (isReasonableYear(y)) year = y;
    }
    const moMatch = fallbackKey.match(/[-_](0?[1-9]|1[0-2])(?:[-_]|$)/);
    if (!month && moMatch) {
      month = Number(moMatch[1]);
    }
  }

  if (month && (month < 1 || month > 12)) month = null;
  if (day && (day < 1 || day > 31)) day = null;

  const resolvedYear = year ?? now.getFullYear();

  if (month && day) {
    return {
      year: resolvedYear,
      month,
      day,
      label: `${resolvedYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    };
  }
  if (month) {
    return {
      year: resolvedYear,
      month,
      day: null,
      label: `${resolvedYear}-${String(month).padStart(2, '0')}`,
    };
  }
  return {
    year: resolvedYear,
    month: null,
    day: null,
    label: `${resolvedYear}`,
  };
}

function resolveCleanTitle(
  obj: Record<string, unknown>,
  fallbackBn: string,
  fallbackEn: string
): { titleBn: string; titleEn: string } {
  const candidates = [
    obj.title,
    obj.name,
    obj.shopName,
    obj.planName,
    obj.category,
    obj.source,
    obj.purpose,
    obj.vehicleName,
    obj.remarks,
    obj.note,
    obj.description,
    obj.label,
  ];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (
        trimmed &&
        !/^[\w\s-]*#\d+$/i.test(trimmed) &&
        !/^\d+$/.test(trimmed)
      ) {
        return { titleBn: trimmed, titleEn: trimmed };
      }
    }
  }
  return { titleBn: fallbackBn, titleEn: fallbackEn };
}

function detectModuleFromKey(key: string): {
  moduleKey: Exclude<ModuleCategoryKey, 'all'>;
  labelBn: string;
  labelEn: string;
} | null {
  if (typeof key !== 'string') return null;
  if (key.startsWith('@income_')) {
    return {
      moduleKey: 'income',
      labelBn: 'আয় ও বেতন',
      labelEn: 'Income & Salary',
    };
  }
  if (key.startsWith('@mybudget_budget_')) {
    return {
      moduleKey: 'budget',
      labelBn: 'বাজেট',
      labelEn: 'Budget',
    };
  }
  if (
    key.startsWith('@mybudget_debt_') ||
    key.startsWith('@mybudget_shop_debt_') ||
    key.startsWith('@mybudget_shop_')
  ) {
    return {
      moduleKey: 'shop-debt',
      labelBn: 'দোকানের ধার',
      labelEn: 'Shop Debt',
    };
  }
  if (key.startsWith('@mybudget_savings')) {
    return {
      moduleKey: 'savings',
      labelBn: 'সঞ্চয় ও পলিসি',
      labelEn: 'Savings',
    };
  }
  if (key.startsWith('@mybudget_welfare') || key.startsWith('@welfare_')) {
    return {
      moduleKey: 'welfare',
      labelBn: 'কল্যাণ তহবিল',
      labelEn: 'Welfare Fund',
    };
  }
  if (key.startsWith('@vehicle')) {
    return {
      moduleKey: 'vehicle',
      labelBn: 'যানবাহন খরচ',
      labelEn: 'Vehicle Expense',
    };
  }
  if (key.startsWith('@MyBudgetApp_SocialReligious_')) {
    return {
      moduleKey: 'social-religious',
      labelBn: 'সামাজিক ও ধর্মীয় কার্যক্রম',
      labelEn: 'Social & Religious Activity',
    };
  }
  return null;
}

export default function ReportsScreen() {
  const router = useRouter();
  const [lang, setLang] = useState<AppLanguage>('bn');
  const [authUser, setAuthUser] = useState<User | null>(auth.currentUser);
  const [loading, setLoading] = useState<boolean>(true);
  const [exportingPdf, setExportingPdf] = useState<boolean>(false);
  const [lastPdfUri, setLastPdfUri] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_SIZE);
  const [overflowMenuVisible, setOverflowMenuVisible] = useState<boolean>(false);

  const [activeDropdown, setActiveDropdown] = useState<
    'year' | 'month' | 'day' | 'module' | null
  >(null);

  const currentYear = new Date().getFullYear();
  const [selectedYear, setSelectedYear] = useState<number | 'all'>('all');
  const [selectedMonth, setSelectedMonth] = useState<number | 'all'>('all');
  const [selectedDay, setSelectedDay] = useState<number | 'all'>('all');
  const [selectedModule, setSelectedModule] = useState<ModuleCategoryKey>('all');

  const [allEntries, setAllEntries] = useState<ReportEntryItem[]>([]);
  const isLoadingRef = useRef<boolean>(false);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      LANGUAGE_CHANGED_EVENT,
      (nextLang: AppLanguage) => {
        if (nextLang === 'en' || nextLang === 'bn') {
          setLang(nextLang);
        }
      }
    );
    return () => sub.remove();
  }, []);

  const loadAllRecords = useCallback(async () => {
    if (isLoadingRef.current) return;
    isLoadingRef.current = true;
    setLoading(true);
    try {
      const savedLang = await AsyncStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (savedLang === 'en' || savedLang === 'bn') {
        setLang(savedLang);
      }

      const allKeys = await AsyncStorage.getAllKeys();
      const targetKeys = Array.isArray(allKeys)
        ? allKeys.filter((k) => Boolean(detectModuleFromKey(k)))
        : [];
      const pairs = targetKeys.length
        ? await AsyncStorage.multiGet(targetKeys)
        : [];

      const extracted: ReportEntryItem[] = [];

      const pushObjectItem = (
        key: string,
        idSuffix: string,
        mod: {
          moduleKey: Exclude<ModuleCategoryKey, 'all'>;
          labelBn: string;
          labelEn: string;
        },
        rawObj: unknown,
        extraDateHint?: string
      ) => {
        if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
          return;
        }
        try {
          const obj = rawObj as Record<string, unknown>;
          const mergedObj =
            extraDateHint && !obj.date && !obj.monthKey
              ? { ...obj, monthKey: extraDateHint }
              : obj;
          const dateInfo = parseDateParts(mergedObj, key);
          const amt = extractAmountFromObject(mergedObj);
          if (amt === null) return;

          const cleanTitle = resolveCleanTitle(
            mergedObj,
            mod.labelBn,
            mod.labelEn
          );
          extracted.push({
            id: `${key}-${idSuffix}`,
            moduleKey: mod.moduleKey,
            moduleLabelBn: mod.labelBn,
            moduleLabelEn: mod.labelEn,
            titleBn: cleanTitle.titleBn,
            titleEn: cleanTitle.titleEn,
            amount: amt,
            year: dateInfo.year,
            month: dateInfo.month,
            day: dateInfo.day,
            dateLabel: dateInfo.label,
          });
        } catch {
          // ভাঙা বা অপ্রত্যাশিত রেকর্ড নিরাপদে এড়িয়ে যান
        }
      };

      for (const pair of pairs) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [key, raw] = pair;
        const mod = detectModuleFromKey(key);
        if (!mod || !raw) continue;

        const parsed = safeParseJson(raw);

        if (Array.isArray(parsed)) {
          parsed.forEach((item, idx) => {
            pushObjectItem(key, `arr-${idx}`, mod, item);
          });
        } else if (parsed && typeof parsed === 'object') {
          const entriesObj = Object.entries(parsed as Record<string, unknown>);
          entriesObj.forEach(([subKey, subVal], idx) => {
            if (Array.isArray(subVal)) {
              subVal.forEach((subItem, subIdx) => {
                pushObjectItem(
                  `${key}_${subKey}`,
                  `subarr-${idx}-${subIdx}`,
                  mod,
                  subItem,
                  subKey
                );
              });
            } else if (subVal && typeof subVal === 'object') {
              pushObjectItem(
                `${key}_${subKey}`,
                `subobj-${idx}`,
                mod,
                subVal,
                subKey
              );
            }
          });
        }
      }

      extracted.sort((a, b) =>
        String(b.dateLabel ?? '').localeCompare(String(a.dateLabel ?? ''))
      );
      setAllEntries(extracted);
    } catch {
      setAllEntries([]);
    } finally {
      isLoadingRef.current = false;
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      const task = InteractionManager.runAfterInteractions(() => {
        if (active) {
          void loadAllRecords();
        }
      });
      return () => {
        active = false;
        task.cancel();
      };
    }, [loadAllRecords])
  );

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [selectedYear, selectedMonth, selectedDay, selectedModule]);

  const yearOptions = useMemo<DropdownOption[]>(() => {
    const years = new Set<number>([currentYear - 1, currentYear]);
    for (const item of allEntries) {
      if (item.year && isReasonableYear(item.year)) {
        years.add(item.year);
      }
    }
    const sorted = Array.from(years).sort((a, b) => b - a);
    return [
      { value: 'all', labelBn: 'সব বছর', labelEn: 'All Years' },
      ...sorted.map((y) => ({
        value: String(y),
        labelBn: `${y}`,
        labelEn: `${y}`,
      })),
    ];
  }, [allEntries, currentYear]);

  const monthOptions = useMemo<DropdownOption[]>(() => {
    return [
      { value: 'all', labelBn: 'সব মাস', labelEn: 'All Months' },
      ...MONTH_NAMES_BN.map((bn, idx) => ({
        value: String(idx + 1),
        labelBn: bn,
        labelEn: MONTH_NAMES_EN[idx],
      })),
    ];
  }, []);

  const dayOptions = useMemo<DropdownOption[]>(() => {
    const days = Array.from({ length: 31 }, (_, i) => i + 1);
    return [
      { value: 'all', labelBn: 'সব তারিখ', labelEn: 'All Dates' },
      ...days.map((d) => ({
        value: String(d),
        labelBn: `${d} তারিখ`,
        labelEn: `Day ${d}`,
      })),
    ];
  }, []);

  const moduleOptions = useMemo<DropdownOption[]>(() => {
    return [
      { value: 'all', labelBn: 'সব খাত', labelEn: 'All Categories' },
      { value: 'income', labelBn: 'আয় ও বেতন', labelEn: 'Income & Salary' },
      { value: 'budget', labelBn: 'বাজেট', labelEn: 'Budget' },
      { value: 'shop-debt', labelBn: 'দোকানের ধার', labelEn: 'Shop Debt' },
      { value: 'savings', labelBn: 'সঞ্চয় ও পলিসি', labelEn: 'Savings' },
      { value: 'welfare', labelBn: 'কল্যাণ তহবিল', labelEn: 'Welfare Fund' },
      { value: 'vehicle', labelBn: 'যানবাহন খরচ', labelEn: 'Vehicle Expense' },
      {
        value: 'social-religious',
        labelBn: 'সামাজিক ও ধর্মীয়',
        labelEn: 'Social & Religious',
      },
    ];
  }, []);

  const selectedYearLabel = useMemo(() => {
    if (selectedYear === 'all') {
      return lang === 'bn' ? 'সব বছর' : 'All Years';
    }
    return `${selectedYear}`;
  }, [selectedYear, lang]);

  const selectedMonthLabel = useMemo(() => {
    if (selectedMonth === 'all') {
      return lang === 'bn' ? 'সব মাস' : 'All Months';
    }
    return lang === 'bn'
      ? MONTH_NAMES_BN[selectedMonth - 1] || 'সব মাস'
      : MONTH_NAMES_EN[selectedMonth - 1] || 'All Months';
  }, [selectedMonth, lang]);

  const selectedDayLabel = useMemo(() => {
    if (selectedDay === 'all') {
      return lang === 'bn' ? 'সব তারিখ' : 'All Dates';
    }
    return lang === 'bn' ? `${selectedDay} তারিখ` : `Day ${selectedDay}`;
  }, [selectedDay, lang]);

  const selectedModuleLabel = useMemo(() => {
    const found = moduleOptions.find((m) => m.value === selectedModule);
    if (!found) return lang === 'bn' ? 'সব খাত' : 'All Categories';
    return lang === 'bn' ? found.labelBn : found.labelEn;
  }, [selectedModule, moduleOptions, lang]);

  const handleSelectDropdownValue = (val: string) => {
    if (activeDropdown === 'year') {
      setSelectedYear(val === 'all' ? 'all' : Number(val));
    } else if (activeDropdown === 'month') {
      setSelectedMonth(val === 'all' ? 'all' : Number(val));
    } else if (activeDropdown === 'day') {
      setSelectedDay(val === 'all' ? 'all' : Number(val));
    } else if (activeDropdown === 'module') {
      setSelectedModule(val as ModuleCategoryKey);
    }
    setActiveDropdown(null);
  };

  const filteredEntries = useMemo(() => {
    return allEntries.filter((item) => {
      if (selectedModule !== 'all' && item.moduleKey !== selectedModule) {
        return false;
      }
      if (selectedYear !== 'all' && item.year !== selectedYear) {
        return false;
      }
      if (selectedMonth !== 'all' && item.month !== selectedMonth) {
        return false;
      }
      if (selectedDay !== 'all' && item.day !== selectedDay) {
        return false;
      }
      return true;
    });
  }, [
    allEntries,
    selectedModule,
    selectedYear,
    selectedMonth,
    selectedDay,
  ]);

  const displayedEntries = useMemo(() => {
    return filteredEntries.slice(0, visibleLimit);
  }, [filteredEntries, visibleLimit]);

  const periodSummary = useMemo(() => {
    let income = 0;
    let budget = 0;
    let debt = 0;
    let savings = 0;
    let welfare = 0;
    let vehicle = 0;
    let socialAmount = 0;

    for (const item of filteredEntries) {
      const amt = typeof item.amount === 'number' && Number.isFinite(item.amount) ? item.amount : 0;
      if (item.moduleKey === 'income') income += amt;
      else if (item.moduleKey === 'budget') budget += amt;
      else if (item.moduleKey === 'shop-debt') debt += amt;
      else if (item.moduleKey === 'savings') savings += amt;
      else if (item.moduleKey === 'welfare') welfare += amt;
      else if (item.moduleKey === 'vehicle') vehicle += amt;
      else if (item.moduleKey === 'social-religious') socialAmount += amt;
    }

    return {
      income,
      budget,
      debt,
      savings,
      welfare,
      vehicle,
      socialAmount,
      totalCount: filteredEntries.length,
    };
  }, [filteredEntries]);

  const activePeriodLabel = `${selectedYearLabel} • ${selectedMonthLabel} • ${selectedDayLabel} • ${selectedModuleLabel}`;

  const buildPdfHtml = (): string => {
    const generatedAt = new Date().toLocaleString(
      lang === 'bn' ? 'bn-BD' : 'en-US'
    );
    const userLabel =
      authUser?.displayName || authUser?.email || 'Registered Account';
    const pdfRows = filteredEntries.slice(0, 300);

    const rowsHtml =
      pdfRows.length > 0
        ? pdfRows
            .map((row) => {
              const modName =
                lang === 'bn' ? row.moduleLabelBn : row.moduleLabelEn;
              const titleText = lang === 'bn' ? row.titleBn : row.titleEn;
              const amtText =
                row.amount !== null ? formatMoney(row.amount, lang) : '-';
              return `
                <tr>
                  <td>${escapeHtml(row.dateLabel)}</td>
                  <td>${escapeHtml(modName)}</td>
                  <td>${escapeHtml(titleText)}</td>
                  <td class="amt">${escapeHtml(amtText)}</td>
                </tr>
              `;
            })
            .join('')
        : `<tr><td colspan="4" class="empty">${
            lang === 'bn'
              ? 'নির্বাচিত সময়কালের জন্য কোনো হিসাব পাওয়া যায়নি।'
              : 'No records found for the selected period.'
          }</td></tr>`;

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8" />
        <title>My Budget Statement</title>
        <style>
          body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
            color: #0F172A;
            margin: 24px;
          }
          .top {
            background: #0F172A;
            color: #FFFFFF;
            padding: 16px 20px;
            border-radius: 12px;
            margin-bottom: 16px;
          }
          .top h1 { margin: 0 0 6px 0; font-size: 20px; }
          .top p { margin: 2px 0; font-size: 12px; color: #CBD5E1; }
          .grid {
            display: flex;
            flex-wrap: wrap;
            gap: 10px;
            margin-bottom: 18px;
          }
          .box {
            flex: 1 1 30%;
            border: 1px solid #E2E8F0;
            background: #F8FAFC;
            border-radius: 10px;
            padding: 10px 12px;
          }
          .box .k { font-size: 11px; color: #64748B; }
          .box .v { font-size: 14px; font-weight: 700; margin-top: 3px; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; }
          th, td { border: 1px solid #CBD5E1; padding: 8px; text-align: left; }
          th { background: #F1F5F9; }
          td.amt { font-weight: 700; text-align: right; white-space: nowrap; }
          td.empty { text-align: center; color: #64748B; }
        </style>
      </head>
      <body>
        <div class="top">
          <h1>${
            lang === 'bn'
              ? 'My Budget — বিস্তারিত হিসাব বিবরণী'
              : 'My Budget — Detailed Financial Statement'
          }</h1>
          <p>${lang === 'bn' ? 'নির্ধারিত সময়কাল ও খাত' : 'Filter'}: ${escapeHtml(
      activePeriodLabel
    )}</p>
          <p>${lang === 'bn' ? 'অ্যাকাউন্ট' : 'Account'}: ${escapeHtml(
      userLabel
    )} | ${escapeHtml(generatedAt)}</p>
        </div>

        <div class="grid">
          <div class="box"><div class="k">${
            lang === 'bn' ? 'মোট আয়' : 'Total Income'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.income, lang)
    )}</div></div>
          <div class="box"><div class="k">${
            lang === 'bn' ? 'বাজেট' : 'Budget'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.budget, lang)
    )}</div></div>
          <div class="box"><div class="k">${
            lang === 'bn' ? 'দোকানের ধার' : 'Shop Debt'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.debt, lang)
    )}</div></div>
          <div class="box"><div class="k">${
            lang === 'bn' ? 'সঞ্চয়' : 'Savings'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.savings, lang)
    )}</div></div>
          <div class="box"><div class="k">${
            lang === 'bn' ? 'কল্যাণ তহবিল' : 'Welfare Fund'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.welfare, lang)
    )}</div></div>
          <div class="box"><div class="k">${
            lang === 'bn' ? 'যানবাহন খরচ' : 'Vehicle Expense'
          }</div><div class="v">${escapeHtml(
      formatMoney(periodSummary.vehicle, lang)
    )}</div></div>
        </div>

        <table>
          <thead>
            <tr>
              <th>${lang === 'bn' ? 'তারিখ' : 'Date'}</th>
              <th>${lang === 'bn' ? 'খাত' : 'Category'}</th>
              <th>${lang === 'bn' ? 'বিবরণ' : 'Description'}</th>
              <th>${lang === 'bn' ? 'পরিমাণ' : 'Amount'}</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </body>
      </html>
    `;
  };

  const notifyUser = (title: string, msg: string) => {
    if (Platform.OS === 'web') {
      window.alert(`${title}\n\n${msg}`);
    } else {
      Alert.alert(title, msg);
    }
  };

  const handleDownloadPdf = async () => {
    setOverflowMenuVisible(false);
    if (exportingPdf) return;
    setExportingPdf(true);
    try {
      const html = buildPdfHtml();
      if (Platform.OS === 'web') {
        if (ExpoPrint?.printAsync) {
          await ExpoPrint.printAsync({ html });
          return;
        }
        const w = window.open('', '_blank', 'width=900,height=700');
        if (w) {
          w.document.write(html);
          w.document.close();
          w.focus();
          w.print();
          return;
        }
        window.print();
        return;
      }

      if (!ExpoPrint?.printToFileAsync) {
        notifyUser(
          lang === 'bn' ? 'PDF প্যাকেজ নেই' : 'PDF Module Missing',
          lang === 'bn'
            ? 'PDF তৈরি করতে expo-print ইনস্টল করতে হবে।'
            : 'Install expo-print to create PDF files.'
        );
        return;
      }

      const res = await ExpoPrint.printToFileAsync({ html });
      setLastPdfUri(res.uri);
      notifyUser(
        lang === 'bn' ? 'PDF তৈরি হয়েছে' : 'PDF Ready',
        lang === 'bn'
          ? `PDF ফাইল তৈরি হয়েছে:\n${res.uri}\n3-dot মেনু থেকে প্রিন্ট বা সেন্ড করতে পারেন।`
          : `PDF generated at:\n${res.uri}`
      );
    } catch (e: unknown) {
      const err = e as { message?: string };
      notifyUser(
        lang === 'bn' ? 'PDF সমস্যা' : 'PDF Error',
        err?.message || 'Unable to generate PDF.'
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const handlePrintPdf = async () => {
    setOverflowMenuVisible(false);
    if (exportingPdf) return;
    setExportingPdf(true);
    try {
      const html = buildPdfHtml();
      if (Platform.OS === 'web') {
        if (ExpoPrint?.printAsync) {
          await ExpoPrint.printAsync({ html });
          return;
        }
        window.print();
        return;
      }

      if (ExpoPrint?.printAsync) {
        await ExpoPrint.printAsync({ html });
      } else if (ExpoPrint?.printToFileAsync) {
        const res = await ExpoPrint.printToFileAsync({ html });
        setLastPdfUri(res.uri);
        if (ExpoSharing && (await ExpoSharing.isAvailableAsync())) {
          await ExpoSharing.shareAsync(res.uri, {
            mimeType: 'application/pdf',
            dialogTitle: lang === 'bn' ? 'রিপোর্ট প্রিন্ট' : 'Print Statement',
          });
        }
      }
    } catch (e: unknown) {
      const err = e as { message?: string };
      notifyUser(
        lang === 'bn' ? 'প্রিন্ট সমস্যা' : 'Print Error',
        err?.message || 'Unable to print.'
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const handleSendPdf = async () => {
    setOverflowMenuVisible(false);
    if (exportingPdf) return;
    if (Platform.OS === 'web') {
      await handleDownloadPdf();
      return;
    }

    setExportingPdf(true);
    try {
      let uri = lastPdfUri;
      if (!uri && ExpoPrint?.printToFileAsync) {
        const html = buildPdfHtml();
        const res = await ExpoPrint.printToFileAsync({ html });
        uri = res.uri;
        setLastPdfUri(uri);
      }

      if (uri && ExpoSharing && (await ExpoSharing.isAvailableAsync())) {
        await ExpoSharing.shareAsync(uri, {
          mimeType: 'application/pdf',
          dialogTitle:
            lang === 'bn' ? 'PDF বিবরণী পাঠান' : 'Send PDF Statement',
          UTI: 'com.adobe.pdf',
        });
      } else {
        notifyUser(
          lang === 'bn' ? 'শেয়ার সুবিধা নেই' : 'Share Unavailable',
          uri || 'Unable to share PDF.'
        );
      }
    } catch (e: unknown) {
      const err = e as { message?: string };
      notifyUser(
        lang === 'bn' ? 'সেন্ড সমস্যা' : 'Send Error',
        err?.message || 'Unable to send PDF.'
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const activeDropdownConfig = useMemo(() => {
    if (activeDropdown === 'year') {
      return {
        title: lang === 'bn' ? 'বছর নির্বাচন করুন' : 'Select Year',
        options: yearOptions,
        selectedValue: String(selectedYear),
      };
    }
    if (activeDropdown === 'month') {
      return {
        title: lang === 'bn' ? 'মাস নির্বাচন করুন' : 'Select Month',
        options: monthOptions,
        selectedValue: String(selectedMonth),
      };
    }
    if (activeDropdown === 'day') {
      return {
        title: lang === 'bn' ? 'তারিখ নির্বাচন করুন' : 'Select Date',
        options: dayOptions,
        selectedValue: String(selectedDay),
      };
    }
    if (activeDropdown === 'module') {
      return {
        title: lang === 'bn' ? 'খাত নির্বাচন করুন' : 'Select Category',
        options: moduleOptions,
        selectedValue: selectedModule,
      };
    }
    return null;
  }, [
    activeDropdown,
    lang,
    yearOptions,
    monthOptions,
    dayOptions,
    moduleOptions,
    selectedYear,
    selectedMonth,
    selectedDay,
    selectedModule,
  ]);

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.topBar}>
        <TouchableOpacity
          style={styles.iconBtn}
          onPress={() => router.back()}
          activeOpacity={0.75}
        >
          <Ionicons name="arrow-back" size={22} color="#0F172A" />
        </TouchableOpacity>

        <View style={{ flex: 1 }}>
          <Text style={styles.topTitle}>
            {lang === 'bn' ? 'হিসাব রিপোর্ট' : 'Financial Reports'}
          </Text>
          <Text style={styles.topSub} numberOfLines={1}>
            {activePeriodLabel}
          </Text>
        </View>

        <TouchableOpacity
          style={styles.iconBtn}
          onPress={() => setOverflowMenuVisible(true)}
          accessibilityLabel="More Options"
          activeOpacity={0.75}
        >
          {exportingPdf ? (
            <ActivityIndicator size="small" color="#0F172A" />
          ) : (
            <Ionicons name="ellipsis-vertical" size={20} color="#0F172A" />
          )}
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.filterCard}>
          <View style={styles.filterHeaderRow}>
            <Text style={styles.filterHeading}>
              {lang === 'bn' ? 'সময়কাল ও খাত' : 'Period & Category'}
            </Text>
            <TouchableOpacity
              onPress={() => {
                setSelectedYear('all');
                setSelectedMonth('all');
                setSelectedDay('all');
                setSelectedModule('all');
              }}
            >
              <Text style={styles.resetLink}>
                {lang === 'bn' ? 'সব দেখুন' : 'Reset'}
              </Text>
            </TouchableOpacity>
          </View>

          <View style={styles.dropdownGrid}>
            <View style={styles.dropdownHalf}>
              <Text style={styles.ddLabel}>
                {lang === 'bn' ? 'বছর (Year)' : 'Year'}
              </Text>
              <TouchableOpacity
                style={styles.dropdownTrigger}
                onPress={() => setActiveDropdown('year')}
                activeOpacity={0.75}
              >
                <Text style={styles.dropdownTriggerText} numberOfLines={1}>
                  {selectedYearLabel}
                </Text>
                <Ionicons name="chevron-down" size={16} color="#475569" />
              </TouchableOpacity>
            </View>

            <View style={styles.dropdownHalf}>
              <Text style={styles.ddLabel}>
                {lang === 'bn' ? 'মাস (Month)' : 'Month'}
              </Text>
              <TouchableOpacity
                style={styles.dropdownTrigger}
                onPress={() => setActiveDropdown('month')}
                activeOpacity={0.75}
              >
                <Text style={styles.dropdownTriggerText} numberOfLines={1}>
                  {selectedMonthLabel}
                </Text>
                <Ionicons name="chevron-down" size={16} color="#475569" />
              </TouchableOpacity>
            </View>

            <View style={styles.dropdownHalf}>
              <Text style={styles.ddLabel}>
                {lang === 'bn' ? 'তারিখ (Date)' : 'Date'}
              </Text>
              <TouchableOpacity
                style={styles.dropdownTrigger}
                onPress={() => setActiveDropdown('day')}
                activeOpacity={0.75}
              >
                <Text style={styles.dropdownTriggerText} numberOfLines={1}>
                  {selectedDayLabel}
                </Text>
                <Ionicons name="chevron-down" size={16} color="#475569" />
              </TouchableOpacity>
            </View>

            <View style={styles.dropdownHalf}>
              <Text style={styles.ddLabel}>
                {lang === 'bn' ? 'খাত (Category)' : 'Category'}
              </Text>
              <TouchableOpacity
                style={styles.dropdownTrigger}
                onPress={() => setActiveDropdown('module')}
                activeOpacity={0.75}
              >
                <Text style={styles.dropdownTriggerText} numberOfLines={1}>
                  {selectedModuleLabel}
                </Text>
                <Ionicons name="chevron-down" size={16} color="#475569" />
              </TouchableOpacity>
            </View>
          </View>
        </View>

        <View style={styles.summaryGrid}>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'মোট আয়' : 'Total Income'}
            </Text>
            <Text style={[styles.sumVal, { color: '#16A34A' }]}>
              {formatMoney(periodSummary.income, lang)}
            </Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'বাজেট' : 'Budget'}
            </Text>
            <Text style={[styles.sumVal, { color: '#2563EB' }]}>
              {formatMoney(periodSummary.budget, lang)}
            </Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'দোকানের ধার' : 'Shop Debt'}
            </Text>
            <Text style={[styles.sumVal, { color: '#0891B2' }]}>
              {formatMoney(periodSummary.debt, lang)}
            </Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'সঞ্চয়' : 'Savings'}
            </Text>
            <Text style={[styles.sumVal, { color: '#059669' }]}>
              {formatMoney(periodSummary.savings, lang)}
            </Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'কল্যাণ তহবিল' : 'Welfare Fund'}
            </Text>
            <Text style={[styles.sumVal, { color: '#DB2777' }]}>
              {formatMoney(periodSummary.welfare, lang)}
            </Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.sumLabel}>
              {lang === 'bn' ? 'যানবাহন খরচ' : 'Vehicle Expense'}
            </Text>
            <Text style={[styles.sumVal, { color: '#EA580C' }]}>
              {formatMoney(periodSummary.vehicle, lang)}
            </Text>
          </View>
        </View>

        <View style={styles.listCard}>
          <View style={styles.listHeader}>
            <Text style={styles.listTitle}>
              {lang === 'bn' ? 'হিসাবের তালিকা' : 'Records'}
            </Text>
            <Text style={styles.listCount}>
              {displayedEntries.length}/{filteredEntries.length}
            </Text>
          </View>

          {loading ? (
            <View style={styles.centerBox}>
              <ActivityIndicator size="large" color="#2563EB" />
            </View>
          ) : filteredEntries.length === 0 ? (
            <View style={styles.centerBox}>
              <Text style={styles.emptyText}>
                {lang === 'bn'
                  ? 'এই সময়কালে কোনো হিসাব পাওয়া যায়নি।'
                  : 'No records found for this period.'}
              </Text>
            </View>
          ) : (
            <>
              {displayedEntries.map((row) => {
                const modLabel =
                  lang === 'bn' ? row.moduleLabelBn : row.moduleLabelEn;
                const titleText = lang === 'bn' ? row.titleBn : row.titleEn;
                const amountText =
                  row.amount !== null ? formatMoney(row.amount, lang) : '-';

                return (
                  <View key={row.id} style={styles.entryRow}>
                    <View style={{ flex: 1, paddingRight: 8 }}>
                      <Text style={styles.entryTitle} numberOfLines={2}>
                        {titleText}
                      </Text>
                      <Text style={styles.entryMeta}>
                        {modLabel} • {row.dateLabel}
                      </Text>
                    </View>
                    <Text style={styles.entryAmount}>{amountText}</Text>
                  </View>
                );
              })}

              {filteredEntries.length > visibleLimit && (
                <TouchableOpacity
                  style={styles.loadMoreBtn}
                  onPress={() => setVisibleLimit((prev) => prev + PAGE_SIZE)}
                  activeOpacity={0.75}
                >
                  <Text style={styles.loadMoreText}>
                    {lang === 'bn'
                      ? `আরও দেখুন (${filteredEntries.length - visibleLimit}টি বাকি)`
                      : `Load More (${filteredEntries.length - visibleLimit} left)`}
                  </Text>
                </TouchableOpacity>
              )}
            </>
          )}
        </View>
      </ScrollView>

      <Modal
        visible={Boolean(activeDropdownConfig)}
        transparent
        animationType="fade"
        onRequestClose={() => setActiveDropdown(null)}
      >
        <View style={styles.modalBackdrop}>
          <TouchableOpacity
            style={styles.modalDismissArea}
            activeOpacity={1}
            onPress={() => setActiveDropdown(null)}
          />
          <View style={styles.dropdownModalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                {activeDropdownConfig?.title}
              </Text>
              <TouchableOpacity onPress={() => setActiveDropdown(null)}>
                <Ionicons name="close" size={22} color="#334155" />
              </TouchableOpacity>
            </View>

            <ScrollView
              style={styles.dropdownScrollList}
              showsVerticalScrollIndicator={false}
            >
              {activeDropdownConfig?.options.map((opt) => {
                const isSelected =
                  opt.value === activeDropdownConfig.selectedValue;
                const label = lang === 'bn' ? opt.labelBn : opt.labelEn;
                return (
                  <TouchableOpacity
                    key={opt.value}
                    style={[
                      styles.optionItem,
                      isSelected && styles.optionItemActive,
                    ]}
                    onPress={() => handleSelectDropdownValue(opt.value)}
                  >
                    <Text
                      style={[
                        styles.optionText,
                        isSelected && styles.optionTextActive,
                      ]}
                    >
                      {label}
                    </Text>
                    {isSelected && (
                      <Ionicons
                        name="checkmark"
                        size={18}
                        color="#2563EB"
                      />
                    )}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>

      <Modal
        visible={overflowMenuVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setOverflowMenuVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <TouchableOpacity
            style={styles.modalDismissArea}
            activeOpacity={1}
            onPress={() => setOverflowMenuVisible(false)}
          />
          <View style={styles.threeDotCard}>
            <Text style={styles.threeDotHeading}>
              {lang === 'bn' ? 'রিপোর্ট অপশন' : 'Report Actions'}
            </Text>

            <TouchableOpacity
              style={styles.menuActionRow}
              onPress={() => void handleDownloadPdf()}
              disabled={exportingPdf}
            >
              <Ionicons name="download-outline" size={20} color="#0F172A" />
              <Text style={styles.menuActionText}>
                {lang === 'bn' ? 'PDF ডাউনলোড' : 'Download PDF'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.menuActionRow}
              onPress={() => void handlePrintPdf()}
              disabled={exportingPdf}
            >
              <Ionicons name="print-outline" size={20} color="#0F172A" />
              <Text style={styles.menuActionText}>
                {lang === 'bn' ? 'প্রিন্ট করুন' : 'Print'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.menuActionRow}
              onPress={() => void handleSendPdf()}
              disabled={exportingPdf}
            >
              <Ionicons name="send-outline" size={20} color="#1D4ED8" />
              <Text style={[styles.menuActionText, { color: '#1D4ED8' }]}>
                {lang === 'bn' ? 'সেন্ড (শেয়ার PDF)' : 'Send PDF'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#F1F5F9' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 11,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    gap: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 11,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  topSub: { fontSize: 11.5, color: '#2563EB', fontWeight: '600', marginTop: 1 },
  scrollContent: { padding: 14, paddingBottom: 32, gap: 12 },
  filterCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  filterHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  filterHeading: { fontSize: 14, fontWeight: '800', color: '#0F172A' },
  resetLink: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  dropdownGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 10,
  },
  dropdownHalf: {
    width: '48.4%',
    gap: 4,
  },
  ddLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#475569',
  },
  dropdownTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 11,
    paddingHorizontal: 11,
    paddingVertical: 10,
    gap: 6,
  },
  dropdownTriggerText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '700',
    color: '#0F172A',
  },
  summaryGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 9,
  },
  summaryCard: {
    width: '48.4%',
    backgroundColor: '#FFFFFF',
    borderRadius: 13,
    padding: 11,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  sumLabel: { fontSize: 11, color: '#64748B', fontWeight: '600' },
  sumVal: { fontSize: 15, fontWeight: '800', marginTop: 3 },
  listCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  listHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  listTitle: { fontSize: 14.5, fontWeight: '800', color: '#0F172A' },
  listCount: { fontSize: 12, fontWeight: '700', color: '#64748B' },
  centerBox: { paddingVertical: 24, alignItems: 'center' },
  emptyText: { fontSize: 13, color: '#64748B', fontWeight: '600' },
  entryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#F8FAFC',
    padding: 10,
    borderRadius: 11,
    borderWidth: 1,
    borderColor: '#F1F5F9',
  },
  entryTitle: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  entryMeta: { fontSize: 11, color: '#64748B', marginTop: 2 },
  entryAmount: { fontSize: 13, fontWeight: '800', color: '#0F172A' },
  loadMoreBtn: {
    marginTop: 6,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    alignItems: 'center',
  },
  loadMoreText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#1D4ED8',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalDismissArea: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  dropdownModalCard: {
    width: '100%',
    maxHeight: '70%',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    zIndex: 2,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  modalTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  dropdownScrollList: { marginTop: 8 },
  optionItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderRadius: 10,
    marginBottom: 4,
  },
  optionItemActive: {
    backgroundColor: '#EFF6FF',
  },
  optionText: {
    fontSize: 13.5,
    fontWeight: '600',
    color: '#1E293B',
  },
  optionTextActive: {
    fontWeight: '800',
    color: '#2563EB',
  },
  threeDotCard: {
    width: '100%',
    maxWidth: 320,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    padding: 14,
    gap: 6,
    zIndex: 2,
  },
  threeDotHeading: {
    fontSize: 14,
    fontWeight: '800',
    color: '#0F172A',
    paddingHorizontal: 8,
    paddingBottom: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#F1F5F9',
  },
  menuActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 11,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  menuActionText: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#0F172A',
  },
});
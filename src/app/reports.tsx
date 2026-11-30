import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useRouter } from 'expo-router';
import { onAuthStateChanged, User } from 'firebase/auth';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  DeviceEventEmitter,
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
  title: string;
  amount: number | null;
  displayValue: string;
  year: number | null;
  month: number | null;
  day: number | null;
  dateLabel: string;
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
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function formatMoney(amount: number, lang: AppLanguage): string {
  const rounded = Math.round(amount * 100) / 100;
  const formatted = rounded.toLocaleString(lang === 'bn' ? 'bn-BD' : 'en-US', {
    maximumFractionDigits: 2,
  });
  return `৳ ${formatted}`;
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
    if (k in obj) {
      const parsed = parseNumberValue(obj[k]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function parseDateParts(
  input: unknown,
  fallbackKey?: string
): { year: number | null; month: number | null; day: number | null; label: string } {
  const now = new Date();
  let year: number | null = null;
  let month: number | null = null;
  let day: number | null = null;

  if (typeof input === 'string' && input.trim()) {
    const str = input.trim();
    const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);

    if (ymdMatch) {
      year = Number(ymdMatch[1]);
      month = Number(ymdMatch[2]);
      day = Number(ymdMatch[3]);
    } else if (dmyMatch) {
      day = Number(dmyMatch[1]);
      month = Number(dmyMatch[2]);
      year = Number(dmyMatch[3]);
    } else {
      const parsed = Date.parse(str);
      if (!Number.isNaN(parsed)) {
        const d = new Date(parsed);
        year = d.getFullYear();
        month = d.getMonth() + 1;
        day = d.getDate();
      }
    }
  }

  if (!year && fallbackKey) {
    const yrMatch = fallbackKey.match(/(20\d{2})/);
    if (yrMatch) {
      year = Number(yrMatch[1]);
    }
    const moMatch = fallbackKey.match(/[-_](0?[1-9]|1[0-2])(?:[-_]|$)/);
    if (moMatch) {
      month = Number(moMatch[1]);
    }
  }

  if (month && (month < 1 || month > 12)) month = null;
  if (day && (day < 1 || day > 31)) day = null;

  if (year && month && day) {
    return {
      year,
      month,
      day,
      label: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    };
  }
  if (year && month) {
    return {
      year,
      month,
      day: null,
      label: `${year}-${String(month).padStart(2, '0')}`,
    };
  }
  if (year) {
    return {
      year,
      month: null,
      day: null,
      label: `${year}`,
    };
  }

  return {
    year: now.getFullYear(),
    month: null,
    day: null,
    label: fallbackKey || '-',
  };
}

function resolveTitleFromObject(
  obj: Record<string, unknown>,
  fallbackTitle: string
): string {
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
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return fallbackTitle;
}

function detectModuleFromKey(key: string): {
  moduleKey: Exclude<ModuleCategoryKey, 'all'>;
  labelBn: string;
  labelEn: string;
} | null {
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

  const currentYear = new Date().getFullYear();
  const [selectedYear, setSelectedYear] = useState<number | 'all'>(currentYear);
  const [selectedMonth, setSelectedMonth] = useState<number | 'all'>('all');
  const [selectedDay, setSelectedDay] = useState<number | 'all'>('all');
  const [selectedModule, setSelectedModule] = useState<ModuleCategoryKey>('all');

  const [allEntries, setAllEntries] = useState<ReportEntryItem[]>([]);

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
    setLoading(true);
    try {
      const savedLang = await AsyncStorage.getItem(LANGUAGE_STORAGE_KEY);
      if (savedLang === 'en' || savedLang === 'bn') {
        setLang(savedLang);
      }

      const allKeys = await AsyncStorage.getAllKeys();
      const targetKeys = allKeys.filter((k) => Boolean(detectModuleFromKey(k)));
      const pairs = targetKeys.length
        ? await AsyncStorage.multiGet(targetKeys)
        : [];

      const extracted: ReportEntryItem[] = [];

      for (const [key, raw] of pairs) {
        const mod = detectModuleFromKey(key);
        if (!mod) continue;

        const parsed = safeParseJson(raw);

        if (Array.isArray(parsed)) {
          parsed.forEach((item, idx) => {
            if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              const rawDate =
                obj.date || obj.createdAt || obj.updatedAt || obj.entryDate;
              const dateInfo = parseDateParts(rawDate, key);
              const amt = extractAmountFromObject(obj);
              const title = resolveTitleFromObject(
                obj,
                `${mod.labelBn} #${idx + 1}`
              );

              extracted.push({
                id: `${key}-${idx}`,
                moduleKey: mod.moduleKey,
                moduleLabelBn: mod.labelBn,
                moduleLabelEn: mod.labelEn,
                title,
                amount: amt,
                displayValue:
                  amt !== null
                    ? formatMoney(amt, 'bn')
                    : lang === 'bn'
                      ? 'রেকর্ড সংরক্ষিত'
                      : 'Recorded',
                year: dateInfo.year,
                month: dateInfo.month,
                day: dateInfo.day,
                dateLabel: dateInfo.label,
              });
            } else if (item !== null && item !== undefined) {
              const dateInfo = parseDateParts(undefined, key);
              const amt = parseNumberValue(item);
              extracted.push({
                id: `${key}-${idx}`,
                moduleKey: mod.moduleKey,
                moduleLabelBn: mod.labelBn,
                moduleLabelEn: mod.labelEn,
                title: `${mod.labelBn} #${idx + 1}`,
                amount: amt,
                displayValue: amt !== null ? formatMoney(amt, 'bn') : String(item),
                year: dateInfo.year,
                month: dateInfo.month,
                day: dateInfo.day,
                dateLabel: dateInfo.label,
              });
            }
          });
        } else if (parsed && typeof parsed === 'object') {
          const entriesObj = Object.entries(parsed as Record<string, unknown>);
          entriesObj.forEach(([subKey, subVal], idx) => {
            if (Array.isArray(subVal)) {
              subVal.forEach((subItem, subIdx) => {
                if (subItem && typeof subItem === 'object') {
                  const obj = subItem as Record<string, unknown>;
                  const rawDate =
                    obj.date || obj.createdAt || obj.updatedAt || subKey;
                  const dateInfo = parseDateParts(rawDate, `${key}_${subKey}`);
                  const amt = extractAmountFromObject(obj);
                  const title = resolveTitleFromObject(
                    obj,
                    `${subKey} #${subIdx + 1}`
                  );

                  extracted.push({
                    id: `${key}-${subKey}-${subIdx}`,
                    moduleKey: mod.moduleKey,
                    moduleLabelBn: mod.labelBn,
                    moduleLabelEn: mod.labelEn,
                    title,
                    amount: amt,
                    displayValue:
                      amt !== null
                        ? formatMoney(amt, 'bn')
                        : `${Object.keys(obj).length} items`,
                    year: dateInfo.year,
                    month: dateInfo.month,
                    day: dateInfo.day,
                    dateLabel: dateInfo.label,
                  });
                }
              });
            } else if (subVal && typeof subVal === 'object') {
              const obj = subVal as Record<string, unknown>;
              const rawDate =
                obj.date || obj.createdAt || obj.updatedAt || subKey;
              const dateInfo = parseDateParts(rawDate, `${key}_${subKey}`);
              const amt = extractAmountFromObject(obj);
              const title = resolveTitleFromObject(obj, subKey);

              extracted.push({
                id: `${key}-${subKey}-${idx}`,
                moduleKey: mod.moduleKey,
                moduleLabelBn: mod.labelBn,
                moduleLabelEn: mod.labelEn,
                title,
                amount: amt,
                displayValue:
                  amt !== null
                    ? formatMoney(amt, 'bn')
                    : `${Object.keys(obj).length} fields`,
                year: dateInfo.year,
                month: dateInfo.month,
                day: dateInfo.day,
                dateLabel: dateInfo.label,
              });
            } else {
              const dateInfo = parseDateParts(subKey, `${key}_${subKey}`);
              const amt = parseNumberValue(subVal);
              extracted.push({
                id: `${key}-${subKey}-${idx}`,
                moduleKey: mod.moduleKey,
                moduleLabelBn: mod.labelBn,
                moduleLabelEn: mod.labelEn,
                title: subKey,
                amount: amt,
                displayValue:
                  amt !== null ? formatMoney(amt, 'bn') : String(subVal ?? ''),
                year: dateInfo.year,
                month: dateInfo.month,
                day: dateInfo.day,
                dateLabel: dateInfo.label,
              });
            }
          });
        }
      }

      extracted.sort((a, b) => b.dateLabel.localeCompare(a.dateLabel));
      setAllEntries(extracted);
    } catch (error) {
      console.error('Error loading reports:', error);
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => {
    void loadAllRecords();
  }, [loadAllRecords]);

  useFocusEffect(
    useCallback(() => {
      void loadAllRecords();
    }, [loadAllRecords])
  );

  const availableYears = useMemo(() => {
    const years = new Set<number>([currentYear]);
    for (const item of allEntries) {
      if (item.year) years.add(item.year);
    }
    return Array.from(years).sort((a, b) => b - a);
  }, [allEntries, currentYear]);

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

  const periodSummary = useMemo(() => {
    let income = 0;
    let budget = 0;
    let debt = 0;
    let savings = 0;
    let welfare = 0;
    let vehicle = 0;
    let socialCount = 0;

    for (const item of filteredEntries) {
      const amt = item.amount ?? 0;
      if (item.moduleKey === 'income') income += amt;
      else if (item.moduleKey === 'budget') budget += amt;
      else if (item.moduleKey === 'shop-debt') debt += amt;
      else if (item.moduleKey === 'savings') savings += amt;
      else if (item.moduleKey === 'welfare') welfare += amt;
      else if (item.moduleKey === 'vehicle') vehicle += amt;
      else if (item.moduleKey === 'social-religious') socialCount += 1;
    }

    return {
      income,
      budget,
      debt,
      savings,
      welfare,
      vehicle,
      socialCount,
      totalCount: filteredEntries.length,
    };
  }, [filteredEntries]);

  const activePeriodLabel = useMemo(() => {
    const yPart =
      selectedYear === 'all'
        ? lang === 'bn'
          ? 'সব বছর'
          : 'All Years'
        : `${selectedYear}`;
    const mPart =
      selectedMonth === 'all'
        ? lang === 'bn'
          ? 'সব মাস'
          : 'All Months'
        : lang === 'bn'
          ? MONTH_NAMES_BN[selectedMonth - 1]
          : MONTH_NAMES_EN[selectedMonth - 1];
    const dPart =
      selectedDay === 'all'
        ? lang === 'bn'
          ? 'সব দিন'
          : 'All Days'
        : lang === 'bn'
          ? `${selectedDay} তারিখ`
          : `Day ${selectedDay}`;

    return `${yPart} • ${mPart} • ${dPart}`;
  }, [selectedYear, selectedMonth, selectedDay, lang]);

  const buildPdfHtml = (): string => {
    const generatedAt = new Date().toLocaleString(
      lang === 'bn' ? 'bn-BD' : 'en-US'
    );
    const userLabel =
      authUser?.displayName || authUser?.email || 'Registered Account';

    const rowsHtml =
      filteredEntries.length > 0
        ? filteredEntries
            .map((row) => {
              const modName =
                lang === 'bn' ? row.moduleLabelBn : row.moduleLabelEn;
              const amtText =
                row.amount !== null
                  ? formatMoney(row.amount, lang)
                  : row.displayValue;
              return `
                <tr>
                  <td>${escapeHtml(row.dateLabel)}</td>
                  <td>${escapeHtml(modName)}</td>
                  <td>${escapeHtml(row.title)}</td>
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
          <p>${lang === 'bn' ? 'নির্ধারিত সময়কাল' : 'Reporting Period'}: ${escapeHtml(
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
          ? `PDF ফাইল তৈরি হয়েছে:\n${res.uri}\nএখন প্রিন্ট বা সেন্ড করতে পারেন।`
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

  const daysList = useMemo(
    () => Array.from({ length: 31 }, (_, idx) => idx + 1),
    []
  );

  const moduleChips: { key: ModuleCategoryKey; bn: string; en: string }[] = [
    { key: 'all', bn: 'সব খাত', en: 'All' },
    { key: 'income', bn: 'আয়', en: 'Income' },
    { key: 'budget', bn: 'বাজেট', en: 'Budget' },
    { key: 'shop-debt', bn: 'দোকানের ধার', en: 'Shop Debt' },
    { key: 'savings', bn: 'সঞ্চয়', en: 'Savings' },
    { key: 'welfare', bn: 'কল্যাণ তহবিল', en: 'Welfare' },
    { key: 'vehicle', bn: 'যানবাহন', en: 'Vehicle' },
    { key: 'social-religious', bn: 'সামাজিক/ধর্মীয়', en: 'Social/Religious' },
  ];

  return (
    <SafeAreaView style={styles.container}>
      {/* Header */}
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
            {lang === 'bn'
              ? 'বিস্তারিত হিসাব বিবরণী'
              : 'Detailed Financial Statement'}
          </Text>
          <Text style={styles.topSub} numberOfLines={1}>
            {activePeriodLabel}
          </Text>
        </View>

        <TouchableOpacity
          style={styles.iconBtn}
          onPress={() => void loadAllRecords()}
          activeOpacity={0.75}
        >
          <Ionicons name="refresh" size={20} color="#2563EB" />
        </TouchableOpacity>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Year / Month / Day Selector Card */}
        <View style={styles.filterCard}>
          <View style={styles.filterHeaderRow}>
            <Text style={styles.filterHeading}>
              {lang === 'bn'
                ? 'সময়কাল ও খাত নির্বাচন (Year / Month / Day)'
                : 'Period & Category Filter (Year / Month / Day)'}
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
                {lang === 'bn' ? 'রিসেট' : 'Reset'}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Year Selector */}
          <Text style={styles.selectorLabel}>
            {lang === 'bn' ? 'বছর (Year)' : 'Year'}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pillRow}
          >
            <TouchableOpacity
              style={[
                styles.pillBtn,
                selectedYear === 'all' && styles.pillBtnActive,
              ]}
              onPress={() => setSelectedYear('all')}
            >
              <Text
                style={[
                  styles.pillText,
                  selectedYear === 'all' && styles.pillTextActive,
                ]}
              >
                {lang === 'bn' ? 'সব বছর' : 'All'}
              </Text>
            </TouchableOpacity>
            {availableYears.map((yr) => {
              const active = selectedYear === yr;
              return (
                <TouchableOpacity
                  key={yr}
                  style={[styles.pillBtn, active && styles.pillBtnActive]}
                  onPress={() => setSelectedYear(yr)}
                >
                  <Text
                    style={[styles.pillText, active && styles.pillTextActive]}
                  >
                    {yr}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          {/* Month Selector */}
          <Text style={styles.selectorLabel}>
            {lang === 'bn' ? 'মাস (Month)' : 'Month'}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pillRow}
          >
            <TouchableOpacity
              style={[
                styles.pillBtn,
                selectedMonth === 'all' && styles.pillBtnActive,
              ]}
              onPress={() => setSelectedMonth('all')}
            >
              <Text
                style={[
                  styles.pillText,
                  selectedMonth === 'all' && styles.pillTextActive,
                ]}
              >
                {lang === 'bn' ? 'সব মাস' : 'All'}
              </Text>
            </TouchableOpacity>
            {MONTH_NAMES_BN.map((mBn, idx) => {
              const mNum = idx + 1;
              const active = selectedMonth === mNum;
              return (
                <TouchableOpacity
                  key={mNum}
                  style={[styles.pillBtn, active && styles.pillBtnActive]}
                  onPress={() => setSelectedMonth(mNum)}
                >
                  <Text
                    style={[styles.pillText, active && styles.pillTextActive]}
                  >
                    {lang === 'bn' ? mBn : MONTH_NAMES_EN[idx].slice(0, 3)}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          {/* Day Selector */}
          <Text style={styles.selectorLabel}>
            {lang === 'bn' ? 'দিন / তারিখ (Day)' : 'Day'}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pillRow}
          >
            <TouchableOpacity
              style={[
                styles.pillBtn,
                selectedDay === 'all' && styles.pillBtnActive,
              ]}
              onPress={() => setSelectedDay('all')}
            >
              <Text
                style={[
                  styles.pillText,
                  selectedDay === 'all' && styles.pillTextActive,
                ]}
              >
                {lang === 'bn' ? 'সব দিন' : 'All'}
              </Text>
            </TouchableOpacity>
            {daysList.map((d) => {
              const active = selectedDay === d;
              return (
                <TouchableOpacity
                  key={d}
                  style={[styles.dayPill, active && styles.pillBtnActive]}
                  onPress={() => setSelectedDay(d)}
                >
                  <Text
                    style={[styles.pillText, active && styles.pillTextActive]}
                  >
                    {d}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          {/* Module Selector */}
          <Text style={styles.selectorLabel}>
            {lang === 'bn' ? 'হিসাবের খাত' : 'Category'}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pillRow}
          >
            {moduleChips.map((chip) => {
              const active = selectedModule === chip.key;
              return (
                <TouchableOpacity
                  key={chip.key}
                  style={[styles.pillBtn, active && styles.pillBtnActive]}
                  onPress={() => setSelectedModule(chip.key)}
                >
                  <Text
                    style={[styles.pillText, active && styles.pillTextActive]}
                  >
                    {lang === 'bn' ? chip.bn : chip.en}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>

        {/* PDF Download, Print & Send Bar */}
        <View style={styles.pdfBar}>
          <TouchableOpacity
            style={[styles.pdfMainBtn, exportingPdf && styles.disabled]}
            onPress={() => void handleDownloadPdf()}
            disabled={exportingPdf}
          >
            {exportingPdf ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Ionicons name="download-outline" size={17} color="#FFFFFF" />
            )}
            <Text style={styles.pdfMainBtnText}>
              {lang === 'bn' ? 'PDF ডাউনলোড' : 'Download PDF'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.pdfSubBtn, exportingPdf && styles.disabled]}
            onPress={() => void handlePrintPdf()}
            disabled={exportingPdf}
          >
            <Ionicons name="print-outline" size={17} color="#0F172A" />
            <Text style={styles.pdfSubBtnText}>
              {lang === 'bn' ? 'প্রিন্ট' : 'Print'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.pdfSendBtn, exportingPdf && styles.disabled]}
            onPress={() => void handleSendPdf()}
            disabled={exportingPdf}
          >
            <Ionicons name="send-outline" size={17} color="#1D4ED8" />
            <Text style={styles.pdfSendBtnText}>
              {lang === 'bn' ? 'সেন্ড' : 'Send'}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Period Totals Summary */}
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

        {/* Detailed Entries List */}
        <View style={styles.listCard}>
          <View style={styles.listHeader}>
            <Text style={styles.listTitle}>
              {lang === 'bn'
                ? 'লেনদেনের বিস্তারিত বিবরণ'
                : 'Transaction & Record Details'}
            </Text>
            <Text style={styles.listCount}>
              {filteredEntries.length} {lang === 'bn' ? 'টি হিসাব' : 'records'}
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
                  ? 'নির্বাচিত সময়কালের জন্য কোনো হিসাব পাওয়া যায়নি।'
                  : 'No records found for this selection.'}
              </Text>
            </View>
          ) : (
            filteredEntries.map((row) => {
              const modLabel =
                lang === 'bn' ? row.moduleLabelBn : row.moduleLabelEn;
              const amountText =
                row.amount !== null
                  ? formatMoney(row.amount, lang)
                  : row.displayValue;

              return (
                <View key={row.id} style={styles.entryRow}>
                  <View style={{ flex: 1, paddingRight: 8 }}>
                    <Text style={styles.entryTitle} numberOfLines={2}>
                      {row.title}
                    </Text>
                    <Text style={styles.entryMeta}>
                      {modLabel} • {row.dateLabel}
                    </Text>
                  </View>
                  <Text style={styles.entryAmount}>{amountText}</Text>
                </View>
              );
            })
          )}
        </View>
      </ScrollView>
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
    gap: 8,
  },
  filterHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  filterHeading: { fontSize: 13.5, fontWeight: '800', color: '#0F172A' },
  resetLink: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  selectorLabel: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#475569',
    marginTop: 4,
  },
  pillRow: { gap: 6, paddingVertical: 2 },
  pillBtn: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 18,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  dayPill: {
    minWidth: 34,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
    backgroundColor: '#F1F5F9',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  pillBtnActive: { backgroundColor: '#2563EB', borderColor: '#2563EB' },
  pillText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  pillTextActive: { color: '#FFFFFF' },
  pdfBar: {
    flexDirection: 'row',
    gap: 8,
  },
  pdfMainBtn: {
    flex: 1.4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#0F172A',
    paddingVertical: 11,
    borderRadius: 12,
  },
  pdfMainBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12.5 },
  pdfSubBtn: {
    flex: 0.85,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    paddingVertical: 11,
    borderRadius: 12,
  },
  pdfSubBtnText: { color: '#0F172A', fontWeight: '700', fontSize: 12.5 },
  pdfSendBtn: {
    flex: 0.9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    backgroundColor: '#DBEAFE',
    paddingVertical: 11,
    borderRadius: 12,
  },
  pdfSendBtnText: { color: '#1E3A8A', fontWeight: '700', fontSize: 12.5 },
  disabled: { opacity: 0.6 },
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
  listCount: { fontSize: 12, fontWeight: '600', color: '#64748B' },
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
});
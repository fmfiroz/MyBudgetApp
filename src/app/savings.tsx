import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  recordFirebaseModuleLoad,
  saveLocalData,
} from '../utils/firebaseSync';
import { getCombinedIncomeForMonth } from '../utils/incomeSyncHelper';

export type SavingsCategoryType = 'Insurance' | 'DPS' | 'Loan EMI' | 'Others';

const FISCAL_MONTHS = [
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
];

const MONTH_NAME_TO_NUM: Record<string, string> = {
  January: '01',
  February: '02',
  March: '03',
  April: '04',
  May: '05',
  June: '06',
  July: '07',
  August: '08',
  September: '09',
  October: '10',
  November: '11',
  December: '12',
};

interface SavingsPlanItem {
  id: string;
  type: SavingsCategoryType;
  name: string;
  companyName?: string;
  policyNo?: string;
  amount: number;
  startFiscalYear: number;
  startMonthIndex: number;
  durationMonths: number;
  isFailed?: boolean;
  failedFromAbs?: number | null;
  failReason?: string;
}

const SAVINGS_ITEMS_KEY = '@mybudget_savings_plans_v1';
const SAVINGS_MONTH_KEY_PREFIX = '@mybudget_savings_monthly_v1_';

function safeToCents(val: unknown): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Math.round(val * 100) : 0;
  }
  if (typeof val === 'string') {
    const cleaned = val.replace(/[^0-9.-]/g, '');
    if (!cleaned || cleaned === '-' || cleaned === '.') return 0;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
  }
  return 0;
}

function safeFromCents(cents: number): number {
  return Math.round(cents) / 100;
}

function formatMoney(val: number): string {
  const num = Number.isFinite(val) ? val : 0;
  return num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatFiscalYearLabel(startYear: number): string {
  const nextTwoDigits = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${nextTwoDigits}`;
}

function getMonthCalendarYear(month: string, startYear: number): number {
  const idx = FISCAL_MONTHS.indexOf(month);
  return idx >= 0 && idx <= 5 ? startYear : startYear + 1;
}

function getYearMonthForFiscalMonth(month: string, startYear: number): string {
  const calYear = getMonthCalendarYear(month, startYear);
  const mm = MONTH_NAME_TO_NUM[month] || '01';
  return `${calYear}-${mm}`;
}

function getPreviousMonthAndFiscalYear(
  month: string,
  startYear: number
): { prevMonth: string; prevFiscalStartYear: number } {
  const idx = FISCAL_MONTHS.indexOf(month);
  if (idx <= 0) {
    return {
      prevMonth: FISCAL_MONTHS[FISCAL_MONTHS.length - 1],
      prevFiscalStartYear: startYear - 1,
    };
  }
  return {
    prevMonth: FISCAL_MONTHS[idx - 1],
    prevFiscalStartYear: startYear,
  };
}

function getCurrentFiscalMonthName(): string {
  const jsMonth = new Date().getMonth();
  const names = [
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
  return names[jsMonth] || 'November';
}

function getNowFiscalAbs(): number {
  const now = new Date();
  const nowStartYear =
    now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
  const nowMonthName = getCurrentFiscalMonthName();
  const nowMonthIdx = Math.max(0, FISCAL_MONTHS.indexOf(nowMonthName));
  return nowStartYear * 12 + nowMonthIdx;
}

function formatAbsMonthLabel(absMonth: number): string {
  const fy = Math.floor(absMonth / 12);
  const mIdx = ((absMonth % 12) + 12) % 12;
  const mName = FISCAL_MONTHS[mIdx] || 'July';
  const calYear = getMonthCalendarYear(mName, fy);
  return `${mName.slice(0, 3)} ${calYear}`;
}

function getPlanLifecycleInfo(item: SavingsPlanItem) {
  const duration = Math.max(1, Math.floor(Number(item.durationMonths) || 1));
  const startAbs = item.startFiscalYear * 12 + item.startMonthIndex;
  const endAbsExclusive = startAbs + duration;
  const nowAbs = getNowFiscalAbs();

  const isStopped = Boolean(
    item.isFailed && typeof item.failedFromAbs === 'number'
  );
  const isMatured = !isStopped && nowAbs >= endAbsExclusive;
  const isArchive = isStopped || isMatured;

  return {
    duration,
    startAbs,
    endAbsExclusive,
    nowAbs,
    isStopped,
    isMatured,
    isArchive,
  };
}

function getItemStateForMonth(
  item: SavingsPlanItem,
  targetFiscalYear: number,
  targetMonthIndex: number
): {
  activeAmount: number;
  isWithinMeyad: boolean;
  isStoppedAtTarget: boolean;
  installmentNumber: number | null;
} {
  const { duration, startAbs, endAbsExclusive, isStopped } =
    getPlanLifecycleInfo(item);

  const targetAbs = targetFiscalYear * 12 + targetMonthIndex;
  const inScheduledDuration =
    targetAbs >= startAbs && targetAbs < endAbsExclusive;

  const stopCutoffAbs =
    isStopped && typeof item.failedFromAbs === 'number'
      ? item.failedFromAbs
      : null;

  const isStoppedAtTarget =
    stopCutoffAbs !== null && targetAbs >= stopCutoffAbs;

  const isWithinMeyad = inScheduledDuration && !isStoppedAtTarget;
  const amtCents = safeToCents(item.amount);
  const installmentNumber = inScheduledDuration
    ? Math.min(duration, Math.max(1, targetAbs - startAbs + 1))
    : null;

  return {
    activeAmount: isWithinMeyad ? safeFromCents(amtCents) : 0,
    isWithinMeyad,
    isStoppedAtTarget,
    installmentNumber,
  };
}

function computePlanProgress(item: SavingsPlanItem) {
  const { duration, startAbs, endAbsExclusive, nowAbs, isStopped } =
    getPlanLifecycleInfo(item);
  const unitCents = safeToCents(item.amount);

  const stopCutoffAbs =
    isStopped && typeof item.failedFromAbs === 'number'
      ? Math.max(startAbs, Math.min(endAbsExclusive, item.failedFromAbs))
      : null;

  const effectiveNowEndExclusive = Math.min(
    endAbsExclusive,
    Math.max(startAbs, nowAbs + 1),
    stopCutoffAbs !== null ? stopCutoffAbs : endAbsExclusive
  );

  const paidMonths = Math.max(0, effectiveNowEndExclusive - startAbs);
  const paidToDateCents = paidMonths * unitCents;

  const remainingMonths = isStopped
    ? 0
    : Math.max(0, endAbsExclusive - Math.max(startAbs, nowAbs + 1));

  const remainingToPayCents = remainingMonths * unitCents;
  const totalScheduledCents = duration * unitCents;

  return {
    duration,
    paidMonths,
    remainingMonths,
    paidToDate: safeFromCents(paidToDateCents),
    remainingToPay: safeFromCents(remainingToPayCents),
    totalScheduled: safeFromCents(totalScheduledCents),
  };
}

export default function SavingsScreen() {
  const router = useRouter();
  const { width: screenWidth } = useWindowDimensions();

  const isMobileScreen = screenWidth < 768;
  const visibleColumnsCount = isMobileScreen
    ? 2
    : Math.max(4, Math.floor((screenWidth - 215) / 114));
  const rawRightWidth = Math.max(
    200,
    Math.floor(screenWidth - (isMobileScreen ? 136 : 215))
  );
  const monthColWidth = Math.floor(rawRightWidth / visibleColumnsCount);
  const exactRightViewportWidth = monthColWidth * visibleColumnsCount;
  const descColWidth = Math.max(
    152,
    Math.floor(screenWidth) - exactRightViewportWidth
  );

  const gridSnapOffsets = useMemo(() => {
    const maxStartIndex = Math.max(
      0,
      FISCAL_MONTHS.length - visibleColumnsCount
    );
    const offsets: number[] = [];
    for (let i = 0; i <= maxStartIndex; i++) {
      offsets.push(i * monthColWidth);
    }
    return offsets;
  }, [monthColWidth, visibleColumnsCount]);

  const monthScrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(
    null
  );
  const initialScrollDoneRef = useRef<boolean>(false);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [activeGridIndex, setActiveGridIndex] = useState<number>(0);

  const getInitialFiscalStartYear = () => {
    const now = new Date();
    return now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1;
  };

  const [fiscalStartYear, setFiscalStartYear] = useState<number>(
    getInitialFiscalStartYear
  );
  const [plans, setPlans] = useState<SavingsPlanItem[]>([]);
  const [archiveExpanded, setArchiveExpanded] = useState<boolean>(false);
  const [incomeNetByMonth, setIncomeNetByMonth] = useState<{
    [month: string]: number;
  }>(() => {
    const obj: { [month: string]: number } = {};
    FISCAL_MONTHS.forEach((m) => {
      obj[m] = 0;
    });
    return obj;
  });

  // Add Plan Modal State
  const [addModalVisible, setAddModalVisible] = useState<boolean>(false);
  const [selectedType, setSelectedType] =
    useState<SavingsCategoryType>('Insurance');
  const [itemName, setItemName] = useState<string>('');
  const [companyNameInput, setCompanyNameInput] = useState<string>('');
  const [policyNoInput, setPolicyNoInput] = useState<string>('');
  const [amountInput, setAmountInput] = useState<string>('');
  const [meyadMonthsInput, setMeyadMonthsInput] = useState<string>('12');
  const [startMonthName, setStartMonthName] = useState<string>(() =>
    getCurrentFiscalMonthName()
  );

  // Plan Details & Stop From Specific Month Modal State
  const [detailPlanId, setDetailPlanId] = useState<string | null>(null);
  const [selectedStopMonthAbs, setSelectedStopMonthAbs] = useState<number>(
    () => getNowFiscalAbs()
  );
  const [failReasonInput, setFailReasonInput] = useState<string>('');

  // Strict Delete Modal State
  const [deleteTargetPlan, setDeleteTargetPlan] =
    useState<SavingsPlanItem | null>(null);
  const [deleteCheckboxChecked, setDeleteCheckboxChecked] =
    useState<boolean>(false);
  const [deleteConfirmTypedText, setDeleteConfirmTypedText] =
    useState<string>('');

  const fiscalLabel = formatFiscalYearLabel(fiscalStartYear);
  const isLoanEmiSelected = selectedType === 'Loan EMI';

  const activePlans = useMemo(
    () => plans.filter((p) => !getPlanLifecycleInfo(p).isArchive),
    [plans]
  );

  const stoppedOrMaturedPlans = useMemo(
    () => plans.filter((p) => getPlanLifecycleInfo(p).isArchive),
    [plans]
  );

  const selectedDetailPlan = useMemo(
    () => plans.find((p) => p.id === detailPlanId) || null,
    [plans, detailPlanId]
  );

  useEffect(() => {
    if (!selectedDetailPlan) return;
    const info = getPlanLifecycleInfo(selectedDetailPlan);
    setFailReasonInput(selectedDetailPlan.failReason || '');
    if (typeof selectedDetailPlan.failedFromAbs === 'number') {
      setSelectedStopMonthAbs(selectedDetailPlan.failedFromAbs);
    } else {
      const clampedNow = Math.max(
        info.startAbs,
        Math.min(info.endAbsExclusive - 1, info.nowAbs)
      );
      setSelectedStopMonthAbs(clampedNow);
    }
  }, [selectedDetailPlan]);

  const stoppableMonthsList = useMemo(() => {
    if (!selectedDetailPlan) return [];
    const info = getPlanLifecycleInfo(selectedDetailPlan);
    const list: { abs: number; label: string }[] = [];
    for (let abs = info.startAbs; abs < info.endAbsExclusive; abs++) {
      list.push({ abs, label: formatAbsMonthLabel(abs) });
    }
    return list;
  }, [selectedDetailPlan]);

  const syncMonthlySavingsToBudget = useCallback(
    async (startYr: number, planList: SavingsPlanItem[]) => {
      try {
        const affectedFiscalYears = new Set<number>([startYr]);
        planList.forEach((item) => {
          const duration = Math.max(
            1,
            Math.floor(Number(item.durationMonths) || 1)
          );
          const endFiscalYear = Math.floor(
            (item.startFiscalYear * 12 + item.startMonthIndex + duration - 1) /
              12
          );
          for (let yr = item.startFiscalYear; yr <= endFiscalYear; yr++) {
            affectedFiscalYears.add(yr);
          }
        });

        const monthlyUpdates: {
          key: string;
          payload: {
            yearMonth: string;
            totalSavings: number;
            savingsOnly: number;
            loanEmiTotal: number;
          };
        }[] = [];

        affectedFiscalYears.forEach((yr) => {
          for (let mIdx = 0; mIdx < FISCAL_MONTHS.length; mIdx++) {
            const month = FISCAL_MONTHS[mIdx];
            const ym = getYearMonthForFiscalMonth(month, yr);

            let savingsOnlyCents = 0;
            let loanEmiCents = 0;

            for (const item of planList) {
              const st = getItemStateForMonth(item, yr, mIdx);
              const activeCents = safeToCents(st.activeAmount);
              if (item.type === 'Loan EMI') {
                loanEmiCents += activeCents;
              } else {
                savingsOnlyCents += activeCents;
              }
            }

            const totalCombinedCents = savingsOnlyCents + loanEmiCents;

            monthlyUpdates.push({
              key: `${SAVINGS_MONTH_KEY_PREFIX}${ym}`,
              payload: {
                yearMonth: ym,
                totalSavings: safeFromCents(totalCombinedCents),
                savingsOnly: safeFromCents(savingsOnlyCents),
                loanEmiTotal: safeFromCents(loanEmiCents),
              },
            });
          }
        });

        const existingPairs = monthlyUpdates.length
          ? await AsyncStorage.multiGet(monthlyUpdates.map(({ key }) => key))
          : [];
        const existingByKey = new Map(existingPairs);
        const changedUpdates = monthlyUpdates.filter(({ key, payload }) => {
          const existingRaw = existingByKey.get(key);
          if (!existingRaw) return true;

          try {
            const existing = JSON.parse(existingRaw) as {
              yearMonth?: unknown;
              totalSavings?: unknown;
              savingsOnly?: unknown;
              loanEmiTotal?: unknown;
            };
            return !(
              existing.yearMonth === payload.yearMonth &&
              existing.totalSavings !== undefined &&
              existing.savingsOnly !== undefined &&
              existing.loanEmiTotal !== undefined &&
              safeToCents(existing.totalSavings) ===
                safeToCents(payload.totalSavings) &&
              safeToCents(existing.savingsOnly) ===
                safeToCents(payload.savingsOnly) &&
              safeToCents(existing.loanEmiTotal) ===
                safeToCents(payload.loanEmiTotal)
            );
          } catch {
            return true;
          }
        });

        await Promise.all(
          changedUpdates.map(({ key, payload }) =>
            saveLocalData(key, {
              ...payload,
              updatedAt: new Date().toISOString(),
            })
          )
        );
      } catch (e) {
        console.log('Failed to sync monthly savings to budget:', e);
      }
    },
    []
  );

  const loadSavingsData = useCallback(
    async (startYr: number) => {
      try {
        const rawPlans = await AsyncStorage.getItem(SAVINGS_ITEMS_KEY);
        const parsedPlans: SavingsPlanItem[] = rawPlans
          ? (JSON.parse(rawPlans) as SavingsPlanItem[])
          : [];
        const validPlans = Array.isArray(parsedPlans) ? parsedPlans : [];
        setPlans(validPlans);
        recordFirebaseModuleLoad(
          'savings',
          validPlans.length > 0 ? 'loaded' : 'empty',
          validPlans.length > 0,
          validPlans.length
        );

        const netMap: { [month: string]: number } = {};
        for (const month of FISCAL_MONTHS) {
          const { prevMonth, prevFiscalStartYear } =
            getPreviousMonthAndFiscalYear(month, startYr);
          netMap[month] = await getCombinedIncomeForMonth(
            prevMonth,
            prevFiscalStartYear
          );
        }
        setIncomeNetByMonth(netMap);

        await syncMonthlySavingsToBudget(startYr, validPlans);
      } catch (e) {
        recordFirebaseModuleLoad('savings', 'error', null, null);
        console.log('Failed to load savings page:', e);
      }
    },
    [syncMonthlySavingsToBudget]
  );

  useEffect(() => {
    void loadSavingsData(fiscalStartYear);
  }, [fiscalStartYear, loadSavingsData]);

  const snapToGridIndex = useCallback(
    (targetIdx: number, animated = true) => {
      const maxStartIndex = Math.max(
        0,
        FISCAL_MONTHS.length - visibleColumnsCount
      );
      const clampedIdx = Math.max(0, Math.min(maxStartIndex, targetIdx));
      setActiveGridIndex(clampedIdx);
      monthScrollRef.current?.scrollTo({
        x: clampedIdx * monthColWidth,
        animated,
      });
    },
    [monthColWidth, visibleColumnsCount]
  );

  useEffect(() => {
    if (!initialScrollDoneRef.current && monthColWidth > 0) {
      initialScrollDoneRef.current = true;
      const curMonth = getCurrentFiscalMonthName();
      const idx = FISCAL_MONTHS.indexOf(curMonth);
      if (idx >= 0) {
        setTimeout(() => {
          snapToGridIndex(idx, false);
        }, 60);
      }
    }
  }, [monthColWidth, snapToGridIndex]);

  const handleJumpToCurrentMonth = () => {
    const curMonth = getCurrentFiscalMonthName();
    const idx = FISCAL_MONTHS.indexOf(curMonth);
    if (idx >= 0) {
      snapToGridIndex(idx, true);
    }
  };

  const scheduleGridSnapFromOffset = useCallback(
    (offsetX: number) => {
      if (snapTimerRef.current) {
        clearTimeout(snapTimerRef.current);
      }
      snapTimerRef.current = setTimeout(() => {
        if (monthColWidth <= 0) return;
        const maxStartIndex = Math.max(
          0,
          FISCAL_MONTHS.length - visibleColumnsCount
        );
        const rawRatio = offsetX / monthColWidth;
        const targetIdx = Math.max(
          0,
          Math.min(maxStartIndex, Math.round(rawRatio))
        );
        setActiveGridIndex(targetIdx);

        const exactTargetX = targetIdx * monthColWidth;
        if (Math.abs(offsetX - exactTargetX) > 0.5) {
          monthScrollRef.current?.scrollTo({
            x: exactTargetX,
            animated: true,
          });
        }
      }, 90);
    },
    [monthColWidth, visibleColumnsCount]
  );

  const handleGridScroll = (event: any) => {
    const offsetX = event?.nativeEvent?.contentOffset?.x || 0;
    scheduleGridSnapFromOffset(offsetX);
  };

  const handleGridScrollEnd = (event: any) => {
    const offsetX = event?.nativeEvent?.contentOffset?.x || 0;
    scheduleGridSnapFromOffset(offsetX);
  };

  useEffect(() => {
    return () => {
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current);
    };
  }, []);

  const handleAddSavingsPlan = async () => {
    const cleanName = itemName.trim();
    const cleanCompany = companyNameInput.trim();
    const cleanPolicy = policyNoInput.trim();
    const amtCents = safeToCents(amountInput);
    const meyad = Math.max(
      1,
      parseInt(meyadMonthsInput.replace(/[^0-9]/g, ''), 10) || 1
    );

    if (!cleanName) {
      Alert.alert(
        'তথ্য অসম্পূর্ণ',
        'Savings / Policy / Loan EMI-এর নাম লিখুন।'
      );
      return;
    }
    if (amtCents <= 0) {
      Alert.alert('সঠিক পরিমাণ দিন', 'Amount ০-এর বেশি হতে হবে।');
      return;
    }

    try {
      const sIdx = Math.max(0, FISCAL_MONTHS.indexOf(startMonthName));
      const newPlan: SavingsPlanItem = {
        id: `sav-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        type: selectedType,
        name: cleanName,
        companyName: cleanCompany || undefined,
        policyNo: cleanPolicy || undefined,
        amount: safeFromCents(amtCents),
        startFiscalYear: fiscalStartYear,
        startMonthIndex: sIdx,
        durationMonths: meyad,
        isFailed: false,
        failedFromAbs: null,
      };

      const nextPlans = [...plans, newPlan];
      setPlans(nextPlans);
      await saveLocalData(SAVINGS_ITEMS_KEY, nextPlans);
      await syncMonthlySavingsToBudget(fiscalStartYear, nextPlans);

      setItemName('');
      setCompanyNameInput('');
      setPolicyNoInput('');
      setAmountInput('');
      setMeyadMonthsInput('12');
      setAddModalVisible(false);
    } catch (e) {
      console.log('Failed to save new savings plan:', e);
      Alert.alert('ত্রুটি', 'সেভিংস প্ল্যান সেভ করা যায়নি।');
    }
  };

  const handleStopPlanNow = async (plan: SavingsPlanItem) => {
    const info = getPlanLifecycleInfo(plan);
    const clampedStopAbs = Math.max(
      info.startAbs,
      Math.min(info.endAbsExclusive - 1, selectedStopMonthAbs)
    );
    const stopLabel = formatAbsMonthLabel(clampedStopAbs);

    const nextPlans = plans.map((p) => {
      if (p.id !== plan.id) return p;
      return {
        ...p,
        isFailed: true,
        failedFromAbs: clampedStopAbs,
        failReason: failReasonInput.trim() || `${stopLabel} থেকে বন্ধ`,
      };
    });

    setPlans(nextPlans);
    setDetailPlanId(null);
    setArchiveExpanded(true);
    await saveLocalData(SAVINGS_ITEMS_KEY, nextPlans);
    await syncMonthlySavingsToBudget(fiscalStartYear, nextPlans);
  };

  const handleResumePlan = async (plan: SavingsPlanItem) => {
    const nextPlans = plans.map((p) => {
      if (p.id !== plan.id) return p;
      return {
        ...p,
        isFailed: false,
        failedFromAbs: null,
        failReason: undefined,
      };
    });

    setPlans(nextPlans);
    setDetailPlanId(null);
    await saveLocalData(SAVINGS_ITEMS_KEY, nextPlans);
    await syncMonthlySavingsToBudget(fiscalStartYear, nextPlans);
  };

  const openStrictDeleteModal = (plan: SavingsPlanItem) => {
    setDetailPlanId(null);
    setDeleteTargetPlan(plan);
    setDeleteCheckboxChecked(false);
    setDeleteConfirmTypedText('');
  };

  const isDeleteConditionMet = useMemo(() => {
    if (!deleteTargetPlan || !deleteCheckboxChecked) return false;
    const typed = deleteConfirmTypedText.trim().toLowerCase();
    const targetNameLower = deleteTargetPlan.name.trim().toLowerCase();
    return (
      typed === 'delete' ||
      (targetNameLower.length > 0 && typed === targetNameLower)
    );
  }, [deleteTargetPlan, deleteCheckboxChecked, deleteConfirmTypedText]);

  const handleConfirmStrictDelete = async () => {
    if (!deleteTargetPlan || !isDeleteConditionMet) return;
    try {
      const remaining = plans.filter((p) => p.id !== deleteTargetPlan.id);
      setPlans(remaining);
      await saveLocalData(SAVINGS_ITEMS_KEY, remaining);
      await syncMonthlySavingsToBudget(fiscalStartYear, remaining);
      setDeleteTargetPlan(null);
      setDeleteCheckboxChecked(false);
      setDeleteConfirmTypedText('');
    } catch (e) {
      console.log('Failed to delete savings plan:', e);
      Alert.alert('ত্রুটি', 'ডিলিট করা যায়নি।');
    }
  };

  const monthlySummary = useMemo(() => {
    const map: {
      [month: string]: {
        incomeNet: number;
        totalSavingsOnly: number;
        totalLoanEmi: number;
        totalDeductions: number;
        balanceAfterSavings: number;
      };
    } = {};

    FISCAL_MONTHS.forEach((month, mIdx) => {
      const incCents = safeToCents(incomeNetByMonth[month]);
      let savOnlyCents = 0;
      let loanEmiCents = 0;

      plans.forEach((item) => {
        const st = getItemStateForMonth(item, fiscalStartYear, mIdx);
        const amtCents = safeToCents(st.activeAmount);
        if (item.type === 'Loan EMI') {
          loanEmiCents += amtCents;
        } else {
          savOnlyCents += amtCents;
        }
      });

      const totalDedCents = savOnlyCents + loanEmiCents;
      const remCents = incCents - totalDedCents;

      map[month] = {
        incomeNet: safeFromCents(incCents),
        totalSavingsOnly: safeFromCents(savOnlyCents),
        totalLoanEmi: safeFromCents(loanEmiCents),
        totalDeductions: safeFromCents(totalDedCents),
        balanceAfterSavings: safeFromCents(remCents),
      };
    });

    return map;
  }, [incomeNetByMonth, plans, fiscalStartYear]);

  const renderMonthCellsForPlan = (plan: SavingsPlanItem) => {
    const isLoan = plan.type === 'Loan EMI';
    const duration = Math.max(1, Math.floor(Number(plan.durationMonths) || 1));

    return FISCAL_MONTHS.map((month, mIdx) => {
      const st = getItemStateForMonth(plan, fiscalStartYear, mIdx);
      const statusLabel = st.isStoppedAtTarget
        ? 'Stopped'
        : st.isWithinMeyad && st.installmentNumber !== null
          ? `${st.installmentNumber}/${duration}`
          : 'Ended';

      return (
        <View
          key={month}
          style={[
            styles.cell,
            { width: monthColWidth },
            st.isStoppedAtTarget && styles.failedCellBg,
            !st.isStoppedAtTarget &&
              st.isWithinMeyad &&
              (isLoan ? styles.activeLoanCellBg : styles.activeSavingsCellBg),
            !st.isStoppedAtTarget && !st.isWithinMeyad && styles.inactiveCellBg,
          ]}
        >
          <Text
            style={[
              styles.cellAmountText,
              st.isStoppedAtTarget && { color: '#B91C1C' },
              !st.isStoppedAtTarget &&
                isLoan &&
                st.isWithinMeyad && { color: '#9A3412' },
              !st.isStoppedAtTarget && !st.isWithinMeyad && { color: '#94A3B8' },
            ]}
          >
            {st.activeAmount > 0 ? formatMoney(st.activeAmount) : '0.00'}
          </Text>
          <Text
            style={[
              styles.meyadTagText,
              st.isStoppedAtTarget
                ? { color: '#DC2626' }
                : st.isWithinMeyad
                  ? { color: isLoan ? '#C2410C' : '#15803D' }
                  : { color: '#64748B' },
            ]}
          >
            {statusLabel}
          </Text>
        </View>
      );
    });
  };

  const detailProgress = useMemo(
    () => (selectedDetailPlan ? computePlanProgress(selectedDetailPlan) : null),
    [selectedDetailPlan]
  );

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color="#1E293B" />
        </TouchableOpacity>

        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>
            Savings &amp; Loan EMI ({fiscalLabel})
          </Text>
          <Text style={styles.headerSub} numberOfLines={1}>
            Prev Month Income → Next Month • Net - (Savings + EMI)
          </Text>
        </View>

        <TouchableOpacity
          style={styles.nowBtn}
          onPress={handleJumpToCurrentMonth}
        >
          <Text style={styles.nowBtnText}>Now</Text>
        </TouchableOpacity>

        <View style={styles.yearBox}>
          <TouchableOpacity onPress={() => setFiscalStartYear((y) => y - 1)}>
            <Ionicons name="chevron-back" size={18} color="#2563EB" />
          </TouchableOpacity>
          <Text style={styles.yearText}>{fiscalLabel}</Text>
          <TouchableOpacity onPress={() => setFiscalStartYear((y) => y + 1)}>
            <Ionicons name="chevron-forward" size={18} color="#2563EB" />
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.actionBar}>
        <TouchableOpacity
          style={styles.addBtn}
          onPress={() => {
            setStartMonthName(getCurrentFiscalMonthName());
            setAddModalVisible(true);
          }}
        >
          <Ionicons name="add-circle-outline" size={17} color="#FFFFFF" />
          <Text style={styles.addBtnText}>
            + Add Savings / Policy / Loan EMI
          </Text>
        </TouchableOpacity>

        <View style={styles.gridStepGroup}>
          <TouchableOpacity
            style={styles.gridStepBtn}
            onPress={() => snapToGridIndex(activeGridIndex - 1, true)}
          >
            <Ionicons name="chevron-back" size={16} color="#1E3A8A" />
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.gridStepBtn}
            onPress={() => snapToGridIndex(activeGridIndex + 1, true)}
          >
            <Ionicons name="chevron-forward" size={16} color="#1E3A8A" />
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView
        style={styles.verticalScroll}
        contentContainerStyle={{ paddingBottom: 28 }}
      >
        <View style={styles.sheetWrapper}>
          <View style={[styles.fixedColumn, { width: descColWidth }]}>
            <View style={[styles.headerCell, { width: descColWidth }]}>
              <Text style={styles.headerCellText}>Savings / Loan EMI</Text>
            </View>

            <View
              style={[
                styles.summaryCell,
                styles.incomeNetBg,
                { width: descColWidth },
              ]}
            >
              <Text
                style={[styles.summaryTitle, { color: '#1E3A8A' }]}
                numberOfLines={1}
              >
                Income (Prev Mo)
              </Text>
            </View>

            <View
              style={[
                styles.summaryCell,
                styles.totalSavingsBg,
                { width: descColWidth },
              ]}
            >
              <Text
                style={[styles.summaryTitle, { color: '#B91C1C' }]}
                numberOfLines={1}
              >
                Savings (-)
              </Text>
            </View>

            <View
              style={[
                styles.summaryCell,
                styles.totalLoanEmiBg,
                { width: descColWidth },
              ]}
            >
              <Text
                style={[styles.summaryTitle, { color: '#C2410C' }]}
                numberOfLines={1}
              >
                Loan EMI (-)
              </Text>
            </View>

            <View
              style={[
                styles.summaryCell,
                styles.balanceAfterBg,
                { width: descColWidth },
              ]}
            >
              <Text
                style={[styles.summaryTitle, { color: '#15803D' }]}
                numberOfLines={1}
              >
                Net Balance
              </Text>
            </View>

            {activePlans.length === 0 ? (
              <View style={[styles.emptyFixedBox, { width: descColWidth }]}>
                <Text style={styles.emptyFixedText}>
                  কোনো সক্রিয় সেভিংস বা Loan EMI নেই। উপরে + Add দিয়ে যোগ করুন।
                </Text>
              </View>
            ) : (
              activePlans.map((plan) => {
                const isLoan = plan.type === 'Loan EMI';
                const prog = computePlanProgress(plan);
                const policyLabel = plan.policyNo
                  ? `Policy No: ${plan.policyNo}`
                  : isLoan
                    ? 'Policy No: —'
                    : 'Policy No: —';

                return (
                  <TouchableOpacity
                    key={plan.id}
                    activeOpacity={0.75}
                    onPress={() => setDetailPlanId(plan.id)}
                    style={[
                      styles.descCell,
                      isLoan && styles.loanDescCellBg,
                      { width: descColWidth },
                    ]}
                  >
                    <View style={{ flex: 1, marginRight: 4 }}>
                      <Text
                        style={[
                          styles.descTitle,
                          isLoan && { color: '#9A3412' },
                        ]}
                        numberOfLines={1}
                      >
                        {plan.name}
                      </Text>
                      <Text style={styles.descMeta} numberOfLines={1}>
                        {policyLabel}
                      </Text>
                      <Text style={styles.descMeta} numberOfLines={1}>
                        জমা: {formatMoney(prog.paidToDate)} • বাকি:{' '}
                        {formatMoney(prog.remainingToPay)}
                      </Text>
                    </View>

                    <TouchableOpacity
                      onPress={() => openStrictDeleteModal(plan)}
                      style={styles.deleteIconBtn}
                      accessibilityLabel="Delete item"
                    >
                      <Ionicons
                        name="trash-outline"
                        size={15}
                        color="#DC2626"
                      />
                    </TouchableOpacity>
                  </TouchableOpacity>
                );
              })
            )}
          </View>

          <View style={{ width: exactRightViewportWidth, overflow: 'hidden' }}>
            <ScrollView
              ref={monthScrollRef}
              horizontal
              showsHorizontalScrollIndicator={false}
              snapToOffsets={gridSnapOffsets}
              snapToAlignment="start"
              decelerationRate="fast"
              disableIntervalMomentum={true}
              scrollEventThrottle={16}
              onScroll={handleGridScroll}
              onMomentumScrollEnd={handleGridScrollEnd}
              onScrollEndDrag={handleGridScrollEnd}
            >
              <View>
                <View style={styles.row}>
                  {FISCAL_MONTHS.map((month) => {
                    const calYear = getMonthCalendarYear(
                      month,
                      fiscalStartYear
                    );
                    const isCurrent = month === getCurrentFiscalMonthName();
                    return (
                      <View
                        key={month}
                        style={[
                          styles.headerCell,
                          { width: monthColWidth },
                          isCurrent && styles.currentMonthHeader,
                        ]}
                      >
                        <Text style={styles.headerCellText} numberOfLines={1}>
                          {month.slice(0, 3)} {String(calYear).slice(-2)}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                <View style={styles.row}>
                  {FISCAL_MONTHS.map((month) => {
                    const { prevMonth } = getPreviousMonthAndFiscalYear(
                      month,
                      fiscalStartYear
                    );
                    return (
                      <View
                        key={month}
                        style={[
                          styles.summaryCell,
                          styles.incomeNetBg,
                          { width: monthColWidth },
                        ]}
                      >
                        <Text
                          style={[styles.summaryValue, { color: '#1E3A8A' }]}
                        >
                          {formatMoney(monthlySummary[month]?.incomeNet || 0)}
                        </Text>
                        <Text style={styles.prevMonthHintText}>
                          from {prevMonth.slice(0, 3)}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                <View style={styles.row}>
                  {FISCAL_MONTHS.map((month) => (
                    <View
                      key={month}
                      style={[
                        styles.summaryCell,
                        styles.totalSavingsBg,
                        { width: monthColWidth },
                      ]}
                    >
                      <Text style={[styles.summaryValue, { color: '#B91C1C' }]}>
                        -
                        {formatMoney(
                          monthlySummary[month]?.totalSavingsOnly || 0
                        )}
                      </Text>
                    </View>
                  ))}
                </View>

                <View style={styles.row}>
                  {FISCAL_MONTHS.map((month) => (
                    <View
                      key={month}
                      style={[
                        styles.summaryCell,
                        styles.totalLoanEmiBg,
                        { width: monthColWidth },
                      ]}
                    >
                      <Text style={[styles.summaryValue, { color: '#C2410C' }]}>
                        -{formatMoney(monthlySummary[month]?.totalLoanEmi || 0)}
                      </Text>
                    </View>
                  ))}
                </View>

                <View style={styles.row}>
                  {FISCAL_MONTHS.map((month) => {
                    const bal = monthlySummary[month]?.balanceAfterSavings || 0;
                    return (
                      <View
                        key={month}
                        style={[
                          styles.summaryCell,
                          styles.balanceAfterBg,
                          { width: monthColWidth },
                        ]}
                      >
                        <Text
                          style={[
                            styles.summaryValue,
                            { color: bal >= 0 ? '#15803D' : '#B91C1C' },
                          ]}
                        >
                          {formatMoney(bal)}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {activePlans.length === 0 ? (
                  <View
                    style={[
                      styles.emptyGridBox,
                      { width: monthColWidth * FISCAL_MONTHS.length },
                    ]}
                  >
                    <Text style={styles.emptyFixedText}>—</Text>
                  </View>
                ) : (
                  activePlans.map((plan) => (
                    <View key={plan.id} style={styles.row}>
                      {renderMonthCellsForPlan(plan)}
                    </View>
                  ))
                )}
              </View>
            </ScrollView>
          </View>
        </View>

        {/* রেসপন্সিভ বন্ধ ও ম্যাচিউর্ড তালিকা */}
        <View style={styles.responsiveArchiveWrap}>
          <TouchableOpacity
            style={styles.responsiveArchiveHeader}
            onPress={() => setArchiveExpanded((prev) => !prev)}
            accessibilityLabel="বন্ধ ও ম্যাচিউর্ড সেভিংস দেখুন"
          >
            <Text style={styles.responsiveArchiveTitle}>
              বন্ধ ও ম্যাচিউর্ড তালিকা ({stoppedOrMaturedPlans.length})
            </Text>
            <Ionicons
              name={archiveExpanded ? 'chevron-up' : 'chevron-down'}
              size={18}
              color="#1E293B"
            />
          </TouchableOpacity>

          {archiveExpanded && (
            <View style={styles.responsiveArchiveList}>
              {stoppedOrMaturedPlans.length === 0 ? (
                <Text style={styles.emptyFixedText}>
                  কোনো বন্ধ বা ম্যাচিউর্ড সেভিংস/পলিসি নেই।
                </Text>
              ) : (
                stoppedOrMaturedPlans.map((plan) => {
                  const info = getPlanLifecycleInfo(plan);
                  const prog = computePlanProgress(plan);
                  const badgeText = info.isStopped
                    ? `বন্ধ (${
                        typeof plan.failedFromAbs === 'number'
                          ? formatAbsMonthLabel(plan.failedFromAbs)
                          : ''
                      })`
                    : 'Matured';

                  return (
                    <TouchableOpacity
                      key={plan.id}
                      style={styles.responsiveArchiveRow}
                      activeOpacity={0.75}
                      onPress={() => setDetailPlanId(plan.id)}
                    >
                      <View style={styles.archiveRowMain}>
                        <View style={styles.descTitleRow}>
                          <Text style={styles.archiveItemName} numberOfLines={1}>
                            {plan.name}
                          </Text>
                          <View
                            style={[
                              styles.statusPill,
                              info.isStopped
                                ? styles.stoppedPill
                                : styles.maturedPill,
                            ]}
                          >
                            <Text
                              style={[
                                styles.statusPillText,
                                info.isStopped
                                  ? { color: '#991B1B' }
                                  : { color: '#1E40AF' },
                              ]}
                            >
                              {badgeText}
                            </Text>
                          </View>
                        </View>

                        <Text style={styles.archiveMetaText} numberOfLines={1}>
                          কিস্তি: {prog.paidMonths}/{prog.duration} • জমা:{' '}
                          {formatMoney(prog.paidToDate)} • বাকি:{' '}
                          {formatMoney(prog.remainingToPay)}
                        </Text>
                        {plan.failReason ? (
                          <Text style={styles.archiveReasonText} numberOfLines={1}>
                            নোট: {plan.failReason}
                          </Text>
                        ) : null}
                      </View>

                      <TouchableOpacity
                        onPress={() => openStrictDeleteModal(plan)}
                        style={styles.deleteIconBtn}
                        accessibilityLabel="Delete archived item"
                      >
                        <Ionicons
                          name="trash-outline"
                          size={16}
                          color="#DC2626"
                        />
                      </TouchableOpacity>
                    </TouchableOpacity>
                  );
                })
              )}
            </View>
          )}
        </View>
      </ScrollView>

      <Modal
        visible={Boolean(selectedDetailPlan)}
        transparent
        animationType="fade"
        onRequestClose={() => setDetailPlanId(null)}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {selectedDetailPlan?.name} ({selectedDetailPlan?.type})
            </Text>

            {selectedDetailPlan && detailProgress && (
              <View style={styles.detailCardBox}>
                {selectedDetailPlan.policyNo ? (
                  <Text style={styles.detailLine}>
                    Policy No: {selectedDetailPlan.policyNo}
                  </Text>
                ) : null}
                <Text style={styles.detailLine}>
                  কিস্তি: {formatMoney(selectedDetailPlan.amount)} Tk. • কিস্তির
                  সংখ্যা: {detailProgress.paidMonths}/{detailProgress.duration}
                </Text>
                <Text
                  style={[
                    styles.detailLine,
                    { color: '#15803D', fontWeight: '700' },
                  ]}
                >
                  বর্তমান পর্যন্ত জমা: {formatMoney(detailProgress.paidToDate)}{' '}
                  Tk.
                </Text>
                <Text
                  style={[
                    styles.detailLine,
                    { color: '#B45309', fontWeight: '700' },
                  ]}
                >
                  আর কত দিতে হবে: {formatMoney(detailProgress.remainingToPay)}{' '}
                  Tk. ({detailProgress.remainingMonths} কিস্তি বাকি)
                </Text>

                {selectedDetailPlan.isFailed &&
                  typeof selectedDetailPlan.failedFromAbs === 'number' && (
                    <Text
                      style={[
                        styles.detailLine,
                        { color: '#B91C1C', fontWeight: '700' },
                      ]}
                    >
                      বন্ধ হয়েছে:{' '}
                      {formatAbsMonthLabel(selectedDetailPlan.failedFromAbs)}{' '}
                      মাস থেকে
                    </Text>
                  )}
              </View>
            )}

            {selectedDetailPlan && (
              <>
                <Text style={styles.inputLabel}>
                  কোন মাস থেকে বন্ধ করতে চান?
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={{ marginBottom: 6 }}
                >
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    {stoppableMonthsList.map((mObj) => {
                      const activeStop = selectedStopMonthAbs === mObj.abs;
                      return (
                        <TouchableOpacity
                          key={mObj.abs}
                          onPress={() => setSelectedStopMonthAbs(mObj.abs)}
                          style={[
                            styles.monthChip,
                            activeStop && styles.stopMonthChipActive,
                          ]}
                        >
                          <Text
                            style={[
                              styles.monthChipText,
                              activeStop && styles.monthChipTextActive,
                            ]}
                          >
                            {mObj.label}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </ScrollView>

                <Text style={styles.inputLabel}>কারণ / নোট (ঐচ্ছিক)</Text>
                <TextInput
                  style={styles.modalInput}
                  placeholder="যেমন: এই মাস থেকে আর দেওয়া হচ্ছে না"
                  value={failReasonInput}
                  onChangeText={setFailReasonInput}
                />

                <TouchableOpacity
                  style={styles.failActionBtn}
                  onPress={() => void handleStopPlanNow(selectedDetailPlan)}
                >
                  <Ionicons
                    name="stop-circle-outline"
                    size={18}
                    color="#FFFFFF"
                  />
                  <Text style={styles.failActionBtnText}>
                    {formatAbsMonthLabel(selectedStopMonthAbs)} থেকে বন্ধ করুন
                  </Text>
                </TouchableOpacity>

                {selectedDetailPlan.isFailed && (
                  <TouchableOpacity
                    style={styles.resumeActionBtn}
                    onPress={() => void handleResumePlan(selectedDetailPlan)}
                  >
                    <Ionicons
                      name="play-circle-outline"
                      size={18}
                      color="#FFFFFF"
                    />
                    <Text style={styles.failActionBtnText}>
                      পুনরায় চালু করুন
                    </Text>
                  </TouchableOpacity>
                )}
              </>
            )}

            <View style={styles.modalButtons}>
              {selectedDetailPlan && (
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: '#FEE2E2' }]}
                  onPress={() => openStrictDeleteModal(selectedDetailPlan)}
                >
                  <Text style={{ color: '#B91C1C', fontWeight: '700' }}>
                    Delete
                  </Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => setDetailPlanId(null)}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>
                  বন্ধ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={addModalVisible} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              নতুন Savings / Policy / Loan EMI যুক্ত করুন
            </Text>

            <Text style={styles.inputLabel}>ধরন (Type)</Text>
            <View style={styles.typeRow}>
              {(
                [
                  'Insurance',
                  'DPS',
                  'Loan EMI',
                  'Others',
                ] as SavingsCategoryType[]
              ).map((tp) => (
                <TouchableOpacity
                  key={tp}
                  style={[
                    styles.typeChip,
                    selectedType === tp &&
                      (tp === 'Loan EMI'
                        ? styles.typeChipLoanActive
                        : styles.typeChipActive),
                  ]}
                  onPress={() => setSelectedType(tp)}
                >
                  <Text
                    style={[
                      styles.typeChipText,
                      selectedType === tp && styles.typeChipTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    {tp}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.inputLabel}>
              {isLoanEmiSelected
                ? 'Loan / EMI Name *'
                : 'Savings / Policy / Scheme Name *'}
            </Text>
            <TextInput
              style={styles.modalInput}
              placeholder={
                isLoanEmiSelected
                  ? 'e.g. Home Loan, Bike Loan, Personal Loan...'
                  : 'e.g. Jibon Bima Policy, Monthly DPS...'
              }
              value={itemName}
              onChangeText={setItemName}
            />

            <Text style={styles.inputLabel}>
              {isLoanEmiSelected
                ? 'Bank / Lender Name (Optional)'
                : 'Company Name (Optional)'}
            </Text>
            <TextInput
              style={styles.modalInput}
              placeholder={
                isLoanEmiSelected
                  ? 'e.g. Sonali Bank, DBBL, BRAC Bank (ঐচ্ছিক)'
                  : 'e.g. MetLife, DBBL, Islami Bank (ঐচ্ছিক)'
              }
              value={companyNameInput}
              onChangeText={setCompanyNameInput}
            />

            <View style={{ flexDirection: 'row', gap: 10 }}>
              <View style={{ flex: 1.2 }}>
                <Text style={styles.inputLabel}>
                  {isLoanEmiSelected ? 'Loan A/C No.' : 'Policy No.'}
                </Text>
                <TextInput
                  style={styles.modalInput}
                  placeholder={
                    isLoanEmiSelected ? 'e.g. LN-45821' : 'e.g. POL-984512'
                  }
                  value={policyNoInput}
                  onChangeText={setPolicyNoInput}
                />
              </View>

              <View style={{ flex: 1 }}>
                <Text style={styles.inputLabel}>
                  {isLoanEmiSelected ? 'Monthly EMI (Tk.) *' : 'Amount (Tk.) *'}
                </Text>
                <TextInput
                  style={styles.modalInput}
                  keyboardType="numeric"
                  placeholder="0.00"
                  value={amountInput}
                  onChangeText={setAmountInput}
                />
              </View>
            </View>

            <View
              style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}
            >
              <View style={{ flex: 0.85 }}>
                <Text style={styles.inputLabel}>
                  {isLoanEmiSelected ? 'কিস্তি (মাস)' : 'মেয়াদ (মাস)'}
                </Text>
                <TextInput
                  style={styles.modalInput}
                  keyboardType="numeric"
                  placeholder="12"
                  value={meyadMonthsInput}
                  onChangeText={setMeyadMonthsInput}
                />
              </View>

              <View style={{ flex: 1.35 }}>
                <Text style={styles.inputLabel}>শুরুর মাস</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={{ marginBottom: 6 }}
                >
                  <View style={{ flexDirection: 'row', gap: 5 }}>
                    {FISCAL_MONTHS.map((m) => (
                      <TouchableOpacity
                        key={m}
                        onPress={() => setStartMonthName(m)}
                        style={[
                          styles.monthChip,
                          startMonthName === m && styles.monthChipActive,
                        ]}
                      >
                        <Text
                          style={[
                            styles.monthChipText,
                            startMonthName === m && styles.monthChipTextActive,
                          ]}
                        >
                          {m.slice(0, 3)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </ScrollView>
              </View>
            </View>

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => setAddModalVisible(false)}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>
                  Cancel
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalBtn,
                  {
                    backgroundColor: isLoanEmiSelected ? '#EA580C' : '#16A34A',
                  },
                ]}
                onPress={() => void handleAddSavingsPlan()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '600' }}>
                  Save
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={Boolean(deleteTargetPlan)} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <Text style={[styles.modalTitle, { color: '#B91C1C' }]}>
              কঠিন ডিলিট নিশ্চিতকরণ (Strict Delete)
            </Text>

            {deleteTargetPlan && (
              <View style={styles.deleteSummaryBox}>
                <Text style={styles.deletePlanName}>
                  Name: {deleteTargetPlan.name} ({deleteTargetPlan.type})
                </Text>
                {deleteTargetPlan.companyName ? (
                  <Text style={styles.deletePlanSub}>
                    {deleteTargetPlan.type === 'Loan EMI'
                      ? 'Bank/Lender'
                      : 'Company'}
                    : {deleteTargetPlan.companyName}
                  </Text>
                ) : null}
                {deleteTargetPlan.policyNo ? (
                  <Text style={styles.deletePlanSub}>
                    {deleteTargetPlan.type === 'Loan EMI'
                      ? 'Loan A/C'
                      : 'Policy No.'}
                    : {deleteTargetPlan.policyNo}
                  </Text>
                ) : null}
                <Text style={styles.deletePlanSub}>
                  Amount: {formatMoney(deleteTargetPlan.amount)} Tk. • Meyad:{' '}
                  {deleteTargetPlan.durationMonths} months
                </Text>
              </View>
            )}

            <TouchableOpacity
              style={styles.strictCheckRow}
              onPress={() => setDeleteCheckboxChecked((prev) => !prev)}
            >
              <Ionicons
                name={deleteCheckboxChecked ? 'checkbox' : 'square-outline'}
                size={22}
                color="#DC2626"
              />
              <Text style={styles.strictCheckText}>
                আমি বুঝতে পারছি যে মেয়াদ শেষে বা ডিলিট করলে এই রেকর্ডটি
                স্থায়ীভাবে মুছে যাবে।
              </Text>
            </TouchableOpacity>

            <Text style={styles.inputLabel}>
              নিশ্চিত করতে &ldquo;{deleteTargetPlan?.name}&rdquo; অথবা
              &ldquo;DELETE&rdquo; লিখুন:
            </Text>
            <TextInput
              style={styles.modalInput}
              placeholder='Type "DELETE" or exact name'
              value={deleteConfirmTypedText}
              onChangeText={setDeleteConfirmTypedText}
              autoCapitalize="none"
            />

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => {
                  setDeleteTargetPlan(null);
                  setDeleteCheckboxChecked(false);
                  setDeleteConfirmTypedText('');
                }}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>
                  Cancel
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                disabled={!isDeleteConditionMet}
                style={[
                  styles.modalBtn,
                  {
                    backgroundColor: isDeleteConditionMet
                      ? '#DC2626'
                      : '#FCA5A5',
                  },
                ]}
                onPress={() => void handleConfirmStrictDelete()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
                  Permanent Delete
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
  safeArea: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    paddingTop: Platform.OS === 'android' ? 28 : 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    gap: 5,
  },
  backBtn: {
    padding: 3,
  },
  headerTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#0F172A',
  },
  headerSub: {
    fontSize: 10,
    color: '#64748B',
  },
  nowBtn: {
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 7,
    paddingVertical: 5,
    borderRadius: 6,
  },
  nowBtnText: {
    color: '#15803D',
    fontWeight: '700',
    fontSize: 11,
  },
  yearBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 6,
    paddingVertical: 5,
    borderRadius: 7,
    gap: 2,
  },
  yearText: {
    fontWeight: '700',
    color: '#1E40AF',
    fontSize: 12,
  },
  actionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    gap: 8,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  addBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 8,
    borderRadius: 8,
    gap: 5,
  },
  addBtnText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 12,
  },
  gridStepGroup: {
    flexDirection: 'row',
    gap: 4,
  },
  gridStepBtn: {
    width: 30,
    height: 32,
    borderRadius: 7,
    backgroundColor: '#DBEAFE',
    alignItems: 'center',
    justifyContent: 'center',
  },
  verticalScroll: {
    flex: 1,
  },
  sheetWrapper: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
  },
  fixedColumn: {
    borderRightWidth: 2,
    borderRightColor: '#94A3B8',
    backgroundColor: '#FFFFFF',
    zIndex: 10,
  },
  row: {
    flexDirection: 'row',
  },
  headerCell: {
    height: 42,
    backgroundColor: '#1E293B',
    justifyContent: 'center',
    alignItems: 'center',
    borderRightWidth: 1,
    borderRightColor: '#334155',
    paddingHorizontal: 4,
  },
  currentMonthHeader: {
    backgroundColor: '#1D4ED8',
  },
  headerCellText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 11.5,
    textAlign: 'center',
  },
  summaryCell: {
    height: 44,
    justifyContent: 'center',
    paddingHorizontal: 6,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#94A3B8',
  },
  incomeNetBg: {
    backgroundColor: '#DBEAFE',
  },
  totalSavingsBg: {
    backgroundColor: '#FEE2E2',
  },
  totalLoanEmiBg: {
    backgroundColor: '#FFEDD5',
  },
  balanceAfterBg: {
    backgroundColor: '#DCFCE7',
  },
  summaryTitle: {
    fontSize: 11,
    fontWeight: '700',
  },
  summaryValue: {
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'right',
  },
  prevMonthHintText: {
    fontSize: 8.5,
    fontWeight: '600',
    color: '#1D4ED8',
    textAlign: 'right',
    marginTop: 1,
  },
  descCell: {
    height: 62,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
  },
  loanDescCellBg: {
    backgroundColor: '#FFF7ED',
  },
  descTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexWrap: 'wrap',
  },
  descTitle: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#0F172A',
    flexShrink: 1,
  },
  descMeta: {
    fontSize: 9.5,
    color: '#475569',
    marginTop: 1,
  },
  deleteIconBtn: {
    padding: 5,
    borderRadius: 6,
    backgroundColor: '#FEF2F2',
  },
  cell: {
    height: 62,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#CBD5E1',
    justifyContent: 'center',
    paddingHorizontal: 5,
  },
  activeSavingsCellBg: {
    backgroundColor: '#FFFFFF',
  },
  activeLoanCellBg: {
    backgroundColor: '#FFFBEB',
  },
  failedCellBg: {
    backgroundColor: '#FEF2F2',
  },
  inactiveCellBg: {
    backgroundColor: '#F8FAFC',
  },
  cellAmountText: {
    textAlign: 'right',
    fontSize: 12,
    fontWeight: '600',
    color: '#0F172A',
  },
  meyadTagText: {
    textAlign: 'right',
    fontSize: 9.5,
    fontWeight: '700',
    marginTop: 1,
  },
  emptyFixedBox: {
    height: 70,
    justifyContent: 'center',
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  emptyGridBox: {
    height: 70,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  emptyFixedText: {
    fontSize: 11,
    color: '#64748B',
  },
  responsiveArchiveWrap: {
    width: '100%',
    marginTop: 12,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#FFFFFF',
  },
  responsiveArchiveHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#E2E8F0',
  },
  responsiveArchiveTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0F172A',
  },
  responsiveArchiveList: {
    width: '100%',
  },
  responsiveArchiveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    backgroundColor: '#F8FAFC',
    gap: 8,
  },
  archiveRowMain: {
    flex: 1,
    gap: 2,
  },
  archiveItemName: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#0F172A',
    flexShrink: 1,
  },
  statusPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
  },
  stoppedPill: {
    backgroundColor: '#FEE2E2',
  },
  maturedPill: {
    backgroundColor: '#DBEAFE',
  },
  statusPillText: {
    fontSize: 9.5,
    fontWeight: '800',
  },
  archiveMetaText: {
    fontSize: 11,
    color: '#475569',
  },
  archiveReasonText: {
    fontSize: 10.5,
    color: '#991B1B',
    fontStyle: 'italic',
  },
  detailCardBox: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 10,
    gap: 4,
    marginBottom: 6,
  },
  detailLine: {
    fontSize: 12,
    color: '#1E293B',
  },
  failActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#DC2626',
    paddingVertical: 10,
    borderRadius: 8,
    marginTop: 2,
  },
  resumeActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    backgroundColor: '#16A34A',
    paddingVertical: 10,
    borderRadius: 8,
    marginTop: 4,
  },
  failActionBtnText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.5)',
    justifyContent: 'center',
    padding: 18,
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 18,
    maxWidth: 450,
    width: '100%',
    alignSelf: 'center',
    gap: 6,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 6,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  typeRow: {
    flexDirection: 'row',
    gap: 6,
    marginBottom: 6,
  },
  typeChip: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 4,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
  },
  typeChipActive: {
    backgroundColor: '#2563EB',
    borderColor: '#2563EB',
  },
  typeChipLoanActive: {
    backgroundColor: '#EA580C',
    borderColor: '#EA580C',
  },
  typeChipText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#334155',
  },
  typeChipTextActive: {
    color: '#FFFFFF',
  },
  modalInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13.5,
    color: '#0F172A',
    backgroundColor: '#F8FAFC',
    marginBottom: 6,
  },
  monthChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
  },
  monthChipActive: {
    backgroundColor: '#2563EB',
    borderColor: '#2563EB',
  },
  monthChipText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: '#475569',
  },
  monthChipTextActive: {
    color: '#FFFFFF',
  },
  stopMonthChipActive: {
    backgroundColor: '#DC2626',
    borderColor: '#DC2626',
  },
  deleteSummaryBox: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 8,
    padding: 10,
    marginBottom: 6,
    gap: 2,
  },
  deletePlanName: {
    fontSize: 13,
    fontWeight: '700',
    color: '#991B1B',
  },
  deletePlanSub: {
    fontSize: 11.5,
    color: '#7F1D1D',
  },
  strictCheckRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
  },
  strictCheckText: {
    flex: 1,
    fontSize: 11.5,
    color: '#334155',
  },
  modalButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 6,
  },
  modalBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 8,
  },
});
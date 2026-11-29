import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { saveLocalData } from '../utils/firebaseSync';

type WelfareTab = 'income' | 'expense' | 'loans';

interface WelfareCashFlowItem {
  id: string;
  date: string; // DD/MM/YYYY
  sourceOrTarget: string;
  note?: string;
  amount: number;
  createdAt: number;
}

interface LoanRepaymentRecord {
  id: string;
  date: string;
  amount: number;
  note?: string;
  createdAt?: number;
}

interface WelfareLoanItem {
  id: string;
  borrowerName: string;
  dateGiven: string;
  amountGiven: number;
  note?: string;
  repayments: LoanRepaymentRecord[];
  createdAt: number;
}

interface WelfareStoreData {
  incomes: WelfareCashFlowItem[];
  expenses: WelfareCashFlowItem[];
  loans: WelfareLoanItem[];
}

type StrictDeleteTarget =
  | {
      kind: 'income';
      id: string;
      title: string;
      subtitle: string;
      amount: number;
    }
  | {
      kind: 'expense';
      id: string;
      title: string;
      subtitle: string;
      amount: number;
    }
  | {
      kind: 'loan';
      id: string;
      title: string;
      subtitle: string;
      amount: number;
    }
  | {
      kind: 'repayment';
      loanId: string;
      repaymentId: string;
      title: string;
      subtitle: string;
      amount: number;
    };

const WELFARE_STORAGE_KEY = '@mybudget_welfare_fund_v1';

function parseDDMMYYYYToTimestamp(dateStr: string | undefined): number {
  if (!dateStr) return 0;
  const parts = dateStr.trim().split('/');
  if (parts.length !== 3) return 0;
  const day = Number(parts[0]);
  const month = Number(parts[1]) - 1;
  const year = Number(parts[2]);
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year)
  ) {
    return 0;
  }
  const dt = new Date(year, month, day);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month ||
    dt.getDate() !== day
  ) {
    return 0;
  }
  return Date.UTC(year, month, day);
}

function compareByDateDesc<
  T extends { date?: string; dateGiven?: string; createdAt?: number },
>(a: T, b: T, field: 'date' | 'dateGiven' = 'date'): number {
  const ta = parseDDMMYYYYToTimestamp(
    field === 'dateGiven' ? a.dateGiven : a.date
  );
  const tb = parseDDMMYYYYToTimestamp(
    field === 'dateGiven' ? b.dateGiven : b.date
  );
  if (tb !== ta) return tb - ta;
  return (b.createdAt || 0) - (a.createdAt || 0);
}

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

function getTodayDDMMYYYY(): string {
  const now = new Date();
  const d = String(now.getDate()).padStart(2, '0');
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const y = now.getFullYear();
  return `${d}/${m}/${y}`;
}

export default function WelfareScreen() {
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<WelfareTab>('income');
  const [store, setStore] = useState<WelfareStoreData>({
    incomes: [],
    expenses: [],
    loans: [],
  });
  const [expandedLoanIds, setExpandedLoanIds] = useState<
    Record<string, boolean>
  >({});
  const [givenLoansExpanded, setGivenLoansExpanded] = useState<boolean>(false);

  // Add Income / Expense Modal
  const [cashFlowModalVisible, setCashFlowModalVisible] =
    useState<boolean>(false);
  const [cashFlowMode, setCashFlowMode] = useState<'income' | 'expense'>(
    'income'
  );
  const [cfDate, setCfDate] = useState<string>(getTodayDDMMYYYY());
  const [cfParty, setCfParty] = useState<string>('');
  const [cfAmount, setCfAmount] = useState<string>('');
  const [cfNote, setCfNote] = useState<string>('');

  // Add Loan Modal
  const [addLoanModalVisible, setAddLoanModalVisible] =
    useState<boolean>(false);
  const [loanBorrower, setLoanBorrower] = useState<string>('');
  const [loanDateGiven, setLoanDateGiven] = useState<string>(
    getTodayDDMMYYYY()
  );
  const [loanAmountGiven, setLoanAmountGiven] = useState<string>('');
  const [loanNote, setLoanNote] = useState<string>('');

  // Add Loan Repayment Modal
  const [repayTargetLoan, setRepayTargetLoan] =
    useState<WelfareLoanItem | null>(null);
  const [repayDate, setRepayDate] = useState<string>(getTodayDDMMYYYY());
  const [repayAmount, setRepayAmount] = useState<string>('');
  const [repayNote, setRepayNote] = useState<string>('');

  // Strict Delete Modal States
  const [strictDeleteTarget, setStrictDeleteTarget] =
    useState<StrictDeleteTarget | null>(null);
  const [strictDeleteChecked, setStrictDeleteChecked] = useState<boolean>(false);
  const [strictDeleteTyped, setStrictDeleteTyped] = useState<string>('');

  const loadWelfareData = useCallback(async () => {
    try {
      const raw = await AsyncStorage.getItem(WELFARE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WelfareStoreData>;
        setStore({
          incomes: Array.isArray(parsed.incomes) ? parsed.incomes : [],
          expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
          loans: Array.isArray(parsed.loans) ? parsed.loans : [],
        });
      }
    } catch (e) {
      console.log('Failed to load welfare data:', e);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadWelfareData();
    }, [loadWelfareData])
  );

  const persistStore = useCallback(async (next: WelfareStoreData) => {
    setStore(next);
    try {
      await saveLocalData(WELFARE_STORAGE_KEY, next);
    } catch (e) {
      console.log('Failed to save welfare data:', e);
    }
  }, []);

  const toggleLoanRepaymentsExpand = useCallback((loanId: string) => {
    setExpandedLoanIds((prev) => ({
      ...prev,
      [loanId]: !prev[loanId],
    }));
  }, []);

  const sortedIncomes = useMemo(
    () => [...store.incomes].sort((a, b) => compareByDateDesc(a, b, 'date')),
    [store.incomes]
  );

  const sortedExpenses = useMemo(
    () => [...store.expenses].sort((a, b) => compareByDateDesc(a, b, 'date')),
    [store.expenses]
  );

  const sortedLoans = useMemo(() => {
    return [...store.loans]
      .sort((a, b) => compareByDateDesc(a, b, 'dateGiven'))
      .map((loan) => {
        const givenCents = safeToCents(loan.amountGiven);
        const returnedCents = (loan.repayments || []).reduce(
          (s, r) => s + safeToCents(r.amount),
          0
        );
        const dueCents = Math.max(0, givenCents - returnedCents);
        return {
          ...loan,
          returnedVal: safeFromCents(returnedCents),
          dueVal: safeFromCents(dueCents),
          repayments: [...(loan.repayments || [])].sort((a, b) =>
            compareByDateDesc(a, b, 'date')
          ),
        };
      });
  }, [store.loans]);

  const dueLoans = useMemo(
    () => sortedLoans.filter((loan) => loan.dueVal > 0),
    [sortedLoans]
  );

  const openStrictDeleteDialog = (target: StrictDeleteTarget) => {
    setStrictDeleteTarget(target);
    setStrictDeleteChecked(false);
    setStrictDeleteTyped('');
  };

  const closeStrictDeleteDialog = () => {
    setStrictDeleteTarget(null);
    setStrictDeleteChecked(false);
    setStrictDeleteTyped('');
  };

  const canConfirmStrictDelete = useMemo(() => {
    if (!strictDeleteTarget || !strictDeleteChecked) return false;
    const typed = strictDeleteTyped.trim().toLowerCase();
    const titleLower = strictDeleteTarget.title.trim().toLowerCase();
    return (
      typed === 'delete' || (titleLower.length > 0 && typed === titleLower)
    );
  }, [strictDeleteTarget, strictDeleteChecked, strictDeleteTyped]);

  const handleConfirmStrictDelete = async () => {
    if (!strictDeleteTarget || !canConfirmStrictDelete) return;

    if (strictDeleteTarget.kind === 'income') {
      await persistStore({
        ...store,
        incomes: store.incomes.filter((i) => i.id !== strictDeleteTarget.id),
      });
    } else if (strictDeleteTarget.kind === 'expense') {
      await persistStore({
        ...store,
        expenses: store.expenses.filter((e) => e.id !== strictDeleteTarget.id),
      });
    } else if (strictDeleteTarget.kind === 'loan') {
      await persistStore({
        ...store,
        loans: store.loans.filter((l) => l.id !== strictDeleteTarget.id),
      });
    } else if (strictDeleteTarget.kind === 'repayment') {
      const nextLoans = store.loans.map((l) => {
        if (l.id !== strictDeleteTarget.loanId) return l;
        return {
          ...l,
          repayments: (l.repayments || []).filter(
            (r) => r.id !== strictDeleteTarget.repaymentId
          ),
        };
      });
      await persistStore({
        ...store,
        loans: nextLoans,
      });
    }

    closeStrictDeleteDialog();
  };

  const handleOpenCashFlowModal = (mode: 'income' | 'expense') => {
    setCashFlowMode(mode);
    setCfDate(getTodayDDMMYYYY());
    setCfParty('');
    setCfAmount('');
    setCfNote('');
    setCashFlowModalVisible(true);
  };

  const handleSaveCashFlow = async () => {
    const cleanParty = cfParty.trim();
    const amtCents = safeToCents(cfAmount);

    if (!cleanParty) {
      Alert.alert(
        'তথ্য অসম্পূর্ণ',
        cashFlowMode === 'income'
          ? 'কোথা থেকে টাকা এসেছে তা লিখুন।'
          : 'কোথায় বা কাকে খরচ করা হয়েছে তা লিখুন।'
      );
      return;
    }
    if (amtCents <= 0) {
      Alert.alert('সঠিক টাকা দিন', 'টাকার পরিমাণ ০-এর বেশি হতে হবে।');
      return;
    }

    const item: WelfareCashFlowItem = {
      id: `wf-${cashFlowMode}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      date: cfDate.trim() || getTodayDDMMYYYY(),
      sourceOrTarget: cleanParty,
      note: cfNote.trim() || undefined,
      amount: safeFromCents(amtCents),
      createdAt: Date.now(),
    };

    if (cashFlowMode === 'income') {
      await persistStore({
        ...store,
        incomes: [item, ...store.incomes],
      });
    } else {
      await persistStore({
        ...store,
        expenses: [item, ...store.expenses],
      });
    }

    setCashFlowModalVisible(false);
  };

  const handleOpenAddLoanModal = () => {
    setLoanBorrower('');
    setLoanDateGiven(getTodayDDMMYYYY());
    setLoanAmountGiven('');
    setLoanNote('');
    setAddLoanModalVisible(true);
  };

  const handleAddLoan = async () => {
    const cleanName = loanBorrower.trim();
    const amtCents = safeToCents(loanAmountGiven);

    if (!cleanName) {
      Alert.alert('তথ্য অসম্পূর্ণ', 'যাকে ধার দেওয়া হয়েছে তার নাম লিখুন।');
      return;
    }
    if (amtCents <= 0) {
      Alert.alert('সঠিক টাকা দিন', 'ধারের পরিমাণ ০-এর বেশি হতে হবে।');
      return;
    }

    const newLoan: WelfareLoanItem = {
      id: `wloan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      borrowerName: cleanName,
      dateGiven: loanDateGiven.trim() || getTodayDDMMYYYY(),
      amountGiven: safeFromCents(amtCents),
      note: loanNote.trim() || undefined,
      repayments: [],
      createdAt: Date.now(),
    };

    await persistStore({
      ...store,
      loans: [newLoan, ...store.loans],
    });

    setLoanBorrower('');
    setLoanDateGiven(getTodayDDMMYYYY());
    setLoanAmountGiven('');
    setLoanNote('');
    setAddLoanModalVisible(false);
  };

  const openRepayModal = (loan: WelfareLoanItem) => {
    setRepayTargetLoan(loan);
    setRepayDate(getTodayDDMMYYYY());
    setRepayAmount('');
    setRepayNote('');
  };

  const handleSaveRepayment = async () => {
    if (!repayTargetLoan) return;
    const amtCents = safeToCents(repayAmount);
    if (amtCents <= 0) {
      Alert.alert('সঠিক টাকা দিন', 'ফেরত পাওয়া টাকার পরিমাণ ০-এর বেশি হতে হবে।');
      return;
    }

    const givenCents = safeToCents(repayTargetLoan.amountGiven);
    const prevReturnedCents = (repayTargetLoan.repayments || []).reduce(
      (s, r) => s + safeToCents(r.amount),
      0
    );
    const remainingDueCents = Math.max(0, givenCents - prevReturnedCents);

    if (amtCents > remainingDueCents) {
      Alert.alert(
        'বকেয়ার চেয়ে বেশি',
        `এই ব্যক্তির আর ${formatMoney(safeFromCents(remainingDueCents))} Tk. ফেরত দিতে বাকি আছে।`
      );
      return;
    }

    const rep: LoanRepaymentRecord = {
      id: `repay-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      date: repayDate.trim() || getTodayDDMMYYYY(),
      amount: safeFromCents(amtCents),
      note: repayNote.trim() || undefined,
      createdAt: Date.now(),
    };

    const nextLoans = store.loans.map((l) => {
      if (l.id !== repayTargetLoan.id) return l;
      return {
        ...l,
        repayments: [rep, ...(l.repayments || [])],
      };
    });

    await persistStore({
      ...store,
      loans: nextLoans,
    });

    setExpandedLoanIds((prev) => ({
      ...prev,
      [repayTargetLoan.id]: true,
    }));
    setRepayTargetLoan(null);
  };

  const summary = useMemo(() => {
    const directIncomeCents = store.incomes.reduce(
      (s, i) => s + safeToCents(i.amount),
      0
    );
    const totalFundCents = directIncomeCents;

    const totalExpenseCents = store.expenses.reduce(
      (s, e) => s + safeToCents(e.amount),
      0
    );

    let totalLoanGivenCents = 0;
    let totalLoanReturnedCents = 0;
    let totalLoanDueCents = 0;

    store.loans.forEach((loan) => {
      const gCents = safeToCents(loan.amountGiven);
      const rCents = (loan.repayments || []).reduce(
        (sum, r) => sum + safeToCents(r.amount),
        0
      );
      const dueCents = Math.max(0, gCents - rCents);
      totalLoanGivenCents += gCents;
      totalLoanReturnedCents += rCents;
      totalLoanDueCents += dueCents;
    });

    const availableCashCents =
      totalFundCents - totalExpenseCents - totalLoanDueCents;

    return {
      totalFund: safeFromCents(totalFundCents),
      totalExpense: safeFromCents(totalExpenseCents),
      totalLoanGiven: safeFromCents(totalLoanGivenCents),
      totalLoanReturned: safeFromCents(totalLoanReturnedCents),
      totalLoanDue: safeFromCents(totalLoanDueCents),
      availableCash: safeFromCents(availableCashCents),
    };
  }, [store.incomes, store.expenses, store.loans]);

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color="#1E293B" />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>Welfare Fund</Text>
          <Text style={styles.headerSub} numberOfLines={1}>
            Income, Expense &amp; Loan Ledger
          </Text>
        </View>
      </View>

      {/* Heading Summary Cards */}
      <View style={styles.summaryGrid}>
        <View style={[styles.summaryCard, { backgroundColor: '#DBEAFE' }]}>
          <Text style={styles.summaryLabel}>মোট তহবিল (Total Fund)</Text>
          <Text style={[styles.summaryAmount, { color: '#1E3A8A' }]}>
            {formatMoney(summary.totalFund)} Tk.
          </Text>
          <Text style={styles.summaryTiny}>Welfare আয়</Text>
        </View>

        <View style={[styles.summaryCard, { backgroundColor: '#FEE2E2' }]}>
          <Text style={styles.summaryLabel}>মোট খরচ (Expense)</Text>
          <Text style={[styles.summaryAmount, { color: '#B91C1C' }]}>
            {formatMoney(summary.totalExpense)} Tk.
          </Text>
          <Text style={styles.summaryTiny}>অনুদান ও অন্যান্য খরচ</Text>
        </View>

        <View style={[styles.summaryCard, { backgroundColor: '#FEF3C7' }]}>
          <Text style={styles.summaryLabel}>ফেরত আসতে বাকি (Due)</Text>
          <Text style={[styles.summaryAmount, { color: '#92400E' }]}>
            {formatMoney(summary.totalLoanDue)} Tk.
          </Text>
          <Text style={styles.summaryTiny}>
            দেওয়া: {formatMoney(summary.totalLoanGiven)} • ফেরত:{' '}
            {formatMoney(summary.totalLoanReturned)}
          </Text>
        </View>

        <View style={[styles.summaryCard, { backgroundColor: '#DCFCE7' }]}>
          <Text style={styles.summaryLabel}>বর্তমান স্থিতি (Balance)</Text>
          <Text
            style={[
              styles.summaryAmount,
              { color: summary.availableCash >= 0 ? '#15803D' : '#B91C1C' },
            ]}
          >
            {formatMoney(summary.availableCash)} Tk.
          </Text>
          <Text style={styles.summaryTiny}>তহবিল − খরচ − বকেয়া ধার</Text>
        </View>
      </View>

      {/* Tabs */}
      <View style={styles.tabsBar}>
        <TouchableOpacity
          style={[styles.tabBtn, activeTab === 'income' && styles.tabBtnActive]}
          onPress={() => setActiveTab('income')}
        >
          <Text
            style={[
              styles.tabText,
              activeTab === 'income' && styles.tabTextActive,
            ]}
          >
            আয় (Income)
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.tabBtn, activeTab === 'expense' && styles.tabBtnActive]}
          onPress={() => setActiveTab('expense')}
        >
          <Text
            style={[
              styles.tabText,
              activeTab === 'expense' && styles.tabTextActive,
            ]}
          >
            খরচ (Expense)
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.tabBtn, activeTab === 'loans' && styles.tabBtnActive]}
          onPress={() => setActiveTab('loans')}
        >
          <Text
            style={[
              styles.tabText,
              activeTab === 'loans' && styles.tabTextActive,
            ]}
          >
            ধার ও ফেরত (Loan)
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.contentContainer}>
        {activeTab === 'income' && (
          <View style={styles.responsiveSection}>
            <View style={styles.tableTopHeader}>
              <Text style={styles.tableHeading}>
                Welfare আয়ের তালিকা ({sortedIncomes.length})
              </Text>
              <TouchableOpacity
                style={[styles.headerPlusBtn, { backgroundColor: '#16A34A' }]}
                onPress={() => handleOpenCashFlowModal('income')}
                accessibilityLabel="নতুন Welfare আয় যোগ করুন"
              >
                <Ionicons name="add" size={20} color="#FFFFFF" />
              </TouchableOpacity>
            </View>

            <View style={styles.responsiveTable}>
              <View style={[styles.flexRow, styles.tableHeaderRow]}>
                <Text style={[styles.flexCell, styles.wDate, styles.tableHeaderText]}>
                  তারিখ
                </Text>
                <Text style={[styles.flexCell, styles.flexGrow, styles.tableHeaderText]}>
                  উৎস / বিবরণ
                </Text>
                <Text style={[styles.flexCell, styles.wAmt, styles.tableHeaderText]}>
                  টাকা (Tk.)
                </Text>
                <Text style={[styles.flexCell, styles.wDeleteCol, styles.tableHeaderText]}>
                  মুছুন
                </Text>
              </View>

              {sortedIncomes.length === 0 ? (
                <Text style={styles.emptyHint}>
                  কোনো Welfare আয় যোগ করা হয়নি। + বাটনে চাপুন।
                </Text>
              ) : (
                sortedIncomes.map((inc, idx) => (
                  <View
                    key={inc.id}
                    style={[
                      styles.flexRow,
                      idx % 2 === 1 && styles.tableZebraRow,
                    ]}
                  >
                    <Text style={[styles.flexCell, styles.wDate, styles.tableCellText]}>
                      {inc.date}
                    </Text>
                    <View style={[styles.flexCell, styles.flexGrow]}>
                      <Text style={styles.tableCellBold} numberOfLines={2}>
                        {inc.sourceOrTarget}
                      </Text>
                      {inc.note ? (
                        <Text style={styles.tableSubText} numberOfLines={1}>
                          {inc.note}
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      style={[
                        styles.flexCell,
                        styles.wAmt,
                        styles.tableCellNum,
                        { color: '#15803D' },
                      ]}
                    >
                      +{formatMoney(inc.amount)}
                    </Text>
                    <View style={[styles.flexCell, styles.wDeleteCol, styles.centerCell]}>
                      <TouchableOpacity
                        onPress={() =>
                          openStrictDeleteDialog({
                            kind: 'income',
                            id: inc.id,
                            title: inc.sourceOrTarget,
                            subtitle: `তারিখ: ${inc.date}`,
                            amount: inc.amount,
                          })
                        }
                        style={styles.deleteBtnSmall}
                        accessibilityLabel="Delete Welfare Income"
                      >
                        <Ionicons name="trash-outline" size={15} color="#DC2626" />
                      </TouchableOpacity>
                    </View>
                  </View>
                ))
              )}
            </View>
          </View>
        )}

        {activeTab === 'expense' && (
          <View style={styles.responsiveSection}>
            <View style={styles.tableTopHeader}>
              <Text style={styles.tableHeading}>
                Welfare খরচের তালিকা ({sortedExpenses.length})
              </Text>
              <TouchableOpacity
                style={[styles.headerPlusBtn, { backgroundColor: '#DC2626' }]}
                onPress={() => handleOpenCashFlowModal('expense')}
                accessibilityLabel="নতুন Welfare খরচ যোগ করুন"
              >
                <Ionicons name="add" size={20} color="#FFFFFF" />
              </TouchableOpacity>
            </View>

            <View style={styles.responsiveTable}>
              <View style={[styles.flexRow, styles.tableHeaderRow]}>
                <Text style={[styles.flexCell, styles.wDate, styles.tableHeaderText]}>
                  তারিখ
                </Text>
                <Text style={[styles.flexCell, styles.flexGrow, styles.tableHeaderText]}>
                  খাতের বিবরণ
                </Text>
                <Text style={[styles.flexCell, styles.wAmt, styles.tableHeaderText]}>
                  টাকা (Tk.)
                </Text>
                <Text style={[styles.flexCell, styles.wDeleteCol, styles.tableHeaderText]}>
                  মুছুন
                </Text>
              </View>

              {sortedExpenses.length === 0 ? (
                <Text style={styles.emptyHint}>
                  কোনো খরচের রেকর্ড নেই। + বাটনে চাপুন।
                </Text>
              ) : (
                sortedExpenses.map((exp, idx) => (
                  <View
                    key={exp.id}
                    style={[
                      styles.flexRow,
                      idx % 2 === 1 && styles.tableZebraRow,
                    ]}
                  >
                    <Text style={[styles.flexCell, styles.wDate, styles.tableCellText]}>
                      {exp.date}
                    </Text>
                    <View style={[styles.flexCell, styles.flexGrow]}>
                      <Text style={styles.tableCellBold} numberOfLines={2}>
                        {exp.sourceOrTarget}
                      </Text>
                      {exp.note ? (
                        <Text style={styles.tableSubText} numberOfLines={1}>
                          {exp.note}
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      style={[
                        styles.flexCell,
                        styles.wAmt,
                        styles.tableCellNum,
                        { color: '#B91C1C' },
                      ]}
                    >
                      -{formatMoney(exp.amount)}
                    </Text>
                    <View style={[styles.flexCell, styles.wDeleteCol, styles.centerCell]}>
                      <TouchableOpacity
                        onPress={() =>
                          openStrictDeleteDialog({
                            kind: 'expense',
                            id: exp.id,
                            title: exp.sourceOrTarget,
                            subtitle: `তারিখ: ${exp.date}`,
                            amount: exp.amount,
                          })
                        }
                        style={styles.deleteBtnSmall}
                        accessibilityLabel="Delete Welfare Expense"
                      >
                        <Ionicons name="trash-outline" size={15} color="#DC2626" />
                      </TouchableOpacity>
                    </View>
                  </View>
                ))
              )}
            </View>
          </View>
        )}

        {activeTab === 'loans' && (
          <View style={styles.responsiveSection}>
            {/* Title Line: বাঁয়ে বাকির তালিকা, মাঝে মোট বাকি, শেষে + বাটন */}
            <View style={styles.loanTitleBar}>
              <Text style={styles.tableHeading}>
                বাকির তালিকা ({dueLoans.length})
              </Text>
              <Text style={styles.loanCenterDueText}>
                মোট বাকি: {formatMoney(summary.totalLoanDue)} Tk.
              </Text>
              <TouchableOpacity
                style={[styles.headerPlusBtn, { backgroundColor: '#2563EB' }]}
                onPress={handleOpenAddLoanModal}
                accessibilityLabel="নতুন ধার দিন"
              >
                <Ionicons name="add" size={20} color="#FFFFFF" />
              </TouchableOpacity>
            </View>

            {/* বাকির তালিকা টেবিল */}
            <View style={styles.responsiveTable}>
              <View style={[styles.flexRow, styles.tableHeaderRow]}>
                <Text style={[styles.flexCell, styles.flexGrow, styles.tableHeaderText]}>
                  গ্রহীতা
                </Text>
                <Text style={[styles.flexCell, styles.wSmallAmt, styles.tableHeaderText]}>
                  ফেরত
                </Text>
                <Text style={[styles.flexCell, styles.wSmallAmt, styles.tableHeaderText]}>
                  বাকি
                </Text>
                <Text style={[styles.flexCell, styles.wCleanActionCol, styles.tableHeaderText]}>
                  হিসাব
                </Text>
              </View>

              {dueLoans.length === 0 ? (
                <Text style={styles.emptyHint}>
                  বর্তমানে কারো কাছে কোনো বাকি নেই। নতুন ধার দিতে + বাটনে চাপুন।
                </Text>
              ) : (
                dueLoans.map((loan, idx) => {
                  const repaymentCount = loan.repayments.length;
                  const isExpanded = Boolean(expandedLoanIds[loan.id]);

                  return (
                    <React.Fragment key={loan.id}>
                      <View
                        style={[
                          styles.flexRow,
                          idx % 2 === 1 && styles.tableZebraRow,
                        ]}
                      >
                        <View style={[styles.flexCell, styles.flexGrow]}>
                          <Text style={styles.tableCellBold} numberOfLines={1}>
                            {loan.borrowerName}
                          </Text>
                          <Text style={styles.tableSubText} numberOfLines={1}>
                            ধার: {formatMoney(loan.amountGiven)} Tk. ({loan.dateGiven})
                          </Text>
                          {repaymentCount > 0 && (
                            <TouchableOpacity
                              style={styles.historyChipBtn}
                              onPress={() => toggleLoanRepaymentsExpand(loan.id)}
                              accessibilityLabel="ফেরতের তালিকা দেখুন"
                            >
                              <Text style={styles.historyChipText}>
                                {repaymentCount}টি ফেরত
                              </Text>
                              <Ionicons
                                name={isExpanded ? 'chevron-up' : 'chevron-down'}
                                size={13}
                                color="#1E3A8A"
                              />
                            </TouchableOpacity>
                          )}
                        </View>
                        <Text
                          style={[
                            styles.flexCell,
                            styles.wSmallAmt,
                            styles.tableCellNum,
                            { color: '#15803D' },
                          ]}
                        >
                          {formatMoney(loan.returnedVal)}
                        </Text>
                        <Text
                          style={[
                            styles.flexCell,
                            styles.wSmallAmt,
                            styles.tableCellNum,
                            { color: '#B91C1C' },
                          ]}
                        >
                          {formatMoney(loan.dueVal)}
                        </Text>
                        <View style={[styles.flexCell, styles.wCleanActionCol, styles.centerCell]}>
                          <TouchableOpacity
                            style={styles.inlineRepayBtn}
                            onPress={() => openRepayModal(loan)}
                          >
                            <Text style={styles.inlineRepayBtnText}>ফেরত</Text>
                          </TouchableOpacity>
                        </View>
                      </View>

                      {isExpanded && repaymentCount > 0 && (
                        <View style={styles.expandedRepayContainer}>
                          <Text style={styles.expandedRepayHeading}>
                            {loan.borrowerName} — ফেরত দেওয়ার তালিকা ({repaymentCount})
                          </Text>
                          <View style={[styles.flexRow, styles.subTableHeader]}>
                            <Text style={[styles.subCell, styles.wDate, styles.subHeaderText]}>
                              তারিখ
                            </Text>
                            <Text style={[styles.subCell, styles.flexGrow, styles.subHeaderText]}>
                              নোট
                            </Text>
                            <Text style={[styles.subCell, styles.wSmallAmt, styles.subHeaderText]}>
                              ফেরত
                            </Text>
                            <Text style={[styles.subCell, styles.wDeleteCol, styles.subHeaderText]}>
                              মুছুন
                            </Text>
                          </View>
                          {loan.repayments.map((rep) => (
                            <View key={rep.id} style={styles.flexRow}>
                              <Text style={[styles.subCell, styles.wDate, styles.tableCellText]}>
                                {rep.date}
                              </Text>
                              <Text
                                style={[styles.subCell, styles.flexGrow, styles.tableCellText]}
                                numberOfLines={1}
                              >
                                {rep.note || '-'}
                              </Text>
                              <Text
                                style={[
                                  styles.subCell,
                                  styles.wSmallAmt,
                                  styles.tableCellNum,
                                  { color: '#15803D' },
                                ]}
                              >
                                +{formatMoney(rep.amount)}
                              </Text>
                              <View style={[styles.subCell, styles.wDeleteCol, styles.centerCell]}>
                                <TouchableOpacity
                                  onPress={() =>
                                    openStrictDeleteDialog({
                                      kind: 'repayment',
                                      loanId: loan.id,
                                      repaymentId: rep.id,
                                      title: `${loan.borrowerName} Repayment`,
                                      subtitle: `ফেরতের তারিখ: ${rep.date}`,
                                      amount: rep.amount,
                                    })
                                  }
                                  style={styles.deleteBtnSmall}
                                  accessibilityLabel="Delete Repayment Entry"
                                >
                                  <Ionicons name="trash-outline" size={14} color="#DC2626" />
                                </TouchableOpacity>
                              </View>
                            </View>
                          ))}
                        </View>
                      )}
                    </React.Fragment>
                  );
                })
              )}

              {/* বাকির টেবিলের একদম শেষ লাইনের নিচে Expand বাটন */}
              <TouchableOpacity
                style={styles.bottomExpandBar}
                onPress={() => setGivenLoansExpanded((prev) => !prev)}
                accessibilityLabel="ধার দেওয়ার তালিকা দেখুন"
              >
                <Text style={styles.bottomExpandText}>
                  ধার দেওয়ার তালিকা ({sortedLoans.length})
                </Text>
                <Ionicons
                  name={givenLoansExpanded ? 'chevron-up' : 'chevron-down'}
                  size={18}
                  color="#1E3A8A"
                />
              </TouchableOpacity>
            </View>

            {/* Expand করলে নিচে ধার দেওয়ার তালিকা দেখা যাবে */}
            {givenLoansExpanded && (
              <View style={styles.expandedGivenLoansBox}>
                <Text style={styles.givenLoansHeading}>
                  ধার দেওয়ার তালিকা ({sortedLoans.length})
                </Text>
                <View style={styles.responsiveTable}>
                  <View style={[styles.flexRow, styles.tableHeaderRow]}>
                    <Text style={[styles.flexCell, styles.wDate, styles.tableHeaderText]}>
                      তারিখ
                    </Text>
                    <Text style={[styles.flexCell, styles.flexGrow, styles.tableHeaderText]}>
                      গ্রহীতা
                    </Text>
                    <Text style={[styles.flexCell, styles.wAmt, styles.tableHeaderText]}>
                      ধার (Tk.)
                    </Text>
                    <Text style={[styles.flexCell, styles.wDeleteCol, styles.tableHeaderText]}>
                      মুছুন
                    </Text>
                  </View>

                  {sortedLoans.length === 0 ? (
                    <Text style={styles.emptyHint}>
                      Welfare ফান্ড থেকে কাউকে ধার দেওয়া হয়নি।
                    </Text>
                  ) : (
                    sortedLoans.map((loan, idx) => (
                      <View
                        key={loan.id}
                        style={[
                          styles.flexRow,
                          idx % 2 === 1 && styles.tableZebraRow,
                        ]}
                      >
                        <Text style={[styles.flexCell, styles.wDate, styles.tableCellText]}>
                          {loan.dateGiven}
                        </Text>
                        <View style={[styles.flexCell, styles.flexGrow]}>
                          <Text style={styles.tableCellBold} numberOfLines={2}>
                            {loan.borrowerName}
                          </Text>
                          {loan.note ? (
                            <Text style={styles.tableSubText} numberOfLines={1}>
                              {loan.note}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={[styles.flexCell, styles.wAmt, styles.tableCellNum]}>
                          {formatMoney(loan.amountGiven)}
                        </Text>
                        <View style={[styles.flexCell, styles.wDeleteCol, styles.centerCell]}>
                          <TouchableOpacity
                            onPress={() =>
                              openStrictDeleteDialog({
                                kind: 'loan',
                                id: loan.id,
                                title: loan.borrowerName,
                                subtitle: `ধার: ${formatMoney(loan.amountGiven)} Tk. • বাকি: ${formatMoney(loan.dueVal)} Tk.`,
                                amount: loan.amountGiven,
                              })
                            }
                            style={styles.deleteBtnSmall}
                            accessibilityLabel="Delete Loan Record"
                          >
                            <Ionicons name="trash-outline" size={15} color="#DC2626" />
                          </TouchableOpacity>
                        </View>
                      </View>
                    ))
                  )}
                </View>
              </View>
            )}
          </View>
        )}
      </ScrollView>

      {/* Strict Two-Step Delete Confirmation Modal */}
      <Modal visible={Boolean(strictDeleteTarget)} transparent animationType="fade">
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <ScrollView
            contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.modalCard}>
              <Text style={[styles.modalTitle, { color: '#B91C1C' }]}>
                কঠিন ডিলিট নিশ্চিতকরণ (Strict Delete)
              </Text>

              {strictDeleteTarget && (
                <View style={styles.strictDangerBox}>
                  <Text style={styles.strictDangerTitle}>
                    {strictDeleteTarget.title} ({formatMoney(strictDeleteTarget.amount)} Tk.)
                  </Text>
                  <Text style={styles.strictDangerSub}>{strictDeleteTarget.subtitle}</Text>
                  <Text style={styles.strictDangerSub}>
                    সতর্কতা: ডিলিট করলে এই রেকর্ডটি স্থায়ীভাবে মুছে যাবে এবং মোট হিসাব আপডেট হবে।
                  </Text>
                </View>
              )}

              <TouchableOpacity
                style={styles.strictCheckRow}
                onPress={() => setStrictDeleteChecked((v) => !v)}
              >
                <Ionicons
                  name={strictDeleteChecked ? 'checkbox' : 'square-outline'}
                  size={22}
                  color="#DC2626"
                />
                <Text style={styles.strictCheckLabel}>
                  আমি ঝুঁকি জেনে এই এন্ট্রিটি স্থায়ীভাবে মুছে ফেলতে চাই।
                </Text>
              </TouchableOpacity>

              <Text style={styles.inputLabel}>
                নিশ্চিত করতে &ldquo;{strictDeleteTarget?.title}&rdquo; অথবা &ldquo;DELETE&rdquo; লিখুন:
              </Text>
              <TextInput
                style={styles.modalInput}
                placeholder='Type "DELETE" or exact name'
                value={strictDeleteTyped}
                onChangeText={setStrictDeleteTyped}
                autoCapitalize="none"
              />

              <View style={styles.modalButtons}>
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                  onPress={closeStrictDeleteDialog}
                >
                  <Text style={{ color: '#334155', fontWeight: '600' }}>বাতিল</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  disabled={!canConfirmStrictDelete}
                  style={[
                    styles.modalBtn,
                    {
                      backgroundColor: canConfirmStrictDelete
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
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      {/* Add Welfare Income / Expense Modal */}
      <Modal visible={cashFlowModalVisible} transparent animationType="slide">
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {cashFlowMode === 'income'
                ? 'নতুন Welfare আয় যোগ করুন'
                : 'নতুন Welfare খরচ যোগ করুন'}
            </Text>

            <Text style={styles.inputLabel}>তারিখ (DD/MM/YYYY)</Text>
            <TextInput
              style={styles.modalInput}
              value={cfDate}
              onChangeText={setCfDate}
              placeholder="29/11/2026"
            />

            <Text style={styles.inputLabel}>
              {cashFlowMode === 'income'
                ? 'কোথা থেকে / কার কাছ থেকে টাকা এসেছে?'
                : 'কোথায় / কাকে টাকা খরচ করা হয়েছে?'}
            </Text>
            <TextInput
              style={styles.modalInput}
              value={cfParty}
              onChangeText={setCfParty}
              placeholder={
                cashFlowMode === 'income'
                  ? 'যেমন: অনুদান, সদস্য চাঁদা...'
                  : 'যেমন: চিকিৎসা সহায়তা, আপ্যায়ন...'
              }
            />

            <Text style={styles.inputLabel}>টাকার পরিমাণ (Tk.)</Text>
            <TextInput
              style={styles.modalInput}
              keyboardType="numeric"
              value={cfAmount}
              onChangeText={setCfAmount}
              placeholder="0.00"
            />

            <Text style={styles.inputLabel}>নোট (ঐচ্ছিক)</Text>
            <TextInput
              style={styles.modalInput}
              value={cfNote}
              onChangeText={setCfNote}
              placeholder="অতিরিক্ত বিবরণ..."
            />

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => setCashFlowModalVisible(false)}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modalBtn,
                  {
                    backgroundColor:
                      cashFlowMode === 'income' ? '#16A34A' : '#DC2626',
                  },
                ]}
                onPress={() => void handleSaveCashFlow()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
                  সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Add Loan Modal */}
      <Modal visible={addLoanModalVisible} transparent animationType="slide">
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Welfare ফান্ড থেকে ধার দিন</Text>

            <Text style={styles.inputLabel}>যাকে ধার দেওয়া হচ্ছে তার নাম</Text>
            <TextInput
              style={styles.modalInput}
              value={loanBorrower}
              onChangeText={setLoanBorrower}
              placeholder="নাম লিখুন"
            />

            <Text style={styles.inputLabel}>ধার দেওয়ার তারিখ (DD/MM/YYYY)</Text>
            <TextInput
              style={styles.modalInput}
              value={loanDateGiven}
              onChangeText={setLoanDateGiven}
              placeholder="29/11/2026"
            />

            <Text style={styles.inputLabel}>ধারের পরিমাণ (Tk.)</Text>
            <TextInput
              style={styles.modalInput}
              keyboardType="numeric"
              value={loanAmountGiven}
              onChangeText={setLoanAmountGiven}
              placeholder="0.00"
            />

            <Text style={styles.inputLabel}>নোট (ঐচ্ছিক)</Text>
            <TextInput
              style={styles.modalInput}
              value={loanNote}
              onChangeText={setLoanNote}
              placeholder="শর্ত বা মন্তব্য..."
            />

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => setAddLoanModalVisible(false)}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#2563EB' }]}
                onPress={() => void handleAddLoan()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
                  ধার সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Add Repayment Modal */}
      <Modal visible={Boolean(repayTargetLoan)} transparent animationType="fade">
        <KeyboardAvoidingView
          style={styles.modalOverlay}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              ধার ফেরত এন্ট্রি — {repayTargetLoan?.borrowerName}
            </Text>

            <Text style={styles.inputLabel}>ফেরত দেওয়ার তারিখ (DD/MM/YYYY)</Text>
            <TextInput
              style={styles.modalInput}
              value={repayDate}
              onChangeText={setRepayDate}
              placeholder="29/11/2026"
            />

            <Text style={styles.inputLabel}>কত টাকা ফেরত দিল? (Tk.)</Text>
            <TextInput
              style={styles.modalInput}
              keyboardType="numeric"
              value={repayAmount}
              onChangeText={setRepayAmount}
              placeholder="0.00"
              autoFocus
            />

            <Text style={styles.inputLabel}>নোট (ঐচ্ছিক)</Text>
            <TextInput
              style={styles.modalInput}
              value={repayNote}
              onChangeText={setRepayNote}
              placeholder="কিস্তি বা ফেরতের বিবরণ..."
            />

            <View style={styles.modalButtons}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#E2E8F0' }]}
                onPress={() => setRepayTargetLoan(null)}
              >
                <Text style={{ color: '#334155', fontWeight: '600' }}>বাতিল</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#16A34A' }]}
                onPress={() => void handleSaveRepayment()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
                  ফেরত সেভ করুন
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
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
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    gap: 8,
  },
  backBtn: {
    padding: 3,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#0F172A',
  },
  headerSub: {
    fontSize: 10.5,
    color: '#64748B',
  },
  summaryGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    padding: 8,
    gap: 8,
  },
  summaryCard: {
    width: '48.8%',
    borderRadius: 10,
    padding: 10,
  },
  summaryLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: '#334155',
  },
  summaryAmount: {
    fontSize: 15,
    fontWeight: '800',
    marginTop: 3,
  },
  summaryTiny: {
    fontSize: 9.5,
    color: '#475569',
    marginTop: 2,
  },
  tabsBar: {
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
    gap: 6,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: 'center',
    backgroundColor: '#F1F5F9',
  },
  tabBtnActive: {
    backgroundColor: '#1E3A8A',
  },
  tabText: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#334155',
  },
  tabTextActive: {
    color: '#FFFFFF',
  },
  contentContainer: {
    padding: 10,
    gap: 14,
    paddingBottom: 28,
  },
  responsiveSection: {
    width: '100%',
    gap: 8,
  },
  tableTopHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  loanTitleBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
    gap: 6,
  },
  loanCenterDueText: {
    fontSize: 12,
    fontWeight: '800',
    color: '#B91C1C',
    textAlign: 'center',
  },
  tableHeading: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#0F172A',
  },
  headerPlusBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  responsiveTable: {
    width: '100%',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: '#FFFFFF',
  },
  flexRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 40,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  tableHeaderRow: {
    backgroundColor: '#1E293B',
    minHeight: 36,
  },
  tableZebraRow: {
    backgroundColor: '#F8FAFC',
  },
  flexCell: {
    paddingHorizontal: 6,
    paddingVertical: 6,
    justifyContent: 'center',
    borderRightWidth: 1,
    borderRightColor: '#E2E8F0',
  },
  flexGrow: {
    flex: 1,
    minWidth: 70,
  },
  wDate: {
    width: 86,
  },
  wAmt: {
    width: 84,
  },
  wSmallAmt: {
    width: 72,
  },
  wDeleteCol: {
    width: 46,
    borderRightWidth: 0,
  },
  wCleanActionCol: {
    width: 58,
    borderRightWidth: 0,
  },
  centerCell: {
    alignItems: 'center',
  },
  emptyHint: {
    fontSize: 12,
    color: '#64748B',
    paddingVertical: 12,
    paddingHorizontal: 10,
  },
  tableHeaderText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FFFFFF',
    textAlign: 'center',
  },
  tableCellText: {
    fontSize: 11,
    color: '#0F172A',
  },
  tableCellBold: {
    fontSize: 11.5,
    fontWeight: '700',
    color: '#0F172A',
  },
  tableSubText: {
    fontSize: 9.5,
    color: '#64748B',
    marginTop: 1,
  },
  tableCellNum: {
    fontSize: 11,
    fontWeight: '800',
    textAlign: 'right',
  },
  inlineRepayBtn: {
    backgroundColor: '#0F766E',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineRepayBtnText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },
  historyChipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 3,
    marginTop: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 5,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
  },
  historyChipText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#1E3A8A',
  },
  expandedRepayContainer: {
    backgroundColor: '#F0FDF4',
    padding: 6,
    borderBottomWidth: 1,
    borderBottomColor: '#BBF7D0',
  },
  expandedRepayHeading: {
    fontSize: 11,
    fontWeight: '700',
    color: '#14532D',
    marginBottom: 4,
  },
  subTableHeader: {
    backgroundColor: '#166534',
    minHeight: 32,
  },
  subCell: {
    paddingHorizontal: 5,
    paddingVertical: 4,
    justifyContent: 'center',
    borderRightWidth: 1,
    borderRightColor: '#DCFCE7',
  },
  subHeaderText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FFFFFF',
    textAlign: 'center',
  },
  deleteBtnSmall: {
    padding: 4,
    borderRadius: 6,
    backgroundColor: '#FEF2F2',
  },
  bottomExpandBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  bottomExpandText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: '#1E3A8A',
  },
  expandedGivenLoansBox: {
    marginTop: 6,
    gap: 6,
  },
  givenLoansHeading: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#0F172A',
    paddingHorizontal: 2,
  },
  strictDangerBox: {
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    borderRadius: 8,
    padding: 10,
    marginBottom: 8,
    gap: 3,
  },
  strictDangerTitle: {
    fontSize: 13.5,
    fontWeight: '800',
    color: '#991B1B',
  },
  strictDangerSub: {
    fontSize: 11.5,
    color: '#7F1D1D',
  },
  strictCheckRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
  },
  strictCheckLabel: {
    flex: 1,
    fontSize: 12,
    color: '#334155',
    fontWeight: '600',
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
    maxWidth: 440,
    width: '100%',
    alignSelf: 'center',
    gap: 6,
  },
  modalTitle: {
    fontSize: 15.5,
    fontWeight: '700',
    color: '#0F172A',
    marginBottom: 8,
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#475569',
  },
  modalInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    color: '#0F172A',
    backgroundColor: '#F8FAFC',
    marginBottom: 8,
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
export const getDaysUntilExpiry = (expiryDateStr) => {
  if (!expiryDateStr) return Infinity;
  const expiry = new Date(expiryDateStr);
  if (Number.isNaN(expiry.getTime())) return Infinity;
  const today = new Date();
  const diffTime = expiry - today;
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
};

const normalizeBrandKey = (value) =>
  String(value || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/^רשת\s+/i, '')
    .replace(/\s+(בע"מ|בע״מ|בעמ)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const isBrandMatch = (storeQuery, brandCandidate) => {
  const q = normalizeBrandKey(storeQuery);
  const b = normalizeBrandKey(brandCandidate);
  if (!q || !b) return false;
  if (q === b) return true;
  if (q.length >= 3 && b.length >= 3) {
    return b.includes(q) || q.includes(b);
  }
  return false;
};

// המרת מזהי UUID לשמות מותגים קריאים מתוך availableBrands
const resolveItemBrands = (rawBrands = [], availableBrands = []) => {
  return rawBrands
    .map(b => {
      if (!b) return null;
      const found = availableBrands.find(ab => String(ab.id) === String(b) || ab.name === b);
      return found ? found.name : String(b);
    })
    .filter(Boolean);
};

// איחוד רשומות מועדון למניעת כפילות זהה תוך שמירה על הטבות שונות באחוזים שונים
const deduplicateClubWallets = (clubWallets = [], cleanInput = '') => {
  if (!Array.isArray(clubWallets) || clubWallets.length === 0) return [];

  const sortedByExactMatch = [...clubWallets].sort((a, b) => {
    const aExact = isBrandMatch(cleanInput, a.supplier_name || a.title) ? 1 : 0;
    const bExact = isBrandMatch(cleanInput, b.supplier_name || b.title) ? 1 : 0;
    if (bExact !== aExact) return bExact - aExact;
    return Number(b.discount_percent || 0) - Number(a.discount_percent || 0);
  });

  const grouped = new Map();

  for (const club of sortedByExactMatch) {
    const sourceKey = String(club.club_source || 'default').trim().toLowerCase();
    const titleKey = normalizeBrandKey(club.title || club.supplier_name || cleanInput || '');
    const pctKey = Number(club.discount_percent || 0);
    const compositeKey = `${sourceKey}::${titleKey}::${pctKey}`;

    if (!grouped.has(compositeKey)) {
      grouped.set(compositeKey, { ...club });
    } else {
      const existing = grouped.get(compositeKey);
      if (!existing.recommendedPaymentMethodId && club.recommendedPaymentMethodId) {
        grouped.set(compositeKey, { ...club });
      }
    }
  }

  return Array.from(grouped.values()).sort(
    (a, b) => Number(b.discount_percent || 0) - Number(a.discount_percent || 0)
  );
};

const BALANCE_ITEM_TYPES = ['Voucher', 'GiftCard', 'StoreCredit'];

const buildSingleStrategy = ({
  id,
  label,
  subtitle,
  walletState,
  numAmount,
  cleanInput,
  clubWallets,
  availableBrands = [],
  useExistingVouchers = true,
  useClubWallets = true,
  preferredCardId = null,
}) => {
  let remaining = numAmount;
  let totalSavings = 0;
  const plan = [];

  const validVouchers = useExistingVouchers
    ? walletState.filter(item => {
        if (!BALANCE_ITEM_TYPES.includes(item.type) || item.balance <= 0 || item.isLocked) {
          return false;
        }

        const resolvedBrands = resolveItemBrands(item.applicableBrands || [], availableBrands);
        const isGeneral = resolvedBrands.some(b => normalizeBrandKey(b) === 'כללי');

        if (!isGeneral) {
          if (resolvedBrands.length === 0 || !cleanInput) return false;
          const isMatch = resolvedBrands.some(b => isBrandMatch(cleanInput, b));
          if (!isMatch) return false;
        }

        return getDaysUntilExpiry(item.expiryDate) >= 0;
      })
    : [];

  const expiringItems = [];
  const storeCredits = [];
  const brandVouchers = [];
  const generalVouchers = [];

  for (const v of validVouchers) {
    const days = getDaysUntilExpiry(v.expiryDate);
    const resolvedBrands = resolveItemBrands(v.applicableBrands || [], availableBrands);
    const isGeneral = resolvedBrands.some(b => normalizeBrandKey(b) === 'כללי');

    if (days <= 30) {
      expiringItems.push(v);
    } else if (v.type === 'StoreCredit') {
      storeCredits.push(v);
    } else if (!isGeneral) {
      brandVouchers.push(v);
    } else {
      generalVouchers.push(v);
    }
  }

  const sortByExpiryThenBalance = (a, b) => {
    const expDiff = getDaysUntilExpiry(a.expiryDate) - getDaysUntilExpiry(b.expiryDate);
    if (expDiff !== 0) return expDiff;
    return a.balance - b.balance;
  };

  const sortByDiscountAndExpiry = (a, b) => {
    if ((b.discount || 0) !== (a.discount || 0)) return (b.discount || 0) - (a.discount || 0);
    return getDaysUntilExpiry(a.expiryDate) - getDaysUntilExpiry(b.expiryDate);
  };

  expiringItems.sort(sortByExpiryThenBalance);
  storeCredits.sort(sortByExpiryThenBalance);
  brandVouchers.sort(sortByDiscountAndExpiry);
  generalVouchers.sort(sortByDiscountAndExpiry);

  const applyBalanceItemList = (list) => {
    for (const item of list) {
      if (remaining <= 0) break;
      const useAmount = Math.min(remaining, item.balance);
      const savings = useAmount * ((item.discount || 0) / 100);

      plan.push({
        id: item.id,
        name: item.name,
        amount: useAmount,
        savings: savings,
        type: item.type,
        code: item.code,
        receiptImageUrl: item.receiptImageUrl || null,
        daysLeft: getDaysUntilExpiry(item.expiryDate),
        action: item.type === 'StoreCredit' ? 'ממש זיכוי בקופה' : 'סרוק ברקוד בקופה',
      });

      totalSavings += savings;
      remaining -= useAmount;
    }
  };

  const uniqueClubWallets = deduplicateClubWallets(clubWallets, cleanInput);

  const applyClubWalletList = (list) => {
    if (!useClubWallets || remaining <= 0 || list.length === 0) return;

    for (const club of list) {
      if (remaining <= 0) break;
      const discountPct = Number(club.discount_percent || 0);
      if (discountPct <= 0) continue;

      const limitNum = Number(club.monthly_limit);
      const maxAllowed = limitNum > 0 ? limitNum : Infinity;
      const useAmount = Math.min(remaining, maxAllowed);

      if (useAmount > 0) {
        const savings = useAmount * (discountPct / 100);
        const clubLabel = club.wallet_name || club.club_source || 'מועדון צרכנות';
        const eligibleCreditCards = Array.isArray(club.eligibleCards)
          ? club.eligibleCards.filter((c) => c.method_type === 'credit_card')
          : [];
        const matchedCard = eligibleCreditCards[0] || null;
        const cardDisplay =
          matchedCard?.displayLabel ||
          club.recommendedCardLabel ||
          null;
        const paymentMode = club.paymentMode || 'wallet_reload';
        const isBillingDiscount = paymentMode === 'billing_discount';
        const missingLinkedCard = !cardDisplay && Boolean(club.requiresLinkedCard);

        plan.push({
          id: `club_${club.id}`,
          name: cardDisplay
            ? `${club.title} (${clubLabel}) • ${cardDisplay}`
            : `${club.title} (${clubLabel})`,
          walletName: club.wallet_name,
          discountPercent: discountPct,
          monthlyLimit: limitNum > 0 ? limitNum : null,
          redimType: club.redim_type,
          paymentMode,
          missingLinkedCard,
          paymentMethodId: matchedCard?.id || club.recommendedPaymentMethodId || null,
          cardLabel: cardDisplay,
          eligibleCards: eligibleCreditCards,
          amount: useAmount,
          actualPay: useAmount - savings,
          savings: savings,
          type: 'ClubWallet',
          action: isBillingDiscount
            ? (cardDisplay
                ? `שלם באמצעות ${cardDisplay} (${clubLabel})`
                : `שלם בכרטיס המועדון (${clubLabel})`)
            : (cardDisplay
                ? `טען ארנק ב-${clubLabel} באמצעות ${cardDisplay}`
                : `טען ארנק ב-${clubLabel}`),
        });

        totalSavings += savings;
        remaining -= useAmount;
      }
    }
  };

  const maxClubDiscount = useClubWallets
    ? Math.max(0, ...uniqueClubWallets.map(c => Number(c.discount_percent || 0)))
    : 0;

  const maxBrandVoucherDiscount = brandVouchers.length > 0
    ? Math.max(0, ...brandVouchers.map(v => Number(v.discount || 0)))
    : 0;

  applyBalanceItemList(expiringItems);
  applyBalanceItemList(storeCredits);

  if (useClubWallets && maxClubDiscount > maxBrandVoucherDiscount) {
    applyClubWalletList(uniqueClubWallets);
    applyBalanceItemList(brandVouchers);
  } else {
    applyBalanceItemList(brandVouchers);
    applyClubWalletList(uniqueClubWallets);
  }

  applyBalanceItemList(generalVouchers);

  const activeCards = walletState
    .filter(item => item.type === 'CreditCard' && !item.isLocked)
    .sort((a, b) => (b.discount || 0) - (a.discount || 0));

  const selectedCard = preferredCardId
    ? activeCards.find(c => String(c.id) === String(preferredCardId)) || activeCards[0]
    : activeCards[0];

  const remainingBeforeCard = remaining;
  const cardComparisons = activeCards.map(card => {
    const pct = Number(card.discount || 0);
    const cardSavings = remainingBeforeCard * (pct / 100);
    return {
      id: card.id,
      name: card.name,
      discount: pct,
      coveredAmount: remainingBeforeCard,
      savings: cardSavings,
      finalPayOnRemaining: Math.max(0, remainingBeforeCard - cardSavings),
    };
  });

  if (remaining > 0 && selectedCard) {
    const pct = Number(selectedCard.discount || 0);
    const savings = remaining * (pct / 100);
    plan.push({
      id: selectedCard.id,
      name: selectedCard.name,
      discountPercent: pct,
      amount: remaining,
      savings: savings,
      type: selectedCard.type,
      action: 'פתח ב-Google Pay / Apple Pay',
    });
    totalSavings += savings;
    remaining = 0;
  }

  return {
    id,
    label,
    subtitle,
    totalAmount: numAmount,
    totalSavings,
    effectiveDiscount: ((totalSavings / numAmount) * 100).toFixed(1),
    cardComparisons,
    plan,
  };
};

export const runOptimization = (
  walletState,
  targetAmountStr,
  currentStore,
  clubWallets = [],
  availableBrands = []
) => {
  const numAmount = parseFloat((targetAmountStr || '').toString().trim());
  if (isNaN(numAmount) || numAmount <= 0) return null;

  const cleanInput = (currentStore || '').trim().toLowerCase();

  const primaryStrategy = buildSingleStrategy({
    id: 'optimal',
    label: '⚡ מסלול מומלץ',
    subtitle: 'ניצול זיכויים, שוברים והנחות מועדון',
    walletState,
    numAmount,
    cleanInput,
    clubWallets,
    availableBrands,
    useExistingVouchers: true,
    useClubWallets: true,
  });

  const strategies = [primaryStrategy];
  const usedBalanceItems = primaryStrategy.plan.some(p => BALANCE_ITEM_TYPES.includes(p.type));
  const usedClub = primaryStrategy.plan.some(p => p.type === 'ClubWallet');
  const hasActiveWalletAlternative = walletState.some(
    item => !item.isLocked && (item.type === 'CreditCard' || item.balance > 0)
  );

  if (usedBalanceItems && clubWallets.length > 0) {
    strategies.push(
      buildSingleStrategy({
        id: 'club_only',
        label: '🛡️ שמור זיכויים/שוברים',
        subtitle: 'משאיר יתרות בארנק ומשתמש רק בהנחת מועדון',
        walletState,
        numAmount,
        cleanInput,
        clubWallets,
        availableBrands,
        useExistingVouchers: false,
        useClubWallets: true,
      })
    );
  } else if (usedClub && hasActiveWalletAlternative) {
    strategies.push(
      buildSingleStrategy({
        id: 'direct_wallet',
        label: '💳 ללא טעינת מועדון',
        subtitle: 'תשלום ישיר באשראי / יתרות קיימות בלבד',
        walletState,
        numAmount,
        cleanInput,
        clubWallets: [],
        availableBrands,
        useExistingVouchers: true,
        useClubWallets: false,
      })
    );
  }

  const activeCards = walletState
    .filter(item => item.type === 'CreditCard' && !item.isLocked)
    .sort((a, b) => (b.discount || 0) - (a.discount || 0));

  if (activeCards.length > 1) {
    for (const card of activeCards.slice(1, 3)) {
      strategies.push(
        buildSingleStrategy({
          id: `card_${card.id}`,
          label: `💳 ${card.name} (${Number(card.discount || 0)}%)`,
          subtitle: `השוואת חיסכון עם כרטיס ${card.name}`,
          walletState,
          numAmount,
          cleanInput,
          clubWallets,
          availableBrands,
          useExistingVouchers: true,
          useClubWallets: true,
          preferredCardId: card.id,
        })
      );
    }
  }

  return {
    ...primaryStrategy,
    strategies,
  };
};
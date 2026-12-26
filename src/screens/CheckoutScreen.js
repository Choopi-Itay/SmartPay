import React, { useState, useEffect, useMemo } from 'react';
import {
  StyleSheet, Text, View, TouchableOpacity, TextInput, ScrollView,
  Alert, Keyboard, Modal, ActivityIndicator, Linking, Image
} from 'react-native';
import { runOptimization, getDaysUntilExpiry } from '../utils/optimizer';
import {
  fetchAllGlobalClubs,
  fetchUserSelectedClubs,
  searchClubChainsByQuery,
  findWalletPaymentBenefits,
  findCatalogPromotions
} from '../services/clubBenefits';

const BALANCE_ITEM_TYPES = ['Voucher', 'GiftCard', 'StoreCredit'];

const CLUB_BADGE_THEMES = {
  pais: { bg: '#E0F2FE', text: '#0369A1', border: '#BAE6FD' },
  histadrut: { bg: '#F3E8FF', text: '#6B21A8', border: '#E9D5FF' },
  buyme: { bg: '#DCFCE7', text: '#166534', border: '#BBF7D0' },
  default: { bg: '#F1F5F9', text: '#334155', border: '#CBD5E1' },
};

function extractPromoPricing(promo) {
  const combined = `${promo.description || ''} | ${promo.short_description || ''} | ${promo.title || ''}`;

  const pairMatch = combined.match(/(\d+(?:\.\d+)?)\s*₪\s*במקום\s*(\d+(?:\.\d+)?)\s*₪/);
  if (pairMatch) {
    return {
      price: Number(pairMatch[1]),
      originalPrice: Number(pairMatch[2]),
    };
  }

  const singleMatch = combined.match(/(\d+(?:\.\d+)?)\s*₪/);
  if (singleMatch) {
    return {
      price: Number(singleMatch[1]),
      originalPrice: null,
    };
  }

  return { price: null, originalPrice: null };
}

export default function CheckoutScreen({
  userWallet, userPaymentMethods = [], availableBrands, clubsVersion = 0, onToggleLock, onConfirmPurchase
}) {
  const [storeName, setStoreName] = useState('');
  const [selectedExactStore, setSelectedExactStore] = useState(null);
  const [amount, setAmount] = useState('');
  const [recommendation, setRecommendation] = useState(null);
  const [selectedStrategyIndex, setSelectedStrategyIndex] = useState(0);
  const [showDropdown, setShowDropdown] = useState(false);

  const [activeClubKeys, setActiveClubKeys] = useState([]);
  const [paymentMethods, setPaymentMethods] = useState(userPaymentMethods || []);
  const [clubsDisplayMap, setClubsDisplayMap] = useState({});
  const [dbMatchedChains, setDbMatchedChains] = useState([]);
  const [searchingChains, setSearchingChains] = useState(false);
  const [walletBenefits, setWalletBenefits] = useState([]);
  const [excludedClubIds, setExcludedClubIds] = useState([]);
  const [catalogPromotions, setCatalogPromotions] = useState([]);
  const [showPromotions, setShowPromotions] = useState(true);
  const [selectedPromoClub, setSelectedPromoClub] = useState('ALL');
  const [sortPromosByPrice, setSortPromosByPrice] = useState(true);
  const [loadingClubData, setLoadingClubData] = useState(false);

  const [barcodeModalVisible, setBarcodeModalVisible] = useState(false);
  const [selectedItemForBarcode, setSelectedItemForBarcode] = useState(null);
  const [receiptViewerUrl, setReceiptViewerUrl] = useState(null);

  const hasActiveClubs = activeClubKeys.length > 0;
  const trimmedQuery = storeName.trim();
  const hasMinSearchChars = trimmedQuery.length >= 3;

  useEffect(() => {
    let isMounted = true;
    async function loadUserClubContext() {
      const [allClubs, selected] = await Promise.all([
        fetchAllGlobalClubs(),
        fetchUserSelectedClubs(),
      ]);
      if (!isMounted) return;

      const map = {};
      for (const c of allClubs) {
        map[c.club_key] = c.display_name;
      }
      const keys = selected.clubKeys || [];
      const methods = selected.paymentMethods || [];

      setClubsDisplayMap(map);
      setActiveClubKeys(keys);
      setPaymentMethods(methods);
    }

    loadUserClubContext();
    return () => {
      isMounted = false;
    };
  }, [clubsVersion, userWallet, userPaymentMethods]);

  useEffect(() => {
    const q = storeName.trim();
    if (!hasActiveClubs || q.length < 3) {
      setDbMatchedChains([]);
      setSearchingChains(false);
      return;
    }

    let cancelled = false;
    setSearchingChains(true);

    const timer = setTimeout(async () => {
      try {
        const matches = await searchClubChainsByQuery(q, activeClubKeys);
        if (!cancelled) {
          setDbMatchedChains(matches);
        }
      } catch (err) {
        console.log('Error searching club chains:', err);
        if (!cancelled) {
          setDbMatchedChains([]);
        }
      } finally {
        if (!cancelled) {
          setSearchingChains(false);
        }
      }
    }, 200);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [storeName, activeClubKeys, hasActiveClubs]);

  const resolveBrandNames = (rawBrands) => {
    if (!Array.isArray(rawBrands) || rawBrands.length === 0) return 'כללי / לא מוגדר';
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const cleanNames = rawBrands
      .map(b => {
        if (!b) return null;
        const found = availableBrands.find(ab => String(ab.id) === String(b) || ab.name === b);
        if (found) return found.name;
        if (uuidRegex.test(String(b))) return null;
        return String(b);
      })
      .filter(Boolean);

    return cleanNames.length > 0 ? [...new Set(cleanNames)].join(', ') : 'כללי';
  };

  const relevantStores = useMemo(() => {
    const storeMap = new Map();

    for (const item of userWallet) {
      if (
        !BALANCE_ITEM_TYPES.includes(item.type) ||
        Number(item.balance || 0) <= 0 ||
        item.isLocked ||
        getDaysUntilExpiry(item.expiryDate) <= 0
      ) {
        continue;
      }

      const rawBrands = item.applicableBrands || [];
      for (const b of rawBrands) {
        if (!b) continue;
        const found = availableBrands.find(ab => String(ab.id) === String(b) || ab.name === b);
        const brandName = (found ? found.name : String(b)).trim();
        if (!brandName || brandName === 'כללי') continue;

        const key = brandName.toLowerCase();
        const existing = storeMap.get(key) || {
          name: brandName,
          walletBalance: 0,
          hasClub: false,
        };
        existing.walletBalance += Number(item.balance || 0);
        storeMap.set(key, existing);
      }
    }

    if (hasActiveClubs && hasMinSearchChars) {
      for (const chainName of dbMatchedChains) {
        const cleanName = (chainName || '').trim();
        if (
          !cleanName ||
          cleanName.length > 50 ||
          /^(דגם|מארז|סט|כרטיס\s+ל)\s/i.test(cleanName) ||
          /מבית\s/i.test(cleanName)
        ) {
          continue;
        }
        const key = cleanName.toLowerCase();
        const existing = storeMap.get(key) || {
          name: cleanName,
          walletBalance: 0,
          hasClub: false,
        };
        existing.hasClub = true;
        storeMap.set(key, existing);
      }
    }

    if (!hasMinSearchChars) {
      for (const brand of availableBrands || []) {
        const cleanName = (typeof brand === 'string' ? brand : brand?.name || '').trim();
        if (!cleanName || cleanName === 'כללי') continue;
        const key = cleanName.toLowerCase();
        if (!storeMap.has(key)) {
          storeMap.set(key, {
            name: cleanName,
            walletBalance: 0,
            hasClub: false,
          });
        }
      }
    }

    return Array.from(storeMap.values()).sort((a, b) => {
      if (b.walletBalance !== a.walletBalance) return b.walletBalance - a.walletBalance;
      if (Boolean(b.hasClub) !== Boolean(a.hasClub)) return b.hasClub ? 1 : -1;
      return a.name.localeCompare(b.name, 'he');
    });
  }, [userWallet, availableBrands, hasActiveClubs, hasMinSearchChars, dbMatchedChains]);

  const filteredDropdownStores = useMemo(() => {
    const q = trimmedQuery.toLowerCase();
    const list = !q
      ? relevantStores
      : relevantStores.filter((s) => s.name.toLowerCase().includes(q));
    return list.slice(0, q ? 150 : 80);
  }, [relevantStores, trimmedQuery]);

  const promoClubOptions = useMemo(() => {
    const counts = new Map();
    for (const p of catalogPromotions) {
      const key = p.club_source || 'other';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return Array.from(counts.entries()).map(([key, count]) => ({
      key,
      label: clubsDisplayMap[key] || key,
      count,
    }));
  }, [catalogPromotions, clubsDisplayMap]);

  const displayedPromotions = useMemo(() => {
    const enriched = catalogPromotions
      .filter((p) => selectedPromoClub === 'ALL' || p.club_source === selectedPromoClub)
      .map((p) => ({
        ...p,
        _pricing: extractPromoPricing(p),
      }));

    if (!sortPromosByPrice) return enriched;

    return [...enriched].sort((a, b) => {
      const pa = a._pricing.price ?? Number.POSITIVE_INFINITY;
      const pb = b._pricing.price ?? Number.POSITIVE_INFINITY;
      return pa - pb;
    });
  }, [catalogPromotions, selectedPromoClub, sortPromosByPrice]);

  const getActiveClubWallets = (walletsList = walletBenefits, excludedList = excludedClubIds) => {
    if (!hasActiveClubs) return [];
    return walletsList.filter(b => !excludedList.includes(`club_${b.id}`));
  };

  useEffect(() => {
    const activeStore = selectedExactStore || storeName.trim();
    if (recommendation && activeStore && amount && parseFloat(amount) > 0) {
      const clubsToUse = selectedExactStore ? getActiveClubWallets() : [];
      const res = runOptimization(userWallet, amount, activeStore, clubsToUse, availableBrands);
      setRecommendation(res);
      setSelectedStrategyIndex(0);
    }
  }, [userWallet, walletBenefits, activeClubKeys, excludedClubIds]);

  const loadBenefitsForExactStore = async (exactName) => {
    setExcludedClubIds([]);
    setSelectedPromoClub('ALL');
    if (!hasActiveClubs || !exactName) {
      setWalletBenefits([]);
      setCatalogPromotions([]);
      return [];
    }

    setLoadingClubData(true);
    try {
      const [wallets, promos] = await Promise.all([
        findWalletPaymentBenefits(exactName, activeClubKeys, paymentMethods),
        findCatalogPromotions(exactName, activeClubKeys),
      ]);
      const enrichedWallets = wallets.map((w) => ({
        ...w,
        wallet_name:
          w.wallet_name || clubsDisplayMap[w.club_source] || w.club_source,
      }));
      setWalletBenefits(enrichedWallets);
      setCatalogPromotions(promos);
      if (promos.length > 0) {
        setShowPromotions(true);
      }
      return enrichedWallets;
    } catch (err) {
      console.log('Error loading club data:', err);
      return [];
    } finally {
      setLoadingClubData(false);
    }
  };

  const selectStoreFromDropdown = async (brandName) => {
    setStoreName(brandName);
    setSelectedExactStore(brandName);
    setShowDropdown(false);
    Keyboard.dismiss();

    const wallets = await loadBenefitsForExactStore(brandName);
    if (amount && parseFloat(amount) > 0) {
      const activeClubs = hasActiveClubs ? wallets : [];
      const res = runOptimization(userWallet, amount, brandName, activeClubs, availableBrands);
      setRecommendation(res);
      setSelectedStrategyIndex(0);
    }
  };

  const calculatePayment = async () => {
    Keyboard.dismiss();
    setShowDropdown(false);

    if (!amount || parseFloat(amount) <= 0) {
      Alert.alert('שגיאה', 'נא להזין סכום קנייה תקף');
      return;
    }

    const typed = storeName.trim();
    if (!typed) {
      Alert.alert('שגיאה', 'נא לבחור חנות מהרשימה או להזין שם חנות');
      return;
    }

    const matchedRelevant = relevantStores.find(
      (s) => s.name.toLowerCase() === typed.toLowerCase()
    );

    if (matchedRelevant) {
      const exactName = matchedRelevant.name;
      setStoreName(exactName);
      setSelectedExactStore(exactName);
      const wallets = await loadBenefitsForExactStore(exactName);
      const activeClubs = getActiveClubWallets(wallets, excludedClubIds);
      const res = runOptimization(userWallet, amount, exactName, activeClubs, availableBrands);
      setRecommendation(res);
      setSelectedStrategyIndex(0);
    } else {
      setSelectedExactStore(null);
      setWalletBenefits([]);
      setCatalogPromotions([]);
      const res = runOptimization(userWallet, amount, typed, [], availableBrands);
      setRecommendation(res);
      setSelectedStrategyIndex(0);
    }
  };

  const excludeItemFromPlan = (item) => {
    const activeStore = selectedExactStore || storeName.trim();
    if (item.type === 'ClubWallet') {
      const nextExcluded = [...excludedClubIds, item.id];
      setExcludedClubIds(nextExcluded);
      const res = runOptimization(
        userWallet,
        amount,
        activeStore,
        getActiveClubWallets(walletBenefits, nextExcluded),
        availableBrands
      );
      setRecommendation(res);
      setSelectedStrategyIndex(0);
      return;
    }

    onToggleLock(item.id);
    const updatedWallet = userWallet.map(w => w.id === item.id ? { ...w, isLocked: true } : w);
    const clubsToUse = selectedExactStore ? getActiveClubWallets() : [];
    const res = runOptimization(updatedWallet, amount, activeStore, clubsToUse, availableBrands);
    setRecommendation(res);
    setSelectedStrategyIndex(0);
  };

  const activeStrategy = recommendation?.strategies?.[selectedStrategyIndex] || recommendation;

  const handleConfirm = async () => {
    await onConfirmPurchase(activeStrategy);
    setRecommendation(null);
    setSelectedStrategyIndex(0);
    setExcludedClubIds([]);
    setAmount('');
  };

  const openBarcodeModalForItem = (itemPlan) => {
    const fullItem = userWallet.find(w => w.id === itemPlan.id);
    if (fullItem && fullItem.code) {
      setSelectedItemForBarcode(fullItem);
      setBarcodeModalVisible(true);
    } else if (itemPlan.code) {
      setSelectedItemForBarcode(itemPlan);
      setBarcodeModalVisible(true);
    } else {
      Alert.alert('אין ברקוד', 'לפריט זה לא הוגדר קוד או ברקוד במערכת.');
    }
  };

  const getItemIcon = (type) => {
    switch (type) {
      case 'ClubWallet':
        return '🏛️';
      case 'CreditCard':
        return '💳';
      case 'StoreCredit':
        return '🧾';
      case 'GiftCard':
        return '🎁';
      default:
        return '🎫';
    }
  };

  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 40 }} style={{ zIndex: 10 }} keyboardShouldPersistTaps="handled">
      <Text style={styles.headerTitle}>💰 מחשבון קופה מהיר</Text>

      <View style={styles.walletStatusCard}>
        <Text style={styles.walletTitle}>💳 יתרות זמינות בארנק:</Text>
        {userWallet.length === 0 ? (
          <Text style={{ textAlign: 'right', color: '#64748B', fontSize: 13 }}>אין פריטים בארנק</Text>
        ) : (
          userWallet.map(item => {
            const days = getDaysUntilExpiry(item.expiryDate);
            const brandText = resolveBrandNames(item.applicableBrands);
            const typeIcon = getItemIcon(item.type);

            return (
              <View key={item.id} style={styles.walletRowContainer}>
                <View style={styles.walletRow}>
                  <TouchableOpacity onPress={() => onToggleLock(item.id)} style={styles.lockToggleBtn}>
                    <Text style={styles.lockIconText}>{item.isLocked ? '🔒 נעול' : '🔓 פעיל'}</Text>
                  </TouchableOpacity>

                  <Text style={[styles.walletName, item.isLocked && styles.lockedText]}>
                    {typeIcon} {item.name} {days < 0 ? '(⚠️ פג תוקף)' : days < 30 ? `(⚠️ עוד ${days} ימים)` : ''}
                  </Text>

                  <Text style={[styles.walletBalance, item.isLocked && styles.lockedText]}>
                    {item.type === 'CreditCard'
                      ? (item.discount > 0 ? `${item.discount}% הנחה` : 'אשראי')
                      : `₪${Number(item.balance).toFixed(2)}`}
                  </Text>
                </View>
                <Text style={styles.brandTagText}>🏷️ מותגים: {brandText}</Text>
              </View>
            );
          })
        )}
      </View>

      <View style={[styles.inputCard, { zIndex: 100 }]}>
        <Text style={styles.label}>רשת / חנות (הקלד 3 אותיות לחיפוש במועדונים או בחר יתרה):</Text>

        <View style={{ position: 'relative', zIndex: 100 }}>
          <TextInput
            style={styles.input}
            value={storeName}
            onFocus={() => setShowDropdown(true)}
            onChangeText={(text) => {
              setStoreName(text);
              setSelectedExactStore(null);
              setShowDropdown(true);
            }}
            placeholder="הקלד לפחות 3 אותיות לחיפוש רשת..."
          />

          {showDropdown && (
            <View style={styles.dropdownContainer}>
              {searchingChains ? (
                <View style={styles.emptyDropdownBox}>
                  <ActivityIndicator size="small" color="#0369A1" />
                  <Text style={[styles.emptyDropdownText, { marginTop: 6 }]}>
                    מחפש במועדונים הפעילים...
                  </Text>
                </View>
              ) : filteredDropdownStores.length > 0 ? (
                <ScrollView nestedScrollEnabled={true} style={{ maxHeight: 220 }} keyboardShouldPersistTaps="handled">
                  {filteredDropdownStores.map((store) => (
                    <TouchableOpacity
                      key={store.name}
                      style={styles.dropdownRow}
                      onPress={() => selectStoreFromDropdown(store.name)}
                    >
                      <View style={styles.dropdownBadgesRow}>
                        {store.walletBalance > 0 && (
                          <View style={styles.walletBadge}>
                            <Text style={styles.walletBadgeText}>
                              🧾 ₪{store.walletBalance.toFixed(0)} בארנק
                            </Text>
                          </View>
                        )}
                        {store.hasClub && (
                          <View style={styles.clubMiniBadge}>
                            <Text style={styles.clubMiniBadgeText}>🏛️ מועדון</Text>
                          </View>
                        )}
                      </View>
                      <Text style={styles.dropdownText}>{store.name}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              ) : (
                <View style={styles.emptyDropdownBox}>
                  <Text style={styles.emptyDropdownText}>
                    {hasActiveClubs && trimmedQuery.length > 0 && trimmedQuery.length < 3
                      ? 'הקלד לפחות 3 אותיות לחיפוש רשתות במועדונים'
                      : 'אין זיכויים או הטבות מועדון לרשת זו'}
                  </Text>
                  <TouchableOpacity
                    style={styles.closeDropdownLink}
                    onPress={() => setShowDropdown(false)}
                  >
                    <Text style={styles.closeDropdownLinkText}>סגור רשימה והמשך לתשלום כללי</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          )}
        </View>

        <Text style={styles.label}>סכום לתשלום (₪):</Text>
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={(text) => {
            setAmount(text);
            const activeStore = selectedExactStore || storeName.trim();
            if (activeStore && parseFloat(text) > 0) {
              const clubsToUse = selectedExactStore ? getActiveClubWallets() : [];
              const res = runOptimization(userWallet, text, activeStore, clubsToUse, availableBrands);
              setRecommendation(res);
              setSelectedStrategyIndex(0);
            }
          }}
          keyboardType="numeric"
          placeholder="0.00"
        />

        <TouchableOpacity style={styles.calcButton} onPress={calculatePayment}>
          <Text style={styles.calcButtonText}>חשב הרכב תשלום אופטימלי</Text>
        </TouchableOpacity>
      </View>

      {hasActiveClubs && selectedExactStore && !activeStrategy && (loadingClubData || walletBenefits.length > 0) && (
        <View style={styles.clubCard}>
          <View style={styles.clubHeaderRow}>
            <Text style={styles.clubCardTitle}>🏛️ הטבות מועדונים זמינות לרשת זו</Text>
            {loadingClubData && <ActivityIndicator size="small" color="#0369A1" />}
          </View>
          {!loadingClubData && walletBenefits.map((benefit) => (
            <View key={benefit.id} style={styles.clubBenefitItem}>
              <View style={styles.clubItemTopRow}>
                <Text style={styles.clubBenefitName}>{benefit.title}</Text>
                {Number(benefit.discount_percent || 0) > 0 && (
                  <View style={styles.discountBadge}>
                    <Text style={styles.discountBadgeText}>{benefit.discount_percent}% הנחה</Text>
                  </View>
                )}
              </View>
              <Text style={styles.clubWalletSub}>
                {clubsDisplayMap[benefit.club_source] || benefit.wallet_name}
                {benefit.recommendedCardLabel
                  ? ` • כרטיס: ${benefit.recommendedCardLabel}`
                  : benefit.requiresLinkedCard
                    ? ' • טרם שויך כרטיס פיזי למועדון'
                    : ''}
              </Text>
            </View>
          ))}
        </View>
      )}

      {activeStrategy && (
        <View style={styles.resultCard}>
          <Text style={styles.resultTitle}>🎯 תוכנית תשלום עבור {selectedExactStore || storeName}:</Text>

          {!selectedExactStore && (
            <Text style={styles.noBrandNote}>
              ℹ️ אין זיכויים ייעודיים או הטבות מועדון לרשת זו — מחושב לפי תווים כלליים / אשראי
            </Text>
          )}

          {recommendation?.strategies?.length > 1 ? (
            <View style={styles.strategyTabsRow}>
              {recommendation.strategies.map((strat, idx) => {
                const isSelected = idx === selectedStrategyIndex;
                const stratFinal = Math.max(
                  0,
                  (parseFloat(amount) || 0) - Number(strat.totalSavings || 0)
                );
                return (
                  <TouchableOpacity
                    key={strat.id}
                    style={[styles.strategyTab, isSelected && styles.activeStrategyTab]}
                    onPress={() => setSelectedStrategyIndex(idx)}
                  >
                    <Text style={[styles.strategyTabTitle, isSelected && styles.activeStrategyTabText]}>
                      {strat.label}
                    </Text>
                    <Text style={[styles.strategyTabFinal, isSelected && styles.activeStrategyTabText]}>
                      סופי ₪{stratFinal.toFixed(0)}
                    </Text>
                    <Text style={[styles.strategyTabSub, isSelected && styles.activeStrategyTabSubText]}>
                      חיסכון ₪{strat.totalSavings.toFixed(0)} ({strat.effectiveDiscount}%)
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : (
            <View style={styles.singleSummaryRow}>
              <Text style={styles.finalHeader}>
                סופי לתשלום: ₪{Math.max(0, (parseFloat(amount) || 0) - Number(activeStrategy.totalSavings || 0)).toFixed(2)}
              </Text>
              <Text style={styles.savingsHeader}>
                חיסכון: ₪{activeStrategy.totalSavings.toFixed(2)} ({activeStrategy.effectiveDiscount}%)
              </Text>
            </View>
          )}

          {activeStrategy.subtitle ? (
            <Text style={styles.strategySubtitle}>{activeStrategy.subtitle}</Text>
          ) : null}

          {activeStrategy.plan.length === 0 ? (
            <Text style={{ textAlign: 'center', color: '#64748B', marginVertical: 10 }}>לא נמצאו שוברים או כרטיסים תקפים לרשת זו</Text>
          ) : (
            activeStrategy.plan.map((item, index) => {
              const fullWalletItem = userWallet.find((w) => w.id === item.id);
              const barcodeCode = item.code || fullWalletItem?.code;
              const receiptUrl = item.receiptImageUrl || fullWalletItem?.receiptImageUrl;

              return (
                <View
                  key={index}
                  style={[styles.planItem, item.type === 'ClubWallet' && styles.clubPlanItem]}
                >
                  <View style={styles.planItemHeader}>
                    <Text style={styles.planName}>
                      {getItemIcon(item.type)} {item.name}
                    </Text>
                    <TouchableOpacity style={styles.excludeBtn} onPress={() => excludeItemFromPlan(item)}>
                      <Text style={styles.excludeBtnText}>🚫 אל תשתמש</Text>
                    </TouchableOpacity>
                  </View>

                  {item.cardLabel && item.type === 'ClubWallet' ? (
                    <Text style={styles.clubCardTargetText}>💳 כרטיס מומלץ לחיוב: {item.cardLabel}</Text>
                  ) : null}

                  {item.daysLeft !== undefined && item.daysLeft < 30 && (
                    <Text style={styles.warningText}>⚠️ תו זה פג בעוד {item.daysLeft} ימים!</Text>
                  )}

                  <Text style={styles.planAmount}>סכום לכיסוי בקופה: ₪{item.amount.toFixed(2)}</Text>
                  <Text style={styles.planSavings}>חיסכון: ₪{item.savings.toFixed(2)}</Text>

                  <View style={{ marginTop: 10, gap: 8 }}>
                    {['Voucher', 'GiftCard', 'StoreCredit'].includes(item.type) ? (
                      <>
                        {barcodeCode ? (
                          <TouchableOpacity
                            style={styles.showBarcodeCheckoutBtnFull}
                            onPress={() => openBarcodeModalForItem(item)}
                          >
                            <Text style={styles.showBarcodeCheckoutBtnFullText}>🔍 הצג ברקוד / קוד לקופה</Text>
                          </TouchableOpacity>
                        ) : null}

                        {receiptUrl ? (
                          <TouchableOpacity
                            style={styles.showReceiptCheckoutBtnFull}
                            onPress={() => setReceiptViewerUrl(receiptUrl)}
                          >
                            <Text style={styles.showReceiptCheckoutBtnFullText}>🧾 הצג צילום זיכוי פיזי לקופה</Text>
                          </TouchableOpacity>
                        ) : null}

                        {!barcodeCode && !receiptUrl ? (
                          <View style={styles.clubActionBox}>
                            <Text style={styles.clubActionTitle}>🧾 זיכוי מחנות ללא ברקוד — הזדהה בקופה</Text>
                          </View>
                        ) : null}
                      </>
                    ) : item.type === 'ClubWallet' ? (
                      <View style={styles.clubActionBox}>
                        {item.paymentMode === 'billing_discount' ? (
                          <>
                            <Text style={styles.clubActionTitle}>
                              {item.cardLabel
                                ? `💳 שלף ושלם עם ${item.cardLabel} (${item.discountPercent}% במעמד החיוב)`
                                : `💳 שלם בכרטיס המועדון (${item.discountPercent}% במעמד החיוב)`}
                            </Text>
                            <Text style={styles.clubActionSub}>
                              חיוב משוער אחרי הנחה: ₪{item.actualPay.toFixed(2)}
                              {item.eligibleCards?.length > 1
                                ? ` • כרטיסים מתאימים נוספים: ${item.eligibleCards.slice(1).map((c) => c.displayLabel).join(', ')}`
                                : ''}
                              {item.missingLinkedCard
                                ? ' • שייך את הכרטיס בלשונית "ניהול ארנק" לזיהוי מדויק'
                                : ''}
                            </Text>
                          </>
                        ) : (
                          <>
                            <Text style={styles.clubActionTitle}>
                              💳 טען ₪{item.amount.toFixed(2)} בארנק ({item.discountPercent}% הנחה)
                            </Text>
                            <Text style={styles.clubActionSub}>
                              תשלום בפועל בכרטיס: ₪{item.actualPay.toFixed(2)}
                              {item.cardLabel ? ` • באמצעות ${item.cardLabel}` : ''}
                              {item.redimType ? ` • ${item.redimType}` : ''}
                            </Text>
                          </>
                        )}
                      </View>
                    ) : (
                      <TouchableOpacity
                        style={styles.actionBtn}
                        onPress={() => {
                          Keyboard.dismiss();
                          Alert.alert('Google / Apple Pay', `הפעלת NFC עבור ${item.name}`);
                        }}
                      >
                        <Text style={styles.actionBtnText}>💳 שלם ב-NFC / אשראי</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              );
            })
          )}

          {activeStrategy.plan.length > 0 && (
            <TouchableOpacity style={styles.confirmBtn} onPress={handleConfirm}>
              <Text style={styles.confirmBtnText}>✓ ביצעתי את הקנייה (עדכן יתרה)</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {hasActiveClubs && selectedExactStore && (loadingClubData || catalogPromotions.length > 0) && (
        <View style={styles.promoSection}>
          <TouchableOpacity
            style={styles.promoHeaderBtn}
            onPress={() => setShowPromotions(prev => !prev)}
          >
            <Text style={styles.promoHeaderTitle}>
              🎁 מבצעים והטבות מוצר ברשת ({catalogPromotions.length})
            </Text>
            <Text style={styles.promoToggleText}>
              {showPromotions ? '▲ הסתר' : '▼ הצג'}
            </Text>
          </TouchableOpacity>

          {loadingClubData && <ActivityIndicator size="small" color="#B45309" style={{ marginTop: 10 }} />}

          {!loadingClubData && showPromotions && (
            <>
              <View style={styles.promoControlsRow}>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.promoPillsContainer}
                >
                  {promoClubOptions.length > 1 && (
                    <TouchableOpacity
                      style={[
                        styles.promoFilterPill,
                        selectedPromoClub === 'ALL' && styles.promoFilterPillActive,
                      ]}
                      onPress={() => setSelectedPromoClub('ALL')}
                    >
                      <Text
                        style={[
                          styles.promoFilterPillText,
                          selectedPromoClub === 'ALL' && styles.promoFilterPillTextActive,
                        ]}
                      >
                        הכל ({catalogPromotions.length})
                      </Text>
                    </TouchableOpacity>
                  )}

                  {promoClubOptions.map((opt) => {
                    const isSelected = selectedPromoClub === opt.key;
                    return (
                      <TouchableOpacity
                        key={opt.key}
                        style={[
                          styles.promoFilterPill,
                          isSelected && styles.promoFilterPillActive,
                        ]}
                        onPress={() =>
                          setSelectedPromoClub(isSelected && promoClubOptions.length > 1 ? 'ALL' : opt.key)
                        }
                      >
                        <Text
                          style={[
                            styles.promoFilterPillText,
                            isSelected && styles.promoFilterPillTextActive,
                          ]}
                        >
                          {opt.label} ({opt.count})
                        </Text>
                      </TouchableOpacity>
                    );
                  })}

                  <TouchableOpacity
                    style={[
                      styles.promoSortPill,
                      sortPromosByPrice && styles.promoSortPillActive,
                    ]}
                    onPress={() => setSortPromosByPrice((prev) => !prev)}
                  >
                    <Text
                      style={[
                        styles.promoSortPillText,
                        sortPromosByPrice && styles.promoSortPillTextActive,
                      ]}
                    >
                      {sortPromosByPrice ? '✓ ממוין לפי מחיר ↑' : '⇅ מיין לפי מחיר'}
                    </Text>
                  </TouchableOpacity>
                </ScrollView>
              </View>

              {displayedPromotions.map((promo) => {
                const theme = CLUB_BADGE_THEMES[promo.club_source] || CLUB_BADGE_THEMES.default;
                const { price, originalPrice } = promo._pricing;

                return (
                  <View key={promo.id} style={styles.promoItemCard}>
                    <View style={styles.promoCardTopRow}>
                      <View
                        style={[
                          styles.promoClubPill,
                          { backgroundColor: theme.bg, borderColor: theme.border },
                        ]}
                      >
                        <Text style={[styles.promoClubPillText, { color: theme.text }]}>
                          🏛️ {clubsDisplayMap[promo.club_source] || promo.club_source}
                        </Text>
                      </View>

                      {price !== null && (
                        <View style={styles.promoPriceTag}>
                          <Text style={styles.promoPriceMain}>₪{price}</Text>
                          {originalPrice !== null && originalPrice > price && (
                            <Text style={styles.promoPriceOrig}>₪{originalPrice}</Text>
                          )}
                        </View>
                      )}
                    </View>

                    <Text style={styles.promoItemTitle}>{promo.title}</Text>

                    {promo.short_description && promo.short_description !== promo.title ? (
                      <Text style={styles.promoItemSubDesc}>{promo.short_description}</Text>
                    ) : null}

                    {promo.description ? (
                      <Text style={styles.promoItemDesc}>{promo.description}</Text>
                    ) : null}

                    {promo.terms_of_use ? (
                      <View style={styles.promoTermsBox}>
                        <Text style={styles.promoItemTerms}>ℹ️ {promo.terms_of_use}</Text>
                      </View>
                    ) : null}

                    {promo.url ? (
                      <TouchableOpacity
                        style={styles.promoLinkBtn}
                        onPress={() => Linking.openURL(promo.url)}
                      >
                        <Text style={styles.promoLink}>פתח קטגוריה באתר המועדון ↗</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                );
              })}
            </>
          )}
        </View>
      )}

      <Modal
        visible={barcodeModalVisible}
        animationType="fade"
        transparent={true}
        onRequestClose={() => setBarcodeModalVisible(false)}
      >
        <View style={styles.barcodeModalOverlay}>
          <View style={styles.barcodeCard}>
            <Text style={styles.barcodeModalTitle}>{selectedItemForBarcode?.name}</Text>
            <Text style={styles.barcodeModalSubtitle}>הצג ברקוד זה לקופאי בסיום הקנייה</Text>

            <View style={styles.barcodeVisualBox}>
              <View style={styles.barcodeLines}>
                <View style={[styles.barLine, { width: 4 }]} />
                <View style={[styles.barLine, { width: 2 }]} />
                <View style={[styles.barLine, { width: 6 }]} />
                <View style={[styles.barLine, { width: 3 }]} />
                <View style={[styles.barLine, { width: 5 }]} />
                <View style={[styles.barLine, { width: 2 }]} />
                <View style={[styles.barLine, { width: 4 }]} />
                <View style={[styles.barLine, { width: 6 }]} />
                <View style={[styles.barLine, { width: 3 }]} />
                <View style={[styles.barLine, { width: 5 }]} />
                <View style={[styles.barLine, { width: 2 }]} />
                <View style={[styles.barLine, { width: 4 }]} />
              </View>
              <Text style={styles.barcodeLargeText}>
                {selectedItemForBarcode?.code}
              </Text>
            </View>

            {selectedItemForBarcode?.balance !== undefined && (
              <Text style={styles.barcodeBalanceText}>
                יתרה עדכנית: ₪{Number(selectedItemForBarcode.balance).toFixed(2)}
              </Text>
            )}

            <TouchableOpacity
              style={styles.closeBarcodeButton}
              onPress={() => setBarcodeModalVisible(false)}
            >
              <Text style={styles.closeBarcodeButtonText}>סגור חלון</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal
        visible={Boolean(receiptViewerUrl)}
        transparent={true}
        animationType="fade"
        onRequestClose={() => setReceiptViewerUrl(null)}
      >
        <View style={styles.receiptViewerOverlay}>
          {receiptViewerUrl ? (
            <Image
              source={{ uri: receiptViewerUrl }}
              style={styles.receiptViewerImage}
              resizeMode="contain"
            />
          ) : null}
          <TouchableOpacity
            style={styles.closeReceiptViewerBtn}
            onPress={() => setReceiptViewerUrl(null)}
          >
            <Text style={styles.closeReceiptViewerText}>סגור תמונה</Text>
          </TouchableOpacity>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  headerTitle: { fontSize: 22, fontWeight: 'bold', textAlign: 'center', marginVertical: 15, color: '#0F172A' },
  walletStatusCard: { backgroundColor: '#F1F5F9', padding: 15, borderRadius: 12, marginBottom: 15, borderWidth: 1, borderColor: '#E2E8F0' },
  walletTitle: { fontSize: 14, fontWeight: 'bold', color: '#334155', marginBottom: 8, textAlign: 'right' },
  walletRowContainer: { borderBottomWidth: 1, borderBottomColor: '#CBD5E1', paddingVertical: 8 },
  walletRow: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center' },
  brandTagText: { fontSize: 12, color: '#0284C7', textAlign: 'right', marginTop: 3 },
  walletName: { fontSize: 14, fontWeight: '600', color: '#1E293B', flex: 1, textAlign: 'right', marginHorizontal: 8 },
  walletBalance: { fontSize: 14, fontWeight: 'bold', color: '#0284C7' },
  lockToggleBtn: { backgroundColor: '#E2E8F0', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  lockIconText: { fontSize: 12, fontWeight: 'bold', color: '#334155' },
  lockedText: { textDecorationLine: 'line-through', opacity: 0.5 },
  inputCard: { backgroundColor: '#FFF', padding: 20, borderRadius: 16, elevation: 4 },
  label: { fontSize: 15, fontWeight: '600', color: '#334155', marginBottom: 6, textAlign: 'right' },
  input: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, padding: 10, fontSize: 16, marginBottom: 14, textAlign: 'right' },
  dropdownContainer: { position: 'absolute', top: 50, left: 0, right: 0, backgroundColor: '#FFF', borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, elevation: 5, zIndex: 999, overflow: 'hidden' },
  dropdownRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 12, borderBottomWidth: 1, borderBottomColor: '#F1F5F9' },
  dropdownText: { fontSize: 15, fontWeight: '600', color: '#0F172A', textAlign: 'right' },
  dropdownBadgesRow: { flexDirection: 'row', gap: 6 },
  walletBadge: { backgroundColor: '#DCFCE7', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  walletBadgeText: { fontSize: 11, fontWeight: 'bold', color: '#166534' },
  clubMiniBadge: { backgroundColor: '#E0F2FE', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  clubMiniBadgeText: { fontSize: 11, fontWeight: 'bold', color: '#0369A1' },
  emptyDropdownBox: { padding: 14, alignItems: 'center' },
  emptyDropdownText: { fontSize: 13, color: '#64748B', textAlign: 'center', marginBottom: 6 },
  closeDropdownLink: { paddingVertical: 4, paddingHorizontal: 10, backgroundColor: '#F1F5F9', borderRadius: 6 },
  closeDropdownLinkText: { fontSize: 12, fontWeight: 'bold', color: '#0284C7' },
  calcButton: { backgroundColor: '#16A34A', padding: 16, borderRadius: 10, alignItems: 'center' },
  calcButtonText: { color: '#FFF', fontSize: 18, fontWeight: 'bold' },

  clubCard: { marginTop: 20, backgroundColor: '#F0F9FF', padding: 16, borderRadius: 16, borderWidth: 1, borderColor: '#BAE6FD' },
  clubHeaderRow: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  clubCardTitle: { fontSize: 16, fontWeight: 'bold', color: '#0369A1', textAlign: 'right' },
  clubBenefitItem: { backgroundColor: '#FFF', padding: 12, borderRadius: 10, marginTop: 8, borderWidth: 1, borderColor: '#E0F2FE' },
  clubItemTopRow: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center' },
  clubBenefitName: { fontSize: 15, fontWeight: 'bold', color: '#0F172A', flex: 1, textAlign: 'right', marginLeft: 8 },
  discountBadge: { backgroundColor: '#DCFCE7', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  discountBadgeText: { color: '#166534', fontWeight: 'bold', fontSize: 13 },
  clubWalletSub: { fontSize: 13, color: '#334155', textAlign: 'right', marginTop: 4 },

  promoSection: { marginTop: 18, backgroundColor: '#FFFBEB', padding: 14, borderRadius: 16, borderWidth: 1, borderColor: '#FDE68A' },
  promoHeaderBtn: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center' },
  promoHeaderTitle: { fontSize: 15, fontWeight: 'bold', color: '#92400E' },
  promoToggleText: { fontSize: 13, fontWeight: '600', color: '#B45309' },
  promoControlsRow: { marginTop: 10, marginBottom: 2 },
  promoPillsContainer: { flexDirection: 'row-reverse', gap: 6, paddingVertical: 2 },
  promoFilterPill: { backgroundColor: '#FFF', borderWidth: 1, borderColor: '#FCD34D', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 20 },
  promoFilterPillActive: { backgroundColor: '#B45309', borderColor: '#B45309' },
  promoFilterPillText: { fontSize: 12, fontWeight: '600', color: '#92400E' },
  promoFilterPillTextActive: { color: '#FFF' },
  promoSortPill: { backgroundColor: '#FEF3C7', borderWidth: 1, borderColor: '#F59E0B', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 20 },
  promoSortPillActive: { backgroundColor: '#0F172A', borderColor: '#0F172A' },
  promoSortPillText: { fontSize: 12, fontWeight: '600', color: '#78350F' },
  promoSortPillTextActive: { color: '#FFF' },
  promoItemCard: { backgroundColor: '#FFF', padding: 14, borderRadius: 12, marginTop: 10, borderWidth: 1, borderColor: '#FDE68A', shadowColor: '#000', shadowOpacity: 0.04, shadowRadius: 4, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  promoCardTopRow: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  promoClubPill: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 8, borderWidth: 1 },
  promoClubPillText: { fontSize: 11, fontWeight: 'bold' },
  promoPriceTag: { flexDirection: 'row-reverse', alignItems: 'baseline', gap: 6, backgroundColor: '#ECFDF5', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  promoPriceMain: { fontSize: 15, fontWeight: 'bold', color: '#047857' },
  promoPriceOrig: { fontSize: 12, color: '#94A3B8', textDecorationLine: 'line-through' },
  promoItemTitle: { fontSize: 14, fontWeight: 'bold', color: '#0F172A', textAlign: 'right', lineHeight: 20 },
  promoItemSubDesc: { fontSize: 12, color: '#475569', textAlign: 'right', marginTop: 4 },
  promoItemDesc: { fontSize: 12, color: '#0369A1', fontWeight: '500', textAlign: 'right', marginTop: 4 },
  promoTermsBox: { backgroundColor: '#F8FAFC', paddingHorizontal: 8, paddingVertical: 5, borderRadius: 6, marginTop: 8 },
  promoItemTerms: { fontSize: 11, color: '#64748B', textAlign: 'right' },
  promoLinkBtn: { marginTop: 8, alignSelf: 'flex-start' },
  promoLink: { fontSize: 12, color: '#0284C7', fontWeight: 'bold' },

  resultCard: { marginTop: 20, backgroundColor: '#EFF6FF', padding: 20, borderRadius: 16, borderWidth: 1, borderColor: '#BFDBFE' },
  resultTitle: { fontSize: 20, fontWeight: 'bold', color: '#1E40AF', textAlign: 'right' },
  noBrandNote: { fontSize: 12, color: '#475569', textAlign: 'right', marginTop: 4 },
  strategyTabsRow: { flexDirection: 'row-reverse', gap: 8, marginTop: 12, marginBottom: 6 },
  strategyTab: { flex: 1, backgroundColor: '#FFF', padding: 10, borderRadius: 10, borderWidth: 1, borderColor: '#93C5FD', alignItems: 'center' },
  activeStrategyTab: { backgroundColor: '#1E40AF', borderColor: '#1E40AF' },
  strategyTabTitle: { fontSize: 12, fontWeight: 'bold', color: '#1E40AF', textAlign: 'center' },
  strategyTabFinal: { fontSize: 15, fontWeight: 'bold', color: '#0F172A', marginTop: 4, textAlign: 'center' },
  strategyTabSub: { fontSize: 11, fontWeight: '600', color: '#15803D', marginTop: 2, textAlign: 'center' },
  activeStrategyTabText: { color: '#FFF' },
  activeStrategyTabSubText: { color: '#DCFCE7' },
  strategySubtitle: { fontSize: 12, color: '#475569', textAlign: 'right', marginTop: 4 },
  singleSummaryRow: { marginVertical: 8, alignItems: 'flex-end' },
  finalHeader: { fontSize: 20, fontWeight: 'bold', color: '#0F172A', textAlign: 'right' },
  savingsHeader: { fontSize: 15, fontWeight: 'bold', color: '#16A34A', textAlign: 'right', marginTop: 2 },
  planItem: { backgroundColor: '#FFF', padding: 14, borderRadius: 10, marginVertical: 8, borderWidth: 1, borderColor: '#E2E8F0' },
  clubPlanItem: { borderColor: '#38BDF8', backgroundColor: '#F8FAFC' },
  planItemHeader: { flexDirection: 'row-reverse', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  planName: { fontSize: 16, fontWeight: 'bold', textAlign: 'right', color: '#0F172A', flex: 1 },
  clubCardTargetText: { fontSize: 13, fontWeight: 'bold', color: '#0369A1', textAlign: 'right', marginBottom: 4 },
  excludeBtn: { backgroundColor: '#FEE2E2', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: '#FCA5A5' },
  excludeBtnText: { color: '#991B1B', fontSize: 12, fontWeight: 'bold' },
  planAmount: { fontSize: 15, textAlign: 'right', color: '#475569', marginTop: 4 },
  planSavings: { fontSize: 14, textAlign: 'right', color: '#16A34A', fontWeight: '600', marginTop: 2 },
  clubActionBox: { backgroundColor: '#E0F2FE', padding: 10, borderRadius: 8, borderWidth: 1, borderColor: '#BAE6FD' },
  clubActionTitle: { fontSize: 14, fontWeight: 'bold', color: '#0369A1', textAlign: 'right' },
  clubActionSub: { fontSize: 13, color: '#0F172A', textAlign: 'right', marginTop: 3 },
  showBarcodeCheckoutBtnFull: { backgroundColor: '#0284C7', padding: 12, borderRadius: 8, alignItems: 'center' },
  showBarcodeCheckoutBtnFullText: { color: '#FFF', fontSize: 15, fontWeight: 'bold' },
  showReceiptCheckoutBtnFull: { backgroundColor: '#FEF3C7', padding: 12, borderRadius: 8, alignItems: 'center', borderWidth: 1, borderColor: '#F59E0B' },
  showReceiptCheckoutBtnFullText: { color: '#92400E', fontSize: 15, fontWeight: 'bold' },
  actionBtn: { backgroundColor: '#475569', padding: 12, borderRadius: 8, alignItems: 'center' },
  actionBtnText: { color: '#FFF', fontSize: 15, fontWeight: 'bold' },
  confirmBtn: { backgroundColor: '#0F172A', padding: 16, borderRadius: 10, alignItems: 'center', marginTop: 16 },
  confirmBtnText: { color: '#FFF', fontSize: 16, fontWeight: 'bold' },
  warningText: { fontSize: 13, color: '#DC2626', fontWeight: 'bold', textAlign: 'right', marginTop: 2 },

  barcodeModalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  barcodeCard: { backgroundColor: '#FFF', width: '100%', borderRadius: 20, padding: 24, alignItems: 'center', elevation: 5 },
  barcodeModalTitle: { fontSize: 22, fontWeight: 'bold', color: '#1E293B', marginBottom: 4, textAlign: 'center' },
  barcodeModalSubtitle: { fontSize: 14, color: '#64748B', marginBottom: 24, textAlign: 'center' },
  barcodeVisualBox: { backgroundColor: '#F8FAFC', borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 12, padding: 20, width: '100%', alignItems: 'center', marginBottom: 20 },
  barcodeLines: { flexDirection: 'row', height: 60, alignItems: 'center', justifyContent: 'center', gap: 4, marginBottom: 12 },
  barLine: { backgroundColor: '#0F172A', height: '100%', borderRadius: 1 },
  barcodeLargeText: { fontSize: 22, fontWeight: 'bold', color: '#0F172A', letterSpacing: 2 },
  barcodeBalanceText: { fontSize: 16, fontWeight: '600', color: '#0284C7', marginBottom: 20 },
  closeBarcodeButton: { backgroundColor: '#334155', paddingVertical: 12, paddingHorizontal: 30, borderRadius: 10, width: '100%', alignItems: 'center' },
  closeBarcodeButtonText: { color: '#FFF', fontSize: 16, fontWeight: 'bold' },

  receiptViewerOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.9)', justifyContent: 'center', alignItems: 'center', padding: 16 },
  receiptViewerImage: { width: '100%', height: '78%', borderRadius: 12 },
  closeReceiptViewerBtn: { backgroundColor: '#FFF', paddingVertical: 12, paddingHorizontal: 30, borderRadius: 10, marginTop: 16 },
  closeReceiptViewerText: { color: '#0F172A', fontWeight: 'bold', fontSize: 16 },
});
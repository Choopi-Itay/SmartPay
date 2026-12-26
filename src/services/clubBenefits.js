import { supabase } from '../../supabase';

const CACHE_TTL_MS = 15 * 60 * 1000;

let cachedGlobalClubs = null;
let cachedGlobalClubsAt = 0;

let cachedChainsByKey = new Map();

const CLUB_SOURCE_ALIASES = {
  hot: ['hot'],
  pais: ['pais'],
  buyme: ['buyme'],
  histadrut: ['histadrut'],
  htzone: ['htzone', 'hitechzone', 'hi_tech_zone'],
  isracard: ['isracard'],
};

export function escapePostgrestTerm(value) {
  return String(value || '')
    .replace(/[%_*(),]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function expandClubSourceKeys(keys = []) {
  const expanded = new Set();
  for (const rawKey of keys || []) {
    const normalized = String(rawKey || '').trim().toLowerCase();
    if (!normalized) continue;
    expanded.add(normalized);
    const aliases = CLUB_SOURCE_ALIASES[normalized];
    if (Array.isArray(aliases)) {
      for (const alias of aliases) {
        expanded.add(alias);
      }
    }
  }
  return Array.from(expanded);
}

export function invalidateClubCache() {
  cachedGlobalClubs = null;
  cachedGlobalClubsAt = 0;
  cachedChainsByKey.clear();
}

export function addChainCandidate(canonicalMap, rawName, hasClub = true) {
  const clean = String(rawName || '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/^רשת\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    !clean ||
    clean.length < 2 ||
    clean.length > 50 ||
    /^(דגם|מארז|סט|כרטיס\s+ל)\s/i.test(clean) ||
    /מבית\s/i.test(clean)
  ) {
    return;
  }

  const key = clean.toLowerCase();
  const existing = canonicalMap.get(key);
  if (!existing) {
    canonicalMap.set(key, { name: clean, hasClub: Boolean(hasClub) });
  } else if (hasClub) {
    existing.hasClub = true;
  }
}

export async function fetchAllGlobalClubs(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedGlobalClubs && now - cachedGlobalClubsAt < CACHE_TTL_MS) {
    return cachedGlobalClubs;
  }

  const { data, error } = await supabase
    .from('global_clubs')
    .select('id, club_key, display_name, club_type, synced_items_count')
    .order('display_name', { ascending: true });

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] fetchAllGlobalClubs error:', error.message);
    return cachedGlobalClubs || [];
  }

  cachedGlobalClubs = data;
  cachedGlobalClubsAt = now;
  return data;
}

const PAYMENT_METHOD_SELECT = `
  id,
  user_id,
  method_type,
  club_id,
  issuer_club_id,
  last_4_digits,
  card_nickname,
  created_at,
  club:club_id (id, club_key, display_name, club_type),
  issuer_club:issuer_club_id (id, club_key, display_name, club_type)
`;

function formatPaymentMethod(row) {
  if (!row) return null;

  const clubKey = row.club?.club_key || row.club_key || null;
  const issuerKey = row.issuer_club?.club_key || row.issuer_club_key || null;
  const clubDisplayName = row.club?.display_name || row.club_display_name || row.club_name || null;
  const issuerDisplayName = row.issuer_club?.display_name || row.issuer_club_display_name || row.issuer_name || null;
  const last4 = row.last_4_digits ? String(row.last_4_digits).replace(/\D/g, '').slice(-4) : null;

  const fallbackLabel =
    row.method_type === 'credit_card'
      ? [issuerDisplayName, clubDisplayName].filter(Boolean).join(' — ') || 'כרטיס אשראי'
      : clubDisplayName || 'חברות מועדון';

  const baseLabel = (row.card_nickname || '').trim() || fallbackLabel;
  const hasLast4Already = last4 && baseLabel.includes(last4);
  const displayLabel = last4 && !hasLast4Already ? `${baseLabel} (${last4})` : baseLabel;

  return {
    ...row,
    last_4_digits: last4 || null,
    club_key: clubKey,
    club_display_name: clubDisplayName,
    club_name: clubDisplayName,
    issuer_club_key: issuerKey,
    issuer_club_display_name: issuerDisplayName,
    issuer_name: issuerDisplayName,
    displayLabel,
  };
}

function buildDefaultCardNickname(clubs = [], issuerClubId = null, clubId = null) {
  const issuer = clubs.find((c) => String(c.id) === String(issuerClubId));
  const club = clubs.find((c) => String(c.id) === String(clubId));
  return [issuer?.display_name, club?.display_name].filter(Boolean).join(' — ') || null;
}

export async function fetchUserPaymentMethods() {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) return [];

  const { data, error } = await supabase
    .from('user_payment_methods')
    .select(PAYMENT_METHOD_SELECT)
    .eq('user_id', userId)
    .order('created_at', { ascending: true });

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] fetchUserPaymentMethods error:', error.message);
    return [];
  }

  return data.map(formatPaymentMethod).filter(Boolean);
}

export async function fetchUserActiveClubKeys() {
  const methods = await fetchUserPaymentMethods();
  const keys = new Set();

  for (const m of methods) {
    if (m.club_key) keys.add(String(m.club_key).toLowerCase());
    if (m.issuer_club_key) keys.add(String(m.issuer_club_key).toLowerCase());
  }

  return Array.from(keys);
}

export async function fetchUserSelectedClubs() {
  const [globalClubs, paymentMethods] = await Promise.all([
    fetchAllGlobalClubs(),
    fetchUserPaymentMethods(),
  ]);

  const membershipClubIds = new Set();
  const linkedCardClubIds = new Set();
  const clubKeys = new Set();

  for (const m of paymentMethods) {
    if (m.method_type === 'club_membership' && m.club_id) {
      membershipClubIds.add(m.club_id);
    } else if (m.method_type === 'credit_card' && m.club_id) {
      linkedCardClubIds.add(m.club_id);
    }

    if (m.club_key) clubKeys.add(String(m.club_key).toLowerCase());
    if (m.issuer_club_key) clubKeys.add(String(m.issuer_club_key).toLowerCase());
  }

  return {
    clubs: globalClubs,
    clubIds: Array.from(membershipClubIds),
    linkedCardClubIds: Array.from(linkedCardClubIds),
    clubKeys: Array.from(clubKeys),
    paymentMethods,
  };
}

export async function setUserClubMembership(clubId, isSelected) {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) {
    throw new Error('משתמש לא מחובר');
  }
  if (!clubId) {
    throw new Error('מזהה מועדון חסר');
  }

  if (isSelected) {
    const { data: existing, error: checkErr } = await supabase
      .from('user_payment_methods')
      .select('id')
      .eq('user_id', userId)
      .eq('method_type', 'club_membership')
      .eq('club_id', clubId)
      .maybeSingle();

    if (checkErr) throw checkErr;
    if (existing) return existing;

    const clubs = await fetchAllGlobalClubs();
    const clubMeta = clubs.find((c) => String(c.id) === String(clubId));

    const { data, error } = await supabase
      .from('user_payment_methods')
      .insert({
        user_id: userId,
        method_type: 'club_membership',
        club_id: clubId,
        issuer_club_id: null,
        last_4_digits: null,
        card_nickname: clubMeta?.display_name || null,
      })
      .select(PAYMENT_METHOD_SELECT)
      .single();

    if (error && error.code !== '23505') throw error;
    cachedChainsByKey.clear();
    return formatPaymentMethod(data);
  }

  const { error } = await supabase
    .from('user_payment_methods')
    .delete()
    .eq('user_id', userId)
    .eq('method_type', 'club_membership')
    .eq('club_id', clubId);

  if (error) throw error;
  cachedChainsByKey.clear();
  return null;
}

export async function addUserPaymentMethod(payload) {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) {
    throw new Error('משתמש לא מחובר');
  }

  const methodType = payload.method_type || 'credit_card';
  const issuerClubId = payload.issuer_club_id ?? null;
  const clubId = payload.club_id ?? null;
  const cleanLast4 = payload.last_4_digits
    ? String(payload.last_4_digits).replace(/\D/g, '').slice(-4)
    : null;
  const rawNickname = typeof payload.card_nickname === 'string' ? payload.card_nickname.trim() : '';

  let nickname = rawNickname || null;
  if (!nickname && methodType === 'credit_card') {
    const clubs = await fetchAllGlobalClubs();
    nickname = buildDefaultCardNickname(clubs, issuerClubId, clubId);
  }

  const rowToInsert = {
    user_id: userId,
    method_type: methodType,
    club_id: clubId,
    issuer_club_id: issuerClubId,
    last_4_digits: cleanLast4 || null,
    card_nickname: nickname,
  };

  const { data, error } = await supabase
    .from('user_payment_methods')
    .insert(rowToInsert)
    .select(PAYMENT_METHOD_SELECT)
    .single();

  if (error) {
    if (error.code === '23505') {
      throw new Error('אמצעי תשלום או מועדון זה כבר קיים בחשבון.');
    }
    throw error;
  }

  cachedChainsByKey.clear();
  return formatPaymentMethod(data);
}

export async function updateUserPaymentMethod(methodId, payload) {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) {
    throw new Error('משתמש לא מחובר');
  }
  if (!methodId) {
    throw new Error('מזהה כרטיס חסר');
  }

  const issuerClubId = payload.issuer_club_id ?? null;
  const clubId = payload.club_id ?? null;
  const cleanLast4 = payload.last_4_digits
    ? String(payload.last_4_digits).replace(/\D/g, '').slice(-4)
    : null;
  const rawNickname = typeof payload.card_nickname === 'string' ? payload.card_nickname.trim() : '';

  let nickname = rawNickname || null;
  if (!nickname) {
    const clubs = await fetchAllGlobalClubs();
    nickname = buildDefaultCardNickname(clubs, issuerClubId, clubId);
  }

  const { data, error } = await supabase
    .from('user_payment_methods')
    .update({
      issuer_club_id: issuerClubId,
      club_id: clubId,
      last_4_digits: cleanLast4 || null,
      card_nickname: nickname,
    })
    .eq('id', methodId)
    .eq('user_id', userId)
    .select(PAYMENT_METHOD_SELECT)
    .single();

  if (error) {
    if (error.code === '23505') {
      throw new Error('כרטיס עם פרטים זהים כבר קיים בחשבון.');
    }
    throw error;
  }

  cachedChainsByKey.clear();
  return formatPaymentMethod(data);
}

export async function removeUserPaymentMethod(methodId) {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) {
    throw new Error('משתמש לא מחובר');
  }
  if (!methodId) return;

  const { error } = await supabase
    .from('user_payment_methods')
    .delete()
    .eq('id', methodId)
    .eq('user_id', userId);

  if (error) throw error;
  cachedChainsByKey.clear();
}

export function matchEligiblePaymentMethods(benefit, paymentMethods = []) {
  const benefitKey = String(benefit?.club_source || '').trim().toLowerCase();
  if (!benefitKey) return [];
  const expandedBenefitKeys = new Set(expandClubSourceKeys([benefitKey]));

  const scored = [];
  for (const pm of paymentMethods || []) {
    const normalized = pm.displayLabel ? pm : formatPaymentMethod(pm);
    if (!normalized) continue;

    const pmClubKey = String(normalized.club_key || '').trim().toLowerCase();
    const pmIssuerKey = String(normalized.issuer_club_key || '').trim().toLowerCase();

    const matchesClub = Boolean(pmClubKey && expandedBenefitKeys.has(pmClubKey));
    const matchesIssuer = Boolean(pmIssuerKey && expandedBenefitKeys.has(pmIssuerKey));

    if (!matchesClub && !matchesIssuer) continue;

    let score = 0;
    let matchKind = 'club_membership';
    let matchReason = 'membership';

    if (normalized.method_type === 'credit_card') {
      if (matchesClub) {
        matchKind = 'club_credit_card';
        matchReason = 'linked_club';
        score = 40;
      } else {
        matchKind = 'issuer_credit_card';
        matchReason = 'issuer';
        score = 25;
      }
      if (normalized.last_4_digits) score += 2;
      if (normalized.card_nickname) score += 1;
    } else if (normalized.method_type === 'club_membership' && matchesClub) {
      matchKind = 'club_membership';
      matchReason = 'membership';
      score = 10;
    } else {
      continue;
    }

    scored.push({
      ...normalized,
      matchKind,
      matchReason,
      _score: score,
    });
  }

  return scored.sort((a, b) => b._score - a._score);
}

export async function searchClubChainsByQuery(query, activeClubKeys = null) {
  const cleanQuery = escapePostgrestTerm(query);
  if (!cleanQuery || cleanQuery.length < 3) return [];

  const baseKeys = activeClubKeys !== null ? activeClubKeys : await fetchUserActiveClubKeys();
  const keysToUse = expandClubSourceKeys(baseKeys);
  if (!keysToUse || keysToUse.length === 0) return [];

  const { data, error } = await supabase
    .from('club_benefits')
    .select('supplier_name, title')
    .eq('is_active', true)
    .in('club_source', keysToUse)
    .or(`supplier_name.ilike.%${cleanQuery}%,title.ilike.%${cleanQuery}%`)
    .order('supplier_name', { ascending: true, nullsFirst: false })
    .order('id', { ascending: true })
    .limit(100);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] searchClubChainsByQuery error:', error.message);
    return [];
  }

  const canonicalMap = new Map();
  for (const row of data) {
    if (row.supplier_name) addChainCandidate(canonicalMap, row.supplier_name, true);
    if (row.title) addChainCandidate(canonicalMap, row.title, true);
  }

  return Array.from(canonicalMap.values()).map((item) => item.name);
}

export async function fetchAllActiveClubChains(forceRefresh = false, activeClubKeys = null) {
  const baseKeys = activeClubKeys !== null ? activeClubKeys : await fetchUserActiveClubKeys();
  const keysToUse = expandClubSourceKeys(baseKeys);
  if (!keysToUse || keysToUse.length === 0) return [];

  const cacheKey = [...keysToUse].sort().join(',');
  const now = Date.now();
  const cached = cachedChainsByKey.get(cacheKey);
  if (!forceRefresh && cached && now - cached.timestamp < CACHE_TTL_MS) {
    return cached.chains;
  }

  const PAGE_SIZE = 1000;
  const canonicalMap = new Map();

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('club_benefits')
      .select('id, supplier_name, title')
      .eq('is_active', true)
      .in('club_source', keysToUse)
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error || !Array.isArray(data)) {
      if (error) console.warn('[clubBenefits] fetchAllActiveClubChains error:', error.message);
      return cached?.chains || [];
    }

    for (const row of data) {
      if (row.supplier_name) addChainCandidate(canonicalMap, row.supplier_name, true);
    }

    if (data.length < PAGE_SIZE) break;
  }

  const chains = Array.from(canonicalMap.values()).map((item) => item.name);
  cachedChainsByKey.set(cacheKey, { timestamp: now, chains });
  return chains;
}

export async function findWalletPaymentBenefits(storeName, activeClubKeys = null, paymentMethods = []) {
  const cleanStore = escapePostgrestTerm(storeName);
  if (!cleanStore) return [];

  const baseKeys = activeClubKeys !== null ? activeClubKeys : await fetchUserActiveClubKeys();
  const keysToUse = expandClubSourceKeys(baseKeys);
  if (!keysToUse || keysToUse.length === 0) return [];

  const [globalClubs, benefitsRes] = await Promise.all([
    fetchAllGlobalClubs(),
    supabase
      .from('club_benefits')
      .select('*')
      .eq('is_active', true)
      .eq('benefit_type', 'wallet')
      .in('club_source', keysToUse)
      .or(`supplier_name.ilike.%${cleanStore}%,title.ilike.%${cleanStore}%,search_keywords.ilike.%${cleanStore}%`)
      .order('discount_percent', { ascending: false, nullsFirst: false })
      .order('id', { ascending: true })
      .limit(60),
  ]);

  const { data, error } = benefitsRes;
  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] findWalletPaymentBenefits error:', error.message);
    return [];
  }

  const issuerTerms = [];
  for (const club of globalClubs || []) {
    if (club.club_type !== 'credit_card') continue;
    if (club.club_key) issuerTerms.push(String(club.club_key).toLowerCase());
    if (club.display_name) {
      const cleanName = String(club.display_name)
        .replace(/\([^)]*\)/g, ' ')
        .trim()
        .toLowerCase();
      if (cleanName.length >= 2) issuerTerms.push(cleanName);
    }
  }

  return data.map((benefit) => {
    const combinedText = `${benefit.title || ''} ${benefit.short_description || ''} ${benefit.description || ''} ${benefit.terms_of_use || ''}`.toLowerCase();
    const isBillingTimeDiscount = /במעמד\s*החיוב|מעמד\s*החיוב/.test(combinedText);
    const mentionsIssuer = issuerTerms.some((term) => combinedText.includes(term));
    const isCardSpecificBenefit =
      isBillingTimeDiscount || mentionsIssuer || /כרטיס\s*אשראי/.test(combinedText);

    const eligibleMatches = matchEligiblePaymentMethods(benefit, paymentMethods);
    const eligibleCards = eligibleMatches.filter((m) => m.method_type === 'credit_card');
    const eligibleMemberships = eligibleMatches.filter((m) => m.method_type === 'club_membership');
    const bestCreditCard = eligibleCards[0] || null;

    return {
      ...benefit,
      paymentMode: isBillingTimeDiscount ? 'billing_discount' : 'wallet_reload',
      requiresLinkedCard: isBillingTimeDiscount || mentionsIssuer,
      benefitOriginType: isCardSpecificBenefit ? 'club_credit_card' : 'club_membership',
      eligibleMatches,
      eligibleCards,
      eligibleMemberships,
      recommendedPaymentMethodId: bestCreditCard?.id || null,
      recommendedCardLabel: bestCreditCard?.displayLabel || null,
      recommendedCardKind: bestCreditCard
        ? bestCreditCard.matchKind
        : eligibleMemberships.length > 0
          ? 'club_membership'
          : null,
    };
  });
}

export async function findCatalogPromotions(storeName, activeClubKeys = null) {
  const cleanStore = escapePostgrestTerm(storeName);
  if (!cleanStore) return [];

  const baseKeys = activeClubKeys !== null ? activeClubKeys : await fetchUserActiveClubKeys();
  const keysToUse = expandClubSourceKeys(baseKeys);
  if (!keysToUse || keysToUse.length === 0) return [];

  const { data, error } = await supabase
    .from('club_benefits')
    .select('id, external_id, club_source, title, supplier_name, short_description, description, terms_of_use, url')
    .eq('is_active', true)
    .eq('benefit_type', 'catalog')
    .in('club_source', keysToUse)
    .or(`supplier_name.ilike.%${cleanStore}%,title.ilike.%${cleanStore}%,search_keywords.ilike.%${cleanStore}%`)
    .order('supplier_name', { ascending: true, nullsFirst: false })
    .order('id', { ascending: true })
    .limit(40);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] findCatalogPromotions error:', error.message);
    return [];
  }

  return data;
}
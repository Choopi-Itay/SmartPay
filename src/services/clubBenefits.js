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
    .select('id, club_key, display_name')
    .order('display_name', { ascending: true });

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] fetchAllGlobalClubs error:', error.message);
    return cachedGlobalClubs || [];
  }

  cachedGlobalClubs = data;
  cachedGlobalClubsAt = now;
  return data;
}

export async function fetchUserPaymentMethods() {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) return [];

  const { data, error } = await supabase
    .from('user_payment_methods')
    .select(`
      id,
      user_id,
      method_type,
      club_id,
      issuer_club_id,
      last_4_digits,
      card_nickname,
      club:club_id (id, club_key, display_name),
      issuer_club:issuer_club_id (id, club_key, display_name)
    `)
    .eq('user_id', userId);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] fetchUserPaymentMethods error:', error.message);
    return [];
  }

  return data.map((row) => ({
    ...row,
    club_key: row.club?.club_key || null,
    club_display_name: row.club?.display_name || null,
    issuer_club_key: row.issuer_club?.club_key || null,
    issuer_club_display_name: row.issuer_club?.display_name || null,
  }));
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

  const clubKeys = new Set();
  for (const m of paymentMethods) {
    if (m.club_key) clubKeys.add(String(m.club_key).toLowerCase());
    if (m.issuer_club_key) clubKeys.add(String(m.issuer_club_key).toLowerCase());
  }

  return {
    clubs: globalClubs,
    clubKeys: Array.from(clubKeys),
    paymentMethods,
  };
}

export async function addUserPaymentMethod(payload) {
  const { data: authData } = await supabase.auth.getUser();
  const userId = authData?.user?.id;
  if (!userId) {
    throw new Error('משתמש לא מחובר');
  }

  const rowToInsert = {
    user_id: userId,
    method_type: payload.method_type,
    club_id: payload.club_id ?? null,
    issuer_club_id: payload.issuer_club_id ?? null,
    last_4_digits: payload.last_4_digits ?? null,
    card_nickname: payload.card_nickname ?? null,
  };

  const { data, error } = await supabase
    .from('user_payment_methods')
    .insert(rowToInsert)
    .select()
    .single();

  if (error) {
    if (error.code === '23505') {
      throw new Error('אמצעי תשלום או מועדון זה כבר קיים בחשבון.');
    }
    throw error;
  }

  cachedChainsByKey.clear();
  return data;
}

export function matchEligiblePaymentMethods(benefit, paymentMethods = []) {
  const benefitKey = String(benefit?.club_source || '').trim().toLowerCase();
  const expandedBenefitKeys = new Set(expandClubSourceKeys([benefitKey]));

  const scored = [];
  for (const pm of paymentMethods || []) {
    const pmClubKey = String(pm.club_key || '').trim().toLowerCase();
    const pmIssuerKey = String(pm.issuer_club_key || '').trim().toLowerCase();

    const matchesClub = pmClubKey && expandedBenefitKeys.has(pmClubKey);
    const matchesIssuer = pmIssuerKey && expandedBenefitKeys.has(pmIssuerKey);

    if (!matchesClub && !matchesIssuer) continue;

    let score = 0;
    let matchKind = 'club_membership';

    if (pm.method_type === 'credit_card') {
      matchKind = 'club_credit_card';
      score += matchesClub ? 35 : 25;
    } else if (pm.method_type === 'club_membership' && matchesClub) {
      matchKind = 'club_membership';
      score += 10;
    }

    const baseLabel =
      pm.card_nickname ||
      pm.club_display_name ||
      pm.issuer_club_display_name ||
      (pm.method_type === 'credit_card' ? 'כרטיס אשראי של המועדון' : 'חברות מועדון');

    const displayLabel = pm.last_4_digits
      ? `${baseLabel} (${pm.last_4_digits})`
      : baseLabel;

    scored.push({
      ...pm,
      matchKind,
      displayLabel,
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

  const { data, error } = await supabase
    .from('club_benefits')
    .select('supplier_name, title')
    .eq('is_active', true)
    .in('club_source', keysToUse)
    .limit(1500);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] fetchAllActiveClubChains error:', error.message);
    return cached?.chains || [];
  }

  const canonicalMap = new Map();
  for (const row of data) {
    if (row.supplier_name) addChainCandidate(canonicalMap, row.supplier_name, true);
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

  const { data, error } = await supabase
    .from('club_benefits')
    .select('*')
    .eq('is_active', true)
    .eq('benefit_type', 'wallet')
    .in('club_source', keysToUse)
    .or(`supplier_name.ilike.%${cleanStore}%,title.ilike.%${cleanStore}%,search_keywords.ilike.%${cleanStore}%`)
    .limit(60);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] findWalletPaymentBenefits error:', error.message);
    return [];
  }

  return data.map((benefit) => {
    const eligibleCards = matchEligiblePaymentMethods(benefit, paymentMethods);
    const bestCard = eligibleCards[0] || null;
    const isCardSpecificBenefit =
      /כרטיס\s*(אשראי)?|ויזה|מאסטרקארד|ישראכרט|כאל|מקס/i.test(
        `${benefit.title || ''} ${benefit.description || ''} ${benefit.terms_of_use || ''}`
      );

    return {
      ...benefit,
      benefitOriginType: isCardSpecificBenefit ? 'club_credit_card' : 'club_membership',
      eligibleCards,
      recommendedPaymentMethodId: bestCard?.id || null,
      recommendedCardLabel: bestCard?.displayLabel || null,
      recommendedCardKind: bestCard?.matchKind || null,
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
    .limit(40);

  if (error || !Array.isArray(data)) {
    if (error) console.warn('[clubBenefits] findCatalogPromotions error:', error.message);
    return [];
  }

  return data;
}
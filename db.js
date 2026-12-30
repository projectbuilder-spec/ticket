const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createClient } = require('@supabase/supabase-js');

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  '';
let USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);
const supabase = USE_SUPABASE ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

function handleSupabaseFallback(op, error) {
  const msg = String(error?.message || error || '');
  if (
    msg.includes('row-level security') ||
    msg.includes('permission denied') ||
    msg.includes('JWT') ||
    msg.includes('fetch failed') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('ECONNREFUSED')
  ) {
    console.warn(`[Supabase fallback -> local store] ${op}: ${msg}`);
    USE_SUPABASE = false;
    return true;
  }
  return false;
}

const KV_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_KV = !USE_SUPABASE && Boolean(KV_URL && KV_TOKEN);

const DEFAULT_EVENT_CONFIG = {
  eventName: 'Malgudi Events — New Year Celebration 2027',
  venue: 'Hidden Leaf, Shivamogga, Karnataka',
  dateLabel: 'December 31, 2026 • 7:00 PM Onwards',
  helplines: ['77958 03100', '82771 65771'],
  instagram: '@malgudievents_official',
};

const DEFAULT_TIERS = {
  stag: {
    id: 'stag',
    name: 'Stag Entry',
    subtitle: 'Single Person Entry • Food & DJ Access',
    price: 1499,
    guestsPerUnit: 1,
    badge: 'POPULAR',
    capacity: 300,
    sold: 0,
    active: true,
  },
  couple: {
    id: 'couple',
    name: 'Couple Pass',
    subtitle: 'Entry For Two • Games, Live Show & Dinner',
    price: 2499,
    guestsPerUnit: 2,
    badge: 'BEST VALUE',
    capacity: 200,
    sold: 0,
    active: true,
  },
  vip_couple: {
    id: 'vip_couple',
    name: 'VIP Couple Pass',
    subtitle: 'Priority Zone For Two • Premium Hospitality',
    price: 3499,
    guestsPerUnit: 2,
    badge: 'VIP',
    capacity: 100,
    sold: 0,
    active: true,
  },
  kids: {
    id: 'kids',
    name: 'Kids Entry',
    subtitle: 'Children Entry • Games & Entertainment',
    price: 599,
    guestsPerUnit: 1,
    badge: 'KIDS',
    capacity: 150,
    sold: 0,
    active: true,
  },
  group5: {
    id: 'group5',
    name: 'Group of 5 Pass',
    subtitle: 'Squad Entry For Five • Celebration Bundle',
    price: 6499,
    guestsPerUnit: 5,
    badge: 'SQUAD',
    capacity: 80,
    sold: 0,
    active: true,
  },
  test_1rs: {
    id: 'test_1rs',
    name: 'Payment Test Pass (₹1)',
    subtitle: 'Live ₹1 UPI / PhonePe Verification Test Pass',
    price: 1,
    guestsPerUnit: 1,
    badge: 'TEST ₹1',
    capacity: 100,
    sold: 0,
    active: true,
  },
};

// Local / tmp JSON store fallback (zero native dependencies)
const dataDir = IS_VERCEL
  ? path.join(os.tmpdir(), 'malgudi-data')
  : path.join(__dirname, 'data');

if (!USE_KV && !fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const storePath = path.join(dataDir, 'store.json');

function loadLocalStore() {
  if (!fs.existsSync(storePath)) {
    return {
      bookings: {},
      utrIndex: {},
      phonepeOrderIndex: {},
      phonepeTxnIndex: {},
      ticketIndex: {},
      settings: {},
      coupons: {},
      auditLogs: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    if (!parsed.coupons) parsed.coupons = {};
    if (!parsed.utrIndex) parsed.utrIndex = {};
    if (!parsed.phonepeOrderIndex) parsed.phonepeOrderIndex = {};
    if (!parsed.phonepeTxnIndex) parsed.phonepeTxnIndex = {};
    if (!parsed.ticketIndex) parsed.ticketIndex = {};
    if (!parsed.settings) parsed.settings = {};
    if (!parsed.auditLogs) parsed.auditLogs = [];
    return parsed;
  } catch {
    return {
      bookings: {},
      utrIndex: {},
      phonepeOrderIndex: {},
      phonepeTxnIndex: {},
      ticketIndex: {},
      settings: {},
      coupons: {},
      auditLogs: [],
    };
  }
}

function saveLocalStore(store) {
  fs.writeFileSync(storePath, JSON.stringify(store, null, 2), 'utf8');
}

async function kvCommand(args) {
  const res = await fetch(KV_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    throw new Error(`KV error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data.result;
}

async function getSetting(key, fallback = '') {
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();
    if (!error) return data && data.value !== undefined && data.value !== null ? data.value : fallback;
    if (!handleSupabaseFallback('getSetting', error)) throw new Error(`Supabase getSetting error: ${error.message}`);
  }
  if (USE_KV) {
    const val = await kvCommand(['GET', `setting:${key}`]);
    return val !== null && val !== undefined ? val : fallback;
  }
  const store = loadLocalStore();
  return store.settings[key] !== undefined ? store.settings[key] : fallback;
}

async function setSetting(key, value) {
  if (USE_SUPABASE) {
    const { error } = await supabase
      .from('settings')
      .upsert({ key, value: String(value) }, { onConflict: 'key' });
    if (!error) return;
    if (!handleSupabaseFallback('setSetting', error)) throw new Error(`Supabase setSetting error: ${error.message}`);
  }
  if (USE_KV) {
    await kvCommand(['SET', `setting:${key}`, String(value)]);
    return;
  }
  const store = loadLocalStore();
  store.settings[key] = String(value);
  saveLocalStore(store);
}

async function getEventConfig() {
  const raw = await getSetting('event_config', '');
  if (!raw) return { ...DEFAULT_EVENT_CONFIG };
  try {
    return { ...DEFAULT_EVENT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_EVENT_CONFIG };
  }
}

async function saveEventConfig(patch) {
  const current = await getEventConfig();
  const next = { ...current, ...patch };
  await setSetting('event_config', JSON.stringify(next));
  return next;
}

async function getTicketTiers() {
  const raw = await getSetting('ticket_tiers', '');
  if (!raw) return JSON.parse(JSON.stringify(DEFAULT_TIERS));
  try {
    const parsed = JSON.parse(raw);
    const merged = {};
    for (const [k, v] of Object.entries(DEFAULT_TIERS)) {
      merged[k] = { ...v, ...(parsed[k] || {}) };
    }
    for (const [k, v] of Object.entries(parsed)) {
      if (!merged[k]) merged[k] = v;
    }
    return merged;
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_TIERS));
  }
}

async function saveTicketTiers(tiersMap) {
  await setSetting('ticket_tiers', JSON.stringify(tiersMap));
  return tiersMap;
}

async function adjustTierSoldCount(items, deltaSign = 1) {
  const tiers = await getTicketTiers();
  for (const item of items || []) {
    const t = tiers[item.tierId];
    if (t) {
      t.sold = Math.max(0, Number(t.sold || 0) + deltaSign * Number(item.qty || 0));
    }
  }
  await saveTicketTiers(tiers);
  return tiers;
}

async function createBooking(booking) {
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .insert(booking)
      .select()
      .single();
    if (!error) return data;
    if (!handleSupabaseFallback('createBooking', error)) throw new Error(`Supabase createBooking error: ${error.message}`);
  }
  if (USE_KV) {
    await kvCommand(['SET', `booking:${booking.id}`, JSON.stringify(booking)]);
    await kvCommand(['LPUSH', 'bookings:ids', booking.id]);
    return booking;
  }
  const store = loadLocalStore();
  store.bookings[booking.id] = booking;
  saveLocalStore(store);
  return booking;
}

async function getBooking(bookingId) {
  if (!bookingId) return null;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .maybeSingle();
    if (!error) return data || null;
    if (!handleSupabaseFallback('getBooking', error)) throw new Error(`Supabase getBooking error: ${error.message}`);
  }
  if (USE_KV) {
    const raw = await kvCommand(['GET', `booking:${bookingId}`]);
    return raw ? JSON.parse(raw) : null;
  }
  const store = loadLocalStore();
  return store.bookings[bookingId] || null;
}

async function updateBooking(bookingId, patch) {
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .update(patch)
      .eq('id', bookingId)
      .select()
      .maybeSingle();
    if (!error) return data || null;
    if (!handleSupabaseFallback('updateBooking', error)) throw new Error(`Supabase updateBooking error: ${error.message}`);
  }
  const existing = await getBooking(bookingId);
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  if (USE_KV) {
    await kvCommand(['SET', `booking:${bookingId}`, JSON.stringify(updated)]);
    if (patch.utr_number) {
      await kvCommand(['SET', `utr:${patch.utr_number}`, bookingId]);
    }
    if (patch.merchant_order_id) {
      await kvCommand(['SET', `pp_order:${patch.merchant_order_id}`, bookingId]);
    }
    if (patch.phonepe_transaction_id) {
      await kvCommand(['SET', `pp_txn:${patch.phonepe_transaction_id}`, bookingId]);
    }
    if (Array.isArray(patch.tickets)) {
      for (const t of patch.tickets) {
        if (t.ticketId) {
          await kvCommand(['SET', `tkt:${t.ticketId}`, bookingId]);
        }
      }
    }
    return updated;
  }
  const store = loadLocalStore();
  store.bookings[bookingId] = updated;
  if (patch.utr_number) {
    store.utrIndex[patch.utr_number] = bookingId;
  }
  if (patch.merchant_order_id) {
    store.phonepeOrderIndex[patch.merchant_order_id] = bookingId;
  }
  if (patch.phonepe_transaction_id) {
    store.phonepeTxnIndex[patch.phonepe_transaction_id] = bookingId;
  }
  if (Array.isArray(patch.tickets)) {
    for (const t of patch.tickets) {
      if (t.ticketId) {
        store.ticketIndex[t.ticketId] = bookingId;
      }
    }
  }
  saveLocalStore(store);
  return updated;
}

async function findBookingIdByMerchantOrderId(merchantOrderId) {
  if (!merchantOrderId) return null;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('id')
      .eq('merchant_order_id', merchantOrderId)
      .maybeSingle();
    if (error) throw new Error(`Supabase findBookingIdByMerchantOrderId error: ${error.message}`);
    return data ? data.id : null;
  }
  if (USE_KV) {
    return await kvCommand(['GET', `pp_order:${merchantOrderId}`]);
  }
  const store = loadLocalStore();
  return store.phonepeOrderIndex[merchantOrderId] || null;
}

async function findBookingIdByTransactionId(txnId) {
  if (!txnId) return null;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('id')
      .eq('phonepe_transaction_id', txnId)
      .maybeSingle();
    if (error) throw new Error(`Supabase findBookingIdByTransactionId error: ${error.message}`);
    return data ? data.id : null;
  }
  if (USE_KV) {
    return await kvCommand(['GET', `pp_txn:${txnId}`]);
  }
  const store = loadLocalStore();
  return store.phonepeTxnIndex[txnId] || null;
}

async function findBookingIdByTicketId(ticketId) {
  if (!ticketId) return null;
  const clean = String(ticketId).trim().toUpperCase();
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('id, tickets')
      .contains('tickets', [{ ticketId: clean }])
      .maybeSingle();
    if (error) throw new Error(`Supabase findBookingIdByTicketId error: ${error.message}`);
    return data ? data.id : null;
  }
  if (USE_KV) {
    return await kvCommand(['GET', `tkt:${clean}`]);
  }
  const store = loadLocalStore();
  return store.ticketIndex[clean] || null;
}

async function findBookingIdByUtr(utrNumber) {
  if (!utrNumber) return null;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('id')
      .eq('utr_number', utrNumber)
      .maybeSingle();
    if (error) throw new Error(`Supabase findBookingIdByUtr error: ${error.message}`);
    return data ? data.id : null;
  }
  if (USE_KV) {
    return await kvCommand(['GET', `utr:${utrNumber}`]);
  }
  const store = loadLocalStore();
  return store.utrIndex[utrNumber] || null;
}

async function listBookings(statusFilter = 'ALL') {
  let rows = [];
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('bookings')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1000);
    if (!error) {
      rows = data || [];
    } else if (!handleSupabaseFallback('listBookings', error)) {
      throw new Error(`Supabase listBookings error: ${error.message}`);
    }
  }
  if (!USE_SUPABASE && USE_KV) {
    const ids = (await kvCommand(['LRANGE', 'bookings:ids', 0, 1000])) || [];
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const b = await getBooking(id);
      if (b) rows.push(b);
    }
  } else {
    const store = loadLocalStore();
    rows = Object.values(store.bookings).sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at)
    );
  }
  if (statusFilter && statusFilter !== 'ALL') {
    if (statusFilter === 'CONFIRMED') {
      rows = rows.filter((r) => r.status === 'CONFIRMED' || r.status === 'APPROVED');
    } else if (statusFilter === 'PENDING') {
      rows = rows.filter((r) => r.status === 'PENDING_VERIFICATION' || r.status === 'PAYMENT_INITIATED' || r.status === 'PAYMENT_PENDING');
    } else if (statusFilter === 'FAILED') {
      rows = rows.filter((r) => r.status === 'PAYMENT_FAILED' || r.status === 'REJECTED' || r.status === 'CANCELLED');
    } else {
      rows = rows.filter((r) => r.status === statusFilter);
    }
  }
  return rows;
}

async function getStats() {
  const all = await listBookings('ALL');
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let failedCount = 0;
  let refundedCount = 0;
  let ticketsGeneratedCount = 0;
  let whatsappSentCount = 0;
  let verifiedRevenue = 0;
  let confirmedGuests = 0;

  for (const b of all) {
    if (b.status === 'PENDING_VERIFICATION' || b.status === 'PAYMENT_INITIATED' || b.status === 'PAYMENT_PENDING') {
      pendingCount++;
    } else if (b.status === 'REJECTED') {
      rejectedCount++;
      failedCount++;
    } else if (b.status === 'PAYMENT_FAILED' || b.status === 'CANCELLED') {
      failedCount++;
    } else if (b.status === 'REFUNDED') {
      refundedCount++;
    } else if (b.status === 'APPROVED' || b.status === 'CONFIRMED') {
      approvedCount++;
      verifiedRevenue += Number(b.total_amount || 0);
      confirmedGuests += Number(b.total_guests || 0);
      if (Array.isArray(b.tickets) && b.tickets.length > 0) {
        ticketsGeneratedCount += b.tickets.length;
      } else if (b.ticket_signature) {
        ticketsGeneratedCount += 1;
      }
    }
    if (b.whatsapp_status === 'SENT' || b.whatsapp_sent_at) {
      whatsappSentCount++;
    }
  }

  return {
    totalBookings: all.length,
    pendingCount,
    approvedCount,
    confirmedCount: approvedCount,
    rejectedCount,
    failedCount,
    refundedCount,
    ticketsGeneratedCount,
    whatsappSentCount,
    verifiedRevenue,
    confirmedGuests,
  };
}

// Single-use approval token tracking (prevents replay / duplicate approvals)
async function isApprovalTokenUsed(jti) {
  if (!jti) return false;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('used_approval_tokens')
      .select('jti')
      .eq('jti', jti)
      .maybeSingle();
    if (!error) return Boolean(data);
    if (!handleSupabaseFallback('isApprovalTokenUsed', error)) throw new Error(error.message);
  }
  if (USE_KV) {
    const val = await kvCommand(['GET', `used_tok:${jti}`]);
    return Boolean(val);
  }
  const store = loadLocalStore();
  return Boolean(store.usedTokens && store.usedTokens[jti]);
}

async function markApprovalTokenUsed(jti, bookingId, action) {
  if (!jti) return;
  if (USE_SUPABASE) {
    const { error } = await supabase
      .from('used_approval_tokens')
      .upsert({ jti, booking_id: bookingId, action, used_at: new Date().toISOString() }, { onConflict: 'jti' });
    if (!error) return;
    if (!handleSupabaseFallback('markApprovalTokenUsed', error)) throw new Error(error.message);
  }
  if (USE_KV) {
    await kvCommand(['SET', `used_tok:${jti}`, JSON.stringify({ bookingId, action, usedAt: new Date().toISOString() })]);
    return;
  }
  const store = loadLocalStore();
  if (!store.usedTokens) store.usedTokens = {};
  store.usedTokens[jti] = { bookingId, action, usedAt: new Date().toISOString() };
  saveLocalStore(store);
}

// Authorized WhatsApp Approvers
const DEFAULT_APPROVERS = [
  { phone: '919164803100', name: 'Owner 1', role: 'Primary Owner', active: true },
  { phone: '917795803100', name: 'Owner 2', role: 'Co-Owner', active: true },
];

async function getAuthorizedApprovers() {
  const raw = await getSetting('authorized_approvers', '');
  if (!raw) return JSON.parse(JSON.stringify(DEFAULT_APPROVERS));
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : JSON.parse(JSON.stringify(DEFAULT_APPROVERS));
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_APPROVERS));
  }
}

async function saveAuthorizedApprovers(list) {
  await setSetting('authorized_approvers', JSON.stringify(list));
  return list;
}

// WhatsApp Delivery Logs
async function logWhatsappNotification({
  bookingId = null,
  recipientPhone,
  recipientType = 'CUSTOMER',
  messageType = 'TICKET_DELIVERY',
  status = 'WA_ME_LINK',
  providerMessageId = null,
  errorMessage = null,
}) {
  const entry = {
    booking_id: bookingId,
    recipient_phone: String(recipientPhone || ''),
    recipient_type: recipientType,
    message_type: messageType,
    status,
    provider_message_id: providerMessageId,
    error_message: errorMessage,
    created_at: new Date().toISOString(),
  };
  if (USE_SUPABASE) {
    const { error } = await supabase.from('whatsapp_logs').insert(entry);
    if (!error) return entry;
    handleSupabaseFallback('logWhatsappNotification', error);
  }
  if (USE_KV) {
    await kvCommand(['LPUSH', 'wa:logs', JSON.stringify(entry)]);
    await kvCommand(['LTRIM', 'wa:logs', 0, 499]);
    return entry;
  }
  const store = loadLocalStore();
  if (!store.whatsappLogs) store.whatsappLogs = [];
  store.whatsappLogs.unshift(entry);
  if (store.whatsappLogs.length > 500) store.whatsappLogs.length = 500;
  saveLocalStore(store);
  return entry;
}

async function listWhatsappLogs(limit = 100) {
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('whatsapp_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (!error) return data || [];
    if (!handleSupabaseFallback('listWhatsappLogs', error)) throw new Error(error.message);
  }
  if (USE_KV) {
    const raw = (await kvCommand(['LRANGE', 'wa:logs', 0, limit - 1])) || [];
    return raw.map((item) => JSON.parse(item));
  }
  const store = loadLocalStore();
  return (store.whatsappLogs || []).slice(0, limit);
}

async function logAudit({ bookingId = null, action, actor, details = '', ipAddress = '' }) {
  const entry = {
    booking_id: bookingId,
    action,
    actor,
    details,
    ip_address: ipAddress,
    created_at: new Date().toISOString(),
  };
  if (USE_SUPABASE) {
    const { error } = await supabase.from('audit_logs').insert(entry);
    if (error) console.error('Supabase logAudit error:', error.message);
    return;
  }
  if (USE_KV) {
    await kvCommand(['LPUSH', 'audit:logs', JSON.stringify(entry)]);
    await kvCommand(['LTRIM', 'audit:logs', 0, 999]);
    return;
  }
  const store = loadLocalStore();
  store.auditLogs.unshift(entry);
  if (store.auditLogs.length > 1000) store.auditLogs.length = 1000;
  saveLocalStore(store);
}

const DEFAULT_COUPONS = [
  { code: 'FAMILY5', discountPercent: 5, active: true, maxUses: null, usedCount: 0, note: 'Boss Family 5% Off', createdAt: '2026-12-29T00:00:00.000Z' },
  { code: 'FAMILY10', discountPercent: 10, active: true, maxUses: null, usedCount: 0, note: 'Boss Family 10% Off', createdAt: '2026-12-29T00:00:00.000Z' },
];

function fromSupabaseCoupon(row) {
  if (!row) return null;
  return {
    code: row.code,
    discountPercent: row.discount_percent,
    maxUses: row.max_uses,
    usedCount: row.used_count || 0,
    note: row.note || '',
    active: row.active !== false,
    createdAt: row.created_at,
  };
}

async function ensureDefaultCoupons() {
  if (USE_SUPABASE) {
    const { data, error } = await supabase.from('coupons').select('code').limit(1);
    if (error) {
      if (!handleSupabaseFallback('ensureDefaultCoupons', error)) {
        throw new Error(`Supabase ensureDefaultCoupons error: ${error.message}`);
      }
    } else {
      if (!data || data.length === 0) {
        const { error: upErr } = await supabase.from('coupons').upsert(
          DEFAULT_COUPONS.map((c) => ({
            code: c.code,
            discount_percent: c.discountPercent,
            max_uses: c.maxUses,
            used_count: c.usedCount || 0,
            note: c.note,
            active: c.active,
            created_at: c.createdAt,
          })),
          { onConflict: 'code' }
        );
        if (upErr) handleSupabaseFallback('ensureDefaultCoupons.upsert', upErr);
      }
      if (USE_SUPABASE) return;
    }
  }
  if (USE_KV) {
    const initialized = await kvCommand(['GET', 'coupons:seeded']);
    if (!initialized) {
      for (const c of DEFAULT_COUPONS) {
        await kvCommand(['SET', `coupon:${c.code}`, JSON.stringify(c)]);
        await kvCommand(['SADD', 'coupons:codes', c.code]);
      }
      await kvCommand(['SET', 'coupons:seeded', '1']);
    }
    return;
  }
  const store = loadLocalStore();
  if (!store.coupons || Object.keys(store.coupons).length === 0) {
    store.coupons = store.coupons || {};
    for (const c of DEFAULT_COUPONS) {
      store.coupons[c.code] = c;
    }
    saveLocalStore(store);
  }
}

async function getCoupon(code) {
  await ensureDefaultCoupons();
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('coupons')
      .select('*')
      .eq('code', clean)
      .maybeSingle();
    if (error) throw new Error(`Supabase getCoupon error: ${error.message}`);
    return fromSupabaseCoupon(data);
  }
  if (USE_KV) {
    const raw = await kvCommand(['GET', `coupon:${clean}`]);
    return raw ? JSON.parse(raw) : null;
  }
  const store = loadLocalStore();
  return store.coupons[clean] || null;
}

async function upsertCoupon(coupon) {
  await ensureDefaultCoupons();
  const clean = String(coupon.code || '').trim().toUpperCase();
  const normalized = { ...coupon, code: clean };
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('coupons')
      .upsert(
        {
          code: clean,
          discount_percent: normalized.discountPercent,
          max_uses: normalized.maxUses ?? null,
          used_count: normalized.usedCount || 0,
          note: normalized.note || '',
          active: normalized.active !== false,
          created_at: normalized.createdAt || new Date().toISOString(),
        },
        { onConflict: 'code' }
      )
      .select()
      .single();
    if (error) throw new Error(`Supabase upsertCoupon error: ${error.message}`);
    return fromSupabaseCoupon(data);
  }
  if (USE_KV) {
    await kvCommand(['SET', `coupon:${clean}`, JSON.stringify(normalized)]);
    await kvCommand(['SADD', 'coupons:codes', clean]);
    return normalized;
  }
  const store = loadLocalStore();
  store.coupons[clean] = normalized;
  saveLocalStore(store);
  return normalized;
}

async function listCoupons() {
  await ensureDefaultCoupons();
  if (USE_SUPABASE) {
    const { data, error } = await supabase
      .from('coupons')
      .select('*')
      .order('discount_percent', { ascending: true });
    if (!error) return (data || []).map(fromSupabaseCoupon);
    if (!handleSupabaseFallback('listCoupons', error)) {
      throw new Error(`Supabase listCoupons error: ${error.message}`);
    }
  }
  if (USE_KV) {
    const codes = (await kvCommand(['SMEMBERS', 'coupons:codes'])) || [];
    const list = [];
    for (const code of codes) {
      const c = await getCoupon(code);
      if (c) list.push(c);
    }
    return list.sort((a, b) => a.discountPercent - b.discountPercent);
  }
  const store = loadLocalStore();
  return Object.values(store.coupons || {}).sort((a, b) => a.discountPercent - b.discountPercent);
}

async function deleteCoupon(code) {
  const clean = String(code || '').trim().toUpperCase();
  if (USE_SUPABASE) {
    const { error } = await supabase.from('coupons').delete().eq('code', clean);
    if (error) throw new Error(`Supabase deleteCoupon error: ${error.message}`);
    return;
  }
  if (USE_KV) {
    await kvCommand(['DEL', `coupon:${clean}`]);
    await kvCommand(['SREM', 'coupons:codes', clean]);
    return;
  }
  const store = loadLocalStore();
  if (store.coupons && store.coupons[clean]) {
    delete store.coupons[clean];
    saveLocalStore(store);
  }
}

module.exports = {
  IS_VERCEL,
  USE_SUPABASE,
  USE_KV,
  DEFAULT_EVENT_CONFIG,
  DEFAULT_TIERS,
  getSetting,
  setSetting,
  getEventConfig,
  saveEventConfig,
  getTicketTiers,
  saveTicketTiers,
  adjustTierSoldCount,
  createBooking,
  getBooking,
  updateBooking,
  findBookingIdByUtr,
  findBookingIdByMerchantOrderId,
  findBookingIdByTransactionId,
  findBookingIdByTicketId,
  listBookings,
  getStats,
  logAudit,
  isApprovalTokenUsed,
  markApprovalTokenUsed,
  getAuthorizedApprovers,
  saveAuthorizedApprovers,
  logWhatsappNotification,
  listWhatsappLogs,
  getCoupon,
  upsertCoupon,
  listCoupons,
  deleteCoupon,
};

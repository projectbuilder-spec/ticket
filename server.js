require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const QRCode = require('qrcode');

const {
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
} = require('./db');
const {
  safeEqual,
  signToken,
  verifyToken,
  signTicket,
  verifyTicketSignature,
  signAttendeeTicket,
  verifyAttendeeTicketSignature,
  detectImageMagicBytes,
  parseCookies,
} = require('./security');
const { isSmtpConfigured, sendTicketEmail, sendWhatsAppTicketNotification } = require('./mailer');
const {
  getPhonePeEnv,
  isPhonePeConfigured,
  createPhonePePayment,
  getPhonePeOrderStatus,
  initiatePhonePeRefund,
  verifyPhonePeWebhookAuth,
} = require('./phonepe');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const realtimeBus = new EventEmitter();
realtimeBus.setMaxListeners(200);

function emitRealtimeUpdate(eventType, payload = {}) {
  realtimeBus.emit('update', {
    type: eventType,
    timestamp: new Date().toISOString(),
    ...payload,
  });
}

// Real-time Server-Sent Events stream for Owner Dashboard & Customer Dashboard
app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);

  const onUpdate = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };
  realtimeBus.on('update', onUpdate);

  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    realtimeBus.off('update', onUpdate);
  });
});

// Required behind Vercel / reverse proxies for express-rate-limit & req.protocol
app.set('trust proxy', 1);

// Authoritative server-side ticket catalog (matches event posters)
const TICKET_TIERS = {
  stag: {
    id: 'stag',
    name: 'Stag Entry',
    subtitle: 'Single Person Entry • Food & DJ Access',
    price: 1499,
    guestsPerUnit: 1,
    badge: 'POPULAR',
  },
  couple: {
    id: 'couple',
    name: 'Couple Pass',
    subtitle: 'Entry For Two • Games, Live Show & Dinner',
    price: 2499,
    guestsPerUnit: 2,
    badge: 'BEST VALUE',
  },
  vip_couple: {
    id: 'vip_couple',
    name: 'VIP Couple Pass',
    subtitle: 'Priority Zone For Two • Premium Hospitality',
    price: 3499,
    guestsPerUnit: 2,
    badge: 'VIP',
  },
  kids: {
    id: 'kids',
    name: 'Kids Entry',
    subtitle: 'Children Entry • Games & Entertainment',
    price: 599,
    guestsPerUnit: 1,
    badge: 'KIDS',
  },
  group5: {
    id: 'group5',
    name: 'Group of 5 Pass',
    subtitle: 'Squad Entry For Five • Celebration Bundle',
    price: 6499,
    guestsPerUnit: 5,
    badge: 'SQUAD',
  },
};

// Security headers (configured for PhonePe Payment Gateway & QR Scanner)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.phonepe.com'],
        frameSrc: ["'self'", 'https://*.phonepe.com'],
        connectSrc: ["'self'", 'https://*.phonepe.com'],
      },
    },
  })
);

// PhonePe Payment Gateway v2 Webhook (Server-to-Server Callback)
app.post('/api/phonepe/webhook', express.json({ limit: '200kb' }), async (req, res) => {
  try {
    const authResult = verifyPhonePeWebhookAuth(req.headers.authorization || req.headers.Authorization);
    if (!authResult.ok) {
      return res.status(401).json({ error: authResult.reason });
    }

    const body = req.body || {};
    const eventType = String(body.event || body.type || '').trim();
    const payload = body.payload || {};
    const merchantOrderId = String(payload.merchantOrderId || '').trim();
    const state = String(payload.state || '').toUpperCase();
    const origin = `${req.protocol}://${req.get('host')}`;

    if (eventType === 'checkout.order.completed' || state === 'COMPLETED') {
      const bookingId =
        payload.metaInfo?.udf1 ||
        (merchantOrderId ? await findBookingIdByMerchantOrderId(merchantOrderId) : null);
      if (bookingId) {
        const txnId =
          payload.paymentDetails?.[0]?.transactionId ||
          payload.transactionId ||
          payload.orderId ||
          merchantOrderId;
        await confirmPhonePeBooking({
          bookingId,
          merchantOrderId,
          phonepeOrderId: payload.orderId || '',
          phonepeTransactionId: txnId,
          paymentMethod: payload.paymentDetails?.[0]?.paymentMode?.type || 'UPI',
          origin,
          verifiedBy: `PHONEPE_WEBHOOK_${eventType || 'COMPLETED'}`,
          ipAddress: getClientIp(req),
        });
      }
    } else if (eventType === 'checkout.order.failed' || state === 'FAILED' || state === 'EXPIRED') {
      const bookingId =
        payload.metaInfo?.udf1 ||
        (merchantOrderId ? await findBookingIdByMerchantOrderId(merchantOrderId) : null);
      if (bookingId) {
        const existing = await getBooking(bookingId);
        if (existing && existing.status !== 'CONFIRMED' && existing.status !== 'APPROVED') {
          await updateBooking(bookingId, {
            status: 'PAYMENT_FAILED',
            rejection_reason: payload.errorCode || `PhonePe payment ${state.toLowerCase()}`,
          });
          await logAudit({
            bookingId,
            action: 'PHONEPE_PAYMENT_FAILED',
            actor: 'PHONEPE_WEBHOOK',
            details: `Order: ${merchantOrderId}, State: ${state}`,
            ipAddress: getClientIp(req),
          });
        }
      }
    } else if (eventType === 'pg.refund.completed' || eventType === 'pg.refund.failed') {
      const origOrderId = String(payload.originalMerchantOrderId || '').trim();
      const bookingId = origOrderId ? await findBookingIdByMerchantOrderId(origOrderId) : null;
      if (bookingId) {
        await updateBooking(bookingId, {
          refund_status: eventType === 'pg.refund.completed' ? 'REFUNDED' : 'REFUND_FAILED',
          status: eventType === 'pg.refund.completed' ? 'REFUNDED' : undefined,
        });
        await logAudit({
          bookingId,
          action: eventType.toUpperCase(),
          actor: 'PHONEPE_WEBHOOK',
          details: `RefundId: ${payload.merchantRefundId || ''}, State: ${state}`,
          ipAddress: getClientIp(req),
        });
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('PhonePe webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

// Razorpay Payment Page / Checkout Webhook (uses raw body BEFORE express.json)
app.post('/api/razorpay-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
    if (!webhookSecret) {
      return res.status(401).json({ error: 'Razorpay webhook secret not configured.' });
    }

    const signature = String(req.headers['x-razorpay-signature'] || '');
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
    const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');

    if (!signature || !safeEqual(signature, expectedSig)) {
      return res.status(400).json({ error: 'Invalid Razorpay webhook signature.' });
    }

    const event = JSON.parse(rawBody.toString('utf8'));
    const eventType = event.event;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const paymentEntity = event.payload?.payment?.entity || {};
      const orderEntity = event.payload?.order?.entity || {};
      const paymentId = String(paymentEntity.id || '').trim();
      const orderId = String(paymentEntity.order_id || orderEntity.id || '').trim();
      const amountRs = Math.round(Number(paymentEntity.amount || orderEntity.amount || 0) / 100);
      const contact10 = String(paymentEntity.contact || '').replace(/\D/g, '').slice(-10);
      const email = String(paymentEntity.email || '').trim().toLowerCase();
      const buyerName = String(paymentEntity.notes?.name || paymentEntity.notes?.full_name || 'Guest').trim();

      if (paymentId) {
        const existingUtrBookingId = await findBookingIdByUtr(paymentId);
        if (existingUtrBookingId) {
          return res.status(200).json({ received: true, duplicate: true, bookingId: existingUtrBookingId });
        }
        const allBookings = await listBookings('ALL');
        const existingRzp = allBookings.find((b) => b.razorpay_payment_id === paymentId);
        if (existingRzp) {
          return res.status(200).json({ received: true, duplicate: true, bookingId: existingRzp.id });
        }
      }

      let bookingId =
        paymentEntity.notes?.bookingId ||
        orderEntity.notes?.bookingId ||
        orderEntity.receipt ||
        '';

      let booking = bookingId ? await getBooking(String(bookingId).trim().toUpperCase()) : null;

      // Match pending booking from Payment Page by phone/email & amount if notes.bookingId is absent
      if (!booking && (contact10 || email)) {
        const all = await listBookings('ALL');
        booking = all.find(
          (b) =>
            (b.status === 'PAYMENT_INITIATED' || b.status === 'PENDING_VERIFICATION') &&
            ((contact10 && b.booker_phone === contact10) || (email && b.booker_email === email)) &&
            (!amountRs || Number(b.total_amount) === amountRs)
        );
      }

      const origin = `${req.protocol}://${req.get('host')}`;

      if (!booking && contact10) {
        // Direct payment via Razorpay Payment Page (https://rzp.io/rzp/ZdVZ5pd1) without prior form init
        const newId = `ME27-${crypto.randomBytes(3).toString('hex').toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const now = new Date().toISOString();
        const sig = signTicket(newId, contact10, amountRs);
        booking = await createBooking({
          id: newId,
          booker_name: buyerName,
          booker_email: email || `${contact10}@malgudievents.in`,
          booker_phone: contact10,
          guest_names: '',
          items_json: JSON.stringify([{ tierId: 'razorpay_page', name: 'Event Pass (Razorpay Page)', unitPrice: amountRs, qty: 1, guestsPerUnit: 1 }]),
          total_guests: 1,
          total_amount: amountRs,
          status: 'APPROVED',
          payment_mode: 'RAZORPAY_PAYMENT_PAGE',
          utr_number: paymentId || orderId,
          razorpay_payment_id: paymentId,
          razorpay_order_id: orderId,
          verified_at: now,
          verified_by: `RAZORPAY_WEBHOOK_${eventType.toUpperCase()}`,
          ticket_signature: sig,
          checked_in: 0,
          checked_in_at: null,
          expires_at: now,
          created_at: now,
        });
      } else if (booking && booking.status !== 'APPROVED' && booking.status !== 'CONFIRMED') {
        const sig = signTicket(booking.id, booking.booker_phone, booking.total_amount);
        booking = await updateBooking(booking.id, {
          status: 'APPROVED',
          payment_mode: 'RAZORPAY_PAYMENT_PAGE',
          utr_number: paymentId || booking.utr_number,
          razorpay_payment_id: paymentId,
          razorpay_order_id: orderId || booking.razorpay_order_id,
          verified_at: new Date().toISOString(),
          verified_by: `RAZORPAY_WEBHOOK_${eventType.toUpperCase()}`,
          ticket_signature: sig,
          rejection_reason: null,
        });
      }

      if (booking) {
        const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;
        try {
          await sendTicketEmail(booking, ticketUrl);
        } catch (mailErr) {
          console.error('Razorpay webhook email warning:', mailErr.message);
        }
        await logAudit({
          bookingId: booking.id,
          action: 'RAZORPAY_WEBHOOK_APPROVED',
          actor: 'RAZORPAY_WEBHOOK',
          details: `Payment: ${paymentId}, Order: ${orderId}`,
          ipAddress: getClientIp(req),
        });
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error('Razorpay webhook error:', err);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiters
const bookingInitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many booking attempts. Please wait a few minutes and try again.' },
});

const proofSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload attempts. Please wait a few minutes.' },
});

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Locked for 15 minutes.' },
});

// Multer memory storage for magic-byte inspection
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 }, // 3 MB max for serverless payload safety
});

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
}

function generateBookingId() {
  // High-entropy randomized ticket ID (non-sequential, ~50 bits of randomness)
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 5; i++) {
    part1 += chars[crypto.randomInt(0, chars.length)];
    part2 += chars[crypto.randomInt(0, chars.length)];
  }
  return `ME27-${part1}-${part2}`;
}

function buildWhatsAppTicketMessage(booking, ticketUrl) {
  const items = JSON.parse(booking.items_json || '[]');
  const passSummary = items.map((i) => `${i.name} × ${i.qty}`).join(', ');
  const totalQty = items.reduce((s, i) => s + Number(i.qty || 0), 0);
  const ticketIds = Array.isArray(booking.tickets) && booking.tickets.length > 0
    ? booking.tickets.map((t) => t.ticketId).join(', ')
    : booking.id;

  return [
    'Congratulations! Your booking has been approved.',
    '',
    `Booking ID: #${booking.id}`,
    `Ticket ID(s): ${ticketIds}`,
    `Customer: ${booking.booker_name}`,
    `Ticket: ${passSummary}`,
    `Quantity: ${totalQty} (${booking.total_guests} Guest${booking.total_guests > 1 ? 's' : ''})`,
    `Amount: ₹${Number(booking.total_amount).toLocaleString('en-IN')}`,
    'Status: APPROVED',
    '',
    'Event: Malgudi Events — New Year Celebration 2027',
    'Venue: Hidden Leaf, Shivamogga • Dec 31, 7:00 PM Onwards',
    '',
    'Your ticket & downloadable PDF are ready here:',
    ticketUrl,
    '',
    'Please keep it safe and show the QR code at the entry gate.',
    'Thank you for booking with us!',
  ].join('\n');
}

function buildWhatsAppPendingMessage(booking, ticketUrl) {
  const items = JSON.parse(booking.items_json);
  const passLines = items.map((i) => `• ${i.name} × ${i.qty}`).join('\n');
  return [
    '✨ *MALGUDI EVENTS — NEW YEAR CELEBRATION 2027* ✨',
    '📍 *Venue:* Hidden Leaf, Shivamogga, Karnataka',
    '🗓️ *Date & Time:* December 31 • 7:00 PM Onwards',
    '',
    `🧾 *Booking ID:* ${booking.id}`,
    `👤 *Name:* ${booking.booker_name}`,
    `💳 *UPI UTR:* ${booking.utr_number} (₹${Number(booking.total_amount).toLocaleString('en-IN')})`,
    '*Passes:*',
    passLines,
    '',
    '⏳ *Status:* Payment proof received! Your soft-copy ticket & QR will unlock here as soon as the owner confirms receipt in mamathadhatri@ybl:',
    ticketUrl,
    '',
    '📞 Helpline: 77958 03100 / 82771 65771',
  ].join('\n');
}

function buildWhatsAppUrl(phone, message) {
  const clean = String(phone || '').replace(/\D/g, '');
  const fullPhone = clean.length === 10 ? `91${clean}` : clean;
  return `https://wa.me/${fullPhone}?text=${encodeURIComponent(message)}`;
}

function buildOwnerNotificationMessage(booking, approveUrl, rejectUrl) {
  const items = JSON.parse(booking.items_json || '[]');
  const passLines = items.map((i) => `• ${i.name} × ${i.qty}`).join('\n');
  const totalQty = items.reduce((s, i) => s + Number(i.qty || 0), 0);
  return [
    '🔐 *MALGUDI EVENTS NY 2027 — NEW BOOKING FOR APPROVAL* 🔐',
    `Booking ID: *${booking.id}*`,
    `Customer: *${booking.booker_name}*`,
    `WhatsApp: *+91 ${booking.booker_phone}*`,
    `Passes:\n${passLines}`,
    `Quantity: *${totalQty} pass(es) (${booking.total_guests} guests)*`,
    `Amount: *₹${Number(booking.total_amount).toLocaleString('en-IN')}*`,
    `Payment Status: *${booking.screenshot_base64 ? 'UPI Screenshot Attached (Pending Verification)' : 'Reference Submitted'}*`,
    '',
    '✅ *Approve Booking (Secure Auth Required):*',
    approveUrl,
    '',
    '❌ *Reject Booking (Secure Auth Required):*',
    rejectUrl || approveUrl,
  ].join('\n');
}

async function sendWhatsAppCloudIfConfigured(
  phone,
  message,
  { bookingId = null, recipientType = 'CUSTOMER', messageType = 'TICKET_DELIVERY' } = {}
) {
  const token = process.env.WHATSAPP_CLOUD_TOKEN || process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const clean = String(phone || '').replace(/\D/g, '');
  const to = clean.length === 10 ? `91${clean}` : clean;

  if (!token || !phoneNumberId) {
    await logWhatsappNotification({
      bookingId,
      recipientPhone: to,
      recipientType,
      messageType,
      status: 'WA_ME_LINK',
    });
    return { sent: false, mode: 'wa_me_link' };
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: message },
        }),
      });
      if (!res.ok) {
        const errText = await res.text();
        if (res.status >= 500 && attempt < 3) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw new Error(`WhatsApp API ${res.status}: ${errText}`);
      }
      const json = await res.json();
      const providerMessageId = json?.messages?.[0]?.id || null;
      await logWhatsappNotification({
        bookingId,
        recipientPhone: to,
        recipientType,
        messageType,
        status: 'SENT',
        providerMessageId,
      });
      return { sent: true, mode: 'cloud_api', providerMessageId };
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  await logWhatsappNotification({
    bookingId,
    recipientPhone: to,
    recipientType,
    messageType,
    status: 'FAILED',
    errorMessage: lastErr ? lastErr.message : 'WhatsApp Cloud API failed',
  });
  throw lastErr;
}

function buildUpiUri(upiId, ownerName, amount, bookingId, scheme = 'upi://pay') {
  const params = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tr: bookingId,
    tn: `MalgudiNY2027 ${bookingId}`,
  });
  return `${scheme}?${params.toString()}`;
}

function buildAllUpiLinks(upiId, ownerName, amount, bookingId) {
  // Clean P2P-safe QR URI (omits merchant-only `tr` parameter)
  const qrQuery = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    am: Number(amount).toFixed(2),
    cu: 'INR',
    tn: `MalgudiNY2027 ${bookingId}`,
  }).toString();

  // Universal P2P QR without locked amount (avoids NPCI "Payment is not permitted" on personal @ybl VPAs)
  const openAmountQuery = new URLSearchParams({
    pa: upiId,
    pn: ownerName,
    cu: 'INR',
  }).toString();

  return {
    upiUri: `upi://pay?${qrQuery}`,
    openAmountUpiUri: `upi://pay?${openAmountQuery}`,
    gpayUri: `tez://upi/pay?${qrQuery}`,
    gpayIosUri: `gpay://upi/pay?${qrQuery}`,
    gpayAndroidIntent: `intent://upi/pay?${qrQuery}#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end`,
    phonepeUri: `phonepe://pay?${qrQuery}`,
    phonepeAndroidIntent: `intent://pay?${qrQuery}#Intent;scheme=upi;package=com.phonepe.app;end`,
    paytmUri: `paytmmp://pay?${qrQuery}`,
    paytmAndroidIntent: `intent://pay?${qrQuery}#Intent;scheme=upi;package=net.one97.paytm;end`,
    bhimUri: `upi://pay?${qrQuery}`,
  };
}

function requireAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.malgudi_admin_session;
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'owner') {
    return res.status(401).json({ error: 'Unauthorized. Please log in as Event Owner.' });
  }
  req.adminUser = payload.username;
  next();
}

// ---------- PUBLIC ENDPOINTS ----------

app.get('/api/event-info', async (req, res) => {
  try {
    const eventConfig = await getEventConfig();
    const tiersMap = await getTicketTiers();
    const tiers = Object.values(tiersMap)
      .filter((t) => t.active !== false)
      .map((t) => ({
        ...t,
        remaining: Math.max(0, Number(t.capacity || 0) - Number(t.sold || 0)),
      }));

    const ownerUpiId = await getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl');
    const ownerName = await getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events');
    const bankAccount = await getSetting('bank_account', '19152210013536');
    const bankIfsc = await getSetting('bank_ifsc', 'CNRB0011900');

    res.json({
      ...eventConfig,
      phonepeEnabled: isPhonePeConfigured(),
      phonepeEnv: getPhonePeEnv(),
      upiId: ownerUpiId,
      ownerName,
      bankDetails: {
        accountNumber: bankAccount,
        ifsc: bankIfsc,
        upiId: ownerUpiId,
        accountName: ownerName,
      },
      tiers,
    });
  } catch (err) {
    console.error('Error loading event-info:', err);
    res.status(500).json({ error: 'Could not load event info.' });
  }
});

/**
 * Generate unique per-attendee Ticket IDs & HMAC-SHA256 QR signatures for every guest in a booking.
 */
function generateAttendeeTickets(booking, items) {
  const guestList = String(booking.guest_names || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const tickets = [];
  let guestCursor = 0;

  for (const item of items) {
    const totalForTier = Number(item.qty || 1) * Number(item.guestsPerUnit || 1);
    for (let i = 0; i < totalForTier; i++) {
      const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
      const ticketId = `TKT-${booking.id.replace('ME27-', '')}-${String(tickets.length + 1).padStart(2, '0')}-${rand}`;
      const attendeeName =
        tickets.length === 0
          ? booking.booker_name
          : guestList[guestCursor++] || `Guest ${tickets.length + 1} (${booking.booker_name})`;
      tickets.push({
        ticketId,
        attendeeName,
        tierId: item.tierId,
        tierName: item.name,
        qrSignature: signAttendeeTicket(ticketId, booking.id, booking.booker_phone),
        checkedIn: false,
        checkedInAt: null,
      });
    }
  }
  return tickets;
}

/**
 * Shared idempotent confirmation helper for PhonePe verification, webhooks, & direct approval.
 * Prevents duplicate payment processing and duplicate ticket issuance.
 */
async function confirmPhonePeBooking({
  bookingId,
  merchantOrderId,
  phonepeOrderId,
  phonepeTransactionId,
  paymentMethod = 'UPI',
  origin,
  verifiedBy,
  ipAddress,
}) {
  const cleanId = String(bookingId || '').trim().toUpperCase();
  const booking = await getBooking(cleanId);
  if (!booking) return null;

  if (phonepeTransactionId) {
    const existingByTxn = await findBookingIdByTransactionId(phonepeTransactionId);
    if (existingByTxn && existingByTxn !== booking.id) {
      const err = new Error('This PhonePe transaction ID has already been used for another booking.');
      err.statusCode = 409;
      throw err;
    }
  }

  const eventConfig = await getEventConfig();
  const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;
  const pdfUrl = `${origin}/api/bookings/${encodeURIComponent(booking.id)}/pdf?phone=${encodeURIComponent(booking.booker_phone)}`;

  // Idempotency: if already CONFIRMED/APPROVED, return existing tickets without re-issuing or re-emailing
  if (booking.status === 'CONFIRMED' || booking.status === 'APPROVED') {
    const qrPayload = JSON.stringify({ id: booking.id, sig: booking.ticket_signature });
    const ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
      width: 260,
      margin: 2,
      color: { dark: '#1a0a0e', light: '#ffffff' },
    });
    return {
      duplicate: true,
      booking,
      tickets: booking.tickets || [],
      ticketUrl,
      pdfUrl,
      ticketQrDataUrl,
      whatsappUrl: buildWhatsAppUrl(booking.booker_phone, buildWhatsAppTicketMessage(booking, ticketUrl)),
      emailResult: { sent: false, reason: 'Already confirmed' },
    };
  }

  const items = JSON.parse(booking.items_json || '[]');
  const tickets = Array.isArray(booking.tickets) && booking.tickets.length > 0
    ? booking.tickets
    : generateAttendeeTickets(booking, items);

  const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
  const now = new Date().toISOString();
  const updatedBooking = await updateBooking(booking.id, {
    status: 'CONFIRMED',
    payment_mode: 'PHONEPE',
    payment_method: paymentMethod,
    merchant_order_id: merchantOrderId || booking.merchant_order_id,
    phonepe_order_id: phonepeOrderId || booking.phonepe_order_id,
    phonepe_transaction_id: phonepeTransactionId || merchantOrderId,
    utr_number: phonepeTransactionId || merchantOrderId,
    verified_at: now,
    verified_by: verifiedBy,
    ticket_signature: ticketSignature,
    tickets,
    rejection_reason: null,
  });

  await adjustTierSoldCount(items, 1);

  let emailResult = { sent: false };
  try {
    emailResult = await sendTicketEmail(updatedBooking, ticketUrl, eventConfig);
  } catch (mailErr) {
    console.error('PhonePe ticket email warning:', mailErr.message);
  }

  const waMsg = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
  const whatsappUrl = buildWhatsAppUrl(booking.booker_phone, waMsg);
  let whatsappCloudResult = { sent: false, mode: 'wa_me_link' };
  try {
    whatsappCloudResult = await sendWhatsAppTicketNotification(updatedBooking, ticketUrl, eventConfig);
  } catch (waErr) {
    console.error('WhatsApp notification warning:', waErr.message);
  }

  const qrPayload = JSON.stringify({ id: booking.id, sig: ticketSignature });
  const ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
    width: 260,
    margin: 2,
    color: { dark: '#1a0a0e', light: '#ffffff' },
  });

  await logAudit({
    bookingId: booking.id,
    action: 'PHONEPE_PAYMENT_CONFIRMED',
    actor: booking.booker_phone,
    details: `MerchantOrder: ${merchantOrderId}, Txn: ${phonepeTransactionId}, By: ${verifiedBy}`,
    ipAddress,
  });

  return {
    duplicate: false,
    booking: updatedBooking,
    tickets,
    ticketUrl,
    pdfUrl,
    ticketQrDataUrl,
    whatsappUrl,
    whatsappCloudResult,
    emailResult,
  };
}

// PhonePe Step 1: Initiate Payment Session (Official Checkout v2 API)
app.post('/api/phonepe/initiate', bookingInitLimiter, async (req, res) => {
  try {
    if (!isPhonePeConfigured()) {
      return res.status(503).json({
        error: 'PhonePe Payment Gateway credentials are not configured on the server. Please use Direct UPI / Bank Transfer below or configure PHONEPE_CLIENT_ID & PHONEPE_CLIENT_SECRET.',
        phonepeConfigured: false,
      });
    }

    const { bookingId } = req.body || {};
    const cleanId = String(bookingId || '').trim().toUpperCase();
    const booking = await getBooking(cleanId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }
    if (booking.status === 'CONFIRMED' || booking.status === 'APPROVED') {
      return res.status(409).json({ error: 'Booking is already confirmed.' });
    }

    const merchantOrderId = `PP_${booking.id}_${Date.now().toString(36).toUpperCase()}`;
    const origin = `${req.protocol}://${req.get('host')}`;
    const redirectUrl = `${origin}/api/phonepe/callback?merchantOrderId=${encodeURIComponent(merchantOrderId)}&bookingId=${encodeURIComponent(booking.id)}`;

    const ppRes = await createPhonePePayment({
      merchantOrderId,
      amountPaise: Math.round(Number(booking.total_amount) * 100),
      redirectUrl,
      message: `Malgudi Events (${booking.id})`,
      expireAfterSeconds: 600,
      metaInfo: {
        udf1: booking.id,
        udf2: booking.booker_phone,
        udf3: booking.booker_email,
      },
    });

    await updateBooking(booking.id, {
      status: 'PAYMENT_PENDING',
      payment_mode: 'PHONEPE',
      merchant_order_id: merchantOrderId,
      phonepe_order_id: ppRes.orderId,
    });

    await logAudit({
      bookingId: booking.id,
      action: 'PHONEPE_PAYMENT_INITIATED',
      actor: booking.booker_phone,
      details: `MerchantOrder: ${merchantOrderId}, PhonePeOrder: ${ppRes.orderId}, Env: ${getPhonePeEnv()}`,
      ipAddress: getClientIp(req),
    });

    res.json({
      ok: true,
      bookingId: booking.id,
      merchantOrderId,
      phonepeOrderId: ppRes.orderId,
      redirectUrl: ppRes.redirectUrl,
      env: getPhonePeEnv(),
    });
  } catch (err) {
    console.error('PhonePe initiate error:', err);
    res.status(err.statusCode || 500).json({
      error: err.message || 'Failed to initiate PhonePe payment.',
    });
  }
});

// PhonePe Step 2: Browser Redirect Callback (ALWAYS verifies via server-side Order Status API v2)
app.get('/api/phonepe/callback', async (req, res) => {
  try {
    const merchantOrderId = String(req.query.merchantOrderId || '').trim();
    const bookingIdParam = String(req.query.bookingId || '').trim().toUpperCase();

    if (!merchantOrderId) {
      return res.redirect('/payment-failed.html?reason=' + encodeURIComponent('Missing merchantOrderId in callback.'));
    }

    const mappedBookingId = (await findBookingIdByMerchantOrderId(merchantOrderId)) || bookingIdParam;
    const booking = mappedBookingId ? await getBooking(mappedBookingId) : null;
    if (!booking) {
      return res.redirect('/payment-failed.html?reason=' + encodeURIComponent('Booking not found for transaction.'));
    }

    const statusData = await getPhonePeOrderStatus(merchantOrderId);
    const state = String(statusData.state || '').toUpperCase();

    if (state === 'COMPLETED') {
      const origin = `${req.protocol}://${req.get('host')}`;
      const txnId =
        statusData.paymentDetails?.[0]?.transactionId ||
        statusData.orderId ||
        merchantOrderId;

      await confirmPhonePeBooking({
        bookingId: booking.id,
        merchantOrderId,
        phonepeOrderId: statusData.orderId || booking.phonepe_order_id,
        phonepeTransactionId: txnId,
        paymentMethod: statusData.paymentDetails?.[0]?.paymentMode?.type || 'UPI',
        origin,
        verifiedBy: 'PHONEPE_STATUS_API_CALLBACK',
        ipAddress: getClientIp(req),
      });

      return res.redirect(
        `/payment-success.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`
      );
    }

    if (state === 'FAILED' || state === 'EXPIRED') {
      await updateBooking(booking.id, {
        status: 'PAYMENT_FAILED',
        rejection_reason: statusData.errorCode || `Payment ${state.toLowerCase()}`,
      });
      return res.redirect(
        `/payment-failed.html?id=${encodeURIComponent(booking.id)}&reason=${encodeURIComponent(`PhonePe payment ${state.toLowerCase()}.`)}`
      );
    }

    await updateBooking(booking.id, { status: 'PAYMENT_PENDING' });
    return res.redirect(
      `/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`
    );
  } catch (err) {
    console.error('PhonePe callback error:', err);
    return res.redirect('/payment-failed.html?reason=' + encodeURIComponent(err.message || 'Verification error.'));
  }
});

// PhonePe Step 3: Server-Side Order Status Verification Endpoint
app.get('/api/phonepe/status/:merchantOrderId', async (req, res) => {
  try {
    const merchantOrderId = String(req.params.merchantOrderId || '').trim();
    if (!merchantOrderId) {
      return res.status(400).json({ error: 'merchantOrderId is required.' });
    }

    const bookingId = await findBookingIdByMerchantOrderId(merchantOrderId);
    if (!bookingId) {
      return res.status(404).json({ error: 'Transaction reference not found.' });
    }
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }

    if (booking.status === 'CONFIRMED' || booking.status === 'APPROVED') {
      const origin = `${req.protocol}://${req.get('host')}`;
      return res.json({
        verified: true,
        state: 'COMPLETED',
        bookingId: booking.id,
        status: booking.status,
        ticketUrl: `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`,
      });
    }

    const statusData = await getPhonePeOrderStatus(merchantOrderId);
    const state = String(statusData.state || '').toUpperCase();

    if (state === 'COMPLETED') {
      const origin = `${req.protocol}://${req.get('host')}`;
      const txnId =
        statusData.paymentDetails?.[0]?.transactionId ||
        statusData.orderId ||
        merchantOrderId;

      const confirmed = await confirmPhonePeBooking({
        bookingId: booking.id,
        merchantOrderId,
        phonepeOrderId: statusData.orderId || booking.phonepe_order_id,
        phonepeTransactionId: txnId,
        paymentMethod: statusData.paymentDetails?.[0]?.paymentMode?.type || 'UPI',
        origin,
        verifiedBy: 'PHONEPE_STATUS_API_POLL',
        ipAddress: getClientIp(req),
      });

      return res.json({
        verified: true,
        state: 'COMPLETED',
        bookingId: booking.id,
        status: 'CONFIRMED',
        tickets: confirmed.tickets,
        ticketUrl: confirmed.ticketUrl,
        pdfUrl: confirmed.pdfUrl,
        whatsappUrl: confirmed.whatsappUrl,
      });
    }

    if (state === 'FAILED' || state === 'EXPIRED') {
      await updateBooking(booking.id, {
        status: 'PAYMENT_FAILED',
        rejection_reason: statusData.errorCode || `Payment ${state.toLowerCase()}`,
      });
      return res.json({
        verified: false,
        state,
        bookingId: booking.id,
        status: 'PAYMENT_FAILED',
      });
    }

    res.json({
      verified: false,
      state: state || 'PENDING',
      bookingId: booking.id,
      status: 'PAYMENT_PENDING',
    });
  } catch (err) {
    console.error('PhonePe status check error:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Status check failed.' });
  }
});

// Downloadable PDF Ticket endpoint
app.get('/api/bookings/:bookingId/pdf', async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const phone = String(req.query.phone || '').replace(/\D/g, '');
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }
    if (!phone || phone !== booking.booker_phone) {
      return res.status(403).json({ error: 'Registered 10-digit mobile number is required to download PDF.' });
    }
    if ((booking.status !== 'CONFIRMED' && booking.status !== 'APPROVED') || !booking.ticket_signature) {
      return res.status(403).json({ error: 'Ticket is not confirmed yet.' });
    }

    const eventConfig = await getEventConfig();
    const { generateTicketPdfBuffer } = require('./pdf');
    const pdfBuffer = await generateTicketPdfBuffer(booking, eventConfig);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${booking.id}-Malgudi-NY2027.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Error generating PDF ticket:', err);
    res.status(500).json({ error: 'Could not generate PDF ticket.' });
  }
});

// Generate scannable QR code for the Event Booking Poster
app.get('/api/poster-qr', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const targetUrl =
      rawUrl && /^https?:\/\/.+/i.test(rawUrl)
        ? rawUrl
        : `${req.protocol}://${req.get('host')}/`;

    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      width: 420,
      margin: 2,
      color: { dark: '#1a070b', light: '#ffffff' },
    });
    res.json({ url: targetUrl, qrDataUrl });
  } catch (err) {
    console.error('Error generating poster QR:', err);
    res.status(500).json({ error: 'Could not generate poster QR code.' });
  }
});

// Validate a coupon code (public)
app.post('/api/coupons/validate', bookingInitLimiter, async (req, res) => {
  try {
    const cleanCode = String(req.body?.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
      return res.status(400).json({ error: 'Invalid coupon code format.' });
    }
    const coupon = await getCoupon(cleanCode);
    if (!coupon || !coupon.active) {
      return res.status(404).json({ error: 'Coupon code is invalid or inactive.' });
    }
    if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) {
      return res.status(409).json({ error: 'This coupon has reached its maximum usage limit.' });
    }
    res.json({
      valid: true,
      code: coupon.code,
      discountPercent: coupon.discountPercent,
    });
  } catch (err) {
    console.error('Coupon validation error:', err);
    res.status(500).json({ error: 'Could not validate coupon.' });
  }
});

// Step 1: Initialize booking & lock exact UPI payment amount
app.post('/api/bookings/init', bookingInitLimiter, async (req, res) => {
  try {
    const { bookerName, bookerEmail, bookerPhone, guestNames, items, couponCode } = req.body || {};

    const cleanName = String(bookerName || '').trim();
    const cleanEmail = String(bookerEmail || '').trim().toLowerCase();
    const cleanPhone = String(bookerPhone || '').replace(/\D/g, '');
    const cleanGuests = String(guestNames || '').trim().slice(0, 300);

    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Please enter a valid full name (2-80 characters).' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Please select at least one ticket.' });
    }

    let subtotalAmount = 0;
    let totalGuests = 0;
    const normalizedItems = [];
    const tiersMap = await getTicketTiers();

    for (const rawItem of items) {
      const tier = tiersMap[rawItem?.tierId];
      const qty = Number(rawItem?.qty);
      if (!tier || tier.active === false || !Number.isInteger(qty) || qty < 1 || qty > 20) {
        return res.status(400).json({ error: 'Invalid ticket selection or quantity (1-20).' });
      }
      const remaining = Math.max(0, Number(tier.capacity || 0) - Number(tier.sold || 0));
      if (tier.capacity && qty > remaining) {
        return res.status(409).json({
          error: `Only ${remaining} ${tier.name} pass(es) remaining in inventory.`,
        });
      }
      subtotalAmount += tier.price * qty;
      totalGuests += tier.guestsPerUnit * qty;
      normalizedItems.push({
        tierId: tier.id,
        name: tier.name,
        unitPrice: tier.price,
        qty,
        guestsPerUnit: tier.guestsPerUnit,
      });
    }

    let appliedCoupon = null;
    let discountAmount = 0;
    const cleanCoupon = String(couponCode || '').trim().toUpperCase();
    if (cleanCoupon) {
      const coupon = await getCoupon(cleanCoupon);
      if (!coupon || !coupon.active) {
        return res.status(400).json({ error: 'Coupon code is invalid or inactive.' });
      }
      if (coupon.maxUses !== null && coupon.maxUses !== undefined && coupon.usedCount >= coupon.maxUses) {
        return res.status(409).json({ error: 'This coupon has reached its maximum usage limit.' });
      }
      discountAmount = Math.round((subtotalAmount * coupon.discountPercent) / 100);
      appliedCoupon = { code: coupon.code, discountPercent: coupon.discountPercent };
      await upsertCoupon({ ...coupon, usedCount: (coupon.usedCount || 0) + 1 });
    }

    const totalAmount = Math.max(1, subtotalAmount - discountAmount);

    const bookingId = generateBookingId();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10-minute checkout window; payment token expires with it

    await createBooking({
      id: bookingId,
      booker_name: cleanName,
      booker_email: cleanEmail,
      booker_phone: cleanPhone,
      guest_names: cleanGuests,
      items_json: JSON.stringify(normalizedItems),
      total_guests: totalGuests,
      subtotal_amount: subtotalAmount,
      discount_amount: discountAmount,
      coupon_code: appliedCoupon ? appliedCoupon.code : null,
      total_amount: totalAmount,
      status: 'PAYMENT_INITIATED',
      utr_number: null,
      screenshot_base64: null,
      screenshot_mime: null,
      payment_submitted_at: null,
      verified_at: null,
      verified_by: null,
      rejection_reason: null,
      ticket_signature: null,
      checked_in: 0,
      checked_in_at: null,
      expires_at: expiresAt.toISOString(),
      created_at: now.toISOString(),
    });

    const ownerUpiId = await getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl');
    const ownerName = await getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events');
    const bankAccount = await getSetting('bank_account', '19152210013536');
    const bankIfsc = await getSetting('bank_ifsc', 'CNRB0011900');
    const upiLinks = buildAllUpiLinks(ownerUpiId, ownerName, totalAmount, bookingId);
    const upiQrDataUrl = await QRCode.toDataURL(upiLinks.upiUri, {
      width: 280,
      margin: 2,
      color: { dark: '#1a0a0e', light: '#ffffff' },
    });
    const openAmountQrDataUrl = await QRCode.toDataURL(upiLinks.openAmountUpiUri, {
      width: 280,
      margin: 2,
      color: { dark: '#1a0a0e', light: '#ffffff' },
    });

    const paymentToken = signToken({
      bookingId,
      purpose: 'submit_payment_proof',
      exp: expiresAt.getTime(),
    });

    await logAudit({
      bookingId,
      action: 'PAYMENT_INITIALIZED',
      actor: cleanPhone,
      details: `Amount ₹${totalAmount} for ${totalGuests} guest(s)`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({
      bookingId,
      status: 'PAYMENT_INITIATED',
      totalAmount,
      totalGuests,
      items: normalizedItems,
      expiresAt: expiresAt.toISOString(),
      paymentToken,
      phonepeEnabled: isPhonePeConfigured(),
      phonepeEnv: getPhonePeEnv(),
      upi: {
        upiId: ownerUpiId,
        ownerName,
        ...upiLinks,
        qrDataUrl: upiQrDataUrl,
        openAmountQrDataUrl,
      },
      bankDetails: {
        accountNumber: bankAccount,
        ifsc: bankIfsc,
        upiId: ownerUpiId,
        accountName: ownerName,
      },
    });
  } catch (err) {
    console.error('Error initializing booking:', err);
    res.status(500).json({ error: 'Could not initialize booking. Please try again.' });
  }
});

// Step 2: Submit Razorpay Payment Link Reference & Optional Screenshot -> PENDING_VERIFICATION
app.post(
  '/api/bookings/:bookingId/submit-proof',
  proofSubmitLimiter,
  upload.single('screenshot'),
  async (req, res) => {
    try {
      const { bookingId } = req.params;
      const { paymentToken, paymentReference, utrNumber, amountPaid } = req.body || {};

      const tokenData = verifyToken(paymentToken);
      if (!tokenData || tokenData.bookingId !== bookingId || tokenData.purpose !== 'submit_payment_proof') {
        return res.status(403).json({ error: 'Invalid or expired payment session. Please initialize a new booking.' });
      }

      const booking = await getBooking(bookingId);
      if (!booking) {
        return res.status(404).json({ error: 'Booking not found.' });
      }
      if (booking.status !== 'PAYMENT_INITIATED') {
        return res.status(409).json({ error: `Payment proof already submitted (Current status: ${booking.status}).` });
      }

      const rawRef = String(paymentReference || utrNumber || '').trim();
      if (!req.file && (rawRef.length < 6 || rawRef.length > 64)) {
        return res.status(400).json({ error: 'Please attach a payment screenshot or enter a valid UPI transaction reference (6-64 characters).' });
      }
      const cleanRef = rawRef.length >= 6 ? rawRef : `SS-${bookingId}`;

      // Prevent duplicate payment reference across different bookings
      if (rawRef.length >= 6) {
        const existingBookingId = await findBookingIdByUtr(cleanRef);
        if (existingBookingId && existingBookingId !== booking.id) {
          return res.status(409).json({ error: 'This payment reference has already been submitted for another booking.' });
        }
      }

      let screenshotBase64 = null;
      let screenshotMime = null;
      let screenshotSha256 = null;
      if (req.file && req.file.buffer) {
        const detected = detectImageMagicBytes(req.file.buffer);
        if (!detected) {
          return res.status(400).json({
            error: 'Invalid image file. Only genuine PNG, JPEG, or WebP screenshots are accepted.',
          });
        }
        screenshotBase64 = req.file.buffer.toString('base64');
        screenshotMime = detected.mime;
        screenshotSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      }

      const submittedAt = new Date().toISOString();
      const updatedBooking = await updateBooking(bookingId, {
        status: 'PENDING_VERIFICATION',
        payment_mode: 'RAZORPAY_LINK',
        utr_number: cleanRef,
        amount_paid_reported: amountPaid ? Number(amountPaid) : booking.total_amount,
        screenshot_base64: screenshotBase64,
        screenshot_mime: screenshotMime,
        screenshot_sha256: screenshotSha256,
        screenshot_locked: Boolean(screenshotBase64),
        payment_submitted_at: submittedAt,
      });

      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(booking.booker_phone)}`;

      const approveToken = signToken({
        jti: crypto.randomUUID(),
        bookingId,
        purpose: 'owner_quick_approve',
        exp: Date.now() + 5 * 24 * 60 * 60 * 1000,
      });
      const reviewUrl = `${origin}/api/owner-review?token=${encodeURIComponent(approveToken)}`;
      const rejectUrl = `${origin}/api/owner-review?token=${encodeURIComponent(approveToken)}&mode=reject`;

      const approvers = (await getAuthorizedApprovers()).filter((a) => a.active !== false);
      const ownerWhatsapp = approvers[0]?.phone || (await getSetting('owner_whatsapp', process.env.OWNER_WHATSAPP || '919164803100'));
      const owner2Whatsapp = approvers[1]?.phone || (await getSetting('owner2_whatsapp', process.env.OWNER2_WHATSAPP || '917795803100'));
      const ownerMsg = buildOwnerNotificationMessage(updatedBooking, reviewUrl, rejectUrl);
      const ownerWhatsappUrl = buildWhatsAppUrl(ownerWhatsapp, ownerMsg);
      const owner2WhatsappUrl = buildWhatsAppUrl(owner2Whatsapp, ownerMsg);

      let ownerCloudResult = { sent: false, mode: 'wa_me_link' };
      for (const approver of approvers) {
        try {
          const r = await sendWhatsAppCloudIfConfigured(approver.phone, ownerMsg, {
            bookingId,
            recipientType: 'OWNER_APPROVER',
            messageType: 'APPROVAL_REQUEST',
          });
          if (r.sent) ownerCloudResult = r;
        } catch (waErr) {
          console.error(`Owner WhatsApp Cloud API warning (${approver.phone}):`, waErr.message);
        }
      }

      emitRealtimeUpdate('booking_pending', { bookingId, status: 'PENDING_VERIFICATION' });

      await logAudit({
        bookingId,
        action: 'PAYMENT_REFERENCE_SUBMITTED',
        actor: booking.booker_phone,
        details: `Ref: ${cleanRef}, Screenshot: ${Boolean(screenshotBase64)}`,
        ipAddress: getClientIp(req),
      });

      res.json({
        bookingId,
        status: 'PENDING_VERIFICATION',
        ticketUrl,
        ownerWhatsappUrl,
        owner2WhatsappUrl,
        ownerCloudResult,
        message: 'Your payment will be manually verified by our team. Your booking is not confirmed until approval.',
      });
    } catch (err) {
      console.error('Error submitting payment proof:', err);
      res.status(500).json({ error: 'Failed to submit payment proof.' });
    }
  }
);

async function isAuthorizedOwnerRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const adminPayload = verifyToken(cookies.malgudi_admin_session);
  return Boolean(adminPayload && adminPayload.role === 'owner');
}

// Signed screenshot endpoint for Owner ONLY (requires Owner Portal login)
app.get('/api/owner-screenshot', async (req, res) => {
  const token = String(req.query.token || '');
  const payload = verifyToken(token);
  if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
    return res.status(403).send('Invalid or expired token.');
  }
  if (!(await isAuthorizedOwnerRequest(req))) {
    return res.status(403).send('Forbidden: Please sign in to the Owner Portal to view payment screenshots.');
  }
  const booking = await getBooking(payload.bookingId);
  if (!booking || !booking.screenshot_base64) {
    return res.status(404).send('Screenshot not found.');
  }
  res.setHeader('Content-Type', booking.screenshot_mime || 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  res.send(Buffer.from(booking.screenshot_base64, 'base64'));
});

// Owner WhatsApp Review Page: requires Owner Portal Login -> shows screenshot + Generate / Disapprove buttons
app.get('/api/owner-review', async (req, res) => {
  try {
    const token = String(req.query.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).send('<h2>Invalid or expired review link.</h2>');
    }
    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).send('<h2>Booking not found.</h2>');
    }

    const authorized = await isAuthorizedOwnerRequest(req);
    if (!authorized) {
      return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Owner Security Check • ${booking.id}</title>
  <style>
    body { background:linear-gradient(180deg,#f8fafc,#eef2ff); color:#0f172a; font-family:system-ui,sans-serif; display:grid; place-items:center; min-height:100vh; margin:0; padding:16px; }
    .box { max-width:420px; width:100%; background:#ffffff; border:1px solid #e2e8f0; border-radius:18px; padding:24px; text-align:center; box-shadow:0 12px 32px rgba(15,23,42,0.08); }
    input { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:10px; border:1px solid #cbd5e1; background:#ffffff; color:#0f172a; font-size:0.95rem; margin:6px 0; }
    .btn { width:100%; background:linear-gradient(135deg,#1e1b4b,#4338ca); color:#ffffff; border:none; font-weight:700; padding:12px; border-radius:10px; font-size:0.95rem; cursor:pointer; margin-top:8px; }
    .btn-bio { width:100%; background:#ecfdf5; color:#065f46; border:1px solid #a7f3d0; font-weight:700; padding:12px; border-radius:10px; font-size:0.95rem; cursor:pointer; margin-top:10px; }
    .err { color:#dc2626; font-size:0.85rem; margin-top:10px; }
  </style>
</head>
<body>
  <div class="box">
    <div style="font-size:2rem;">🔐</div>
    <h2 style="color:#0f172a;margin:8px 0;">Owner Approval Security</h2>
    <p style="color:#64748b;font-size:0.88rem;">Unlock with Owner Password or Fingerprint to review <strong>${booking.id}</strong>.</p>
    <form id="vf">
      <input id="un" type="text" required value="owner" placeholder="Owner Username" />
      <input id="pw" type="password" required placeholder="Owner Password" />
      <button type="submit" class="btn">Unlock with Password →</button>
    </form>
    <button type="button" id="bio-btn" class="btn-bio">👆 Unlock with Fingerprint / Biometrics</button>
    <div id="err" class="err"></div>
  </div>
  <script>
    function b64ToBuf(b64) {
      const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr.buffer;
    }
    function bufToB64(buf) {
      const arr = new Uint8Array(buf);
      let s = '';
      for (const b of arr) s += String.fromCharCode(b);
      return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    }

    document.getElementById('vf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = document.getElementById('err');
      err.textContent = '';
      const r = await fetch('/api/admin/login', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({
          username: document.getElementById('un').value.trim(),
          password: document.getElementById('pw').value
        })
      });
      const d = await r.json();
      if (!r.ok) { err.textContent = d.error || 'Invalid owner credentials'; return; }
      window.location.reload();
    });

    document.getElementById('bio-btn').addEventListener('click', async () => {
      const err = document.getElementById('err');
      err.textContent = '';
      if (!window.PublicKeyCredential) {
        err.textContent = 'Fingerprint / Biometrics not supported on this browser.';
        return;
      }
      try {
        const optRes = await fetch('/api/admin/webauthn/login-options', { method: 'POST' });
        const opt = await optRes.json();
        if (!optRes.ok) throw new Error(opt.error || 'No fingerprint registered yet. Sign in with password once in Owner Portal to enable.');
        const cred = await navigator.credentials.get({
          publicKey: {
            challenge: b64ToBuf(opt.challenge),
            allowCredentials: opt.allowCredentials.map((id) => ({ type: 'public-key', id: b64ToBuf(id) })),
            userVerification: 'required',
            timeout: 60000
          }
        });
        const verifyRes = await fetch('/api/admin/webauthn/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            challengeToken: opt.challengeToken,
            credentialId: bufToB64(cred.rawId),
            authenticatorData: bufToB64(cred.response.authenticatorData)
          })
        });
        const v = await verifyRes.json();
        if (!verifyRes.ok) throw new Error(v.error || 'Fingerprint verification failed');
        window.location.reload();
      } catch (e) {
        err.textContent = e.message || 'Biometric unlock failed';
      }
    });
  </script>
</body>
</html>`);
    }

    const items = JSON.parse(booking.items_json)
      .map((i) => `${i.name} × ${i.qty}`)
      .join(', ');
    const approveActionUrl = `/api/owner-quick-approve?token=${encodeURIComponent(token)}`;
    const screenshotUrl = `/api/owner-screenshot?token=${encodeURIComponent(token)}`;

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Verify Payment &amp; Generate Ticket • ${booking.id}</title>
  <style>
    body { background:linear-gradient(180deg,#f8fafc,#eef2ff); color:#0f172a; font-family:system-ui,sans-serif; display:grid; place-items:center; min-height:100vh; margin:0; padding:16px; }
    .box { max-width:480px; width:100%; background:#ffffff; border:1px solid #e2e8f0; border-radius:18px; padding:22px; text-align:center; box-shadow:0 12px 32px rgba(15,23,42,0.08); }
    .ss { max-width:100%; max-height:360px; border-radius:12px; border:1px solid #cbd5e1; margin:12px 0; }
    .meta { text-align:left; background:#f8fafc; border:1px solid #e2e8f0; padding:12px 14px; border-radius:12px; font-size:0.9rem; line-height:1.65; margin-bottom:14px; }
    .btn { display:block; background:#059669; color:#ffffff; text-decoration:none; font-weight:700; padding:14px 20px; border-radius:10px; font-size:1rem; }
    .btn-reject { display:block; width:100%; background:#fef2f2; color:#dc2626; border:1px solid #fecaca; font-weight:700; padding:12px 20px; border-radius:10px; font-size:0.95rem; margin-top:10px; cursor:pointer; }
  </style>
</head>
<body>
  <div class="box">
    <h2 style="color:#0f172a;margin:0 0 6px;">Verify Payment Screenshot</h2>
    <div style="font-size:0.85rem;color:#64748b;margin-bottom:12px;">Booking ID: <strong>${booking.id}</strong></div>
    <div class="meta">
      <div><strong>Consumer:</strong> ${booking.booker_name}</div>
      <div><strong>Phone Number:</strong> +91 ${booking.booker_phone}</div>
      <div><strong>Passes:</strong> ${items}</div>
      <div><strong>Amount:</strong> <span style="color:#059669;font-weight:800;">₹${Number(booking.total_amount).toLocaleString('en-IN')}</span></div>
      <div><strong>Status:</strong> <span id="st-txt">${booking.status}</span></div>
    </div>
    ${booking.screenshot_base64 ? `<img class="ss" src="${screenshotUrl}" alt="Buyer Payment Screenshot" />` : '<p style="color:#dc2626;">No screenshot uploaded</p>'}
    <a class="btn" href="${approveActionUrl}">✅ Approve &amp; Send E-Ticket to Consumer WhatsApp</a>
    <button type="button" id="disapprove-btn" class="btn-reject">❌ Disapprove / Reject Payment</button>
    <div id="rej-msg" style="margin-top:10px;font-size:0.9rem;"></div>
  </div>
  <script>
    document.getElementById('disapprove-btn').addEventListener('click', async () => {
      const reason = prompt('Reason for disapproving payment:', 'Payment not received / Invalid screenshot');
      if (reason === null) return;
      const r = await fetch('/api/owner-quick-reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ${JSON.stringify(token)}, reason })
      });
      const d = await r.json();
      const msgEl = document.getElementById('rej-msg');
      if (!r.ok) { msgEl.style.color='#fca5a5'; msgEl.textContent = d.error || 'Could not disapprove'; return; }
      document.getElementById('st-txt').textContent = 'REJECTED';
      msgEl.style.color = '#fca5a5';
      msgEl.innerHTML = '❌ Payment Disapproved. Ticket will NOT be issued. <a href="' + d.buyerWhatsappUrl + '" style="color:#f5c542;font-weight:700;">Notify Buyer on WhatsApp</a>';
    });
  </script>
</body>
</html>`);
  } catch (err) {
    console.error('Error in owner-review:', err);
    res.status(500).send('<h2>Could not load review page.</h2>');
  }
});

// Owner Disapprove / Reject Payment from WhatsApp review page
app.post('/api/owner-quick-reject', async (req, res) => {
  try {
    const token = String(req.body?.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).json({ error: 'Invalid or expired review token.' });
    }
    if (!(await isAuthorizedOwnerRequest(req))) {
      return res.status(403).json({ error: 'Owner Portal login required.' });
    }
    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (payload.jti && (await isApprovalTokenUsed(payload.jti))) {
      return res.status(409).json({ error: 'This approval/rejection link has already been used.' });
    }
    if (booking.status !== 'PENDING_VERIFICATION') {
      return res.status(409).json({ error: `Booking is already ${booking.status}. Duplicate action blocked.` });
    }
    const reason = String(req.body?.reason || 'Payment not received / Invalid screenshot').trim().slice(0, 240);
    await updateBooking(booking.id, {
      status: 'REJECTED',
      verified_at: new Date().toISOString(),
      verified_by: 'OWNER_DISAPPROVED',
      rejection_reason: reason,
    });
    if (payload.jti) await markApprovalTokenUsed(payload.jti, booking.id, 'REJECTED');
    emitRealtimeUpdate('booking_rejected', { bookingId: booking.id, status: 'REJECTED' });
    await logAudit({
      bookingId: booking.id,
      action: 'PAYMENT_DISAPPROVED',
      actor: 'owner_portal',
      details: reason,
      ipAddress: getClientIp(req),
    });

    const buyerMsg = `❌ *Malgudi Events NY 2027 — Payment Not Verified*\nBooking ID: ${booking.id}\nReason: ${reason}\nPlease contact helpline 91648 03100 / 77958 03100.`;
    res.json({
      ok: true,
      status: 'REJECTED',
      buyerWhatsappUrl: buildWhatsAppUrl(booking.booker_phone, buyerMsg),
    });
  } catch (err) {
    console.error('Error in owner-quick-reject:', err);
    res.status(500).json({ error: 'Failed to disapprove booking.' });
  }
});

// 1-Click Owner WhatsApp Approval -> Single-use token check, generates signed ticket, sends Email/WA Cloud, and opens Buyer WhatsApp
app.get('/api/owner-quick-approve', async (req, res) => {
  try {
    const token = String(req.query.token || '');
    const payload = verifyToken(token);
    if (!payload || payload.purpose !== 'owner_quick_approve' || !payload.bookingId) {
      return res.status(403).send('<h2>Invalid or expired 1-click approval link.</h2>');
    }
    if (!(await isAuthorizedOwnerRequest(req))) {
      return res.redirect(`/api/owner-review?token=${encodeURIComponent(token)}`);
    }
    if (payload.jti && (await isApprovalTokenUsed(payload.jti))) {
      return res.status(409).send('<h2>This single-use approval link has already been used.</h2>');
    }

    const booking = await getBooking(payload.bookingId);
    if (!booking) {
      return res.status(404).send('<h2>Booking not found.</h2>');
    }
    if (booking.status === 'REJECTED' || booking.status === 'CANCELLED') {
      return res.status(409).send(`<h2>Booking ${booking.id} was already ${booking.status} and cannot be approved.</h2>`);
    }

    let updatedBooking = booking;
    if (booking.status !== 'APPROVED' && booking.status !== 'CONFIRMED') {
      const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
      const items = JSON.parse(booking.items_json || '[]');
      const tickets = Array.isArray(booking.tickets) && booking.tickets.length > 0
        ? booking.tickets
        : generateAttendeeTickets(booking, items);
      updatedBooking = await updateBooking(booking.id, {
        status: 'APPROVED',
        verified_at: new Date().toISOString(),
        verified_by: 'OWNER_WHATSAPP_1CLICK',
        ticket_signature: ticketSignature,
        tickets,
        rejection_reason: null,
      });
      await adjustTierSoldCount(items, 1);
    }
    if (payload.jti) await markApprovalTokenUsed(payload.jti, booking.id, 'APPROVED');

    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendTicketEmail(updatedBooking, ticketUrl);
    } catch (mailErr) {
      console.error('Quick approve email warning:', mailErr.message);
    }

    const buyerWaMsg = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
    const buyerWhatsappUrl = buildWhatsAppUrl(booking.booker_phone, buyerWaMsg);
    try {
      const waRes = await sendWhatsAppCloudIfConfigured(booking.booker_phone, buyerWaMsg, {
        bookingId: booking.id,
        recipientType: 'CUSTOMER',
        messageType: 'TICKET_DELIVERY',
      });
      await updateBooking(booking.id, {
        whatsapp_status: waRes.sent ? 'SENT' : 'WA_ME_LINK',
        whatsapp_sent_at: new Date().toISOString(),
      });
    } catch (waErr) {
      console.error('Quick approve WA Cloud warning:', waErr.message);
      await updateBooking(booking.id, { whatsapp_status: 'FAILED' });
    }

    emitRealtimeUpdate('booking_approved', { bookingId: booking.id, status: 'APPROVED' });

    await logAudit({
      bookingId: booking.id,
      action: 'OWNER_1CLICK_APPROVED',
      actor: 'owner_whatsapp',
      details: `Email sent: ${emailResult.sent}`,
      ipAddress: getClientIp(req),
    });

    // Immediately redirect straight to Buyer's WhatsApp with E-Ticket
    res.redirect(302, buyerWhatsappUrl);
  } catch (err) {
    console.error('Error in owner-quick-approve:', err);
    res.status(500).send('<h2>Could not approve booking.</h2>');
  }
});

// Public booking lookup by 10-digit mobile number (Booking ID remains on the pass)
app.get('/api/bookings/by-phone/:phone', async (req, res) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '');
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit registered mobile number.' });
    }

    const all = await listBookings('ALL');
    const matches = all.filter((b) => String(b.booker_phone || '').replace(/\D/g, '') === phone);
    if (matches.length === 0) {
      return res.status(404).json({ error: 'No booking found for this mobile number.' });
    }

    // Prefer latest approved/confirmed booking, otherwise latest booking
    const booking =
      matches.find((b) => b.status === 'APPROVED' || b.status === 'CONFIRMED') || matches[0];

    const formatCustomerBooking = async (b, includeQr = false) => {
      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(b.id)}&phone=${encodeURIComponent(b.booker_phone)}`;
      const pdfUrl = `${origin}/api/bookings/${encodeURIComponent(b.id)}/pdf?phone=${encodeURIComponent(b.booker_phone)}`;
      const isApproved = b.status === 'CONFIRMED' || b.status === 'APPROVED';
      const hasTicket = isApproved && Boolean(b.ticket_signature);
      const waSent = b.whatsapp_status === 'SENT' || Boolean(b.whatsapp_sent_at);

      let displayStatus = 'PENDING APPROVAL';
      if (b.status === 'REJECTED' || b.status === 'CANCELLED') displayStatus = 'REJECTED';
      else if (waSent) displayStatus = 'SENT ON WHATSAPP';
      else if (hasTicket) displayStatus = 'TICKET GENERATED';
      else if (isApproved) displayStatus = 'APPROVED';

      const obj = {
        bookingId: b.id,
        bookerName: b.booker_name,
        bookerEmail: b.booker_email,
        bookerPhone: b.booker_phone,
        guestNames: b.guest_names,
        items: JSON.parse(b.items_json || '[]'),
        totalGuests: b.total_guests,
        totalAmount: b.total_amount,
        status: b.status,
        displayStatus,
        whatsappStatus: b.whatsapp_status || 'PENDING',
        paymentMode: b.payment_mode || 'UPI',
        utrNumber: b.utr_number,
        paymentSubmittedAt: b.payment_submitted_at,
        verifiedAt: b.verified_at,
        rejectionReason: b.rejection_reason,
        checkedIn: Boolean(b.checked_in),
        checkedInAt: b.checked_in_at || null,
        createdAt: b.created_at,
        tickets: b.tickets || [],
        ticketUrl,
        pdfUrl,
      };

      if (includeQr && hasTicket) {
        const qrPayload = JSON.stringify({ id: b.id, sig: b.ticket_signature });
        obj.ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
          width: 260,
          margin: 2,
          color: { dark: '#1a0a0e', light: '#ffffff' },
        });
        obj.ticketSignature = b.ticket_signature;
        const waMsg = buildWhatsAppTicketMessage(b, ticketUrl);
        obj.whatsappUrl = buildWhatsAppUrl(b.booker_phone, waMsg);
      }
      return obj;
    };

    const response = await formatCustomerBooking(booking, true);
    response.bookings = await Promise.all(matches.map((m) => formatCustomerBooking(m, false)));

    res.json(response);
  } catch (err) {
    console.error('Error fetching booking by phone:', err);
    res.status(500).json({ error: 'Could not retrieve booking.' });
  }
});

// Public booking status & soft-copy ticket endpoint
app.get('/api/bookings/:bookingId/status', async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const phone = String(req.query.phone || '').replace(/\D/g, '');

    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking ID not found.' });
    }

    if (!phone || phone !== booking.booker_phone) {
      return res.status(403).json({
        error: 'Please provide the registered 10-digit mobile number to view this booking.',
      });
    }

    const response = {
      bookingId: booking.id,
      bookerName: booking.booker_name,
      bookerEmail: booking.booker_email,
      bookerPhone: booking.booker_phone,
      guestNames: booking.guest_names,
      items: JSON.parse(booking.items_json),
      totalGuests: booking.total_guests,
      totalAmount: booking.total_amount,
      status: booking.status,
      utrNumber: booking.utr_number,
      merchantOrderId: booking.merchant_order_id || null,
      phonepeTransactionId: booking.phonepe_transaction_id || null,
      paymentSubmittedAt: booking.payment_submitted_at,
      verifiedAt: booking.verified_at,
      rejectionReason: booking.rejection_reason,
      checkedIn: Boolean(booking.checked_in),
      checkedInAt: booking.checked_in_at || null,
      createdAt: booking.created_at,
    };

    if ((booking.status === 'CONFIRMED' || booking.status === 'APPROVED') && booking.ticket_signature) {
      const qrPayload = JSON.stringify({
        id: booking.id,
        sig: booking.ticket_signature,
      });
      response.ticketQrDataUrl = await QRCode.toDataURL(qrPayload, {
        width: 260,
        margin: 2,
        color: { dark: '#1a0a0e', light: '#ffffff' },
      });
      response.ticketSignature = booking.ticket_signature;
      response.paymentMode = booking.payment_mode || 'PHONEPE';
      response.tickets = booking.tickets || [];

      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(booking.id)}&phone=${encodeURIComponent(booking.booker_phone)}`;
      const pdfUrl = `${origin}/api/bookings/${encodeURIComponent(booking.id)}/pdf?phone=${encodeURIComponent(booking.booker_phone)}`;
      const waMsg = buildWhatsAppTicketMessage(booking, ticketUrl);
      response.ticketUrl = ticketUrl;
      response.pdfUrl = pdfUrl;
      response.whatsappUrl = buildWhatsAppUrl(booking.booker_phone, waMsg);
    }

    res.json(response);
  } catch (err) {
    console.error('Error fetching booking status:', err);
    res.status(500).json({ error: 'Could not retrieve booking status.' });
  }
});

// ---------- OWNER / ADMIN ENDPOINTS ----------

app.post('/api/admin/login', adminLoginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  const expectedUser = process.env.ADMIN_USERNAME || '';
  const expectedPass = process.env.ADMIN_PASSWORD || '';

  if (!expectedUser || !expectedPass) {
    return res.status(503).json({ error: 'Owner login is not configured. Set ADMIN_USERNAME and ADMIN_PASSWORD in the deployment environment.' });
  }

  if (!safeEqual(String(username || ''), expectedUser) || !safeEqual(String(password || ''), expectedPass)) {
    await logAudit({
      action: 'ADMIN_LOGIN_FAILED',
      actor: String(username || 'unknown'),
      ipAddress: getClientIp(req),
    });
    return res.status(401).json({ error: 'Invalid owner credentials.' });
  }

  const sessionToken = signToken({
    role: 'owner',
    username: expectedUser,
    exp: Date.now() + 5 * 24 * 60 * 60 * 1000,
  });

  res.cookie('malgudi_admin_session', sessionToken, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
    maxAge: 5 * 24 * 60 * 60 * 1000,
  });

  await logAudit({
    action: 'ADMIN_LOGIN_SUCCESS',
    actor: expectedUser,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, username: expectedUser });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('malgudi_admin_session');
  res.json({ ok: true });
});

// WebAuthn Fingerprint / Biometric Registration & Login for Owners
app.post('/api/admin/webauthn/register-options', requireAdmin, (req, res) => {
  const challenge = crypto.randomBytes(32).toString('base64url');
  const challengeToken = signToken({
    purpose: 'webauthn_register',
    challenge,
    exp: Date.now() + 5 * 60 * 1000,
  });
  res.json({ challenge, challengeToken });
});

app.post('/api/admin/webauthn/register', requireAdmin, async (req, res) => {
  const { challengeToken, credentialId } = req.body || {};
  const payload = verifyToken(challengeToken);
  if (!payload || payload.purpose !== 'webauthn_register') {
    return res.status(400).json({ error: 'Invalid or expired registration challenge.' });
  }
  const cleanId = String(credentialId || '').trim();
  if (!cleanId) return res.status(400).json({ error: 'Missing credentialId.' });

  const raw = await getSetting('owner_webauthn_creds', '[]');
  let creds = [];
  try { creds = JSON.parse(raw); } catch { creds = []; }
  if (!Array.isArray(creds)) creds = [];
  if (!creds.includes(cleanId)) creds.push(cleanId);
  await setSetting('owner_webauthn_creds', JSON.stringify(creds));

  await logAudit({
    action: 'OWNER_BIOMETRIC_REGISTERED',
    actor: req.adminUser,
    ipAddress: getClientIp(req),
  });
  res.json({ ok: true, count: creds.length });
});

app.post('/api/admin/webauthn/login-options', async (req, res) => {
  const raw = await getSetting('owner_webauthn_creds', '[]');
  let creds = [];
  try { creds = JSON.parse(raw); } catch { creds = []; }
  if (!Array.isArray(creds) || creds.length === 0) {
    return res.status(404).json({ error: 'No fingerprint registered yet. Sign in with password first to enable.' });
  }
  const challenge = crypto.randomBytes(32).toString('base64url');
  const challengeToken = signToken({
    purpose: 'webauthn_login',
    challenge,
    exp: Date.now() + 5 * 60 * 1000,
  });
  res.json({ challenge, challengeToken, allowCredentials: creds });
});

app.post('/api/admin/webauthn/login', adminLoginLimiter, async (req, res) => {
  const { challengeToken, credentialId, authenticatorData } = req.body || {};
  const payload = verifyToken(challengeToken);
  if (!payload || payload.purpose !== 'webauthn_login') {
    return res.status(403).json({ error: 'Invalid or expired biometric challenge.' });
  }
  const raw = await getSetting('owner_webauthn_creds', '[]');
  let creds = [];
  try { creds = JSON.parse(raw); } catch { creds = []; }
  if (!Array.isArray(creds) || !creds.includes(String(credentialId || ''))) {
    return res.status(403).json({ error: 'Unrecognized fingerprint credential.' });
  }

  // Verify User Present (UP) & User Verified (UV) flags in WebAuthn authenticatorData byte 32
  try {
    const authBuf = Buffer.from(String(authenticatorData || ''), 'base64url');
    if (authBuf.length < 33 || (authBuf[32] & 0x05) !== 0x05) {
      return res.status(403).json({ error: 'Biometric user verification flag missing.' });
    }
  } catch {
    return res.status(400).json({ error: 'Invalid authenticatorData.' });
  }

  const sessionToken = signToken({
    role: 'owner',
    username: process.env.ADMIN_USERNAME || '',
    exp: Date.now() + 5 * 24 * 60 * 60 * 1000,
  });

  res.cookie('malgudi_admin_session', sessionToken, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL),
    maxAge: 5 * 24 * 60 * 60 * 1000,
  });

  await logAudit({
    action: 'ADMIN_BIOMETRIC_LOGIN_SUCCESS',
    actor: 'owner_fingerprint',
    ipAddress: getClientIp(req),
  });
  res.json({ ok: true });
});

app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  const statusFilter = req.query.status || 'ALL';
  const search = String(req.query.search || '').trim().toLowerCase();
  let rows = await listBookings(statusFilter);
  if (search) {
    rows = rows.filter((b) => {
      const ticketMatch = Array.isArray(b.tickets)
        ? b.tickets.some((t) => String(t.ticketId || '').toLowerCase().includes(search) || String(t.attendeeName || '').toLowerCase().includes(search))
        : false;
      return (
        String(b.id || '').toLowerCase().includes(search) ||
        String(b.booker_name || '').toLowerCase().includes(search) ||
        String(b.booker_phone || '').toLowerCase().includes(search) ||
        String(b.booker_email || '').toLowerCase().includes(search) ||
        String(b.utr_number || '').toLowerCase().includes(search) ||
        String(b.merchant_order_id || '').toLowerCase().includes(search) ||
        String(b.phonepe_transaction_id || '').toLowerCase().includes(search) ||
        ticketMatch
      );
    });
  }

  const stats = await getStats();
  const eventConfig = await getEventConfig();
  const tiersMap = await getTicketTiers();
  const approvers = await getAuthorizedApprovers();
  const whatsappLogs = await listWhatsappLogs(100);

  res.json({
    stats,
    eventConfig,
    tiers: Object.values(tiersMap),
    approvers,
    whatsappLogs,
    settings: {
      ownerUpiId: await getSetting('owner_upi_id', process.env.OWNER_UPI_ID || 'mamathadhatri@ybl'),
      ownerName: await getSetting('owner_name', process.env.OWNER_NAME || 'Malgudi Events'),
      ownerWhatsapp: await getSetting('owner_whatsapp', process.env.OWNER_WHATSAPP || '919164803100'),
      bankAccount: await getSetting('bank_account', '19152210013536'),
      bankIfsc: await getSetting('bank_ifsc', 'CNRB0011900'),
      smtpConfigured: isSmtpConfigured(),
      phonepeEnabled: isPhonePeConfigured(),
      phonepeEnv: getPhonePeEnv(),
    },
    bookings: rows.map((r) => {
      const origin = `${req.protocol}://${req.get('host')}`;
      const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(r.id)}&phone=${encodeURIComponent(r.booker_phone)}`;
      const whatsappUrl =
        r.status === 'APPROVED' || r.status === 'CONFIRMED'
          ? buildWhatsAppUrl(r.booker_phone, buildWhatsAppTicketMessage(r, ticketUrl))
          : null;
      return {
        ...r,
        screenshot_base64: undefined, // keep dashboard payload light
        hasScreenshot: Boolean(r.screenshot_base64),
        items: JSON.parse(r.items_json),
        tickets: r.tickets || [],
        checkedIn: Boolean(r.checked_in),
        ticketUrl,
        whatsappUrl,
      };
    }),
  });
});

// CSV Export of all bookings & attendee tickets
app.get('/api/admin/export-csv', requireAdmin, async (req, res) => {
  const statusFilter = req.query.status || 'ALL';
  const rows = await listBookings(statusFilter);
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const headers = [
    'Booking ID',
    'Status',
    'Booker Name',
    'Phone',
    'Email',
    'Co-Guests',
    'Total Guests',
    'Amount (INR)',
    'Payment Mode',
    'PhonePe / UTR Ref',
    'Merchant Order ID',
    'Ticket IDs',
    'Checked In',
    'Checked In At',
    'Created At',
  ];
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) {
    const tIds = Array.isArray(r.tickets) ? r.tickets.map((t) => t.ticketId).join('; ') : '';
    lines.push(
      [
        r.id,
        r.status,
        r.booker_name,
        r.booker_phone,
        r.booker_email,
        r.guest_names || '',
        r.total_guests,
        r.total_amount,
        r.payment_mode || 'UPI',
        r.phonepe_transaction_id || r.utr_number || '',
        r.merchant_order_id || '',
        tIds,
        r.checked_in ? 'YES' : 'NO',
        r.checked_in_at || '',
        r.created_at,
      ]
        .map(esc)
        .join(',')
    );
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="malgudi-bookings-export.csv"');
  res.send(lines.join('\n'));
});

// Event & Ticket Inventory Management
app.post('/api/admin/event', requireAdmin, async (req, res) => {
  try {
    const { eventName, venue, dateLabel, tiers } = req.body || {};
    const patch = {};
    if (eventName && String(eventName).trim().length >= 3) patch.eventName = String(eventName).trim().slice(0, 120);
    if (venue && String(venue).trim().length >= 3) patch.venue = String(venue).trim().slice(0, 120);
    if (dateLabel && String(dateLabel).trim().length >= 3) patch.dateLabel = String(dateLabel).trim().slice(0, 120);

    const updatedEvent = await saveEventConfig(patch);

    if (Array.isArray(tiers)) {
      const currentTiers = await getTicketTiers();
      for (const t of tiers) {
        if (!t?.id || !currentTiers[t.id]) continue;
        if (Number.isFinite(Number(t.price)) && Number(t.price) >= 1) {
          currentTiers[t.id].price = Math.round(Number(t.price));
        }
        if (Number.isFinite(Number(t.capacity)) && Number(t.capacity) >= 0) {
          currentTiers[t.id].capacity = Math.round(Number(t.capacity));
        }
        if (typeof t.active === 'boolean') {
          currentTiers[t.id].active = t.active;
        }
      }
      await saveTicketTiers(currentTiers);
    }

    await logAudit({
      action: 'EVENT_INVENTORY_UPDATED',
      actor: req.adminUser,
      details: `${updatedEvent.eventName}`,
      ipAddress: getClientIp(req),
    });

    res.json({ ok: true, eventConfig: updatedEvent, tiers: Object.values(await getTicketTiers()) });
  } catch (err) {
    console.error('Error updating event/inventory:', err);
    res.status(500).json({ error: 'Failed to update event & inventory.' });
  }
});

// Refund & Cancellation Management (supports PhonePe Refund API v2 & manual cancellation)
app.post('/api/admin/bookings/:bookingId/refund', requireAdmin, async (req, res) => {
  try {
    const bookingId = String(req.params.bookingId || '').trim().toUpperCase();
    const reason = String(req.body?.reason || 'Cancelled & refunded by organizer').trim().slice(0, 200);
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (booking.status === 'REFUNDED' || booking.status === 'CANCELLED') {
      return res.status(409).json({ error: `Booking is already ${booking.status}.` });
    }

    let phonepeRefund = null;
    if (booking.payment_mode === 'PHONEPE' && booking.merchant_order_id && isPhonePeConfigured()) {
      const merchantRefundId = `REF_${booking.id}_${Date.now().toString(36).toUpperCase()}`.slice(0, 63);
      phonepeRefund = await initiatePhonePeRefund({
        merchantRefundId,
        originalMerchantOrderId: booking.merchant_order_id,
        amountPaise: Math.round(Number(booking.total_amount) * 100),
      });
    }

    const wasConfirmed = booking.status === 'CONFIRMED' || booking.status === 'APPROVED';
    if (wasConfirmed) {
      await adjustTierSoldCount(JSON.parse(booking.items_json || '[]'), -1);
    }

    const nextStatus = phonepeRefund || wasConfirmed ? 'REFUNDED' : 'CANCELLED';
    await updateBooking(booking.id, {
      status: nextStatus,
      refund_status: phonepeRefund ? phonepeRefund.state || 'PENDING' : nextStatus,
      phonepe_refund_id: phonepeRefund?.refundId || null,
      rejection_reason: reason,
      refunded_at: new Date().toISOString(),
      refunded_by: req.adminUser,
    });

    await logAudit({
      bookingId: booking.id,
      action: 'BOOKING_REFUNDED_CANCELLED',
      actor: req.adminUser,
      details: `${nextStatus}: ${reason}`,
      ipAddress: getClientIp(req),
    });

    res.json({
      ok: true,
      bookingId: booking.id,
      status: nextStatus,
      phonepeRefund,
    });
  } catch (err) {
    console.error('Refund error:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Refund failed.' });
  }
});

// Serve uploaded payment screenshot ONLY to authenticated Owner
app.get('/api/admin/bookings/:bookingId/screenshot', requireAdmin, async (req, res) => {
  const booking = await getBooking(req.params.bookingId);
  if (!booking || !booking.screenshot_base64) {
    return res.status(404).json({ error: 'Screenshot not found.' });
  }

  const buf = Buffer.from(booking.screenshot_base64, 'base64');
  res.setHeader('Content-Type', booking.screenshot_mime || 'image/jpeg');
  if (req.query.download === 'jpg') {
    res.setHeader('Content-Disposition', `attachment; filename="payment-proof-${booking.id}.jpg"`);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
});

// Owner Direct Ticket Issuance (No payment gateway, unlimited quantity, instant soft-copy + WhatsApp)
app.post('/api/admin/bookings/direct-issue', requireAdmin, upload.single('screenshot'), async (req, res) => {
  try {
    const { bookerName, bookerPhone, bookerEmail, guestNames } = req.body || {};
    let items = req.body?.items;
    if (typeof items === 'string') {
      try { items = JSON.parse(items); } catch { items = []; }
    }

    const cleanName = String(bookerName || '').trim();
    const cleanPhone = String(bookerPhone || '').replace(/\D/g, '');
    const cleanEmail = String(bookerEmail || '').trim().toLowerCase() || `${cleanPhone}@malgudievents.in`;
    const cleanGuests = String(guestNames || '').trim().slice(0, 500);

    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: 'Please enter a valid buyer name (2-80 characters).' });
    }
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Please select at least one ticket tier and quantity.' });
    }

    let totalAmount = 0;
    let totalGuests = 0;
    const normalizedItems = [];
    const tiersMap = await getTicketTiers();

    for (const rawItem of items) {
      const tier = tiersMap[rawItem?.tierId];
      const qty = Number(rawItem?.qty);
      if (!tier || !Number.isInteger(qty) || qty < 1 || qty > 500) {
        return res.status(400).json({ error: 'Invalid ticket tier or quantity (1-500 per tier).' });
      }
      totalAmount += tier.price * qty;
      totalGuests += tier.guestsPerUnit * qty;
      normalizedItems.push({
        tierId: tier.id,
        name: tier.name,
        unitPrice: tier.price,
        qty,
        guestsPerUnit: tier.guestsPerUnit,
      });
    }

    let screenshotBase64 = null;
    let screenshotMime = null;
    let screenshotSha256 = null;
    if (req.file && req.file.buffer) {
      const detected = detectImageMagicBytes(req.file.buffer);
      if (!detected) {
        return res.status(400).json({ error: 'Invalid image file. Only PNG, JPEG, or WebP screenshots are accepted.' });
      }
      screenshotBase64 = req.file.buffer.toString('base64');
      screenshotMime = detected.mime;
      screenshotSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    }

    const bookingId = generateBookingId();
    const now = new Date().toISOString();
    const ticketSignature = signTicket(bookingId, cleanPhone, totalAmount);
    const tickets = generateAttendeeTickets(
      { id: bookingId, booker_name: cleanName, booker_phone: cleanPhone, guest_names: cleanGuests },
      normalizedItems
    );

    const booking = await createBooking({
      id: bookingId,
      booker_name: cleanName,
      booker_email: cleanEmail,
      booker_phone: cleanPhone,
      guest_names: cleanGuests,
      items_json: JSON.stringify(normalizedItems),
      total_guests: totalGuests,
      total_amount: totalAmount,
      status: 'APPROVED',
      payment_mode: 'OWNER_DIRECT',
      utr_number: `OWNER-DIRECT-${bookingId}`,
      screenshot_base64: screenshotBase64,
      screenshot_mime: screenshotMime,
      screenshot_sha256: screenshotSha256,
      screenshot_locked: Boolean(screenshotBase64),
      payment_submitted_at: now,
      verified_at: now,
      verified_by: req.adminUser,
      rejection_reason: null,
      ticket_signature: ticketSignature,
      tickets,
      checked_in: 0,
      checked_in_at: null,
      expires_at: now,
      created_at: now,
    });
    await updateBooking(bookingId, { tickets });
    await adjustTierSoldCount(normalizedItems, 1);

    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(cleanPhone)}`;
    const whatsappMessage = buildWhatsAppTicketMessage(booking, ticketUrl);
    const whatsappUrl = buildWhatsAppUrl(cleanPhone, whatsappMessage);

    let emailResult = { sent: false };
    if (bookerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      try {
        emailResult = await sendTicketEmail(booking, ticketUrl);
      } catch (mailErr) {
        console.error('Direct issue email warning:', mailErr.message);
      }
    }

    let whatsappCloudResult = { sent: false, mode: 'wa_me_link' };
    try {
      whatsappCloudResult = await sendWhatsAppCloudIfConfigured(cleanPhone, whatsappMessage, {
        bookingId,
        recipientType: 'CUSTOMER',
        messageType: 'TICKET_DELIVERY',
      });
      await updateBooking(bookingId, {
        whatsapp_status: whatsappCloudResult.sent ? 'SENT' : 'WA_ME_LINK',
        whatsapp_sent_at: new Date().toISOString(),
      });
    } catch (waErr) {
      console.error('WhatsApp Cloud API warning:', waErr.message);
      await updateBooking(bookingId, { whatsapp_status: 'FAILED' });
    }

    emitRealtimeUpdate('booking_direct_issued', { bookingId, status: 'APPROVED' });

    await logAudit({
      bookingId,
      action: 'OWNER_DIRECT_TICKET_ISSUED',
      actor: req.adminUser,
      details: `${totalGuests} guest(s), ₹${totalAmount}, Buyer: ${cleanPhone}`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({
      ok: true,
      bookingId,
      status: 'APPROVED',
      totalAmount,
      totalGuests,
      ticketUrl,
      whatsappUrl,
      whatsappCloudResult,
      emailResult,
    });
  } catch (err) {
    console.error('Error in direct-issue:', err);
    res.status(500).json({ error: err.message || 'Could not issue direct ticket.' });
  }
});

// Owner approves payment -> generates signed ticket & sends soft-copy email
app.post('/api/admin/bookings/:bookingId/approve', requireAdmin, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await getBooking(bookingId);
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found.' });
    }
    if (booking.status !== 'PENDING_VERIFICATION') {
      return res.status(409).json({
        error: `Only PENDING_VERIFICATION bookings can be approved (current: ${booking.status}).`,
      });
    }

    const ticketSignature = signTicket(booking.id, booking.booker_phone, booking.total_amount);
    const verifiedAt = new Date().toISOString();
    const items = JSON.parse(booking.items_json || '[]');
    const tickets = Array.isArray(booking.tickets) && booking.tickets.length > 0
      ? booking.tickets
      : generateAttendeeTickets(booking, items);

    const updatedBooking = await updateBooking(bookingId, {
      status: 'APPROVED',
      verified_at: verifiedAt,
      verified_by: req.adminUser,
      ticket_signature: ticketSignature,
      tickets,
      rejection_reason: null,
    });

    await adjustTierSoldCount(items, 1);

    const eventConfig = await getEventConfig();
    const origin = `${req.protocol}://${req.get('host')}`;
    const ticketUrl = `${origin}/ticket.html?id=${encodeURIComponent(bookingId)}&phone=${encodeURIComponent(booking.booker_phone)}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendTicketEmail(updatedBooking, ticketUrl, eventConfig);
    } catch (mailErr) {
      console.error('Email dispatch warning:', mailErr.message);
      emailResult = { sent: false, reason: mailErr.message };
    }

    const whatsappMessage = buildWhatsAppTicketMessage(updatedBooking, ticketUrl);
    const whatsappUrl = buildWhatsAppUrl(booking.booker_phone, whatsappMessage);
    let whatsappCloudResult = { sent: false, mode: 'wa_me_link' };
    try {
      whatsappCloudResult = await sendWhatsAppCloudIfConfigured(booking.booker_phone, whatsappMessage, {
        bookingId,
        recipientType: 'CUSTOMER',
        messageType: 'TICKET_DELIVERY',
      });
      await updateBooking(bookingId, {
        whatsapp_status: whatsappCloudResult.sent ? 'SENT' : 'WA_ME_LINK',
        whatsapp_sent_at: new Date().toISOString(),
      });
    } catch (waErr) {
      console.error('WhatsApp Cloud API warning:', waErr.message);
      await updateBooking(bookingId, { whatsapp_status: 'FAILED' });
    }

    emitRealtimeUpdate('booking_approved', { bookingId, status: 'APPROVED' });

    await logAudit({
      bookingId,
      action: 'PAYMENT_APPROVED_TICKET_ISSUED',
      actor: req.adminUser,
      details: `Email sent: ${emailResult.sent}, WA: ${whatsappCloudResult.mode}`,
      ipAddress: getClientIp(req),
    });

    res.json({
      ok: true,
      bookingId,
      status: 'APPROVED',
      emailResult,
      whatsappCloudResult,
      whatsappUrl,
      ticketUrl,
    });
  } catch (err) {
    console.error('Error approving booking:', err);
    res.status(500).json({ error: 'Failed to approve booking.' });
  }
});

// Owner rejects payment
app.post('/api/admin/bookings/:bookingId/reject', requireAdmin, async (req, res) => {
  const { bookingId } = req.params;
  const reason = String(req.body?.reason || 'UPI payment not received / UTR mismatch').trim().slice(0, 240);

  const booking = await getBooking(bookingId);
  if (!booking) {
    return res.status(404).json({ error: 'Booking not found.' });
  }
  if (booking.status !== 'PENDING_VERIFICATION') {
    return res.status(409).json({
      error: `Only PENDING_VERIFICATION bookings can be rejected (current: ${booking.status}).`,
    });
  }

  await updateBooking(bookingId, {
    status: 'REJECTED',
    verified_at: new Date().toISOString(),
    verified_by: req.adminUser,
    rejection_reason: reason,
  });

  emitRealtimeUpdate('booking_rejected', { bookingId, status: 'REJECTED' });

  await logAudit({
    bookingId,
    action: 'PAYMENT_REJECTED',
    actor: req.adminUser,
    details: reason,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, bookingId, status: 'REJECTED', reason });
});

// Authorized WhatsApp Approvers Management
app.get('/api/admin/approvers', requireAdmin, async (req, res) => {
  const approvers = await getAuthorizedApprovers();
  res.json({ approvers });
});

app.post('/api/admin/approvers', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const rawPhone = String(req.body?.phone || '').replace(/\D/g, '');
  const role = String(req.body?.role || 'Authorized Approver').trim().slice(0, 40);
  const phone = rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;

  if (name.length < 2 || !/^91[6-9]\d{9}$/.test(phone)) {
    return res.status(400).json({ error: 'Please enter a valid name and 10-digit Indian WhatsApp number.' });
  }

  const list = await getAuthorizedApprovers();
  const idx = list.findIndex((a) => a.phone === phone);
  if (idx >= 0) {
    list[idx] = { ...list[idx], name, role, active: true };
  } else {
    list.push({ phone, name, role, active: true });
  }
  await saveAuthorizedApprovers(list);
  emitRealtimeUpdate('approvers_updated', {});
  await logAudit({
    action: 'APPROVER_ADDED',
    actor: req.adminUser,
    details: `${name} (${phone})`,
    ipAddress: getClientIp(req),
  });
  res.json({ ok: true, approvers: list });
});

app.delete('/api/admin/approvers/:phone', requireAdmin, async (req, res) => {
  const target = String(req.params.phone || '').replace(/\D/g, '');
  const list = (await getAuthorizedApprovers()).filter((a) => a.phone !== target);
  await saveAuthorizedApprovers(list);
  emitRealtimeUpdate('approvers_updated', {});
  await logAudit({
    action: 'APPROVER_REMOVED',
    actor: req.adminUser,
    details: target,
    ipAddress: getClientIp(req),
  });
  res.json({ ok: true, approvers: list });
});

// WhatsApp Delivery Logs
app.get('/api/admin/whatsapp-logs', requireAdmin, async (req, res) => {
  const logs = await listWhatsappLogs(150);
  res.json({ logs });
});

// Update Owner UPI ID, Name, WhatsApp & Bank Account
app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const { ownerUpiId, ownerName, ownerWhatsapp, bankAccount, bankIfsc } = req.body || {};
  const cleanUpi = String(ownerUpiId || '').trim();
  const cleanName = String(ownerName || '').trim();
  const cleanWa = String(ownerWhatsapp || '').replace(/\D/g, '');
  const cleanAcc = String(bankAccount || '').replace(/\s+/g, '');
  const cleanIfsc = String(bankIfsc || '').trim().toUpperCase();

  if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(cleanUpi)) {
    return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g. name@okaxis).' });
  }
  if (cleanName.length < 2 || cleanName.length > 60) {
    return res.status(400).json({ error: 'Please enter a valid payee name.' });
  }
  if (cleanWa && cleanWa.length < 10) {
    return res.status(400).json({ error: 'Please enter a valid Owner WhatsApp number (e.g. 919164803100).' });
  }

  await setSetting('owner_upi_id', cleanUpi);
  await setSetting('owner_name', cleanName);
  if (cleanWa) {
    const formattedWa = cleanWa.length === 10 ? `91${cleanWa}` : cleanWa;
    await setSetting('owner_whatsapp', formattedWa);
  }
  if (cleanAcc) await setSetting('bank_account', cleanAcc);
  if (cleanIfsc) await setSetting('bank_ifsc', cleanIfsc);

  await logAudit({
    action: 'SETTINGS_UPDATED',
    actor: req.adminUser,
    details: `UPI: ${cleanUpi}, Name: ${cleanName}, Acc: ${cleanAcc}`,
    ipAddress: getClientIp(req),
  });

  res.json({ ok: true, ownerUpiId: cleanUpi, ownerName: cleanName, ownerWhatsapp: cleanWa, bankAccount: cleanAcc, bankIfsc: cleanIfsc });
});

// Owner Coupon Management (Boss Only)
app.get('/api/admin/coupons', requireAdmin, async (req, res) => {
  const coupons = await listCoupons();
  res.json({ coupons });
});

app.post('/api/admin/coupons', requireAdmin, async (req, res) => {
  const { code, discountPercent, maxUses, note } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();
  const pct = Number(discountPercent);
  const parsedMax = maxUses === '' || maxUses === null || maxUses === undefined ? null : Number(maxUses);

  if (!/^[A-Z0-9_-]{3,24}$/.test(cleanCode)) {
    return res.status(400).json({ error: 'Coupon code must be 3-24 uppercase letters/numbers (e.g. FAMILY15).' });
  }
  if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
    return res.status(400).json({ error: 'Discount percent must be between 1 and 100.' });
  }
  if (parsedMax !== null && (!Number.isInteger(parsedMax) || parsedMax < 1)) {
    return res.status(400).json({ error: 'Max uses must be a positive integer or blank for unlimited.' });
  }

  const existing = await getCoupon(cleanCode);
  const coupon = await upsertCoupon({
    code: cleanCode,
    discountPercent: Math.round(pct),
    active: true,
    maxUses: parsedMax,
    usedCount: existing ? existing.usedCount || 0 : 0,
    note: String(note || '').trim().slice(0, 120),
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
  });

  await logAudit({
    action: 'COUPON_SAVED',
    actor: req.adminUser,
    details: `${coupon.code} (${coupon.discountPercent}% off)`,
    ipAddress: getClientIp(req),
  });

  res.status(201).json({ ok: true, coupon });
});

app.post('/api/admin/coupons/:code/toggle', requireAdmin, async (req, res) => {
  const coupon = await getCoupon(req.params.code);
  if (!coupon) return res.status(404).json({ error: 'Coupon not found.' });
  const updated = await upsertCoupon({ ...coupon, active: !coupon.active });
  res.json({ ok: true, coupon: updated });
});

app.delete('/api/admin/coupons/:code', requireAdmin, async (req, res) => {
  await deleteCoupon(req.params.code);
  res.json({ ok: true });
});

// Gate Entry QR Verification & Check-in (supports Booking ID or Individual Attendee Ticket ID)
app.post('/api/admin/verify-ticket', requireAdmin, async (req, res) => {
  const { bookingId, ticketId, signature, markCheckedIn } = req.body || {};
  const rawInput = String(ticketId || bookingId || '').trim().toUpperCase();
  if (!rawInput) {
    return res.status(400).json({ valid: false, error: 'Booking ID or Ticket ID is required.' });
  }

  let resolvedBookingId = rawInput;
  let matchedTicket = null;
  if (rawInput.startsWith('TKT-')) {
    resolvedBookingId = (await findBookingIdByTicketId(rawInput)) || '';
  }

  const booking = resolvedBookingId ? await getBooking(resolvedBookingId) : null;
  if (!booking) {
    return res.status(404).json({ valid: false, error: 'Ticket ID / Booking ID not found.' });
  }
  if (booking.status !== 'CONFIRMED' && booking.status !== 'APPROVED') {
    return res.status(400).json({
      valid: false,
      status: booking.status,
      error: `Ticket is NOT active/confirmed (Status: ${booking.status}).`,
    });
  }

  if (rawInput.startsWith('TKT-') && Array.isArray(booking.tickets)) {
    matchedTicket = booking.tickets.find((t) => t.ticketId === rawInput) || null;
  }

  if (signature) {
    const validSig = matchedTicket
      ? verifyAttendeeTicketSignature(matchedTicket.ticketId, booking.id, booking.booker_phone, signature) ||
        verifyTicketSignature(booking.id, booking.booker_phone, booking.total_amount, signature)
      : verifyTicketSignature(booking.id, booking.booker_phone, booking.total_amount, signature);
    if (!validSig) {
      return res.status(403).json({ valid: false, error: 'Invalid cryptographic ticket signature! Possible forgery.' });
    }
  }

  let checkedIn = matchedTicket ? Boolean(matchedTicket.checkedIn) : Boolean(booking.checked_in);
  let checkedInAt = matchedTicket ? matchedTicket.checkedInAt : booking.checked_in_at;

  if (markCheckedIn) {
    if (checkedIn) {
      return res.status(409).json({
        valid: false,
        alreadyCheckedIn: true,
        checkedInAt,
        attendeeName: matchedTicket ? matchedTicket.attendeeName : booking.booker_name,
        status: booking.status,
        error: `Already checked in at ${new Date(checkedInAt).toLocaleString()}.`,
      });
    }
    const now = new Date().toISOString();
    if (matchedTicket && Array.isArray(booking.tickets)) {
      const updatedTickets = booking.tickets.map((t) =>
        t.ticketId === matchedTicket.ticketId ? { ...t, checkedIn: true, checkedInAt: now } : t
      );
      const allCheckedIn = updatedTickets.every((t) => t.checkedIn);
      await updateBooking(booking.id, {
        tickets: updatedTickets,
        checked_in: allCheckedIn ? 1 : booking.checked_in,
        checked_in_at: allCheckedIn ? now : booking.checked_in_at,
      });
    } else {
      await updateBooking(booking.id, { checked_in: 1, checked_in_at: now });
    }
    await logAudit({
      bookingId: booking.id,
      action: 'GATE_CHECKED_IN',
      actor: req.adminUser,
      details: matchedTicket ? `Ticket: ${matchedTicket.ticketId} (${matchedTicket.attendeeName})` : 'Full booking check-in',
      ipAddress: getClientIp(req),
    });
    checkedIn = true;
    checkedInAt = now;
  }

  res.json({
    valid: true,
    bookingId: booking.id,
    ticketId: matchedTicket ? matchedTicket.ticketId : booking.id,
    attendeeName: matchedTicket ? matchedTicket.attendeeName : booking.booker_name,
    bookerName: booking.booker_name,
    bookerPhone: booking.booker_phone,
    totalGuests: matchedTicket ? 1 : booking.total_guests,
    ticketStatus: booking.status,
    items: JSON.parse(booking.items_json),
    checkedIn,
    checkedInAt,
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🎉 Malgudi Events NY2027 Server running at http://localhost:${PORT}`);
  });
}

module.exports = app;

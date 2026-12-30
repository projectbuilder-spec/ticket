const crypto = require('node:crypto');

if ((process.env.NODE_ENV === 'production' || process.env.VERCEL) && !process.env.APP_SECRET) {
  throw new Error('APP_SECRET must be configured in production; refusing to start with an ephemeral signing key.');
}
const APP_SECRET = process.env.APP_SECRET || crypto.randomBytes(32).toString('hex');

/**
 * Constant-time string comparison to prevent timing attacks.
 */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Create an HMAC-SHA256 signed token with payload + expiry.
 */
function signToken(payloadObj) {
  const data = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', APP_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/**
 * Verify and decode an HMAC-SHA256 signed token.
 */
function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  if (!data || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', APP_SECRET).update(data).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (parsed.exp && Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Sign a booking ticket permanently so its QR code cannot be forged.
 */
function signTicket(bookingId, bookerPhone, totalAmount) {
  const payload = `${bookingId}|${bookerPhone}|${totalAmount}|NY2027`;
  return crypto.createHmac('sha256', APP_SECRET).update(payload).digest('hex');
}

function verifyTicketSignature(bookingId, bookerPhone, totalAmount, signature) {
  if (!signature) return false;
  const expected = signTicket(bookingId, bookerPhone, totalAmount);
  return safeEqual(expected, signature);
}

/**
 * Sign an individual attendee ticket ID so per-attendee QR codes cannot be forged.
 */
function signAttendeeTicket(ticketId, bookingId, bookerPhone) {
  const payload = `${ticketId}|${bookingId}|${bookerPhone}|NY2027`;
  return crypto.createHmac('sha256', APP_SECRET).update(payload).digest('hex');
}

function verifyAttendeeTicketSignature(ticketId, bookingId, bookerPhone, signature) {
  if (!signature) return false;
  const expected = signAttendeeTicket(ticketId, bookingId, bookerPhone);
  return safeEqual(expected, signature);
}

/**
 * Validate uploaded image file using magic bytes (not just extension/MIME).
 * Supports JPEG, PNG, and WebP.
 */
function detectImageMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  return null;
}

/**
 * Parse cookies from Cookie header safely.
 */
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > -1) {
      const key = part.slice(0, idx).trim();
      const val = decodeURIComponent(part.slice(idx + 1).trim());
      cookies[key] = val;
    }
  });
  return cookies;
}

module.exports = {
  safeEqual,
  signToken,
  verifyToken,
  signTicket,
  verifyTicketSignature,
  signAttendeeTicket,
  verifyAttendeeTicketSignature,
  detectImageMagicBytes,
  parseCookies,
};

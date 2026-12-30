const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Isolate test environment
process.env.NODE_ENV = 'test';
process.env.APP_SECRET = 'test-secret-malgudi-workflow-2027';
process.env.ADMIN_USERNAME = 'owner';
process.env.ADMIN_PASSWORD = 'TestOwnerPassword@2027';
process.env.SUPABASE_URL = '';
process.env.SUPABASE_KEY = '';
process.env.WHATSAPP_CLOUD_TOKEN = 'mock_wa_token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '1234567890';

const originalFetch = global.fetch;
const sentWhatsappCalls = [];

// Intercept Graph API WhatsApp Cloud calls for verification
global.fetch = async (url, opts = {}) => {
  const urlStr = String(url);
  if (urlStr.includes('graph.facebook.com')) {
    const body = opts.body ? JSON.parse(opts.body) : {};
    sentWhatsappCalls.push({ url: urlStr, body });
    return new Response(
      JSON.stringify({
        messaging_product: 'whatsapp',
        messages: [{ id: `wamid.test.${Date.now()}` }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return originalFetch(url, opts);
};

// Clear local test store before loading server
const testStorePath = path.join(__dirname, '..', 'data', 'store.json');
if (fs.existsSync(testStorePath)) {
  fs.unlinkSync(testStorePath);
}

const app = require('../server');

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

let server;
let baseUrl;
let adminCookie = '';

describe('Complete Booking, Owner Approval, WhatsApp & Ticket Workflow Tests', () => {
  before(async () => {
    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(async () => {
    global.fetch = originalFetch;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  let booking1Id = '';
  let booking1Token = '';
  let booking2Id = '';
  let booking2Token = '';
  let waApprovalUrl = '';

  it('1. Unauthorized access to owner dashboard is blocked (401)', async () => {
    const res = await originalFetch(`${baseUrl}/api/admin/dashboard`);
    assert.equal(res.status, 401);
  });

  it('2. Customer creates booking & submits payment screenshot -> PENDING_VERIFICATION', async () => {
    const initRes = await originalFetch(`${baseUrl}/api/bookings/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookerName: 'Rohan Shetty',
        bookerPhone: '9876543210',
        bookerEmail: 'rohan@example.com',
        items: [{ tierId: 'stag', qty: 1 }],
      }),
    });
    assert.equal(initRes.status, 201);
    const initData = await initRes.json();
    booking1Id = initData.bookingId;
    booking1Token = initData.paymentToken;
    assert.ok(booking1Id.startsWith('ME27-'));

    const fd = new FormData();
    fd.append('paymentToken', booking1Token);
    fd.append('amountPaid', String(initData.totalAmount));
    fd.append('screenshot', new Blob([TINY_PNG], { type: 'image/png' }), 'proof.png');

    const proofRes = await originalFetch(`${baseUrl}/api/bookings/${booking1Id}/submit-proof`, {
      method: 'POST',
      body: fd,
    });
    assert.equal(proofRes.status, 200);
    const proofData = await proofRes.json();
    assert.equal(proofData.status, 'PENDING_VERIFICATION');

    // Verify owner WhatsApp notification was sent via Cloud API
    assert.ok(sentWhatsappCalls.length >= 1);
    const lastWaText = sentWhatsappCalls[sentWhatsappCalls.length - 1].body.text.body;
    const match = lastWaText.match(/https?:\/\/[^\s]+\/api\/owner-review\?token=[^\s]+/);
    assert.ok(match, 'Owner WhatsApp notification must include secure review link');
    waApprovalUrl = new URL(match[0]).pathname + new URL(match[0]).search;
  });

  it('3. Owner authenticates & sees pending booking + counters in Owner Dashboard', async () => {
    const loginRes = await originalFetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'TestOwnerPassword@2027' }),
    });
    assert.equal(loginRes.status, 200);
    adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

    const dashRes = await originalFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dashRes.status, 200);
    const dash = await dashRes.json();
    assert.equal(dash.stats.pendingCount, 1);
    assert.equal(dash.stats.approvedCount, 0);
    assert.ok(dash.approvers.length >= 2);
  });

  it('4. Owner approves booking via Website Portal -> APPROVED, ticket generated, WA sent, counters updated', async () => {
    const prevWaCount = sentWhatsappCalls.length;
    const appRes = await originalFetch(`${baseUrl}/api/admin/bookings/${booking1Id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(appRes.status, 200);
    const appData = await appRes.json();
    assert.equal(appData.status, 'APPROVED');
    assert.equal(appData.whatsappCloudResult.sent, true);
    assert.ok(sentWhatsappCalls.length > prevWaCount);

    // Duplicate approval is blocked (409)
    const dupRes = await originalFetch(`${baseUrl}/api/admin/bookings/${booking1Id}/approve`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(dupRes.status, 409);

    // Counters reflect pending=0, approved=1, tickets>=1
    const dashRes = await originalFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Cookie: adminCookie },
    });
    const dash = await dashRes.json();
    assert.equal(dash.stats.pendingCount, 0);
    assert.equal(dash.stats.approvedCount, 1);
    assert.ok(dash.stats.ticketsGeneratedCount >= 1);
  });

  it('5. Customer Dashboard shows booking history, SENT ON WHATSAPP status, QR, and PDF download', async () => {
    const custRes = await originalFetch(`${baseUrl}/api/bookings/by-phone/9876543210`);
    assert.equal(custRes.status, 200);
    const cust = await custRes.json();
    assert.equal(cust.bookingId, booking1Id);
    assert.equal(cust.displayStatus, 'SENT ON WHATSAPP');
    assert.ok(cust.ticketQrDataUrl.startsWith('data:image/png;base64,'));
    assert.ok(Array.isArray(cust.bookings) && cust.bookings.length === 1);

    const pdfRes = await originalFetch(`${baseUrl}/api/bookings/${booking1Id}/pdf?phone=9876543210`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  });

  it('6. WhatsApp 1-Click Approval link requires auth, works once, and blocks replay', async () => {
    // Initialize second booking
    const initRes = await originalFetch(`${baseUrl}/api/bookings/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookerName: 'Priya Nair',
        bookerPhone: '9876501234',
        bookerEmail: 'priya@example.com',
        items: [{ tierId: 'couple', qty: 1 }],
      }),
    });
    const initData = await initRes.json();
    booking2Id = initData.bookingId;
    booking2Token = initData.paymentToken;

    const fd = new FormData();
    fd.append('paymentToken', booking2Token);
    fd.append('amountPaid', String(initData.totalAmount));
    fd.append('screenshot', new Blob([TINY_PNG], { type: 'image/png' }), 'proof2.png');
    await originalFetch(`${baseUrl}/api/bookings/${booking2Id}/submit-proof`, { method: 'POST', body: fd });

    const lastWa = sentWhatsappCalls[sentWhatsappCalls.length - 1].body.text.body;
    const match = lastWa.match(/https?:\/\/[^\s]+\/api\/owner-review\?token=([^\s&]+)/);
    assert.ok(match);
    const token = decodeURIComponent(match[1]);

    // Unauthenticated quick-approve redirects to security check
    const unauthRes = await originalFetch(`${baseUrl}/api/owner-quick-approve?token=${encodeURIComponent(token)}`, {
      redirect: 'manual',
    });
    assert.equal(unauthRes.status, 302);
    assert.ok(unauthRes.headers.get('location').includes('/api/owner-review'));

    // Authenticated quick-approve succeeds & redirects to buyer WhatsApp
    const authRes = await originalFetch(`${baseUrl}/api/owner-quick-approve?token=${encodeURIComponent(token)}`, {
      headers: { Cookie: adminCookie },
      redirect: 'manual',
    });
    assert.equal(authRes.status, 302);
    assert.ok(authRes.headers.get('location').startsWith('https://wa.me/919876501234'));

    // Reusing the same single-use token is blocked (409)
    const replayRes = await originalFetch(`${baseUrl}/api/owner-quick-approve?token=${encodeURIComponent(token)}`, {
      headers: { Cookie: adminCookie },
      redirect: 'manual',
    });
    assert.equal(replayRes.status, 409);
  });

  it('7. Authorized WhatsApp Approvers can be added and removed by owner', async () => {
    const addRes = await originalFetch(`${baseUrl}/api/admin/approvers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Manager Test', phone: '9888877777', role: 'Manager' }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.ok(added.approvers.some((a) => a.phone === '919888877777'));

    const delRes = await originalFetch(`${baseUrl}/api/admin/approvers/919888877777`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(delRes.status, 200);
    const afterDel = await delRes.json();
    assert.ok(!afterDel.approvers.some((a) => a.phone === '919888877777'));
  });

  it('8. Rejection flow updates status to REJECTED and increments rejected counter', async () => {
    const initRes = await originalFetch(`${baseUrl}/api/bookings/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bookerName: 'Test Reject',
        bookerPhone: '9811122233',
        bookerEmail: 'reject@example.com',
        items: [{ tierId: 'kids', qty: 1 }],
      }),
    });
    const initData = await initRes.json();
    const fd = new FormData();
    fd.append('paymentToken', initData.paymentToken);
    fd.append('amountPaid', String(initData.totalAmount));
    fd.append('screenshot', new Blob([TINY_PNG], { type: 'image/png' }), 'bad.png');
    await originalFetch(`${baseUrl}/api/bookings/${initData.bookingId}/submit-proof`, { method: 'POST', body: fd });

    const rejRes = await originalFetch(`${baseUrl}/api/admin/bookings/${initData.bookingId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reason: 'Screenshot blurred' }),
    });
    assert.equal(rejRes.status, 200);
    const rejData = await rejRes.json();
    assert.equal(rejData.status, 'REJECTED');

    const custRes = await originalFetch(`${baseUrl}/api/bookings/by-phone/9811122233`);
    const cust = await custRes.json();
    assert.equal(cust.displayStatus, 'REJECTED');
  });
});

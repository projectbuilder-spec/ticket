(() => {
  const RAZORPAY_PAYMENT_LINK = 'https://rzp.io/rzp/ZdVZ5pd1';

  // Subtle golden New Year 2027 sparkle animation
  const canvas = document.getElementById('sparkles-canvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    let w = (canvas.width = window.innerWidth);
    let h = (canvas.height = window.innerHeight);
    window.addEventListener('resize', () => {
      w = canvas.width = window.innerWidth;
      h = canvas.height = window.innerHeight;
    });
    const particles = Array.from({ length: 48 }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: Math.random() * 2 + 0.8,
      vy: Math.random() * 0.45 + 0.15,
      vx: (Math.random() - 0.5) * 0.25,
      alpha: Math.random() * 0.65 + 0.2,
    }));
    function draw() {
      ctx.clearRect(0, 0, w, h);
      for (const p of particles) {
        p.y -= p.vy;
        p.x += p.vx;
        if (p.y < -10) {
          p.y = h + 10;
          p.x = Math.random() * w;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(245, 197, 66, ${p.alpha})`;
        ctx.fill();
      }
      requestAnimationFrame(draw);
    }
    draw();
  }

  // Countdown to Jan 1, 2027 00:00:00 IST
  const targetTime = new Date('2027-01-01T00:00:00+05:30').getTime();
  function updateCountdown() {
    const diff = Math.max(0, targetTime - Date.now());
    const d = Math.floor(diff / (1000 * 60 * 60 * 24));
    const h = Math.floor((diff / (1000 * 60 * 60)) % 24);
    const m = Math.floor((diff / (1000 * 60)) % 60);
    const s = Math.floor((diff / 1000) % 60);
    const el = (id) => document.getElementById(id);
    if (el('cd-days')) {
      el('cd-days').textContent = String(d).padStart(2, '0');
      el('cd-hours').textContent = String(h).padStart(2, '0');
      el('cd-mins').textContent = String(m).padStart(2, '0');
      el('cd-secs').textContent = String(s).padStart(2, '0');
    }
  }
  updateCountdown();
  setInterval(updateCountdown, 1000);

  // State
  let tiers = [];
  let eventTitle = 'Malgudi Events — New Year Celebration 2027';
  const quantities = {};
  let appliedCoupon = null;
  let currentPaymentSession = null;
  let checkoutTimerInterval = null;
  const CART_KEY = 'malgudi_booking_cart_v1';

  function saveCart() {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify({
        quantities,
        bookerName: document.getElementById('bookerName')?.value || '',
        bookerPhone: document.getElementById('bookerPhone')?.value || '',
        bookerEmail: document.getElementById('bookerEmail')?.value || '',
        guestNames: document.getElementById('guestNames')?.value || '',
      }));
    } catch {}
  }

  const globalAlert = document.getElementById('global-alert');
  function showAlert(msg, isError = true) {
    globalAlert.textContent = msg;
    globalAlert.className = `alert ${isError ? 'alert-error' : 'alert-success'}`;
    globalAlert.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function clearAlert() {
    globalAlert.classList.add('hidden');
  }

  const DEFAULT_TIERS = [
    { id: 'stag', name: 'Stag Entry', subtitle: 'Single Person Entry • Food & DJ Access', price: 1499, guestsPerUnit: 1, badge: 'POPULAR', remaining: 300 },
    { id: 'couple', name: 'Couple Pass', subtitle: 'Entry For Two • Games, Live Show & Dinner', price: 2499, guestsPerUnit: 2, badge: 'BEST VALUE', remaining: 200 },
    { id: 'vip_couple', name: 'VIP Couple Pass', subtitle: 'Priority Zone For Two • Premium Hospitality', price: 3499, guestsPerUnit: 2, badge: 'VIP', remaining: 100 },
    { id: 'kids', name: 'Kids Entry', subtitle: 'Children Entry • Games & Entertainment', price: 599, guestsPerUnit: 1, badge: 'KIDS', remaining: 150 },
    { id: 'group5', name: 'Group of 5 Pass', subtitle: 'Squad Entry For Five • Celebration Bundle', price: 6499, guestsPerUnit: 5, badge: 'SQUAD', remaining: 80 },
    { id: 'test_1rs', name: 'Payment Test Pass (₹1)', subtitle: 'Live ₹1 Razorpay Link Test Pass', price: 1, guestsPerUnit: 1, badge: 'TEST ₹1', remaining: 100 },
  ];

  async function loadTiers() {
    try {
      const res = await fetch('/api/event-info');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      tiers = data.tiers && data.tiers.length ? data.tiers : DEFAULT_TIERS;
      if (data.eventName) {
        eventTitle = data.eventName;
        document.getElementById('hero-title').textContent = data.eventName;
      }
      if (data.venue) {
        document.getElementById('hero-venue').textContent = data.venue;
        document.getElementById('meta-venue').textContent = data.venue;
      }
      if (data.dateLabel) document.getElementById('meta-date').textContent = data.dateLabel;
    } catch (err) {
      console.warn('Using fallback tiers:', err);
      tiers = DEFAULT_TIERS;
    }
    for (const t of tiers) quantities[t.id] = 0;
    try {
      const savedCart = JSON.parse(localStorage.getItem(CART_KEY) || 'null');
      if (savedCart?.quantities) {
        for (const tier of tiers) {
          const qty = Number(savedCart.quantities[tier.id] || 0);
          quantities[tier.id] = Number.isInteger(qty) ? Math.max(0, Math.min(20, qty)) : 0;
        }
        for (const [id, value] of [['bookerName', savedCart.bookerName], ['bookerPhone', savedCart.bookerPhone], ['bookerEmail', savedCart.bookerEmail], ['guestNames', savedCart.guestNames]]) {
          const field = document.getElementById(id);
          if (field && typeof value === 'string') field.value = value;
        }
      }
    } catch {}
    renderTiers();
    renderSummary();
  }

  function renderTiers() {
    const container = document.getElementById('tier-list');
    container.innerHTML = '';
    for (const tier of tiers) {
      const qty = quantities[tier.id] || 0;
      const soldOut = tier.remaining !== undefined && tier.remaining <= 0;
      const card = document.createElement('div');
      card.className = `tier-card ${qty > 0 ? 'selected' : ''}`;
      card.innerHTML = `
        <div>
          <span class="tier-badge">${tier.badge}</span>
          <div class="tier-name">${tier.name}</div>
          <div class="tier-sub">${tier.subtitle}${tier.remaining !== undefined ? ` • ${soldOut ? 'Sold Out' : `${tier.remaining} left`}` : ''}</div>
        </div>
        <div class="tier-right">
          <div class="tier-price">₹${Number(tier.price).toLocaleString('en-IN')}</div>
          <div class="qty-control">
            <button type="button" class="qty-btn" data-action="dec" data-id="${tier.id}" ${soldOut ? 'disabled' : ''}>−</button>
            <span class="qty-val">${qty}</span>
            <button type="button" class="qty-btn" data-action="inc" data-id="${tier.id}" ${soldOut ? 'disabled' : ''}>+</button>
          </div>
        </div>
      `;
      container.appendChild(card);
    }

    container.querySelectorAll('.qty-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        const tier = tiers.find((t) => t.id === id);
        const maxQty = tier && tier.remaining !== undefined ? Math.min(20, tier.remaining) : 20;
        if (action === 'inc' && quantities[id] < maxQty) quantities[id]++;
        if (action === 'dec' && quantities[id] > 0) quantities[id]--;
        renderTiers();
        renderSummary();
        saveCart();
      });
    });
  }

  function renderSummary() {
    const summaryEl = document.getElementById('order-summary');
    const btn = document.getElementById('init-pay-btn');
    let total = 0;
    let totalGuests = 0;
    const lines = [];

    for (const tier of tiers) {
      const qty = quantities[tier.id] || 0;
      if (qty > 0) {
        const sub = tier.price * qty;
        total += sub;
        totalGuests += tier.guestsPerUnit * qty;
        lines.push(`
          <div class="summary-line">
            <span>${tier.name} × ${qty}</span>
            <span>₹${sub.toLocaleString('en-IN')}</span>
          </div>
        `);
      }
    }

    if (lines.length === 0) {
      summaryEl.innerHTML = `
        <div class="summary-line"><span style="color:var(--text-muted);">No passes selected yet</span><span>₹0</span></div>
        <div class="summary-total"><span>Total Payable</span><span>₹0</span></div>
      `;
      btn.disabled = true;
      btn.textContent = 'Continue to Payment (₹0) →';
    } else {
      const discount = appliedCoupon ? Math.round((total * appliedCoupon.discountPercent) / 100) : 0;
      const finalTotal = Math.max(1, total - discount);
      summaryEl.innerHTML = `
        ${lines.join('')}
        <div class="summary-line"><span style="color:var(--text-muted);">Total Guests Admitted</span><span>${totalGuests} Guest${totalGuests > 1 ? 's' : ''}</span></div>
        ${appliedCoupon ? `<div class="summary-line" style="color:#86efac;"><span>Coupon ${appliedCoupon.code} (${appliedCoupon.discountPercent}% OFF)</span><span>−₹${discount.toLocaleString('en-IN')}</span></div>` : ''}
        <div class="summary-total"><span>Total Payable</span><span>₹${finalTotal.toLocaleString('en-IN')}</span></div>
      `;
      btn.disabled = false;
      btn.textContent = `Continue to Payment (₹${finalTotal.toLocaleString('en-IN')}) →`;
    }
  }

  document.getElementById('apply-coupon-btn').addEventListener('click', async () => {
    const code = document.getElementById('couponInput').value.trim().toUpperCase();
    const fb = document.getElementById('coupon-feedback');
    if (!code) {
      appliedCoupon = null;
      fb.textContent = '';
      renderSummary();
      return;
    }
    try {
      const res = await fetch('/api/coupons/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Invalid coupon');
      appliedCoupon = { code: data.code, discountPercent: data.discountPercent };
      fb.style.color = '#86efac';
      fb.textContent = `✓ Coupon ${data.code} applied (${data.discountPercent}% off)!`;
      renderSummary();
    } catch (err) {
      appliedCoupon = null;
      fb.style.color = '#fca5a5';
      fb.textContent = err.message;
      renderSummary();
    }
  });

  // Keep active payment session in localStorage so switching apps on mobile never closes or fails the page
  const ACTIVE_SESSION_KEY = 'malgudi_active_payment_session_v1';

  function showInlinePaymentSession(data) {
    const expiresAt = new Date(data.expiresAt || Date.now() + 10 * 60 * 1000).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      try { localStorage.removeItem(ACTIVE_SESSION_KEY); } catch {}
      currentPaymentSession = null;
      document.getElementById('inline-upi-box').classList.add('hidden');
      document.getElementById('booking-form').classList.remove('hidden');
      showAlert('Your 10-minute checkout session expired. Your cart is saved—review it and start checkout again.');
      return;
    }
    data.expiresAt = new Date(expiresAt).toISOString();
    currentPaymentSession = data;
    try {
      localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(data));
    } catch {}

    if (checkoutTimerInterval) clearInterval(checkoutTimerInterval);
    let timer = document.getElementById('checkout-expiry-timer');
    if (!timer) {
      timer = document.createElement('div');
      timer.id = 'checkout-expiry-timer';
      timer.setAttribute('role', 'timer');
      timer.style.cssText = 'margin:10px 0;padding:10px 12px;border-radius:10px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;font-weight:800;text-align:center;';
      document.getElementById('inline-upi-box').prepend(timer);
    }
    const updateTimer = () => {
      const remaining = Math.max(0, expiresAt - Date.now());
      timer.textContent = remaining > 0
        ? `Complete payment within ${String(Math.floor(remaining / 60000)).padStart(2, '0')}:${String(Math.floor((remaining % 60000) / 1000)).padStart(2, '0')}`
        : 'Checkout expired';
      if (remaining <= 0) {
        clearInterval(checkoutTimerInterval);
        checkoutTimerInterval = null;
        currentPaymentSession = null;
        try { localStorage.removeItem(ACTIVE_SESSION_KEY); } catch {}
        document.getElementById('inline-upi-box').classList.add('hidden');
        document.getElementById('booking-form').classList.remove('hidden');
        document.getElementById('proof-form').reset();
        showAlert('Your 10-minute checkout session expired. Your cart is saved—start checkout again for a fresh payment session.');
      }
    };
    updateTimer();
    checkoutTimerInterval = setInterval(updateTimer, 1000);

    const amountFormatted = `₹${Number(data.totalAmount).toLocaleString('en-IN')}`;
    document.getElementById('pay-booking-id').textContent = data.bookingId;
    document.getElementById('pay-amount-display').textContent = amountFormatted;
    document.getElementById('confirm-paid-amt').textContent = Number(data.totalAmount).toLocaleString('en-IN');
    if (data.upi) {
      if (data.upi.upiId) document.getElementById('upi-id-text').textContent = data.upi.upiId;
      const qrImg = document.getElementById('upi-qr-img');
      if (qrImg) qrImg.src = data.upi.openAmountQrDataUrl || data.upi.qrDataUrl || '';
    }

    document.getElementById('copy-upi-btn').textContent = '📋 Copy UPI ID';
    document.getElementById('payment-done-checkbox').checked = false;
    document.getElementById('submit-proof-btn').disabled = true;

    document.getElementById('booking-form').classList.add('hidden');
    document.getElementById('inline-upi-box').classList.remove('hidden');
  }

  // Restore active session if mobile browser suspended/reloaded while user was paying
  try {
    const savedSession = localStorage.getItem(ACTIVE_SESSION_KEY);
    if (savedSession) {
      const parsed = JSON.parse(savedSession);
      if (parsed && parsed.bookingId && parsed.paymentToken) {
        showInlinePaymentSession(parsed);
      }
    }
  } catch {}

  // Checkout Submit -> Initialize booking inline (QR + Copy UPI ID + Save QR only, stays open)
  document.getElementById('booking-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();

    const items = tiers
      .filter((t) => quantities[t.id] > 0)
      .map((t) => ({ tierId: t.id, qty: quantities[t.id] }));

    if (items.length === 0) {
      return showAlert('Please select at least one ticket pass.');
    }

    const btn = document.getElementById('init-pay-btn');
    btn.disabled = true;
    btn.textContent = 'Preparing Checkout...';

    try {
      const payload = {
        bookerName: document.getElementById('bookerName').value.trim(),
        bookerPhone: document.getElementById('bookerPhone').value.trim(),
        bookerEmail: document.getElementById('bookerEmail').value.trim(),
        guestNames: document.getElementById('guestNames').value.trim(),
        couponCode: appliedCoupon ? appliedCoupon.code : '',
        items,
      };

      const res = await fetch('/api/bookings/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not initialize booking.');
      }

      showInlinePaymentSession({
        ...data,
        bookerName: payload.bookerName,
        bookerEmail: payload.bookerEmail,
        bookerPhone: payload.bookerPhone,
      });
      saveCart();
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      renderSummary();
    }
  });

  function downloadQrImage() {
    if (!currentPaymentSession) return;
    const img = document.getElementById('upi-qr-img');
    if (img && img.src) {
      const a = document.createElement('a');
      a.href = img.src;
      a.download = `malgudi-upi-qr-${currentPaymentSession.bookingId}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }

  // Save QR
  document.getElementById('save-qr-only-btn').addEventListener('click', (e) => {
    downloadQrImage();
    const btn = e.currentTarget;
    btn.textContent = '✅ QR Saved!';
    setTimeout(() => { btn.textContent = '⬇ Save QR'; }, 1800);
  });

  // Copy UPI ID
  document.getElementById('copy-upi-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const upiId = document.getElementById('upi-id-text').textContent.trim();
    try {
      await navigator.clipboard.writeText(upiId);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = upiId;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    btn.textContent = '✅ UPI ID Copied!';
  });

  // Enable Submit button when Payment Done checkbox is ticked and screenshot is attached
  function syncSubmitButtonState() {
    const checked = document.getElementById('payment-done-checkbox').checked;
    const hasFile = Boolean(document.getElementById('screenshotInput').files?.length);
    document.getElementById('submit-proof-btn').disabled = !(checked && hasFile);
  }
  document.getElementById('payment-done-checkbox').addEventListener('change', syncSubmitButtonState);

  // Screenshot preview
  document.getElementById('screenshotInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    const wrap = document.getElementById('ss-preview-wrap');
    const preview = document.getElementById('ss-preview');
    if (file) {
      preview.src = URL.createObjectURL(file);
      wrap.classList.remove('hidden');
    } else {
      wrap.classList.add('hidden');
    }
    syncSubmitButtonState();
  });

  // Step 3: Submit Screenshot ONLY & Send to Owner on WhatsApp -> PENDING_VERIFICATION
  document.getElementById('proof-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    if (!currentPaymentSession) return;

    const fileInput = document.getElementById('screenshotInput');
    if (!fileInput.files || !fileInput.files[0]) {
      return showAlert('Please attach your UPI payment screenshot before submitting to the owner.');
    }

    const btn = document.getElementById('submit-proof-btn');
    btn.disabled = true;
    btn.textContent = 'Uploading Screenshot & Opening WhatsApp...';

    try {
      const fd = new FormData();
      fd.append('paymentToken', currentPaymentSession.paymentToken);
      fd.append('amountPaid', String(currentPaymentSession.totalAmount));
      fd.append('screenshot', fileInput.files[0]);

      const res = await fetch(`/api/bookings/${encodeURIComponent(currentPaymentSession.bookingId)}/submit-proof`, {
        method: 'POST',
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not submit payment screenshot.');
      }

      try { localStorage.removeItem(ACTIVE_SESSION_KEY); } catch {}
      document.getElementById('proof-form').classList.add('hidden');
      const pendingBox = document.getElementById('pending-box');
      pendingBox.classList.remove('hidden');
      document.getElementById('track-ticket-btn').href = data.ticketUrl || `/ticket.html?id=${encodeURIComponent(currentPaymentSession.bookingId)}&phone=${encodeURIComponent(currentPaymentSession.bookerPhone)}`;
      document.getElementById('open-owner-wa-btn').href = data.ownerWhatsappUrl || '#';
      const owner2Btn = document.getElementById('open-owner2-wa-btn');
      if (owner2Btn) owner2Btn.href = data.owner2WhatsappUrl || '#';

      if (data.ownerWhatsappUrl) {
        window.open(data.ownerWhatsappUrl, '_blank', 'noopener,noreferrer');
      }

      showAlert('Screenshot submitted! Send the WhatsApp message to the owner for 1-click approval.', false);
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      btn.textContent = '📲 Submit to Owner on WhatsApp →';
    }
  });

  ['bookerName', 'bookerPhone', 'bookerEmail', 'guestNames'].forEach((id) => {
    const field = document.getElementById(id);
    if (field) field.addEventListener('input', saveCart);
  });

  loadTiers();
})();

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

  // 10-minute background payment countdown timer -> resets checkout if expired
  let paymentTimerInterval = null;
  let upiCopied = false;

  function stopPaymentTimer() {
    if (paymentTimerInterval) {
      clearInterval(paymentTimerInterval);
      paymentTimerInterval = null;
    }
  }
  function startPaymentTimer(expiresAtIso) {
    stopPaymentTimer();
    const expiryMs = expiresAtIso ? new Date(expiresAtIso).getTime() : Date.now() + 10 * 60 * 1000;
    const tick = () => {
      const remainingMs = Math.max(0, expiryMs - Date.now());
      const mins = Math.floor(remainingMs / 60000);
      const secs = Math.floor((remainingMs % 60000) / 1000);
      const label = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      const p1 = document.getElementById('pay-timer-pill');
      if (p1) p1.textContent = `⏱️ ${label} left`;

      if (remainingMs <= 0) {
        stopPaymentTimer();
        currentPaymentSession = null;
        upiCopied = false;
        document.getElementById('inline-upi-box').classList.add('hidden');
        document.getElementById('booking-form').classList.remove('hidden');
        const payBtn = document.getElementById('init-pay-btn');
        if (payBtn) payBtn.disabled = false;
        renderSummary();
        showAlert('⏱️ 10-minute payment window expired! Please re-check your passes and try again.');
      }
    };
    tick();
    paymentTimerInterval = setInterval(tick, 1000);
  }

  // Checkout Submit -> Initialize booking inline (No QR, No separate payment page)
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

      currentPaymentSession = {
        ...data,
        bookerName: payload.bookerName,
        bookerEmail: payload.bookerEmail,
        bookerPhone: payload.bookerPhone,
      };
      upiCopied = false;

      const amountFormatted = `₹${data.totalAmount.toLocaleString('en-IN')}`;
      document.getElementById('pay-booking-id').textContent = data.bookingId;
      document.getElementById('pay-amount-display').textContent = amountFormatted;
      document.getElementById('confirm-paid-amt').textContent = data.totalAmount.toLocaleString('en-IN');
      if (data.upi) {
        if (data.upi.upiId) document.getElementById('upi-id-text').textContent = data.upi.upiId;
        const qrImg = document.getElementById('upi-qr-img');
        if (qrImg) qrImg.src = data.upi.openAmountQrDataUrl || data.upi.qrDataUrl || '';
      }

      document.getElementById('copy-upi-btn').textContent = '📋 Copy UPI ID';
      document.getElementById('copy-qr-btn').textContent = '📋 Copy QR';
      document.getElementById('upi-app-msg').classList.add('hidden');
      document.getElementById('payment-done-checkbox').checked = false;
      document.getElementById('submit-proof-btn').disabled = true;

      document.getElementById('booking-form').classList.add('hidden');
      document.getElementById('inline-upi-box').classList.remove('hidden');
      startPaymentTimer(data.expiresAt);
    } catch (err) {
      showAlert(err.message);
      btn.disabled = false;
      renderSummary();
    }
  });

  // Copy QR to clipboard
  document.getElementById('copy-qr-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const img = document.getElementById('upi-qr-img');
    if (!img || !img.src) return;
    try {
      const res = await fetch(img.src);
      const blob = await res.blob();
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      btn.textContent = '✅ QR Copied!';
    } catch {
      const a = document.createElement('a');
      a.href = img.src;
      a.download = `malgudi-upi-qr-${currentPaymentSession ? currentPaymentSession.bookingId : 'pass'}.png`;
      a.click();
      btn.textContent = '✅ QR Saved!';
    }
    setTimeout(() => { btn.textContent = '📋 Copy QR'; }, 2000);
  });

  // Copy UPI ID
  document.getElementById('copy-upi-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const upiId = document.getElementById('upi-id-text').textContent.trim();
    const msgEl = document.getElementById('upi-app-msg');
    msgEl.classList.add('hidden');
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
    upiCopied = true;
    btn.textContent = '✅ UPI ID Copied!';
  });

  // Save QR -> Download QR PNG & synchronously open UPI app front page (keeps mobile user-gesture)
  document.getElementById('save-qr-btn').addEventListener('click', () => {
    const msgEl = document.getElementById('upi-app-msg');
    msgEl.classList.add('hidden');

    const img = document.getElementById('upi-qr-img');
    if (img && img.src) {
      const a = document.createElement('a');
      a.href = img.src;
      a.download = `malgudi-upi-qr-${currentPaymentSession ? currentPaymentSession.bookingId : 'pass'}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }

    // Synchronous redirect inside click gesture so mobile browsers do not block opening the app
    const isAndroid = /Android/i.test(navigator.userAgent);
    if (isAndroid) {
      window.location.href = 'intent://#Intent;scheme=upi;action=android.intent.action.VIEW;S.browser_fallback_url=' + encodeURIComponent(window.location.href) + ';end';
    } else {
      window.location.href = 'phonepe://';
    }

    setTimeout(() => {
      if (!document.hidden) {
        msgEl.textContent = 'QR saved! Tap PhonePe, GPay, Paytm, BHIM, or Any UPI above to open your app and scan/paste the QR.';
        msgEl.classList.remove('hidden');
      }
    }, 2000);
  });

  // Update Android intent on PhonePe / Any UPI raw links for maximum compatibility
  if (/Android/i.test(navigator.userAgent)) {
    const ppEl = document.getElementById('open-phonepe-raw');
    if (ppEl) ppEl.href = 'intent://#Intent;package=com.phonepe.app;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end';
    const gpEl = document.getElementById('open-gpay-raw');
    if (gpEl) gpEl.href = 'intent://#Intent;package=com.google.android.apps.nbu.paisa.user;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end';
    const ptEl = document.getElementById('open-paytm-raw');
    if (ptEl) ptEl.href = 'intent://#Intent;package=net.one97.paytm;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end';
    const bhEl = document.getElementById('open-bhim-raw');
    if (bhEl) bhEl.href = 'intent://#Intent;package=in.org.npci.upiapp;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;end';
  }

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

      stopPaymentTimer();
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

  loadTiers();
})();

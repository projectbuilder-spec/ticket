# Malgudi Events — New Year Celebration 2027 Ticket Booking System

Official ticket booking, manual UPI verification, owner approval, automatic PDF + QR ticket generation, and WhatsApp delivery platform.

---

## Features

- **Customer Booking & Manual UPI Checkout (`/`):**
  - Pass selection with live inventory, coupon codes (`FAMILY5`, `FAMILY10`), QR code + `Save QR` + `Copy UPI ID`, `Payment Done` confirmation, and payment screenshot upload.
  - Persistent checkout session in `localStorage` so mobile users can switch to their UPI app and return without losing state.
- **Owner Approval System (Website + WhatsApp):**
  - **Website Owner Portal (`/admin.html`):** 11 sections (`Overview`, `Pending Approval`, `Approved`, `Rejected`, `All Bookings`, `Generated Tickets`, `WhatsApp Logs`, `Approvers`, `Payment Records`, `Customers`, `Settings`) with 7 real-time counters and WebAuthn Fingerprint/Biometric + Password authentication.
  - **WhatsApp Approval:** Sends booking details + single-use, expiring, authenticated approval/rejection links (`/api/owner-review?token=...`) to all authorized approvers.
- **Automatic Ticket & PDF Generation:**
  - Issues unique HMAC-SHA256 signed Ticket IDs (`TKT-...`), scannable Gate Entry QR codes, and downloadable A5 PDF E-Tickets (`/api/bookings/:id/pdf`).
- **Customer Booking Dashboard (`/ticket.html`):**
  - Customers view their full booking history by mobile number, live status (`PENDING APPROVAL`, `APPROVED`, `REJECTED`, `TICKET GENERATED`, `SENT ON WHATSAPP`), QR code, and PDF download.
- **Real-Time Synchronization (`/api/events/stream`):**
  - Server-Sent Events (SSE) keep both the Owner Dashboard and Customer Dashboard updated automatically without manual page refresh.

---

## Installation & Local Setup

```bash
npm install
cp .env.example .env
# Edit .env with your credentials
npm start
```

### Run Automated Tests
```bash
node --test test/workflow.test.js
```

---

## Supabase Database Setup

Run [supabase-schema.sql](./supabase-schema.sql) in your Supabase SQL Editor. It creates:
- `bookings`
- `settings`
- `coupons`
- `audit_logs`
- `used_approval_tokens` (prevents duplicate/replay WhatsApp approvals)
- `whatsapp_logs` (tracks WhatsApp delivery status)

---

## WhatsApp Business Cloud API Setup (Meta)

1. Create a Meta Developer App at https://developers.facebook.com/ and add the **WhatsApp** product.
2. Under **WhatsApp → API Setup**, copy your **Phone Number ID** (`WHATSAPP_PHONE_NUMBER_ID`) and generate a permanent **System User Access Token** (`WHATSAPP_CLOUD_TOKEN`).
3. Add `WHATSAPP_CLOUD_TOKEN` and `WHATSAPP_PHONE_NUMBER_ID` to `.env` (and Vercel Environment Variables).
4. If Cloud API credentials are not configured, the system gracefully falls back to pre-filled `https://wa.me/...` dispatch links and logs every attempt in **WhatsApp Logs**.

// Vercel Serverless Function — /api/paypal-capture-order.js
// Captures a PayPal order after user approval and sends confirmation email

import admin from 'firebase-admin';
import { activateMembershipIfNeeded } from './_lib/activate-membership.js';
import { sendBookingConfirmation, sendAdminBookingNotification } from './_lib/send-confirmation-email.js';
import { confirmBooking } from './_lib/confirm-booking.js';

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = admin.firestore();

const PAYPAL_BASE = process.env.PAYPAL_MODE === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

async function getPayPalAccessToken() {
  const auth = Buffer.from(
    `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
  ).toString('base64');

  const res = await fetch(`${PAYPAL_BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });

  const data = await res.json();
  return data.access_token;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { orderId, bookingId } = req.body;
    const accessToken = await getPayPalAccessToken();

    const captureRes = await fetch(`${PAYPAL_BASE}/v2/checkout/orders/${orderId}/capture`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=representation',
      },
    });

    const capture = await captureRes.json();

    if (capture.status === 'COMPLETED') {
      // The order ID remains paymentId. Prima nota needs the distinct Capture ID.
      const completedCaptures = (capture.purchase_units ?? [])
        .flatMap((unit) => unit.payments?.captures ?? [])
        .filter((payment) => payment.status === 'COMPLETED');
      // Don't assign a booking an arbitrary ID if the response is ambiguous.
      const captureId = completedCaptures.length === 1 ? completedCaptures[0].id : null;
      const paypalCaptureId = typeof captureId === 'string' ? captureId.trim() : '';
      await confirmBooking(db, bookingId, capture.id, { paypalCaptureId });

      // Get booking data for email
      const bookingDoc = await db.collection('bookings').doc(bookingId).get();
      const booking = bookingDoc.data();

      // Send booking confirmation email
      if (booking && booking.eventId) {
        try {
          const eventDoc = await db.collection('events').doc(booking.eventId).get();
          const eventData = eventDoc.exists ? eventDoc.data() : {};
          const eventDate = eventData.date?.toDate ? eventData.date.toDate() : null;
          const months = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];
          const dateFormatted = eventDate
            ? eventDate.toLocaleString('it-IT', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' })
            : '';

          await sendBookingConfirmation({
            ...booking,
            bookingId,
            eventDate: dateFormatted,
            eventLocation: eventData.location || '',
          });

          await sendAdminBookingNotification({
            ...booking,
            bookingId,
            bookedSpots: eventData.bookedSpots || 0,
            totalSpots: eventData.totalSpots || '?',
          });
        } catch (emailErr) {
          console.error('Failed to send booking email:', emailErr);
        }
      }

      // Activate membership if needed
      await activateMembershipIfNeeded(db, bookingId);

      res.status(200).json({ success: true });
    } else {
      res.status(400).json({ error: 'Pagamento non completato', status: capture.status });
    }
  } catch (err) {
    console.error('PayPal capture error:', err);
    res.status(500).json({ error: err.message });
  }
}

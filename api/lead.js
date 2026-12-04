// Vercel serverless function — lead form proxy.
// Browser POSTs JSON to /api/lead. Function validates, drops bot submissions, then creates the
// client + request in Jobber directly (api/_jobber.js; env: JOBBER_CLIENT_ID, JOBBER_CLIENT_SECRET,
// JOBBER_REFRESH_TOKEN). LEAD_WEBHOOK_URL / LEAD_WEBHOOK_AUTH remain as an optional extra destination.

import { jobberConfigured, pushLeadToJobber } from './_jobber.js';

export const config = { runtime: 'edge' };

const ORIGIN_ALLOW = ['https://twilightzonepermanentlighting.com', 'https://www.twilightzonepermanentlighting.com'];

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '86400'
      }
    });
  }
  if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' });

  let payload;
  try { payload = await req.json(); } catch { return json(400, { ok: false, error: 'invalid_json' }); }

  // Honeypot: bots fill any field named "company". Real users never see it (CSS hides it off-screen).
  if (typeof payload.company === 'string' && payload.company.trim() !== '') {
    // Pretend to succeed so bots don't retry
    return json(200, { ok: true, queued: false });
  }

  // Required fields
  const firstName = (payload.firstName || '').toString().trim().slice(0, 80);
  const phone = (payload.phone || '').toString().trim().slice(0, 32);
  if (!firstName || !phone) return json(400, { ok: false, error: 'missing_required' });
  // Phone sanity: at least 7 digits
  if ((phone.replace(/\D/g, '').length) < 7) return json(400, { ok: false, error: 'invalid_phone' });

  // Build a clean payload to forward (whitelist fields, cap lengths)
  const out = {
    source: (payload.source || 'unknown').toString().slice(0, 32),
    firstName,
    lastName: (payload.lastName || '').toString().trim().slice(0, 80),
    email: (payload.email || '').toString().trim().slice(0, 200),
    phone,
    address: (payload.address || '').toString().trim().slice(0, 200),
    city: (payload.city || '').toString().trim().slice(0, 80),
    state: (payload.state || 'CA').toString().trim().slice(0, 16),
    zip: (payload.zip || '').toString().trim().slice(0, 16),
    name: (payload.name || '').toString().trim().slice(0, 120),
    timeline: (payload.timeline || '').toString().trim().slice(0, 60),
    budget: (payload.budget || '').toString().trim().slice(0, 60),
    scope: (payload.scope || '').toString().trim().slice(0, 60),
    stories: (payload.stories || '').toString().trim().slice(0, 40),
    service_area: (payload.service_area || '').toString().trim().slice(0, 80),
    // ad attribution — lets the CRM side (and a Conversions API step) tie the lead back to the Meta ad
    utm_source: (payload.utm_source || '').toString().slice(0, 200),
    utm_medium: (payload.utm_medium || '').toString().slice(0, 200),
    utm_campaign: (payload.utm_campaign || '').toString().slice(0, 200),
    utm_content: (payload.utm_content || '').toString().slice(0, 200),
    utm_term: (payload.utm_term || '').toString().slice(0, 200),
    fbclid: (payload.fbclid || '').toString().slice(0, 300),
    fbp: (payload.fbp || '').toString().slice(0, 200),
    fbc: (payload.fbc || '').toString().slice(0, 400),
    // same id the browser Pixel sent with its Lead event — use it as event_id in CAPI to de-duplicate
    eventId: (payload.eventId || '').toString().slice(0, 80),
    lead_source: (payload.lead_source || '').toString().slice(0, 200),
    first_touch_source: (payload.first_touch_source || '').toString().slice(0, 200),
    first_touch_campaign: (payload.first_touch_campaign || '').toString().slice(0, 200),
    landing_page: (payload.landing_page || '').toString().slice(0, 300),
    site_source: (payload.site_source || '').toString().slice(0, 40),
    placement: (payload.placement || '').toString().slice(0, 80),
    gclid: (payload.gclid || '').toString().slice(0, 300),
    // human-readable summary (Lead source, Campaign, Ad, First touch, Device…) — strings only, capped
    attribution: (payload.attribution && typeof payload.attribution === 'object')
      ? Object.fromEntries(Object.entries(payload.attribution).slice(0, 20).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 300)]))
      : {},
    page: (payload.page || '').toString().slice(0, 200),
    referrer: (payload.referrer || '').toString().slice(0, 200),
    userAgent: req.headers.get('user-agent') || '',
    ip: req.headers.get('x-real-ip') || req.headers.get('x-forwarded-for') || '',
    submittedAt: new Date().toISOString()
  };

  // 1) Straight into the client's Jobber account (client + request + note). See api/_jobber.js.
  let jobber = null;
  if (jobberConfigured()) {
    jobber = await pushLeadToJobber(out);
    if (!jobber.requestId) console.error('Jobber push incomplete:', JSON.stringify(jobber.steps));
  }
  const inJobber = !!(jobber && jobber.clientId);

  // 2) Optional extra webhook (unused unless LEAD_WEBHOOK_URL is set).
  const webhookUrl = process.env.LEAD_WEBHOOK_URL;
  let hooked = false;
  if (webhookUrl) {
    try {
      const headers = { 'content-type': 'application/json' };
      if (process.env.LEAD_WEBHOOK_AUTH) headers.authorization = process.env.LEAD_WEBHOOK_AUTH;
      const resp = await fetch(webhookUrl, { method: 'POST', headers, body: JSON.stringify(out) });
      hooked = resp.ok;
      if (!resp.ok) console.error('Lead webhook returned non-200:', resp.status, await resp.text().catch(() => ''));
    } catch (err) {
      console.error('Lead webhook fetch error:', err);
    }
  }

  if (!jobberConfigured() && !webhookUrl) {
    // Nothing connected yet: accept the lead so the form still works (the email copy is sent by the browser).
    console.warn('No lead destination configured — lead accepted but not forwarded:', out);
    return json(200, { ok: true, queued: false, reason: 'not_configured' });
  }
  if (!inJobber && !hooked) return json(502, { ok: false, error: 'forward_failed' });
  return json(200, { ok: true, queued: true, jobber: inJobber, request: !!(jobber && jobber.requestId), property: !!(jobber && jobber.propertyId) });
}

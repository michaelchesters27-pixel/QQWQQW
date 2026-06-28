const { json, supabaseEnv, supabaseRequest, upsert, normalizeEmail, verifyTurnstileToken } = require('./_shared');

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/@.*/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'partner';
}

function randomSuffix() {
  return Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(2, 8) || 'x1x1x1';
}

function cleanPartnerCode(code) {
  return String(code || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
}

function isLeadPartner(partner) {
  const role = String(partner?.partner_role || '').toLowerCase();
  return role === 'lead' || role === 'senior_partner';
}

async function approvedLeadByCode(code) {
  const referralCode = cleanPartnerCode(code);
  if (!referralCode) return null;
  const rows = await supabaseRequest(`btc_paid_partners?select=*&referral_code=eq.${encodeURIComponent(referralCode)}&status=eq.approved&limit=1`).catch(() => []);
  const partner = Array.isArray(rows) ? rows[0] : null;
  return isLeadPartner(partner) ? partner : null;
}

async function createAuthUser(email, password, displayName) {
  const { url, anonKey } = supabaseEnv();
  if (!anonKey) throw new Error('Missing SUPABASE_ANON_KEY');

  const res = await fetch(`${url}/auth/v1/signup`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email,
      password,
      data: { display_name: displayName },
    }),
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text }; }
  }

  if (!res.ok) {
    const msg = data?.msg || data?.message || data?.error_description || data?.error || text || 'Auth signup failed.';
    // Do not silently create partner records for emails that already exist under another account.
    // The user can login with the existing account and request partner access separately.
    throw new Error(msg);
  }
  return data;
}

async function uniqueReferralCode(base) {
  for (let i = 0; i < 6; i += 1) {
    const code = `${slugify(base)}-${randomSuffix()}`.slice(0, 64);
    const rows = await supabaseRequest(`btc_paid_partners?select=id&referral_code=eq.${encodeURIComponent(code)}&limit=1`).catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return code;
  }
  return `${slugify(base)}-${Date.now().toString(36)}`.slice(0, 64);
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method not allowed' });

  try {
    const body = JSON.parse(event.body || '{}');
    await verifyTurnstileToken(body.turnstile_token || body.captchaToken || '', event);
    const email = normalizeEmail(body.email);
    const password = String(body.password || '');
    const displayName = String(body.display_name || body.name || email.split('@')[0] || 'Partner').trim().slice(0, 120);
    const platform = String(body.platform || body.details || '').trim().slice(0, 500);
    const recruiterCode = cleanPartnerCode(body.recruited_by_code || body.partner_code || body.parent_referral_code || '');

    if (!email || !email.includes('@')) return json(400, { error: 'Valid email is required.' });
    if (!password || password.length < 6) return json(400, { error: 'Password must be at least 6 characters.' });
    if (!displayName) return json(400, { error: 'Name/company is required.' });

    const parentPartner = recruiterCode ? await approvedLeadByCode(recruiterCode) : null;
    if (recruiterCode && !parentPartner) {
      return json(400, { error: 'This partner invitation is not active for partner recruitment.' });
    }

    const existingRows = await supabaseRequest(`btc_paid_partners?select=*&email=eq.${encodeURIComponent(email)}&limit=1`).catch(() => []);
    if (Array.isArray(existingRows) && existingRows.length) {
      return json(409, { error: 'This email already has a partner record. Please login instead.' });
    }

    const authData = await createAuthUser(email, password, displayName);
    const hasUpline = Boolean(parentPartner && normalizeEmail(parentPartner.email) !== email);
    const referralCode = await uniqueReferralCode(displayName || email);

    const partnerPayload = {
      email,
      display_name: displayName,
      platform,
      referral_code: referralCode,
      status: hasUpline ? 'approved' : 'pending',
      parent_partner_id: hasUpline ? parentPartner.id : null,
      commission_rate: hasUpline ? 0.25 : 0.30,
      partner_role: hasUpline ? 'sales_partner' : 'lead',
      updated_at: new Date().toISOString(),
    };

    const rows = await upsert('btc_paid_partners', [partnerPayload], 'email');
    const partner = Array.isArray(rows) ? rows[0] : null;

    return json(200, {
      ok: true,
      partner,
      invited_by: hasUpline ? { email: parentPartner.email, referral_code: parentPartner.referral_code } : null,
      auth_user_created: Boolean(authData?.user || authData?.id),
      email_confirmation_may_be_required: true,
      message: hasUpline
        ? 'Approved Sales Partner account created. Check your email if confirmation is switched on, then login.'
        : 'Main Partner enquiry created. Check your email if confirmation is switched on. Admin approval is required before access.'
    });
  } catch (err) {
    return json(500, { error: err.message || 'Partner signup failed.' });
  }
};

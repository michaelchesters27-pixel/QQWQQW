const { json, supabaseRequest, verifyAdminToken } = require('./_shared');

function authOk(event) {
  const raw = event.headers.authorization || '';
  const token = String(raw).replace(/^Bearer\s+/i, '').trim();
  return verifyAdminToken(token);
}

function isPublicMainPartnerEnquiry(row) {
  const role = String(row.partner_role || '').toLowerCase();
  const hasParent = Boolean(row.parent_partner_id);
  return String(row.status || '').toLowerCase() === 'pending'
    && !hasParent
    && (role === 'lead' || role === 'partner' || role === 'senior_partner' || role === '');
}

exports.handler = async function (event) {
  if (!authOk(event)) return json(401, { error: 'Private admin access required.' });

  try {
    if (event.httpMethod === 'GET') {
      const rows = await supabaseRequest('btc_paid_partners?select=*&status=eq.pending&parent_partner_id=is.null&order=created_at.asc').catch(() => []);
      const enquiries = (Array.isArray(rows) ? rows : []).filter(isPublicMainPartnerEnquiry).map(row => ({
        id: row.id,
        email: row.email,
        display_name: row.display_name,
        platform: row.platform,
        status: row.status,
        partner_role: row.partner_role,
        commission_rate: Number(row.commission_rate || 0.30),
        created_at: row.created_at,
      }));
      return json(200, { enquiries });
    }

    if (event.httpMethod === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const action = String(body.action || '').toLowerCase();
      const id = String(body.id || '').trim();
      if (!id) return json(400, { error: 'Missing partner id.' });
      if (!['approve', 'reject'].includes(action)) return json(400, { error: 'Action must be approve or reject.' });

      const patch = action === 'approve'
        ? { status: 'approved', partner_role: 'lead', commission_rate: 0.30, parent_partner_id: null, updated_at: new Date().toISOString() }
        : { status: 'rejected', partner_role: 'lead', commission_rate: 0.30, parent_partner_id: null, updated_at: new Date().toISOString() };

      const rows = await supabaseRequest(`btc_paid_partners?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: patch,
        headers: { Prefer: 'return=representation' },
      });
      return json(200, { partner: Array.isArray(rows) ? rows[0] : null, action });
    }

    return json(405, { error: 'Method not allowed' });
  } catch (err) {
    return json(500, { error: err.message || 'Private admin action failed.' });
  }
};

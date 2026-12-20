/**
 * RenewPing — All-in-One Cloudflare Worker (v2.0.0)
 * ONE deploy runs EVERYTHING:
 *   1) Frontend website (./public via env.ASSETS)
 *   2) Multi-tenant REST API (/api/* backed by D1 env.DB)
 *   3) Daily automatic expiry reminder Cron (08:00 UTC = 1:00 PM PKT)
 */

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });

const err = (message, status = 400) => json({ ok: false, error: message }, status);

function randomToken(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPassword(password, salt) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
    key,
    256
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
}

function daysUntil(dateStr) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const target = new Date(dateStr + 'T00:00:00Z');
  return Math.ceil((target - today) / 86400000);
}

function getBearer(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/(?:^|;\s*)rp_session=([^;]+)/);
  return match ? match[1] : null;
}

async function requireAuth(request, env) {
  const token = getBearer(request);
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT s.token, s.user_id, s.company_id, u.name, u.email, u.role,
            c.name AS company_name, c.plan, c.item_limit, c.alert_email, c.reminder_days, c.escalation_days
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN companies c ON c.id = s.company_id
     WHERE s.token = ? AND s.expires_at > datetime('now')`
  ).bind(token).first();
  return row || null;
}

async function logAudit(env, companyId, itemId, actor, action, details = '') {
  await env.DB.prepare(
    `INSERT INTO audit_logs (company_id, item_id, actor, action, details) VALUES (?, ?, ?, ?, ?)`
  ).bind(companyId, itemId || null, actor, action, details).run();
}

async function createNotification(env, companyId, itemId, type, title, message) {
  await env.DB.prepare(
    `INSERT INTO notifications (company_id, item_id, type, title, message) VALUES (?, ?, ?, ?, ?)`
  ).bind(companyId, itemId || null, type, title, message).run();
}

async function sendEmailViaResend(env, to, subject, html) {
  if (!env.RESEND_API_KEY || !env.FROM_EMAIL || !to) return false;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject, html }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function runDailyReminders(env) {
  if (!env.DB) return { ok: false, error: 'DB binding missing' };

  const rows = await env.DB.prepare(
    `SELECT i.*, c.alert_email, c.name AS company_name
     FROM items i JOIN companies c ON c.id = i.company_id
     WHERE i.status = 'active'`
  ).all();

  let sent = 0;
  for (const item of rows.results || []) {
    const left = daysUntil(item.expiry_date);
    const stages = String(item.reminder_days || '60,30,7,1')
      .split(',')
      .map((n) => parseInt(n.trim(), 10))
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => a - b);

    let matchStage = null;
    if (left <= 0) matchStage = 0;
    else {
      for (const s of stages) {
        if (left <= s) {
          matchStage = s;
          break;
        }
      }
    }

    if (matchStage === null || item.last_reminder_stage === matchStage) continue;

    const label = left <= 0 ? `EXPIRED (${Math.abs(left)}d ago)` : `Expires in ${left} day(s)`;
    await createNotification(
      env,
      item.company_id,
      item.id,
      left <= 0 ? 'expired' : 'soon',
      `${item.title}: ${label}`,
      `${item.entity_name || item.category} — due ${item.expiry_date}`
    );

    const to = item.owner_email || item.alert_email;
    await sendEmailViaResend(
      env,
      to,
      `[RenewPing] ${item.title} — ${label}`,
      `<p>Hello,</p><p><strong>${item.title}</strong> (${item.category}) for <strong>${item.entity_name || item.company_name}</strong> is due on <strong>${item.expiry_date}</strong> (${label}).</p><p>Please renew and upload the updated document.</p>`
    );

    await env.DB.prepare(
      `UPDATE items SET last_reminded_at = datetime('now'), last_reminder_stage = ? WHERE id = ?`
    ).bind(matchStage, item.id).run();
    await logAudit(env, item.company_id, item.id, 'System Cron', 'REMINDER_SENT', `${label} -> ${to || 'in-app'}`);
    sent++;
  }

  return { ok: true, reminders_dispatched: sent };
}

async function handleApi(request, env, path, segments) {
  const method = request.method.toUpperCase();

  if (path === '/health' && method === 'GET') {
    return json({
      ok: true,
      mode: env.DB ? 'cloudflare-d1' : 'no-db',
      runtime: 'unified-worker-v2',
      hasR2: !!env.FILES,
      hasEmail: !!env.RESEND_API_KEY,
    });
  }

  if (!env.DB) {
    return err('D1 database binding (DB) not attached yet. Go to Worker Settings -> Bindings -> Add D1 named DB.', 503);
  }

  // ───── AUTH: SIGNUP ─────
  if (path === '/auth/signup' && method === 'POST') {
    const body = await request.json();
    const companyName = String(body.company_name || '').trim();
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!companyName || !name || !email || password.length < 6) {
      return err('Fill all fields (password min 6 characters).', 400);
    }

    const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first();
    if (existing) return err('An account with this email already exists.', 409);

    const compRes = await env.DB.prepare(
      `INSERT INTO companies (name, plan, item_limit, alert_email) VALUES (?, 'free', 15, ?)`
    ).bind(companyName, email).run();
    const companyId = compRes.meta.last_row_id;

    const salt = randomToken(16);
    const hash = await hashPassword(password, salt);
    const userRes = await env.DB.prepare(
      `INSERT INTO users (company_id, name, email, password_hash, password_salt, role) VALUES (?, ?, ?, ?, ?, 'owner')`
    ).bind(companyId, name, email, hash, salt).run();
    const userId = userRes.meta.last_row_id;

    const token = randomToken(24);
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    await env.DB.prepare(
      `INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`
    ).bind(token, userId, companyId, expires).run();

    await logAudit(env, companyId, null, name, 'ACCOUNT_CREATED', `Workspace "${companyName}" created`);
    await createNotification(env, companyId, null, 'system', 'Welcome to RenewPing', 'Free plan active (up to 15 tracked items). Add your first expiry item.');

    return json(
      {
        ok: true,
        token,
        user: { id: userId, name, email, role: 'owner', company_id: companyId, company_name: companyName, plan: 'free', item_limit: 15 },
      },
      201,
      { 'Set-Cookie': `rp_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` }
    );
  }

  // ───── AUTH: LOGIN ─────
  if (path === '/auth/login' && method === 'POST') {
    const body = await request.json();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const user = await env.DB.prepare(
      `SELECT u.id, u.company_id, u.name, u.email, u.role, u.password_hash, u.password_salt,
              c.name AS company_name, c.plan, c.item_limit, c.alert_email, c.reminder_days, c.escalation_days
       FROM users u JOIN companies c ON c.id = u.company_id
       WHERE u.email = ?`
    ).bind(email).first();

    if (!user) return err('Invalid email or password.', 401);
    const checkHash = await hashPassword(password, user.password_salt);
    if (checkHash !== user.password_hash) return err('Invalid email or password.', 401);

    const token = randomToken(24);
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    await env.DB.prepare(
      `INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`
    ).bind(token, user.id, user.company_id, expires).run();

    return json(
      {
        ok: true,
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          company_id: user.company_id,
          company_name: user.company_name,
          plan: user.plan,
          item_limit: user.item_limit,
          alert_email: user.alert_email,
          reminder_days: user.reminder_days,
          escalation_days: user.escalation_days,
        },
      },
      200,
      { 'Set-Cookie': `rp_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` }
    );
  }

  // ───── AUTH: LOGOUT ─────
  if (path === '/auth/logout' && method === 'POST') {
    const token = getBearer(request);
    if (token) await env.DB.prepare(`DELETE FROM sessions WHERE token = ?`).bind(token).run();
    return json({ ok: true }, 200, { 'Set-Cookie': 'rp_session=; Path=/; HttpOnly; Max-Age=0' });
  }

  // ───── PUBLIC MAGIC LINK: FETCH ─────
  if (path.startsWith('/magic/') && method === 'GET') {
    const token = segments[1];
    const link = await env.DB.prepare(
      `SELECT m.token, m.expires_at, m.used_at, i.id AS item_id, i.title, i.category, i.entity_name, i.expiry_date, c.name AS company_name
       FROM magic_links m
       JOIN items i ON i.id = m.item_id
       JOIN companies c ON c.id = m.company_id
       WHERE m.token = ? AND m.expires_at > datetime('now')`
    ).bind(token).first();
    if (!link) return err('Upload link is invalid or expired.', 404);
    return json({ ok: true, link });
  }

  // ───── PUBLIC MAGIC LINK: SUBMIT RENEWAL ─────
  if (path.startsWith('/magic/') && method === 'POST') {
    const token = segments[1];
    const link = await env.DB.prepare(
      `SELECT m.token, m.item_id, m.company_id, i.title
       FROM magic_links m JOIN items i ON i.id = m.item_id
       WHERE m.token = ? AND m.expires_at > datetime('now')`
    ).bind(token).first();
    if (!link) return err('Upload link is invalid or expired.', 404);

    const body = await request.json();
    const newExpiry = String(body.expiry_date || '').trim();
    const uploaderName = String(body.uploader_name || 'Vendor / Staff').trim();
    const fileName = String(body.file_name || '').trim() || null;
    const notes = String(body.notes || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newExpiry)) return err('Valid expiry date (YYYY-MM-DD) required.', 400);

    await env.DB.prepare(
      `UPDATE items SET expiry_date = ?, file_name = COALESCE(?, file_name), notes = COALESCE(NULLIF(?, ''), notes), last_reminder_stage = NULL, updated_at = datetime('now')
       WHERE id = ? AND company_id = ?`
    ).bind(newExpiry, fileName, notes, link.item_id, link.company_id).run();

    await env.DB.prepare(`UPDATE magic_links SET used_at = datetime('now') WHERE token = ?`).bind(token).run();
    await logAudit(env, link.company_id, link.item_id, uploaderName, 'MAGIC_RENEWED', `Updated expiry to ${newExpiry}${fileName ? ` (${fileName})` : ''}`);
    await createNotification(env, link.company_id, link.item_id, 'uploaded', `Renewed: ${link.title}`, `${uploaderName} submitted new expiry date: ${newExpiry}`);

    return json({ ok: true, message: 'Document renewal submitted.' });
  }

  // ───── MANUAL CRON TEST ENDPOINT ─────
  if (path === '/cron/reminders' && (method === 'POST' || method === 'GET')) {
    const secret = request.headers.get('X-Cron-Secret') || new URL(request.url).searchParams.get('secret') || '';
    if (env.CRON_SECRET && secret !== env.CRON_SECRET) return err('Unauthorized cron request.', 401);
    return json(await runDailyReminders(env));
  }

  // ───── AUTHENTICATED ROUTES ─────
  const auth = await requireAuth(request, env);
  if (!auth) return err('Please sign in.', 401);

  if (path === '/auth/me' && method === 'GET') {
    return json({ ok: true, user: auth });
  }

  if (path === '/settings' && method === 'PUT') {
    const body = await request.json();
    const companyName = String(body.company_name || auth.company_name).trim();
    const alertEmail = String(body.alert_email || auth.alert_email || '').trim();
    const reminderDays = String(body.reminder_days || auth.reminder_days).trim();
    const escalationDays = parseInt(body.escalation_days ?? auth.escalation_days, 10) || 7;

    await env.DB.prepare(
      `UPDATE companies SET name = ?, alert_email = ?, reminder_days = ?, escalation_days = ? WHERE id = ?`
    ).bind(companyName, alertEmail, reminderDays, escalationDays, auth.company_id).run();
    await logAudit(env, auth.company_id, null, auth.name, 'SETTINGS_UPDATED', `Alert email: ${alertEmail}`);
    return json({ ok: true });
  }

  if (path === '/items' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT * FROM items WHERE company_id = ? ORDER BY expiry_date ASC`
    ).bind(auth.company_id).all();
    return json({ ok: true, items: rows.results || [] });
  }

  if (path === '/items' && method === 'POST') {
    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM items WHERE company_id = ?`
    ).bind(auth.company_id).first();
    if ((countRow?.cnt || 0) >= auth.item_limit) {
      return err(`Plan limit reached (${auth.item_limit} items). Upgrade to Pro for 500 items.`, 402);
    }

    const body = await request.json();
    const title = String(body.title || '').trim();
    const expiryDate = String(body.expiry_date || '').trim();
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
      return err('Title and valid expiry date (YYYY-MM-DD) are required.', 400);
    }

    const res = await env.DB.prepare(
      `INSERT INTO items (company_id, title, category, entity_name, owner_email, expiry_date, renewal_cost, reminder_days, file_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      auth.company_id,
      title,
      String(body.category || 'License'),
      String(body.entity_name || ''),
      String(body.owner_email || ''),
      expiryDate,
      Number(body.renewal_cost || 0),
      String(body.reminder_days || auth.reminder_days || '60,30,7,1'),
      body.file_name ? String(body.file_name) : null,
      String(body.notes || '')
    ).run();

    const itemId = res.meta.last_row_id;
    await logAudit(env, auth.company_id, itemId, auth.name, 'ITEM_CREATED', `${title} (expires ${expiryDate})`);
    const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
    return json({ ok: true, item }, 201);
  }

  if (segments[0] === 'items' && segments[1]) {
    const itemId = parseInt(segments[1], 10);
    if (Number.isNaN(itemId)) return err('Invalid item ID.', 400);

    if (segments[2] === 'magic-link' && method === 'POST') {
      const exists = await env.DB.prepare(`SELECT id, title FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      if (!exists) return err('Item not found.', 404);
      const token = randomToken(16);
      const expiresAt = new Date(Date.now() + 14 * 86400000).toISOString();
      await env.DB.prepare(
        `INSERT INTO magic_links (token, item_id, company_id, expires_at) VALUES (?, ?, ?, ?)`
      ).bind(token, itemId, auth.company_id, expiresAt).run();
      await logAudit(env, auth.company_id, itemId, auth.name, 'MAGIC_LINK_CREATED', `14-day link generated for ${exists.title}`);
      return json({ ok: true, token, expires_at: expiresAt });
    }

    if (method === 'PUT') {
      const body = await request.json();
      await env.DB.prepare(
        `UPDATE items SET title = ?, category = ?, entity_name = ?, owner_email = ?, expiry_date = ?, renewal_cost = ?, reminder_days = ?, file_name = ?, notes = ?, last_reminder_stage = NULL, updated_at = datetime('now')
         WHERE id = ? AND company_id = ?`
      ).bind(
        String(body.title || '').trim(),
        String(body.category || 'License'),
        String(body.entity_name || ''),
        String(body.owner_email || ''),
        String(body.expiry_date || ''),
        Number(body.renewal_cost || 0),
        String(body.reminder_days || auth.reminder_days || '60,30,7,1'),
        body.file_name ? String(body.file_name) : null,
        String(body.notes || ''),
        itemId,
        auth.company_id
      ).run();
      await logAudit(env, auth.company_id, itemId, auth.name, 'ITEM_UPDATED', `${body.title} -> ${body.expiry_date}`);
      const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      return json({ ok: true, item });
    }

    if (method === 'DELETE') {
      const existing = await env.DB.prepare(`SELECT title FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      await env.DB.prepare(`DELETE FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).run();
      await logAudit(env, auth.company_id, null, auth.name, 'ITEM_DELETED', existing?.title || `ID ${itemId}`);
      return json({ ok: true });
    }
  }

  if (path === '/notifications' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT * FROM notifications WHERE company_id = ? ORDER BY created_at DESC LIMIT 40`
    ).bind(auth.company_id).all();
    return json({ ok: true, notifications: rows.results || [] });
  }

  if (path === '/notifications/read-all' && method === 'POST') {
    await env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE company_id = ?`).bind(auth.company_id).run();
    return json({ ok: true });
  }

  if (path === '/audit' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT * FROM audit_logs WHERE company_id = ? ORDER BY created_at DESC LIMIT 80`
    ).bind(auth.company_id).all();
    return json({ ok: true, logs: rows.results || [] });
  }

  return err(`Route not found: ${method} ${path}`, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(4); // '/health', '/items', etc.
      const segments = sub.split('/').filter(Boolean);
      try {
        return await handleApi(request, env, sub, segments);
      } catch (e) {
        return err(`Server error: ${e.message}`, 500);
      }
    }
    // Serve static frontend files from ./public
    return env.ASSETS.fetch(request);
  },

  // Built-in daily cron trigger (08:00 UTC = 1:00 PM PKT) — zero extra worker needed!
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runDailyReminders(env));
  },
};

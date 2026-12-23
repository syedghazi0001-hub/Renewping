/**
 * RenewPing v3.0.0 — Unified Cloudflare Worker (Frontend + D1 API + Daily Cron)
 * Multi-tenant isolation enforced via company_id on every authenticated query.
 */

const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
  });

const err = (message, status = 400) => json({ ok: false, error: message }, status);

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-XSS-Protection': '0',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

function withSecurityHeaders(res, isApi = false) {
  const headers = new Headers(res.headers);
  Object.entries(SEC_HEADERS).forEach(([k, v]) => headers.set(k, v));
  if (isApi) headers.set('Cache-Control', 'no-store');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}


async function readJson(request) {
  try {
    const val = await request.json();
    return val && typeof val === 'object' ? val : {};
  } catch {
    return null;
  }
}

async function hashPortalPassword(plain) {
  const salt = randomToken(8);
  const h = await hashPassword(String(plain || ''), salt);
  return `pbkdf2$${salt}$${h}`;
}

async function verifyPortalPassword(plain, stored) {
  const s = String(stored || '');
  if (!s) return false;
  if (s.startsWith('pbkdf2$')) {
    const parts = s.split('$');
    if (parts.length !== 3) return false;
    const h = await hashPassword(String(plain || ''), parts[1]);
    return safeEqual(h, parts[2]);
  }
  return safeEqual(String(plain || ''), s);
}

function safeId(raw) { const n = Number(raw); return Number.isInteger(n) && n > 0 ? n : null; }

function safeEqual(a, b) {
  const sa = String(a || ''), sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

const LOGIN_ATTEMPTS = new Map();
function isLoginBlocked(ip) {
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (!rec) return false;
  if (now > rec.resetAt) { LOGIN_ATTEMPTS.delete(ip); return false; }
  return rec.count >= 10;
}
function recordLoginFail(ip) {
  const now = Date.now();
  const rec = LOGIN_ATTEMPTS.get(ip);
  if (!rec || now > rec.resetAt) {
    LOGIN_ATTEMPTS.set(ip, { count: 1, resetAt: now + 300000 });
  } else {
    rec.count++;
  }
}
function clearLoginFails(ip) { LOGIN_ATTEMPTS.delete(ip); }

const BLOCKED_PROBES = [
  '/admin', '/wp-admin', '/wp-login', '/phpmyadmin', '/pma',
  '/.env', '/.git', '/config', '/backup', '/server-status', '/api/admin'
];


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

function isValidDate(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str) && !Number.isNaN(new Date(str + 'T00:00:00Z').getTime());
}

function daysUntil(dateStr) {
  if (!isValidDate(dateStr)) return 9999;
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


function makePortalUsername(name) {
  return String(name || 'user').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'user';
}

function makePortalPassword() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const num = 100000 + (buf[0] % 900000);
  return `RP-${num}`;
}

async function requirePortalAuth(request, env) {
  const token = getBearer(request);
  if (!token || !token.startsWith('pt_')) return null;
  const raw = token.slice(3);
  const idx = raw.indexOf('.');
  if (idx < 1) return null;
  const empId = parseInt(raw.slice(0, idx), 10);
  const sig = raw.slice(idx + 1);
  if (Number.isNaN(empId) || !sig) return null;
  const emp = await env.DB.prepare(
    `SELECT e.*, c.name AS company_name FROM employees e JOIN companies c ON c.id = e.company_id WHERE e.id = ?`
  ).bind(empId).first();
  if (!emp) return null;
  const expected = await hashPassword(`${emp.id}:${emp.portal_password || ''}`, 'rp-portal-salt-v5');
  if (!safeEqual(sig, expected.slice(0, 24))) return null;
  return emp;
}

async function requireAuth(request, env) {
  const token = getBearer(request);
  if (!token) return null;
  return await env.DB.prepare(
    `SELECT s.token, s.user_id, s.company_id, u.name, u.email, u.role,
            c.name AS company_name, c.plan, c.item_limit, c.employee_limit,
            c.alert_email, c.reminder_days, c.escalation_days
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN companies c ON c.id = s.company_id
     WHERE s.token = ? AND s.expires_at > datetime('now')`
  ).bind(token).first();
}

async function logAudit(env, companyId, itemId, actor, action, details = '') {
  await env.DB.prepare(
    `INSERT INTO audit_logs (company_id, item_id, actor, action, details) VALUES (?, ?, ?, ?, ?)`
  ).bind(companyId, itemId || null, String(actor || 'System'), String(action), String(details || '')).run();
}

async function notify(env, companyId, itemId, type, title, message) {
  await env.DB.prepare(
    `INSERT INTO notifications (company_id, item_id, type, title, message) VALUES (?, ?, ?, ?, ?)`
  ).bind(companyId, itemId || null, type, String(title), String(message)).run();
}

async function seedCompanyDefaults(env, companyId) {
  const cats = [
    ['License', '#2563eb'],
    ['Insurance', '#059669'],
    ['Permit', '#d97706'],
    ['Contract', '#7c3aed'],
    ['Domain / SSL', '#0891b2'],
    ['Certification', '#dc2626'],
  ];
  const stmts = cats.map(([name, color]) =>
    env.DB.prepare(`INSERT INTO categories (company_id, name, color) VALUES (?, ?, ?)`).bind(companyId, name, color)
  );
  stmts.push(
    env.DB.prepare(`INSERT INTO branches (company_id, name, location) VALUES (?, 'Head Office', 'Primary')`).bind(companyId)
  );
  await env.DB.batch(stmts);
}



async function resolveOrCreateCategory(env, auth, catNameRaw) {
  const catName = String(catNameRaw || 'License').trim() || 'License';
  const existing = await env.DB.prepare(
    `SELECT id, name FROM categories WHERE company_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`
  ).bind(auth.company_id, catName).first();
  if (existing) return { name: existing.name, autoCreated: false };

  const palette = {
    permit: '#d97706',
    license: '#2563eb',
    insurance: '#059669',
    contract: '#7c3aed',
    'domain / ssl': '#0891b2',
    certification: '#dc2626',
  };
  const color = palette[catName.toLowerCase()] || '#059669';
  await env.DB.prepare(`INSERT INTO categories (company_id, name, color) VALUES (?, ?, ?)`).bind(auth.company_id, catName, color).run();
  await logAudit(env, auth.company_id, null, auth.name, 'CATEGORY_AUTO_CREATED', `${catName} via Document Save`);
  return { name: catName, autoCreated: true };
}

async function resolveOrCreateHolder(env, auth, employeeIdRaw, holderNameRaw, holderTypeRaw, branchName, ownerEmail) {
  let empId = employeeIdRaw ? parseInt(employeeIdRaw, 10) : null;
  if (empId && !Number.isNaN(empId)) return { empId, autoCreated: false, holderName: null, holderType: null };

  const holderName = String(holderNameRaw || '').trim();
  if (!holderName) return { empId: null, autoCreated: false, holderName: null, holderType: null };

  // Reuse existing person/vendor case-insensitively (never duplicate)
  const existing = await env.DB.prepare(
    `SELECT id, name, type FROM employees WHERE company_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`
  ).bind(auth.company_id, holderName).first();
  if (existing) return { empId: existing.id, autoCreated: false, holderName: existing.name, holderType: existing.type };

  // Auto-create within plan employee_limit
  const cntRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE company_id = ?`).bind(auth.company_id).first();
  if ((cntRow?.cnt || 0) < auth.employee_limit) {
    const validTypes = ['Employee', 'Vendor', 'Contractor'];
    const hType = validTypes.includes(holderTypeRaw) ? holderTypeRaw : 'Vendor';
    const pUser = makePortalUsername(holderName);
    const pPass = makePortalPassword();
    const er = await env.DB.prepare(
      `INSERT INTO employees (company_id, name, role_title, email, branch_name, type, portal_username, portal_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(auth.company_id, holderName, hType === 'Vendor' ? 'Auto-detected Vendor' : '', String(ownerEmail || ''), String(branchName || ''), hType, pUser, pPass).run();
    await logAudit(env, auth.company_id, null, auth.name, 'EMPLOYEE_AUTO_CREATED', `${holderName} (${hType}) via Smart OCR`);
    return { empId: er.meta.last_row_id, autoCreated: true, holderName, holderType: hType };
  }
  return { empId: null, autoCreated: false, limitReached: true, holderName, holderType: holderTypeRaw };
}

async function maybeInstantNotify(env, companyId, itemId, title, category, entityName, branchName, expiryDate, deadlineType) {
  const left = daysUntil(expiryDate);
  if (left > 30) return null;
  const tag = deadlineType === 'hard' ? '[HARD]' : '[SOFT]';
  let type = 'soon';
  let label = `Due in ${left} day(s)`;
  if (left < 0) {
    type = 'expired';
    label = `EXPIRED (${Math.abs(left)}d ago)`;
  } else if (left === 0) {
    type = 'expired';
    label = 'DUE TODAY — Expires Now!';
  }
  const nTitle = `${tag} ${title} — ${label}`;
  const nMsg = `${entityName || category} (${branchName || 'Main'}) · due ${expiryDate}`;
  await notify(env, companyId, itemId, type, nTitle, nMsg);
  return { type, title: nTitle, message: nMsg };
}

async function sendEmail(env, to, subject, html) {
  if (!to) return { ok: false, error: 'Missing recipient email.' };
  const fromAddr = env.FROM_EMAIL || env.EMAIL_FROM || 'RenewPing <syed.m.ghazi.j@gmail.com>';
  // Option A: Brevo (300 emails/day free, no card required)
  if (env.BREVO_API_KEY) {
    try {
      const m = fromAddr.match(/<([^>]+)>/);
      const senderEmail = m ? m[1] : fromAddr;
      const senderName = fromAddr.replace(/<[^>]+>/, '').trim() || 'RenewPing';
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ sender: { name: senderName, email: senderEmail }, to: [{ email: to }], subject, htmlContent: html }),
      });
      if (res.ok) return { ok: true, provider: 'brevo' };
      const j = await res.json().catch(() => ({}));
      return { ok: false, error: j.message || 'Brevo send failed.' };
    } catch {
      return { ok: false, error: 'Network error contacting Brevo.' };
    }
  }
  // Option B: Resend (3,000 emails/mo free)
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: fromAddr, to: [to], subject, html }),
      });
      if (res.ok) return { ok: true, provider: 'resend' };
      const j = await res.json().catch(() => ({}));
      return { ok: false, error: j.message || 'Resend send failed.' };
    } catch {
      return { ok: false, error: 'Network error contacting Resend.' };
    }
  }
  return { ok: false, error: 'No email API key configured.' };
}


const OTP_COOLDOWNS = new Map();
function checkOtpCooldown(email) {
  const key = String(email || '').toLowerCase();
  const now = Date.now();
  const until = OTP_COOLDOWNS.get(key) || 0;
  if (now < until) return Math.ceil((until - now) / 1000);
  return 0;
}
function markOtpSent(email) {
  const key = String(email || '').toLowerCase();
  OTP_COOLDOWNS.set(key, Date.now() + 15000);
}

function makeOtpCode() {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(100000 + (buf[0] % 900000));
}

async function signOtpPayload(env, dataStr) {
  const secret = String(env.OTP_SECRET || env.RESEND_API_KEY || 'renewping-otp-fallback');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dataStr));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}


function getCookie(request, name) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp(`(?:^|;\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}

async function makeTrustedDeviceCookie(env, userId) {
  const sig = (await signOtpPayload(env, `trusted_dev:${userId}`)).slice(0, 32);
  return `rp_trusted_dev=${userId}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000`;
}

async function isTrustedDevice(request, env, userId) {
  const val = getCookie(request, 'rp_trusted_dev');
  if (!val || !val.includes('.')) return false;
  const [uid, sig] = val.split('.');
  if (Number(uid) !== Number(userId) || !sig) return false;
  const expected = (await signOtpPayload(env, `trusted_dev:${userId}`)).slice(0, 32);
  return safeEqual(sig, expected);
}

async function sendOtpEmail(env, toEmail, code, purpose) {
  const waitSec = checkOtpCooldown(toEmail);
  if (waitSec > 0) return { ok: false, error: `Please wait ${waitSec}s before requesting another code.` };
  markOtpSent(toEmail);
  const label = purpose === 'signup' ? 'verify your new workspace' : purpose === 'reset' ? 'reset your RenewPing password' : 'verify this new device';
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#0f172a;font-size:20px;">RenewPing Verification Code</h2>
      <p style="margin:0 0 16px;color:#475569;font-size:14px;">Use this 6-digit code to ${label}:</p>
      <div style="font-size:32px;font-weight:800;letter-spacing:8px;text-align:center;background:#f0fdf4;color:#059669;padding:14px;border-radius:10px;border:1px solid #bbf7d0;">${code}</div>
      <p style="margin:16px 0 0;color:#64748b;font-size:12px;">Expires in 10 minutes. If you did not request this, ignore this email.</p>
    </div>`;
  return await sendEmail(env, toEmail, `${code} is your RenewPing code`, html);
}

async function runDailyReminders(env) {
  try { await env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run(); } catch {}
  if (!env.DB) return { ok: false, error: 'DB missing' };
  const rows = await env.DB.prepare(
    `SELECT i.*, c.alert_email, c.name AS company_name, c.escalation_days
     FROM items i JOIN companies c ON c.id = i.company_id
     WHERE i.status = 'active'`
  ).all();

  let sent = 0;
  for (const item of rows.results || []) {
    const left = daysUntil(item.expiry_date);
    const stages = String(item.reminder_days || '30,7,2,1')
      .split(',').map((n) => parseInt(n.trim(), 10)).filter((n) => !Number.isNaN(n)).sort((a, b) => a - b);

    let stage = null;
    if (left <= 0) stage = 0;
    else {
      for (const s of stages) {
        if (left <= s) { stage = s; break; }
      }
    }
    if (stage === null || item.last_reminder_stage === stage) continue;

    const isEscalated = left <= Number(item.escalation_days || 7) || item.deadline_type === 'hard';
    const label = left < 0 ? `ERROR: OVERDUE (${Math.abs(left)}d ago) — Not Renewed!` : left === 0 ? `ERROR: DUE TODAY — Renew Immediately!` : `Due in ${left} day(s)`;
    const tag = item.deadline_type === 'hard' ? '[HARD]' : '[SOFT]';

    await notify(
      env,
      item.company_id,
      item.id,
      left <= 0 ? 'expired' : 'soon',
      `${tag} ${item.title} — ${label}`,
      `${item.entity_name || item.category} (${item.branch_name || 'Main'}) · due ${item.expiry_date}`
    );

    const recipients = new Set([item.owner_email, isEscalated ? item.alert_email : null].filter(Boolean));
    for (const to of recipients) {
      await sendEmail(
        env,
        to,
        `[RenewPing] ${tag} ${item.title} — ${label}`,
        `<p>Hello,</p><p><strong>${item.title}</strong> (${item.category}) for <strong>${item.entity_name || item.company_name}</strong> is due on <strong>${item.expiry_date}</strong> (${label}).</p>`
      );
    }

    await env.DB.prepare(
      `UPDATE items SET last_reminded_at = datetime('now'), last_reminder_stage = ? WHERE id = ?`
    ).bind(stage, item.id).run();
    await logAudit(env, item.company_id, item.id, 'System Cron', 'REMINDER_SENT', `${tag} ${label} -> ${Array.from(recipients).join(', ') || 'in-app'}`);
    sent++;
  }
  return { ok: true, reminders_dispatched: sent };
}

function escapeIcs(s) {
  return String(s || '').replace(/[\r\n]+/g, ' ').replace(/([,;\\])/g, '\\$1');
}


async function verifyPaddleSignature(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(sigHeader.split(';').map(p => {
    const idx = p.indexOf('=');
    return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['', ''];
  }));
  const ts = parts.ts;
  const h1 = parts.h1;
  if (!ts || !h1) return false;
  const signedPayload = `${ts}:${rawBody}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signedPayload));
  const expected = Array.from(new Uint8Array(sigBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return safeEqual(expected, h1.toLowerCase());
}

async function handleApi(request, env, path, segments) {
  const method = request.method.toUpperCase();

  if (path === '/health' && method === 'GET') {
    return json({ ok: true, mode: env.DB ? 'cloudflare-d1' : 'no-db', version: '6.8.0' });
  }
  if (!env.DB) return err('D1 database binding (DB) not attached.', 503);

  // ── BILLING CONFIG & PADDLE WEBHOOK ──
  if (path === '/billing/config' && method === 'GET') {
    const clientToken = (env.PADDLE_CLIENT_TOKEN || '').trim();
    const priceId = (env.PADDLE_PRICE_ID || '').trim();
    const paddleEnv = (env.PADDLE_ENV || (clientToken.startsWith('live_') ? 'production' : 'sandbox')).trim();
    return json({
      ok: true,
      enabled: Boolean(clientToken && priceId),
      env: paddleEnv === 'production' ? 'production' : 'sandbox',
      clientToken,
      priceId,
      vaultPriceId: (env.PADDLE_VAULT_PRICE_ID || '').trim(),
      vaultEnabled: Boolean(env.R2 && (env.PADDLE_VAULT_PRICE_ID || '').trim()),
      priceUsd: 22,
      vaultPriceUsd: 32,
      priceLabel: '$22/mo',
      freeDocLimit: 5,
      freeStaffLimit: 1
    });
  }

  if (path === '/webhooks/paddle' && method === 'POST') {
    const rawBody = await request.text();
    const secret = (env.PADDLE_WEBHOOK_SECRET || '').trim();
    if (!secret) {
      return err('Paddle webhook secret not configured.', 503);
    }
    const sigHeader = request.headers.get('Paddle-Signature') || '';
    const valid = await verifyPaddleSignature(rawBody, sigHeader, secret);
    if (!valid) {
      return err('Invalid Paddle webhook signature.', 401);
    }
    let evt;
    try { evt = JSON.parse(rawBody); } catch { return err('Invalid JSON.', 400); }
    const eventType = String(evt?.event_type || '');
    const data = evt?.data || {};
    const customData = data?.custom_data || {};
    let companyId = Number(customData.company_id || 0) || null;
    const customerEmail = String(customData.user_email || data?.customer?.email || '').trim().toLowerCase();

    if (!companyId && customerEmail) {
      const comp = await env.DB.prepare(
        'SELECT id FROM companies WHERE LOWER(alert_email) = ? LIMIT 1'
      ).bind(customerEmail).first();
      if (comp) companyId = comp.id;
      else {
        const usr = await env.DB.prepare(
          'SELECT company_id FROM users WHERE LOWER(email) = ? LIMIT 1'
        ).bind(customerEmail).first();
        if (usr) companyId = usr.company_id;
      }
    }

    if (companyId) {
      const status = String(data?.status || '').toLowerCase();
      if (
        eventType === 'transaction.completed' ||
        eventType === 'subscription.activated' ||
        (eventType === 'subscription.updated' && (status === 'active' || status === 'trialing'))
      ) {
        const vaultPid = (env.PADDLE_VAULT_PRICE_ID || '').trim();
        const itemsArr = Array.isArray(data?.items) ? data.items : [];
        const isVault = vaultPid && itemsArr.some(it => String(it?.price?.id || it?.price_id || '') === vaultPid);
        await env.DB.prepare(
          "UPDATE companies SET plan = ?, item_limit = 9999, employee_limit = 999 WHERE id = ?"
        ).bind(isVault ? 'vault' : 'pro', companyId).run();
      } else if (eventType === 'subscription.canceled') {
        await env.DB.prepare(
          "UPDATE companies SET plan = 'free', item_limit = 5, employee_limit = 1 WHERE id = ?"
        ).bind(companyId).run();
      }
    }
    return json({ ok: true, received: eventType });
  }



  if (path === '/billing/early-access' && method === 'POST') {
    const auth = await requireAuth(request, env);
    if (!auth) return err('Please sign in first.', 401);
    const body = await readJson(request);
    const plan = String(body.plan || 'vault').slice(0, 32);
    await logAudit(env, auth.company_id, null, auth.email || auth.name, 'EARLY_ACCESS_REQUEST', `Requested ${plan} plan (5 GB Cloud Vault)`);
    await notify(env, auth.company_id, null, 'info', 'Early Access Requested', `You are on the list for Pro + Vault ($32/mo · 5 GB Cloud Storage). We will activate it within 1 week of launch.`);
    return json({ ok: true, message: 'Early access request saved! We will notify you on email.' });
  }

  // ── AUTH ──
  if (path === '/auth/signup' && method === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isLoginBlocked(ip)) return err('Too many attempts. Wait 5 minutes.', 429);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const companyName = String(b.company_name || '').trim();
    const name = String(b.name || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!companyName || !name || !email || password.length < 6) return err('Fill all fields (password min 6 chars).', 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err('Enter a valid email address.', 400);

    const dup = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first();
    if (dup) return err('Account with this email already exists.', 409);

    const hasEmailProvider = Boolean(env.BREVO_API_KEY || env.RESEND_API_KEY);
    const requireOtp = hasEmailProvider;

    const salt = randomToken(16);
    const pwHash = await hashPassword(password, salt);

    if (requireOtp) {
      const code = makeOtpCode();
      const exp = Date.now() + 600000;
      const payloadObj = { purpose: 'signup', email, companyName, name, pwHash, salt, exp };
      const payloadB64 = btoa(unescape(encodeURIComponent(JSON.stringify(payloadObj))));
      const sig = await signOtpPayload(env, `${payloadB64}.${code}`);
      const sent = await sendOtpEmail(env, email, code, 'signup');
      if (sent.ok) {
        return json({ ok: true, otp_required: true, purpose: 'signup', email, challenge: `${payloadB64}.${sig}` });
      }
      return err(`Could not send OTP email: ${sent.error}`, 502);
    }

    const comp = await env.DB.prepare(
      `INSERT INTO companies (name, plan, item_limit, employee_limit, alert_email) VALUES (?, 'free', 5, 1, ?)`
    ).bind(companyName, email).run();
    const companyId = comp.meta.last_row_id;
    const u = await env.DB.prepare(
      `INSERT INTO users (company_id, name, email, password_hash, password_salt, role) VALUES (?, ?, ?, ?, ?, 'admin')`
    ).bind(companyId, name, email, pwHash, salt).run();
    const userId = u.meta.last_row_id;
    await seedCompanyDefaults(env, companyId);
    const token = randomToken(24);
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    await env.DB.prepare(`INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, userId, companyId, expires).run();
    clearLoginFails(ip);
    return json({
      ok: true, role_mode: 'admin',
      user: { id: userId, company_id: companyId, name, email, role: 'admin', company_name: companyName, plan: 'free', item_limit: 5, employee_limit: 1, alert_email: email, reminder_days: '30,7,2,1', escalation_days: 7 }
    }, 200, { 'Set-Cookie': `rp_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
  }

  if (path === '/auth/login' && method === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isLoginBlocked(ip)) return err('Too many failed attempts. Wait 5 minutes.', 429);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const identifier = String(b.email || b.username || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!identifier || !password) return err('Enter your Email / ID and password.', 400);

    // 1. Check Organization Admin (users table)
    const user = await env.DB.prepare(
      `SELECT u.id, u.company_id, u.name, u.email, u.role, u.password_hash, u.password_salt,
              c.name AS company_name, c.plan, c.item_limit, c.employee_limit, c.alert_email, c.reminder_days, c.escalation_days
       FROM users u JOIN companies c ON c.id = u.company_id WHERE LOWER(u.email) = ? OR LOWER(u.name) = ?`
    ).bind(identifier, identifier).first();
    if (user) {
      const check = await hashPassword(password, user.password_salt);
      if (safeEqual(check, user.password_hash)) {
        const hasEmailProvider = Boolean(env.BREVO_API_KEY || env.RESEND_API_KEY);
        const trusted = await isTrustedDevice(request, env, user.id);
        const requireOtp = hasEmailProvider && !trusted;
        if (requireOtp) {
          const code = makeOtpCode();
          const exp = Date.now() + 600000;
          const payloadObj = { purpose: 'login', userId: user.id, companyId: user.company_id, email: user.email, exp };
          const payloadB64 = btoa(unescape(encodeURIComponent(JSON.stringify(payloadObj))));
          const sig = await signOtpPayload(env, `${payloadB64}.${code}`);
          const sent = await sendOtpEmail(env, user.email, code, 'login');
          if (!sent.ok) return err(`Could not send OTP email: ${sent.error}`, 502);
          clearLoginFails(ip);
          return json({ ok: true, otp_required: true, purpose: 'login', email: user.email, challenge: `${payloadB64}.${sig}` });
        }
        const token = randomToken(24);
        const expires = new Date(Date.now() + 30 * 86400000).toISOString();
        await env.DB.prepare(`INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, user.id, user.company_id, expires).run();
        const { password_hash, password_salt, ...safeUser } = user;
        clearLoginFails(ip);
        return json({ ok: true, role_mode: 'admin', user: safeUser }, 200, { 'Set-Cookie': `rp_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
      }
    }

    // 2. Auto-check Staff / Vendor Portal (employees table, supports PBKDF2 hash & legacy)
    const empCand = await env.DB.prepare(
      `SELECT e.*, c.name AS company_name FROM employees e JOIN companies c ON c.id = e.company_id
       WHERE LOWER(e.name) = ? OR LOWER(e.portal_username) = ? OR LOWER(e.email) = ? LIMIT 1`
    ).bind(identifier, identifier, identifier).first();
    const empOk = empCand && await verifyPortalPassword(password, empCand.portal_password);
    const emp = empOk ? empCand : null;
    if (emp) {
      const sig = (await hashPassword(`${emp.id}:${emp.portal_password || ''}`, 'rp-portal-salt-v5')).slice(0, 24);
      const token = `pt_${emp.id}.${sig}`;
      const [itemsRes, holsRes] = await Promise.all([
        env.DB.prepare(`SELECT id, title, category, entity_name, expiry_date, notice_date, grace_date, deadline_type, status FROM items WHERE company_id = ? AND employee_id = ? ORDER BY expiry_date ASC`).bind(emp.company_id, emp.id).all(),
        env.DB.prepare(`SELECT id, title, start_date, end_date, notes FROM holidays WHERE company_id = ? ORDER BY start_date ASC`).bind(emp.company_id).all(),
      ]);
      clearLoginFails(ip);
      return json({
        ok: true, role_mode: 'portal', token,
        profile: { id: emp.id, name: emp.name, type: emp.type, company_name: emp.company_name, portal_username: emp.portal_username || makePortalUsername(emp.name) },
        items: itemsRes.results || [],
        holidays: holsRes.results || [],
      });
    }

    recordLoginFail(ip);
    return err('Invalid Email / ID or password.', 401);
  }


  if (path === '/auth/verify-otp' && method === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isLoginBlocked(ip)) return err('Too many failed attempts. Wait 5 minutes.', 429);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const challenge = String(b.challenge || '').trim();
    const code = String(b.code || '').trim();
    if (!challenge.includes('.') || !/^\d{6}$/.test(code)) {
      recordLoginFail(ip);
      return err('Enter the 6-digit code from your email.', 400);
    }
    const dot = challenge.indexOf('.');
    const payloadB64 = challenge.slice(0, dot);
    const givenSig = challenge.slice(dot + 1);
    const expectedSig = await signOtpPayload(env, `${payloadB64}.${code}`);
    if (!safeEqual(givenSig, expectedSig)) {
      recordLoginFail(ip);
      return err('Invalid OTP code.', 401);
    }
    let payload = null;
    try { payload = JSON.parse(decodeURIComponent(escape(atob(payloadB64)))); } catch { return err('Invalid OTP challenge.', 400); }
    if (!payload || Date.now() > Number(payload.exp || 0)) {
      return err('OTP code expired. Please request a new one.', 401);
    }

    clearLoginFails(ip);
    const token = randomToken(24);
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();

    if (payload.purpose === 'signup') {
      const dup = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(payload.email).first();
      if (dup) return err('Account already exists. Please sign in.', 409);
      const comp = await env.DB.prepare(
        `INSERT INTO companies (name, plan, item_limit, employee_limit, alert_email) VALUES (?, 'free', 5, 1, ?)`
      ).bind(payload.companyName, payload.email).run();
      const companyId = comp.meta.last_row_id;
      const u = await env.DB.prepare(
        `INSERT INTO users (company_id, name, email, password_hash, password_salt, role) VALUES (?, ?, ?, ?, ?, 'admin')`
      ).bind(companyId, payload.name, payload.email, payload.pwHash, payload.salt).run();
      const userId = u.meta.last_row_id;
      await seedCompanyDefaults(env, companyId);
      await env.DB.prepare(`INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, userId, companyId, expires).run();
      const devCookie = await makeTrustedDeviceCookie(env, userId);
      const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      h.append('Set-Cookie', `rp_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
      h.append('Set-Cookie', devCookie);
      return new Response(JSON.stringify({
        ok: true, role_mode: 'admin',
        user: { id: userId, company_id: companyId, name: payload.name, email: payload.email, role: 'admin', company_name: payload.companyName, plan: 'free', item_limit: 5, employee_limit: 1, alert_email: payload.email, reminder_days: '30,7,2,1', escalation_days: 7 }
      }), { status: 200, headers: h });
    }

    if (payload.purpose === 'login') {
      const user = await env.DB.prepare(
        `SELECT u.id, u.company_id, u.name, u.email, u.role,
                c.name AS company_name, c.plan, c.item_limit, c.employee_limit, c.alert_email, c.reminder_days, c.escalation_days
         FROM users u JOIN companies c ON c.id = u.company_id WHERE u.id = ? AND u.company_id = ?`
      ).bind(payload.userId, payload.companyId).first();
      if (!user) return err('Account not found.', 404);
      await env.DB.prepare(`INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, user.id, user.company_id, expires).run();
      const devCookie = await makeTrustedDeviceCookie(env, user.id);
      const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      h.append('Set-Cookie', `rp_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
      h.append('Set-Cookie', devCookie);
      return new Response(JSON.stringify({ ok: true, role_mode: 'admin', user }), { status: 200, headers: h });
    }

    return err('Unknown OTP purpose.', 400);
  }


  if (path === '/auth/forgot-password' && method === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isLoginBlocked(ip)) return err('Too many attempts. Wait 5 minutes.', 429);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const email = String(b.email || '').trim().toLowerCase();
    if (!email) return err('Enter your registered email.', 400);
    if (!env.BREVO_API_KEY && !env.RESEND_API_KEY) {
      return err('Email service not configured yet. Add BREVO_API_KEY in Cloudflare Secrets.', 503);
    }
    const user = await env.DB.prepare(`SELECT id, company_id, email FROM users WHERE LOWER(email) = ?`).bind(email).first();
    if (!user) return err('No workspace account found with this email.', 404);

    const code = makeOtpCode();
    const exp = Date.now() + 600000;
    const payloadObj = { purpose: 'reset', userId: user.id, companyId: user.company_id, email: user.email, exp };
    const payloadB64 = btoa(unescape(encodeURIComponent(JSON.stringify(payloadObj))));
    const sig = await signOtpPayload(env, `${payloadB64}.${code}`);
    const sent = await sendOtpEmail(env, user.email, code, 'reset');
    if (!sent.ok) return err(`Could not send OTP: ${sent.error}`, 502);
    return json({ ok: true, otp_required: true, email: user.email, challenge: `${payloadB64}.${sig}` });
  }

  if (path === '/auth/reset-password' && method === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isLoginBlocked(ip)) return err('Too many failed attempts. Wait 5 minutes.', 429);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const challenge = String(b.challenge || '').trim();
    const code = String(b.code || '').trim();
    const newPassword = String(b.new_password || '');
    if (!challenge.includes('.') || !/^\d{6}$/.test(code) || newPassword.length < 6) {
      recordLoginFail(ip);
      return err('Enter 6-digit code and a new password (min 6 chars).', 400);
    }
    const dot = challenge.indexOf('.');
    const payloadB64 = challenge.slice(0, dot);
    const givenSig = challenge.slice(dot + 1);
    const expectedSig = await signOtpPayload(env, `${payloadB64}.${code}`);
    if (!safeEqual(givenSig, expectedSig)) {
      recordLoginFail(ip);
      return err('Invalid OTP code.', 401);
    }
    let payload = null;
    try { payload = JSON.parse(decodeURIComponent(escape(atob(payloadB64)))); } catch { return err('Invalid OTP challenge.', 400); }
    if (!payload || payload.purpose !== 'reset' || Date.now() > Number(payload.exp || 0)) {
      return err('OTP expired. Request a new code.', 401);
    }
    const salt = randomToken(16);
    const pwHash = await hashPassword(newPassword, salt);
    await env.DB.prepare(`UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ? AND company_id = ?`).bind(pwHash, salt, payload.userId, payload.companyId).run();
    // Revoke old sessions & issue fresh session + trusted device cookie
    await env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(payload.userId).run();
    const user = await env.DB.prepare(
      `SELECT u.id, u.company_id, u.name, u.email, u.role,
              c.name AS company_name, c.plan, c.item_limit, c.employee_limit, c.alert_email, c.reminder_days, c.escalation_days
       FROM users u JOIN companies c ON c.id = u.company_id WHERE u.id = ? AND u.company_id = ?`
    ).bind(payload.userId, payload.companyId).first();
    const token = randomToken(24);
    const expires = new Date(Date.now() + 30 * 86400000).toISOString();
    await env.DB.prepare(`INSERT INTO sessions (token, user_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, user.id, user.company_id, expires).run();
    const devCookie = await makeTrustedDeviceCookie(env, user.id);
    const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', `rp_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`);
    h.append('Set-Cookie', devCookie);
    clearLoginFails(ip);
    return new Response(JSON.stringify({ ok: true, role_mode: 'admin', user }), { status: 200, headers: h });
  }

  if (path === '/auth/logout' && method === 'POST') {
    const token = getBearer(request);
    if (token) await env.DB.prepare(`DELETE FROM sessions WHERE token = ?`).bind(token).run();
    const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', 'rp_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    h.append('Set-Cookie', 'rp_trusted_dev=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h });
  }

  // ── PUBLIC MAGIC LINK (SUBMISSION GOES TO APPROVAL QUEUE!) ──
  if (path.startsWith('/magic/') && method === 'GET') {
    const token = segments[1];
    const link = await env.DB.prepare(
      `SELECT m.token, m.expires_at, m.used_at, i.id AS item_id, i.title, i.category, i.entity_name, i.expiry_date, c.name AS company_name
       FROM magic_links m JOIN items i ON i.id = m.item_id JOIN companies c ON c.id = m.company_id
       WHERE m.token = ? AND m.expires_at > datetime('now')`
    ).bind(token).first();
    if (!link) return err('Upload link is invalid or expired.', 404);
    return json({ ok: true, link });
  }

  if (path.startsWith('/magic/') && method === 'POST') {
    const token = segments[1];
    const link = await env.DB.prepare(
      `SELECT m.token, m.item_id, m.company_id, m.used_at, i.title
       FROM magic_links m JOIN items i ON i.id = m.item_id
       WHERE m.token = ? AND m.expires_at > datetime('now')`
    ).bind(token).first();
    if (!link) return err('Upload link is invalid or expired.', 404);
    if (link.used_at) return err('This upload link was already used.', 409);

    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const newExpiry = String(b.expiry_date || '').trim();
    const submittedBy = String(b.uploader_name || 'Vendor / Staff').trim();
    const fileName = b.file_name ? String(b.file_name).trim() : null;
    const notes = String(b.notes || '').trim();
    if (!isValidDate(newExpiry)) return err('Valid expiry date (YYYY-MM-DD) required.', 400);

    await env.DB.prepare(
      `INSERT INTO approvals (company_id, item_id, submitted_by, new_expiry_date, file_name, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`
    ).bind(link.company_id, link.item_id, submittedBy, newExpiry, fileName, notes).run();

    await env.DB.prepare(`UPDATE magic_links SET used_at = datetime('now') WHERE token = ?`).bind(token).run();
    await logAudit(env, link.company_id, link.item_id, submittedBy, 'APPROVAL_SUBMITTED', `Renewal submitted for review -> ${newExpiry}`);
    await notify(env, link.company_id, link.item_id, 'uploaded', `Review Needed: ${link.title}`, `${submittedBy} submitted new expiry ${newExpiry}. Approve in queue.`);
    return json({ ok: true, message: 'Submitted for manager approval.' });
  }

  if (path === '/cron/reminders' && (method === 'POST' || method === 'GET')) {
    const secret = request.headers.get('X-Cron-Secret') || new URL(request.url).searchParams.get('secret') || '';
    if (env.CRON_SECRET && secret !== env.CRON_SECRET) return err('Unauthorized.', 401);
    return json(await runDailyReminders(env));
  }

  // ── STAFF / VENDOR SELF-SERVICE PORTAL ──
  if (path === '/portal/login' && method === 'POST') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const idInput = String(b.username || '').trim().toLowerCase();
    const pw = String(b.password || '').trim();
    if (!idInput || !pw) return err('Enter your Name/ID and password.', 400);
    const emp = await env.DB.prepare(
      `SELECT e.*, c.name AS company_name FROM employees e JOIN companies c ON c.id = e.company_id
       WHERE (LOWER(e.name) = ? OR LOWER(e.portal_username) = ? OR LOWER(e.email) = ?) AND e.portal_password = ? LIMIT 1`
    ).bind(idInput, idInput, idInput, pw).first();
    if (!emp) return err('Invalid Name/ID or password.', 401);
    const sig = (await hashPassword(`${emp.id}:${emp.portal_password || ''}`, 'rp-portal-salt-v5')).slice(0, 24);
    const token = `pt_${emp.id}.${sig}`;
    const [itemsRes, holsRes] = await Promise.all([
      env.DB.prepare(`SELECT id, title, category, entity_name, expiry_date, notice_date, grace_date, deadline_type, status FROM items WHERE company_id = ? AND employee_id = ? ORDER BY expiry_date ASC`).bind(emp.company_id, emp.id).all(),
      env.DB.prepare(`SELECT id, title, start_date, end_date, notes FROM holidays WHERE company_id = ? ORDER BY start_date ASC`).bind(emp.company_id).all(),
    ]);
    return json({ ok: true, token, profile: { id: emp.id, name: emp.name, type: emp.type, company_name: emp.company_name, portal_username: emp.portal_username || makePortalUsername(emp.name) }, items: itemsRes.results || [], holidays: holsRes.results || [] });
  }

  if (path === '/portal/me' && method === 'GET') {
    const emp = await requirePortalAuth(request, env);
    if (!emp) return err('Portal session expired. Please sign in.', 401);
    const [itemsRes, holsRes] = await Promise.all([
      env.DB.prepare(`SELECT id, title, category, entity_name, expiry_date, notice_date, grace_date, deadline_type, status FROM items WHERE company_id = ? AND employee_id = ? ORDER BY expiry_date ASC`).bind(emp.company_id, emp.id).all(),
      env.DB.prepare(`SELECT id, title, start_date, end_date, notes FROM holidays WHERE company_id = ? ORDER BY start_date ASC`).bind(emp.company_id).all(),
    ]);
    return json({ ok: true, profile: { id: emp.id, name: emp.name, type: emp.type, company_name: emp.company_name, portal_username: emp.portal_username || makePortalUsername(emp.name) }, items: itemsRes.results || [], holidays: holsRes.results || [] });
  }

  if (path === '/portal/submit-renewal' && method === 'POST') {
    const emp = await requirePortalAuth(request, env);
    if (!emp) return err('Portal session expired.', 401);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const itemId = parseInt(b.item_id, 10);
    const newExpiry = String(b.expiry_date || '').trim();
    if (!itemId || !isValidDate(newExpiry)) return err('Valid document and expiry date required.', 400);
    const item = await env.DB.prepare(`SELECT id, title, expiry_date, file_name FROM items WHERE id = ? AND company_id = ? AND employee_id = ?`).bind(itemId, emp.company_id, emp.id).first();
    if (!item) return err('Document not assigned to you.', 404);
    if (b.file_name && item.file_name && String(b.file_name).trim().toLowerCase() === String(item.file_name).trim().toLowerCase()) {
      return err(`Same file detected ("${b.file_name}"). Please upload the NEW renewed document.`, 409);
    }
    if (newExpiry <= item.expiry_date) {
      return err(`Same or older expiry date (${newExpiry}). Must be newer than current expiry (${item.expiry_date}).`, 409);
    }
    await env.DB.prepare(
      `INSERT INTO approvals (company_id, item_id, submitted_by, new_expiry_date, file_name, notes, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')`
    ).bind(emp.company_id, item.id, `${emp.name} (Portal)`, newExpiry, b.file_name || null, String(b.notes || '')).run();
    await notify(env, emp.company_id, item.id, 'uploaded', `Portal Renewal: ${item.title}`, `${emp.name} submitted new expiry ${newExpiry} for approval.`);
    await logAudit(env, emp.company_id, item.id, emp.name, 'PORTAL_RENEWAL_SUBMITTED', `${item.title} -> ${newExpiry}`);
    return json({ ok: true, message: 'Submitted for admin approval.' });
  }

  if (path === '/portal/change-password' && method === 'POST') {
    const emp = await requirePortalAuth(request, env);
    if (!emp) return err('Portal session expired.', 401);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const oldPw = String(emp.portal_password || '');
    const newPw = String(b.new_password || '').trim();
    if (newPw.length < 4) return err('New password must be at least 4 characters.', 400);
    const changeNote = `Changed from "${oldPw}" to "${newPw}" on ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    await env.DB.prepare(
      `UPDATE employees SET portal_password = ?, password_note = ?, password_updated_at = datetime('now') WHERE id = ? AND company_id = ?`
    ).bind(newPw, changeNote, emp.id, emp.company_id).run();
    await notify(env, emp.company_id, null, 'system', `Password Updated: ${emp.name}`, `${emp.type} "${emp.name}" changed portal password (${oldPw} -> ${newPw}).`);
    await logAudit(env, emp.company_id, null, emp.name, 'PORTAL_PASSWORD_CHANGED', changeNote);
    const sig = (await hashPassword(`${emp.id}:${newPw}`, 'rp-portal-salt-v5')).slice(0, 24);
    return json({ ok: true, token: `pt_${emp.id}.${sig}` });
  }

  // ── AUTHENTICATED ROUTES ──
  const auth = await requireAuth(request, env);
  if (!auth) return err('Please sign in.', 401);

  if (path === '/auth/me' && method === 'GET') return json({ ok: true, user: auth });

  // Bootstrap all workspace data in 1 fast call
  if (path === '/bootstrap' && method === 'GET') {
    const [it, cat, br, emp, app, nt, au, hol] = await Promise.all([
      env.DB.prepare(`SELECT * FROM items WHERE company_id = ? ORDER BY expiry_date ASC`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM categories WHERE company_id = ? ORDER BY name ASC`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM branches WHERE company_id = ? ORDER BY name ASC`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM employees WHERE company_id = ? ORDER BY name ASC`).bind(auth.company_id).all(),
      env.DB.prepare(
        `SELECT a.*, i.title AS item_title, i.expiry_date AS current_expiry, i.category
         FROM approvals a JOIN items i ON i.id = a.item_id
         WHERE a.company_id = ? ORDER BY CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END, a.created_at DESC LIMIT 60`
      ).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM notifications WHERE company_id = ? ORDER BY created_at DESC LIMIT 40`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM audit_logs WHERE company_id = ? ORDER BY created_at DESC LIMIT 80`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT * FROM holidays WHERE company_id = ? ORDER BY start_date ASC`).bind(auth.company_id).all(),
    ]);
    return json({
      ok: true,
      user: auth,
      items: it.results || [],
      categories: cat.results || [],
      branches: br.results || [],
      employees: emp.results || [],
      approvals: app.results || [],
      notifications: nt.results || [],
      auditLogs: au.results || [],
      holidays: hol.results || [],
    });
  }

  // Calendar .ics export (free Google/Outlook/Apple sync)
  if (path === '/calendar.ics' && method === 'GET') {
    const rows = await env.DB.prepare(`SELECT title, category, entity_name, expiry_date FROM items WHERE company_id = ?`).bind(auth.company_id).all();
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//RenewPing//Compliance Tracker//EN',
      `X-WR-CALNAME:${escapeIcs(auth.company_name)} Renewals`,
    ];
    for (const r of rows.results || []) {
      const dt = String(r.expiry_date || '').replace(/-/g, '');
      if (dt.length !== 8) continue;
      lines.push(
        'BEGIN:VEVENT',
        `UID:${dt}-${Math.random().toString(36).slice(2)}@renewping`,
        `DTSTART;VALUE=DATE:${dt}`,
        `DTEND;VALUE=DATE:${dt}`,
        `SUMMARY:${escapeIcs(`${r.title} (${r.category})`)}`,
        `DESCRIPTION:${escapeIcs(`Entity: ${r.entity_name || 'N/A'} — Tracked in RenewPing`)}`,
        'END:VEVENT'
      );
    }
    lines.push('END:VCALENDAR');
    return new Response(lines.join('\r\n'), {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="renewping-calendar.ics"',
      },
    });
  }

  // Settings
  if (path === '/settings' && method === 'PUT') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    await env.DB.prepare(
      `UPDATE companies SET name = ?, alert_email = ?, reminder_days = ?, escalation_days = ? WHERE id = ?`
    ).bind(
      String(b.company_name || auth.company_name).trim(),
      String(b.alert_email || '').trim(),
      String(b.reminder_days || '30,7,2,1').trim(),
      parseInt(b.escalation_days ?? 7, 10) || 7,
      auth.company_id
    ).run();
    await logAudit(env, auth.company_id, null, auth.name, 'SETTINGS_UPDATED', `Alerts -> ${b.alert_email || 'default'}`);
    return json({ ok: true });
  }

  // Categories CRUD
  if (path === '/categories' && method === 'POST') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const name = String(b.name || '').trim();
    const color = /^#[0-9a-fA-F]{6}$/.test(b.color || '') ? b.color : '#059669';
    if (!name) return err('Category name required.', 400);
    const res = await env.DB.prepare(`INSERT INTO categories (company_id, name, color) VALUES (?, ?, ?)`).bind(auth.company_id, name, color).run();
    await logAudit(env, auth.company_id, null, auth.name, 'CATEGORY_CREATED', name);
    return json({ ok: true, id: res.meta.last_row_id, name, color }, 201);
  }
  if (segments[0] === 'categories' && segments[1] && method === 'DELETE') {
    const _id = safeId(segments[1]); if (!_id) return err('Invalid ID.', 400);
    await env.DB.prepare(`DELETE FROM categories WHERE id = ? AND company_id = ?`).bind(_id, auth.company_id).run();
    return json({ ok: true });
  }

  // Branches CRUD
  if (path === '/branches' && method === 'POST') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const name = String(b.name || '').trim();
    const location = String(b.location || '').trim();
    if (!name) return err('Branch name required.', 400);
    const res = await env.DB.prepare(`INSERT INTO branches (company_id, name, location) VALUES (?, ?, ?)`).bind(auth.company_id, name, location).run();
    await logAudit(env, auth.company_id, null, auth.name, 'BRANCH_CREATED', name);
    return json({ ok: true, id: res.meta.last_row_id, name, location }, 201);
  }
  if (segments[0] === 'branches' && segments[1] && method === 'DELETE') {
    const _id = safeId(segments[1]); if (!_id) return err('Invalid ID.', 400);
    await env.DB.prepare(`DELETE FROM branches WHERE id = ? AND company_id = ?`).bind(_id, auth.company_id).run();
    return json({ ok: true });
  }

  // Employees / Vendors CRUD (with plan limit enforcement)
  if (path === '/employees' && method === 'POST') {
    const cntRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM employees WHERE company_id = ?`).bind(auth.company_id).first();
    if ((cntRow?.cnt || 0) >= auth.employee_limit) {
      return err(`Free plan limit: ${auth.employee_limit} staff/vendor slot. Upgrade to Pro for unlimited.`, 402);
    }
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const name = String(b.name || '').trim();
    if (!name) return err('Name required.', 400);
    const pUser = makePortalUsername(name);
    const pPass = makePortalPassword();
    const res = await env.DB.prepare(
      `INSERT INTO employees (company_id, name, role_title, email, phone, branch_name, type, portal_username, portal_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      auth.company_id, name, String(b.role_title || '').trim(), String(b.email || '').trim(),
      String(b.phone || '').trim(), String(b.branch_name || '').trim(), String(b.type || 'Employee'),
      pUser, pPass
    ).run();
    await logAudit(env, auth.company_id, null, auth.name, 'EMPLOYEE_ADDED', `${name} (${b.type || 'Employee'}) · Portal ID: ${pUser}`);
    return json({ ok: true, id: res.meta.last_row_id, portal_username: pUser, portal_password: pPass }, 201);
  }
  if (segments[0] === 'employees' && segments[1] && method === 'DELETE') {
    const _id = safeId(segments[1]); if (!_id) return err('Invalid ID.', 400);
    await env.DB.prepare(`DELETE FROM employees WHERE id = ? AND company_id = ?`).bind(_id, auth.company_id).run();
    return json({ ok: true });
  }

  // Items Bulk CSV Import (auto-creates missing categories, branches & staff within plan limits)
  if (path === '/items/bulk' && method === 'POST') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const [cntRow, catRows, brRows, empRows] = await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM items WHERE company_id = ?`).bind(auth.company_id).first(),
      env.DB.prepare(`SELECT id, name FROM categories WHERE company_id = ?`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT id, name FROM branches WHERE company_id = ?`).bind(auth.company_id).all(),
      env.DB.prepare(`SELECT id, name FROM employees WHERE company_id = ?`).bind(auth.company_id).all(),
    ]);
    let currentCount = cntRow?.cnt || 0;
    const catSet = new Set((catRows.results || []).map((c) => c.name.toLowerCase()));
    const brSet = new Set((brRows.results || []).map((x) => x.name.toLowerCase()));
    const empMap = new Map((empRows.results || []).map((e) => [e.name.toLowerCase(), e.id]));
    let empCount = empMap.size;

    let imported = 0, skipped = 0, createdBranches = 0, createdCategories = 0, createdEmployees = 0, empLimitSkipped = 0;

    for (const r of rows.slice(0, 200)) {
      if (currentCount >= auth.item_limit) { skipped++; continue; }
      const title = String(r.title || '').trim();
      const expiry = String(r.expiry_date || '').trim();
      if (!title || !isValidDate(expiry)) { skipped++; continue; }

      const catName = String(r.category || 'License').trim();
      if (catName && !catSet.has(catName.toLowerCase())) {
        await env.DB.prepare(`INSERT INTO categories (company_id, name, color) VALUES (?, ?, '#059669')`).bind(auth.company_id, catName).run();
        catSet.add(catName.toLowerCase());
        createdCategories++;
      }

      const brName = String(r.branch_name || '').trim();
      if (brName && !brSet.has(brName.toLowerCase())) {
        await env.DB.prepare(`INSERT INTO branches (company_id, name, location) VALUES (?, ?, '')`).bind(auth.company_id, brName).run();
        brSet.add(brName.toLowerCase());
        createdBranches++;
      }

      const dupCheck = await env.DB.prepare(
        `SELECT id FROM items WHERE company_id = ? AND LOWER(title) = LOWER(?) AND LOWER(COALESCE(entity_name,'')) = LOWER(?) AND expiry_date = ? LIMIT 1`
      ).bind(auth.company_id, title, String(r.entity_name || ''), expiry).first();
      if (dupCheck) { skipped++; continue; }

      let empId = null;
      const staffName = String(r.staff_name || r.employee_name || r.vendor_name || r.owner_name || '').trim();
      if (staffName) {
        const key = staffName.toLowerCase();
        if (empMap.has(key)) {
          empId = empMap.get(key);
        } else if (empCount < auth.employee_limit) {
          const isVendor = /(transport|logistics|llc|inc|ltd|pvt|corp|company|enterprises|traders|services|agency|motors|suppliers)/i.test(staffName) || Boolean(r.vendor_name);
          const eType = isVendor ? 'Vendor' : 'Employee';
          const er = await env.DB.prepare(
            `INSERT INTO employees (company_id, name, email, branch_name, type, portal_username, portal_password) VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).bind(auth.company_id, staffName, String(r.owner_email || ''), brName, eType, makePortalUsername(staffName), makePortalPassword()).run();
          empId = er.meta.last_row_id;
          empMap.set(key, empId);
          empCount++;
          createdEmployees++;
        } else {
          empLimitSkipped++;
        }
      }

      const notice = isValidDate(r.notice_date) ? r.notice_date : null;
      const grace = isValidDate(r.grace_date) ? r.grace_date : null;
      await env.DB.prepare(
        `INSERT INTO items (company_id, title, category, branch_name, entity_name, employee_id, owner_email, notice_date, expiry_date, grace_date, renewal_cost, deadline_type, notes, custom_fields_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        auth.company_id, title, catName || 'License', brName,
        String(r.entity_name || ''), empId, String(r.owner_email || ''), notice, expiry, grace,
        Number(r.renewal_cost || 0), String(r.deadline_type || '').toLowerCase() === 'soft' ? 'soft' : 'hard',
        String(r.notes || ''), '[]'
      ).run();
      imported++;
      currentCount++;
    }
    await logAudit(env, auth.company_id, null, auth.name, 'BULK_IMPORT', `Imported ${imported}, skipped ${skipped}, +${createdBranches} branches, +${createdCategories} cats, +${createdEmployees} staff`);
    return json({ ok: true, imported, skipped, created_branches: createdBranches, created_categories: createdCategories, created_employees: createdEmployees, emp_limit_skipped: empLimitSkipped });
  }

  // Items Create
  if (path === '/items' && method === 'POST') {
    const cntRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM items WHERE company_id = ?`).bind(auth.company_id).first();
    if ((cntRow?.cnt || 0) >= auth.item_limit) return err(`Free plan limit reached (${auth.item_limit} documents). Upgrade to Pro for unlimited.`, 402);

    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const title = String(b.title || '').trim();
    const expiry = String(b.expiry_date || '').trim();
    if (!title || !isValidDate(expiry)) return err('Title and valid expiry date required.', 400);

    const catRes = await resolveOrCreateCategory(env, auth, b.category);
    const holderRes = await resolveOrCreateHolder(
      env, auth, b.employee_id, b.holder_name, b.holder_type, b.branch_name, b.owner_email
    );
    const dtype = b.deadline_type === 'soft' ? 'soft' : 'hard';
    const res = await env.DB.prepare(
      `INSERT INTO items (company_id, title, category, branch_name, entity_name, employee_id, owner_email, notice_date, expiry_date, grace_date, deadline_type, renewal_cost, reminder_days, checklist_json, custom_fields_json, file_name, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      auth.company_id, title, catRes.name, String(b.branch_name || ''),
      String(b.entity_name || ''), holderRes.empId,
      String(b.owner_email || ''), isValidDate(b.notice_date) ? b.notice_date : null, expiry,
      isValidDate(b.grace_date) ? b.grace_date : null, dtype,
      Number(b.renewal_cost || 0), String(b.reminder_days || auth.reminder_days || '30,7,2,1'),
      JSON.stringify(Array.isArray(b.checklist) ? b.checklist : []),
      JSON.stringify(Array.isArray(b.custom_fields) ? b.custom_fields : []),
      b.file_name ? String(b.file_name) : null, String(b.notes || '')
    ).run();

    const itemId = res.meta.last_row_id;
    await logAudit(env, auth.company_id, itemId, auth.name, 'ITEM_CREATED', `${title} (due ${expiry})`);
    const alert = await maybeInstantNotify(
      env, auth.company_id, itemId, title, String(b.category || 'License'),
      String(b.entity_name || ''), String(b.branch_name || ''), expiry, dtype
    );
    return json({ ok: true, id: itemId, alert, holder: holderRes, category: catRes }, 201);
  }

  // Items Sub-routes
  if (segments[0] === 'items' && segments[1]) {
    const itemId = safeId(segments[1]); if (!itemId) return err('Invalid item ID.', 400);
    if (Number.isNaN(itemId)) return err('Invalid ID.', 400);

    if (segments[2] === 'history' && method === 'GET') {
      const rows = await env.DB.prepare(
        `SELECT * FROM item_history WHERE item_id = ? AND company_id = ? ORDER BY created_at DESC`
      ).bind(itemId, auth.company_id).all();
      return json({ ok: true, history: rows.results || [] });
    }

    if (segments[2] === 'renew' && method === 'POST') {
      const existing = await env.DB.prepare(`SELECT * FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      if (!existing) return err('Item not found.', 404);
      const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
      const newExpiry = String(b.new_expiry_date || '').trim();
      if (!isValidDate(newExpiry)) return err('Valid new expiry date required.', 400);
      if (b.file_name && existing.file_name && String(b.file_name).trim().toLowerCase() === String(existing.file_name).trim().toLowerCase()) {
        return err(`Same file detected ("${b.file_name}"). Please upload the NEW renewed certificate.`, 409);
      }
      if (newExpiry <= existing.expiry_date) {
        return err(`Same or older expiry date (${newExpiry}). New date must be after current expiry (${existing.expiry_date}).`, 409);
      }

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO item_history (company_id, item_id, old_expiry_date, new_expiry_date, renewal_cost, file_name, changed_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(auth.company_id, itemId, existing.expiry_date, newExpiry, Number(b.renewal_cost ?? existing.renewal_cost ?? 0), b.file_name || existing.file_name || null, auth.name, String(b.notes || 'Marked as renewed')),
        env.DB.prepare(
          `UPDATE items SET expiry_date = ?, renewal_cost = ?, file_name = COALESCE(?, file_name), last_reminder_stage = NULL, updated_at = datetime('now')
           WHERE id = ? AND company_id = ?`
        ).bind(newExpiry, Number(b.renewal_cost ?? existing.renewal_cost ?? 0), b.file_name || null, itemId, auth.company_id),
      ]);
      await logAudit(env, auth.company_id, itemId, auth.name, 'ITEM_RENEWED', `${existing.title}: ${existing.expiry_date} -> ${newExpiry}`);
      return json({ ok: true });
    }

    if (segments[2] === 'checklist' && method === 'PUT') {
      const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
      const list = Array.isArray(b.checklist) ? b.checklist : [];
      await env.DB.prepare(`UPDATE items SET checklist_json = ?, updated_at = datetime('now') WHERE id = ? AND company_id = ?`)
        .bind(JSON.stringify(list), itemId, auth.company_id).run();
      return json({ ok: true });
    }

    if (segments[2] === 'magic-link' && method === 'POST') {
      const exists = await env.DB.prepare(`SELECT id, title FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      if (!exists) return err('Item not found.', 404);
      const token = randomToken(16);
      const expiresAt = new Date(Date.now() + 14 * 86400000).toISOString();
      await env.DB.prepare(`INSERT INTO magic_links (token, item_id, company_id, expires_at) VALUES (?, ?, ?, ?)`).bind(token, itemId, auth.company_id, expiresAt).run();
      await logAudit(env, auth.company_id, itemId, auth.name, 'MAGIC_LINK_CREATED', `14d link for ${exists.title}`);
      return json({ ok: true, token, expires_at: expiresAt });
    }

    if (method === 'PUT') {
      const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
      const catRes = await resolveOrCreateCategory(env, auth, b.category);
      const holderRes = await resolveOrCreateHolder(
        env, auth, b.employee_id, b.holder_name, b.holder_type, b.branch_name, b.owner_email
      );
      const dtype = b.deadline_type === 'soft' ? 'soft' : 'hard';
      const titleStr = String(b.title || '').trim();
      const expStr = String(b.expiry_date || '');
      await env.DB.prepare(
        `UPDATE items SET title = ?, category = ?, branch_name = ?, entity_name = ?, employee_id = ?, owner_email = ?, notice_date = ?, expiry_date = ?, grace_date = ?, deadline_type = ?, renewal_cost = ?, reminder_days = ?, custom_fields_json = ?, file_name = COALESCE(?, file_name), notes = ?, last_reminder_stage = NULL, updated_at = datetime('now')
         WHERE id = ? AND company_id = ?`
      ).bind(
        titleStr, catRes.name, String(b.branch_name || ''),
        String(b.entity_name || ''), holderRes.empId,
        String(b.owner_email || ''), isValidDate(b.notice_date) ? b.notice_date : null,
        expStr, isValidDate(b.grace_date) ? b.grace_date : null,
        dtype, Number(b.renewal_cost || 0),
        String(b.reminder_days || auth.reminder_days || '30,7,2,1'),
        JSON.stringify(Array.isArray(b.custom_fields) ? b.custom_fields : []),
        b.file_name ? String(b.file_name) : null, String(b.notes || ''), itemId, auth.company_id
      ).run();
      await logAudit(env, auth.company_id, itemId, auth.name, 'ITEM_UPDATED', `${titleStr} -> ${expStr}`);
      const alert = await maybeInstantNotify(
        env, auth.company_id, itemId, titleStr, String(b.category || 'License'),
        String(b.entity_name || ''), String(b.branch_name || ''), expStr, dtype
      );
      return json({ ok: true, alert, holder: holderRes, category: catRes });
    }

    if (method === 'DELETE') {
      const existing = await env.DB.prepare(`SELECT title FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).first();
      await env.DB.prepare(`DELETE FROM items WHERE id = ? AND company_id = ?`).bind(itemId, auth.company_id).run();
      await logAudit(env, auth.company_id, null, auth.name, 'ITEM_DELETED', existing?.title || `ID ${itemId}`);
      return json({ ok: true });
    }
  }

  // Approvals Queue
  if (segments[0] === 'approvals' && segments[1] && method === 'POST') {
    const id = safeId(segments[1]); if (!id) return err('Invalid ID.', 400);
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const action = b.action === 'approve' ? 'approve' : 'reject';
    const app = await env.DB.prepare(`SELECT * FROM approvals WHERE id = ? AND company_id = ? AND status = 'pending'`).bind(id, auth.company_id).first();
    if (!app) return err('Pending approval not found.', 404);

    if (action === 'approve') {
      const item = await env.DB.prepare(`SELECT * FROM items WHERE id = ? AND company_id = ?`).bind(app.item_id, auth.company_id).first();
      if (!item) return err('Linked item missing.', 404);
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO item_history (company_id, item_id, old_expiry_date, new_expiry_date, renewal_cost, file_name, changed_by, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(auth.company_id, item.id, item.expiry_date, app.new_expiry_date, item.renewal_cost || 0, app.file_name || null, `${app.submitted_by} (approved by ${auth.name})`, app.notes || ''),
        env.DB.prepare(
          `UPDATE items SET expiry_date = ?, file_name = COALESCE(?, file_name), last_reminder_stage = NULL, updated_at = datetime('now') WHERE id = ? AND company_id = ?`
        ).bind(app.new_expiry_date, app.file_name || null, item.id, auth.company_id),
        env.DB.prepare(
          `UPDATE approvals SET status = 'approved', reviewed_by = ?, review_note = ?, reviewed_at = datetime('now') WHERE id = ?`
        ).bind(auth.name, String(b.review_note || 'Approved'), id),
      ]);
      await logAudit(env, auth.company_id, item.id, auth.name, 'APPROVAL_APPROVED', `${item.title} updated to ${app.new_expiry_date}`);
      return json({ ok: true, status: 'approved' });
    } else {
      await env.DB.prepare(
        `UPDATE approvals SET status = 'rejected', reviewed_by = ?, review_note = ?, reviewed_at = datetime('now') WHERE id = ?`
      ).bind(auth.name, String(b.review_note || 'Rejected'), id).run();
      await logAudit(env, auth.company_id, app.item_id, auth.name, 'APPROVAL_REJECTED', String(b.review_note || 'Rejected'));
      return json({ ok: true, status: 'rejected' });
    }
  }

  // Company Holidays Notice Board CRUD
  if (path === '/holidays' && method === 'POST') {
    const b = await readJson(request); if (!b) return err('Invalid JSON body.', 400);
    const title = String(b.title || '').trim();
    const start = String(b.start_date || '').trim();
    const end = isValidDate(b.end_date) ? b.end_date : start;
    if (!title || !isValidDate(start)) return err('Holiday title and valid date required.', 400);
    const res = await env.DB.prepare(
      `INSERT INTO holidays (company_id, title, start_date, end_date, notes) VALUES (?, ?, ?, ?, ?)`
    ).bind(auth.company_id, title, start, end, String(b.notes || '').trim()).run();
    await logAudit(env, auth.company_id, null, auth.name, 'HOLIDAY_ADDED', `${title} (${start})`);
    await notify(env, auth.company_id, null, 'system', `Company Holiday: ${title}`, `${start}${end !== start ? ' to ' + end : ''} ${b.notes || ''}`);
    return json({ ok: true, id: res.meta.last_row_id }, 201);
  }
  if (segments[0] === 'holidays' && segments[1] && method === 'DELETE') {
    const _id = safeId(segments[1]); if (!_id) return err('Invalid ID.', 400);
    await env.DB.prepare(`DELETE FROM holidays WHERE id = ? AND company_id = ?`).bind(_id, auth.company_id).run();
    return json({ ok: true });
  }

  // Clear password-updated badge after admin reviews
  if (segments[0] === 'employees' && segments[1] && segments[2] === 'ack-password' && method === 'POST') {
    await env.DB.prepare(`UPDATE employees SET password_updated_at = NULL WHERE id = ? AND company_id = ?`).bind(safeId(segments[1]) || 0, auth.company_id).run();
    return json({ ok: true });
  }

  if (path === '/notifications/read-all' && method === 'POST') {
    await env.DB.prepare(`UPDATE notifications SET is_read = 1 WHERE company_id = ?`).bind(auth.company_id).run();
    return json({ ok: true });
  }
  if (path === '/notifications/clear-all' && method === 'DELETE') {
    await env.DB.prepare(`DELETE FROM notifications WHERE company_id = ?`).bind(auth.company_id).run();
    return json({ ok: true });
  }
  if (segments[0] === 'notifications' && segments[1] && method === 'DELETE') {
    const _id = safeId(segments[1]); if (!_id) return err('Invalid ID.', 400);
    await env.DB.prepare(`DELETE FROM notifications WHERE id = ? AND company_id = ?`).bind(_id, auth.company_id).run();
    return json({ ok: true });
  }


  // ── ACCOUNT DELETION (GDPR / Privacy Compliance) ──
  if (path === '/account' && method === 'DELETE') {
    const b = await readJson(request);
    if (!b || !b.password) return err('Confirm your password to delete the workspace.', 400);
    const u = await env.DB.prepare(`SELECT password_hash, password_salt FROM users WHERE id = ? AND company_id = ?`).bind(auth.user_id, auth.company_id).first();
    if (!u) return err('Account not found.', 404);
    const check = await hashPassword(String(b.password), u.password_salt);
    if (!safeEqual(check, u.password_hash)) return err('Incorrect password.', 403);
    const cid = auth.company_id;
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM audit_logs WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM notifications WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM magic_links WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM approvals WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM item_history WHERE item_id IN (SELECT id FROM items WHERE company_id = ?)`).bind(cid),
      env.DB.prepare(`DELETE FROM items WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM holidays WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM employees WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM categories WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM branches WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM sessions WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM users WHERE company_id = ?`).bind(cid),
      env.DB.prepare(`DELETE FROM companies WHERE id = ?`).bind(cid),
    ]);
    return json({ ok: true, deleted: true }, 200, { 'Set-Cookie': 'rp_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
  }

  return err(`Route not found: ${method} ${path}`, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname.toLowerCase();
    if (BLOCKED_PROBES.some((bp) => p === bp || p.startsWith(bp + '/'))) {
      return withSecurityHeaders(new Response('Not Found', { status: 404 }));
    }
    if (url.pathname.startsWith('/api/')) {
      const sub = url.pathname.slice(4);
      const segments = sub.split('/').filter(Boolean);
      try {
        const res = await handleApi(request, env, sub, segments);
        return withSecurityHeaders(res, true);
      } catch (e) {
        console.error('API error:', e && e.message);
        return withSecurityHeaders(err('Server error.', 500), true);
      }
    }
    const assetRes = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetRes, false);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runDailyReminders(env));
  },
};

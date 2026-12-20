/* RenewPing MVP — Client App
 * Dual-mode:
 *   1) Automatically connects to Cloudflare Pages Functions + D1 (/api/*) when deployed.
 *   2) Falls back to localStorage Demo Mode when opened locally / before D1 is attached.
 */

const STORAGE_KEY = 'renewping_local_v1';
let backendLive = false;
let authToken = localStorage.getItem('rp_token') || '';
let currentUser = null;
let items = [];
let notifications = [];
let auditLogs = [];
let currentFilter = 'all';
let deferredPrompt = null;

// ───── Helpers ─────
const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 2800);
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[m]));
}

function daysUntil(dateStr) {
  if (!dateStr) return 9999;
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const target = new Date(dateStr + 'T00:00:00');
  return Math.ceil((target - now) / 86400000);
}

function dateOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

function statusBadge(left) {
  if (left < 0) return { cls: 'badge-red', label: `Expired ${Math.abs(left)}d ago`, bucket: 'expired' };
  if (left === 0) return { cls: 'badge-red', label: 'Expires today', bucket: 'expired' };
  if (left <= 30) return { cls: 'badge-yellow', label: `${left}d left`, bucket: 'soon' };
  if (left <= 60) return { cls: 'badge-yellow', label: `${left}d left`, bucket: 'upcoming' };
  return { cls: 'badge-green', label: `${left}d left`, bucket: 'safe' };
}

// ───── Local Demo Store ─────
function seedLocalStore() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    try { return JSON.parse(raw); } catch {}
  }
  const data = {
    user: {
      id: 1, name: 'Demo Owner', email: 'demo@renewping.local', role: 'owner',
      company_id: 1, company_name: 'Apex Operations', plan: 'free', item_limit: 15,
      alert_email: 'alerts@apexops.com', reminder_days: '60,30,7,1', escalation_days: 7,
    },
    items: [
      { id: 1, title: 'Commercial Vehicle Insurance', category: 'Insurance', entity_name: 'Van #04 (Fleet)', owner_email: 'ops@apexops.com', expiry_date: dateOffset(12), renewal_cost: 420, reminder_days: '60,30,7,1', file_name: 'van04-policy.pdf', notes: 'Policy #POL-88412' },
      { id: 2, title: 'Food Safety & Health Permit', category: 'Permit', entity_name: 'Downtown Branch', owner_email: 'manager@apexops.com', expiry_date: dateOffset(-4), renewal_cost: 180, reminder_days: '60,30,7,1', file_name: 'health-permit-2025.pdf', notes: 'City renewal portal' },
      { id: 3, title: 'Primary Domain & SSL Cert', category: 'Domain / SSL', entity_name: 'apexops.com', owner_email: 'it@apexops.com', expiry_date: dateOffset(26), renewal_cost: 35, reminder_days: '60,30,7,1', file_name: '', notes: 'Auto-renew check required' },
      { id: 4, title: 'Driver Heavy Vehicle License', category: 'License', entity_name: 'Bilal Ahmed', owner_email: 'bilal@apexops.com', expiry_date: dateOffset(48), renewal_cost: 60, reminder_days: '60,30,7,1', file_name: 'bilal-license.jpg', notes: 'Class C commercial' },
      { id: 5, title: 'Office Lease Agreement', category: 'Contract', entity_name: 'Main Warehouse', owner_email: 'admin@apexops.com', expiry_date: dateOffset(142), renewal_cost: 2400, reminder_days: '60,30,7,1', file_name: 'lease-2026.pdf', notes: '60-day notice clause' },
      { id: 6, title: 'ISO Fire Safety Certificate', category: 'Certification', entity_name: 'Unit B Facility', owner_email: 'safety@apexops.com', expiry_date: dateOffset(84), renewal_cost: 310, reminder_days: '60,30,7,1', file_name: 'fire-cert.pdf', notes: 'Annual inspection' },
    ],
    magicLinks: {},
    notifications: [
      { id: 1, type: 'expired', title: 'EXPIRED: Food Safety & Health Permit', message: 'Downtown Branch — due 4 days ago', is_read: 0, created_at: new Date().toISOString() },
      { id: 2, type: 'soon', title: 'Commercial Vehicle Insurance: 12d left', message: 'Van #04 (Fleet) — reminder scheduled', is_read: 0, created_at: new Date().toISOString() },
    ],
    auditLogs: [
      { id: 1, actor: 'System Cron', action: 'REMINDER_SENT', details: 'Health Permit expired alert sent to manager@apexops.com', created_at: new Date().toISOString() },
      { id: 2, actor: 'Demo Owner', action: 'ITEM_CREATED', details: 'Commercial Vehicle Insurance added', created_at: new Date(Date.now() - 86400000).toISOString() },
    ],
    nextId: 7,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  return data;
}

function saveLocalStore(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function addLocalAudit(data, actor, action, details) {
  data.auditLogs.unshift({ id: Date.now(), actor, action, details, created_at: new Date().toISOString() });
  data.auditLogs = data.auditLogs.slice(0, 80);
}

// ───── API Wrapper ─────
async function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  const res = await fetch(`/api${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({ ok: false, error: 'Invalid response' }));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

async function detectBackend() {
  try {
    const res = await fetch('/api/health');
    if (res.ok) {
      const data = await res.json();
      backendLive = data.mode === 'cloudflare-d1';
    }
  } catch {
    backendLive = false;
  }
  const pill = $('backend-mode-pill');
  if (backendLive) {
    pill.textContent = 'Connected: Cloudflare D1 (Live Multi-Tenant)';
    pill.style.background = '#ecfdf5';
    pill.style.color = '#059669';
  } else {
    pill.textContent = 'Local Preview Mode (Deploy to Cloudflare for D1)';
  }
}

// ───── FREE Client-Side OCR & Smart Expiry Date Parser ─────
const MONTHS = {
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
  apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
  aug: '08', august: '08', sep: '09', sept: '09', september: '09',
  oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
};

function normalizeDate(y, m, d) {
  const yr = parseInt(y, 10);
  const mo = parseInt(m, 10);
  const dy = parseInt(d, 10);
  if (yr < 2015 || yr > 2050 || mo < 1 || mo > 12 || dy < 1 || dy > 31) return null;
  return `${String(yr).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
}

function extractBestExpiryDate(text) {
  const clean = text.replace(/\s+/g, ' ');
  const candidates = [];
  const expKeywords = /(expir|exp\.?|valid\s*(thru|through|until|to)|renew|due\s*date|ends?\s*on|maturit)/i;
  const issueKeywords = /(issued?|start|effective|birth|dob|created)/i;

  const pushMatch = (iso, index) => {
    if (!iso) return;
    const context = clean.slice(Math.max(0, index - 40), index + 35);
    let score = 0;
    if (expKeywords.test(context)) score += 10;
    if (issueKeywords.test(context)) score -= 6;
    if (new Date(iso) > new Date()) score += 3;
    candidates.push({ iso, score, context });
  };

  // YYYY-MM-DD or YYYY/MM/DD
  for (const m of clean.matchAll(/\b(20\d{2})[-\/.](0?[1-9]|1[0-2])[-\/.](0?[1-9]|[12]\d|3[01])\b/g)) {
    pushMatch(normalizeDate(m[1], m[2], m[3]), m.index);
  }
  // DD/MM/YYYY or MM/DD/YYYY (prefer DD/MM when first > 12)
  for (const m of clean.matchAll(/\b(0?[1-9]|[12]\d|3[01])[-\/.](0?[1-9]|[12]\d|3[01])[-\/.](20\d{2})\b/g)) {
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    const iso = a > 12 ? normalizeDate(m[3], b, a) : b > 12 ? normalizeDate(m[3], a, b) : normalizeDate(m[3], b, a);
    pushMatch(iso, m.index);
  }
  // DD MMM YYYY (e.g. 15 Aug 2027)
  for (const m of clean.matchAll(/\b(0?[1-9]|[12]\d|3[01])\s+([A-Za-z]{3,9})[,\s]+(20\d{2})\b/g)) {
    const mo = MONTHS[m[2].toLowerCase()];
    if (mo) pushMatch(normalizeDate(m[3], mo, m[1]), m.index);
  }
  // MMM DD, YYYY (e.g. August 15, 2027)
  for (const m of clean.matchAll(/\b([A-Za-z]{3,9})\s+(0?[1-9]|[12]\d|3[01])[,\s]+(20\d{2})\b/g)) {
    const mo = MONTHS[m[1].toLowerCase()];
    if (mo) pushMatch(normalizeDate(m[3], mo, m[2]), m.index);
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.iso.localeCompare(a.iso));
  return candidates[0];
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

async function runFreeOCR(file, statusEl, targetDateInput, targetFileInput) {
  if (!file) return;
  if (targetFileInput) targetFileInput.value = file.name;
  statusEl.className = 'ocr-status';
  statusEl.classList.remove('hidden');

  // Basic filename fallback check first
  const nameMatch = extractBestExpiryDate(file.name);
  if (file.type === 'application/pdf') {
    statusEl.textContent = 'Reading PDF text locally (free, no server upload)...';
    try {
      const rawText = await file.text();
      const found = extractBestExpiryDate(rawText) || nameMatch;
      if (found) {
        targetDateInput.value = found.iso;
        statusEl.className = 'ocr-status ok';
        statusEl.textContent = `Detected expiry date: ${found.iso} (${file.name}). Please double-check.`;
      } else {
        statusEl.className = 'ocr-status warn';
        statusEl.textContent = `PDF attached (${file.name}). For scanned PDFs, drop a JPG/PNG photo for free OCR or pick date below.`;
      }
    } catch {
      statusEl.className = 'ocr-status warn';
      statusEl.textContent = `Attached ${file.name}. Select the expiry date manually below.`;
    }
    return;
  }

  // Image OCR via Tesseract.js (100% free in-browser WASM)
  statusEl.textContent = 'Loading free browser OCR engine (Tesseract.js)...';
  try {
    await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js');
    statusEl.textContent = 'Scanning document image locally (0 API cost)...';
    const result = await window.Tesseract.recognize(file, 'eng');
    const text = result?.data?.text || '';
    const found = extractBestExpiryDate(text) || nameMatch;
    if (found) {
      targetDateInput.value = found.iso;
      statusEl.className = 'ocr-status ok';
      statusEl.textContent = `OCR detected expiry: ${found.iso} (confidence score ${found.score}). Please verify.`;
    } else {
      statusEl.className = 'ocr-status warn';
      statusEl.textContent = `Scanned ${file.name}, but no clear expiry date found. Please enter it below.`;
    }
  } catch {
    statusEl.className = 'ocr-status warn';
    statusEl.textContent = `Offline OCR unavailable — attached ${file.name}. Enter expiry date manually.`;
  }
}

// ───── Render Functions ─────
function renderDashboard() {
  const expired = items.filter((i) => daysUntil(i.expiry_date) <= 0).length;
  const soon = items.filter((i) => { const d = daysUntil(i.expiry_date); return d > 0 && d <= 30; }).length;
  const safe = items.filter((i) => daysUntil(i.expiry_date) > 30).length;
  const cost90 = items
    .filter((i) => { const d = daysUntil(i.expiry_date); return d >= 0 && d <= 90; })
    .reduce((sum, i) => sum + Number(i.renewal_cost || 0), 0);

  $('kpi-expired').textContent = expired;
  $('kpi-soon').textContent = soon;
  $('kpi-safe').textContent = safe;
  $('kpi-cost').textContent = `$${cost90.toLocaleString()}`;

  const limit = currentUser?.item_limit || 15;
  const planName = (currentUser?.plan || 'free').toUpperCase();
  $('plan-sub').textContent = `${planName} Plan · ${items.length} / ${limit} items used`;
  $('topbar-company').textContent = currentUser?.company_name || 'RenewPing';
  $('print-title').textContent = `${currentUser?.company_name || 'RenewPing'} — Compliance Audit Report`;
  $('print-date').textContent = `Generated on ${new Date().toLocaleDateString()} · ${items.length} total tracked items`;

  // Settings usage bar
  $('usage-text').textContent = `${planName} Plan (${limit} tracked items included).`;
  $('usage-fill').style.width = `${Math.min(100, Math.round((items.length / limit) * 100))}%`;
  $('usage-count').textContent = `${items.length} / ${limit} items used`;

  const q = $('search-input').value.trim().toLowerCase();
  const cat = $('cat-filter').value;
  const filtered = items.filter((i) => {
    const left = daysUntil(i.expiry_date);
    const st = statusBadge(left);
    if (currentFilter !== 'all' && st.bucket !== currentFilter) return false;
    if (cat !== 'all' && i.category !== cat) return false;
    if (q && !`${i.title} ${i.entity_name} ${i.category} ${i.owner_email}`.toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));

  const list = $('items-list');
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">No expiry items match this view. Click <strong>+ Add Item</strong> to track your first document.</div>`;
    return;
  }

  list.innerHTML = filtered.map((i) => {
    const left = daysUntil(i.expiry_date);
    const st = statusBadge(left);
    return `
      <div class="item-row">
        <div>
          <div class="item-title">${escapeHtml(i.title)}</div>
          <div class="item-meta">${escapeHtml(i.entity_name || '—')} ${i.file_name ? `· 📎 ${escapeHtml(i.file_name)}` : ''}</div>
        </div>
        <div><span class="badge badge-gray">${escapeHtml(i.category)}</span></div>
        <div style="font-size:13.5px;font-weight:600;">${escapeHtml(i.expiry_date)}</div>
        <div><span class="badge ${st.cls}">${st.label}</span></div>
        <div class="item-actions">
          <button class="btn btn-secondary btn-sm" onclick="window.__rpMagic(${i.id})">Upload Link</button>
          <button class="btn btn-secondary btn-sm" onclick="window.__rpEdit(${i.id})">Edit</button>
          <button class="btn btn-danger btn-sm" onclick="window.__rpDelete(${i.id})">Delete</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderNotifications() {
  const unread = notifications.filter((n) => !n.is_read).length;
  $('notif-dot').classList.toggle('hidden', unread === 0);
  const el = $('notif-list');
  if (!notifications.length) {
    el.innerHTML = `<div class="empty-state" style="padding:26px;">No alerts yet.</div>`;
    return;
  }
  el.innerHTML = notifications.map((n) => `
    <div class="notif-item ${n.is_read ? '' : 'unread'}">
      <strong>${escapeHtml(n.title)}</strong>
      <div>${escapeHtml(n.message)}</div>
      <small>${new Date(n.created_at).toLocaleString()}</small>
    </div>
  `).join('');
}

function renderAudit() {
  const el = $('audit-list');
  if (!auditLogs.length) {
    el.innerHTML = `<div class="empty-state">No activity recorded yet.</div>`;
    return;
  }
  el.innerHTML = auditLogs.map((l) => `
    <div class="item-row" style="grid-template-columns:1.2fr 1fr 2fr 1.2fr;">
      <div style="font-weight:600;font-size:13.5px;">${escapeHtml(l.actor)}</div>
      <div><span class="badge badge-gray">${escapeHtml(l.action)}</span></div>
      <div style="font-size:13px;color:#334155;">${escapeHtml(l.details)}</div>
      <div style="font-size:12px;color:#64748b;">${new Date(l.created_at).toLocaleString()}</div>
    </div>
  `).join('');
}

function fillSettings() {
  $('set-company').value = currentUser?.company_name || '';
  $('set-email').value = currentUser?.alert_email || '';
  $('set-days').value = currentUser?.reminder_days || '60,30,7,1';
  $('set-escalation').value = currentUser?.escalation_days || 7;
}

// ───── Data Loading ─────
async function loadWorkspace() {
  if (backendLive) {
    const [it, nt, au] = await Promise.all([
      apiFetch('/items'),
      apiFetch('/notifications'),
      apiFetch('/audit'),
    ]);
    items = it.items || [];
    notifications = nt.notifications || [];
    auditLogs = au.logs || [];
  } else {
    const store = seedLocalStore();
    currentUser = store.user;
    items = store.items;
    notifications = store.notifications;
    auditLogs = store.auditLogs;
  }
  $('auth-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  renderDashboard();
  renderNotifications();
  renderAudit();
  fillSettings();
}

// ───── Global Action Hooks ─────
window.__rpEdit = (id) => {
  const item = items.find((x) => x.id === id);
  if (!item) return;
  $('modal-title').textContent = 'Edit Expiry Item';
  $('item-id').value = item.id;
  $('item-title').value = item.title;
  $('item-category').value = item.category;
  $('item-expiry').value = item.expiry_date;
  $('item-entity').value = item.entity_name || '';
  $('item-owner-email').value = item.owner_email || '';
  $('item-cost').value = item.renewal_cost || '';
  $('item-reminder-days').value = item.reminder_days || '60,30,7,1';
  $('item-notes').value = item.notes || '';
  $('item-file-name').value = item.file_name || '';
  $('ocr-status').classList.add('hidden');
  $('item-modal').classList.remove('hidden');
};

window.__rpDelete = async (id) => {
  if (!confirm('Delete this expiry item?')) return;
  if (backendLive) {
    await apiFetch(`/items/${id}`, { method: 'DELETE' });
  } else {
    const store = seedLocalStore();
    const target = store.items.find((x) => x.id === id);
    store.items = store.items.filter((x) => x.id !== id);
    addLocalAudit(store, currentUser.name, 'ITEM_DELETED', target?.title || `ID ${id}`);
    saveLocalStore(store);
  }
  showToast('Item deleted');
  await loadWorkspace();
};

window.__rpMagic = async (id) => {
  let token = '';
  if (backendLive) {
    const res = await apiFetch(`/items/${id}/magic-link`, { method: 'POST' });
    token = res.token;
  } else {
    const store = seedLocalStore();
    token = 'demo_' + Math.random().toString(36).slice(2, 10);
    store.magicLinks[token] = id;
    addLocalAudit(store, currentUser.name, 'MAGIC_LINK_CREATED', `Zero-login link created for item #${id}`);
    saveLocalStore(store);
  }
  const url = `${location.origin}${location.pathname}?upload=${token}`;
  $('magic-link-url').value = url;
  $('magic-modal').classList.remove('hidden');
};

// ───── Public Magic Upload Mode ─────
async function handleMagicMode(token) {
  $('auth-view').classList.add('hidden');
  $('app-view').classList.add('hidden');
  $('magic-view').classList.remove('hidden');

  let linkInfo = null;
  if (backendLive) {
    try {
      const res = await apiFetch(`/magic/${token}`);
      linkInfo = res.link;
    } catch (e) {
      $('magic-item-title').textContent = 'Link Expired';
      $('magic-item-sub').textContent = e.message;
      $('magic-form').classList.add('hidden');
      return;
    }
  } else {
    const store = seedLocalStore();
    const itemId = store.magicLinks[token];
    const item = store.items.find((i) => i.id === itemId);
    if (!item) {
      $('magic-item-title').textContent = 'Link Expired';
      $('magic-item-sub').textContent = 'This upload link is no longer valid.';
      $('magic-form').classList.add('hidden');
      return;
    }
    linkInfo = { item_id: item.id, title: item.title, category: item.category, entity_name: item.entity_name, expiry_date: item.expiry_date, company_name: store.user.company_name };
  }

  $('magic-item-title').textContent = linkInfo.title;
  $('magic-item-sub').textContent = `${linkInfo.company_name} requests your renewed ${linkInfo.category} (current expiry: ${linkInfo.expiry_date}).`;

  const mDrop = $('magic-dropzone');
  const mInput = $('magic-file-input');
  let uploadedFileName = '';
  mDrop.onclick = () => mInput.click();
  mInput.onchange = async () => {
    const f = mInput.files[0];
    if (f) {
      uploadedFileName = f.name;
      await runFreeOCR(f, $('magic-ocr-status'), $('magic-expiry'), null);
    }
  };

  $('magic-form').onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      uploader_name: $('magic-uploader').value.trim(),
      expiry_date: $('magic-expiry').value,
      notes: $('magic-notes').value.trim(),
      file_name: uploadedFileName,
    };
    if (backendLive) {
      await apiFetch(`/magic/${token}`, { method: 'POST', body: JSON.stringify(payload) });
    } else {
      const store = seedLocalStore();
      const item = store.items.find((i) => i.id === linkInfo.item_id);
      if (item) {
        item.expiry_date = payload.expiry_date;
        if (payload.file_name) item.file_name = payload.file_name;
        if (payload.notes) item.notes = payload.notes;
      }
      store.notifications.unshift({
        id: Date.now(), type: 'uploaded', title: `Renewed: ${linkInfo.title}`,
        message: `${payload.uploader_name} updated expiry to ${payload.expiry_date}`, is_read: 0, created_at: new Date().toISOString(),
      });
      addLocalAudit(store, payload.uploader_name, 'MAGIC_RENEWED', `${linkInfo.title} -> ${payload.expiry_date}`);
      saveLocalStore(store);
    }
    $('magic-form').innerHTML = `<div style="padding:20px;text-align:center;color:#059669;font-weight:700;">Thank you! Renewed document submitted successfully.</div>`;
  };
}

// ───── Notifications (WhatsApp-style Browser Push) ─────
async function requestPushAlerts(sendTest = false) {
  if (!('Notification' in window)) {
    return showToast('Browser does not support push notifications.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return showToast('Please allow notifications in browser settings.');
  const expired = items.filter((i) => daysUntil(i.expiry_date) <= 0).length;
  const soon = items.filter((i) => { const d = daysUntil(i.expiry_date); return d > 0 && d <= 30; }).length;
  if (sendTest || expired || soon) {
    const body = sendTest
      ? `RenewPing alerts are active! ${expired} expired, ${soon} expiring within 30 days.`
      : `${expired} expired and ${soon} expiring within 30 days.`;
    new Notification('RenewPing Alert', { body });
  }
  showToast('Push alerts enabled (zero WhatsApp API cost).');
}

// ───── CSV Export ─────
function exportCSV() {
  const headers = ['Title', 'Category', 'Entity', 'Owner Email', 'Expiry Date', 'Days Left', 'Renewal Cost (USD)', 'File', 'Notes'];
  const rows = items.map((i) => [
    i.title, i.category, i.entity_name || '', i.owner_email || '',
    i.expiry_date, daysUntil(i.expiry_date), i.renewal_cost || 0, i.file_name || '', i.notes || '',
  ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(','));
  const blob = new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `renewping-audit-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  showToast('CSV exported');
}

// ───── Boot & Event Wiring ─────
document.addEventListener('DOMContentLoaded', async () => {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });

  await detectBackend();

  const uploadToken = new URLSearchParams(location.search).get('upload');
  if (uploadToken) return handleMagicMode(uploadToken);

  // Restore live session
  if (backendLive && authToken) {
    try {
      const me = await apiFetch('/auth/me');
      currentUser = me.user;
      return loadWorkspace();
    } catch {
      authToken = '';
      localStorage.removeItem('rp_token');
    }
  }

  // Auth tabs
  $('tab-login').onclick = () => {
    $('tab-login').classList.add('active');
    $('tab-signup').classList.remove('active');
    $('login-form').classList.remove('hidden');
    $('signup-form').classList.add('hidden');
  };
  $('tab-signup').onclick = () => {
    $('tab-signup').classList.add('active');
    $('tab-login').classList.remove('active');
    $('signup-form').classList.remove('hidden');
    $('login-form').classList.add('hidden');
  };

  $('login-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!backendLive) return loadWorkspace();
    try {
      const res = await apiFetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: $('login-email').value, password: $('login-password').value }),
      });
      authToken = res.token;
      localStorage.setItem('rp_token', authToken);
      currentUser = res.user;
      await loadWorkspace();
    } catch (err) {
      showToast(err.message);
    }
  };

  $('signup-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!backendLive) {
      const store = seedLocalStore();
      store.user.company_name = $('signup-company').value.trim();
      store.user.name = $('signup-name').value.trim();
      store.user.email = $('signup-email').value.trim();
      saveLocalStore(store);
      return loadWorkspace();
    }
    try {
      const res = await apiFetch('/auth/signup', {
        method: 'POST',
        body: JSON.stringify({
          company_name: $('signup-company').value,
          name: $('signup-name').value,
          email: $('signup-email').value,
          password: $('signup-password').value,
        }),
      });
      authToken = res.token;
      localStorage.setItem('rp_token', authToken);
      currentUser = res.user;
      await loadWorkspace();
    } catch (err) {
      showToast(err.message);
    }
  };

  $('demo-btn').onclick = async () => {
    backendLive = false;
    await loadWorkspace();
    showToast('Demo workspace loaded');
  };

  $('logout-btn').onclick = async () => {
    if (backendLive) await apiFetch('/auth/logout', { method: 'POST' }).catch(() => {});
    authToken = '';
    localStorage.removeItem('rp_token');
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
    await detectBackend();
  };

  // Navigation
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const v = btn.dataset.view;
      ['dashboard', 'audit', 'settings'].forEach((k) => {
        $(`view-${k}`).classList.toggle('hidden', k !== v);
      });
    };
  });

  // Filters & search
  document.querySelectorAll('.pill').forEach((p) => {
    p.onclick = () => {
      document.querySelectorAll('.pill').forEach((x) => x.classList.remove('active'));
      p.classList.add('active');
      currentFilter = p.dataset.filter;
      renderDashboard();
    };
  });
  $('cat-filter').onchange = renderDashboard;
  $('search-input').oninput = renderDashboard;

  // Exports
  $('csv-btn').onclick = exportCSV;
  $('pdf-btn').onclick = () => window.print();

  // Notifications
  $('bell-btn').onclick = () => $('notif-drawer').classList.toggle('hidden');
  $('mark-read-btn').onclick = async () => {
    if (backendLive) await apiFetch('/notifications/read-all', { method: 'POST' });
    else {
      const store = seedLocalStore();
      store.notifications.forEach((n) => (n.is_read = 1));
      saveLocalStore(store);
    }
    notifications.forEach((n) => (n.is_read = 1));
    renderNotifications();
  };
  $('push-btn').onclick = () => requestPushAlerts(false);
  $('test-notif-btn').onclick = () => requestPushAlerts(true);
  $('install-pwa-btn').onclick = async () => {
    if (!deferredPrompt) return showToast('Use browser menu → "Install RenewPing" / "Add to Home Screen".');
    deferredPrompt.prompt();
    deferredPrompt = null;
  };

  // Add/Edit Modal
  const closeItemModal = () => $('item-modal').classList.add('hidden');
  $('add-item-btn').onclick = () => {
    $('item-form').reset();
    $('item-id').value = '';
    $('item-file-name').value = '';
    $('modal-title').textContent = 'Add Expiry Item';
    $('ocr-status').classList.add('hidden');
    $('item-modal').classList.remove('hidden');
  };
  $('close-modal-btn').onclick = closeItemModal;
  $('cancel-modal-btn').onclick = closeItemModal;

  // OCR Dropzone
  const dz = $('ocr-dropzone');
  const fi = $('ocr-file-input');
  dz.onclick = () => fi.click();
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
  dz.ondragleave = () => dz.classList.remove('drag');
  dz.ondrop = async (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    await runFreeOCR(e.dataTransfer.files[0], $('ocr-status'), $('item-expiry'), $('item-file-name'));
  };
  fi.onchange = async () => {
    await runFreeOCR(fi.files[0], $('ocr-status'), $('item-expiry'), $('item-file-name'));
  };

  // Save Item
  $('item-form').onsubmit = async (e) => {
    e.preventDefault();
    const id = $('item-id').value;
    const payload = {
      title: $('item-title').value.trim(),
      category: $('item-category').value,
      expiry_date: $('item-expiry').value,
      entity_name: $('item-entity').value.trim(),
      owner_email: $('item-owner-email').value.trim(),
      renewal_cost: Number($('item-cost').value || 0),
      reminder_days: $('item-reminder-days').value.trim() || '60,30,7,1',
      file_name: $('item-file-name').value,
      notes: $('item-notes').value.trim(),
    };
    try {
      if (backendLive) {
        if (id) await apiFetch(`/items/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await apiFetch('/items', { method: 'POST', body: JSON.stringify(payload) });
      } else {
        const store = seedLocalStore();
        if (id) {
          const idx = store.items.findIndex((x) => x.id === Number(id));
          if (idx >= 0) store.items[idx] = { ...store.items[idx], ...payload };
          addLocalAudit(store, currentUser.name, 'ITEM_UPDATED', `${payload.title} -> ${payload.expiry_date}`);
        } else {
          if (store.items.length >= store.user.item_limit) {
            return showToast(`Free limit reached (${store.user.item_limit} items). Upgrade to Pro.`);
          }
          store.items.push({ id: store.nextId++, ...payload });
          addLocalAudit(store, currentUser.name, 'ITEM_CREATED', `${payload.title} (${payload.expiry_date})`);
        }
        saveLocalStore(store);
      }
      closeItemModal();
      showToast(id ? 'Item updated' : 'Item saved');
      await loadWorkspace();
    } catch (err) {
      showToast(err.message);
    }
  };

  // Magic modal
  $('close-magic-modal').onclick = () => $('magic-modal').classList.add('hidden');
  $('copy-magic-link').onclick = async () => {
    await navigator.clipboard.writeText($('magic-link-url').value);
    showToast('Upload link copied!');
  };
  $('open-magic-preview').onclick = () => window.open($('magic-link-url').value, '_blank');

  // Settings
  $('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const payload = {
      company_name: $('set-company').value.trim(),
      alert_email: $('set-email').value.trim(),
      reminder_days: $('set-days').value.trim(),
      escalation_days: Number($('set-escalation').value || 7),
    };
    if (backendLive) {
      await apiFetch('/settings', { method: 'PUT', body: JSON.stringify(payload) });
      currentUser = { ...currentUser, ...payload };
    } else {
      const store = seedLocalStore();
      store.user = { ...store.user, ...payload };
      addLocalAudit(store, store.user.name, 'SETTINGS_UPDATED', `Alert email: ${payload.alert_email}`);
      saveLocalStore(store);
    }
    showToast('Settings saved');
    renderDashboard();
  };
});

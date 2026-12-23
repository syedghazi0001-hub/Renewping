/* RenewPing v3.0.0 — Frontend SPA (Multi-Tenant D1 + Local Demo Fallback + Enhanced OCR) */
(function () {
  'use strict';

  const APP_VERSION = '6.8.1';
  let lastVersionCheck = Date.now();
  const STATE = {
    mode: 'checking', // 'cloudflare-d1' | 'demo'
    token: '', // Stored securely in HttpOnly cookie, not localStorage
    user: null,
    items: [],
    categories: [],
    branches: [],
    employees: [],
    approvals: [],
    notifications: [],
    holidays: [{ id: 1, title: 'Founder Day Off', start_date: todayIso(12), end_date: todayIso(12), notes: 'Company-declared extra holiday' }],
      auditLogs: [],
    holidays: [],
    portalToken: localStorage.getItem('rp_v5_portal_token') || '',
    portalData: null,
    activeView: 'dashboard',
    filterStatus: 'all',
    filterType: 'all',
    filterCat: 'all',
    filterBranch: 'all',
    sortBy: 'nearest',
    dashStatusFilter: 'urgent',
    dashTypeFilter: 'all',
    dashLimit: '5',
    searchQuery: '',
    calDate: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
    activeItemId: null,
    csvRows: [],
    deferredPwa: null,
    magicToken: new URLSearchParams(window.location.search).get('upload') || '',
    demoHistory: {},
  };

  const DEMO_KEY = 'rp_v3_demo_workspace';
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  // ── Toast & Reactive Button Guard ──
  let toastTimer = null;
  function toast(msg, ms = 3200) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  async function withLoading(btn, label, fn) {
    if (!btn) return fn();
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('btn-loading');
    btn.textContent = label;
    try {
      return await fn();
    } finally {
      btn.disabled = false;
      btn.classList.remove('btn-loading');
      btn.innerHTML = orig;
    }
  }

  // ── Date Helpers ──
  function todayIso(offsetDays = 0) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + offsetDays);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function isValidDate(str) {
    if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const [y, m, d] = str.split('-').map(Number);
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  function daysLeft(dateStr) {
    if (!isValidDate(dateStr)) return 9999;
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const [y, m, d] = dateStr.split('-').map(Number);
    const target = new Date(y, m - 1, d);
    return Math.ceil((target - now) / 86400000);
  }

  function statusOf(item) {
    const left = daysLeft(item.expiry_date);
    if (left < 0) return { key: 'expired', label: `Expired (${Math.abs(left)}d ago)`, cls: 'badge-red', left };
    if (left === 0) return { key: 'expired', label: 'Due Today', cls: 'badge-red', left };
    if (left <= 30) return { key: 'soon', label: `${left}d left`, cls: 'badge-yellow', left };
    if (left <= 60) return { key: 'upcoming', label: `${left}d left`, cls: 'badge-blue', left };
    return { key: 'safe', label: `${left}d left`, cls: 'badge-green', left };
  }

  function parseChecklist(raw) {
    if (Array.isArray(raw)) return raw;
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function parseCustomFields(raw) {
    if (Array.isArray(raw)) return raw;
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function renderCustomFieldInputs(fields = []) {
    const wrap = $('custom-fields-wrap');
    if (!wrap) return;
    wrap.innerHTML = '';
    fields.forEach((f) => addCustomFieldRow(f.label || '', f.value || ''));
  }

  function addCustomFieldRow(label = '', value = '') {
    const wrap = $('custom-fields-wrap');
    if (!wrap) return;
    const row = document.createElement('div');
    row.className = 'cf-row';
    row.innerHTML = `
      <input type="text" class="cf-label" placeholder="Field (e.g. License No)" value="${esc(label)}" />
      <input type="text" class="cf-value" placeholder="Value (e.g. HVP-2025-99304)" value="${esc(value)}" />
      <button type="button" class="btn btn-danger btn-sm" title="Remove">×</button>`;
    row.querySelector('button').addEventListener('click', () => row.remove());
    wrap.appendChild(row);
  }

  function collectCustomFields() {
    const wrap = $('custom-fields-wrap');
    if (!wrap) return [];
    const out = [];
    wrap.querySelectorAll('.cf-row').forEach((row) => {
      const label = row.querySelector('.cf-label')?.value.trim();
      const value = row.querySelector('.cf-value')?.value.trim();
      if (label && value) out.push({ label, value });
    });
    return out;
  }

    function money(n) {
    const num = Number(n || 0);
    return '$' + num.toLocaleString('en-US', { maximumFractionDigits: 2 });
  }

  // ── API Client ──
  let _activeApi = 0;
  function setTopLoader(on) {
    _activeApi = Math.max(0, _activeApi + (on ? 1 : -1));
    const el = $('rp-top-loader');
    if (el) el.classList.toggle('hidden', _activeApi === 0);
  }
  async function api(path, options = {}) {
    setTopLoader(true);
    try {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (STATE.token) headers.Authorization = `Bearer ${STATE.token}`;
    const res = await fetch('/api' + path, {
      ...options,
      headers,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
    } finally { setTopLoader(false); }
  }

  // ── Demo Workspace Seed & Persistence ──
  function seedDemoData() {
    const saved = localStorage.getItem(DEMO_KEY);
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch {
        // reset if corrupted
      }
    }
    const seed = {
      user: {
        id: 1,
        name: 'Demo Manager',
        email: 'demo@renewping.local',
        role: 'owner',
        company_id: 1,
        company_name: 'Ghazi Logistics (Demo)',
        plan: 'free',
        item_limit: 5,
        employee_limit: 1,
        alert_email: 'alerts@ghazilogistics.local',
        reminder_days: '30,7,2,1',
        escalation_days: 7,
      },
      categories: [
        { id: 1, name: 'License', color: '#2563eb' },
        { id: 2, name: 'Insurance', color: '#059669' },
        { id: 3, name: 'Permit', color: '#d97706' },
        { id: 4, name: 'Contract', color: '#7c3aed' },
        { id: 5, name: 'Domain / SSL', color: '#0891b2' },
        { id: 6, name: 'Certification', color: '#dc2626' },
      ],
      branches: [
        { id: 1, name: 'Head Office', location: 'Gujranwala' },
        { id: 2, name: 'Lahore Depot', location: 'Lahore' },
      ],
      employees: [
        { id: 1, name: 'Ali Hassan', role_title: 'Fleet Driver', email: 'ali@ghazi.local', branch_name: 'Lahore Depot', type: 'Employee', portal_username: 'ali-hassan', portal_password: 'RP-1234', password_note: '', password_updated_at: null },
      ],
      items: [
        {
          id: 1, title: 'Heavy Vehicle Safety Permit', category: 'Permit', branch_name: 'Lahore Depot',
          entity_name: 'Truck #12', employee_id: 1, owner_email: 'ali@ghazi.local',
          notice_date: todayIso(-20), expiry_date: todayIso(-3), grace_date: todayIso(7),
          deadline_type: 'hard', renewal_cost: 240, reminder_days: '30,7,2,1',
          checklist_json: JSON.stringify([{ text: 'Inspection certificate', done: true }, { text: 'Pay govt challan', done: false }]),
          notes: 'Annual roadworthiness permit.',
        },
        {
          id: 2, title: 'Commercial Fleet Insurance', category: 'Insurance', branch_name: 'Head Office',
          entity_name: 'All 4 Trucks', employee_id: 1, owner_email: 'alerts@ghazi.local',
          notice_date: todayIso(0), expiry_date: todayIso(14), grace_date: todayIso(29),
          deadline_type: 'hard', renewal_cost: 1250, reminder_days: '30,7,2,1',
          checklist_json: JSON.stringify([{ text: 'Compare 3 quotes', done: true }, { text: 'Sign policy renewal', done: false }]),
          notes: 'Policy #INS-2026-884.',
        },
        {
          id: 3, title: 'Company Domain & SSL', category: 'Domain / SSL', branch_name: 'Head Office',
          entity_name: 'ghazilogistics.com', employee_id: null, owner_email: 'it@ghazi.local',
          notice_date: todayIso(15), expiry_date: todayIso(42), grace_date: todayIso(72),
          deadline_type: 'soft', renewal_cost: 35, reminder_days: '30,7,2,1',
          checklist_json: '[]', notes: 'Auto-renew check card.',
        },
        {
          id: 4, title: 'Warehouse Fire Safety NOC', category: 'Certification', branch_name: 'Lahore Depot',
          entity_name: 'Warehouse B', employee_id: null, owner_email: 'ops@ghazi.local',
          notice_date: todayIso(45), expiry_date: todayIso(80), grace_date: null,
          deadline_type: 'hard', renewal_cost: 180, reminder_days: '30,7,2,1',
          checklist_json: '[]', notes: 'Civil defense inspection.',
        },
      ],
      approvals: [
        {
          id: 1, item_id: 1, item_title: 'Heavy Vehicle Safety Permit', category: 'Permit',
          submitted_by: 'Ali Hassan', current_expiry: todayIso(-3), new_expiry_date: todayIso(362),
          notes: 'Renewed at Excise Office — receipt #EX-904', status: 'pending', created_at: new Date().toISOString(),
        },
      ],
      notifications: [
        {
          id: 1, type: 'expired', title: '[HARD] Heavy Vehicle Safety Permit — EXPIRED',
          message: 'Truck #12 (Lahore Depot) needs immediate renewal.', is_read: 0, created_at: new Date().toISOString(),
        },
        {
          id: 2, type: 'uploaded', title: 'Review Needed: Heavy Vehicle Safety Permit',
          message: 'Ali Hassan submitted a renewal date for approval.', is_read: 0, created_at: new Date().toISOString(),
        },
      ],
      holidays: [{ id: 1, title: 'Founder Day Off', start_date: todayIso(12), end_date: todayIso(12), notes: 'Company-declared extra holiday' }],
      auditLogs: [
        { id: 1, actor: 'Ali Hassan', action: 'APPROVAL_SUBMITTED', details: 'Submitted new permit expiry for review', created_at: new Date().toISOString() },
        { id: 2, actor: 'System', action: 'DEMO_READY', details: 'Interactive demo workspace loaded locally', created_at: new Date().toISOString() },
      ],
      history: {
        1: [{ old_expiry_date: '2025-12-17', new_expiry_date: todayIso(-3), renewal_cost: 220, changed_by: 'Demo Manager', notes: 'Last year renewal', created_at: '2025-12-15 10:00:00' }],
      },
      nextId: 10,
    };
    localStorage.setItem(DEMO_KEY, JSON.stringify(seed));
    return seed;
  }

  function saveDemoState() {
    if (STATE.mode !== 'demo') return;
    localStorage.setItem(
      DEMO_KEY,
      JSON.stringify({
        user: STATE.user,
        items: STATE.items,
        categories: STATE.categories,
        branches: STATE.branches,
        employees: STATE.employees,
        approvals: STATE.approvals,
        notifications: STATE.notifications,
        auditLogs: STATE.auditLogs,
        holidays: STATE.holidays,
        history: STATE.demoHistory,
        nextId: Date.now(),
      })
    );
  }

  function addDemoAudit(action, details) {
    STATE.auditLogs.unshift({
      id: Date.now(),
      actor: STATE.user?.name || 'Demo Manager',
      action,
      details,
      created_at: new Date().toISOString(),
    });
  }

  // ── Enhanced Free Browser OCR (Canvas Sharpen + Tesseract.js + Smart Date Scoring) ──
  let tesseractPromise = null;
  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (tesseractPromise) return tesseractPromise;
    tesseractPromise = new Promise((resolve, reject) => {
      const urls = [
        'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
        'https://unpkg.com/tesseract.js@5/dist/tesseract.min.js',
      ];
      let idx = 0;
      function tryLoad() {
        if (window.Tesseract) return resolve(window.Tesseract);
        if (idx >= urls.length) return reject(new Error('Could not load OCR engine from CDN. Check internet connection.'));
        const s = document.createElement('script');
        s.src = urls[idx++];
        s.crossOrigin = 'anonymous';
        s.onload = () => resolve(window.Tesseract);
        s.onerror = () => tryLoad();
        document.head.appendChild(s);
      }
      tryLoad();
    });
    return tesseractPromise;
  }

  function preprocessImageForOcr(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const targetW = Math.min(2400, Math.max(1400, img.naturalWidth * 2));
          const scale = targetW / img.naturalWidth;
          const w = Math.round(img.naturalWidth * scale);
          const h = Math.round(img.naturalHeight * scale);

          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, w, h);

          // Step 1: Grayscale + compute luminance histogram for contrast stretch
          const imgData = ctx.getImageData(0, 0, w, h);
          const d = imgData.data;
          const gray = new Uint8Array(w * h);
          const hist = new Uint32Array(256);

          for (let i = 0, p = 0; i < d.length; i += 4, p++) {
            const g = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
            gray[p] = g;
            hist[g]++;
          }

          // Percentile clipping (2% dark, 98% bright) for low-contrast dim photos
          const total = w * h;
          let lo = 0, hi = 255, acc = 0;
          for (let v = 0; v < 256; v++) {
            acc += hist[v];
            if (acc >= total * 0.02) { lo = v; break; }
          }
          acc = 0;
          for (let v = 255; v >= 0; v--) {
            acc += hist[v];
            if (acc >= total * 0.02) { hi = v; break; }
          }
          const range = Math.max(1, hi - lo);
          const stretched = new Uint8Array(total);
          for (let p = 0; p < total; p++) {
            let v = ((gray[p] - lo) * 255) / range;
            stretched[p] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
          }

          // Step 2: 3x3 Unsharp/Sharpen Kernel to rescue blurry text edges
          for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
              const p = y * w + x;
              const val =
                5 * stretched[p] -
                stretched[p - 1] -
                stretched[p + 1] -
                stretched[p - w] -
                stretched[p + w];
              const clamped = val < 0 ? 0 : val > 255 ? 255 : val;
              const idx = p * 4;
              d[idx] = clamped;
              d[idx + 1] = clamped;
              d[idx + 2] = clamped;
              d[idx + 3] = 255;
            }
          }
          ctx.putImageData(imgData, 0, 0);
          URL.revokeObjectURL(url);
          resolve(canvas);
        } catch (err) {
          URL.revokeObjectURL(url);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Could not read image file.'));
      };
      img.src = url;
    });
  }

  function normalizeOcrNoise(text) {
    let t = String(text || '');
    // Fix common OCR digit confusions inside 4-digit years and date patterns
    t = t.replace(/\b(2)[OQo](2[\dOQoIl|])\b/g, '$10$2');
    t = t.replace(/\b(202)[OQo]\b/g, '$10');
    t = t.replace(/\b(202)[Il|]\b/g, '$11');
    t = t.replace(/(\d)[OQo](\d)/g, '$10$2');
    t = t.replace(/(\d)[OQo]\b/g, '$10');
    t = t.replace(/\b[OQo](\d)\b/g, '0$1');
    return t;
  }

  const MONTH_MAP = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
    apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
    aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
    nov: 11, november: 11, dec: 12, december: 12,
  };

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function scoreContext(text, index) {
    const start = Math.max(0, index - 55);
    const end = Math.min(text.length, index + 25);
    const ctx = text.slice(start, end).toLowerCase();
    let score = 0;

    if (/(expiry|expires|expiration|valid\s*until|valid\s*thru|valid\s*through|renewal\s*date|exp\.?\s*date|due\s*date)/.test(ctx)) {
      score += 100;
    } else if (/(valid\s*to|end\s*date|renew\s*by)/.test(ctx)) {
      score += 65;
    }
    if (/(notice\s*date|review\s*date)/.test(ctx)) score -= 35;
    if (/(issued|issue\s*date|date\s*of\s*issue|effective|registered|born|dob|printed)/.test(ctx)) score -= 90;
    return score;
  }

  function extractBestExpiryDate(rawText) {
    const text = normalizeOcrNoise(rawText);
    const candidates = [];

    const addCandidate = (iso, idx, bonus = 0) => {
      if (!isValidDate(iso)) return;
      const year = parseInt(iso.slice(0, 4), 10);
      if (year < 2000 || year > 2050) return;
      const score = scoreContext(text, idx) + bonus + (year >= 2026 ? 10 : 0);
      candidates.push({ iso, score, idx });
    };

    // Pattern 1: YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
    for (const m of text.matchAll(/\b(20\d{2})[-\/.](0?[1-9]|1[0-2])[-\/.](0?[1-9]|[12]\d|3[01])\b/g)) {
      addCandidate(`${m[1]}-${pad2(m[2])}-${pad2(m[3])}`, m.index, 12);
    }

    // Pattern 2: DD/MM/YYYY or DD-MM-YYYY
    for (const m of text.matchAll(/\b(0?[1-9]|[12]\d|3[01])[-\/.](0?[1-9]|1[0-2])[-\/.](20\d{2})\b/g)) {
      addCandidate(`${m[3]}-${pad2(m[2])}-${pad2(m[1])}`, m.index, 8);
    }

    // Pattern 3: DD Mon YYYY (e.g. 18 Feb 2027)
    for (const m of text.matchAll(/\b(0?[1-9]|[12]\d|3[01])\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(20\d{2})\b/gi)) {
      const mo = MONTH_MAP[m[2].toLowerCase()];
      if (mo) addCandidate(`${m[3]}-${pad2(mo)}-${pad2(m[1])}`, m.index, 10);
    }

    // Pattern 4: Mon DD, YYYY (e.g. Feb 18, 2027)
    for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(0?[1-9]|[12]\d|3[01]),?\s+(20\d{2})\b/gi)) {
      const mo = MONTH_MAP[m[1].toLowerCase()];
      if (mo) addCandidate(`${m[3]}-${pad2(mo)}-${pad2(m[2])}`, m.index, 10);
    }

    if (!candidates.length) return { best: null, all: [] };
    candidates.sort((a, b) => b.score - a.score || b.iso.localeCompare(a.iso));

    // Deduplicate preserving highest score
    const seen = new Set();
    const unique = [];
    for (const c of candidates) {
      if (!seen.has(c.iso)) {
        seen.add(c.iso);
        unique.push(c);
      }
    }
    return { best: unique[0].iso, all: unique };
  }

  function extractLabeledValue(lines, labelRegex) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(labelRegex);
      if (m) {
        const after = line.slice(m.index + m[0].length).replace(/^[:#\-\s|]+/, '').trim();
        if (after.length >= 2) return after;
        if (lines[i + 1] && lines[i + 1].trim().length >= 2) return lines[i + 1].trim();
      }
    }
    return '';
  }

  function extractSingleDate(str) {
    if (!str) return null;
    const t = normalizeOcrNoise(str);
    let m = t.match(/\b(20\d{2})[-\/.](0?[1-9]|1[0-2])[-\/.](0?[1-9]|[12]\d|3[01])\b/);
    if (m) {
      const iso = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
      if (isValidDate(iso)) return iso;
    }
    m = t.match(/\b(0?[1-9]|[12]\d|3[01])[-\/.](0?[1-9]|1[0-2])[-\/.](20\d{2})\b/);
    if (m) {
      const iso = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
      if (isValidDate(iso)) return iso;
    }
    m = t.match(/\b(0?[1-9]|[12]\d|3[01])\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(20\d{2})\b/i);
    if (m && MONTH_MAP[m[2].toLowerCase()]) {
      const iso = `${m[3]}-${pad2(MONTH_MAP[m[2].toLowerCase()])}-${pad2(m[1])}`;
      if (isValidDate(iso)) return iso;
    }
    m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(0?[1-9]|[12]\d|3[01]),?\s+(20\d{2})\b/i);
    if (m && MONTH_MAP[m[1].toLowerCase()]) {
      const iso = `${m[3]}-${pad2(MONTH_MAP[m[1].toLowerCase()])}-${pad2(m[2])}`;
      if (isValidDate(iso)) return iso;
    }
    return null;
  }

  function detectHolderType(name, rawText = '') {
    const n = `${name || ''}`.toLowerCase();
    if (/(transport|logistics|llc|inc\.?|ltd\.?|pvt|corp|company|enterprises|traders|services|agency|motors|suppliers|group|studio|clinic|hospital|solutions|vendor|co\.)\b/.test(n)) {
      return 'Vendor';
    }
    if (/(contractor|freelance|consultant|technician)/.test(rawText.toLowerCase())) {
      return 'Contractor';
    }
    return 'Employee';
  }

  function playAlertTone(isUrgent = false) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const notes = isUrgent ? [587.33, 440, 587.33] : [523.25, 659.25];
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.001, ctx.currentTime + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + i * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.14 + 0.13);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.14);
        osc.stop(ctx.currentTime + i * 0.14 + 0.14);
      });
    } catch {}
  }

  function fireBrowserPush(title, body, isUrgent = false) {
    playAlertTone(isUrgent);
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/icon-192.png', silent: false });
      }
    } catch {}
  }

  function parseSmartDocument(rawText) {
    const cleanedText = normalizeOcrNoise(rawText);
    const lines = cleanedText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    const fullLower = cleanedText.toLowerCase();

    // 1. Title
    let title = extractLabeledValue(lines, /(?:document\s*title|doc\.?\s*title|permit\s*name|certificate\s*title|policy\s*name|title)\s*[:\-]?/i);
    if (!title) {
      title = lines.find((l) => l.length >= 6 && l.length <= 58 && /[a-zA-Z]{4}/.test(l) && !/(authority|valid for|page \d)/i.test(l)) || '';
    }
    title = title.replace(/[^a-zA-Z0-9\s\-&()\/.,#]/g, '').trim();

    // 2. Expiry / Notice / Grace / Issued Dates
    const expiryRes = extractBestExpiryDate(cleanedText);
    const noticeRaw = extractLabeledValue(lines, /(?:notice\s*date|notice\s*period|review\s*date|remind\s*on)\s*[:\-]?/i);
    const graceRaw = extractLabeledValue(lines, /(?:grace\s*period\s*end|grace\s*end|grace\s*date|grace\s*until)\s*[:\-]?/i);
    const issuedRaw = extractLabeledValue(lines, /(?:issued\s*date|issue\s*date|date\s*of\s*issue|issued\s*on)\s*[:\-]?/i);

    const notice_date = extractSingleDate(noticeRaw);
    const grace_date = extractSingleDate(graceRaw);
    const issued_date = extractSingleDate(issuedRaw);

    // 3. Entity / Vehicle / Asset / Plate
    let entity_name = extractLabeledValue(lines, /(?:vehicle\s*[\/|l]\s*asset|vehicle\s*no\.?|vehicle|truck\s*no\.?|truck|asset\s*id|asset|plate\s*no\.?|plate|registration\s*no\.?|unit\s*#?)\s*[:\-]?/i);
    if (!entity_name) {
      const vehMatch = cleanedText.match(/\b((?:Truck|Vehicle|Van|Bus|Unit|Fleet|Rig|Container|Forklift|Car)\s*(?:#|No\.?|ID)?\s*[A-Z0-9\-]+(?:\s*\([^)]{2,20}\))?)/i);
      if (vehMatch) entity_name = vehMatch[1].trim();
    }

    // 4. Holder / Vendor / Owner
    const holder_name = extractLabeledValue(lines, /(?:holder\s*[\/|l]\s*vendor|policy\s*holder|holder|vendor|issued\s*to|contractor|applicant|insured|owner\s*name)\s*[:\-]?/i);

    // 5. License / Policy / Permit Reference No
    const ref_no = extractLabeledValue(lines, /(?:license\s*no\.?|licence\s*no\.?|permit\s*no\.?|policy\s*no\.?|policy\s*#|certificate\s*no\.?|cert\.?\s*no\.?|ref(?:erence)?\s*(?:no\.?|#)|contract\s*(?:id|no\.?)|registration\s*#)\s*[:\-]?/i);

    // 6. Renewal Cost / Amount / Fee
    let renewal_cost = null;
    const costLine = extractLabeledValue(lines, /(?:renewal\s*cost|renewal\s*fee|annual\s*fee|total\s*amount|amount\s*due|policy\s*premium|fee|cost|price|amount)\s*[:\-]?/i);
    const costSources = [costLine, cleanedText];
    for (const src of costSources) {
      if (!src) continue;
      const cm = src.match(/(?:USD|PKR|EUR|GBP|CAD|AUD|Rs\.?|\$|£|€)\s*([\d,]+(?:\.\d{1,2})?)/i)
        || (src === costLine ? src.match(/([\d,]+(?:\.\d{1,2})?)\s*(?:USD|PKR|EUR|GBP|CAD|AUD|Rs\.?)?/i) : null);
      if (cm) {
        const val = parseFloat(cm[1].replace(/,/g, ''));
        if (!Number.isNaN(val) && val > 0 && val < 10000000) {
          renewal_cost = val;
          break;
        }
      }
    }

    // 7. Email
    const emailMatch = cleanedText.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
    const owner_email = emailMatch ? emailMatch[0].toLowerCase() : '';

    // 8. Category auto-detection — ALWAYS prioritize Document Title before body/banner text!
    let category = '';
    const titleLower = (title || '').toLowerCase();
    const catKeywords = [
      { keys: ['permit', 'safety permit', 'excise', 'clearance'], match: 'Permit' },
      { keys: ['insurance', 'policy', 'coverage', 'premium', 'underwriter'], match: 'Insurance' },
      { keys: ['contract', 'agreement', 'lease', 'msa', 'sla'], match: 'Contract' },
      { keys: ['domain', 'ssl', 'tls', 'dns', 'hosting'], match: 'Domain / SSL' },
      { keys: ['certification', 'certificate', 'iso', 'noc', 'fire safety', 'inspection'], match: 'Certification' },
      { keys: ['license', 'licence', 'operating license', 'driver'], match: 'License' },
    ];
    const resolveCatName = (name) => {
      const found = STATE.categories.find((c) => c.name.toLowerCase() === name.toLowerCase());
      return found ? found.name : name;
    };
    // Priority A: Exact keyword in Document Title
    if (titleLower) {
      for (const c of STATE.categories) {
        if (titleLower.includes(c.name.toLowerCase())) { category = c.name; break; }
      }
      if (!category) {
        for (const ck of catKeywords) {
          if (ck.keys.some((k) => titleLower.includes(k))) { category = resolveCatName(ck.match); break; }
        }
      }
    }
    // Priority B: Keywords in full text
    if (!category) {
      for (const ck of catKeywords) {
        if (ck.keys.some((k) => fullLower.includes(k))) { category = resolveCatName(ck.match); break; }
      }
    }
    // Priority C: Any custom workspace category in full text
    if (!category) {
      for (const c of STATE.categories) {
        if (fullLower.includes(c.name.toLowerCase())) { category = c.name; break; }
      }
    }

    // 9. Deadline type (Hard vs Soft)
    const hardPattern = /(license|licence|permit|insurance|safety|legal|fine|compliance|authority|govt|government|noc|visa|passport|tax|vehicle|commercial|regulatory)/i;
    const softPattern = /(internal|subscription|newsletter|domain|review|optional|marketing|software)/i;
    let deadline_type = 'hard';
    if (hardPattern.test(`${title} ${cleanedText}`)) deadline_type = 'hard';
    else if (softPattern.test(`${title} ${cleanedText}`)) deadline_type = 'soft';

    // 10. Custom Fields extracted automatically
    const custom_fields = [];
    if (ref_no) custom_fields.push({ label: 'License / Ref No', value: ref_no });
    if (holder_name) custom_fields.push({ label: 'Holder / Vendor', value: holder_name });
    if (issued_date) custom_fields.push({ label: 'Issued Date', value: issued_date });

    // 11. Match existing employee if mentioned
    let employee_id = '';
    if (STATE.employees.length) {
      for (const e of STATE.employees) {
        if (
          (holder_name && holder_name.toLowerCase().includes(e.name.toLowerCase())) ||
          (owner_email && e.email && owner_email === e.email.toLowerCase()) ||
          fullLower.includes(e.name.toLowerCase())
        ) {
          employee_id = String(e.id);
          break;
        }
      }
    }

    // 12. Concise notes summary
    const noteParts = [];
    if (ref_no) noteParts.push(`Ref: ${ref_no}`);
    if (holder_name) noteParts.push(`Holder: ${holder_name}`);
    if (issued_date) noteParts.push(`Issued: ${issued_date}`);

    return {
      title,
      category,
      entity_name,
      holder_name,
      holder_type: holder_name ? detectHolderType(holder_name, cleanedText) : 'Employee',
      ref_no,
      notice_date,
      expiry_date: expiryRes.best,
      all_dates_count: expiryRes.all.length,
      grace_date,
      issued_date,
      renewal_cost,
      owner_email,
      deadline_type,
      employee_id,
      custom_fields,
      notes: noteParts.join(' | '),
    };
  }


  async function hashFileQuick(file) {
    try {
      const buf = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return `${file.name}:${file.size}:${file.lastModified}`;
    }
  }

  async function runRenewOcr(file, statusEl, dateInput, costInput, fileNameInput, currentItem) {
    if (!file || !currentItem) return;
    statusEl.classList.remove('hidden', 'ok', 'warn');

    // Strong duplicate check: exact file name OR stored SHA-256 hash
    const fileHash = await hashFileQuick(file);
    const savedHashes = JSON.parse(localStorage.getItem('rp_file_hashes') || '{}');
    const prevHash = savedHashes[currentItem.id];
    const sameName = currentItem.file_name && file.name.trim().toLowerCase() === String(currentItem.file_name).trim().toLowerCase();
    const sameHash = prevHash && prevHash === fileHash;

    if (sameName || sameHash) {
      statusEl.classList.add('warn');
      statusEl.style.background = 'var(--red-soft)';
      statusEl.style.color = 'var(--red)';
      statusEl.innerHTML = `<strong>Duplicate Old File Blocked!</strong> You uploaded the exact same file ("${esc(file.name)}") as before. Please upload the <strong>newly renewed</strong> certificate.`;
      if (fileNameInput) fileNameInput.value = '';
      playAlertTone(true);
      return;
    }

    statusEl.style.background = '';
    statusEl.style.color = '';
    if (fileNameInput) fileNameInput.value = file.name;
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      statusEl.classList.add('warn');
      statusEl.textContent = `PDF attached (${file.name}). Enter the new expiry date manually below.`;
      return;
    }

    statusEl.textContent = 'Scanning renewed certificate with Smart OCR...';
    try {
      const canvas = await preprocessImageForOcr(file);
      const Tesseract = await loadTesseract();
      const { data } = await Tesseract.recognize(canvas, 'eng');
      const parsed = parseSmartDocument(data?.text || '');

      if (parsed.expiry_date) {
        if (parsed.expiry_date <= currentItem.expiry_date) {
          statusEl.classList.add('warn');
          statusEl.style.background = 'var(--red-soft)';
          statusEl.style.color = 'var(--red)';
          statusEl.innerHTML = `<strong>Old / Same Expiry Detected (${esc(parsed.expiry_date)})!</strong> Current expiry is ${esc(currentItem.expiry_date)}. Please upload the newly renewed document.`;
          playAlertTone(true);
          return;
        }
        dateInput.value = parsed.expiry_date;
        if (costInput && parsed.renewal_cost !== null) costInput.value = parsed.renewal_cost;
        statusEl.classList.add('ok');
        statusEl.innerHTML = `<strong>New renewal verified!</strong> OCR detected expiry <strong>${esc(parsed.expiry_date)}</strong>${parsed.renewal_cost !== null ? ` &amp; cost <strong>$${parsed.renewal_cost}</strong>` : ''}. Click submit to archive the old version.`;
        dateInput.dataset.pendingHash = fileHash;
      } else {
        statusEl.classList.add('warn');
        statusEl.textContent = 'Could not read expiry date clearly from photo. Please enter the new expiry date manually.';
      }
    } catch (err) {
      statusEl.classList.add('warn');
      statusEl.textContent = `OCR note: ${err.message}`;
    }
  }

  async function handleOcrFile(file, statusEl, targetDateInput, targetTitleInput, targetFileInput, isFullForm = false) {
    if (!file) return;
    if (targetFileInput) targetFileInput.value = file.name;

    statusEl.classList.remove('hidden', 'ok', 'warn');
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
      statusEl.classList.add('warn');
      statusEl.textContent = `PDF attached (${file.name}). For instant browser OCR, upload a photo/PNG/JPG — or enter fields manually below.`;
      return;
    }

    statusEl.textContent = 'Enhancing blurry photo (2x upscale + contrast stretch + sharpen)...';
    try {
      const canvas = await preprocessImageForOcr(file);
      statusEl.textContent = 'Loading lightweight browser OCR engine ($0 server load)...';
      const Tesseract = await loadTesseract();
      statusEl.textContent = 'Reading document & auto-filling all detected fields...';
      const { data } = await Tesseract.recognize(canvas, 'eng');
      const rawText = data?.text || '';
      const parsed = parseSmartDocument(rawText);
      const filled = [];

      if (parsed.expiry_date && targetDateInput) {
        targetDateInput.value = parsed.expiry_date;
        filled.push(`Expiry: ${parsed.expiry_date}`);
      }
      if (parsed.title && targetTitleInput) {
        targetTitleInput.value = parsed.title;
        filled.push('Title');
      }

      if (isFullForm) {
        if (parsed.category) {
          const sel = $('item-category');
          if (!Array.from(sel.options).some((o) => o.value === parsed.category)) {
            const opt = document.createElement('option');
            opt.value = parsed.category;
            opt.textContent = parsed.category;
            sel.appendChild(opt);
          }
          sel.value = parsed.category;
          filled.push(`Category: ${parsed.category}`);
        }
        if (parsed.entity_name) {
          $('item-entity').value = parsed.entity_name;
          filled.push('Entity/Asset');
        }
        if (parsed.notice_date) {
          $('item-notice').value = parsed.notice_date;
          filled.push(`Notice: ${parsed.notice_date}`);
        }
        if (parsed.grace_date) {
          $('item-grace').value = parsed.grace_date;
          filled.push('Grace Date');
        }
        if (parsed.renewal_cost !== null) {
          $('item-cost').value = parsed.renewal_cost;
          filled.push(`Cost: $${parsed.renewal_cost}`);
        }
        if (parsed.deadline_type) {
          $('item-type').value = parsed.deadline_type;
          filled.push(`Type: ${parsed.deadline_type.toUpperCase()}`);
        }
        if (parsed.owner_email) {
          $('item-owner-email').value = parsed.owner_email;
          filled.push('Owner Email');
        }
        const hintEl = $('ocr-holder-hint');
        if (parsed.employee_id) {
          $('item-employee').value = parsed.employee_id;
          $('item-holder-name').value = '';
          $('item-holder-type').value = '';
          if (hintEl) {
            hintEl.textContent = `Matched existing Staff/Vendor record (no duplicate will be created).`;
            hintEl.classList.remove('hidden');
          }
          filled.push('Staff Linked');
        } else if (parsed.holder_name) {
          $('item-holder-name').value = parsed.holder_name;
          $('item-holder-type').value = parsed.holder_type || 'Vendor';
          const empSel = $('item-employee');
          const pendingVal = `__pending__:${parsed.holder_name}`;
          let opt = Array.from(empSel.options).find((o) => o.value === pendingVal);
          if (!opt) {
            opt = document.createElement('option');
            opt.value = pendingVal;
            opt.textContent = `${parsed.holder_name} (${parsed.holder_type} — auto-save)`;
            empSel.appendChild(opt);
          }
          empSel.value = pendingVal;
          if (hintEl) {
            hintEl.textContent = `Auto-filled ${parsed.holder_type}: "${parsed.holder_name}" — saves directly into ${parsed.holder_type === 'Vendor' ? 'Vendors' : 'Staff'}.`;
            hintEl.classList.remove('hidden');
          }
          filled.push(`${parsed.holder_type}: ${parsed.holder_name}`);
        }
        if (parsed.notes && !$('item-notes').value.trim()) {
          $('item-notes').value = parsed.notes;
          filled.push('Notes');
        }
        if (parsed.custom_fields.length) {
          const existing = collectCustomFields();
          const merged = [...existing];
          parsed.custom_fields.forEach((cf) => {
            if (!merged.some((x) => x.label.toLowerCase() === cf.label.toLowerCase())) merged.push(cf);
          });
          renderCustomFieldInputs(merged);
          filled.push(`${parsed.custom_fields.length} Custom Field(s)`);
        }
      }

      if (filled.length) {
        statusEl.classList.add('ok');
        const chips = filled.map((x) => `<span class="ocr-chip">${esc(x)}</span>`).join('');
        statusEl.innerHTML = `<strong>Smart OCR auto-filled ${filled.length} field(s):</strong><div class="ocr-chips">${chips}</div><div style="font-size:11px;margin-top:4px;opacity:.85;">Review values quickly before saving.</div>`;
      } else {
        statusEl.classList.add('warn');
        statusEl.textContent = 'Photo scanned, but no clear fields were detected. Try closer lighting or fill manually.';
      }
    } catch (err) {
      statusEl.classList.add('warn');
      statusEl.textContent = `OCR note: ${err.message}`;
    }
  }

  // ── Data Loading ──
  async function loadWorkspace() {
    if (STATE.mode === 'demo') {
      const demo = seedDemoData();
      STATE.user = demo.user;
      STATE.items = demo.items;
      STATE.categories = demo.categories;
      STATE.branches = demo.branches;
      STATE.employees = demo.employees;
      STATE.approvals = demo.approvals;
      STATE.notifications = demo.notifications;
      STATE.auditLogs = demo.auditLogs;
      STATE.holidays = demo.holidays || [];
      STATE.demoHistory = demo.history || {};
      showApp();
      return;
    }

    const res = await api('/bootstrap');
    STATE.user = res.user;
    STATE.items = res.items || [];
    STATE.categories = res.categories || [];
    STATE.branches = res.branches || [];
    STATE.employees = res.employees || [];
    STATE.approvals = res.approvals || [];
    STATE.notifications = res.notifications || [];
    STATE.auditLogs = res.auditLogs || [];
    STATE.holidays = res.holidays || [];
    showApp();
  }

  async function refreshWorkspace() {
    if (STATE.mode === 'demo') {
      saveDemoState();
      renderAll();
      return;
    }
    const res = await api('/bootstrap');
    STATE.user = res.user;
    STATE.items = res.items || [];
    STATE.categories = res.categories || [];
    STATE.branches = res.branches || [];
    STATE.employees = res.employees || [];
    STATE.approvals = res.approvals || [];
    STATE.notifications = res.notifications || [];
    STATE.auditLogs = res.auditLogs || [];
    STATE.holidays = res.holidays || [];
    renderAll();
  }

  function showAuth() {
    $('magic-view').classList.add('hidden');
    $('app-view').classList.add('hidden');
    $('auth-view').classList.remove('hidden');
  }

  function showApp() {
    $('magic-view').classList.add('hidden');
    $('auth-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    renderAll();
  }

  // ── Navigation ──
  function switchView(view) {
    STATE.activeView = view;
    document.querySelectorAll('.sb-item[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === view);
    });
    document.querySelectorAll('main.content[id^="view-"]').forEach((m) => {
      m.classList.toggle('hidden', m.id !== `view-${view}`);
    });
    $('sidebar').classList.remove('mobile-open');
    $('mobile-backdrop').classList.remove('open');
    if (view === 'calendar') renderCalendar();
    if (view === 'budget') renderBudget();
  }

  // ── Rendering Functions ──
  function renderAll() {
    if (!STATE.user) return;
    $('topbar-company').textContent = STATE.user.company_name || 'RenewPing';
    const planSb = String(STATE.user.plan || 'free').toLowerCase(); const isProSb = planSb === 'pro' || planSb === 'vault';
    $('sb-plan-info').textContent = isProSb ? `${planSb.toUpperCase()} · ${STATE.items.length} Docs · Unlimited` : `FREE · ${STATE.items.length}/${STATE.user.item_limit || 5} Docs · ${STATE.employees.length}/${STATE.user.employee_limit || 1} Slot`;
    if ($('sb-upgrade-btn')) $('sb-upgrade-btn').classList.toggle('hidden', isProSb);
    if ($('settings-upgrade-btn')) $('settings-upgrade-btn').classList.toggle('hidden', isProSb);
    $('print-title').textContent = `${STATE.user.company_name} — Compliance Audit Report`;
    $('print-date').textContent = `Generated ${new Date().toLocaleDateString()}`;

    // Approvals badge
    const pendingCount = STATE.approvals.filter((a) => a.status === 'pending').length;
    const badge = $('sb-approval-badge');
    badge.textContent = pendingCount;
    badge.classList.toggle('hidden', pendingCount === 0);

    // Populate dropdowns
    populateSelects();
    renderDashboard();
    renderItems();
    renderApprovals();
    renderCalendar();
    renderStaff();
    renderVendors();
    renderCategories();
    renderBranches();
    renderHolidays();
    renderBudget();
    renderAudit();
    renderNotifications();
    renderSettings();
  }

  function populateSelects() {
    const catFilter = $('cat-filter');
    const prevCat = catFilter.value || 'all';
    catFilter.innerHTML = `<option value="all">All Categories</option>` + STATE.categories.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
    catFilter.value = prevCat;

    const brFilter = $('branch-filter');
    const prevBr = brFilter.value || 'all';
    brFilter.innerHTML = `<option value="all">All Branches</option>` + STATE.branches.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');
    brFilter.value = prevBr;

    const itemCat = $('item-category');
    itemCat.innerHTML = STATE.categories.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('') || `<option value="License">License</option>`;

    const itemBr = $('item-branch');
    itemBr.innerHTML = `<option value="">— None —</option>` + STATE.branches.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');

    const branchOpts = `<option value="">— None —</option>` + STATE.branches.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('');
    if ($('staff-branch')) $('staff-branch').innerHTML = branchOpts;
    if ($('vendor-branch')) $('vendor-branch').innerHTML = branchOpts;

    const itemEmp = $('item-employee');
    const staffOnly = STATE.employees.filter((e) => e.type !== 'Vendor');
    const vendorsOnly = STATE.employees.filter((e) => e.type === 'Vendor');
    itemEmp.innerHTML = `<option value="">— None —</option>`
      + (staffOnly.length ? `<optgroup label="Staff">${staffOnly.map((e) => `<option value="${e.id}">${esc(e.name)} (${esc(e.type)})</option>`).join('')}</optgroup>` : '')
      + (vendorsOnly.length ? `<optgroup label="Vendors">${vendorsOnly.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</optgroup>` : '');
  }

  function getEntityType(it) {
    if (it.employee_id) {
      const emp = STATE.employees.find((e) => Number(e.id) === Number(it.employee_id));
      if (emp) return emp.type === 'Vendor' ? 'vendor' : 'staff';
    }
    const name = String(it.entity_name || '').trim().toLowerCase();
    if (name) {
      const empByName = STATE.employees.find((e) => String(e.name || '').trim().toLowerCase() === name);
      if (empByName) return empByName.type === 'Vendor' ? 'vendor' : 'staff';
    }
    return 'general';
  }

  function entityTypeBadge(type) {
    if (type === 'vendor') return '<span class="badge badge-yellow">Vendor</span>';
    if (type === 'staff') return '<span class="badge badge-blue">Staff</span>';
    return '<span class="badge badge-gray">General</span>';
  }

  function renderDashboard() {
    const total = STATE.items.length;
    let expired = 0, soon = 0, cost90 = 0;
    STATE.items.forEach((it) => {
      const st = statusOf(it);
      if (st.key === 'expired') expired++;
      else if (st.key === 'soon') soon++;
      if (st.left >= 0 && st.left <= 90) cost90 += Number(it.renewal_cost || 0);
    });
    const score = total === 0 ? 100 : Math.round(((total - expired) / total) * 100);
    $('kpi-score').textContent = `${score}%`;
    $('kpi-score-bar').style.width = `${score}%`;
    $('kpi-expired').textContent = expired;
    $('kpi-soon').textContent = soon;
    $('kpi-cost').textContent = money(cost90);
    $('dash-sub').textContent = `${total} docs · ${STATE.employees.length} staff/vendors`;

    const dashStatus = STATE.dashStatusFilter || 'urgent';
    const dashType = STATE.dashTypeFilter || 'all';
    const dashLimitRaw = STATE.dashLimit || '5';
    const filtered = STATE.items
      .map((it) => ({ it, st: statusOf(it), et: getEntityType(it) }))
      .filter((x) => {
        if (dashType !== 'all' && x.et !== dashType) return false;
        if (dashStatus === 'urgent') return x.st.left <= 30;
        if (dashStatus === 'expired') return x.st.key === 'expired';
        if (dashStatus === 'soon') return x.st.key === 'soon';
        if (dashStatus === 'safe') return x.st.key === 'safe';
        return true;
      })
      .sort((a, b) => a.st.left - b.st.left);

    const displayList = dashLimitRaw === 'all' ? filtered : filtered.slice(0, Number(dashLimitRaw) || 5);
    const countBadge = $('dash-count-badge');
    if (countBadge) countBadge.textContent = `${displayList.length}/${filtered.length}`;

    const urgentEl = $('dash-urgent-list');
    if (!displayList.length) {
      urgentEl.innerHTML = `<div class="empty-state" style="padding:20px;">No items.</div>`;
    } else {
      const moreCount = Math.max(0, filtered.length - displayList.length);
      urgentEl.innerHTML = displayList
        .map(({ it, st, et }, idx) => `
          <div class="item-row">
            <div class="row-num">${idx + 1}</div>
            <div style="min-width:0;">
              <div class="item-title">
                ${esc(it.title)}
                ${it.deadline_type === 'hard' ? '<span class="badge badge-red">HARD</span>' : ''}
                ${entityTypeBadge(et)}
              </div>
              <div class="item-meta">${esc(it.category)}${it.entity_name ? ' · ' + esc(it.entity_name) : ''}${it.branch_name ? ' · ' + esc(it.branch_name) : ''}</div>
            </div>
            <div><div style="font-weight:600;font-size:13px;">${esc(it.expiry_date)}</div></div>
            <div><span class="badge ${st.cls}">${esc(st.label)}</span></div>
            <div style="font-weight:600;font-size:13px;">${money(it.renewal_cost)}</div>
            <div class="row-actions">
              <button class="btn btn-secondary btn-sm" data-action="detail" data-id="${it.id}">Details</button>
              <button class="btn btn-accent btn-sm" data-action="renew" data-id="${it.id}">Renew</button>
            </div>
          </div>`)
        .join('')
        + (moreCount > 0 ? `<div class="dash-more-foot"><span>+${moreCount} more</span><button class="btn btn-secondary btn-sm" data-action="dash-expand-all" type="button">Show All Here (${filtered.length})</button></div>` : '');
    }

    const pending = STATE.approvals.filter((a) => a.status === 'pending').slice(0, 5);
    const appPrev = $('dash-approvals-preview');
    if (!pending.length) {
      appPrev.innerHTML = `<div class="empty-state" style="padding:14px;">None pending.</div>`;
    } else {
      appPrev.innerHTML = pending
        .map((a, idx) => `
          <div class="item-row" style="grid-template-columns:36px 2fr 1fr 1fr auto;">
            <div class="row-num">${idx + 1}</div>
            <div>
              <div style="font-weight:600;font-size:13.5px;">${esc(a.item_title)}</div>
              <div style="font-size:12px;color:var(--muted);">${esc(a.submitted_by)}</div>
            </div>
            <div class="item-meta">Old: ${esc(a.current_expiry || '—')}</div>
            <div style="font-weight:700;color:var(--accent);font-size:13px;">New: ${esc(a.new_expiry_date)}</div>
            <div class="row-actions"><button class="btn btn-accent btn-sm" data-action="goto-approvals">Review</button></div>
          </div>`)
        .join('');
    }
  }

  function renderItems() {
    const q = STATE.searchQuery.toLowerCase().trim();
    const list = STATE.items
      .map((it) => ({ it, st: statusOf(it), et: getEntityType(it) }))
      .filter(({ it, st, et }) => {
        if (STATE.filterStatus === 'hard' && it.deadline_type !== 'hard') return false;
        if (STATE.filterStatus !== 'all' && STATE.filterStatus !== 'hard' && st.key !== STATE.filterStatus) return false;
        if (STATE.filterType !== 'all' && et !== STATE.filterType) return false;
        if (STATE.filterCat !== 'all' && it.category !== STATE.filterCat) return false;
        if (STATE.filterBranch !== 'all' && it.branch_name !== STATE.filterBranch) return false;
        if (q) {
          const hay = `${it.title} ${it.category} ${it.entity_name} ${it.branch_name} ${it.owner_email} ${it.notes} ${et}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (STATE.sortBy === 'latest') return b.st.left - a.st.left;
        if (STATE.sortBy === 'cost') return Number(b.it.renewal_cost || 0) - Number(a.it.renewal_cost || 0);
        if (STATE.sortBy === 'title') return String(a.it.title || '').localeCompare(String(b.it.title || ''));
        return a.st.left - b.st.left;
      });

    const sub = $('items-sub');
    if (sub) sub.textContent = `${list.length} of ${STATE.items.length}`;

    const container = $('items-list');
    if (!list.length) {
      container.innerHTML = `<div class="empty-state">No items.</div>`;
      return;
    }

    container.innerHTML = list
      .map(({ it, st, et }, idx) => {
        const checks = parseChecklist(it.checklist_json);
        const doneChecks = checks.filter((c) => c.done).length;
        return `
        <div class="item-row">
          <div class="row-num">${idx + 1}</div>
          <div style="min-width:0;">
            <div class="item-title">
              ${esc(it.title)}
              <span class="badge ${it.deadline_type === 'hard' ? 'badge-red' : 'badge-gray'}">${it.deadline_type === 'hard' ? 'Hard' : 'Soft'}</span>
              ${entityTypeBadge(et)}
              ${checks.length ? `<span class="badge badge-blue">${doneChecks}/${checks.length}</span>` : ''}
            </div>
            <div class="item-meta">${esc(it.category)} · ${esc(it.entity_name || '—')} ${it.branch_name ? '· ' + esc(it.branch_name) : ''}</div>
          </div>
          <div><div style="font-weight:600;font-size:13px;">${esc(it.expiry_date)}</div></div>
          <div><span class="badge ${st.cls}">${esc(st.label)}</span></div>
          <div style="font-weight:600;font-size:13px;">${money(it.renewal_cost)}</div>
          <div class="row-actions">
            <button class="btn btn-secondary btn-sm" data-action="detail" data-id="${it.id}">Details</button>
            <button class="btn btn-accent btn-sm" data-action="renew" data-id="${it.id}">Renew</button>
            <button class="btn btn-secondary btn-sm" data-action="magic" data-id="${it.id}">Link</button>
            <button class="btn btn-secondary btn-sm" data-action="edit" data-id="${it.id}">Edit</button>
            <button class="btn btn-danger btn-sm" data-action="delete" data-id="${it.id}">Del</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderApprovals() {
    const el = $('approvals-list');
    if (!STATE.approvals.length) {
      el.innerHTML = `<div class="empty-state">Approval Queue is empty. Send a Magic Upload Link from any document to collect renewals safely.</div>`;
      return;
    }
    el.innerHTML = STATE.approvals
      .map(
        (a, idx) => `
        <div class="approval-row">
          <div class="row-num">${idx + 1}</div>
          <div style="min-width:0;">
            <div class="item-title">${esc(a.item_title)} <span class="badge ${a.status === 'pending' ? 'badge-yellow' : a.status === 'approved' ? 'badge-green' : 'badge-red'}">${esc(a.status)}</span></div>
            <div class="item-meta">${esc(a.submitted_by)}${a.notes ? ' · ' + esc(a.notes) : ''}</div>
          </div>
          <div style="font-size:13px;font-weight:600;">${esc(a.current_expiry || '—')}</div>
          <div style="font-size:13px;font-weight:700;color:var(--accent);">${esc(a.new_expiry_date)}</div>
          <div class="item-meta">${esc(a.review_note || (a.status === 'pending' ? 'Pending' : 'Done'))}</div>
          <div class="row-actions">
            ${
              a.status === 'pending'
                ? `<button class="btn btn-accent btn-sm" data-action="approve" data-id="${a.id}">Approve</button>
                   <button class="btn btn-danger btn-sm" data-action="reject" data-id="${a.id}">Reject</button>`
                : `<span class="badge badge-gray">Reviewed</span>`
            }
          </div>
        </div>`
      )
      .join('');
  }

  function renderCalendar() {
    const y = STATE.calDate.getFullYear();
    const m = STATE.calDate.getMonth();
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    $('cal-month-label').textContent = `${monthNames[m]} ${y}`;

    const firstDay = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const prevMonthDays = new Date(y, m, 0).getDate();

    const byDate = {};
    STATE.items.forEach((it) => {
      if (!byDate[it.expiry_date]) byDate[it.expiry_date] = [];
      byDate[it.expiry_date].push(it);
    });

    const headers = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="cal-head">${d}</div>`).join('');
    let cells = '';
    const totalCells = Math.ceil((firstDay + daysInMonth) / 7) * 7;

    for (let i = 0; i < totalCells; i++) {
      let dayNum, iso, dim = false;
      if (i < firstDay) {
        dayNum = prevMonthDays - firstDay + 1 + i;
        dim = true;
        const pm = m === 0 ? 12 : m;
        const py = m === 0 ? y - 1 : y;
        iso = `${py}-${pad2(pm)}-${pad2(dayNum)}`;
      } else if (i >= firstDay + daysInMonth) {
        dayNum = i - (firstDay + daysInMonth) + 1;
        dim = true;
        const nm = m === 11 ? 1 : m + 2;
        const ny = m === 11 ? y + 1 : y;
        iso = `${ny}-${pad2(nm)}-${pad2(dayNum)}`;
      } else {
        dayNum = i - firstDay + 1;
        iso = `${y}-${pad2(m + 1)}-${pad2(dayNum)}`;
      }
      const evs = byDate[iso] || [];
      const chips = evs
        .map((it) => {
          const st = statusOf(it);
          const bg = st.key === 'expired' ? '#fef2f2;color:#dc2626' : st.key === 'soon' ? '#fffbeb;color:#b45309' : '#ecfdf5;color:#059669';
          return `<span class="cal-chip" style="background:${bg};" data-action="detail" data-id="${it.id}">${esc(it.title)}</span>`;
        })
        .join('');
      cells += `<div class="cal-cell ${dim ? 'dim' : ''}"><div class="cal-num">${dayNum}</div>${chips}</div>`;
    }
    $('calendar-grid').innerHTML = `<div class="cal-grid">${headers}${cells}</div>`;
  }

  function renderPersonCard(e, badgeCls, idx) {
    const linkedCount = STATE.items.filter((it) => Number(it.employee_id) === Number(e.id)).length;
    const pUser = e.portal_username || String(e.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const pwBadge = e.password_updated_at ? `<span class="badge badge-yellow" title="${esc(e.password_note || '')}">PW Changed</span>` : '';
    const contactParts = [e.role_title && e.role_title !== 'Auto-detected Vendor' ? e.role_title : '', e.branch_name || '', e.phone || '', e.email || ''].filter(Boolean);
    return `
      <div class="person-row">
        <div class="row-num">${idx + 1}</div>
        <div style="min-width:0;">
          <div class="item-title">${esc(e.name)} <span class="badge ${badgeCls}">${esc(e.type)}</span> ${pwBadge}</div>
          ${contactParts.length ? `<div class="item-meta">${esc(contactParts.join(' · '))}</div>` : ''}
        </div>
        <div style="font-size:13px;font-weight:600;color:var(--text);font-family:monospace;">${esc(pUser)}</div>
        <div><span class="badge badge-gray">${linkedCount}</span></div>
        <div class="row-actions">
          <button class="btn btn-secondary btn-sm" data-action="person-detail" data-id="${e.id}">Details</button>
          <button class="btn btn-danger btn-sm" data-action="del-emp" data-id="${e.id}">Del</button>
        </div>
      </div>`;
  }


  function openPersonModal(empId) {
    const e = STATE.employees.find((x) => Number(x.id) === Number(empId));
    if (!e) return;
    const pUser = e.portal_username || String(e.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const pPassRaw = e.portal_password || '';
    const pPass = pPassRaw.startsWith('pbkdf2$') ? 'Hidden (user-set)' : (pPassRaw || '—');
    const linked = STATE.items.filter((it) => Number(it.employee_id) === Number(e.id));
    const badgeCls = e.type === 'Vendor' ? 'badge-green' : 'badge-blue';
    const pwAlert = e.password_updated_at
      ? `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:9px;padding:9px 11px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
           <span style="font-size:12px;color:#92400e;"><strong>Password changed</strong>${e.password_note ? ' · ' + esc(e.password_note) : ''}</span>
           <button type="button" class="btn btn-secondary btn-sm" data-action="ack-pw" data-id="${e.id}">Mark Reviewed</button>
         </div>`
      : '';

    $('pm-title').textContent = e.name;
    $('pm-body').innerHTML = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
        <span class="badge ${badgeCls}">${esc(e.type)}</span>
        ${e.branch_name ? `<span class="badge badge-gray">${esc(e.branch_name)}</span>` : ''}
        <span class="badge badge-gray">${linked.length} doc(s)</span>
      </div>
      ${pwAlert}
      <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:12px;font-size:13px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div><div style="font-size:11px;color:var(--muted);text-transform:uppercase;font-weight:700;">Role</div><div style="font-weight:600;">${esc(e.role_title || '—')}</div></div>
          <div><div style="font-size:11px;color:var(--muted);text-transform:uppercase;font-weight:700;">Phone</div><div style="font-weight:600;">${esc(e.phone || '—')}</div></div>
          <div style="grid-column:1/-1;"><div style="font-size:11px;color:var(--muted);text-transform:uppercase;font-weight:700;">Email</div><div style="font-weight:600;">${esc(e.email || '—')}</div></div>
        </div>
      </div>

      <div style="background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:14px;">
        <div style="font-size:12px;font-weight:700;color:var(--muted);text-transform:uppercase;margin-bottom:8px;">Portal Login</div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-size:13px;">
          <span style="color:var(--muted);">ID</span>
          <code style="font-weight:700;background:#fff;border:1px solid var(--border);padding:3px 8px;border-radius:6px;">${esc(pUser)}</code>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;">
          <span style="color:var(--muted);">Password</span>
          <div style="display:flex;align-items:center;gap:6px;">
            <code id="pm-pw-val" data-pw="${esc(pPass)}" data-shown="0" style="font-weight:700;background:#fff;border:1px solid var(--border);padding:3px 8px;border-radius:6px;">••••••</code>
            <button type="button" class="btn btn-secondary btn-sm" id="pm-pw-toggle">Show</button>
          </div>
        </div>
        <div style="margin-top:10px;display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" class="btn btn-accent btn-sm" data-action="copy-login" data-id="${e.id}">Copy Login</button>
        </div>
      </div>

      <div>
        <div style="font-size:12px;font-weight:700;color:var(--muted);text-transform:uppercase;margin-bottom:6px;">Linked Documents (${linked.length})</div>
        ${
          linked.length
            ? linked.map((it) => {
                const st = statusOf(it);
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);font-size:13px;">
                  <div style="min-width:0;">
                    <div style="font-weight:600;">${esc(it.title)}</div>
                    <div style="font-size:11.5px;color:var(--muted);">${esc(it.category)} · ${esc(it.expiry_date)}</div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
                    <span class="badge ${st.cls}">${esc(st.label)}</span>
                    <button type="button" class="btn btn-secondary btn-sm" data-action="detail" data-id="${it.id}">Open</button>
                  </div>
                </div>`;
              }).join('')
            : `<div style="font-size:12.5px;color:var(--muted);padding:8px 0;">No linked documents.</div>`
        }
      </div>

      <div class="modal-foot" style="margin-top:14px;">
        <button type="button" class="btn btn-danger btn-sm" data-action="del-emp" data-id="${e.id}">Delete</button>
        <button type="button" class="btn btn-secondary btn-sm" data-close="person-modal">Close</button>
      </div>`;

    const toggleBtn = $('pm-pw-toggle');
    if (toggleBtn) {
      toggleBtn.onclick = () => {
        const el = $('pm-pw-val');
        const shown = el.dataset.shown === '1';
        el.textContent = shown ? '••••••' : el.dataset.pw;
        el.dataset.shown = shown ? '0' : '1';
        toggleBtn.textContent = shown ? 'Show' : 'Hide';
      };
    }

    openModal('person-modal');
  }

  function renderStaff() {
    const limit = STATE.user?.employee_limit || 1;
    const list = STATE.employees.filter((e) => e.type !== 'Vendor');
    $('staff-limit-sub').textContent = `${list.length} staff · Slots: ${STATE.employees.length}/${limit}`;
    const grid = $('staff-grid');
    if (!list.length) {
      grid.innerHTML = `<div class="empty-state" style="padding:22px;">No staff added.</div>`;
      return;
    }
    grid.innerHTML = list.map((e, idx) => renderPersonCard(e, 'badge-blue', idx)).join('');
  }

  function renderVendors() {
    const limit = STATE.user?.employee_limit || 1;
    const list = STATE.employees.filter((e) => e.type === 'Vendor');
    $('vendor-limit-sub').textContent = `${list.length} vendors · Slots: ${STATE.employees.length}/${limit}`;
    const grid = $('vendors-grid');
    if (!list.length) {
      grid.innerHTML = `<div class="empty-state" style="padding:22px;">No vendors added.</div>`;
      return;
    }
    grid.innerHTML = list.map((e, idx) => renderPersonCard(e, 'badge-green', idx)).join('');
  }

  function renderCategories() {
    $('categories-list').innerHTML = STATE.categories.length
      ? STATE.categories
          .map((c, idx) => {
            const count = STATE.items.filter((it) => String(it.category || '').toLowerCase() === String(c.name).toLowerCase()).length;
            return `
            <div class="simple-row">
              <div class="row-num">${idx + 1}</div>
              <div style="display:flex;align-items:center;gap:10px;font-weight:600;font-size:13.5px;">
                <span style="width:11px;height:11px;border-radius:50%;background:${esc(c.color || '#059669')};display:inline-block;flex-shrink:0;"></span>
                ${esc(c.name)}
              </div>
              <div><span class="badge badge-gray">${count}</span></div>
              <div class="row-actions">
                <button class="btn btn-danger btn-sm" data-action="del-cat" data-id="${c.id}">Del</button>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="empty-state" style="padding:18px;">No categories.</div>`;
  }

  function renderBranches() {
    $('branches-list').innerHTML = STATE.branches.length
      ? STATE.branches
          .map((b, idx) => {
            const count = STATE.items.filter((it) => String(it.branch_name || '').toLowerCase() === String(b.name).toLowerCase()).length;
            return `
            <div class="simple-row">
              <div class="row-num">${idx + 1}</div>
              <div>
                <div style="font-weight:600;font-size:13.5px;">${esc(b.name)}</div>
                ${b.location ? `<div class="item-meta">${esc(b.location)}</div>` : ''}
              </div>
              <div><span class="badge badge-gray">${count}</span></div>
              <div class="row-actions">
                <button class="btn btn-danger btn-sm" data-action="del-branch" data-id="${b.id}">Del</button>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="empty-state" style="padding:18px;">No branches.</div>`;
  }

  function renderHolidays() {
    const el = $('holidays-list');
    if (!el) return;
    if (!STATE.holidays.length) {
      el.innerHTML = `<div class="empty-state" style="padding:18px;">No holidays posted.</div>`;
      return;
    }
    el.innerHTML = STATE.holidays
      .map((hl, idx) => {
        const s = hl.start_date;
        const e = hl.end_date || s;
        const days = Math.max(1, Math.round((new Date(e) - new Date(s)) / 86400000) + 1);
        const left = daysLeft(s);
        const badge = left < 0 ? `<span class="badge badge-gray">Past</span>` : left === 0 ? `<span class="badge badge-green">Today</span>` : `<span class="badge badge-blue">In ${left}d</span>`;
        return `
        <div class="holiday-row">
          <div class="row-num">${idx + 1}</div>
          <div>
            <div class="item-title">${esc(hl.title)} ${badge}</div>
            ${hl.notes ? `<div class="item-meta">${esc(hl.notes)}</div>` : ''}
          </div>
          <div style="font-weight:600;font-size:13px;">${esc(s)}${e !== s ? ' → ' + esc(e) : ''}</div>
          <div><span class="badge badge-green">${days}d</span></div>
          <div class="row-actions">
            <button class="btn btn-danger btn-sm" data-action="del-holiday" data-id="${hl.id}">Del</button>
          </div>
        </div>`;
      })
      .join('');
  }

  function renderBudget() {
    let c30 = 0, c90 = 0, c365 = 0;
    const byCat = {};
    STATE.items.forEach((it) => {
      const left = daysLeft(it.expiry_date);
      const cost = Number(it.renewal_cost || 0);
      if (left <= 30) c30 += cost;
      if (left <= 90) c90 += cost;
      if (left <= 365) {
        c365 += cost;
        byCat[it.category] = (byCat[it.category] || 0) + cost;
      }
    });
    $('bud-30').textContent = money(c30);
    $('bud-90').textContent = money(c90);
    $('bud-365').textContent = money(c365);
    $('bud-avg').textContent = money(c365 / 12);

    const entries = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
    const el = $('budget-breakdown');
    if (!entries.length || c365 === 0) {
      el.innerHTML = `<div class="empty-state" style="padding:16px 0;">Add renewal costs to documents to see category breakdown.</div>`;
      return;
    }
    el.innerHTML = entries
      .map(([cat, total]) => {
        const pct = Math.round((total / c365) * 100);
        return `
        <div style="margin-bottom:12px;">
          <div style="display:flex;justify-content:space-between;font-size:13px;font-weight:600;">
            <span>${esc(cat)}</span><span>${money(total)} (${pct}%)</span>
          </div>
          <div class="progress"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>`;
      })
      .join('');
  }

  function renderAudit() {
    const el = $('audit-list');
    if (!STATE.auditLogs.length) {
      el.innerHTML = `<div class="empty-state">No activity recorded yet.</div>`;
      return;
    }
    el.innerHTML = STATE.auditLogs
      .map(
        (l) => `
        <div style="padding:12px 18px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <div>
            <span class="badge badge-gray" style="margin-right:6px;">${esc(l.action)}</span>
            <strong>${esc(l.actor)}</strong> — <span style="color:var(--muted);">${esc(l.details || '')}</span>
          </div>
          <div style="font-size:11.5px;color:var(--muted);">${esc(String(l.created_at || '').slice(0, 16).replace('T', ' '))}</div>
        </div>`
      )
      .join('');
  }

  function renderNotifications() {
    const unread = STATE.notifications.filter((n) => !n.is_read).length;
    $('notif-dot').classList.toggle('hidden', unread === 0);
    const list = $('notif-list');
    if (!STATE.notifications.length) {
      list.innerHTML = `<div class="empty-state" style="padding:20px;">No alerts yet.</div>`;
      return;
    }
    list.innerHTML = STATE.notifications
      .map(
        (n) => `
        <div class="notif-item ${n.is_read ? '' : 'unread'}" style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
          <div style="min-width:0;">
            <div style="font-weight:600;">${esc(n.title)}</div>
            <div style="color:var(--muted);margin-top:2px;">${esc(n.message)}</div>
            <small>${esc(String(n.created_at || '').slice(0, 16).replace('T', ' '))}</small>
          </div>
          <button type="button" class="btn btn-sm" style="color:var(--red);padding:2px 6px;flex-shrink:0;" data-action="del-notif" data-id="${n.id}" title="Delete alert">×</button>
        </div>`
      )
      .join('');
  }

  function renderSettings() {
    $('set-company').value = STATE.user.company_name || '';
    $('set-email').value = STATE.user.alert_email || '';
    $('set-days').value = STATE.user.reminder_days || '30,7,2,1';
    $('set-escalation').value = STATE.user.escalation_days || 7;
    const limit = STATE.user.item_limit || 5;
    const used = STATE.items.length;
    const pct = Math.min(100, Math.round((used / limit) * 100));
    const planSet = String(STATE.user.plan || 'free').toLowerCase(); const isProSet = planSet === 'pro' || planSet === 'vault';
    $('usage-text').textContent = isProSet ? (planSet === 'vault' ? 'PRO + VAULT · Unlimited + 5 GB Storage' : 'PRO Plan · Unlimited Docs & Staff/Vendors') : `Free Plan · ${STATE.user.employee_limit || 1} Staff/Vendor · ${limit} Docs`;
    $('usage-fill').style.width = `${pct}%`;
    $('usage-count').textContent = `${used} / ${limit} items used`;
  }

  // ── Modals ──
  function openModal(id) {
    $(id).classList.remove('hidden');
  }
  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function openItemModal(item = null) {
    $('ocr-status').classList.add('hidden');
    $('item-form').reset();
    $('item-id').value = item ? item.id : '';
    $('item-file-name').value = item?.file_name || '';
    if ($('item-holder-name')) $('item-holder-name').value = '';
    if ($('item-holder-type')) $('item-holder-type').value = '';
    if ($('ocr-holder-hint')) $('ocr-holder-hint').classList.add('hidden');
    Array.from($('item-employee').options).filter((o) => o.value.startsWith('__pending__:')).forEach((o) => o.remove());
    $('modal-title').textContent = item ? 'Edit Document' : 'Add Document';
    if (item) {
      $('item-title').value = item.title || '';
      $('item-category').value = item.category || 'License';
      $('item-branch').value = item.branch_name || '';
      $('item-employee').value = item.employee_id || '';
      $('item-entity').value = item.entity_name || '';
      $('item-notice').value = item.notice_date || '';
      $('item-expiry').value = item.expiry_date || '';
      $('item-grace').value = item.grace_date || '';
      $('item-type').value = item.deadline_type || 'hard';
      $('item-cost').value = item.renewal_cost ?? '';
      $('item-owner-email').value = item.owner_email || '';
      $('item-notes').value = item.notes || '';
      renderCustomFieldInputs(parseCustomFields(item.custom_fields_json));
    } else {
      renderCustomFieldInputs([]);
    }
    openModal('item-modal');
  }

  async function openDetailModal(itemId, focusRenew = false) {
    const item = STATE.items.find((i) => Number(i.id) === Number(itemId));
    if (!item) return;
    STATE.activeItemId = item.id;
    const st = statusOf(item);
    $('detail-title').textContent = item.title;
    $('detail-summary').innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
        <span class="badge ${st.cls}">${esc(st.label)}</span>
        <span class="badge ${item.deadline_type === 'hard' ? 'badge-red' : 'badge-gray'}">${item.deadline_type === 'hard' ? 'Hard Deadline' : 'Soft Deadline'}</span>
        <span class="badge badge-blue">${esc(item.category)}</span>
      </div>
      <div style="font-size:13px;color:var(--muted);">
        Expiry: <strong style="color:var(--text);">${esc(item.expiry_date)}</strong> ·
        Cost: <strong style="color:var(--text);">${money(item.renewal_cost)}</strong> ·
        ${esc(item.entity_name || '')} ${item.branch_name ? '(' + esc(item.branch_name) + ')' : ''}
      </div>`;

    $('renew-new-date').value = todayIso(365);
    $('renew-file-name').value = '';
    if ($('renew-ocr-status')) { $('renew-ocr-status').classList.add('hidden'); $('renew-ocr-status').style.background = ''; $('renew-ocr-status').style.color = ''; }
    $('renew-new-cost').value = item.renewal_cost || 0;
    const cfs = parseCustomFields(item.custom_fields_json);
    $('detail-custom-fields').innerHTML = cfs.length
      ? `<h4 style="font-size:13px;font-weight:700;margin-bottom:6px;">Custom Fields</h4><div class="cf-badge-list">${cfs.map((c) => `<span class="cf-pill"><strong>${esc(c.label)}:</strong> ${esc(c.value)}</span>`).join('')}</div>`
      : '';
    renderChecklist(item);

    const histEl = $('detail-history');
    histEl.innerHTML = 'Loading history...';
    openModal('detail-modal');
    if (focusRenew) {
      setTimeout(() => {
        const sec = $('detail-renew-section');
        if (sec) {
          sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
          sec.classList.add('highlight-pulse');
          setTimeout(() => sec.classList.remove('highlight-pulse'), 1400);
        }
      }, 80);
    }

    try {
      let hist = [];
      if (STATE.mode === 'demo') {
        hist = STATE.demoHistory[item.id] || [];
      } else {
        const res = await api(`/items/${item.id}/history`);
        hist = res.history || [];
      }
      if (!hist.length) {
        histEl.innerHTML = 'No previous versions archived yet.';
      } else {
        histEl.innerHTML = hist
          .map(
            (h) => `
            <div style="padding:7px 0;border-bottom:1px solid var(--surface-2);">
              <strong>${esc(h.old_expiry_date || '—')} → ${esc(h.new_expiry_date || '—')}</strong> (${money(h.renewal_cost)})<br/>
              <small>${esc(h.changed_by)} · ${esc(h.notes || '')} · ${esc(String(h.created_at || '').slice(0, 10))}</small>
            </div>`
          )
          .join('');
      }
    } catch (e) {
      histEl.innerHTML = `Could not load history: ${esc(e.message)}`;
    }
  }

  function renderChecklist(item) {
    const list = parseChecklist(item.checklist_json);
    const el = $('detail-checklist');
    if (!list.length) {
      el.innerHTML = `<div style="font-size:12.5px;color:var(--muted);padding:4px 0;">No renewal steps added yet.</div>`;
      return;
    }
    el.innerHTML = list
      .map(
        (c, idx) => `
        <div class="check-item ${c.done ? 'done' : ''}">
          <input type="checkbox" ${c.done ? 'checked' : ''} data-check-idx="${idx}" />
          <span style="flex:1;">${esc(c.text)}</span>
          <button class="btn btn-sm" style="color:var(--red);padding:2px 6px;" data-del-check="${idx}">×</button>
        </div>`
      )
      .join('');
  }

  async function saveChecklist(item, list) {
    item.checklist_json = JSON.stringify(list);
    if (STATE.mode === 'demo') {
      saveDemoState();
    } else {
      await api(`/items/${item.id}/checklist`, { method: 'PUT', body: JSON.stringify({ checklist: list }) });
    }
    const cfs = parseCustomFields(item.custom_fields_json);
    $('detail-custom-fields').innerHTML = cfs.length
      ? `<h4 style="font-size:13px;font-weight:700;margin-bottom:6px;">Custom Fields</h4><div class="cf-badge-list">${cfs.map((c) => `<span class="cf-pill"><strong>${esc(c.label)}:</strong> ${esc(c.value)}</span>`).join('')}</div>`
      : '';
    renderChecklist(item);
    renderItems();
  }

  // ── Bulk CSV Parser ──
  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  // ── Magic Link Public View ──
  async function initMagicView() {
    $('auth-view').classList.add('hidden');
    $('app-view').classList.add('hidden');
    $('magic-view').classList.remove('hidden');

    if (STATE.magicToken.startsWith('demo-')) {
      $('magic-item-title').textContent = 'Demo Renewal Upload';
      $('magic-item-sub').textContent = 'Drop a certificate photo — OCR runs directly in your browser.';
      return;
    }

    try {
      const res = await api(`/magic/${STATE.magicToken}`);
      const link = res.link;
      $('magic-item-title').textContent = link.title;
      $('magic-item-sub').textContent = `${link.company_name} · Current expiry: ${link.expiry_date}. Uploads go to Approvals Queue.`;
      if (link.used_at) {
        $('magic-form').innerHTML = `<div class="ocr-status ok">This upload link has already been submitted for manager review.</div>`;
      }
    } catch (e) {
      $('magic-item-title').textContent = 'Link Unavailable';
      $('magic-item-sub').textContent = e.message;
      $('magic-form').classList.add('hidden');
      $('magic-dropzone').classList.add('hidden');
    }
  }

  // ── Event Wiring ──
  function wireEvents() {
    // Auth Tabs
    const setAuthTab = (tab) => {
      ['login', 'signup'].forEach((t) => {
        $(`tab-${t}`)?.classList.toggle('active', t === tab);
        $(`${t}-form`)?.classList.toggle('hidden', t !== tab);
      });
    };
    $('tab-login').addEventListener('click', () => setAuthTab('login'));
    $('tab-signup').addEventListener('click', () => setAuthTab('signup'));

    // Portal login / logout / change password / submit renewal
    $('portal-login-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/portal/login', {
          method: 'POST',
          body: JSON.stringify({ username: $('portal-username').value.trim(), password: $('portal-password').value.trim() }),
        });
        STATE.portalToken = res.token;
        localStorage.setItem('rp_v5_portal_token', res.token);
        showPortalView(res);
      } catch (err) { toast(err.message); }
    });
    $('portal-logout-btn')?.addEventListener('click', () => {
      STATE.portalToken = '';
      localStorage.removeItem('rp_v5_portal_token');
      $('portal-view').classList.add('hidden');
      showAuth();
      setAuthTab('login');
    });
    $('portal-pw-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await fetch('/api/portal/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${STATE.portalToken}` },
          body: JSON.stringify({ new_password: $('portal-new-pw').value.trim() }),
        }).then((r) => r.json());
        if (!res.ok) throw new Error(res.error || 'Could not update password.');
        STATE.portalToken = res.token;
        localStorage.setItem('rp_v5_portal_token', res.token);
        $('portal-new-pw').value = '';
        toast('Password updated! Admin has been notified.');
      } catch (err) { toast(err.message); }
    });
    $('portal-renew-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await fetch('/api/portal/submit-renewal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${STATE.portalToken}` },
          body: JSON.stringify({ item_id: $('pr-item-id').value, expiry_date: $('pr-expiry').value, notes: $('pr-notes').value, file_name: $('pr-file-name')?.value || '' }),
        }).then((r) => r.json());
        if (!res.ok) throw new Error(res.error || 'Submit failed.');
        closeModal('portal-renew-modal');
        toast('Submitted! Waiting for admin approval.');
      } catch (err) { toast(err.message); }
    });

    let pendingOtpChallenge = '';

  function startOtpCooldown(btn, seconds = 15) {
    if (!btn) return;
    const orig = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = orig;
    let left = seconds;
    btn.disabled = true;
    btn.textContent = `Wait ${left}s...`;
    const iv = setInterval(() => {
      left--;
      if (left <= 0) {
        clearInterval(iv);
        btn.disabled = false;
        btn.textContent = orig;
      } else {
        btn.textContent = `Wait ${left}s...`;
      }
    }, 1000);
  }

    function showOtpStep(email, challenge) {
      pendingOtpChallenge = challenge;
      $('login-form').classList.add('hidden');
      $('signup-form').classList.add('hidden');
      if ($('otp-email-label')) $('otp-email-label').textContent = email;
      if ($('otp-code-input')) $('otp-code-input').value = '';
      $('otp-form')?.classList.remove('hidden');
      setTimeout(() => $('otp-code-input')?.focus(), 50);
    }

    $('otp-back-btn')?.addEventListener('click', () => {
      pendingOtpChallenge = '';
      $('otp-form')?.classList.add('hidden');
      const isLogin = $('tab-login')?.classList.contains('active');
      if (isLogin) $('login-form').classList.remove('hidden');
      else $('signup-form').classList.remove('hidden');
    });

    $('otp-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Verifying...', async () => {
        try {
          const res = await api('/auth/verify-otp', {
            method: 'POST',
            body: JSON.stringify({ challenge: pendingOtpChallenge, code: $('otp-code-input').value.trim() }),
          });
          pendingOtpChallenge = '';
          $('otp-form').classList.add('hidden');
          $('login-form').classList.remove('hidden');
          STATE.mode = 'cloudflare-d1';
          STATE.token = '';
          localStorage.removeItem('rp_v3_token');
          await loadWorkspace();
          toast('Verified & signed in!');
        } catch (err) {
          toast(err.message);
        }
      });
    });

    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Signing in...', async () => {
        try {
          const res = await api('/auth/login', {
            method: 'POST',
            body: JSON.stringify({ email: $('login-email').value, password: $('login-password').value }),
          });
          STATE.mode = 'cloudflare-d1';
          if (res.role_mode === 'portal') {
            STATE.portalToken = res.token;
            localStorage.setItem('rp_v5_portal_token', res.token);
            showPortalView(res);
            toast('Signed into your Portal');
          } else if (res.otp_required) {
            showOtpStep(res.email, res.challenge);
            startOtpCooldown(btn, 15);
            toast('6-digit OTP sent to your email!');
          } else {
            STATE.token = '';
            localStorage.removeItem('rp_v3_token');
            await loadWorkspace();
            toast('Signed in successfully');
          }
        } catch (err) {
          toast(err.message);
        }
      });
    });

    $('signup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Signing in...', async () => {
        try {
          const res = await api('/auth/signup', {
            method: 'POST',
            body: JSON.stringify({
              company_name: $('signup-company').value,
              name: $('signup-name').value,
              email: $('signup-email').value,
              password: $('signup-password').value,
            }),
          });
          if (res.otp_required) {
            showOtpStep(res.email, res.challenge);
            startOtpCooldown(btn, 15);
            toast('Check your email for the 6-digit OTP!');
          } else {
            STATE.mode = 'cloudflare-d1';
            STATE.token = '';
            localStorage.removeItem('rp_v3_token');
            await loadWorkspace();
            toast('Workspace created!');
          }
        } catch (err) {
          toast(err.message);
        }
      });
    });


    let pendingResetChallenge = '';
    $('forgot-open-btn')?.addEventListener('click', () => {
      $('login-form').classList.add('hidden');
      $('signup-form').classList.add('hidden');
      $('otp-form')?.classList.add('hidden');
      $('forgot-form')?.classList.remove('hidden');
      setTimeout(() => $('forgot-email')?.focus(), 50);
    });
    $('forgot-back-btn')?.addEventListener('click', () => {
      $('forgot-form')?.classList.add('hidden');
      $('login-form').classList.remove('hidden');
    });
    $('reset-back-btn')?.addEventListener('click', () => {
      pendingResetChallenge = '';
      $('reset-form')?.classList.add('hidden');
      $('forgot-form')?.classList.remove('hidden');
    });
    $('forgot-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Sending OTP...', async () => {
        try {
          const email = $('forgot-email').value.trim();
          const res = await api('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
          pendingResetChallenge = res.challenge;
          if ($('reset-email-label')) $('reset-email-label').textContent = res.email;
          $('forgot-form').classList.add('hidden');
          $('reset-form')?.classList.remove('hidden');
          startOtpCooldown(btn, 15);
          toast('Reset OTP sent to your email!');
        } catch (err) { toast(err.message); }
      });
    });
    $('reset-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Resetting...', async () => {
        try {
          await api('/auth/reset-password', {
            method: 'POST',
            body: JSON.stringify({ challenge: pendingResetChallenge, code: $('reset-code').value.trim(), new_password: $('reset-new-pw').value }),
          });
          pendingResetChallenge = '';
          $('reset-form').classList.add('hidden');
          $('login-form').classList.remove('hidden');
          STATE.mode = 'cloudflare-d1';
          await loadWorkspace();
          toast('Password reset & signed in!');
        } catch (err) { toast(err.message); }
      });
    });

    $('demo-btn').addEventListener('click', async () => {
      STATE.mode = 'demo';
      await loadWorkspace();
      toast('Interactive Demo Workspace loaded');
    });

    $('logout-btn').addEventListener('click', async () => {
      if (STATE.mode === 'cloudflare-d1') {
        try { await api('/auth/logout', { method: 'POST' }); } catch {}
      }
      STATE.token = '';
      STATE.user = null;
      localStorage.removeItem('rp_v3_token');
      showAuth();
      toast('Logged out');
    });

    // Sidebar collapse & mobile drawer
    if (localStorage.getItem('rp_sb_collapsed') === '1') {
      $('sidebar').classList.add('collapsed');
    }
    $('sb-collapse-btn').addEventListener('click', () => {
      const collapsed = $('sidebar').classList.toggle('collapsed');
      localStorage.setItem('rp_sb_collapsed', collapsed ? '1' : '0');
    });
    $('mobile-menu-btn').addEventListener('click', () => {
      $('sidebar').classList.add('mobile-open');
      $('mobile-backdrop').classList.add('open');
    });
    $('mobile-backdrop').addEventListener('click', () => {
      $('sidebar').classList.remove('mobile-open');
      $('mobile-backdrop').classList.remove('open');
    });

    document.querySelectorAll('.sb-item[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Close modal buttons + Escape key
    document.querySelectorAll('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach((m) => m.classList.add('hidden'));
        $('notif-drawer').classList.add('hidden');
      }
    });

    // Topbar actions
    $('add-item-btn').addEventListener('click', () => openItemModal(null));
    $('add-cf-btn')?.addEventListener('click', () => addCustomFieldRow('', ''));
    $('bell-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      $('notif-drawer').classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      const drawer = $('notif-drawer');
      if (!drawer || drawer.classList.contains('hidden')) return;
      if (!drawer.contains(e.target) && !e.target.closest('#bell-btn')) {
        drawer.classList.add('hidden');
      }
    });
    $('clear-notifs-btn')?.addEventListener('click', async () => {
      if (!STATE.notifications.length) return;
      if (STATE.mode === 'demo') {
        STATE.notifications = [];
        saveDemoState();
      } else {
        await api('/notifications/clear-all', { method: 'DELETE' });
        STATE.notifications = [];
      }
      renderNotifications();
      toast('All notifications cleared');
    });
    $('mark-read-btn').addEventListener('click', async () => {
      if (STATE.mode === 'demo') {
        STATE.notifications.forEach((n) => (n.is_read = 1));
        saveDemoState();
      } else {
        await api('/notifications/read-all', { method: 'POST' });
        STATE.notifications.forEach((n) => (n.is_read = 1));
      }
      renderNotifications();
    });

    // Exports
    $('csv-btn').addEventListener('click', () => {
      const header = ['title', 'category', 'branch_name', 'entity_name', 'notice_date', 'expiry_date', 'grace_date', 'deadline_type', 'renewal_cost', 'owner_email', 'notes', 'custom_fields_json'];
      const rows = STATE.items.map((it) =>
        header.map((k) => `"${String(it[k] ?? '').replace(/"/g, '""')}"`).join(',')
      );
      const blob = new Blob([[header.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'renewping-export.csv';
      a.click();
      toast('CSV exported');
    });
    $('pdf-btn').addEventListener('click', () => {
      switchView('dashboard');
      setTimeout(() => window.print(), 150);
    });
    $('ics-btn').addEventListener('click', async () => {
      if (STATE.mode === 'demo') {
        const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RenewPing//Demo//EN'];
        STATE.items.forEach((it) => {
          const dt = String(it.expiry_date || '').replace(/-/g, '');
          if (dt.length !== 8) return;
          lines.push('BEGIN:VEVENT', `DTSTART;VALUE=DATE:${dt}`, `DTEND;VALUE=DATE:${dt}`, `SUMMARY:${it.title}`, 'END:VEVENT');
        });
        lines.push('END:VCALENDAR');
        const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'renewping-calendar.ics';
        a.click();
        toast('.ics calendar downloaded');
        return;
      }
      try {
        const res = await fetch('/api/calendar.ics', { headers: STATE.token ? { Authorization: `Bearer ${STATE.token}` } : {} });
        const text = await res.text();
        const blob = new Blob([text], { type: 'text/calendar' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'renewping-calendar.ics';
        a.click();
        toast('.ics calendar downloaded');
      } catch {
        toast('Could not download .ics file');
      }
    });

    // Filters & Search
    document.querySelectorAll('.pill[data-filter]').forEach((p) => {
      p.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-filter]').forEach((x) => x.classList.remove('active'));
        p.classList.add('active');
        STATE.filterStatus = p.dataset.filter;
        renderItems();
      });
    });
    $('dash-type-filter')?.addEventListener('change', (e) => { STATE.dashTypeFilter = e.target.value; renderDashboard(); });
    $('dash-status-filter')?.addEventListener('change', (e) => { STATE.dashStatusFilter = e.target.value; renderDashboard(); });
    $('dash-limit-filter')?.addEventListener('change', (e) => { STATE.dashLimit = e.target.value; renderDashboard(); });
    $('dash-see-all-btn')?.addEventListener('click', () => switchView('items'));
    $('type-filter')?.addEventListener('change', (e) => { STATE.filterType = e.target.value; renderItems(); });
    $('sort-filter')?.addEventListener('change', (e) => { STATE.sortBy = e.target.value; renderItems(); });
    $('cat-filter').addEventListener('change', (e) => { STATE.filterCat = e.target.value; renderItems(); });
    $('branch-filter').addEventListener('change', (e) => { STATE.filterBranch = e.target.value; renderItems(); });
    $('search-input').addEventListener('input', (e) => { STATE.searchQuery = e.target.value; renderItems(); });

    // Calendar navigation
    $('cal-prev').addEventListener('click', () => { STATE.calDate.setMonth(STATE.calDate.getMonth() - 1); renderCalendar(); });
    $('cal-next').addEventListener('click', () => { STATE.calDate.setMonth(STATE.calDate.getMonth() + 1); renderCalendar(); });
    $('cal-today').addEventListener('click', () => { STATE.calDate = new Date(new Date().getFullYear(), new Date().getMonth(), 1); renderCalendar(); });

    // Delegated click actions across views
    document.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = parseInt(btn.dataset.id, 10);

      if (action === 'goto-approvals') return switchView('approvals');
      if (action === 'see-all') return switchView('items');
      if (action === 'dash-expand-all') { STATE.dashLimit = 'all'; if ($('dash-limit-filter')) $('dash-limit-filter').value = 'all'; return renderDashboard(); }
      if (action === 'detail') { closeModal('person-modal'); return openDetailModal(id, false); }
      if (action === 'renew') return openDetailModal(id, true);
      if (action === 'edit') return openItemModal(STATE.items.find((i) => Number(i.id) === id));
      if (action === 'delete') {
        if (!confirm('Delete this document permanently?')) return;
        try {
          if (STATE.mode === 'demo') {
            STATE.items = STATE.items.filter((i) => Number(i.id) !== id);
            addDemoAudit('ITEM_DELETED', `ID ${id}`);
          } else {
            await api(`/items/${id}`, { method: 'DELETE' });
          }
          await refreshWorkspace();
          toast('Document deleted');
        } catch (err) { toast(err.message); }
      }
      if (action === 'magic') {
        try {
          let token = `demo-${id}`;
          if (STATE.mode === 'cloudflare-d1') {
            const res = await api(`/items/${id}/magic-link`, { method: 'POST' });
            token = res.token;
          }
          const url = `${window.location.origin}/?upload=${token}`;
          $('magic-link-url').value = url;
          openModal('magic-modal');
        } catch (err) { toast(err.message); }
      }
      if (action === 'approve' || action === 'reject') {
        const note = prompt(action === 'approve' ? 'Optional approval note:' : 'Reason for rejection:', action === 'approve' ? 'Verified' : 'Blurry/incorrect date');
        if (note === null) return;
        try {
          if (STATE.mode === 'demo') {
            const app = STATE.approvals.find((a) => Number(a.id) === id);
            if (app) {
              app.status = action === 'approve' ? 'approved' : 'rejected';
              app.review_note = note;
              if (action === 'approve') {
                const it = STATE.items.find((x) => Number(x.id) === Number(app.item_id));
                if (it) {
                  if (!STATE.demoHistory[it.id]) STATE.demoHistory[it.id] = [];
                  STATE.demoHistory[it.id].unshift({ old_expiry_date: it.expiry_date, new_expiry_date: app.new_expiry_date, renewal_cost: it.renewal_cost || 0, changed_by: app.submitted_by, notes: note, created_at: new Date().toISOString() });
                  it.expiry_date = app.new_expiry_date;
                }
              }
              addDemoAudit(action === 'approve' ? 'APPROVAL_APPROVED' : 'APPROVAL_REJECTED', note);
            }
          } else {
            await api(`/approvals/${id}`, { method: 'POST', body: JSON.stringify({ action, review_note: note }) });
          }
          await refreshWorkspace();
          toast(action === 'approve' ? 'Approved & archived!' : 'Submission rejected');
        } catch (err) { toast(err.message); }
      }
      if (action === 'del-emp') { closeModal('person-modal');
        try {
          if (STATE.mode === 'demo') STATE.employees = STATE.employees.filter((x) => Number(x.id) !== id);
          else await api(`/employees/${id}`, { method: 'DELETE' });
          await refreshWorkspace();
          toast('Removed');
        } catch (err) { toast(err.message); }
      }
      if (action === 'del-cat') {
        try {
          if (STATE.mode === 'demo') STATE.categories = STATE.categories.filter((x) => Number(x.id) !== id);
          else await api(`/categories/${id}`, { method: 'DELETE' });
          await refreshWorkspace();
          toast('Category removed');
        } catch (err) { toast(err.message); }
      }
      if (action === 'del-notif') {
        try {
          if (STATE.mode === 'demo') {
            STATE.notifications = STATE.notifications.filter((n) => Number(n.id) !== id);
            saveDemoState();
          } else {
            await api(`/notifications/${id}`, { method: 'DELETE' });
            STATE.notifications = STATE.notifications.filter((n) => Number(n.id) !== id);
          }
          renderNotifications();
        } catch (err) { toast(err.message); }
      }
      if (action === 'person-detail') return openPersonModal(id);
      if (action === 'copy-login') {
        const em = STATE.employees.find((x) => Number(x.id) === id);
        if (em) {
          const pUser = em.portal_username || String(em.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
          const pwText = String(em.portal_password || '').startsWith('pbkdf2$') ? '(changed by user)' : (em.portal_password || '—');
          const txt = `Login: ${window.location.origin}/\nID: ${pUser}\nPassword: ${pwText}`;
          navigator.clipboard?.writeText(txt);
          toast(`Copied login for ${em.name}!`);
        }
      }
      if (action === 'ack-pw') {
        try {
          if (STATE.mode === 'demo') {
            const em = STATE.employees.find((x) => Number(x.id) === id);
            if (em) em.password_updated_at = null;
          } else {
            await api(`/employees/${id}/ack-password`, { method: 'POST' });
          }
          closeModal('person-modal');
          await refreshWorkspace();
          toast('Alert marked reviewed');
        } catch (err) { toast(err.message); }
      }
      if (action === 'del-holiday') {
        try {
          if (STATE.mode === 'demo') STATE.holidays = STATE.holidays.filter((x) => Number(x.id) !== id);
          else await api(`/holidays/${id}`, { method: 'DELETE' });
          await refreshWorkspace();
          toast('Holiday removed');
        } catch (err) { toast(err.message); }
      }
      if (action === 'portal-renew') {
        const it = STATE.portalData?.items?.find((x) => Number(x.id) === id);
        if (it) {
          $('pr-item-id').value = it.id;
          $('pr-title').textContent = `Renew: ${it.title}`;
          $('pr-expiry').value = todayIso(365);
          $('pr-notes').value = '';
          if ($('pr-file-name')) $('pr-file-name').value = '';
          if ($('pr-ocr-status')) { $('pr-ocr-status').classList.add('hidden'); $('pr-ocr-status').style.background = ''; $('pr-ocr-status').style.color = ''; }
          openModal('portal-renew-modal');
        }
      }
      if (action === 'del-branch') {
        try {
          if (STATE.mode === 'demo') STATE.branches = STATE.branches.filter((x) => Number(x.id) !== id);
          else await api(`/branches/${id}`, { method: 'DELETE' });
          await refreshWorkspace();
          toast('Branch removed');
        } catch (err) { toast(err.message); }
      }
    });

    // Magic modal buttons
    $('copy-magic-link').addEventListener('click', () => {
      navigator.clipboard?.writeText($('magic-link-url').value);
      toast('Magic link copied!');
    });
    $('open-magic-preview').addEventListener('click', () => {
      window.open($('magic-link-url').value, '_blank');
    });

    // OCR Dropzone (Add/Edit Item Modal)
    const drop = $('ocr-dropzone');
    const fileInput = $('ocr-file-input');
    drop.addEventListener('click', () => fileInput.click());
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('drag');
      if (e.dataTransfer.files[0]) handleOcrFile(e.dataTransfer.files[0], $('ocr-status'), $('item-expiry'), $('item-title'), $('item-file-name'), true);
    });
    fileInput.addEventListener('change', (e) => {
      if (e.target.files[0]) handleOcrFile(e.target.files[0], $('ocr-status'), $('item-expiry'), $('item-title'), $('item-file-name'), true);
    });

    // OCR Dropzone (Public Magic View)
    const mDrop = $('magic-dropzone');
    const mFile = $('magic-file-input');
    mDrop.addEventListener('click', () => mFile.click());
    mFile.addEventListener('change', (e) => {
      if (e.target.files[0]) handleOcrFile(e.target.files[0], $('magic-ocr-status'), $('magic-expiry'), null, null);
    });
    $('magic-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Submitting...', async () => {
        if (STATE.magicToken.startsWith('demo-')) {
          toast('Demo submission complete! (In live mode this enters Approvals Queue)');
          return;
        }
        try {
          await api(`/magic/${STATE.magicToken}`, {
            method: 'POST',
            body: JSON.stringify({
              uploader_name: $('magic-uploader').value,
              expiry_date: $('magic-expiry').value,
              notes: $('magic-notes').value,
              file_name: mFile.files[0]?.name || '',
            }),
          });
          $('magic-form').innerHTML = `<div class="ocr-status ok">Submitted! The manager will review and approve it in RenewPing.</div>`;
        } catch (err) { toast(err.message); }
      });
    });

    // Save Item Form
    $('item-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('item-id').value;
      const payload = {
        title: $('item-title').value.trim(),
        category: $('item-category').value,
        branch_name: $('item-branch').value,
        employee_id: ($('item-employee').value && !$('item-employee').value.startsWith('__pending__:')) ? $('item-employee').value : null,
        entity_name: $('item-entity').value.trim(),
        notice_date: $('item-notice').value || null,
        expiry_date: $('item-expiry').value,
        grace_date: $('item-grace').value || null,
        deadline_type: $('item-type').value,
        renewal_cost: Number($('item-cost').value || 0),
        owner_email: $('item-owner-email').value.trim(),
        notes: $('item-notes').value.trim(),
        custom_fields: collectCustomFields(),
        holder_name: $('item-holder-name')?.value.trim() || '',
        holder_type: $('item-holder-type')?.value || 'Vendor',
        file_name: $('item-file-name').value || null,
      };
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Saving...', async () => {
        try {
          let savedAlert = null;
          let holderMsg = '';
          if (STATE.mode === 'demo') {
            // Auto-create missing category in Demo mode
            if (payload.category && !STATE.categories.some((c) => c.name.toLowerCase() === payload.category.toLowerCase())) {
              STATE.categories.push({ id: Date.now() + 7, name: payload.category, color: payload.category.toLowerCase() === 'permit' ? '#d97706' : '#059669' });
              holderMsg += ` · Auto-added Category: ${payload.category}`;
            }
            // Auto-link or auto-create holder in Demo mode
            if (!payload.employee_id && payload.holder_name) {
              const ex = STATE.employees.find((em) => em.name.toLowerCase() === payload.holder_name.toLowerCase());
              if (ex) {
                payload.employee_id = ex.id;
                holderMsg = ` · Linked to ${ex.name}`;
              } else if (STATE.employees.length < (STATE.user.employee_limit || 1)) {
                const newId = Date.now() + 9;
                STATE.employees.push({ id: newId, name: payload.holder_name, type: payload.holder_type || 'Vendor', role_title: payload.holder_type === 'Vendor' ? 'Auto-detected Vendor' : '', email: payload.owner_email || '', branch_name: payload.branch_name || '' });
                payload.employee_id = newId;
                holderMsg = ` · Auto-added ${payload.holder_type}: ${payload.holder_name}`;
              } else {
                holderMsg = ` · Staff limit reached (${payload.holder_name} not added)`;
              }
            }
            if (id) {
              const idx = STATE.items.findIndex((x) => Number(x.id) === Number(id));
              if (idx >= 0) STATE.items[idx] = { ...STATE.items[idx], ...payload, custom_fields_json: JSON.stringify(payload.custom_fields || []) };
              addDemoAudit('ITEM_UPDATED', payload.title);
            } else {
              if (STATE.items.length >= STATE.user.item_limit) { openPaywallModal(`Free plan limit reached (${STATE.user.item_limit} documents). Upgrade to Pro for unlimited.`); return; }
              STATE.items.push({ id: Date.now(), checklist_json: '[]', custom_fields_json: JSON.stringify(payload.custom_fields || []), ...payload });
              addDemoAudit('ITEM_CREATED', payload.title);
            }
            const left = daysLeft(payload.expiry_date);
            if (left <= 30) {
              const lbl = left < 0 ? `EXPIRED (${Math.abs(left)}d ago)` : left === 0 ? 'DUE TODAY — Expires Now!' : `Due in ${left} day(s)`;
              savedAlert = { type: left <= 0 ? 'expired' : 'soon', title: `[${payload.deadline_type.toUpperCase()}] ${payload.title} — ${lbl}`, message: `${payload.entity_name || payload.category} · due ${payload.expiry_date}` };
              STATE.notifications.unshift({ id: Date.now(), is_read: 0, created_at: new Date().toISOString(), ...savedAlert });
            }
          } else {
            const res = id
              ? await api(`/items/${id}`, { method: 'PUT', body: JSON.stringify(payload) })
              : await api('/items', { method: 'POST', body: JSON.stringify(payload) });
            savedAlert = res.alert || null;
            if (res.category?.autoCreated) holderMsg += ` · Auto-added Category: ${res.category.name}`;
            if (res.holder?.autoCreated) holderMsg += ` · Auto-added ${res.holder.holderType}: ${res.holder.holderName}`;
            else if (res.holder?.limitReached) holderMsg = ` · Staff limit reached (${res.holder.holderName} skipped)`;
          }
          closeModal('item-modal');
          await refreshWorkspace();
          if (savedAlert) {
            fireBrowserPush(savedAlert.title, savedAlert.message, savedAlert.type === 'expired');
            toast(`ALERT: ${savedAlert.title}${holderMsg}`, 5000);
          } else {
            toast(`${id ? 'Document updated' : 'Document added'}${holderMsg}`, 4000);
          }
        } catch (err) { toast(err.message); }
      });
    });

    // Checklist actions inside Detail Modal
    $('add-check-btn').addEventListener('click', async () => {
      const val = $('new-check-step').value.trim();
      if (!val) return;
      const item = STATE.items.find((i) => Number(i.id) === Number(STATE.activeItemId));
      if (!item) return;
      const list = parseChecklist(item.checklist_json);
      list.push({ text: val, done: false });
      $('new-check-step').value = '';
      await saveChecklist(item, list);
    });
    $('detail-checklist').addEventListener('change', async (e) => {
      if (e.target.dataset.checkIdx === undefined) return;
      const item = STATE.items.find((i) => Number(i.id) === Number(STATE.activeItemId));
      if (!item) return;
      const list = parseChecklist(item.checklist_json);
      const idx = parseInt(e.target.dataset.checkIdx, 10);
      if (list[idx]) list[idx].done = e.target.checked;
      await saveChecklist(item, list);
    });
    $('detail-checklist').addEventListener('click', async (e) => {
      if (e.target.dataset.delCheck === undefined) return;
      const item = STATE.items.find((i) => Number(i.id) === Number(STATE.activeItemId));
      if (!item) return;
      const list = parseChecklist(item.checklist_json);
      list.splice(parseInt(e.target.dataset.delCheck, 10), 1);
      await saveChecklist(item, list);
    });

    // Renew Modal OCR dropzone (with duplicate file/date blocker)
    const rDrop = $('renew-ocr-dropzone');
    const rFile = $('renew-ocr-file');
    rDrop?.addEventListener('click', () => rFile.click());
    rFile?.addEventListener('change', (e) => {
      const item = STATE.items.find((i) => Number(i.id) === Number(STATE.activeItemId));
      if (e.target.files[0]) runRenewOcr(e.target.files[0], $('renew-ocr-status'), $('renew-new-date'), $('renew-new-cost'), $('renew-file-name'), item);
    });

    // Portal Renew Modal OCR dropzone (with duplicate file/date blocker)
    const prDrop = $('pr-ocr-dropzone');
    const prFile = $('pr-ocr-file');
    prDrop?.addEventListener('click', () => prFile.click());
    prFile?.addEventListener('change', (e) => {
      const item = STATE.portalData?.items?.find((x) => Number(x.id) === Number($('pr-item-id').value));
      if (e.target.files[0]) runRenewOcr(e.target.files[0], $('pr-ocr-status'), $('pr-expiry'), null, $('pr-file-name'), item);
    });

        // Mark Renewed Form
    $('renew-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const item = STATE.items.find((i) => Number(i.id) === Number(STATE.activeItemId));
      if (!item) return;
      const newDate = $('renew-new-date').value;
      const newCost = Number($('renew-new-cost').value || 0);
      const fileName = $('renew-file-name')?.value || null;
      if (newDate <= item.expiry_date) {
        playAlertTone(true);
        return toast(`Error: New date (${newDate}) must be newer than current expiry (${item.expiry_date}).`, 4500);
      }
      const btn = e.target.querySelector('button[type="submit"]');
      await withLoading(btn, 'Renewing...', async () => {
        try {
          if (STATE.mode === 'demo') {
            if (!STATE.demoHistory[item.id]) STATE.demoHistory[item.id] = [];
            STATE.demoHistory[item.id].unshift({ old_expiry_date: item.expiry_date, new_expiry_date: newDate, renewal_cost: newCost, changed_by: STATE.user.name, notes: 'Marked as renewed', created_at: new Date().toISOString() });
            item.expiry_date = newDate;
            item.renewal_cost = newCost;
            if (fileName) item.file_name = fileName;
            addDemoAudit('ITEM_RENEWED', `${item.title} -> ${newDate}`);
          } else {
            await api(`/items/${item.id}/renew`, { method: 'POST', body: JSON.stringify({ new_expiry_date: newDate, renewal_cost: newCost, file_name: fileName }) });
          }
          if ($('renew-new-date').dataset.pendingHash) {
            const hashes = JSON.parse(localStorage.getItem('rp_file_hashes') || '{}');
            hashes[item.id] = $('renew-new-date').dataset.pendingHash;
            localStorage.setItem('rp_file_hashes', JSON.stringify(hashes));
            delete $('renew-new-date').dataset.pendingHash;
          }
          await refreshWorkspace();
          openDetailModal(item.id);
          toast('Renewed & old version archived!');
        } catch (err) { toast(err.message); }
      });
    });

    // Separate Staff modal & save
    $('add-staff-btn').addEventListener('click', () => { $('staff-form').reset(); openModal('staff-modal'); });
    $('staff-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        name: $('staff-name').value.trim(),
        type: $('staff-type').value,
        role_title: $('staff-role').value.trim(),
        email: $('staff-email').value.trim(),
        branch_name: $('staff-branch').value,
      };
      try {
        if (STATE.mode === 'demo') {
          if (STATE.employees.length >= (STATE.user.employee_limit || 1)) {
            openPaywallModal(`Free plan includes ${STATE.user.employee_limit || 1} staff/vendor slot. Upgrade to Pro for unlimited.`);
            return;
          }
          STATE.employees.push({ id: Date.now(), ...payload });
          addDemoAudit('STAFF_ADDED', payload.name);
        } else {
          await api('/employees', { method: 'POST', body: JSON.stringify(payload) });
        }
        closeModal('staff-modal');
        await refreshWorkspace();
        toast('Staff member added');
      } catch (err) { toast(err.message); }
    });

    // Separate Vendor modal & save
    $('add-vendor-btn').addEventListener('click', () => { $('vendor-form').reset(); openModal('vendor-modal'); });
    $('vendor-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        name: $('vendor-name').value.trim(),
        type: 'Vendor',
        role_title: $('vendor-role').value.trim(),
        phone: $('vendor-phone').value.trim(),
        email: $('vendor-email').value.trim(),
        branch_name: $('vendor-branch').value,
      };
      try {
        if (STATE.mode === 'demo') {
          if (STATE.employees.length >= (STATE.user.employee_limit || 1)) {
            openPaywallModal(`Free plan includes ${STATE.user.employee_limit || 1} staff/vendor slot. Upgrade to Pro for unlimited.`);
            return;
          }
          STATE.employees.push({ id: Date.now(), ...payload });
          addDemoAudit('VENDOR_ADDED', payload.name);
        } else {
          await api('/employees', { method: 'POST', body: JSON.stringify(payload) });
        }
        closeModal('vendor-modal');
        await refreshWorkspace();
        toast('Vendor added');
      } catch (err) { toast(err.message); }
    });

    // Categories & Branches CRUD
    $('cat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('new-cat-name').value.trim();
      const color = $('new-cat-color').value;
      if (!name) return;
      try {
        if (STATE.mode === 'demo') {
          STATE.categories.push({ id: Date.now(), name, color });
          addDemoAudit('CATEGORY_CREATED', name);
        } else {
          await api('/categories', { method: 'POST', body: JSON.stringify({ name, color }) });
        }
        $('new-cat-name').value = '';
        await refreshWorkspace();
        toast('Category added');
      } catch (err) { toast(err.message); }
    });

    $('branch-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('new-branch-name').value.trim();
      const location = $('new-branch-loc').value.trim();
      if (!name) return;
      try {
        if (STATE.mode === 'demo') {
          STATE.branches.push({ id: Date.now(), name, location });
          addDemoAudit('BRANCH_CREATED', name);
        } else {
          await api('/branches', { method: 'POST', body: JSON.stringify({ name, location }) });
        }
        $('new-branch-name').value = '';
        $('new-branch-loc').value = '';
        await refreshWorkspace();
        toast('Branch added');
      } catch (err) { toast(err.message); }
    });

    // Company Holidays Notice Board form
    $('holiday-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        title: $('hol-title').value.trim(),
        start_date: $('hol-start').value,
        end_date: $('hol-end').value || $('hol-start').value,
        notes: $('hol-notes').value.trim(),
      };
      try {
        if (STATE.mode === 'demo') {
          STATE.holidays.push({ id: Date.now(), ...payload });
          addDemoAudit('HOLIDAY_ADDED', payload.title);
        } else {
          await api('/holidays', { method: 'POST', body: JSON.stringify(payload) });
        }
        $('holiday-form').reset();
        await refreshWorkspace();
        toast('Company holiday posted!');
      } catch (err) { toast(err.message); }
    });

        // Bulk CSV Import
    $('csv-sample-btn')?.addEventListener('click', () => {
      const sample = [
        'title,category,expiry_date,entity_name,renewal_cost,branch_name,staff_name,vendor_name,notice_date,grace_date,deadline_type,owner_email,notes',
        'Heavy Vehicle Safety Permit,Permit,2027-02-18,Truck #12,380,Head Office,,Ali Raza Transport,2026-12-01,2027-02-28,hard,ops@company.com,Annual route permit'
      ].join('\n');
      const blob = new Blob([sample], { type: 'text/csv;charset=utf-8;' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'renewping-sample-template.csv';
      a.click();
      toast('Sample CSV downloaded — share with AI or fill in Excel!');
    });
    $('bulk-btn').addEventListener('click', () => {
      STATE.csvRows = [];
      $('csv-import-file').value = '';
      $('csv-preview').textContent = '';
      $('csv-confirm-btn').disabled = true;
      openModal('csv-modal');
    });
    $('csv-import-file').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const text = await f.text();
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length < 2) {
        $('csv-preview').textContent = 'CSV needs a header row and at least 1 data row.';
        return;
      }
      const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
      const valid = [];
      let bad = 0;
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        const row = {};
        headers.forEach((h, idx) => (row[h] = cols[idx] || ''));
        if (row.title && isValidDate(row.expiry_date)) valid.push(row);
        else bad++;
      }
      const exCats = new Set(STATE.categories.map((c) => c.name.toLowerCase()));
      const exBrs = new Set(STATE.branches.map((b) => b.name.toLowerCase()));
      const exEmps = new Set(STATE.employees.map((em) => em.name.toLowerCase()));
      const newCats = new Set();
      const newBrs = new Set();
      const newEmps = new Set();
      valid.forEach((r) => {
        if (r.category && !exCats.has(r.category.toLowerCase())) newCats.add(r.category);
        if (r.branch_name && !exBrs.has(r.branch_name.toLowerCase())) newBrs.add(r.branch_name);
        const sn = r.staff_name || r.employee_name || r.owner_name || '';
        if (sn && !exEmps.has(sn.toLowerCase())) newEmps.add(sn);
      });
      STATE.csvRows = valid;
      const autoNotes = [];
      if (newCats.size) autoNotes.push(`+${newCats.size} new category`);
      if (newBrs.size) autoNotes.push(`+${newBrs.size} new branch`);
      if (newEmps.size) autoNotes.push(`+${newEmps.size} new staff`);
      // Fuzzy duplicate & contradiction check
      const dupDocs = [];
      const fuzzyMatches = [];
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      valid.forEach((r) => {
        const isDup = STATE.items.some(
          (it) => norm(it.title) === norm(r.title) && norm(it.entity_name) === norm(r.entity_name) && it.expiry_date === r.expiry_date
        );
        if (isDup) dupDocs.push(r.title);
        const sn = (r.staff_name || r.employee_name || r.vendor_name || r.owner_name || '').trim();
        if (sn && !exEmps.has(sn.toLowerCase())) {
          const ns = norm(sn);
          const similar = STATE.employees.find((em) => {
            const ne = norm(em.name);
            return ne && ns && (ne.includes(ns) || ns.includes(ne) || (ns.length >= 4 && ne.slice(0, 4) === ns.slice(0, 4)));
          });
          if (similar) fuzzyMatches.push(`"${sn}" looks similar to "${similar.name}"`);
        }
      });
      const warnParts = [];
      if (dupDocs.length) warnParts.push(`Duplicate doc(s) skipped on import: ${dupDocs.slice(0, 3).join(', ')}`);
      if (fuzzyMatches.length) warnParts.push(`Check similar name(s): ${fuzzyMatches.slice(0, 2).join('; ')}`);
      $('csv-preview').innerHTML = `<strong>${valid.length} valid row(s)</strong>${bad ? `, ${bad} invalid skipped` : ''}`
        + (autoNotes.length ? `<div style="margin-top:4px;color:var(--accent);font-weight:600;">Auto-create: ${autoNotes.join(' · ')}</div>` : '')
        + (warnParts.length ? `<div style="margin-top:6px;padding:7px 9px;border-radius:8px;background:var(--amber-soft);color:var(--amber);font-size:12px;">⚠ ${warnParts.join(' | ')}</div>` : '');
      $('csv-confirm-btn').disabled = valid.length === 0;
    });
    $('csv-confirm-btn').addEventListener('click', async () => {
      const btn = $('csv-confirm-btn');
      await withLoading(btn, 'Importing...', async () => {
        try {
          if (STATE.mode === 'demo') {
            let imp = 0, cb = 0, cc = 0, ce = 0;
            for (const r of STATE.csvRows) {
              if (STATE.items.length >= STATE.user.item_limit) break;
              const catName = (r.category || 'License').trim();
              if (catName && !STATE.categories.some((c) => c.name.toLowerCase() === catName.toLowerCase())) {
                STATE.categories.push({ id: Date.now() + cc + 100, name: catName, color: '#059669' });
                cc++;
              }
              const brName = (r.branch_name || '').trim();
              if (brName && !STATE.branches.some((b) => b.name.toLowerCase() === brName.toLowerCase())) {
                STATE.branches.push({ id: Date.now() + cb + 200, name: brName, location: '' });
                cb++;
              }
              let empId = null;
              const sn = (r.staff_name || r.employee_name || r.owner_name || '').trim();
              if (sn) {
                const found = STATE.employees.find((em) => em.name.toLowerCase() === sn.toLowerCase());
                if (found) empId = found.id;
                else if (STATE.employees.length < (STATE.user.employee_limit || 1)) {
                  empId = Date.now() + ce + 300;
                  STATE.employees.push({ id: empId, name: sn, email: r.owner_email || '', branch_name: brName, type: 'Employee' });
                  ce++;
                }
              }
              STATE.items.push({
                id: Date.now() + imp,
                title: r.title,
                category: catName,
                expiry_date: r.expiry_date,
                notice_date: isValidDate(r.notice_date) ? r.notice_date : null,
                grace_date: isValidDate(r.grace_date) ? r.grace_date : null,
                entity_name: r.entity_name || '',
                employee_id: empId,
                owner_email: r.owner_email || '',
                renewal_cost: Number(r.renewal_cost || 0),
                branch_name: brName,
                deadline_type: String(r.deadline_type || '').toLowerCase() === 'soft' ? 'soft' : 'hard',
                notes: r.notes || '',
                checklist_json: '[]',
                custom_fields_json: '[]',
              });
              imp++;
            }
            addDemoAudit('BULK_IMPORT', `Imported ${imp}, +${cb} branches, +${cc} cats, +${ce} staff`);
            toast(`Imported ${imp} row(s) · +${cb} branch, +${cc} cat, +${ce} staff`);
          } else {
            const res = await api('/items/bulk', { method: 'POST', body: JSON.stringify({ rows: STATE.csvRows }) });
            const extras = [];
            if (res.created_branches) extras.push(`+${res.created_branches} branch`);
            if (res.created_categories) extras.push(`+${res.created_categories} cat`);
            if (res.created_employees) extras.push(`+${res.created_employees} staff`);
            if (res.emp_limit_skipped) extras.push(`${res.emp_limit_skipped} staff hit plan limit`);
            toast(`Imported ${res.imported}${extras.length ? ' · ' + extras.join(', ') : ''}`);
          }
          closeModal('csv-modal');
          await refreshWorkspace();
        } catch (err) { toast(err.message); }
      });
    });

    // Settings Form
    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        company_name: $('set-company').value.trim(),
        alert_email: $('set-email').value.trim(),
        reminder_days: $('set-days').value.trim(),
        escalation_days: parseInt($('set-escalation').value, 10) || 7,
      };
      try {
        if (STATE.mode === 'demo') {
          Object.assign(STATE.user, payload);
          addDemoAudit('SETTINGS_UPDATED', payload.alert_email);
        } else {
          await api('/settings', { method: 'PUT', body: JSON.stringify(payload) });
        }
        await refreshWorkspace();
        toast('Settings saved');
      } catch (err) { toast(err.message); }
    });

    // Push Notifications & PWA
    $('push-btn').addEventListener('click', async () => {
      if (!('Notification' in window)) return toast('Notifications not supported in this browser.');
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        new Notification('RenewPing Alerts Enabled', { body: 'You will receive browser alerts for urgent renewals.' });
        toast('Push alerts enabled!');
      } else {
        toast('Notification permission denied.');
      }
    });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      STATE.deferredPwa = e;
    });
    $('install-pwa-btn').addEventListener('click', async () => {
      if (STATE.deferredPwa) {
        STATE.deferredPwa.prompt();
        await STATE.deferredPwa.userChoice;
        STATE.deferredPwa = null;
      } else {
        toast('Use your browser menu -> "Install app" or "Add to Home Screen".');
      }
    });
  }

  // ── Boot ──
  async function boot() {
    wireEvents();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    if (STATE.magicToken) {
      initMagicView();
      return;
    }
    if (new URLSearchParams(window.location.search).get('portal') === '1') {
      if (STATE.portalToken) {
        try {
          const pr = await fetch('/api/portal/me', { headers: { Authorization: `Bearer ${STATE.portalToken}` } }).then((r) => r.json());
          if (pr.ok) { showPortalView(pr); return; }
        } catch {}
      }
      showAuth();
      $('tab-login')?.click();
      return;
    }

    try {
      const h = await fetch('/api/health').then((r) => r.json());
      if (h.ok && h.mode === 'cloudflare-d1') {
        STATE.mode = 'cloudflare-d1';
        $('backend-mode-pill').textContent = 'Connected: Cloudflare D1 (Live v6.4)';
        try {
          await loadWorkspace();
          return;
        } catch {
          STATE.token = '';
          localStorage.removeItem('rp_v3_token');
        }
        showAuth();
        return;
      }
    } catch {
      // Offline or static preview
    }

    STATE.mode = 'demo';
    $('backend-mode-pill').textContent = 'Offline / Demo Mode Available';
    showAuth();
  }

  $('update-refresh-btn')?.addEventListener('click', async () => {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch {}
    window.location.href = window.location.pathname + '?_u=' + Date.now();
  });
  setTimeout(() => { checkAppUpdate(true); }, 2500);
  async function checkAppUpdate(force = false) {
    if (STATE.mode !== 'cloudflare-d1') return;
    if (!force && Date.now() - lastVersionCheck < 30000) return;
    lastVersionCheck = Date.now();
    try {
      const h = await fetch('/api/health?_t=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
      if (h.ok && h.version && h.version !== APP_VERSION) {
        $('update-banner')?.classList.remove('hidden');
      }
    } catch {}
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkAppUpdate(false); });
  setInterval(() => { if (!document.hidden) checkAppUpdate(true); }, 120000);

  boot();

  // ── Security Cleanup: purge legacy localStorage admin token (HttpOnly cookie used now) ──
  try { localStorage.removeItem('rp_v3_token'); } catch {}

  const LEGAL_DOCS = {
    privacy: {
      title: 'Privacy Policy',
      html: '<p><strong>RenewPing</strong> stores only the organization name, account email, staff/vendor records, and expiry metadata you enter. We never sell your data to third parties. Admin sessions use encrypted HttpOnly cookies, and admin passwords are hashed with PBKDF2. You can permanently delete your workspace and all data at any time from <strong>Settings → Delete Account &amp; All Data</strong>.</p>',
    },
    terms: {
      title: 'Terms of Service',
      html: '<p>By using RenewPing, you agree to enter only lawful business records you are authorized to manage. You are responsible for verifying critical legal, safety, and tax renewal deadlines before they lapse. Service is provided "as is" with scheduled automated reminders.</p>',
    },
    refund: {
      title: 'Refund Policy',
      html: '<p>Paid subscriptions may be cancelled at any time before the next billing date. If you experience a billing error or technical issue within 7 days of payment, contact your workspace administrator for a review and refund.</p>',
    },
  };

  document.addEventListener('click', (e) => {
    const lb = e.target.closest('[data-legal]');
    if (!lb) return;
    const doc = LEGAL_DOCS[lb.dataset.legal];
    if (!doc) return;
    if ($('legal-title')) $('legal-title').textContent = doc.title;
    if ($('legal-body')) $('legal-body').innerHTML = doc.html;
    openModal('legal-modal');
  });

  document.addEventListener('submit', async (e) => {
    if (e.target && e.target.id === 'delete-account-form') {
      e.preventDefault();
      const pw = ($('del-acct-password')?.value || '').trim();
      if (!pw) return;
      if (!confirm('PERMANENT: Delete your entire organization, all documents, staff, and history? This cannot be undone.')) return;
      try {
        if (STATE.mode === 'demo') {
          localStorage.removeItem(DEMO_KEY);
          window.location.reload();
          return;
        }
        await api('/account', { method: 'DELETE', body: JSON.stringify({ password: pw }) });
        localStorage.removeItem('rp_v3_token');
        localStorage.removeItem('rp_v5_portal_token');
        toast('Account and all data permanently deleted.');
        setTimeout(() => window.location.reload(), 800);
      } catch (err) {
        toast(err.message || 'Could not delete account.');
      }
    }
  });


  const COMING_SOON_ITEMS = [
    { id: 'cloud_files', title: 'Cloud Document Storage (PDF & Photo Vault)', desc: 'Upload and keep original license, permit, and contract PDFs/photos attached to every record.' },
    { id: 'auto_email', title: 'Scheduled Email & WhatsApp Alerts', desc: 'Automated 30d, 7d, and 1d email reminders plus one-tap WhatsApp reminder links.' },
    { id: 'custom_types', title: 'Custom Entity Types', desc: 'Create custom directories beyond Staff & Vendors — Clients, Vehicles, Properties, Machines, Students.' },
    { id: 'asset_custody', title: 'Asset Custody & Handover Log', desc: 'Track which truck, laptop, keys, or device is assigned to which person and when.' },
    { id: 'fines_log', title: 'Fine & Penalty Risk Log', desc: 'Track late renewal fines and traffic challans to measure money saved.' },
    { id: 'service_schedule', title: 'Vehicle Service & Recurring Bills', desc: 'Track oil changes, inspections, rent, utilities, and AMC contracts in one place.' },
  ];

  function renderComingSoon() {
    const el = $('coming-soon-list');
    if (!el) return;
    let votes = {};
    try { votes = JSON.parse(localStorage.getItem('rp_cs_votes') || '{}'); } catch {}
    el.innerHTML = COMING_SOON_ITEMS.map((item, idx) => {
      const voted = !!votes[item.id];
      return `
        <div class="simple-row" style="grid-template-columns:36px 1fr auto;">
          <div class="row-num">${idx + 1}</div>
          <div>
            <div style="font-weight:600;font-size:13.5px;">${esc(item.title)} <span class="badge badge-blue">Planned</span></div>
            <div class="item-meta">${esc(item.desc)}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="btn ${voted ? 'btn-accent' : 'btn-secondary'} btn-sm" data-cs-vote="${item.id}">${voted ? 'Voted ✓' : 'Vote'}</button>
          </div>
        </div>`;
    }).join('');
  }

  document.addEventListener('click', (e) => {
    const vb = e.target.closest('[data-cs-vote]');
    if (!vb) return;
    const key = vb.dataset.csVote;
    let votes = {};
    try { votes = JSON.parse(localStorage.getItem('rp_cs_votes') || '{}'); } catch {}
    votes[key] = !votes[key];
    try { localStorage.setItem('rp_cs_votes', JSON.stringify(votes)); } catch {}
    renderComingSoon();
    toast(votes[key] ? 'Vote saved!' : 'Vote removed.');
  });


  // ── PAYWALL & PADDLE CHECKOUT ──
  let BILLING_CFG = null;
  let PADDLE_READY = false;

  async function fetchBillingConfig() {
    if (BILLING_CFG) return BILLING_CFG;
    try {
      const res = await fetch('/api/billing/config');
      BILLING_CFG = await res.json();
    } catch {
      BILLING_CFG = { ok: false, enabled: false, priceUsd: 22, priceLabel: '$22/mo' };
    }
    return BILLING_CFG;
  }

  function getLocalizedPriceHint() {
    const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone || '').toLowerCase();
    const lang = (navigator.language || '').toLowerCase();
    if (tz.includes('karachi') || lang.endsWith('-pk')) return 'Pakistan estimate: Pro ~PKR 6,100/mo · Vault ~PKR 8,900/mo (billed in USD)';
    if (tz.includes('kolkata') || tz.includes('calcutta') || lang.endsWith('-in')) return 'India estimate: Pro ~INR 1,850/mo · Vault ~INR 2,700/mo (auto-converted)';
    if (tz.includes('london') || lang.endsWith('-gb')) return 'GBP auto-converted at checkout (~£17.50) · Cancel anytime';
    if (tz.includes('europe/') || lang.startsWith('de') || lang.startsWith('fr') || lang.startsWith('es')) return 'EUR auto-converted at checkout (~€20.50) · Cancel anytime';
    return 'Global USD billing ($22/mo) · Local currency auto-detected at checkout';
  }

  async function loadPaddleScript() {
    if (window.Paddle) return true;
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
      s.async = true;
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }

  async function openPaywallModal(reasonText) {
    const modal = $('paywall-modal');
    if (!modal) return;
    const reasonEl = $('pw-reason');
    if (reasonEl) {
      if (reasonText) { reasonEl.textContent = reasonText; reasonEl.classList.remove('hidden'); }
      else reasonEl.classList.add('hidden');
    }
    if ($('pw-local-hint')) $('pw-local-hint').textContent = getLocalizedPriceHint();
    const noteEl = $('pw-config-note');
    if (noteEl) noteEl.classList.add('hidden');
    modal.classList.remove('hidden');
    await fetchBillingConfig();
  }

  async function startPaddleCheckout() {
    const btn = $('pw-checkout-btn');
    const noteEl = $('pw-config-note');
    if (btn) btn.classList.add('btn-loading');
    try {
      const cfg = await fetchBillingConfig();
      if (!cfg?.enabled) {
        if (noteEl) {
          noteEl.textContent = 'Paddle checkout is ready to activate: add PADDLE_CLIENT_TOKEN and PADDLE_PRICE_ID in Cloudflare Workers → Settings → Variables & Secrets.';
          noteEl.classList.remove('hidden');
        }
        return;
      }
      const loaded = await loadPaddleScript();
      if (!loaded || !window.Paddle) {
        throw new Error('Could not load checkout. Check internet connection or ad blocker.');
      }
      if (!PADDLE_READY) {
        if (cfg.env === 'sandbox') window.Paddle.Environment.set('sandbox');
        window.Paddle.Initialize({
          token: cfg.clientToken,
          eventCallback: (evt) => {
            if (evt?.name === 'checkout.completed') {
              $('paywall-modal')?.classList.add('hidden');
              toast('Payment received! Unlocking Pro plan...');
              let tries = 0;
              const poll = setInterval(async () => {
                tries++;
                try {
                  await loadWorkspace();
                  if (String(STATE.user?.plan || '').toLowerCase() === 'pro' || tries >= 8) {
                    clearInterval(poll);
                    if (String(STATE.user?.plan || '').toLowerCase() === 'pro') {
                      toast('RenewPing Pro is now active!');
                    }
                  }
                } catch {}
              }, 2000);
            }
          }
        });
        PADDLE_READY = true;
      }
      window.Paddle.Checkout.open({
        items: [{ priceId: cfg.priceId, quantity: 1 }],
        customer: STATE.user?.email ? { email: STATE.user.email } : undefined,
        customData: {
          company_id: String(STATE.user?.company_id || ''),
          user_email: String(STATE.user?.email || '')
        },
        settings: {
          displayMode: 'overlay',
          theme: 'light'
        }
      });
    } catch (err) {
      if (noteEl) { noteEl.textContent = err.message || 'Unable to open checkout.'; noteEl.classList.remove('hidden'); }
    } finally {
      if (btn) btn.classList.remove('btn-loading');
    }
  }

  $('sb-upgrade-btn')?.addEventListener('click', () => openPaywallModal(''));
  $('settings-upgrade-btn')?.addEventListener('click', () => openPaywallModal(''));
  $('pw-checkout-btn')?.addEventListener('click', startPaddleCheckout);

  async function handleVaultClick() {
    const btn = $('pw-vault-btn');
    const noteEl = $('pw-config-note');
    if (btn) btn.classList.add('btn-loading');
    try {
      const cfg = await fetchBillingConfig();
      if (cfg?.vaultEnabled && cfg?.vaultPriceId) {
        const prev = cfg.priceId;
        cfg.priceId = cfg.vaultPriceId;
        await startPaddleCheckout();
        cfg.priceId = prev;
        return;
      }
      const res = await fetch('/api/billing/early-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'vault' })
      });
      const out = await res.json();
      if (noteEl) {
        noteEl.textContent = out?.ok ? 'Saved! You are on the Early Access list for Pro + Vault ($32/mo · 5 GB). We will email you when it goes live.' : (out?.error || 'Could not save request.');
        noteEl.classList.remove('hidden');
      }
      if (out?.ok) toast('Early access request saved!');
    } catch {
      if (noteEl) { noteEl.textContent = 'Could not save request right now. Please try again.'; noteEl.classList.remove('hidden'); }
    } finally {
      if (btn) btn.classList.remove('btn-loading');
    }
  }
  $('pw-vault-btn')?.addEventListener('click', handleVaultClick);

  $('paywall-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'paywall-modal') closeModal('paywall-modal');
  }); // pw-backdrop-close

})();

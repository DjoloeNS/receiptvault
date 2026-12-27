/* ReceiptVault — web (PWA) edition
 * Local-first: every document and photo is encrypted with AES-GCM (key derived from your
 * password via PBKDF2) and stored in this browser's IndexedDB. Nothing is sent to a server.
 */
'use strict';

const APP_VERSION = 'web-1.2.0';
const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
const PBKDF2_ITER = 310000;
const TYPES = [
  { id: 'receipt', label: 'Receipt' },
  { id: 'warranty', label: 'Warranty' },
  { id: 'invoice', label: 'Invoice' },
  { id: 'other', label: 'Other' },
];
const DEFAULT_SETTINGS = {
  cameraOnLaunch: true, ocr: true, ocrLang: 'eng+srp_latn+srp',
  warrantyYears: 2, currency: 'RSD', sort: 'added', lastBackup: null,
};

/* ---------------- Utilities ---------------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const pad = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayISO = () => isoDate(new Date());
const enc = new TextEncoder(), dec = new TextDecoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const typeLabel = id => (TYPES.find(t => t.id === id) || TYPES[3]).label;
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function addYears(iso, y) { const [a, b, c] = iso.split('-').map(Number); return isoDate(new Date(a + y, b - 1, c)); }
function addMonths(iso, m) { const [a, b, c] = iso.split('-').map(Number); return isoDate(new Date(a, b - 1 + m, c)); }
function fmtDate(iso) { if (!iso) return '—'; const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}.`; }
function daysUntil(iso) { const [y, m, d] = iso.split('-').map(Number); const n = new Date(); n.setHours(0, 0, 0, 0); return Math.round((new Date(y, m - 1, d) - n) / 86400000); }
function fmtAmount(a, cur) { if (a === '' || a == null || isNaN(+a)) return ''; return Number(a).toLocaleString('sr-RS', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ' + (cur || ''); }
function docStatus(doc) {
  const d = daysUntil(doc.expiryDate);
  if (d < 0) return { cls: 'expired', label: 'Expired', long: `Expired ${-d} day${d === -1 ? '' : 's'} ago` };
  if (d <= 30) return { cls: 'soon', label: d === 0 ? 'Expires today' : `${d} day${d === 1 ? '' : 's'} left`, long: d === 0 ? 'Expires today' : `Expires in ${d} day${d === 1 ? '' : 's'}` };
  const months = Math.round(d / 30.4);
  return { cls: 'active', label: 'Active', long: months >= 2 ? `Valid for about ${months} more months` : `Valid for ${d} more days` };
}
function u8ToB64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function b64ToU8(b) { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
const packEnc = e => ({ iv: u8ToB64(e.iv), ct: u8ToB64(e.ct) });
const unpackEnc = e => ({ iv: b64ToU8(e.iv), ct: b64ToU8(e.ct) });
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
function loadScript(src) {
  return new Promise((res, rej) => {
    if ($(`script[src="${src}"]`)) return res();
    const s = document.createElement('script'); s.src = src; s.async = true;
    s.onload = res; s.onerror = () => { s.remove(); rej(new Error('load ' + src)); };
    document.head.appendChild(s);
  });
}

/* ---------------- IndexedDB ---------------- */
let _db;
function db() {
  return _db || (_db = new Promise((res, rej) => {
    const r = indexedDB.open('receiptvault', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('meta');
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('images', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const doneP = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error); });
async function idbGet(store, key) { return reqP((await db()).transaction(store).objectStore(store).get(key)); }
async function idbAll(store) { return reqP((await db()).transaction(store).objectStore(store).getAll()); }
async function idbPut(store, val, key) { const t = (await db()).transaction(store, 'readwrite'); const s = t.objectStore(store); key === undefined ? s.put(val) : s.put(val, key); return doneP(t); }
async function idbPutMany(store, vals) { const t = (await db()).transaction(store, 'readwrite'); const s = t.objectStore(store); vals.forEach(v => s.put(v)); return doneP(t); }
async function idbDel(store, key) { const t = (await db()).transaction(store, 'readwrite'); t.objectStore(store).delete(key); return doneP(t); }
async function idbClear(store) { const t = (await db()).transaction(store, 'readwrite'); t.objectStore(store).clear(); return doneP(t); }

/* ---------------- Crypto ---------------- */
async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encBytes(key, bytes) { const iv = crypto.getRandomValues(new Uint8Array(12)); return { iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)) }; }
async function decBytes(key, e) { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: e.iv }, key, e.ct)); }
const encJSON = (key, obj) => encBytes(key, enc.encode(JSON.stringify(obj)));
const decJSON = async (key, e) => JSON.parse(dec.decode(await decBytes(key, e)));

/* ---------------- TOTP (RFC 6238) ---------------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32enc(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32dec(s) {
  s = s.toUpperCase().replace(/[\s=]/g, ''); let bits = 0, val = 0; const out = [];
  for (const c of s) { const i = B32.indexOf(c); if (i < 0) throw new Error('Invalid secret'); val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totp(secretBytes, time = Date.now(), digits = 6, step = 30) {
  const counter = Math.floor(time / 1000 / step);
  const buf = new ArrayBuffer(8); const v = new DataView(buf);
  v.setUint32(0, Math.floor(counter / 2 ** 32)); v.setUint32(4, counter >>> 0);
  const k = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', k, buf));
  const o = h[h.length - 1] & 15;
  const code = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 10 ** digits;
  return String(code).padStart(digits, '0');
}
async function verifyTotp(secretB32, code) {
  code = String(code).replace(/\D/g, '');
  if (code.length !== 6) return false;
  const sec = b32dec(secretB32);
  for (const drift of [-1, 0, 1]) if (await totp(sec, Date.now() + drift * 30000) === code) return true;
  return false;
}

/** Entry id shown both here and in the authenticator, so old entries can be told apart. */
const newTag = () => b32enc(crypto.getRandomValues(new Uint8Array(5))).slice(0, 4);
const newRecovery = () => Array.from({ length: 8 }, () => b32enc(crypto.getRandomValues(new Uint8Array(5))).replace(/^(.{4})/, '$1-'));
const normRecovery = c => String(c).toUpperCase().replace(/[^A-Z0-9]/g, '');
const newTotp = () => ({ secret: b32enc(crypto.getRandomValues(new Uint8Array(20))), tag: newTag(), recovery: newRecovery() });

/* ---------------- State ---------------- */
const S = {
  key: null, account: null, settings: { ...DEFAULT_SETTINGS }, docs: [],
  tab: 'documents', filter: 'all', search: { q: '', type: 'all', status: 'all', folder: 'all', from: '', to: '' },
  folders: [], folder: 'all',
  draft: null, camTarget: 'new', stream: null, qrTimer: null, camMode: 'photo', pendingReg: null,
};
async function saveSettings() { await idbPut('meta', S.settings, 'settings'); }

/* ---------------- UI helpers ---------------- */
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms); }
function sheet(html, onClick) {
  const m = $('#modal');
  m.innerHTML = `<div class="sheet">${html}</div>`; m.hidden = false;
  const close = () => { m.hidden = true; m.innerHTML = ''; m.onclick = null; };
  m.onclick = e => { if (e.target === m) { close(); onClick?.(null, close); return; } const a = e.target.closest('[data-a]'); if (a) onClick?.(a.dataset.a, close, a); };
  return m;
}
function confirmDlg(title, text, ok = 'OK', danger = false) {
  return new Promise(res => sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="row"><button class="btn ghost" data-a="c">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" data-a="o">${esc(ok)}</button></div>`,
    (a, close) => { close(); res(a === 'o'); }));
}
function promptDlg(title, text, fields) {
  // fields: [{name,label,type,placeholder}]
  return new Promise(res => {
    const m = sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p><form id="pf">${fields.map(f => `<label class="field"><span>${esc(f.label)}</span><input class="input" name="${f.name}" type="${f.type || 'text'}" placeholder="${esc(f.placeholder || '')}" ${f.type === 'password' ? 'autocomplete="current-password"' : ''} ${f.inputmode ? `inputmode="${f.inputmode}"` : ''}></label>`).join('')}
      <div class="row"><button type="button" class="btn ghost" data-a="c">Cancel</button><button class="btn primary" data-a="o" type="submit">OK</button></div></form>`,
      (a, close) => { if (a === 'c' || a === null) { close(); res(null); } });
    const f = $('#pf', m);
    f.onsubmit = e => { e.preventDefault(); const out = Object.fromEntries(new FormData(f)); m.hidden = true; m.innerHTML = ''; res(out); };
    setTimeout(() => f.querySelector('input')?.focus(), 250);
  });
}
function busy(btn, on, label) { if (!btn) return; if (on) { btn._l = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spin"></span> ${esc(label || 'Please wait…')}`; } else { btn.disabled = false; if (btn._l) btn.innerHTML = btn._l; } }
function showSuccess(text = 'Saved') { const s = $('#success'); $('p', s).textContent = text; s.hidden = false; navigator.vibrate?.(30); return sleep(950).then(() => { s.hidden = true; }); }

const ICON = {
  doc: '<svg viewBox="0 0 24 24"><path d="M6 2h9l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></svg>',
  sort: '<svg viewBox="0 0 24 24"><path d="M3 6h13M3 12h9M3 18h5M17 8v12m0 0-3-3m3 3 3-3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>',
  bell: '<svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
  folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  share: '<svg viewBox="0 0 24 24"><path d="M12 3v13M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>',
};

/* =================================================================
 * AUTH: register → mandatory TOTP setup → app;  login = password + code
 * ================================================================= */
function brand(sub) {
  return `<div class="brand"><img src="icons/icon-192.png" alt=""><h1>ReceiptVault</h1><p>${sub}</p></div>`;
}
function showAuth(html) { $('#shell').hidden = true; const a = $('#auth'); a.innerHTML = html; a.hidden = false; window.scrollTo(0, 0); }

function showRegister() {
  const iosTip = isIOS() && !isStandalone()
    ? `<div class="note warn"><b>Tip:</b> install the app first (Share → <b>Add to Home Screen</b>) and register from the home-screen icon. On iPhone, Safari and the installed app keep separate data.</div>` : '';
  showAuth(`${brand('Receipts and warranties, encrypted on your device.')}
    <div class="steps"><i class="on"></i><i></i></div>
    ${iosTip}
    <form id="regForm" novalidate>
      <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="username" inputmode="email" required></label>
      <label class="field"><span>Password (min. 8 characters)</span><input class="input" name="pw" type="password" autocomplete="new-password" required></label>
      <label class="field"><span>Confirm password</span><input class="input" name="pw2" type="password" autocomplete="new-password" required></label>
      <div class="err-text" id="regErr"></div>
      <button class="btn primary" id="regBtn">Continue</button>
    </form>
    <p class="center small muted" style="margin-top:22px">Already have a backup? <button class="link" id="restoreBtn">Restore from backup</button></p>
    <p class="center small muted">Your password encrypts your data. It can't be recovered — keep it safe.</p>`);
  $('#regForm').onsubmit = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target)); const err = $('#regErr');
    f.email = f.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return err.textContent = 'Enter a valid email address.';
    if (f.pw.length < 8) return err.textContent = 'Password must be at least 8 characters.';
    if (f.pw !== f.pw2) return err.textContent = 'Passwords do not match.';
    err.textContent = ''; const btn = $('#regBtn'); busy(btn, true, 'Securing…');
    try {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKey(f.pw, salt);
      // Same email as an unfinished setup: keep its secret, so the entry already in the authenticator stays valid.
      const prev = S.pendingReg || await loadPendingReg();
      const t = prev && prev.email === f.email ? prev.totp : newTotp();
      S.pendingReg = { email: f.email, salt, key, totp: t };
      await idbPut('meta', { email: f.email, salt, key, totp: await encJSON(key, t) }, 'pendingReg');
      showTotpSetup();
    } catch (x) { busy(btn, false); err.textContent = 'Could not create account: ' + x.message; }
  };
  $('#restoreBtn').onclick = () => pickBackup('fresh');
}

/** iOS may close the app while the user is in the authenticator; the unfinished setup survives that. */
async function loadPendingReg() {
  try { const p = await idbGet('meta', 'pendingReg'); return p ? { ...p, totp: await decJSON(p.key, p.totp) } : null; }
  catch { return null; }
}

function totpURI(email, secret, tag) {
  return `otpauth://totp/${encodeURIComponent(`ReceiptVault:${email} (${tag})`)}?secret=${secret}&issuer=ReceiptVault&algorithm=SHA1&digits=6&period=30`;
}
function qrDataURL(text) { const q = qrcode(0, 'M'); q.addData(text); q.make(); return q.createDataURL(6, 2); }

function qrBox(uri) {
  try { return `<div class="qrbox"><img alt="2FA QR code" src="${qrDataURL(uri)}"></div>`; }
  catch (e) { console.warn('QR library missing', e); return '<p class="center small muted">QR code is unavailable — use the button above or the key below.</p>'; }
}

/** mode: 'register' (uses S.pendingReg) or 'reset' (existing account, in sub page) */
function totpSetupHTML(email, { secret, tag }, title, isReg, resumed) {
  const uri = totpURI(email, secret, tag);
  return `${isReg ? '<div class="steps"><i class="on"></i><i class="on"></i></div>' : ''}
    <h2 style="font-size:22px;margin:0 0 6px">${title}</h2>
    <p class="muted" style="margin:0 0 16px">Two-factor authentication is required. Add ReceiptVault to an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, iPhone Passwords…).</p>
    ${resumed ? '<div class="note"><b>Welcome back.</b> Your setup was kept. If you already added the entry below, just type its code.</div>' : ''}
    <div class="note">Use the code from the entry marked <b class="tag2fa">${esc(tag)}</b>. Older ReceiptVault entries in your authenticator no longer work and can be deleted.</div>
    <a class="btn ghost" href="${esc(uri)}" style="text-decoration:none;margin:0 0 12px">Open in authenticator app on this phone</a>
    <p class="center small muted" style="margin:0 0 10px">…or scan from another device:</p>
    ${qrBox(uri)}
    <p class="center small muted" style="margin:0 0 6px">…or enter the key manually:</p>
    <div class="secret" id="secretTxt">${secret.replace(/(.{4})/g, '$1 ').trim()}</div>
    <button class="btn ghost small" id="copySecret" style="display:flex;margin:0 auto 18px">Copy key</button>
    <form id="totpForm">
      <label class="field"><span>6-digit code from the app</span><input class="input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required></label>
      <div class="err-text" id="totpErr"></div>
      <button class="btn primary" id="totpBtn">Verify &amp; enable</button>
    </form>
    ${isReg ? '<p class="center"><button class="link small" id="backReg">Back</button></p>' : ''}`;
}
function bindCopySecret(secret) {
  $('#copySecret').onclick = async () => { try { await navigator.clipboard.writeText(secret); toast('Key copied'); } catch { toast('Copy failed — select the key manually'); } };
}

function showTotpSetup(resumed = false) {
  const p = S.pendingReg;
  showAuth(totpSetupHTML(p.email, p.totp, 'Set up two-factor authentication', true, resumed));
  bindCopySecret(p.totp.secret);
  $('#backReg').onclick = () => showRegister();
  $('#totpForm').onsubmit = async e => {
    e.preventDefault(); const code = e.target.code.value; const err = $('#totpErr');
    if (!(await verifyTotp(p.totp.secret, code))) { err.textContent = `Code is not valid. Use the entry marked ${p.totp.tag} and enter the code before it changes.`; return; }
    const btn = $('#totpBtn'); busy(btn, true, 'Creating account…');
    const account = {
      email: p.email, salt: p.salt, createdAt: Date.now(),
      verifier: await encJSON(p.key, { ok: true, email: p.email }),
      tag: p.totp.tag, totp: await encJSON(p.key, p.totp),
    };
    await idbPut('meta', account, 'account');
    await idbDel('meta', 'pendingReg');
    S.account = account; S.key = p.key; S.pendingReg = null;
    await rememberKey(true);
    showAuth(recoveryHTML(p.totp.recovery, 'Save your recovery codes') + '<button class="btn primary" id="recDone">I saved them — continue</button>');
    bindRecovery(p.totp.recovery);
    $('#recDone').onclick = () => enterApp(true);
  };
}

function recoveryHTML(codes, title) {
  return `<h2 style="font-size:22px;margin:0 0 6px">${title}</h2>
    <p class="muted" style="margin:0 0 16px">If your authenticator stops working, one of these codes signs you in instead. Each works once. Keep them outside this app. You still need your password.</p>
    <div class="secret" id="recCodes" style="white-space:pre-line;line-height:1.9">${codes.map(esc).join('\n')}</div>
    <button class="btn ghost small" id="copyRec" style="display:flex;margin:0 auto 18px">Copy codes</button>`;
}
function bindRecovery(codes) {
  $('#copyRec').onclick = async () => { try { await navigator.clipboard.writeText('ReceiptVault recovery codes\n' + codes.join('\n')); toast('Codes copied'); } catch { toast('Copy failed — write the codes down'); } };
}
async function saveTotp(key, t) {
  S.account = { ...S.account, tag: t.tag, totp: await encJSON(key, t) };
  await idbPut('meta', S.account, 'account');
}
async function showRecoveryCodes() {
  const t = await decJSON(S.key, S.account.totp);
  if (!t.recovery?.length) { t.recovery = newRecovery(); await saveTotp(S.key, t); }
  const p = $('#sub');
  p.innerHTML = `<div class="pbar"><button class="l" id="subBack">Back</button><h2>Recovery codes</h2><span></span></div><div class="pbody">${recoveryHTML(t.recovery, 'Recovery codes')}</div>`;
  p.hidden = false; p.scrollTop = 0; bindRecovery(t.recovery);
  $('#subBack').onclick = () => { p.hidden = true; p.innerHTML = ''; };
}

async function rememberKey(on) {
  try { if (on) await idbPut('meta', S.key, 'sessionKey'); else await idbDel('meta', 'sessionKey'); }
  catch (e) { console.warn('Could not persist session key', e); }
}

function showLogin() {
  showAuth(`${brand('Welcome back')}
    <form id="loginForm" novalidate>
      <label class="field"><span>Email</span><input class="input" name="email" type="email" autocomplete="username" inputmode="email" value="${esc(S.account.email)}" required></label>
      <label class="field"><span>Password</span><input class="input" name="pw" type="password" autocomplete="current-password" required></label>
      <label class="field"><span id="codeLbl">Authenticator code${S.account.tag ? ` (entry ${esc(S.account.tag)})` : ''}</span><input class="input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="9" required></label>
      <p style="margin:-4px 0 12px"><button type="button" class="link small" id="useRec">Use a recovery code instead</button></p>
      <label class="check"><input type="checkbox" name="remember" checked> Stay signed in on this device</label>
      <div class="err-text" id="loginErr"></div>
      <button class="btn primary" id="loginBtn">Sign in</button>
    </form>
    <p class="center small muted" style="margin-top:22px">Forgot your password? Data is encrypted with it and can't be recovered.<br>
    <button class="link" id="wipeBtn">Erase this device &amp; start over</button></p>`);
  setTimeout(() => $('#loginForm [name=pw]')?.focus(), 200);
  $('#useRec').onclick = e => {
    const c = $('#loginForm [name=code]'); c.value = ''; c.inputMode = 'text'; c.autocomplete = 'off'; c.autocapitalize = 'characters';
    $('#codeLbl').textContent = 'Recovery code'; e.target.parentNode.remove(); c.focus();
  };
  $('#loginForm').onsubmit = async e => {
    e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); const err = $('#loginErr'); const btn = $('#loginBtn');
    if (f.email.trim().toLowerCase() !== S.account.email) return err.textContent = 'No account with this email on this device.';
    busy(btn, true, 'Unlocking…'); err.textContent = '';
    try {
      const key = await deriveKey(f.pw, S.account.salt);
      try { await decJSON(key, S.account.verifier); } catch { throw new Error('Wrong password.'); }
      const t = await decJSON(key, S.account.totp);
      const rec = (t.recovery || []).findIndex(c => normRecovery(c) === normRecovery(f.code));
      if (rec < 0 && !(await verifyTotp(t.secret, f.code))) throw new Error(`Code is not valid. ${t.tag ? `Use the entry marked ${t.tag}` : 'Use the newest ReceiptVault entry'} in your authenticator, or a recovery code.`);
      if (rec >= 0) { t.recovery.splice(rec, 1); await saveTotp(key, t); }
      S.key = key; await rememberKey(!!f.remember);
      await enterApp(true);
      if (rec >= 0) toast('Recovery code used. Set up a new authenticator in Settings.', 6000);
    } catch (x) { busy(btn, false); err.textContent = x.message; }
  };
  $('#wipeBtn').onclick = wipeEverything;
}

async function wipeEverything() {
  if (!(await confirmDlg('Erase all data?', 'This permanently deletes your account, documents and photos from this device. Backups you exported are not affected.', 'Erase everything', true))) return;
  for (const s of ['meta', 'docs', 'images']) await idbClear(s);
  location.reload();
}

/* =================================================================
 * DATA
 * ================================================================= */
async function loadDocs() {
  const recs = await idbAll('docs'); const out = [];
  for (const r of recs) { try { out.push(await decJSON(S.key, r)); } catch { console.warn('Could not decrypt', r.id); } }
  S.docs = out;
}
async function putDoc(doc) {
  await idbPut('docs', { id: doc.id, ...(await encJSON(S.key, doc)) });
  const i = S.docs.findIndex(d => d.id === doc.id);
  if (i >= 0) S.docs[i] = doc; else S.docs.push(doc);
}
async function putImage(blob) {
  const id = uid();
  const e = await encBytes(S.key, new Uint8Array(await blob.arrayBuffer()));
  await idbPut('images', { id, type: blob.type || 'image/jpeg', ...e });
  return id;
}
const imgCache = new Map();
async function getImageURL(id) {
  if (imgCache.has(id)) return imgCache.get(id);
  const r = await idbGet('images', id); if (!r) return null;
  const url = URL.createObjectURL(new Blob([await decBytes(S.key, r)], { type: r.type }));
  imgCache.set(id, url); return url;
}
async function getImageBlob(id) { const r = await idbGet('images', id); return r ? new Blob([await decBytes(S.key, r)], { type: r.type }) : null; }
async function deleteDoc(doc) {
  for (const id of doc.imageIds || []) { await idbDel('images', id); imgCache.delete(id); }
  await idbDel('docs', doc.id);
  S.docs = S.docs.filter(d => d.id !== doc.id);
}

/* ---------------- Folders ---------------- */
const FOLDER_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'];
async function loadFolders() {
  const r = await idbGet('meta', 'folders');
  S.folders = r ? await decJSON(S.key, r).catch(() => []) : [];
}
async function saveFolders() { await idbPut('meta', await encJSON(S.key, S.folders), 'folders'); }
const folderById = id => (id ? S.folders.find(f => f.id === id) : null);
function inFolder(d, f) {
  if (f === 'all') return true;
  if (f === 'none') return !folderById(d.folderId);
  return d.folderId === f;
}
const folderCount = id => S.docs.filter(d => inFolder(d, id)).length;
const sortedFolders = () => [...S.folders].sort((a, b) => a.name.localeCompare(b.name, 'sr'));
function folderOptionsHTML(sel) {
  return `<option value="">No folder</option>${sortedFolders().map(f => `<option value="${esc(f.id)}" ${sel === f.id ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}<option value="__new">+ New folder…</option>`;
}
/** Create (no arg) or rename/recolor (existing folder). Resolves to the folder or null. */
function folderDialog(existing) {
  return new Promise(res => {
    let color = existing?.color || FOLDER_COLORS[S.folders.length % FOLDER_COLORS.length];
    const m = sheet(`<h3>${existing ? 'Edit folder' : 'New folder'}</h3><form id="ff">
      <label class="field"><span>Folder name</span><input class="input" name="fname" maxlength="40" value="${esc(existing?.name || '')}" placeholder="e.g. Kuća, Auto, Posao, Bazen" autocomplete="off"></label>
      <div class="field"><span>Color</span><div class="swatches">${FOLDER_COLORS.map(c => `<button type="button" class="sw ${c === color ? 'on' : ''}" data-c="${c}" style="background:${c}" aria-label="Color"></button>`).join('')}</div></div>
      <div class="err-text" id="ffErr"></div>
      <div class="row"><button type="button" class="btn ghost" data-a="c">Cancel</button><button class="btn primary" type="submit">${existing ? 'Save' : 'Create folder'}</button></div></form>`,
      (a, close) => { if (a === 'c' || a === null) { close(); res(null); } });
    $$('.sw', m).forEach(b => b.onclick = () => { color = b.dataset.c; $$('.sw', m).forEach(x => x.classList.toggle('on', x === b)); });
    const f = $('#ff', m); const inp = f.elements.namedItem('fname');
    setTimeout(() => inp.focus(), 250);
    f.onsubmit = async e => {
      e.preventDefault(); const name = inp.value.trim().replace(/\s+/g, ' ');
      if (!name) { $('#ffErr', m).textContent = 'Enter a folder name.'; return; }
      if (S.folders.some(x => x !== existing && x.name.toLowerCase() === name.toLowerCase())) { $('#ffErr', m).textContent = 'A folder with this name already exists.'; return; }
      let folder = existing;
      if (folder) { folder.name = name; folder.color = color; }
      else { folder = { id: uid(), name, color, createdAt: Date.now() }; S.folders.push(folder); }
      await saveFolders();
      m.hidden = true; m.innerHTML = ''; m.onclick = null;
      toast(existing ? 'Folder updated' : `Folder “${name}” created`);
      res(folder);
    };
  });
}
function folderMenu(f) {
  sheet(`<h3>${esc(f.name)}</h3><p>${folderCount(f.id)} document(s)</p>
    <button class="opt" data-a="ren">Rename / change color</button>
    <button class="opt" data-a="del" style="color:var(--bad)">Delete folder</button>
    <button class="btn ghost" data-a="x" style="margin-top:12px">Cancel</button>`,
    async (a, close) => { close(); if (a === 'ren') { if (await folderDialog(f)) render(); } else if (a === 'del') deleteFolder(f); });
}
async function deleteFolder(f) {
  const docs = S.docs.filter(d => d.folderId === f.id); const n = docs.length;
  const msg = n ? `“${f.name}” will be deleted. Its ${n} document${n === 1 ? '' : 's'} will NOT be deleted — they move to “No folder”.` : `The empty folder “${f.name}” will be deleted.`;
  if (!(await confirmDlg('Delete folder?', msg, 'Delete folder', true))) return;
  for (const d of docs) await putDoc({ ...d, folderId: null, updatedAt: Date.now() });
  S.folders = S.folders.filter(x => x.id !== f.id); await saveFolders();
  if (S.folder === f.id) S.folder = 'all';
  if (S.search.folder === f.id) S.search.folder = 'all';
  render(); toast('Folder deleted');
}
function moveToFolder(d) {
  sheet(`<h3>Move to folder</h3>
    <button class="opt ${!folderById(d.folderId) ? 'on' : ''}" data-a="__none">No folder<span>${!folderById(d.folderId) ? '✓' : ''}</span></button>
    ${sortedFolders().map(f => `<button class="opt ${d.folderId === f.id ? 'on' : ''}" data-a="${esc(f.id)}"><span><span class="fdot" style="background:${esc(f.color)}"></span>${esc(f.name)}</span><span>${d.folderId === f.id ? '✓' : ''}</span></button>`).join('')}
    <button class="opt" data-a="__new" style="color:var(--accent);font-weight:600">+ New folder…</button>`,
    async (a, close) => {
      close(); if (!a) return;
      let fid = a === '__none' ? null : a;
      if (a === '__new') { const f = await folderDialog(); if (!f) return; fid = f.id; }
      const cur = S.docs.find(x => x.id === d.id); if (!cur) return;
      await putDoc({ ...cur, folderId: fid, updatedAt: Date.now() });
      if (!$('#detail').hidden) openDetail(d.id);
      render(); toast(fid ? `Moved to “${folderById(fid).name}”` : 'Removed from folder');
    });
}
function folderStripHTML() {
  const tile = (id, name, color, n, icon = ICON.folder) => `<button class="fold ${S.folder === id ? 'on' : ''}" data-fo="${esc(id)}"><span class="fi" style="background:${esc(color)}">${icon}</span><b>${esc(name)}</b><small>${n} doc${n === 1 ? '' : 's'}</small></button>`;
  return `<div class="folders">
    ${tile('all', 'All', '#64748b', S.docs.length, ICON.doc)}
    ${sortedFolders().map(f => tile(f.id, f.name, f.color, folderCount(f.id))).join('')}
    ${S.folders.length ? tile('none', 'No folder', '#94a3b8', folderCount('none')) : ''}
    <button class="fold add" id="newFolder"><span class="fi">${ICON.plus}</span><b>New folder</b><small>&nbsp;</small></button>
  </div>`;
}

/* ---------------- Image processing ---------------- */
async function blobToImage(blob) {
  const url = URL.createObjectURL(blob); const img = new Image();
  img.src = url;
  try { await img.decode(); } catch { await new Promise((r, j) => { img.onload = r; img.onerror = () => j(new Error('Unsupported image')); }); }
  return { img, url };
}
function drawScaled(src, w0, h0, max) {
  const s = Math.min(1, max / Math.max(w0, h0)); const c = document.createElement('canvas');
  c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height); return c;
}
const canvasBlob = (c, q = 0.85) => new Promise(r => c.toBlob(r, 'image/jpeg', q));
async function normalizeImage(blob) {
  const { img, url } = await blobToImage(blob);
  const c = drawScaled(img, img.naturalWidth, img.naturalHeight, 1800);
  URL.revokeObjectURL(url);
  const out = await canvasBlob(c, 0.85);
  return { blob: out, url: URL.createObjectURL(out), canvas: c };
}
function makeThumb(canvas) { return drawScaled(canvas, canvas.width, canvas.height, 240).toDataURL('image/jpeg', 0.72); }
function decodeQRFromCanvas(c) {
  try {
    const s = drawScaled(c, c.width, c.height, 1000); const ctx = s.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, s.width, s.height);
    return jsQR(d.data, s.width, s.height, { inversionAttempts: 'attemptBoth' })?.data || null;
  } catch { return null; }
}

/* ---------------- Receipt parsing (QR + OCR) ---------------- */
/** Serbian fiscal receipt QR (suf.purs.gov.rs/v/?vl=...) → date, amount, invoice number */
function parseFiscalQR(text) {
  try {
    const u = new URL(text);
    if (!/(^|\.)suf\.purs\.gov\.rs$/i.test(u.hostname)) return null;
    let vl = u.searchParams.get('vl'); if (!vl) return null;
    vl = vl.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/'); while (vl.length % 4) vl += '=';
    const b = b64ToU8(vl); if (b.length < 43) return null;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = { fiscal: true };
    const amount = Number(dv.getBigUint64(25, true)) / 10000;
    const when = new Date(Number(dv.getBigUint64(33, true)));
    if (when.getFullYear() >= 2020 && when.getFullYear() <= 2100) out.date = isoDate(when);
    if (amount > 0 && amount < 1e10) out.amount = String(Math.round(amount * 100) / 100);
    const ascii = a => dec.decode(a).replace(/[^\x20-\x7E]/g, '');
    out.invoiceNo = `${ascii(b.subarray(1, 9))}-${ascii(b.subarray(9, 17))}-${dv.getUint32(17, true)}`;
    return out;
  } catch { return null; }
}
function normAmount(s) {
  s = s.replace(/\s/g, ''); const i = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  s = (i > -1 && s.length - i - 1 === 2) ? s.slice(0, i).replace(/[.,]/g, '') + '.' + s.slice(i + 1) : s.replace(/[.,]/g, '');
  const n = parseFloat(s); return isFinite(n) && n > 0 ? String(n) : '';
}
function parseReceiptText(t) {
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
  const skip = /fiskal|фискал|ra[čc]un|рачун|\bpib\b|пиб|kasir|касир|esir|есир|www\.|http|tel[:.]|datum|датум|adresa|адреса|^[=\-*_#. ]+$/i;
  let store = '';
  for (const l of lines.slice(0, 14)) {
    const letters = (l.match(/[A-Za-zА-Яа-яŠšĐđČčĆćŽžЂђЋћЉљЊњЏџЈј]/g) || []).length;
    if (letters >= 3 && letters / l.length > 0.55 && !skip.test(l)) { store = l.replace(/\s{2,}/g, ' ').slice(0, 60); break; }
  }
  let date = '';
  for (const m of t.matchAll(/\b(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})\b/g)) {
    const d = +m[1], mo = +m[2], y = +m[3];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= new Date().getFullYear() + 1) { date = `${y}-${pad(mo)}-${pad(d)}`; break; }
  }
  if (!date) { const m = t.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/); if (m) date = `${m[1]}-${m[2]}-${m[3]}`; }
  let amount = '';
  const am = t.match(/(ukupan iznos|ukupno|za uplatu|укупан износ|укупно|за уплату|total)[^\d\n]{0,25}([\d.,\s]*\d)/i);
  if (am) amount = normAmount(am[2]);
  return { store, date, amount };
}

/* ---------------- OCR (Tesseract.js, loaded on demand) ---------------- */
let tessWorkerP = null, tessLang = null, ocrProgressCb = null;
async function getTess() {
  if (tessWorkerP && tessLang === S.settings.ocrLang) return tessWorkerP;
  if (tessWorkerP) { try { (await tessWorkerP).terminate(); } catch { } }
  await loadScript(TESS_URL);
  tessLang = S.settings.ocrLang;
  tessWorkerP = Tesseract.createWorker(tessLang, 1, {
    logger: m => ocrProgressCb?.(m),
  });
  tessWorkerP.catch(() => { tessWorkerP = null; });
  return tessWorkerP;
}

/* =================================================================
 * APP SHELL
 * ================================================================= */
async function enterApp(fresh) {
  $('#auth').hidden = true; $('#auth').innerHTML = '';
  await loadDocs();
  await loadFolders();
  $('#shell').hidden = false;
  navigator.storage?.persist?.().catch(() => { });
  switchTab('documents');
  if (S.settings.cameraOnLaunch) openCamera('new');
}

function switchTab(tab) {
  S.tab = tab;
  $$('#tabbar .tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  window.scrollTo(0, 0);
  render();
}
function render() {
  if (S.tab === 'documents') renderDocuments();
  else if (S.tab === 'search') renderSearch();
  else renderSettings();
}
function setTop(title, actions = '') { $('#title').textContent = title; $('#topActions').innerHTML = actions; }

/* ---------------- Documents ---------------- */
const SORTS = { added: 'Recently added', purchase: 'Purchase date', expiry: 'Expiring soonest', store: 'Store name (A–Z)' };
function sortDocs(list, how = S.settings.sort) {
  const a = [...list];
  if (how === 'purchase') a.sort((x, y) => y.purchaseDate.localeCompare(x.purchaseDate));
  else if (how === 'expiry') a.sort((x, y) => x.expiryDate.localeCompare(y.expiryDate));
  else if (how === 'store') a.sort((x, y) => x.store.localeCompare(y.store, 'sr'));
  else a.sort((x, y) => y.createdAt - x.createdAt);
  return a;
}
function cardHTML(d) {
  const st = docStatus(d); const amt = fmtAmount(d.amount, d.currency);
  return `<button class="card" data-open="${esc(d.id)}">
    <div class="thumb" ${d.thumb ? `style="background-image:url('${esc(d.thumb)}')"` : ''}>${d.thumb ? '' : ICON.doc}</div>
    <div class="cbody">
      <div class="ctop"><span class="store">${esc(d.store)}</span><span class="badge">${esc(typeLabel(d.type))}</span></div>
      <div class="cmeta">${folderById(d.folderId) ? `<span class="fdot" style="background:${esc(folderById(d.folderId).color)}"></span>${esc(folderById(d.folderId).name)} · ` : ''}Bought ${fmtDate(d.purchaseDate)}${amt ? ' · ' + esc(amt) : ''}</div>
      <div class="exp ${st.cls}">Until ${fmtDate(d.expiryDate)} · ${esc(st.label)}</div>
    </div></button>`;
}
function bindCards(root) { $$('[data-open]', root).forEach(b => b.onclick = () => openDetail(b.dataset.open)); }

function renderDocuments() {
  setTop('Documents', `<button class="icon-btn" id="sortBtn" aria-label="Sort">${ICON.sort}</button>`);
  $('#sortBtn').onclick = () => sheet(`<h3>Sort by</h3>${Object.entries(SORTS).map(([k, v]) => `<button class="opt ${S.settings.sort === k ? 'on' : ''}" data-a="${k}">${v}${S.settings.sort === k ? ' ✓' : ''}</button>`).join('')}`,
    async (a, close) => { close(); if (a && SORTS[a]) { S.settings.sort = a; await saveSettings(); renderDocuments(); } });

  const v = $('#view');
  const soon = S.docs.filter(d => { const n = daysUntil(d.expiryDate); return n >= 0 && n <= 30; });
  let banners = '';
  if (isIOS() && !isStandalone()) banners += `<div class="banner info">${ICON.share}<div><b>Install ReceiptVault</b>Tap Share → “Add to Home Screen” to use it like an app (full screen, works offline).</div></div>`;
  if (soon.length) banners += `<div class="banner">${ICON.bell}<div><b>${soon.length} warrant${soon.length === 1 ? 'y expires' : 'ies expire'} within 30 days</b>${soon.slice(0, 3).map(d => esc(d.store)).join(', ')}${soon.length > 3 ? '…' : ''}</div></div>`;
  const lb = S.settings.lastBackup;
  if (S.docs.length >= 3 && (!lb || Date.now() - lb > 30 * 864e5)) banners += `<div class="banner info"><div><b>Back up your documents</b>${lb ? 'Last backup was over 30 days ago.' : 'You have no backup yet.'} <button class="link" id="bkNow">Back up now</button></div></div>`;

  if (S.folder !== 'all' && S.folder !== 'none' && !folderById(S.folder)) S.folder = 'all';
  const curFolder = folderById(S.folder);
  const inF = S.docs.filter(d => inFolder(d, S.folder));
  const filtered = sortDocs(S.filter === 'all' ? inF : inF.filter(d => d.type === S.filter));
  v.innerHTML = `${banners}
    ${folderStripHTML()}
    <div class="chips">${[{ id: 'all', label: 'All types' }, ...TYPES].map(t => `<button class="chip ${S.filter === t.id ? 'on' : ''}" data-f="${t.id}">${t.label}${t.id === 'all' ? ` (${inF.length})` : ''}</button>`).join('')}</div>
    ${S.docs.length === 0 ? `<div class="empty">${ICON.doc}<h3>No documents yet</h3><p>Tap the camera button to scan your first receipt or warranty.</p></div>`
      : filtered.length === 0 ? `<div class="empty">${S.folder !== 'all' && !inF.length ? `${ICON.folder}<h3>${curFolder ? 'This folder is empty' : 'Every document is in a folder'}</h3><p>${curFolder ? 'Scan a document while this folder is open, or open a document and tap “Move to folder”.' : ''}</p>${curFolder ? '<button class="link" id="folderMenuBtn">Edit folder</button>' : ''}` : `<p>No ${esc(typeLabel(S.filter).toLowerCase())} documents here.</p>`}</div>`
        : `<div class="listhead"><span>${curFolder ? `<span class="fdot" style="background:${esc(curFolder.color)}"></span><b style="color:var(--text)">${esc(curFolder.name)}</b> · ` : ''}${filtered.length} document${filtered.length === 1 ? '' : 's'}</span>${curFolder ? '<button class="link" id="folderMenuBtn">Edit folder</button>' : `<span>${SORTS[S.settings.sort]}</span>`}</div>${filtered.map(cardHTML).join('')}`}`;
  $$('[data-f]', v).forEach(b => b.onclick = () => { S.filter = b.dataset.f; renderDocuments(); });
  $$('[data-fo]', v).forEach(b => b.onclick = () => { S.folder = b.dataset.fo; renderDocuments(); });
  $('#newFolder').onclick = async () => { const f = await folderDialog(); if (f) { S.folder = f.id; renderDocuments(); } };
  $('#folderMenuBtn') && ($('#folderMenuBtn').onclick = () => folderMenu(curFolder));
  $('#bkNow') && ($('#bkNow').onclick = exportBackup);
  bindCards(v);
}

/* ---------------- Search ---------------- */
function renderSearch() {
  setTop('Search');
  const q = S.search; const v = $('#view');
  v.innerHTML = `<div class="searchbar">${ICON.search}<input class="input" id="sq" type="search" placeholder="Store, type, tag, note, amount…" value="${esc(q.q)}" autocomplete="off"></div>
    <div class="chips">${[{ id: 'all', label: 'All types' }, ...TYPES].map(t => `<button class="chip ${q.type === t.id ? 'on' : ''}" data-t="${t.id}">${t.label}</button>`).join('')}</div>
    ${S.folders.length ? `<div class="chips">${[{ id: 'all', name: 'All folders' }, ...sortedFolders(), { id: 'none', name: 'No folder' }].map(f => `<button class="chip ${q.folder === f.id ? 'on' : ''}" data-sf="${esc(f.id)}">${f.color ? `<span class="fdot" style="background:${esc(f.color)}"></span>` : ''}${esc(f.name)}</button>`).join('')}</div>` : ''}
    <div class="chips">${[['all', 'Any status'], ['active', 'Active'], ['soon', 'Expiring ≤30 days'], ['expired', 'Expired']].map(([k, l]) => `<button class="chip ${q.status === k ? 'on' : ''}" data-s="${k}">${l}</button>`).join('')}</div>
    <div class="row" style="margin-bottom:6px">
      <label class="field"><span>Purchased from</span><input class="input" type="date" id="sfrom" value="${q.from}"></label>
      <label class="field"><span>to</span><input class="input" type="date" id="sto" value="${q.to}"></label>
    </div>
    <div id="results"></div>`;
  const sq = $('#sq');
  sq.oninput = () => { q.q = sq.value; renderResults(); };
  $$('[data-t]', v).forEach(b => b.onclick = () => { q.type = b.dataset.t; renderSearch(); });
  $$('[data-s]', v).forEach(b => b.onclick = () => { q.status = b.dataset.s; renderSearch(); });
  $$('[data-sf]', v).forEach(b => b.onclick = () => { q.folder = b.dataset.sf; renderSearch(); });
  $('#sfrom').onchange = e => { q.from = e.target.value; renderResults(); };
  $('#sto').onchange = e => { q.to = e.target.value; renderResults(); };
  renderResults();
}
function renderResults() {
  const q = S.search; const terms = q.q.toLowerCase().split(/\s+/).filter(Boolean);
  const res = S.docs.filter(d => {
    if (q.type !== 'all' && d.type !== q.type) return false;
    if (q.status !== 'all' && docStatus(d).cls !== q.status) return false;
    if (q.folder && q.folder !== 'all' && !inFolder(d, q.folder)) return false;
    if (q.from && d.purchaseDate < q.from) return false;
    if (q.to && d.purchaseDate > q.to) return false;
    if (!terms.length) return true;
    const hay = [d.store, typeLabel(d.type), folderById(d.folderId)?.name, (d.tags || []).join(' '), d.notes, d.amount, fmtDate(d.purchaseDate), fmtDate(d.expiryDate), d.ocrText, d.invoiceNo].join(' ').toLowerCase();
    return terms.every(t => hay.includes(t));
  });
  const any = terms.length || q.folder !== 'all' || q.type !== 'all' || q.status !== 'all' || q.from || q.to;
  const r = $('#results');
  r.innerHTML = !S.docs.length ? `<div class="empty"><p>Nothing to search yet.</p></div>`
    : !res.length ? `<div class="empty"><p>No matches.</p></div>`
      : `<div class="listhead"><span>${any ? res.length + ' result' + (res.length === 1 ? '' : 's') : 'All documents'}</span></div>${sortDocs(res).map(cardHTML).join('')}`;
  bindCards(r);
}

/* ---------------- Settings ---------------- */
async function renderSettings() {
  setTop('Settings');
  const st = S.settings; const v = $('#view');
  let usage = '';
  try { const e = await navigator.storage.estimate(); usage = `${(e.usage / 1048576).toFixed(1)} MB used`; } catch { }
  let persisted = false; try { persisted = await navigator.storage.persisted(); } catch { }
  const prov = (color, ab, name, sub, right) => `<div class="item"><div class="prov"><span class="pi" style="background:${color}">${ab}</span><div>${name}<small>${sub}</small></div></div>${right}</div>`;
  v.innerHTML = `
    <div class="gtitle">Account</div>
    <div class="group">
      <div class="item"><span>Email</span><span class="v">${esc(S.account.email)}</span></div>
      <div class="item"><span>Two-factor authentication</span><span class="v" style="color:var(--ok);font-weight:600">On</span></div>
      <button class="item" id="reset2fa"><span>Move 2FA to a new authenticator</span><span class="v">›</span></button>
      <button class="item" id="recBtn"><span>Recovery codes</span><span class="v">›</span></button>
      <button class="item" id="chpw"><span>Change password</span><span class="v">›</span></button>
      <button class="item" id="logout"><span>Sign out</span><span class="v">›</span></button>
    </div>

    <div class="gtitle">Storage</div>
    <div class="group">
      ${prov('#4f46e5', 'RV', 'On this device', `Encrypted · ${S.docs.length} documents${usage ? ' · ' + usage : ''}`, '<span class="tick-on">Active ✓</span>')}
      ${prov('#3d9bf3', 'iC', 'iCloud Drive', 'Via backup → Save to Files', '<span class="v">Backup</span>')}
      ${prov('#1fa463', 'G', 'Google Drive', 'Via backup → Save to Files / Drive app', '<span class="v">Backup</span>')}
      ${prov('#0364b8', 'O', 'OneDrive', 'Via backup → Save to Files / OneDrive app', '<span class="v">Backup</span>')}
      ${prov('#0061fe', 'D', 'Dropbox', 'Via backup → Save to Files / Dropbox app', '<span class="v">Backup</span>')}
    </div>
    <p class="gnote">Documents live encrypted on this device${persisted ? ' (persistent storage granted)' : ''}. Export a backup and save it to any cloud from the share sheet.</p>

    <div class="gtitle">Backup</div>
    <div class="group">
      <button class="item" id="bkExport"><span>Export encrypted backup</span><span class="v">${st.lastBackup ? 'Last: ' + fmtDate(isoDate(new Date(st.lastBackup))) : 'Never'}</span></button>
      <button class="item" id="bkImport"><span>Import backup</span><span class="v">›</span></button>
    </div>

    <div class="gtitle">Scanning</div>
    <div class="group">
      <div class="item"><span>Open camera on launch</span><label class="switch"><input type="checkbox" id="sCam" ${st.cameraOnLaunch ? 'checked' : ''}><span></span></label></div>
      <div class="item"><span>Auto-fill with OCR</span><label class="switch"><input type="checkbox" id="sOcr" ${st.ocr ? 'checked' : ''}><span></span></label></div>
      <div class="item"><span>OCR languages</span><select id="sLang">
        ${[['eng+srp_latn+srp', 'English + Serbian (Lat + Cyr)'], ['eng+srp_latn', 'English + Serbian Latin'], ['eng', 'English only']].map(([k, l]) => `<option value="${k}" ${st.ocrLang === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="item"><span>Default warranty period</span><select id="sYears">
        ${[1, 2, 3, 5].map(y => `<option value="${y}" ${+st.warrantyYears === y ? 'selected' : ''}>${y} year${y > 1 ? 's' : ''}</option>`).join('')}</select></div>
      <div class="item"><span>Default currency</span><select id="sCur">
        ${['RSD', 'EUR', 'USD', 'CHF', 'BAM', 'HUF'].map(c => `<option ${st.currency === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div>
    </div>
    <p class="gnote">OCR runs on your phone; the language model (a few MB) is downloaded once on first use.</p>

    <div class="gtitle">About</div>
    <div class="group">
      <div class="item"><span>Version</span><span class="v">${APP_VERSION}</span></div>
      <div class="item"><span>Installed as app</span><span class="v">${isStandalone() ? 'Yes' : 'No — Share → Add to Home Screen'}</span></div>
    </div>

    <div class="gtitle">Danger zone</div>
    <div class="group"><button class="item danger" id="wipe">Erase all data on this device</button></div>`;

  const bindToggle = (id, k) => $(id).onchange = async e => { st[k] = e.target.checked; await saveSettings(); };
  bindToggle('#sCam', 'cameraOnLaunch'); bindToggle('#sOcr', 'ocr');
  $('#sLang').onchange = async e => { st.ocrLang = e.target.value; await saveSettings(); };
  $('#sYears').onchange = async e => { st.warrantyYears = +e.target.value; await saveSettings(); };
  $('#sCur').onchange = async e => { st.currency = e.target.value; await saveSettings(); };
  $('#bkExport').onclick = exportBackup;
  $('#bkImport').onclick = () => pickBackup('merge');
  $('#logout').onclick = async () => { if (await confirmDlg('Sign out?', 'You will need your password and an authenticator code to sign in again.', 'Sign out')) { await rememberKey(false); location.reload(); } };
  $('#wipe').onclick = wipeEverything;
  $('#reset2fa').onclick = reset2FA;
  $('#recBtn').onclick = showRecoveryCodes;
  $('#chpw').onclick = changePassword;
}

async function reset2FA() {
  // Reuse an unfinished change, for the same reason as in registration.
  const pend = await idbGet('meta', 'pendingReset'); let t = null;
  if (pend) try { t = await decJSON(S.key, pend); } catch { }
  if (!t) { t = newTotp(); await idbPut('meta', await encJSON(S.key, t), 'pendingReset'); }
  const { secret } = t;
  const p = $('#sub');
  p.innerHTML = `<div class="pbar"><button class="l" id="subBack">Cancel</button><h2>Two-factor</h2><span></span></div><div class="pbody">${totpSetupHTML(S.account.email, t, 'New authenticator', false)}
    <p class="small muted">Your old authenticator entry stops working once you verify the new one.</p></div>`;
  p.hidden = false; p.scrollTop = 0;
  bindCopySecret(secret);
  $('#subBack').onclick = () => { p.hidden = true; p.innerHTML = ''; };
  $('#totpForm').onsubmit = async e => {
    e.preventDefault();
    if (!(await verifyTotp(secret, e.target.code.value))) { $('#totpErr').textContent = 'Code is not valid.'; return; }
    await saveTotp(S.key, t); await idbDel('meta', 'pendingReset');
    await showRecoveryCodes(); toast('Two-factor moved. Save the new recovery codes.', 4000);
  };
}

async function changePassword() {
  const f = await promptDlg('Change password', 'All documents will be re-encrypted with the new password.', [
    { name: 'old', label: 'Current password', type: 'password' },
    { name: 'pw', label: 'New password (min. 8)', type: 'password' },
    { name: 'pw2', label: 'Confirm new password', type: 'password' }]);
  if (!f) return;
  if (f.pw.length < 8) return toast('New password must be at least 8 characters');
  if (f.pw !== f.pw2) return toast('New passwords do not match');
  toast('Re-encrypting… keep the app open', 60000);
  try {
    const oldKey = await deriveKey(f.old, S.account.salt);
    try { await decJSON(oldKey, S.account.verifier); } catch { toast('Current password is wrong'); return; }
    const salt = crypto.getRandomValues(new Uint8Array(16)); const nk = await deriveKey(f.pw, salt);
    const totpSec = await decJSON(oldKey, S.account.totp);
    const docs = []; for (const r of await idbAll('docs')) docs.push({ id: r.id, ...(await encJSON(nk, await decJSON(oldKey, r))) });
    const imgs = []; for (const r of await idbAll('images')) imgs.push({ id: r.id, type: r.type, ...(await encBytes(nk, await decBytes(oldKey, r))) });
    await idbPutMany('docs', docs); await idbPutMany('images', imgs);
    const fr = await idbGet('meta', 'folders'); if (fr) await idbPut('meta', await encJSON(nk, await decJSON(oldKey, fr)), 'folders');
    S.account = { ...S.account, salt, verifier: await encJSON(nk, { ok: true, email: S.account.email }), totp: await encJSON(nk, totpSec) };
    await idbPut('meta', S.account, 'account');
    const remembered = !!(await idbGet('meta', 'sessionKey').catch(() => null));
    S.key = nk; await rememberKey(remembered);
    toast('Password changed');
  } catch (x) { toast('Failed: ' + x.message); }
}

/* ---------------- Backup ---------------- */
async function exportBackup() {
  toast('Preparing backup…', 20000);
  try {
    const a = S.account;
    const data = {
      format: 'receiptvault-backup', version: 1, app: APP_VERSION, createdAt: new Date().toISOString(),
      account: { email: a.email, salt: u8ToB64(a.salt), createdAt: a.createdAt, tag: a.tag, verifier: packEnc(a.verifier), totp: packEnc(a.totp) },
      docs: (await idbAll('docs')).map(r => ({ id: r.id, ...packEnc(r) })),
      images: (await idbAll('images')).map(r => ({ id: r.id, type: r.type, ...packEnc(r) })),
    };
    const fr = await idbGet('meta', 'folders'); if (fr) data.folders = packEnc(fr);
    const name = `ReceiptVault-backup-${todayISO()}.json`;
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    let shared = false;
    for (const type of ['application/json', 'text/plain']) {
      const file = new File([blob], name, { type });
      if (navigator.canShare?.({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'ReceiptVault backup' }); shared = true; }
        catch (e) { if (e.name === 'AbortError') { toast('Backup cancelled'); return; } }
        break;
      }
    }
    if (!shared) { const u = URL.createObjectURL(blob); const l = document.createElement('a'); l.href = u; l.download = name; document.body.appendChild(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000); }
    S.settings.lastBackup = Date.now(); await saveSettings();
    toast(`Backup ready: ${data.docs.length} documents, ${data.images.length} photos`);
    if (S.tab !== 'search') render();
  } catch (x) { toast('Backup failed: ' + x.message); }
}

function pickBackup(mode) {
  const inp = $('#backupPick'); inp.value = '';
  inp.onchange = async () => {
    const file = inp.files[0]; if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data.format !== 'receiptvault-backup') throw new Error('Not a ReceiptVault backup file');
      if (mode === 'fresh') await restoreFresh(data); else await importMerge(data);
    } catch (x) { toast('Import failed: ' + x.message, 4000); }
  };
  inp.click();
}
const unpackAccount = a => ({ email: a.email, salt: b64ToU8(a.salt), createdAt: a.createdAt, tag: a.tag, verifier: unpackEnc(a.verifier), totp: unpackEnc(a.totp) });

async function restoreFresh(data) {
  if (!(await confirmDlg('Restore backup?', `Account ${data.account.email} with ${data.docs.length} documents will be restored. You'll sign in with that account's password and authenticator.`, 'Restore'))) return;
  await idbPutMany('docs', data.docs.map(d => ({ id: d.id, ...unpackEnc(d) })));
  await idbPutMany('images', data.images.map(d => ({ id: d.id, type: d.type, ...unpackEnc(d) })));
  if (data.folders) await idbPut('meta', unpackEnc(data.folders), 'folders');
  S.account = unpackAccount(data.account);
  await idbPut('meta', S.account, 'account'); await idbDel('meta', 'pendingReg'); S.pendingReg = null;
  toast('Backup restored — sign in');
  showLogin();
}

async function importMerge(data) {
  const acc = unpackAccount(data.account);
  let srcKey;
  if (sameBytes(acc.salt, S.account.salt)) srcKey = S.key;
  else {
    const f = await promptDlg('Backup password', `This backup belongs to ${acc.email}. Enter the password that was used when it was made.`, [{ name: 'pw', label: 'Password', type: 'password' }]);
    if (!f) return;
    srcKey = await deriveKey(f.pw, acc.salt);
    try { await decJSON(srcKey, acc.verifier); } catch { throw new Error('Wrong backup password'); }
  }
  toast('Importing…', 60000);
  const reenc = srcKey !== S.key;
  const imgs = []; for (const d of data.images) { const r = { id: d.id, type: d.type, ...unpackEnc(d) }; imgs.push(reenc ? { id: r.id, type: r.type, ...(await encBytes(S.key, await decBytes(srcKey, r))) } : r); }
  const docs = []; for (const d of data.docs) { const r = { id: d.id, ...unpackEnc(d) }; docs.push(reenc ? { id: r.id, ...(await encJSON(S.key, await decJSON(srcKey, r))) } : r); }
  await idbPutMany('images', imgs); await idbPutMany('docs', docs);
  if (data.folders) {
    try { for (const f of await decJSON(srcKey, unpackEnc(data.folders))) if (!S.folders.some(x => x.id === f.id)) S.folders.push(f); await saveFolders(); }
    catch (e) { console.warn('folders import', e); }
  }
  await loadDocs(); render();
  toast(`Imported ${docs.length} documents`);
}

/* =================================================================
 * CAMERA (default view): photo, QR scan, library, cancel, manual
 * ================================================================= */
async function openCamera(target = 'new') {
  S.camTarget = target;
  const cam = $('#camera'); cam.hidden = false; $('#camMsg').textContent = '';
  setCamMode('photo');
  if (!navigator.mediaDevices?.getUserMedia) { $('#camMsg').textContent = 'Camera is not available here. Use the photo library or Manual.'; return; }
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } } });
    if (cam.hidden) { stopStream(); return; } // closed while waiting for permission
    const v = $('#video'); v.srcObject = S.stream; await v.play().catch(() => { });
    if (S.camMode === 'qr') startQR();
  } catch (e) {
    $('#camMsg').textContent = e.name === 'NotAllowedError' ? 'Camera access was denied. Allow it in Settings → Safari → Camera, or use the photo library.' : 'Camera unavailable. Use the photo library or Manual.';
  }
}
function stopStream() { S.stream?.getTracks().forEach(t => t.stop()); S.stream = null; $('#video').srcObject = null; }
function closeCamera() { stopQR(); stopStream(); $('#camera').hidden = true; }
function setCamMode(mode) {
  S.camMode = mode;
  $$('#camModes button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  $('#camera').classList.toggle('qr', mode === 'qr'); $('#qrFrame').hidden = mode !== 'qr';
  if (mode === 'qr') startQR(); else stopQR();
}
function startQR() {
  stopQR(); const v = $('#video'); const c = $('#qrCanvas'); const ctx = c.getContext('2d', { willReadFrequently: true });
  S.qrTimer = setInterval(() => {
    if (!v.videoWidth) return;
    const w = Math.min(960, v.videoWidth), h = Math.round(v.videoHeight * w / v.videoWidth);
    c.width = w; c.height = h; ctx.drawImage(v, 0, 0, w, h);
    const r = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
    if (r?.data) { stopQR(); navigator.vibrate?.(60); onCaptureFrame(r.data); }
  }, 280);
}
function stopQR() { clearInterval(S.qrTimer); S.qrTimer = null; }
function grabFrame() {
  const v = $('#video'); if (!v.videoWidth) return null;
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0); return c;
}
async function onCaptureFrame(qrText = null) {
  const c = grabFrame(); if (!c) { toast('Camera not ready yet'); return; }
  const blob = await canvasBlob(c, 0.9);
  await handleCaptured([blob], qrText);
}
async function handleCaptured(blobs, qrText = null) {
  const target = S.camTarget; closeCamera();
  const imgs = [];
  for (const b of blobs) { try { imgs.push(await normalizeImage(b)); } catch { toast('Could not read one of the images'); } }
  if (!qrText && imgs[0]) qrText = decodeQRFromCanvas(imgs[0].canvas);
  if (target === 'add' && S.draft) {
    S.draft.newImages.push(...imgs); if (qrText && !S.draft.qr) applyQR(S.draft, qrText);
    renderEditor(); return;
  }
  startDraft(imgs, qrText);
}

/* =================================================================
 * EDITOR (new / edit) — target: save in under 10 seconds
 * ================================================================= */
function startDraft(imgs = [], qrText = null, existing = null) {
  const t = todayISO(); const yrs = +S.settings.warrantyYears || 2;
  S.draft = existing ? {
    ...JSON.parse(JSON.stringify(existing)), isNew: false, newImages: [], existingImageIds: [...(existing.imageIds || [])],
    removedIds: [], dirty: new Set(['type', 'store', 'purchaseDate', 'expiryDate', 'expiryDateManual', 'amount']),
  } : {
    id: uid(), isNew: true, type: 'receipt', store: '', purchaseDate: t, expiryDate: addYears(t, yrs), amount: '', currency: S.settings.currency,
    folderId: folderById(S.folder) ? S.folder : '', tags: [], notes: '', qr: null, invoiceNo: '', ocrText: '', newImages: imgs, existingImageIds: [], removedIds: [], dirty: new Set(),
  };
  if (qrText) applyQR(S.draft, qrText);
  renderEditor();
  if (S.draft.isNew && imgs[0] && S.settings.ocr) runOCR(S.draft);
}
function applyQR(d, text) {
  d.qr = text; const f = parseFiscalQR(text);
  if (f) {
    if (f.date && !d.dirty.has('purchaseDate')) { d.purchaseDate = f.date; if (!d.dirty.has('expiryDate')) d.expiryDate = addYears(f.date, +S.settings.warrantyYears || 2); }
    if (f.amount && !d.dirty.has('amount')) { d.amount = f.amount; d.currency = 'RSD'; }
    d.invoiceNo = f.invoiceNo; d.fiscal = true;
  }
}
function setOcr(html) { const el = $('#ocrStatus'); if (el) el.innerHTML = html; }
async function runOCR(draft) {
  const img = draft.newImages[0]; if (!img) return;
  draft.ocrState = 'run'; setOcr('<span class="spin"></span> Reading receipt…');
  ocrProgressCb = m => {
    if (S.draft !== draft) return;
    if (m.status === 'recognizing text') setOcr(`<span class="spin"></span> Reading receipt… ${Math.round(m.progress * 100)}%`);
    else if (/loading|initializ/.test(m.status)) setOcr(`<span class="spin"></span> Preparing OCR (first time downloads language data)…`);
  };
  try {
    const w = await getTess();
    const ocrCanvas = drawScaled(img.canvas, img.canvas.width, img.canvas.height, 1500);
    const { data } = await w.recognize(ocrCanvas);
    if (S.draft !== draft) return;
    draft.ocrText = (data.text || '').slice(0, 4000);
    const p = parseReceiptText(draft.ocrText); const filled = [];
    if (p.store && !draft.dirty.has('store') && !draft.store) { draft.store = p.store; filled.push('store'); }
    if (p.date && !draft.dirty.has('purchaseDate') && !draft.fiscal) {
      draft.purchaseDate = p.date; filled.push('date');
      if (!draft.dirty.has('expiryDate')) draft.expiryDate = addYears(p.date, +S.settings.warrantyYears || 2);
    }
    if (p.amount && !draft.dirty.has('amount') && !draft.amount) { draft.amount = p.amount; filled.push('amount'); }
    draft.ocrState = 'done';
    syncEditorFields();
    setOcr(filled.length ? `✓ Auto-filled ${filled.join(', ')} — please check` : 'Could not read details — fill them in manually');
  } catch (e) {
    console.warn(e); draft.ocrState = 'fail';
    if (S.draft === draft) setOcr(navigator.onLine ? 'OCR unavailable — fill in manually' : 'OCR needs internet the first time — fill in manually');
  } finally { ocrProgressCb = null; }
}
function syncEditorFields() {
  const d = S.draft; if (!d || $('#editor').hidden) return;
  const set = (n, v) => { const el = $(`#editor [name=${n}]`); if (el && document.activeElement !== el) el.value = v ?? ''; };
  set('store', d.store); set('purchaseDate', d.purchaseDate); set('expiryDate', d.expiryDate); set('amount', d.amount); set('currency', d.currency);
}

function renderEditor() {
  const d = S.draft; const ed = $('#editor');
  const yrs = [['+1y', 12], ['+2y', 24], ['+3y', 36], ['+5y', 60], ['+6m', 6]];
  const curList = [...new Set(['RSD', 'EUR', 'USD', 'CHF', 'BAM', 'HUF', d.currency])];
  ed.innerHTML = `<div class="pbar"><button class="l" id="edCancel">Cancel</button><h2>${d.isNew ? 'New document' : 'Edit document'}</h2><button class="r" id="edSave">Save</button></div>
  <div class="pbody">
    <div class="strip" id="edStrip"></div>
    <div class="ocr" id="ocrStatus">${d.ocrState === 'run' ? '<span class="spin"></span> Reading receipt…' : ''}</div>
    ${d.qr ? `<div class="qrinfo"><b>${d.fiscal ? 'Fiscal receipt QR' : 'QR code'}:</b> ${d.fiscal ? `${esc(d.invoiceNo || '')} — date${d.amount ? ' and amount' : ''} filled from QR` : esc(d.qr.slice(0, 160))}</div>` : ''}
    <div class="field"><span>Document type <b>*</b></span><div class="seg2" id="edType">${TYPES.map(t => `<button type="button" data-type="${t.id}" class="${d.type === t.id ? 'on' : ''}">${t.label}</button>`).join('')}</div></div>
    <label class="field"><span>Folder</span><select class="input" name="folderId" id="edFolder">${folderOptionsHTML(d.folderId)}</select></label>
    <label class="field"><span>Store name <b>*</b></span><input class="input" name="store" value="${esc(d.store)}" placeholder="e.g. Gigatron, IKEA, Tehnomanija" autocomplete="off" enterkeyhint="next"></label>
    <div class="row">
      <label class="field"><span>Purchase date <b>*</b></span><input class="input" type="date" name="purchaseDate" value="${d.purchaseDate}" max="${todayISO()}"></label>
      <label class="field"><span>Expiry date <b>*</b></span><input class="input" type="date" name="expiryDate" value="${d.expiryDate}"></label>
    </div>
    <div class="quick" style="margin:-6px 0 14px">${yrs.map(([l, m]) => `<button type="button" data-add="${m}">${l} warranty</button>`).join('')}</div>
    <div class="row">
      <label class="field" style="flex:2"><span>Amount</span><input class="input" name="amount" inputmode="decimal" value="${esc(d.amount)}" placeholder="0"></label>
      <label class="field"><span>Currency</span><select class="input" name="currency">${curList.map(c => `<option ${d.currency === c ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
    </div>
    <div class="field"><span>Tags</span><div class="tags" id="edTags"></div></div>
    <label class="field"><span>Notes</span><textarea class="input" name="notes" placeholder="Serial number, model, where the box is…">${esc(d.notes)}</textarea></label>
    <div class="err-text" id="edErr"></div>
    <button class="btn primary" id="edSave2">Save document</button>
  </div>`;
  ed.hidden = false;
  renderEditorImages(); renderTags();

  $$('#edType button').forEach(b => b.onclick = () => { d.type = b.dataset.type; d.dirty.add('type'); $$('#edType button').forEach(x => x.classList.toggle('on', x === b)); });
  $$('#editor [name]').forEach(el => {
    const h = () => { d[el.name] = el.value; d.dirty.add(el.name); el.classList.remove('err'); };
    el.oninput = h; el.onchange = h;
  });
  let prevFolder = d.folderId || '';
  $('#edFolder').addEventListener('change', async e => {
    const sel = e.target;
    if (sel.value === '__new') { const f = await folderDialog(); d.folderId = f ? f.id : prevFolder; sel.innerHTML = folderOptionsHTML(d.folderId); sel.value = d.folderId || ''; }
    else d.folderId = sel.value;
    prevFolder = d.folderId || '';
  });
  $('#editor [name=purchaseDate]').addEventListener('change', e => {
    if (!d.dirty.has('expiryDateManual') && e.target.value) { d.expiryDate = addYears(e.target.value, +S.settings.warrantyYears || 2); $('#editor [name=expiryDate]').value = d.expiryDate; }
  });
  $('#editor [name=expiryDate]').addEventListener('change', () => d.dirty.add('expiryDateManual'));
  $$('[data-add]', ed).forEach(b => b.onclick = () => {
    if (!d.purchaseDate) return toast('Set the purchase date first');
    d.expiryDate = addMonths(d.purchaseDate, +b.dataset.add); d.dirty.add('expiryDate'); d.dirty.add('expiryDateManual');
    $('#editor [name=expiryDate]').value = d.expiryDate;
  });
  $('#edCancel').onclick = async () => {
    if (d.isNew && (d.store || d.newImages.length) && !(await confirmDlg('Discard document?', 'The photo and details will not be saved.', 'Discard', true))) return;
    closeEditor();
  };
  $('#edSave').onclick = $('#edSave2').onclick = saveDraft;
  if (d.isNew && !d.newImages.length) setTimeout(() => $('#editor [name=store]')?.focus(), 300);
}
function renderEditorImages() {
  const d = S.draft; const strip = $('#edStrip'); if (!strip) return;
  strip.innerHTML = d.existingImageIds.map(id => `<div class="ph" data-eid="${esc(id)}"><button data-rm-e="${esc(id)}">×</button></div>`).join('')
    + d.newImages.map((im, i) => `<div class="ph" style="background-image:url('${im.url}')"><button data-rm-n="${i}">×</button></div>`).join('')
    + `<button class="add" id="edAddPhoto">${ICON.plus}Add photo</button>`;
  d.existingImageIds.forEach(async id => { const u = await getImageURL(id); const el = $(`[data-eid="${CSS.escape(id)}"]`, strip); if (u && el) el.style.backgroundImage = `url('${u}')`; });
  $$('[data-rm-e]', strip).forEach(b => b.onclick = () => { const id = b.dataset.rmE; d.existingImageIds = d.existingImageIds.filter(x => x !== id); d.removedIds.push(id); renderEditorImages(); });
  $$('[data-rm-n]', strip).forEach(b => b.onclick = () => { d.newImages.splice(+b.dataset.rmN, 1); renderEditorImages(); });
  $('#edAddPhoto').onclick = () => sheet(`<h3>Add photo</h3><button class="opt" data-a="cam">Take photo</button><button class="opt" data-a="lib">Choose from library</button><button class="btn ghost" data-a="x" style="margin-top:12px">Cancel</button>`,
    (a, close) => { close(); if (a === 'cam') openCamera('add'); if (a === 'lib') { S.camTarget = 'add'; $('#filePick').click(); } });
}
function renderTags() {
  const d = S.draft; const box = $('#edTags');
  box.innerHTML = d.tags.map((t, i) => `<span class="tag">${esc(t)}<button data-rt="${i}" aria-label="Remove">×</button></span>`).join('') + `<input id="tagIn" placeholder="${d.tags.length ? '' : 'Add tag, press Enter'}" enterkeyhint="done">`;
  $$('[data-rt]', box).forEach(b => b.onclick = () => { d.tags.splice(+b.dataset.rt, 1); renderTags(); });
  const inp = $('#tagIn');
  const commit = () => { const v = inp.value.replace(/,/g, '').trim(); if (v && !d.tags.includes(v)) d.tags.push(v); inp.value = ''; renderTags(); $('#tagIn').focus(); };
  inp.onkeydown = e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); commit(); } else if (e.key === 'Backspace' && !inp.value && d.tags.length) { d.tags.pop(); renderTags(); $('#tagIn').focus(); } };
  inp.onblur = () => { if (inp.value.trim()) { const v = inp.value.replace(/,/g, '').trim(); if (!d.tags.includes(v)) d.tags.push(v); renderTags(); } };
}
function closeEditor() {
  const d = S.draft; d?.newImages.forEach(i => URL.revokeObjectURL(i.url));
  S.draft = null; $('#editor').hidden = true; $('#editor').innerHTML = '';
}
async function saveDraft() {
  const d = S.draft; const err = $('#edErr'); const tagIn = $('#tagIn');
  if (tagIn?.value.trim()) { const v = tagIn.value.trim(); if (!d.tags.includes(v)) d.tags.push(v); }
  const miss = [];
  d.store = (d.store || '').trim();
  if (!d.store) miss.push('store');
  if (!d.purchaseDate) miss.push('purchaseDate');
  if (!d.expiryDate) miss.push('expiryDate');
  miss.forEach(n => $(`#editor [name=${n}]`)?.classList.add('err'));
  if (miss.length) { err.textContent = 'Please fill in the required fields.'; $(`#editor [name=${miss[0]}]`)?.focus(); return; }
  if (d.expiryDate < d.purchaseDate) { err.textContent = 'Expiry date cannot be before the purchase date.'; $('#editor [name=expiryDate]').classList.add('err'); return; }
  const amountNorm = String(d.amount || '').trim() ? normAmount(String(d.amount)) : '';
  if (String(d.amount || '').trim() && !amountNorm) { err.textContent = 'Amount must be a number, e.g. 24.990,00'; $('#editor [name=amount]').classList.add('err'); return; }
  const b1 = $('#edSave2'); busy(b1, true, 'Saving…'); $('#edSave').disabled = true;
  try {
    const newIds = []; for (const im of d.newImages) newIds.push(await putImage(im.blob));
    const imageIds = [...d.existingImageIds, ...newIds];
    const old = S.docs.find(x => x.id === d.id);
    let thumb = old?.thumb || null;
    if (!imageIds.length) thumb = null;
    else if (!old || old.imageIds?.[0] !== imageIds[0]) {
      if (d.existingImageIds[0] === imageIds[0]) { const bl = await getImageBlob(imageIds[0]); const { img, url } = await blobToImage(bl); thumb = makeThumb(drawScaled(img, img.naturalWidth, img.naturalHeight, 600)); URL.revokeObjectURL(url); }
      else thumb = makeThumb(d.newImages[0].canvas);
    }
    const doc = {
      id: d.id, type: d.type, store: d.store, purchaseDate: d.purchaseDate, expiryDate: d.expiryDate,
      amount: amountNorm, currency: d.currency,
      folderId: folderById(d.folderId) ? d.folderId : null,
      tags: d.tags, notes: (d.notes || '').trim(), qr: d.qr || null, fiscal: !!d.fiscal, invoiceNo: d.invoiceNo || '', ocrText: d.ocrText || '',
      imageIds, thumb, createdAt: old?.createdAt || Date.now(), updatedAt: Date.now(),
    };
    await putDoc(doc);
    for (const id of d.removedIds) { await idbDel('images', id); imgCache.delete(id); }
    const wasNew = d.isNew;
    closeEditor();
    await showSuccess(wasNew ? 'Saved' : 'Updated');
    if (!wasNew && !$('#detail').hidden) openDetail(doc.id);
    if (wasNew && S.tab !== 'documents') switchTab('documents'); else render();
  } catch (x) {
    busy(b1, false); $('#edSave').disabled = false; err.textContent = 'Save failed: ' + x.message;
  }
}

/* =================================================================
 * DETAIL
 * ================================================================= */
function openDetail(id) {
  const d = S.docs.find(x => x.id === id); if (!d) return;
  const st = docStatus(d); const p = $('#detail'); const amt = fmtAmount(d.amount, d.currency);
  const qrIsUrl = d.qr && /^https?:\/\//i.test(d.qr);
  p.innerHTML = `<div class="pbar"><button class="l" id="dtBack">‹ Back</button><h2>${esc(d.store)}</h2><button class="r" id="dtEdit">Edit</button></div>
  <div class="pbody">
    ${d.imageIds?.length ? `<div class="gallery">${d.imageIds.map(i => `<div class="gi loading" data-img="${esc(i)}"><span class="spin"></span></div>`).join('')}</div>` : ''}
    <div class="statusbar ${st.cls}">${st.cls === 'expired' ? 'Warranty expired' : st.cls === 'soon' ? 'Expiring soon' : 'Under warranty'}<small>${esc(st.long)} · until ${fmtDate(d.expiryDate)}</small></div>
    <dl class="kv">
      <div><dt>Type</dt><dd>${esc(typeLabel(d.type))}</dd></div>
      <div><dt>Folder</dt><dd>${folderById(d.folderId) ? `<span class="fdot" style="background:${esc(folderById(d.folderId).color)}"></span>${esc(folderById(d.folderId).name)}` : '<span class="muted">No folder</span>'}</dd></div>
      <div><dt>Store</dt><dd>${esc(d.store)}</dd></div>
      <div><dt>Purchase date</dt><dd>${fmtDate(d.purchaseDate)}</dd></div>
      <div><dt>Expiry date</dt><dd>${fmtDate(d.expiryDate)}</dd></div>
      ${amt ? `<div><dt>Amount</dt><dd>${esc(amt)}</dd></div>` : ''}
      ${d.invoiceNo ? `<div><dt>Fiscal no.</dt><dd style="font-size:13px">${esc(d.invoiceNo)}</dd></div>` : ''}
      ${d.tags?.length ? `<div><dt>Tags</dt><dd>${d.tags.map(t => `<span class="tag" style="padding-right:10px;margin:2px">${esc(t)}</span>`).join('')}</dd></div>` : ''}
      <div><dt>Added</dt><dd>${fmtDate(isoDate(new Date(d.createdAt)))}</dd></div>
    </dl>
    ${d.notes ? `<div class="gtitle" style="margin-top:0">Notes</div><div class="notes">${esc(d.notes)}</div>` : ''}
    ${d.qr ? `<div class="gtitle" style="margin-top:0">${d.fiscal ? 'Fiscal receipt' : 'QR code'}</div><div class="qrinfo">${qrIsUrl ? `<a class="link" href="${esc(d.qr)}" target="_blank" rel="noopener">${d.fiscal ? 'Verify receipt on suf.purs.gov.rs ↗' : esc(d.qr)}</a>` : esc(d.qr)}</div>` : ''}
    <div class="actions">
      ${d.imageIds?.length ? `<button class="btn ghost" id="dtShare">${ICON.share} Share photo${d.imageIds.length > 1 ? 's' : ''}</button>` : ''}
      <button class="btn ghost" id="dtMove">${ICON.folder} Move to folder</button>
      <button class="btn ghost" id="dtDelete" style="color:var(--bad)">Delete document</button>
    </div>
  </div>`;
  p.hidden = false; p.scrollTop = 0;
  $$('[data-img]', p).forEach(async el => {
    const u = await getImageURL(el.dataset.img);
    if (u) { el.classList.remove('loading'); el.innerHTML = ''; el.style.backgroundImage = `url('${u}')`; el.onclick = () => openViewer(u); }
    else el.innerHTML = '<span class="muted small">Missing</span>';
  });
  $('#dtBack').onclick = () => { p.hidden = true; p.innerHTML = ''; };
  $('#dtEdit').onclick = () => startDraft([], null, d);
  $('#dtMove').onclick = () => moveToFolder(d);
  $('#dtDelete').onclick = async () => {
    if (!(await confirmDlg('Delete document?', `“${d.store}” and its photos will be permanently deleted.`, 'Delete', true))) return;
    await deleteDoc(d); p.hidden = true; p.innerHTML = ''; render(); toast('Document deleted');
  };
  $('#dtShare') && ($('#dtShare').onclick = async () => {
    try {
      const files = []; for (const [i, id] of d.imageIds.entries()) { const b = await getImageBlob(id); files.push(new File([b], `${d.store.replace(/[^\w\- ]+/g, '')}-${i + 1}.jpg`, { type: 'image/jpeg' })); }
      if (navigator.canShare?.({ files })) await navigator.share({ files, title: d.store });
      else { const u = await getImageURL(d.imageIds[0]); const a = document.createElement('a'); a.href = u; a.download = files[0].name; a.click(); }
    } catch (e) { if (e.name !== 'AbortError') toast('Share failed'); }
  });
}
function openViewer(url) {
  const v = $('#viewer'); v.innerHTML = `<img src="${url}" alt=""><button class="close">Close</button>`; v.hidden = false;
  v.onclick = e => { if (e.target.tagName !== 'IMG' || e.target.closest('.close')) { v.hidden = true; v.innerHTML = ''; } };
  $('.close', v).onclick = () => { v.hidden = true; v.innerHTML = ''; };
}

/* =================================================================
 * Wiring & boot
 * ================================================================= */
function wire() {
  $$('#tabbar .tab').forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  $('#fab').onclick = () => openCamera('new');
  $('#camCancel').onclick = () => closeCamera();
  $('#camManual').onclick = () => { const t = S.camTarget; closeCamera(); if (t !== 'add') startDraft(); };
  $$('#camModes button').forEach(b => b.onclick = () => setCamMode(b.dataset.mode));
  $('#shutter').onclick = () => onCaptureFrame();
  $('#camLibrary').onclick = () => $('#filePick').click();
  const fp = $('#filePick');
  fp.onchange = async () => {
    const files = [...fp.files]; fp.value = ''; if (!files.length) return;
    if ($('#camera').hidden && S.camTarget !== 'add') S.camTarget = 'new';
    await handleCaptured(files);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !$('#camera').hidden) stopStream();
    else if (!document.hidden && !$('#camera').hidden && !S.stream) openCamera(S.camTarget);
  });
}

async function boot() {
  wire();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  
  if (!window.crypto?.subtle) { showAuth(`${brand('')}<div class="note warn">ReceiptVault needs a secure (https) connection. Open it via its https:// address.</div>`); return; }
  S.settings = { ...DEFAULT_SETTINGS, ...((await idbGet('meta', 'settings')) || {}) };
  S.account = await idbGet('meta', 'account');
  if (!S.account) {
    S.pendingReg = await loadPendingReg();
    return S.pendingReg ? showTotpSetup(true) : showRegister();
  }
  let k = null; try { k = await idbGet('meta', 'sessionKey'); } catch { }
  if (k) { try { await decJSON(k, S.account.verifier); S.key = k; return enterApp(false); } catch { await rememberKey(false); } }
  showLogin();
}

boot().catch(e => { console.error(e); document.body.insertAdjacentHTML('afterbegin', `<p style="padding:20px;color:#d93025">Startup error: ${esc(e.message)}</p>`); });

// exposed for automated testing / debugging
window.RV = { S, totp, b32dec, parseFiscalQR, parseReceiptText };

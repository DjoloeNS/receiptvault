/* ReceiptVault — web (PWA) edition
 * Local-first: every document and photo is encrypted with AES-GCM (key derived from your
 * password via PBKDF2) and stored in this browser's IndexedDB. Nothing is sent to a server.
 */
'use strict';

const APP_VERSION = 'web-1.5.0';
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
  scheduleSync();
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
  if (S.cloud?.files[doc.id]) { delete S.cloud.files[doc.id]; await saveCloud(); }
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
  s = (i > -1 && s.length - i - 1 >= 1 && s.length - i - 1 <= 2) ? s.slice(0, i).replace(/[.,]/g, '') + '.' + s.slice(i + 1) : s.replace(/[.,]/g, '');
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
  await loadCloud();
  await loadBudget();
  $('#shell').hidden = false;
  navigator.storage?.persist?.().catch(() => { });
  switchTab('documents');
  if (S.oauth) return finishConnect();
  if (S.settings.cameraOnLaunch) openCamera('new');
  scheduleSync(3000);
}

function switchTab(tab) {
  $('#fab').style.display = tab === 'settings' ? 'none' : '';
  S.tab = tab;
  $$('#tabbar .tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  window.scrollTo(0, 0);
  render();
}
function render() {
  if (S.tab === 'documents') renderDocuments();
  else if (S.tab === 'search') renderSearch();
  else if (S.tab === 'budget') renderBudget();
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
    </div>
    <p class="gnote">Documents live encrypted on this device${persisted ? ' (persistent storage granted)' : ''}.</p>

    <div class="gtitle">Save copies to the cloud</div>
    <div id="cloudBox">${cloudHTML()}</div>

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

  bindCloud();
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
  if (S.syncing) return toast('Saving to the cloud is in progress. Try again in a moment.', 4000);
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
    const bg = await idbGet('meta', 'budget'); if (bg) await idbPut('meta', await encJSON(nk, await decJSON(oldKey, bg)), 'budget');
    const cl = await idbGet('meta', 'cloud'); if (cl) await idbPut('meta', await encJSON(nk, await decJSON(oldKey, cl)), 'cloud');
    S.account = { ...S.account, salt, verifier: await encJSON(nk, { ok: true, email: S.account.email }), totp: await encJSON(nk, totpSec) };
    await idbPut('meta', S.account, 'account');
    const remembered = !!(await idbGet('meta', 'sessionKey').catch(() => null));
    S.key = nk; await rememberKey(remembered);
    toast('Password changed');
  } catch (x) { toast('Failed: ' + x.message); }
}

/* ---------------- Backup ---------------- */
async function buildBackup() {
  const a = S.account;
  const data = {
    format: 'receiptvault-backup', version: 1, app: APP_VERSION, createdAt: new Date().toISOString(),
    account: { email: a.email, salt: u8ToB64(a.salt), createdAt: a.createdAt, tag: a.tag, verifier: packEnc(a.verifier), totp: packEnc(a.totp) },
    docs: (await idbAll('docs')).map(r => ({ id: r.id, ...packEnc(r) })),
    images: (await idbAll('images')).map(r => ({ id: r.id, type: r.type, ...packEnc(r) })),
  };
  const fr = await idbGet('meta', 'folders'); if (fr) data.folders = packEnc(fr);
  const bg = await idbGet('meta', 'budget'); if (bg) data.budget = packEnc(bg);
  return { data, blob: new Blob([JSON.stringify(data)], { type: 'application/json' }) };
}
async function exportBackup() {
  toast('Preparing backup…', 20000);
  try {
    const { data, blob } = await buildBackup();
    const name = `ReceiptVault-backup-${todayISO()}.json`;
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
  if (data.budget) await idbPut('meta', unpackEnc(data.budget), 'budget');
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
  if (data.budget && !S.budget) { S.budget = await decJSON(srcKey, unpackEnc(data.budget)).catch(() => null); if (S.budget) await saveBudget(); }
  await loadDocs(); render(); scheduleSync();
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
    folderId: folderById(S.folder) ? S.folder : '', tags: [], notes: '', qr: null, invoiceNo: '', ocrText: '', budgetId: '', newImages: imgs, existingImageIds: [], removedIds: [], dirty: new Set(),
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
  suggestBudget(d); refreshBudgetField();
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
    <div class="field" id="edBudgetBox" hidden><span>Budget category</span><select class="input" name="budgetId" id="edBudget" aria-label="Budget category"></select><small id="edBudgetLeft" style="display:block;margin:6px 2px 0;font-size:13px"></small></div>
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
  suggestBudget(d); refreshBudgetField();
  $('#editor [name=store]').addEventListener('change', () => { suggestBudget(d); refreshBudgetField(); });
  $('#editor [name=amount]').addEventListener('input', refreshBudgetField);
  for (const n of ['purchaseDate', 'currency', 'budgetId']) $(`#editor [name=${n}]`).addEventListener('change', refreshBudgetField);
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
      folderId: folderById(d.folderId) ? d.folderId : null, budgetId: draftCats(d).some(c => c.id === d.budgetId) ? d.budgetId : null,
      tags: d.tags, notes: (d.notes || '').trim(), qr: d.qr || null, fiscal: !!d.fiscal, invoiceNo: d.invoiceNo || '', ocrText: d.ocrText || '',
      imageIds, thumb, createdAt: old?.createdAt || Date.now(), updatedAt: Date.now(),
    };
    await putDoc(doc);
    for (const id of d.removedIds) { await idbDel('images', id); imgCache.delete(id); }
    const wasNew = d.isNew;
    closeEditor();
    await showSuccess(wasNew ? 'Saved' : 'Updated');
    if (!wasNew && !$('#detail').hidden) openDetail(doc.id);
    if (wasNew && S.tab !== 'documents' && S.tab !== 'budget') switchTab('documents'); else render();
    budgetToast(doc);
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
      ${d.budgetId && planFor(d.purchaseDate.slice(0, 7))?.cats.find(c => c.id === d.budgetId) ? `<div><dt>Budget</dt><dd>${esc(planFor(d.purchaseDate.slice(0, 7)).cats.find(c => c.id === d.budgetId).name)}</dd></div>` : ''}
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
    if (!(await confirmDlg('Delete document?', `“${d.store}” and its photos will be permanently deleted from this app.${S.cloud?.files[d.id] ? ' The copy in your cloud folder stays.' : ''}`, 'Delete', true))) return;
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

/* =================================================================
 * BUDGET: a monthly amount split into categories; receipts use it up
 * ================================================================= */
/* S.budget: { currency, plans: { 'YYYY-MM': { total, cats: [{id, name, color, limit}] } } }. A plan holds until the next one. */
async function loadBudget() { const r = await idbGet('meta', 'budget'); S.budget = r ? await decJSON(S.key, r).catch(() => null) : null; }
async function saveBudget() { await idbPut('meta', await encJSON(S.key, S.budget), 'budget'); }
const thisMonth = () => todayISO().slice(0, 7);
const shiftMonth = (m, n) => addMonths(m + '-01', n).slice(0, 7);
const monthName = (m, o = { month: 'long', year: 'numeric' }) => new Date(+m.slice(0, 4), +m.slice(5) - 1, 1).toLocaleDateString('en-GB', o);
const round2 = n => Math.round(n * 100) / 100;
function planFor(m) { const k = Object.keys(S.budget?.plans || {}).filter(x => x <= m).sort().pop(); return k ? S.budget.plans[k] : null; }
function budgetMonth(m) {
  const plan = planFor(m), cur = S.budget?.currency, cats = (plan?.cats || []).map(c => ({ ...c, spent: 0, docs: [] })), none = { spent: 0, docs: [] };
  let spent = 0, otherCur = 0, noAmount = 0;
  for (const d of S.docs) {
    if (d.purchaseDate?.slice(0, 7) !== m) continue;
    if (!d.amount) { noAmount++; continue; }
    if (d.currency !== cur) { otherCur++; continue; }
    const c = cats.find(x => x.id === d.budgetId) || none;
    c.spent = round2(c.spent + +d.amount); c.docs.push(d); spent = round2(spent + +d.amount);
  }
  return { plan, cats, none, spent, left: plan ? round2(plan.total - spent) : 0, otherCur, noAmount };
}
const money = n => fmtAmount(n, S.budget.currency);
const leftText = (n, short) => (n < 0 ? `${money(-n)} over` : `${money(n)} left${short ? '' : ' to spend'}`);
function barHTML(spent, limit, color) {
  const p = limit > 0 ? spent / limit * 100 : spent > 0 ? 100 : 0;
  return `<div class="bbar"><i style="width:${Math.min(100, p)}%;background:${p > 100 ? 'var(--bad)' : color}"></i></div>`;
}
/* ---- year to date ---- */
function budgetYear(y) {
  const now = thisMonth(), months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
  const cats = new Map(); let spent = 0, skipped = 0;
  const names = {}; for (const k of Object.keys(S.budget.plans).sort()) for (const c of S.budget.plans[k].cats) names[c.id] = c; // latest name wins
  const rows = months.map((m, i) => {
    const b = budgetMonth(m); spent = round2(spent + b.spent); skipped += b.noAmount + b.otherCur;
    for (const c of [...b.cats, { id: '', ...b.none }]) {
      if (!c.docs.length) continue;
      const n = names[c.id] || { name: 'Without a category', color: 'var(--muted)' };
      const e = cats.get(c.id) || { id: c.id, name: n.name, color: n.color, spent: 0, docs: [], by: Array(12).fill(0) };
      e.spent = round2(e.spent + c.spent); e.by[i] = c.spent; e.docs.push(...c.docs); cats.set(c.id, e);
    }
    return { m, spent: b.spent, budget: b.plan?.total || 0, plan: b.plan, future: m > now };
  });
  const first = rows.findIndex(r => r.spent > 0), last = y === now.slice(0, 4) ? +now.slice(5) - 1 : 11;
  // Same days of last year, so an unfinished year is compared fairly.
  const cut = `${y - 1}-${y === now.slice(0, 4) ? todayISO().slice(5) : '12-31'}`;
  const before = round2(S.docs.filter(d => d.amount && d.currency === S.budget.currency && d.purchaseDate?.slice(0, 4) === String(y - 1) && d.purchaseDate <= cut).reduce((s, d) => s + +d.amount, 0));
  return { rows, spent, skipped, before, first, avg: first < 0 ? 0 : round2(spent / (last - first + 1)), cats: [...cats.values()].sort((a, b) => b.spent - a.spent) };
}
const segHTML = () => `<div class="seg2 bseg"><button data-bv="month" class="${S.budView === 'year' ? '' : 'on'}">Month</button><button data-bv="year" class="${S.budView === 'year' ? 'on' : ''}">Year</button></div>`;
function bindSeg() { $$('[data-bv]').forEach(b => b.onclick = () => { S.budView = b.dataset.bv; renderBudget(); }); }
const whole = n => Math.round(n).toLocaleString('sr-RS') + ' ' + S.budget.currency;
function renderYear() {
  setTop('Budget'); const nowY = thisMonth().slice(0, 4), y = S.budYear ||= nowY, d = budgetYear(y), v = $('#view');
  const sel = d.cats.find(c => c.id === S.budCat) || null; if (!sel) S.budCat = null;
  const vals = d.rows.map((r, i) => (sel ? sel.by[i] : r.spent)), limits = d.rows.map(r => (r.future ? 0 : sel ? r.plan?.cats.find(c => c.id === sel.id)?.limit || 0 : r.budget));
  const max = Math.max(...vals, ...limits, 1), pick = S.budPick, diff = d.before ? Math.round((d.spent - d.before) / d.before * 100) : 0;
  const read = pick == null ? (sel ? `${esc(sel.name)}: ${whole(sel.spent)} this year` : 'Tap a month for details') : `<b>${monthName(d.rows[pick].m, { month: 'long' })}: ${money(vals[pick])}</b>${limits[pick] ? ` of ${money(limits[pick])}` : ''}`;
  v.innerHTML = `${segHTML()}<div class="bnav"><button id="byPrev" aria-label="Previous year">‹</button><b>${y}</b><button id="byNext" aria-label="Next year" ${y >= nowY ? 'disabled' : ''}>›</button></div>
    <div class="bhero"><small>${y === nowY ? 'Spent this year so far' : 'Spent in ' + y}</small><div class="big">${whole(d.spent)}</div>
      <div class="bsub" style="margin-top:0"><span>${d.first < 0 ? 'No receipts with an amount' : `Average ${whole(d.avg)} a month since ${monthName(d.rows[d.first].m, { month: 'long' })}`}</span></div>
      ${d.before ? `<div class="bsub"><span>${diff === 0 ? 'About the same as' : `${Math.abs(diff)}% ${diff > 0 ? 'more' : 'less'} than`} ${y === nowY ? 'the same period in' : 'in'} ${y - 1}</span></div>` : ''}</div>
    ${d.first < 0 ? '' : `<div class="gtitle">By month${sel ? ' · ' + esc(sel.name) : ''}</div>
    <div class="bhero"><div class="ychart">${d.rows.map((r, i) => `<button data-mi="${i}" class="${pick === i ? 'on' : ''}" aria-label="${monthName(r.m)}: ${money(vals[i])}" title="${monthName(r.m)}: ${money(vals[i])}" ${r.future ? 'disabled' : ''}><span class="ycol">${vals[i] ? `<i style="height:${Math.max(1.5, vals[i] / max * 100)}%;background:${sel ? esc(sel.color) : 'var(--accent)'}"></i>` : ''}${limits[i] ? `<u style="bottom:${limits[i] / max * 100}%"></u>` : ''}</span><small>${monthName(r.m, { month: 'short' }).slice(0, 1)}</small></button>`).join('')}</div>
      <div class="yread"><span>${read}</span>${pick != null ? '<button class="link small" id="byOpen">Open month</button>' : ''}</div>
      ${limits.some(Boolean) ? '<div class="bsub"><span><u class="ykey"></u>Monthly budget</span></div>' : ''}</div>
    <div class="gtitle">By category</div>
    <div class="group">${d.cats.map(c => `<button class="item bcat ${sel === c ? 'sel' : ''}" data-yc="${esc(c.id)}" aria-pressed="${sel === c}"><div class="bline"><span><span class="fdot" style="background:${esc(c.color)}"></span>${esc(c.name)}</span><b>${whole(c.spent)}</b></div>${barHTML(c.spent, d.cats[0].spent, esc(c.color))}<div class="bsub"><span>${Math.round(c.spent / d.spent * 100)}% of spending</span><span>${c.docs.length} receipt${c.docs.length > 1 ? 's' : ''}</span></div></button>`).join('')}</div>
    ${sel ? `<button class="btn ghost" id="byDocs" style="margin:8px 0">Show ${esc(sel.name)} receipts</button><button class="btn ghost" id="byAll">Show all categories</button>` : '<p class="gnote">Tap a category to see it month by month.</p>'}
    <details class="ytable"><summary>Show as table</summary><table><thead><tr><th>Month</th><th>Spent</th><th>Budget</th></tr></thead><tbody>${d.rows.map((r, i) => (r.future ? '' : `<tr><td>${monthName(r.m, { month: 'long' })}</td><td>${money(vals[i])}</td><td>${limits[i] ? money(limits[i]) : '—'}</td></tr>`)).join('')}</tbody></table></details>`}
    ${d.skipped ? `<p class="gnote">${d.skipped} document${d.skipped > 1 ? 's' : ''} without an amount or in another currency ${d.skipped > 1 ? 'are' : 'is'} not counted.</p>` : ''}`;
  bindSeg();
  const go = n => { S.budYear = String(+y + n); S.budPick = null; renderYear(); };
  $('#byPrev').onclick = () => go(-1); $('#byNext').onclick = () => go(1);
  $$('[data-mi]', v).forEach(b => b.onclick = () => { const i = +b.dataset.mi; S.budPick = pick === i ? null : i; renderYear(); });
  $$('[data-yc]', v).forEach(b => b.onclick = () => { S.budCat = sel?.id === b.dataset.yc ? null : b.dataset.yc; renderYear(); });
  $('#byOpen') && ($('#byOpen').onclick = () => { S.budMonth = d.rows[pick].m; S.budView = 'month'; renderBudget(); window.scrollTo(0, 0); });
  $('#byAll') && ($('#byAll').onclick = () => { S.budCat = null; renderYear(); });
  $('#byDocs') && ($('#byDocs').onclick = () => docsPage(sel.name, `${y} · spent ${money(sel.spent)}`, sel.docs));
}
function renderBudget() {
  if (S.budget && S.budView === 'year') return renderYear();
  const m = S.budMonth ||= thisMonth(); setTop('Budget', planFor(m) ? '<button class="link" id="bdEdit" style="padding:8px 4px">Edit</button>' : '');
  const v = $('#view');
  const nav = S.budget ? `${segHTML()}<div class="bnav"><button id="bdPrev" aria-label="Previous month">‹</button><b>${monthName(m)}</b><button id="bdNext" aria-label="Next month" ${m >= thisMonth() ? 'disabled' : ''}>›</button></div>` : '';
  const b = S.budget && budgetMonth(m);
  if (!b?.plan) {
    v.innerHTML = `${nav}<div class="empty">${ICON.doc}<h3>${S.budget ? 'No budget for this month' : 'Plan your month'}</h3><p>Set a monthly amount and split it, for example into food and going out. Receipts with an amount then show what is left.</p><button class="btn primary small" id="bdEdit" style="margin-top:10px">Set budget</button></div>`;
  } else {
    const alloc = round2(b.cats.reduce((s, c) => s + c.limit, 0)), free = round2(b.plan.total - alloc);
    v.innerHTML = `${nav}
      <div class="bhero"><small>${b.left < 0 ? 'Over budget' : 'Left this month'}</small><div class="big ${b.left < 0 ? 'over' : ''}">${money(Math.abs(b.left))}</div>
        ${barHTML(b.spent, b.plan.total, 'var(--accent)')}<div class="bsub"><span>Spent ${money(b.spent)}</span><span>of ${money(b.plan.total)}</span></div></div>
      ${b.cats.length ? `<div class="gtitle">Categories</div><div class="group">${b.cats.map(c => `<button class="item bcat" data-cat="${esc(c.id)}"><div class="bline"><span><span class="fdot" style="background:${esc(c.color)}"></span>${esc(c.name)}</span><b class="${c.spent > c.limit ? 'over' : ''}">${leftText(round2(c.limit - c.spent), true)}</b></div>${barHTML(c.spent, c.limit, esc(c.color))}<div class="bsub"><span>Spent ${money(c.spent)}</span><span>of ${money(c.limit)}</span></div></button>`).join('')}</div>` : ''}
      ${b.none.docs.length ? `<div class="group"><button class="item" data-cat=""><span>Without a category<small style="display:block;color:var(--muted)">${b.none.docs.length} receipt${b.none.docs.length > 1 ? 's' : ''} · open to assign</small></span><span class="v">${money(b.none.spent)} ›</span></button></div>` : ''}
      ${[free > 0 && b.cats.length ? `${money(free)} is not assigned to a category.` : '', b.noAmount ? `${b.noAmount} document${b.noAmount > 1 ? 's have' : ' has'} no amount and ${b.noAmount > 1 ? 'are' : 'is'} not counted.` : '', b.otherCur ? `${b.otherCur} in another currency ${b.otherCur > 1 ? 'are' : 'is'} not counted.` : ''].filter(Boolean).map(t => `<p class="gnote">${t}</p>`).join('')}`;
    $$('[data-cat]', v).forEach(el => el.onclick = () => budgetDocs(m, el.dataset.cat));
  }
  bindSeg();
  $('#bdEdit').onclick = () => budgetEditor(m);
  $('#bdPrev') && ($('#bdPrev').onclick = () => { S.budMonth = shiftMonth(m, -1); renderBudget(); });
  $('#bdNext') && ($('#bdNext').onclick = () => { S.budMonth = shiftMonth(m, 1); renderBudget(); });
}
function budgetDocs(m, id) {
  const b = budgetMonth(m), c = id ? b.cats.find(x => x.id === id) : { ...b.none, name: 'Without a category' };
  docsPage(c.name, `${monthName(m)} · spent ${money(c.spent)}${id ? ` of ${money(c.limit)}` : ''}`, c.docs);
}
function docsPage(title, sub, list) {
  const docs = [...list].sort((a, z) => z.purchaseDate.localeCompare(a.purchaseDate));
  const close = subPage(esc(title), `<p class="muted" style="margin:0 0 12px">${sub}</p>${docs.length ? docs.map(cardHTML).join('') : '<p class="muted center">No receipts yet.</p>'}`);
  $('#subBack').textContent = '‹ Back';
  $$('#sub [data-open]').forEach(el => el.onclick = () => { close(); openDetail(el.dataset.open); });
}
function budgetEditor(m) {
  const old = planFor(m), cur = S.budget?.currency || S.settings.currency, past = m < thisMonth();
  const rows = (old?.cats || [{ name: 'Food' }, { name: 'Going out' }]).map((c, i) => ({ id: c.id || uid(), name: c.name, color: c.color || FOLDER_COLORS[i], limit: c.limit || '' }));
  const show = n => (n ? Number(n).toLocaleString('sr-RS', { maximumFractionDigits: 2 }) : '');
  const close = subPage(monthName(m, { month: 'long' }) + ' budget', `<form id="bdForm" novalidate>
    <div class="row"><label class="field" style="flex:2"><span>Monthly budget</span><input class="input" name="total" inputmode="decimal" value="${show(old?.total)}" placeholder="60.000" autocomplete="off"></label>
    <label class="field"><span>Currency</span><select class="input" name="currency">${[...new Set(['RSD', 'EUR', 'USD', 'CHF', 'BAM', 'HUF', cur])].map(c => `<option ${c === cur ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label></div>
    <div class="field" style="margin-bottom:6px"><span>Categories</span></div><div id="bdRows"></div>
    <button type="button" class="btn ghost" id="bdAdd">Add category</button>
    <p class="center small" id="bdFree" style="margin:14px 0 0"></p>
    <div class="err-text" id="bdErr"></div><button class="btn primary">Save budget</button>
    <p class="center small muted" style="margin-top:12px">${past ? `Changes only ${monthName(m)}.` : 'Repeats every month until you change it. Earlier months stay as they were.'}</p></form>`);
  const F = $('#bdForm'), num = s => +normAmount(String(s || '')) || 0;
  const sum = () => round2(rows.reduce((s, r) => s + num(r.limit), 0));
  const calc = () => {
    const t = num(F.total.value), a = sum(), el = $('#bdFree'), c = F.currency.value; el.style.color = t && a > t ? 'var(--bad)' : 'var(--muted)';
    el.textContent = !t ? (a ? `Categories add up to ${fmtAmount(a, c)}` : '') : a > t ? `Categories are ${fmtAmount(round2(a - t), c)} over the monthly budget` : `${fmtAmount(round2(t - a), c)} left to assign`;
  };
  const draw = () => {
    $('#bdRows').innerHTML = rows.map((r, i) => `<div class="brow"><span class="fdot" style="background:${esc(r.color)}"></span><input class="input" data-n="${i}" value="${esc(r.name)}" placeholder="Name" aria-label="Category name" autocomplete="off" maxlength="30"><input class="input" data-l="${i}" inputmode="decimal" value="${typeof r.limit === 'number' ? show(r.limit) : esc(r.limit)}" placeholder="15.000" aria-label="Amount" autocomplete="off"><button type="button" data-x="${i}" aria-label="Remove">×</button></div>`).join('');
    $$('[data-n]', F).forEach(e => e.oninput = () => { rows[+e.dataset.n].name = e.value; });
    $$('[data-l]', F).forEach(e => e.oninput = () => { rows[+e.dataset.l].limit = e.value; calc(); });
    $$('[data-x]', F).forEach(e => e.onclick = () => { rows.splice(+e.dataset.x, 1); draw(); });
    calc();
  };
  // Stored limits are numbers; as text they would be read with Serbian separators.
  rows.forEach(r => { if (typeof r.limit === 'number') r.limit = show(r.limit); });
  draw(); F.total.oninput = F.currency.onchange = calc;
  $('#bdAdd').onclick = () => { rows.push({ id: uid(), name: '', color: FOLDER_COLORS.find(c => !rows.some(r => r.color === c)) || FOLDER_COLORS[rows.length % FOLDER_COLORS.length], limit: '' }); draw(); $$('[data-n]', F).pop().focus(); };
  F.onsubmit = async e => {
    e.preventDefault(); const err = $('#bdErr'); err.textContent = '';
    const cats = rows.map(r => ({ id: r.id, name: r.name.trim(), color: r.color, limit: num(r.limit) })).filter(r => r.name || r.limit);
    if (cats.some(c => !c.name)) return err.textContent = 'Give every category a name.';
    if (new Set(cats.map(c => c.name.toLowerCase())).size !== cats.length) return err.textContent = 'Two categories have the same name.';
    const a = sum(), total = num(F.total.value) || a;
    if (!total) return err.textContent = 'Enter the monthly budget.';
    if (a > total) return err.textContent = 'Categories add up to more than the monthly budget.';
    const plans = { ...S.budget?.plans }, next = shiftMonth(m, 1);
    if (past && !plans[next]) { const n = planFor(next); if (n) plans[next] = n; }
    plans[m] = { total, cats }; S.budget = { currency: F.currency.value, plans };
    await saveBudget(); close(); renderBudget(); toast('Budget saved');
  };
}
/* ---- in the document editor ---- */
const draftCats = d => planFor((d.purchaseDate || todayISO()).slice(0, 7))?.cats || [];
function budgetOptions(d) {
  return '<option value="">No category</option>' + draftCats(d).map(c => `<option value="${esc(c.id)}" ${c.id === d.budgetId ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
}
/** Same store as before: same category, unless the user picked one. */
function suggestBudget(d) {
  const s = (d.store || '').trim().toLowerCase(); if (!s || d.dirty.has('budgetId')) return;
  const prev = S.docs.filter(x => x.id !== d.id && x.budgetId && x.store.toLowerCase() === s).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (prev && draftCats(d).some(c => c.id === prev.budgetId)) d.budgetId = prev.budgetId;
}
function refreshBudgetField() {
  const d = S.draft, box = $('#edBudgetBox'); if (!d || !box) return;
  const cats = draftCats(d); box.hidden = !cats.length; if (!cats.length) return;
  $('#edBudget').innerHTML = budgetOptions(d);
  const c = budgetMonth(d.purchaseDate.slice(0, 7)).cats.find(x => x.id === d.budgetId), h = $('#edBudgetLeft'); h.textContent = ''; if (!c) return;
  const own = c.docs.find(x => x.id === d.id), amt = d.currency === S.budget.currency ? +normAmount(String(d.amount || '')) || 0 : 0;
  const left = round2(c.limit - c.spent + (own ? +own.amount : 0) - amt);
  h.textContent = d.currency !== S.budget.currency ? `Not counted: the budget is in ${S.budget.currency}` : `${leftText(left, true)}${amt ? ' after this receipt' : ''}`; h.style.color = left < 0 ? 'var(--bad)' : 'var(--muted)';
}
function budgetToast(doc) {
  if (!doc.budgetId || !doc.amount || doc.currency !== S.budget?.currency) return;
  const m = doc.purchaseDate.slice(0, 7), c = budgetMonth(m).cats.find(x => x.id === doc.budgetId);
  if (c) toast(`${c.name}: ${leftText(round2(c.limit - c.spent), true)}${m === thisMonth() ? '' : ' in ' + monthName(m)}`, 4000);
}

/* =================================================================
 * CLOUD: copies of the documents in a folder the user picks
 * ================================================================= */
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');
const jsonBody = o => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) });
// HTTP headers are ASCII only, so Serbian letters are escaped.
const asciiJSON = o => JSON.stringify(o).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const PROVIDERS = {
  dropbox: {
    name: 'Dropbox', ab: 'D', color: '#0061fe', idLabel: 'App key',
    auth: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token', authExtra: { token_access_type: 'offline' },
    root: { id: '', path: '' },
    help: ['Open <a class="link" href="https://www.dropbox.com/developers/apps/create" target="_blank" rel="noopener">dropbox.com/developers/apps/create</a> and choose <b>Scoped access</b>, then <b>Full Dropbox</b>. Any name works.',
      'On the <b>Permissions</b> tab tick <b>files.metadata.read</b>, <b>files.content.read</b> and <b>files.content.write</b>, then press <b>Submit</b>.',
      'On the <b>Settings</b> tab add the address below under <b>Redirect URIs</b>.', 'Copy the <b>App key</b> (not the secret) into the field below.'],
    async who() { const r = await cloudFetch('https://api.dropboxapi.com/2/users/get_current_account', { method: 'POST' }); return (await r.json()).email; },
    async list(f) {
      let r = await (await cloudFetch('https://api.dropboxapi.com/2/files/list_folder', jsonBody({ path: f.path, limit: 1000 }))).json(); const out = [...r.entries];
      while (r.has_more) { r = await (await cloudFetch('https://api.dropboxapi.com/2/files/list_folder/continue', jsonBody({ cursor: r.cursor }))).json(); out.push(...r.entries); }
      return out.filter(e => e['.tag'] === 'folder').map(e => ({ id: e.id, path: e.path_display, name: e.name }));
    },
    async mkdir(f, name) { const r = await (await cloudFetch('https://api.dropboxapi.com/2/files/create_folder_v2', jsonBody({ path: f.path + '/' + name }))).json(); return { id: r.metadata.id, path: r.metadata.path_display, name: r.metadata.name }; },
    async put(f, name, blob) {
      const path = f.path + '/' + name;
      await cloudFetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': asciiJSON({ path, mode: 'overwrite', mute: true }) }, body: blob });
      return path;
    },
    async del(ref) { await cloudFetch('https://api.dropboxapi.com/2/files/delete_v2', jsonBody({ path: ref })); },
  },
  onedrive: {
    name: 'OneDrive', ab: 'O', color: '#0364b8', idLabel: 'Application (client) ID',
    auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    authExtra: { scope: 'Files.ReadWrite User.Read offline_access', response_mode: 'query' },
    root: { id: 'root', path: '' },
    help: ['Sign in at <a class="link" href="https://entra.microsoft.com" target="_blank" rel="noopener">entra.microsoft.com</a> and open <b>App registrations → New registration</b>. A personal account first needs its own directory (free Azure sign-up).',
      'Under supported account types choose the option with <b>any organizational directory and personal Microsoft accounts</b>.',
      'Under <b>Redirect URI</b> choose <b>Single-page application (SPA)</b> and paste the address below.', 'Copy the <b>Application (client) ID</b> into the field below.'],
    async who() { const m = await (await cloudFetch('https://graph.microsoft.com/v1.0/me')).json(); return m.mail || m.userPrincipalName; },
    async list(f) {
      let url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(f.id)}/children?$select=id,name,folder&$top=200`; const out = [];
      while (url) { const r = await (await cloudFetch(url)).json(); out.push(...r.value); url = r['@odata.nextLink']; }
      return out.filter(e => e.folder).map(e => ({ id: e.id, path: f.path + '/' + e.name, name: e.name }));
    },
    async mkdir(f, name) { const r = await (await cloudFetch(`https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(f.id)}/children`, jsonBody({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }))).json(); return { id: r.id, path: f.path + '/' + r.name, name: r.name }; },
    async put(f, name, blob) {
      const r = await cloudFetch(`https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(f.id)}:/${encodeURIComponent(name)}:/content`, { method: 'PUT', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
      return (await r.json()).id;
    },
    async del(ref) { await cloudFetch(`https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(ref)}`, { method: 'DELETE' }); },
  },
};
/* S.cloud: { provider, clientId, access, exp, refresh, account, folder, files: {docId: {sig, refs}}, backup, lastSync, lastBackup, needsLogin, error } */
const cloudP = () => PROVIDERS[S.cloud.provider];
async function loadCloud() { const r = await idbGet('meta', 'cloud'); S.cloud = r ? await decJSON(S.key, r).catch(() => null) : null; }
async function saveCloud() { if (S.cloud) await idbPut('meta', await encJSON(S.key, S.cloud), 'cloud'); }

const b64url = u8 => u8ToB64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function startConnect(provider, clientId) {
  const P = PROVIDERS[provider];
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48))), state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
  await idbPut('meta', { provider, clientId, verifier, state, at: Date.now() }, 'oauth');
  location.assign(P.auth + '?' + new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: REDIRECT, state, code_challenge: challenge, code_challenge_method: 'S256', ...P.authExtra }));
}
/** Runs once at start: takes the sign-in answer out of the address bar. */
function takeOAuthAnswer() {
  const q = new URLSearchParams(location.search);
  if (!q.has('state') || !(q.has('code') || q.has('error'))) return;
  S.oauth = { code: q.get('code'), state: q.get('state'), error: q.get('error_description') || q.get('error') };
  history.replaceState(null, '', REDIRECT);
}
async function finishConnect() {
  const a = S.oauth; S.oauth = null; const o = await idbGet('meta', 'oauth'); await idbDel('meta', 'oauth');
  switchTab('settings');
  if (!o || o.state !== a.state) return toast('Sign-in could not be matched. Start again from Settings.', 5000);
  if (a.error) return toast('Not connected: ' + a.error, 6000);
  try {
    const same = S.cloud?.provider === o.provider ? S.cloud : null;
    const t = await tokenCall(o.provider, { grant_type: 'authorization_code', code: a.code, client_id: o.clientId, redirect_uri: REDIRECT, code_verifier: o.verifier });
    S.cloud = { backup: true, files: {}, folder: null, ...same, provider: o.provider, clientId: o.clientId, needsLogin: false, error: null };
    applyToken(t);
    const who = await cloudP().who().catch(() => '');
    // Another account: nothing we know about the old folder applies.
    if (same && who && same.account && who !== same.account) { S.cloud.folder = null; S.cloud.files = {}; }
    S.cloud.account = who || S.cloud.account || '';
    await saveCloud(); renderSettings();
    if (S.cloud.folder) { toast(cloudP().name + ' reconnected'); syncCloud(); } else folderPicker();
  } catch (x) { toast('Not connected: ' + x.message, 6000); renderSettings(); }
}
async function tokenCall(provider, params) {
  let r; try { r = await fetch(PROVIDERS[provider].token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) }); } catch { throw new Error('No connection'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.error || 'Sign-in failed'); e.auth = r.status === 400 || r.status === 401; throw e; }
  return j;
}
function applyToken(t) { S.cloud.access = t.access_token; S.cloud.exp = Date.now() + (t.expires_in || 3600) * 1000; if (t.refresh_token) S.cloud.refresh = t.refresh_token; }
let refreshing = null;
function refreshToken() {
  return refreshing ||= (async () => {
    const c = S.cloud;
    try { const t = await tokenCall(c.provider, { grant_type: 'refresh_token', refresh_token: c.refresh, client_id: c.clientId }); if (S.cloud === c) { applyToken(t); await saveCloud(); } }
    catch (e) { if (e.auth && S.cloud === c) { c.needsLogin = true; await saveCloud(); throw new Error('Sign in again'); } throw e; }
  })().finally(() => { refreshing = null; });
}
async function cloudFetch(url, opt = {}) {
  if (Date.now() > S.cloud.exp - 60000) await refreshToken();
  const go = async () => { try { return await fetch(url, { ...opt, headers: { ...opt.headers, Authorization: 'Bearer ' + S.cloud.access } }); } catch { throw new Error('No connection'); } };
  let r = await go(), body = '';
  if (r.status === 401) { body = await r.text(); if (!/missing_scope/.test(body)) { await refreshToken(); r = await go(); body = ''; } }
  if (r.status === 429 || r.status === 503) { await new Promise(s => setTimeout(s, Math.min(30, +r.headers.get('Retry-After') || 3) * 1000)); r = await go(); }
  if (r.ok) return r;
  body ||= await r.text().catch(() => '');
  const e = new Error(/missing_scope/.test(body) ? 'Permissions are missing. Tick the files permissions in the Dropbox console, press Submit, then reconnect.'
    : /insufficient_space|quotaLimitReached/.test(body) ? 'Your cloud storage is full' : /conflict|nameAlreadyExists/.test(body) && r.status === 409 && !/not_found/.test(body) ? 'That name already exists' : `${cloudP().name} error ${r.status}`);
  e.missing = r.status === 404 || /not_found/.test(body); throw e;
}

/* ---- what gets saved ---- */
const docSig = d => [d.updatedAt, ...(d.imageIds || [])].join('|');
function cloudBase(d) {
  const store = d.store.replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[. ]+$/, '') || 'Document';
  return `${d.purchaseDate} ${store} ${typeLabel(d.type)} ${String(d.id).replace(/[^a-z0-9]/gi, '').slice(-6)}`;
}
async function docFiles(d) {
  const base = cloudBase(d), out = [];
  for (const [i, id] of (d.imageIds || []).entries()) { const b = await getImageBlob(id); if (b) out.push({ name: `${base}${i ? '-' + (i + 1) : ''}.${b.type === 'image/png' ? 'png' : 'jpg'}`, blob: b }); }
  if (!out.length) out.push({ name: base + '.txt', blob: new Blob([[`Store: ${d.store}`, `Type: ${typeLabel(d.type)}`, `Purchase date: ${d.purchaseDate}`, `Expiry date: ${d.expiryDate}`, d.amount ? `Amount: ${d.amount} ${d.currency}` : '', d.invoiceNo ? `Fiscal no.: ${d.invoiceNo}` : '', d.qr ? `QR: ${d.qr}` : '', d.notes ? `Notes: ${d.notes}` : ''].filter(Boolean).join('\n')], { type: 'text/plain' }) });
  return out;
}
const cloudPending = () => (S.cloud?.folder ? S.docs.filter(d => S.cloud.files[d.id]?.sig !== docSig(d)) : []);
function scheduleSync(ms = 1500) { if (!S.cloud?.folder || S.cloud.needsLogin) return; clearTimeout(scheduleSync._t); scheduleSync._t = setTimeout(() => syncCloud(), ms); }
async function syncCloud(manual = false) {
  const c = S.cloud; if (!c?.folder || !S.key) return;
  if (S.syncing) { S.syncAgain = true; return; }
  S.syncing = true; const folder = c.folder, live = () => S.cloud === c && c.folder === folder; let sent = 0; refreshCloudRow();
  try {
    for (const d of cloudPending()) {
      const old = c.files[d.id]?.refs || [], refs = [], P = PROVIDERS[c.provider];
      for (const f of await docFiles(d)) { if (!live()) return; refs.push(await P.put(folder, f.name, f.blob)); }
      if (!live()) return;
      // Only files this app created itself, after a rename or a removed photo.
      for (const ref of old) if (!refs.includes(ref)) await P.del(ref).catch(e => { if (!e.missing) throw e; });
      c.files[d.id] = { sig: docSig(d), refs }; sent++; await saveCloud();
    }
    if (c.backup && live() && S.docs.length && (manual || Date.now() - (c.lastBackup || 0) > 864e5)) {
      // Name is tied to this account, so a new account never overwrites an older backup.
      const n = `ReceiptVault-backup-${isoDate(new Date(S.account.createdAt))}-${String(S.account.createdAt).slice(-5)}.json`;
      await PROVIDERS[c.provider].put(folder, n, (await buildBackup()).blob); c.lastBackup = Date.now();
    }
    if (!live()) return;
    c.lastSync = Date.now(); c.error = null; await saveCloud();
    if (manual || sent) toast(sent ? `${sent} document${sent > 1 ? 's' : ''} saved to ${PROVIDERS[c.provider].name}` : 'Everything is saved');
  } catch (x) {
    if (live()) { c.error = x.missing ? 'The folder was not found. Choose it again.' : x.message; await saveCloud(); toast(`${PROVIDERS[c.provider].name}: ${c.error}`, 5000); }
  } finally { S.syncing = false; refreshCloudRow(); if (S.syncAgain) { S.syncAgain = false; scheduleSync(300); } }
}
function refreshCloudRow() { if (S.tab === 'settings' && $('#cloudBox')) { $('#cloudBox').innerHTML = cloudHTML(); bindCloud(); } }

/* ---- Settings section ---- */
function cloudHTML() {
  const c = S.cloud, row = (P, sub, right, attr) => `<button class="item" ${attr}><div class="prov"><span class="pi" style="background:${P.color}">${P.ab}</span><div>${P.name}<small>${sub}</small></div></div>${right}</button>`;
  const files = row({ name: 'iCloud Drive / Files', ab: 'iC', color: '#3d9bf3' }, 'Save photos by hand to any folder', '<span class="v">Save…</span>', 'id="filesSave"');
  if (!c) return `<div class="group">${Object.entries(PROVIDERS).map(([k, P]) => row(P, 'Automatic, to a folder you choose', '<span class="tick-on">Connect</span>', `data-connect="${k}"`)).join('')}${files}</div>
    <p class="gnote">Photos are copied automatically once a service is connected. iCloud doesn't let web apps save automatically.</p>`;
  const P = cloudP(), left = cloudPending().length;
  const status = c.needsLogin ? '<span class="v" style="color:var(--bad)">Sign in again</span>' : S.syncing ? '<span class="v">Saving…</span>' : c.error ? `<span class="v" style="color:var(--bad)">${esc(c.error)}</span>` : !c.folder ? '<span class="v">Choose a folder</span>' : left ? `<span class="v">${left} waiting</span>` : '<span class="v" style="color:var(--ok)">All saved ✓</span>';
  return `<div class="group">
    <div class="item"><div class="prov"><span class="pi" style="background:${P.color}">${P.ab}</span><div>${P.name}<small>${esc(c.account || 'Connected')}</small></div></div><span class="tick-on">Connected ✓</span></div>
    ${c.needsLogin ? '<button class="item" id="clAgain"><span style="color:var(--accent);font-weight:600">Sign in again</span><span class="v">›</span></button>' : `<button class="item" id="clFolder"><span>Folder</span><span class="v" style="overflow-wrap:anywhere">${c.folder ? esc(c.folder.path || '/ (top level)') : 'Choose'} ›</span></button>`}
    <button class="item" id="clSync"><span>Save now</span>${status}</button>
    <div class="item"><span>Encrypted backup too<small style="display:block;color:var(--muted)">Once a day, needed to restore the app</small></span><label class="switch"><input type="checkbox" id="clBk" ${c.backup ? 'checked' : ''}><span></span></label></div>
    <button class="item danger" id="clOff">Disconnect ${P.name}</button>${files}</div>
    <p class="gnote">New and changed documents are saved while the app is open. Photos in the folder are ordinary, unencrypted files. Deleting a document here keeps its copy there.</p>`;
}
function bindCloud() {
  $$('[data-connect]').forEach(b => b.onclick = () => connectPage(b.dataset.connect));
  $('#filesSave').onclick = saveToFiles;
  $('#clAgain') && ($('#clAgain').onclick = () => startConnect(S.cloud.provider, S.cloud.clientId));
  $('#clFolder') && ($('#clFolder').onclick = () => folderPicker());
  if (!S.cloud) return;
  $('#clSync').onclick = () => (S.cloud.needsLogin ? startConnect(S.cloud.provider, S.cloud.clientId) : S.cloud.folder ? syncCloud(true) : folderPicker());
  $('#clBk').onchange = async e => { S.cloud.backup = e.target.checked; await saveCloud(); };
  $('#clOff').onclick = async () => {
    if (!(await confirmDlg('Disconnect?', 'Files already saved in the cloud stay there. New documents will only be on this device.', 'Disconnect', true))) return;
    S.cloud = null; await idbDel('meta', 'cloud'); refreshCloudRow();
  };
}
function subPage(title, body) {
  const p = $('#sub'); p.innerHTML = `<div class="pbar"><button class="l" id="subBack">Cancel</button><h2>${title}</h2><span></span></div><div class="pbody">${body}</div>`;
  p.hidden = false; p.scrollTop = 0; const close = () => { p.hidden = true; p.innerHTML = ''; }; $('#subBack').onclick = close; return close;
}
function connectPage(k) {
  const P = PROVIDERS[k], saved = S.settings.clientIds?.[k] || '';
  subPage(P.name, `<h2 style="font-size:22px;margin:0 0 6px">Connect ${P.name}</h2>
    <p class="muted" style="margin:0 0 12px">One-time setup, easiest on a computer. It creates your own private link between ReceiptVault and ${P.name}.</p>
    <ol style="padding-left:20px;margin:0 0 14px;line-height:1.5">${P.help.map(h => `<li style="margin-bottom:8px">${h}</li>`).join('')}</ol>
    <p class="small muted" style="margin:0 0 6px">Redirect address:</p>
    <div class="secret" id="redir" style="letter-spacing:0;font-size:13px">${esc(REDIRECT)}</div>
    <button class="btn ghost small" id="copyRedir" style="display:flex;margin:0 auto 18px">Copy address</button>
    <form id="cidForm"><label class="field"><span>${P.idLabel}</span><input class="input" name="cid" value="${esc(saved)}" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
    <div class="err-text" id="cidErr"></div><button class="btn primary" id="cidGo">Sign in to ${P.name}</button></form>`);
  $('#copyRedir').onclick = async () => { try { await navigator.clipboard.writeText(REDIRECT); toast('Address copied'); } catch { toast('Copy failed — select the address manually'); } };
  $('#cidForm').onsubmit = async e => {
    e.preventDefault(); const id = e.target.cid.value.trim();
    if (!/^[\w-]{8,80}$/.test(id)) return $('#cidErr').textContent = `Paste the ${P.idLabel} from step 4.`;
    S.settings.clientIds = { ...S.settings.clientIds, [k]: id }; await saveSettings();
    busy($('#cidGo'), true, 'Opening…'); startConnect(k, id);
  };
}
async function folderPicker(trail = [{ ...cloudP().root, name: cloudP().name }]) {
  const P = cloudP(), cur = trail[trail.length - 1];
  const close = subPage('Choose folder', `<p class="muted" style="margin:0 0 10px;overflow-wrap:anywhere">${trail.map(t => esc(t.name)).join(' › ')}</p>
    <div class="group" id="fpList"><div class="item"><span class="spin"></span></div></div>
    <button class="btn ghost" id="fpNew" style="margin:8px 0">New folder here</button>
    <button class="btn primary" id="fpUse">${trail.length > 1 ? `Save to “${esc(cur.name)}”` : 'Save to top level'}</button>`);
  $('#fpNew').onclick = async () => {
    const f = await promptDlg('New folder', `Inside ${cur.name}`, [{ name: 'n', label: 'Folder name', placeholder: 'Računi' }]); const n = f?.n?.trim(); if (!n) return;
    if (/[\\/:*?"<>|]/.test(n)) return toast('A folder name can\'t contain \\ / : * ? " < > |', 4000);
    try { folderPicker([...trail, await P.mkdir(cur, n)]); } catch (x) { toast(x.message, 5000); }
  };
  $('#fpUse').onclick = async () => {
    if (S.cloud.folder?.id !== cur.id || S.cloud.folder?.path !== cur.path) { S.cloud.folder = { id: cur.id, path: cur.path, name: cur.name }; S.cloud.files = {}; S.cloud.lastBackup = 0; }
    S.cloud.error = null; await saveCloud(); close(); renderSettings(); syncCloud(true);
  };
  const list = $('#fpList');
  try {
    const fs = (await P.list(cur)).sort((a, b) => a.name.localeCompare(b.name, 'sr')); if (!list.isConnected) return;
    list.innerHTML = (trail.length > 1 ? '<button class="item" data-up><span>‹ Up one level</span></button>' : '') + fs.map((f, i) => `<button class="item" data-i="${i}"><span>${esc(f.name)}</span><span class="v">›</span></button>`).join('') || '<div class="item"><span class="muted">No folders here</span></div>';
    $$('[data-i]', list).forEach(b => b.onclick = () => folderPicker([...trail, fs[+b.dataset.i]]));
    $('[data-up]', list) && ($('[data-up]', list).onclick = () => folderPicker(trail.slice(0, -1)));
  } catch (x) { if (list.isConnected) list.innerHTML = `<div class="item"><span style="color:var(--bad)">${esc(x.message)}</span></div>`; }
}
/** iCloud and anything else in the Files app: the system sheet asks for the folder. */
async function saveToFiles() {
  if (!S.docs.length) return toast('No documents yet');
  toast('Preparing…', 20000); const files = [];
  try { for (const d of S.docs) for (const f of await docFiles(d)) files.push(new File([f.blob], f.name, { type: f.blob.type })); } catch (x) { return toast('Failed: ' + x.message); }
  toast('Ready', 500);
  if (!navigator.canShare?.({ files })) return toast('This browser can\'t save to Files. Open the app on your iPhone.', 5000);
  // A fresh tap is needed: iOS refuses to share long after the first one.
  if (!(await confirmDlg('Save to Files', `${files.length} file${files.length > 1 ? 's' : ''} ready. In the next menu choose “Save to Files”, then the iCloud Drive folder you want.`, 'Continue'))) return;
  navigator.share({ files }).catch(e => { if (e.name !== 'AbortError') toast('Saving failed'); });
}

async function boot() {
  wire(); takeOAuthAnswer();
  addEventListener('online', () => scheduleSync());
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  
  if (!window.crypto?.subtle) { showAuth(`${brand('')}<div class="note warn">ReceiptVault needs a secure (https) connection. Open it via its https:// address.</div>`); return; }
  S.settings = { ...DEFAULT_SETTINGS, ...((await idbGet('meta', 'settings')) || {}) };
  S.account = await idbGet('meta', 'account');
  if (!S.account) {
    S.pendingReg = await loadPendingReg();
    if (S.oauth) toast('Signed in, but in a different window. Open ReceiptVault from its home-screen icon and connect from there.', 9000);
    return S.pendingReg ? showTotpSetup(true) : showRegister();
  }
  let k = null; try { k = await idbGet('meta', 'sessionKey'); } catch { }
  if (k) { try { await decJSON(k, S.account.verifier); S.key = k; return enterApp(false); } catch { await rememberKey(false); } }
  showLogin();
}

boot().catch(e => { console.error(e); document.body.insertAdjacentHTML('afterbegin', `<p style="padding:20px;color:#d93025">Startup error: ${esc(e.message)}</p>`); });

// exposed for automated testing / debugging
window.RV = { S, totp, b32dec, parseFiscalQR, parseReceiptText };

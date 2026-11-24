// ============================================================
//  CAPS Portal - shared helpers (auth guard, notifications, photos)
// ============================================================
import { auth, db, ADMIN_EMAIL } from "./firebase-config.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc, getDoc, setDoc, collection, query, where, onSnapshot, addDoc,
  updateDoc, getDocs, writeBatch, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

/* ---------- small utilities ---------- */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const statusSteps = ['Pending', 'Under Review', 'In Progress', 'Resolved'];
export const statusStyle = {
  'Pending': 'bg-amber-50 text-amber-700 border-amber-200',
  'Under Review': 'bg-sky-50 text-sky-700 border-sky-200',
  'In Progress': 'bg-indigo-50 text-indigo-700 border-indigo-200',
  'Resolved': 'bg-emerald-50 text-emerald-700 border-emerald-200'
};
export function initialsOf(name) {
  return String(name || '').split(' ').filter(Boolean).map(n => n[0]).join('').slice(0, 2).toUpperCase() || '?';
}
export const toDate = (ts) => (ts && ts.toDate) ? ts.toDate() : (ts instanceof Date ? ts : null);
export const ms = (ts) => { const d = toDate(ts); return d ? d.getTime() : Date.now(); };
export const fmtDate = (ts) => (toDate(ts) || new Date()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
export const fmtDateTime = (ts) => (toDate(ts) || new Date()).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export const docData = (d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) });

export function setAvatar(el, picture, ini) {
  if (!el) return;
  if (picture) { el.classList.add('overflow-hidden'); el.innerHTML = `<img src="${esc(picture)}" alt="" class="w-full h-full object-cover">`; }
  else el.textContent = ini;
}

/* ---------- avatar directory (uid -> small profile picture, live) ---------- */
// Every page shows the real profile picture of whoever wrote a post or comment.
// Thumbnails live in Firestore: avatars/{uid} = { picture }  (needs the avatars rule).
const avatarMap = {};
const avatarSubs = new Set();
let avatarUnsub = null, myUid = '';
export const avatarOf = (uid) => avatarMap[uid] || '';
// Round avatar as HTML. `cls` = size / colour classes of the circle; falls back to initials.
export function avatarHTML(uid, ini, cls) {
  const pic = avatarMap[uid];
  return `<div class="${cls} overflow-hidden">${pic ? `<img src="${esc(pic)}" alt="" draggable="false" class="w-full h-full object-cover block">` : esc(ini || '?')}</div>`;
}
// Admin already reads every users/{uid} doc, so it feeds those pictures in directly.
export function seedAvatars(usersBy) {
  Object.entries(usersBy || {}).forEach(([uid, u]) => { if (u && u.picture) avatarMap[uid] = u.picture; else delete avatarMap[uid]; });
}
export function listenAvatars(onChange) {
  if (onChange) avatarSubs.add(onChange);
  if (avatarUnsub) return;
  avatarUnsub = onSnapshot(collection(db, 'avatars'), (snap) => {
    snap.docChanges().forEach(ch => {
      if (ch.doc.id === myUid) return;                       // my own picture always comes from my profile
      const p = ch.doc.data().picture;
      if (ch.type === 'removed' || !p) delete avatarMap[ch.doc.id]; else avatarMap[ch.doc.id] = p;
    });
    avatarSubs.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });
  }, (err) => console.error('avatars listener', err));
}
function makeThumb(src, size = 96) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas'); c.width = size; c.height = size;
      const side = Math.min(img.width, img.height);
      c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
      res(c.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = rej;
    img.src = src;
  });
}
// Publishes my small thumbnail so everybody else can see it. Cheap no-op when nothing changed.
export async function syncAvatar(uid, picture, force = false, keyPrefix = 'capsAv_') {
  try {
    const key = keyPrefix + uid;
    const sig = picture ? picture.length + ':' + picture.slice(-40) : 'none';
    let last = null; try { last = localStorage.getItem(key); } catch (e) {}
    if (!force && last === sig) return;
    const thumb = picture ? await makeThumb(picture) : '';
    await setDoc(doc(db, 'avatars', uid), { picture: thumb, updatedAt: serverTimestamp() });
    try { localStorage.setItem(key, sig); } catch (e) {}
  } catch (e) { console.error('avatar sync', e); }
}

// Admin only: publishes thumbnails for residents who have a picture but have not opened the portal since the update.
export async function backfillAvatars(usersBy) {
  for (const [uid, u] of Object.entries(usersBy || {})) {
    if (u && u.picture) await syncAvatar(uid, u.picture, false, 'capsAvB_');
  }
}

/* ---------- auth guard ---------- */
// Resolves with { user, profile, isAdmin }. Redirects when the person should not be on this page.
export function requireUser({ admin = false } = {}) {
  return new Promise((resolve) => {
    let started = false;
    onAuthStateChanged(auth, async (user) => {
      if (!user) { location.replace('login.html'); return; }
      if (started) return;
      started = true;
      const isAdmin = (user.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase();
      try { isAdmin ? localStorage.setItem('capsIsAdmin', '1') : localStorage.removeItem('capsIsAdmin'); } catch (e) {}
      if (!isAdmin) document.documentElement.classList.remove('admin-nav-pending');
      if (admin && !isAdmin) { location.replace('dashboard.html'); return; }
      // Admins may also open the resident pages (Feed, My Reports, Profile); only the admin page is admin-only.

      let profile = null;
      try {
        const ref = doc(db, 'users', user.uid);
        const snap = await getDoc(ref);
        if (snap.exists()) profile = snap.data();
        else {
          const parts = (user.displayName || '').split(' ');
          profile = {
            uid: user.uid, firstName: parts[0] || '', middleName: '', lastName: parts.slice(1).join(' '),
            fullName: user.displayName || '', email: user.email, mobile: '', address: '',
            role: isAdmin ? 'admin' : 'resident', createdAt: serverTimestamp()
          };
          await setDoc(ref, profile);
        }
      } catch (e) { console.error('profile load failed', e); }
      profile = profile || { fullName: user.displayName || '', email: user.email };
      myUid = user.uid;
      if (profile.picture) avatarMap[user.uid] = profile.picture;
      syncAvatar(user.uid, profile.picture || '');
      if (isAdmin && !admin) applyAdminNav();
      resolve({ user, profile, isAdmin });
    });
  });
}

// Admin navigation: on every page the admin sees ONLY these four items
// (sidebar on desktop, bottom bar on mobile). Record History and Emergency Hotlines
// live in admin.html as pop-ups, so from other pages they open it with a #hash.
const ADMIN_NAV = [
  { href: 'admin.html',          icon: 'shield-alert', label: 'Admin Panel',        short: 'Admin Panel', page: 'admin.html' },
  { href: 'admin.html#history',  icon: 'history',      label: 'Record History',     short: 'History' },
  { href: 'admin.html#hotlines', icon: 'phone-call',   label: 'Emergency Hotlines', short: 'Hotlines' },
  { href: 'profile.html',        icon: 'user',         label: 'Profile Settings',   short: 'Profile', page: 'profile.html' }
];
export function applyAdminNav() {
  try {
    const here = location.pathname.split('/').pop() || '';
    const isActive = (it) => !!it.page && it.page === here;

    // brand link goes to the Admin Panel
    document.querySelectorAll('header a.tracking-widest').forEach(a => { a.href = 'admin.html'; });
    document.querySelectorAll('header p').forEach(p => { if (p.textContent.trim() === 'Verified Resident') p.textContent = 'Administrator'; });

    // desktop sidebar
    const nav = document.querySelector('main aside nav');
    if (nav) {
      nav.innerHTML = ADMIN_NAV.map(it => {
        const cls = isActive(it)
          ? 'font-bold bg-caps-100 text-caps-700 nav-active'
          : 'font-semibold text-slate-600 hover:bg-slate-50 hover:text-caps-700 transition';
        return `<a href="${it.href}" class="flex items-center space-x-3.5 px-4 py-3.5 text-base rounded-xl ${cls}"><span>${it.label}</span></a>`;
      }).join('');
    }

    // mobile bottom bar
    const bar = document.querySelector('nav[aria-label="Main navigation"]');
    if (bar) {
      bar.className = bar.className.replace(/grid-cols-\d+/g, '').trim() + ' grid-cols-4';
      bar.innerHTML = ADMIN_NAV.map(it =>
        `<a href="${it.href}" class="bn-item${isActive(it) ? ' active' : ''}"><i data-lucide="${it.icon}" class="w-5 h-5"></i><span>${it.short}</span></a>`).join('');
    }
    if (window.lucide) window.lucide.createIcons();
  } catch (e) { console.error('admin nav', e); }
  document.documentElement.classList.remove('admin-nav-pending');
}

export async function logout() {
  localStorage.removeItem('capsIsAdmin');
  localStorage.removeItem('currentUser');
  localStorage.removeItem('loggedInUser');
  try { await signOut(auth); } catch (e) { console.error(e); }
  location.href = 'login.html';
}

/* ---------- notifications ---------- */
// toUid is a resident's uid, or the word "admin" for the admin inbox.
export function notify({ toUid, type, reportId, text, id }) {
  const data = { toUid, type, reportId, text, read: false, fromUid: auth.currentUser.uid, createdAt: serverTimestamp() };
  return id ? setDoc(doc(db, 'notifications', id), data) : addDoc(collection(db, 'notifications'), data);
}

export function listenNotifications(toUid, onList, onNew) {
  let first = true;
  return onSnapshot(query(collection(db, 'notifications'), where('toUid', '==', toUid)), (snap) => {
    const items = snap.docs.map(docData).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    onList(items);
    if (!first && onNew) {
      snap.docChanges().forEach(ch => {
        if (ch.type === 'added' && !ch.doc.metadata.hasPendingWrites) onNew(docData(ch.doc));
      });
    }
    first = false;
  }, (err) => console.error('notifications listener', err));
}

export const markNotifRead = (id) => updateDoc(doc(db, 'notifications', id), { read: true });
export async function markAllNotifsRead(items) {
  const unread = items.filter(n => !n.read);
  if (!unread.length) return;
  const b = writeBatch(db);
  unread.forEach(n => b.update(doc(db, 'notifications', n.id), { read: true }));
  await b.commit();
}

const notifIcons = { comment: 'message-circle', upvote: 'thumbs-up', status: 'refresh-cw', new_report: 'file-plus' };
// Calls window.openNotif('<id>') when an item is clicked (each page defines it)
export function notifListHTML(items) {
  if (!items.length) return '<li class="px-4 py-8 text-center text-xs text-slate-400">No notifications yet.</li>';
  return items.map(n => `
    <li>
      <button onclick="openNotif('${esc(n.id)}')" class="w-full text-left px-4 py-3 flex gap-3 hover:bg-slate-50 transition ${n.read ? '' : 'bg-emerald-50/60'}">
        <span class="mt-0.5 w-8 h-8 shrink-0 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center"><i data-lucide="${notifIcons[n.type] || 'bell'}" class="w-4 h-4"></i></span>
        <span class="min-w-0">
          <span class="block text-xs text-slate-700 leading-snug">${esc(n.text)}</span>
          <span class="block text-[10px] text-slate-400 mt-0.5">${esc(fmtDateTime(n.createdAt))}</span>
        </span>
        ${n.read ? '' : '<span class="ml-auto mt-1 w-2 h-2 rounded-full bg-emerald-600 shrink-0"></span>'}
      </button>
    </li>`).join('');
}

export function toast(text) {
  let box = document.getElementById('caps-toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'caps-toasts';
    box.className = 'fixed top-20 right-4 z-[80] flex flex-col gap-2 w-[calc(100vw-2rem)] max-w-xs pointer-events-none';
    document.body.appendChild(box);
  }
  const t = document.createElement('div');
  t.className = 'pointer-events-auto bg-white border border-emerald-200 shadow-xl rounded-xl px-4 py-3 text-xs text-slate-700 flex gap-2 items-start';
  t.innerHTML = `<span class="mt-0.5 w-2 h-2 rounded-full bg-emerald-600 shrink-0"></span><span>${esc(text)}</span>`;
  box.appendChild(t);
  setTimeout(() => { t.style.transition = 'opacity .4s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 450); }, 5000);
}

/* ---------- photos (stored in Firestore: reports/{id}/media/{mid}) ---------- */
export async function compressImage(file, max = 1000) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const sc = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  let q = 0.65, data = c.toDataURL('image/jpeg', q);
  while (data.length > 600000 && q > 0.3) { q -= 0.1; data = c.toDataURL('image/jpeg', q); }
  return data;
}

const mediaCache = new Map();
const mediaBusy = new Set();
const gridHTML = (items) => {
  const n = items.length;
  return `<div class="mt-3 grid gap-2 ${n > 1 ? 'grid-cols-2' : 'grid-cols-1'}">` + items.map((x, i) =>
    `<div class="rounded-xl overflow-hidden bg-slate-100 border border-slate-200 ${n > 2 && i === 0 ? 'col-span-2' : ''}">
       <img src="${x.data}" alt="Report photo" onclick="openLightbox(this.src)" class="w-full max-h-96 object-cover cursor-zoom-in"></div>`).join('') + '</div>';
};
export function mediaHTML(rep) {
  if (!rep.mediaCount) return '';
  const c = mediaCache.get(rep.id);
  return `<div data-media-for="${esc(rep.id)}" data-count="${Number(rep.mediaCount)}">${c ? gridHTML(c) : '<div class="mt-3 h-24 rounded-xl bg-slate-100 animate-pulse"></div>'}</div>`;
}
async function fetchMedia(id, count) {
  for (let a = 0; a < 5; a++) {
    try {
      const snap = await getDocs(collection(db, 'reports', id, 'media'));
      const items = snap.docs.map(d => ({ id: d.id, ...d.data() })).sort((x, y) => (x.order || 0) - (y.order || 0));
      if (items.length >= count || a === 4) {
        if (items.length) mediaCache.set(id, items);
        document.querySelectorAll(`[data-media-for="${id}"]`).forEach(el => { el.innerHTML = items.length ? gridHTML(items) : ''; });
        return;
      }
    } catch (e) { console.error('media load', e); }
    await new Promise(r => setTimeout(r, 1200));   // the author may still be uploading
  }
}
export function hydrateMedia() {
  document.querySelectorAll('[data-media-for]').forEach(el => {
    const id = el.dataset.mediaFor;
    if (mediaCache.has(id) || mediaBusy.has(id)) return;
    mediaBusy.add(id);
    fetchMedia(id, Number(el.dataset.count)).finally(() => mediaBusy.delete(id));
  });
}
export async function deleteReportMedia(reportId) {
  const snap = await getDocs(collection(db, 'reports', reportId, 'media'));
  const b = writeBatch(db);
  snap.docs.forEach(d => b.delete(d.ref));
  if (!snap.empty) await b.commit();
  mediaCache.delete(reportId);
}

window.openLightbox = (src) => {
  if (!src) return;
  const d = document.createElement('div');
  d.className = 'fixed inset-0 z-[90] bg-black/90 flex items-center justify-center p-4';
  d.innerHTML = `<img src="${src}" class="max-w-full max-h-full object-contain">`;
  d.onclick = () => d.remove();
  document.body.appendChild(d);
};

// Returning admin: show the admin menu immediately, no flash of the resident menu
try { if (localStorage.getItem('capsIsAdmin') === '1' && !/admin\.html$/.test(location.pathname)) applyAdminNav(); } catch (e) {}
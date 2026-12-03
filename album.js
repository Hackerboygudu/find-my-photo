import { $, h, api, ApiError, ICONS, toast, fmtDate, fmtBytes, num, confirmDialog } from './common.js';

const token = (location.pathname.match(/^\/a\/([A-Za-z0-9_-]+)/) || [])[1] || '';
const app = $('#app');
const BASE = `/api/public/albums/${token}`;

// ---- tiny safe wrapper around sessionStorage (can throw in private mode)
const store = {
  get: (k) => { try { return sessionStorage.getItem(`ep:${token}:${k}`); } catch { return null; } },
  set: (k, v) => { try { sessionStorage.setItem(`ep:${token}:${k}`, v); } catch { /* ignore */ } },
  del: (k) => { try { sessionStorage.removeItem(`ep:${token}:${k}`); } catch { /* ignore */ } },
};
const accessHeaders = () => (store.get('access') ? { 'X-Album-Access': store.get('access') } : {});
const sessionHeaders = () => ({ 'X-Guest-Session': store.get('session') || '' });

let album = null;
let state = { photos: [], page: 0, total: 0, done: false, loading: false, selected: new Set(), me: null };
let io = null;

const svg = (name, cls) => { const s = h('span', { class: cls || '' }); s.innerHTML = ICONS[name]; return s.firstChild; };
const setTitle = (t) => { document.title = t; };
const mount = (...nodes) => { io?.disconnect(); app.replaceChildren(...nodes); window.scrollTo(0, 0); };
const namesEl = () => h('h1', { class: 'names' }, album.brideName, h('em', { text: '&' }), album.groomName);

// ------------------------------------------------------------------ boot
async function boot() {
  if (!token) return unavailable();
  try {
    album = await api(BASE, { headers: accessHeaders() });
  } catch (err) {
    return unavailable(err.status === 429 ? 'Too many requests. Please try again in a moment.' : null);
  }
  setTitle(`${album.brideName} & ${album.groomName} | ENGINEERS PHOTOGRAPHY`);
  if (album.passcodeRequired && !album.unlocked) return passcodeScreen();

  if (store.get('session')) {
    try {
      state.me = await api('/api/public/session/me', { headers: sessionHeaders() });
      return resultsScreen();
    } catch { store.del('session'); }
  }
  landing();
}

function unavailable(msg) {
  mount(h('div', { class: 'center-card' }, h('div', { class: 'card' },
    h('div', { class: 'eyebrow', text: 'ENGINEERS PHOTOGRAPHY' }),
    h('h1', { text: 'Album unavailable' }),
    h('p', { text: msg || 'This album link is no longer active. Please check with the photographer or scan the latest QR code.' }),
    h('a', { class: 'btn btn-dark', href: '/', text: 'Go to homepage' }))));
}

function passcodeScreen() {
  const err = h('div', { class: 'alert alert-err hidden', role: 'alert' });
  const input = h('input', { class: 'input', type: 'password', placeholder: 'Album passcode', autocomplete: 'off', 'aria-label': 'Album passcode' });
  const btn = h('button', { class: 'btn btn-dark', type: 'submit', text: 'Unlock album', style: 'width:100%' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.classList.add('hidden'); btn.disabled = true;
    try {
      const r = await api(`${BASE}/unlock`, { method: 'POST', body: { passcode: input.value } });
      if (r.accessToken) store.set('access', r.accessToken);
      boot();
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); btn.disabled = false; input.select(); }
  } }, err, h('div', { class: 'field' }, input), btn);
  mount(h('div', { class: 'center-card' }, h('div', { class: 'card' },
    h('div', { class: 'eyebrow', text: 'Private album' }),
    h('h1', { text: `${album.brideName} & ${album.groomName}` }),
    h('p', { text: 'This album is protected. Enter the passcode shared by the family or photographer.' }), form)));
  input.focus();
}

// ------------------------------------------------------------------ landing
function landing() {
  const bg = h('div', { class: `landing-bg${album.coverUrl ? '' : ' plain'}` });
  if (album.coverUrl) bg.style.backgroundImage = `url("${album.coverUrl}")`;
  const meta = [fmtDate(album.eventDate), album.venue].filter(Boolean).join('  ·  ');
  mount(h('div', { class: 'landing' }, bg, h('div', { class: 'landing-shade' }),
    h('div', { class: 'wrap' }, h('div', { class: 'topbar' }, h('a', { class: 'brand light', href: '/', text: 'ENGINEERS PHOTOGRAPHY' }))),
    h('div', { class: 'wrap landing-body' },
      h('p', { class: 'eyebrow', text: 'Wedding photo album' }),
      namesEl(),
      meta && h('p', { class: 'event-meta', text: meta }),
      album.description && h('p', { class: 'desc', text: album.description }),
      h('div', { class: 'cta-stack' },
        album.photoCount > 0
          ? h('button', { class: 'btn btn-gold', onclick: openFinder, text: 'Find My Photos' })
          : h('div', { class: 'pill', text: album.pendingCount > 0 ? 'Photos are being prepared. Please check back soon.' : 'Photos will appear here soon.' }),
        album.photoCount > 0 && h('span', { class: 'pill', text: `${num(album.photoCount)} photos${album.pendingCount ? ` · ${num(album.pendingCount)} still processing` : ''}` }))),
    h('div', { class: 'landing-foot', text: 'Scan. Upload your selfie. Discover your moments.' })));
}

// ------------------------------------------------------------------ finder sheet (consent + selfie)
function openFinder() {
  const files = [];
  let urls = [];
  const consent = h('input', { type: 'checkbox', id: 'consent' });
  const retain = h('input', { type: 'checkbox', id: 'retain' });
  const thumbs = h('div', { class: 'selfies' });
  const err = h('div', { class: 'alert alert-err hidden', role: 'alert' });
  const go = h('button', { class: 'btn btn-gold', style: 'width:100%', disabled: true, text: 'Find my photos' });

  const camInput = h('input', { type: 'file', accept: 'image/*', capture: 'user', class: 'hidden' });
  const galInput = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/*', multiple: true, class: 'hidden' });

  const refresh = () => {
    urls.forEach((u) => URL.revokeObjectURL(u)); urls = [];
    thumbs.replaceChildren(...files.map((f, i) => {
      const u = URL.createObjectURL(f); urls.push(u);
      const rm = h('button', { type: 'button', 'aria-label': 'Remove selfie', onclick: () => { files.splice(i, 1); refresh(); } });
      rm.innerHTML = ICONS.close;
      return h('div', { class: 'selfie-thumb' }, h('img', { src: u, alt: 'Your selfie' }), rm);
    }));
    go.disabled = !(consent.checked && files.length);
  };
  const add = (list) => {
    for (const f of list) {
      if (!f.type.startsWith('image/')) { toast('Please choose an image file.', 'err'); continue; }
      if (f.size > 12 * 1024 * 1024) { toast('That photo is too large (max 12 MB).', 'err'); continue; }
      if (files.length >= 3) { toast('You can add up to 3 selfies.'); break; }
      files.push(f);
    }
    camInput.value = ''; galInput.value = '';
    refresh();
  };
  camInput.addEventListener('change', () => add([...camInput.files]));
  galInput.addEventListener('change', () => add([...galInput.files]));
  consent.addEventListener('change', refresh);

  const close = () => { urls.forEach((u) => URL.revokeObjectURL(u)); back.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  go.addEventListener('click', async () => {
    err.classList.add('hidden');
    go.disabled = true;
    const overlay = searchingOverlay();
    try {
      const fd = new FormData();
      fd.append('consent', 'true');
      fd.append('retain', retain.checked ? 'true' : 'false');
      files.forEach((f) => fd.append('selfie', f, f.name || 'selfie.jpg'));
      const r = await api(`${BASE}/search`, { method: 'POST', formData: fd, headers: accessHeaders() });
      store.set('session', r.sessionToken);
      overlay.remove();
      close();
      state.me = await api('/api/public/session/me', { headers: sessionHeaders() });
      (r.warnings || []).forEach((w) => toast(w));
      resultsScreen();
    } catch (ex) {
      overlay.remove();
      if (ex.code === 'PASSCODE_REQUIRED') { close(); store.del('access'); return boot(); }
      err.textContent = ex.message; err.classList.remove('hidden');
      go.disabled = !(consent.checked && files.length);
      back.querySelector('.sheet').scrollTo({ top: 0, behavior: 'smooth' });
    }
  });

  const back = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'sheetTitle' },
      h('h2', { id: 'sheetTitle', text: 'Find your photos' }),
      h('p', { class: 'help', text: 'Add a clear selfie and we will find every photo in this album that you appear in.' }),
      err,
      h('div', { class: 'pick-row' },
        h('button', { type: 'button', class: 'btn btn-dark', onclick: () => camInput.click() }, svg('camera'), 'Take selfie'),
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => galInput.click() }, svg('image'), 'From gallery')),
      camInput, galInput, thumbs,
      h('p', { class: 'tips', text: 'Tip: face the light, look straight at the camera, and remove sunglasses. Adding a second angle can improve results.' }),
      h('h3', { style: 'font-size:1.4rem;margin-top:6px', text: 'How facial matching works' }),
      h('ul', { class: 'how-list' },
        ...[
          'Your selfie is analysed on our secure server to create a numeric "face fingerprint". It is not a photo of you and cannot be turned back into one.',
          'That fingerprint is compared only with faces found in this wedding album.',
          'Your selfie image is deleted straight after matching - it is never saved.',
          `Your results stay available for ${album.sessionHours} hours, then everything is deleted automatically. You can delete it earlier at any time.`,
        ].map((t) => h('li', {}, svg('shield'), h('span', { text: t })))),
      h('label', { class: 'check', for: 'consent' }, consent,
        h('span', {}, 'I agree to my selfie being used for facial matching in this album.', h('small', { text: 'Required to continue.' }))),
      h('label', { class: 'check', for: 'retain' }, retain,
        h('span', {}, `Keep my face fingerprint for ${album.retainDays} days (optional)`, h('small', { text: 'Lets you come back and refresh your results later. Off by default.' }))),
      go,
      h('p', { class: 'help', style: 'text-align:center;margin:12px 0 0' }, h('button', { type: 'button', class: 'btn btn-sm', style: 'background:none;color:var(--muted);letter-spacing:.1em;text-transform:none', onclick: close, text: 'Cancel' }))));
  document.addEventListener('keydown', onKey);
  document.body.append(back);
}

function searchingOverlay() {
  const el = h('div', { class: 'searching', role: 'alert' }, h('div', {},
    h('div', { class: 'scanner' }),
    h('h2', { style: 'font-size:2rem', text: 'Finding your moments…' }),
    h('p', { class: 'help', text: 'Comparing your face with the album. This takes a few seconds.' })));
  document.body.append(el);
  return el;
}

// ------------------------------------------------------------------ results
function resultsScreen() {
  state = { ...state, photos: [], page: 0, total: state.me.total, done: false, loading: false, selected: new Set() };
  const me = state.me;
  const dlOn = me.downloadsEnabled;

  const title = h('div', { class: 'results-title' }, h('small', { text: `${me.album.brideName} & ${me.album.groomName}` }), h('span', { id: 'countText' }));
  const allBtn = dlOn && h('button', { class: 'btn btn-gold btn-sm', onclick: () => downloadZip(null, allBtn), id: 'allBtn' }, svg('download'), 'Download all (ZIP)');
  const selectBtn = h('button', { class: 'btn btn-ghost btn-sm', id: 'selBtn', onclick: toggleSelectAll, text: 'Select all' });
  const gallery = h('div', { class: 'gallery', id: 'gallery' });
  const sentinel = h('div', { class: 'sentinel', id: 'sentinel' }, h('span', { class: 'spinner dark' }));
  const banner = h('div', { class: 'banner', id: 'banner' });
  const emptyBox = h('div', { class: 'empty hidden', id: 'empty' });

  mount(
    h('div', { class: 'results-head' }, h('div', { class: 'wrap' }, title, h('div', { class: 'actions' }, selectBtn, allBtn))),
    h('main', { class: 'wrap' }, banner, emptyBox, gallery, sentinel,
      h('div', { class: 'privacy-foot' },
        `Your results expire ${new Date(me.expiresAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}. `,
        h('button', { onclick: deleteMyData, text: 'Delete my face-search data now' }),
        h('div', { style: 'margin-top:10px' }, h('button', { onclick: searchAgain, text: 'Search with a different selfie' })))));
  renderHeader();
  renderBanner();

  io = new IntersectionObserver((e) => { if (e[0].isIntersecting) loadMore(); }, { rootMargin: '900px' });
  io.observe(sentinel);
}

function renderHeader() {
  const t = $('#countText');
  if (!t) return;
  t.textContent = state.total ? `${num(state.total)} photo${state.total === 1 ? '' : 's'} found` : 'No photos found yet';
  $('#selBtn').textContent = state.selected.size && state.selected.size === state.photos.length && state.done ? 'Clear selection' : 'Select all';
  const all = $('#allBtn');
  if (all) all.classList.toggle('hidden', !state.total);
  $('#selBtn').classList.toggle('hidden', !state.total);
}

function renderBanner() {
  const b = $('#banner');
  if (!b) return;
  b.replaceChildren();
  const pending = state.me.pendingCount;
  if (pending > 0) {
    const retained = state.me.retain;
    b.append(h('div', { class: 'alert alert-info' },
      h('b', { text: 'The album is still being prepared. ' }),
      `${num(pending)} photo${pending === 1 ? ' is' : 's are'} still being processed, so more of your photos may appear soon. `,
      retained ? h('button', { class: 'btn btn-sm btn-ghost', style: 'margin-left:6px', onclick: refreshMatches, text: 'Check again' }) : 'Search again in a little while to include them.'));
  } else if (state.total) {
    b.append(h('div', { class: 'alert alert-ok', text: 'Your album is ready. Tap a photo to preview it, or download them all in original quality.' }));
  }
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  try {
    const r = await api(`/api/public/session/photos?page=${state.page + 1}&limit=48`, { headers: sessionHeaders() });
    state.page += 1;
    state.total = r.total;
    r.photos.forEach((p) => { state.photos.push(p); $('#gallery')?.append(tile(p, state.photos.length - 1)); });
    if (state.photos.length >= r.total || !r.photos.length) {
      state.done = true;
      $('#sentinel')?.classList.add('hidden');
      if (!r.total) showEmpty();
    }
    renderHeader();
  } catch (ex) {
    if (ex.code === 'SESSION_EXPIRED') return sessionExpired();
    toast(ex.message, 'err');
    state.done = true;
    $('#sentinel')?.classList.add('hidden');
  } finally { state.loading = false; }
}

function showEmpty() {
  const e = $('#empty');
  e.classList.remove('hidden');
  const pending = state.me.pendingCount > 0;
  e.replaceChildren(
    h('h2', { text: pending ? 'Still looking…' : 'We could not find you yet' }),
    h('p', { class: 'help', text: pending ? 'Some photos are still being processed. Please check again soon.' : 'Try again with a clearer, front-facing selfie in good light - adding a second selfie from a different angle often helps.' }),
    h('button', { class: 'btn btn-dark', onclick: searchAgain, text: 'Try another selfie' }));
}

function tile(p, index) {
  const sel = h('button', { class: 'sel', 'aria-label': 'Select photo', onclick: (e) => { e.stopPropagation(); toggleSelect(p.id, t); } });
  sel.innerHTML = ICONS.check;
  const t = h('figure', { class: `tile${state.selected.has(p.id) ? ' selected' : ''}`, onclick: () => openLightbox(index) },
    h('img', { src: p.thumbUrl, alt: 'Wedding photo', loading: 'lazy', decoding: 'async', width: p.width && p.height ? 640 : undefined, height: p.width && p.height ? Math.round((640 * p.height) / p.width) : undefined }),
    state.me.downloadsEnabled && sel);
  if (state.me.downloadsEnabled) {
    const dl = h('button', { class: 'dl', 'aria-label': 'Download original', onclick: (e) => { e.stopPropagation(); downloadOne(p); } });
    dl.innerHTML = ICONS.download;
    t.append(dl);
  }
  return t;
}

function toggleSelect(id, el) {
  if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
  el?.classList.toggle('selected', state.selected.has(id));
  renderSelbar();
  renderHeader();
}

function toggleSelectAll() {
  if (!state.me.downloadsEnabled) return toast('Downloads are turned off for this album.');
  const everything = state.selected.size && state.selected.size === state.photos.length;
  state.selected.clear();
  if (!everything) state.photos.forEach((p) => state.selected.add(p.id));
  $$tiles().forEach((el, i) => el.classList.toggle('selected', state.selected.has(state.photos[i]?.id)));
  renderSelbar();
  renderHeader();
}
const $$tiles = () => [...document.querySelectorAll('#gallery .tile')];

function renderSelbar() {
  $('.selbar')?.remove();
  if (!state.selected.size) return;
  const btn = h('button', { class: 'btn btn-gold btn-sm' }, svg('download'), `Download ${state.selected.size}`);
  btn.addEventListener('click', () => downloadZip([...state.selected], btn));
  document.body.append(h('div', { class: 'selbar' },
    h('span', { text: `${state.selected.size} selected` }),
    h('button', { class: 'link', onclick: () => { state.selected.clear(); $$tiles().forEach((x) => x.classList.remove('selected')); renderSelbar(); renderHeader(); }, text: 'Clear' }),
    btn));
}

// ------------------------------------------------------------------ downloads (always the ORIGINAL file)
function startDownload(url) {
  const a = h('a', { href: url, rel: 'noopener', download: '' });
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  setTimeout(() => a.remove(), 2000);
}

async function downloadOne(p, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/public/session/photos/${p.id}/download`, { method: 'POST', headers: sessionHeaders() });
    startDownload(r.url);
    toast('Downloading original photo…', 'ok');
  } catch (ex) {
    if (ex.code === 'SESSION_EXPIRED') return sessionExpired();
    toast(ex.message, 'err');
  } finally { if (btn) btn.disabled = false; }
}

async function downloadZip(ids, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/public/session/zip-link', { method: 'POST', body: { photoIds: ids }, headers: sessionHeaders() });
    const total = r.parts.reduce((s, x) => s + x.count, 0);
    toast(r.parts.length > 1
      ? `Your ${num(total)} photos (${fmtBytes(r.parts.reduce((s, x) => s + x.bytes, 0))}) are split into ${r.parts.length} ZIP files. Allow multiple downloads if your browser asks.`
      : `Preparing ZIP of ${num(total)} original photo${total === 1 ? '' : 's'}…`, 'ok');
    for (const part of r.parts) { startDownload(part.url); await new Promise((res) => setTimeout(res, 1500)); }
  } catch (ex) {
    if (ex.code === 'SESSION_EXPIRED') return sessionExpired();
    toast(ex.message, 'err');
  } finally { if (btn) btn.disabled = false; }
}

// ------------------------------------------------------------------ session actions
function sessionExpired() {
  store.del('session');
  toast('Your search session has expired. Please upload a selfie again.');
  landing();
}

async function searchAgain() {
  const ok = await confirmDialog({ title: 'Search with a different selfie?', message: 'Your current results will be cleared and you can try again.', confirmText: 'Continue' });
  if (!ok) return;
  api('/api/public/session', { method: 'DELETE', headers: sessionHeaders() }).catch(() => {});
  store.del('session');
  landing();
  openFinder();
}

async function deleteMyData() {
  const ok = await confirmDialog({
    title: 'Delete my face-search data?', danger: true, confirmText: 'Delete now',
    message: 'This removes your results, any saved face fingerprint and all pending download links for this album. You can always search again with a new selfie.',
  });
  if (!ok) return;
  try { await api('/api/public/session', { method: 'DELETE', headers: sessionHeaders() }); } catch { /* already gone */ }
  store.del('session');
  toast('Your face-search data has been deleted.', 'ok');
  landing();
}

async function refreshMatches() {
  try {
    await api('/api/public/session/refresh', { method: 'POST', headers: sessionHeaders() });
    state.me = await api('/api/public/session/me', { headers: sessionHeaders() });
    resultsScreen();
  } catch (ex) {
    if (ex.code === 'SESSION_EXPIRED') return sessionExpired();
    toast(ex.message, 'err');
  }
}

// ------------------------------------------------------------------ lightbox
function openLightbox(start) {
  let i = start;
  const img = h('img', { alt: 'Wedding photo preview', draggable: 'false' });
  const spin = h('span', { class: 'spinner' });
  const counter = h('small');
  const dlBtn = state.me.downloadsEnabled && h('button', { class: 'btn btn-gold btn-sm' }, svg('download'), 'Download original');
  const closeBtn = h('button', { class: 'lb-icon', 'aria-label': 'Close', onclick: close });
  closeBtn.innerHTML = ICONS.close;
  const mkNav = (cls, label, d, path) => {
    const b = h('button', { class: `lb-nav ${cls}`, 'aria-label': label, onclick: () => go(d) });
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
    return b;
  };
  const lb = h('div', { class: 'lb', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Photo preview' },
    h('div', { class: 'lb-top' }, counter, closeBtn),
    h('div', { class: 'lb-stage' }, spin, img, mkNav('prev', 'Previous photo', -1, 'M15 5l-7 7 7 7'), mkNav('next', 'Next photo', 1, 'M9 5l7 7-7 7')),
    h('div', { class: 'lb-bottom' }, dlBtn));

  function show() {
    const p = state.photos[i];
    counter.textContent = `${i + 1} / ${num(state.total)}`;
    spin.classList.remove('hidden');
    img.style.opacity = '.3';
    img.onload = () => { img.style.opacity = '1'; spin.classList.add('hidden'); };
    img.onerror = () => { img.src = p.thumbUrl; };
    img.src = p.previewUrl;
    // warm the neighbours
    [state.photos[i + 1], state.photos[i - 1]].forEach((n) => { if (n) new Image().src = n.previewUrl; });
    if (dlBtn) dlBtn.onclick = () => downloadOne(p, dlBtn);
  }
  async function go(d) {
    const n = i + d;
    if (n < 0) return;
    if (n >= state.photos.length) {
      if (!state.done) { await loadMore(); }
      if (n >= state.photos.length) return;
    }
    i = n; show();
  }
  function close() { lb.remove(); document.removeEventListener('keydown', onKey); document.body.style.overflow = ''; }
  function onKey(e) {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
  }
  let sx = 0;
  lb.addEventListener('touchstart', (e) => { sx = e.changedTouches[0].clientX; }, { passive: true });
  lb.addEventListener('touchend', (e) => { const dx = e.changedTouches[0].clientX - sx; if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1); }, { passive: true });
  document.addEventListener('keydown', onKey);
  document.body.style.overflow = 'hidden';
  document.body.append(lb);
  show();
}

boot();

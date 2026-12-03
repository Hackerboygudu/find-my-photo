import {
  $, $$, h, api, ApiError, toast, fmtBytes, fmtDate, fmtDateTime, num, confirmDialog, openModal, ICONS,
} from './common.js';

const view = $('#view');
$('#sideBtn').innerHTML = ICONS.menu;
$('#sideBtn').addEventListener('click', () => $('#side').classList.toggle('open'));
$('#sideNav').addEventListener('click', () => $('#side').classList.remove('open'));

// ---------------------------------------------------------------- API wrapper (adds CSRF header, handles expiry)
async function adm(path, opts = {}) {
  try {
    return await api(`/api/admin${path}`, { ...opts, headers: { 'X-Requested-With': 'ep-admin', ...(opts.headers || {}) } });
  } catch (err) {
    if (err.status === 401 && err.code === 'UNAUTHENTICATED') { location.replace('/admin/login'); }
    throw err;
  }
}
const fail = (err) => { if (err?.code !== 'UNAUTHENTICATED') toast(err?.message || 'Something went wrong.', 'err'); };

$('#logout').addEventListener('click', async () => {
  await adm('/logout', { method: 'POST' }).catch(() => {});
  location.replace('/admin/login');
});

// ---------------------------------------------------------------- router
let cleanup = null; // called when leaving a view (stops polling etc.)
const routes = [
  [/^#\/?$/, 'home', renderHome],
  [/^#\/albums$/, 'albums', renderAlbums],
  [/^#\/albums\/([0-9a-f-]{36})(?:\/(\w+))?$/, 'albums', renderAlbum],
  [/^#\/messages$/, 'messages', renderMessages],
  [/^#\/settings$/, 'settings', renderSettings],
];

async function route() {
  cleanup?.(); cleanup = null;
  const hash = location.hash || '#/';
  let matched = null;
  for (const [re, name, fn] of routes) { const m = hash.match(re); if (m) { matched = { name, fn, m }; break; } }
  if (!matched) { location.hash = '#/'; return; }
  $$('#sideNav a').forEach((a) => a.classList.toggle('active', a.dataset.route === matched.name));
  view.replaceChildren(h('div', { class: 'boot' }, h('span', { class: 'spinner dark' })));
  try {
    const c = await matched.fn(...matched.m.slice(1));
    if (typeof c === 'function') cleanup = c;
  } catch (err) {
    fail(err);
    view.replaceChildren(h('div', { class: 'panel' }, h('h2', { text: 'Could not load this page' }), h('p', { text: err.message || '' }), h('button', { class: 'btn btn-dark btn-sm', onclick: route, text: 'Try again' })));
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

async function refreshUnread() {
  try { const s = await adm('/stats'); const b = $('#unread'); b.textContent = s.unread; b.classList.toggle('hidden', !s.unread); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- helpers
const statusTag = (a) => {
  const c = a.counts;
  if (!a.accessEnabled) return h('span', { class: 'tag off', text: 'Access off' });
  if (c.uploading + c.processing > 0) return h('span', { class: 'tag warn', text: `Processing ${num(c.processing + c.uploading)}` });
  if (c.failed > 0) return h('span', { class: 'tag bad', text: `${c.failed} failed` });
  if (c.ready > 0) return h('span', { class: 'tag ok', text: 'Ready' });
  return h('span', { class: 'tag', text: 'Empty' });
};
const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const field = (label, input, help) => h('div', { class: 'field' }, h('label', { text: label }), input, help && h('div', { class: 'help', text: help }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function setView(...nodes) { view.replaceChildren(...nodes); }

// ---------------------------------------------------------------- overview
async function renderHome() {
  const [s, { albums }] = await Promise.all([adm('/stats'), adm('/albums')]);
  refreshUnread();
  const stat = (v, l) => h('div', { class: 'stat' }, h('b', { text: v }), h('span', { text: l }));
  setView(
    h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow', text: 'Dashboard' }), h('h1', { text: 'Overview' })),
      h('button', { class: 'btn btn-gold', onclick: () => newAlbumModal(), text: '+ New wedding album' })),
    h('div', { class: 'stats' },
      stat(num(s.albums), 'Albums'), stat(num(s.ready), 'Photos ready'), stat(num(s.processing), 'Processing'),
      stat(fmtBytes(s.bytes), 'Storage used'), stat(num(s.faces), 'Faces indexed'), stat(num(s.unread), 'New messages')),
    s.failed > 0 && h('div', { class: 'alert alert-err', text: `${num(s.failed)} photo(s) failed processing. Open the album and choose "Retry failed".` }),
    h('div', { class: 'page-head' }, h('h2', { style: 'margin:0', text: 'Recent albums' }), h('a', { class: 'crumb', href: '#/albums', text: 'View all →' })),
    albumsGrid(albums.slice(0, 6)));
}

function albumsGrid(albums) {
  if (!albums.length) return h('div', { class: 'panel', style: 'text-align:center' }, h('h2', { text: 'No albums yet' }), h('p', { class: 'muted', text: 'Create your first wedding album to start uploading photos.' }), h('button', { class: 'btn btn-gold', onclick: () => newAlbumModal(), text: 'Create album' }));
  return h('div', { class: 'albums-grid' }, albums.map((a) => h('a', { class: 'acard', href: `#/albums/${a.id}` },
    h('div', { class: 'cover' }, a.coverUrl && h('img', { src: a.coverUrl, alt: '', loading: 'lazy' }), h('span', { class: 'tag', style: 'position:absolute;top:10px;left:10px' }, statusTag(a).textContent)),
    h('div', { class: 'body' }, h('h3', { text: `${a.brideName} & ${a.groomName}` }),
      h('small', { text: [a.title, fmtDate(a.eventDate)].filter(Boolean).join(' · ') }),
      h('div', { class: 'mini muted', style: 'margin-top:8px', text: `${num(a.counts.ready)} photos · ${fmtBytes(a.counts.bytes)} · ${a.qr.scans} scans` })))));
}

// ---------------------------------------------------------------- albums list + create
async function renderAlbums() {
  const { albums } = await adm('/albums');
  setView(
    h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow', text: 'Weddings' }), h('h1', { text: 'Albums' })),
      h('button', { class: 'btn btn-gold', onclick: () => newAlbumModal(), text: '+ New wedding album' })),
    albumsGrid(albums));
}

function albumForm(a = {}) {
  const f = {
    title: h('input', { class: 'input', value: a.title || '', maxlength: 140, placeholder: 'e.g. Priya & Arjun - Wedding', required: true }),
    bride: h('input', { class: 'input', value: a.brideName || '', maxlength: 80, required: true }),
    groom: h('input', { class: 'input', value: a.groomName || '', maxlength: 80, required: true }),
    date: h('input', { class: 'input', type: 'date', value: a.eventDate || '' }),
    venue: h('input', { class: 'input', value: a.venue || '', maxlength: 200, placeholder: 'Venue / city' }),
    desc: h('textarea', { class: 'textarea', maxlength: 2000, placeholder: 'A short welcome message or event details shown to guests' }, a.description || ''),
  };
  const el = h('div', {},
    field('Album name', f.title),
    h('div', { class: 'grid2' }, field("Bride's name", f.bride), field("Groom's name", f.groom)),
    h('div', { class: 'grid2' }, field('Wedding date', f.date), field('Venue', f.venue)),
    field('Event details', f.desc));
  const value = () => ({ title: f.title.value.trim(), brideName: f.bride.value.trim(), groomName: f.groom.value.trim(), eventDate: f.date.value || '', venue: f.venue.value.trim(), description: f.desc.value.trim() });
  const valid = () => value().title && value().brideName && value().groomName;
  // Auto-suggest the album name
  const suggest = () => { if (!a.id && !f.title.dataset.touched) f.title.value = f.bride.value && f.groom.value ? `${f.bride.value.trim()} & ${f.groom.value.trim()} - Wedding` : ''; };
  f.title.addEventListener('input', () => { f.title.dataset.touched = '1'; });
  f.bride.addEventListener('input', suggest); f.groom.addEventListener('input', suggest);
  return { el, value, valid };
}

function newAlbumModal() {
  const form = albumForm();
  const err = h('div', { class: 'alert alert-err hidden' });
  const btn = h('button', { class: 'btn btn-gold btn-sm', text: 'Create album' });
  let close;
  btn.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!form.valid()) { err.textContent = 'Please fill in the album name and both names.'; err.classList.remove('hidden'); return; }
    btn.disabled = true;
    try {
      const { album } = await adm('/albums', { method: 'POST', body: form.value() });
      close(); toast('Album created. Now upload the photos.', 'ok');
      location.hash = `#/albums/${album.id}/upload`;
    } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); btn.disabled = false; }
  });
  close = openModal(h('div', { class: 'modal' }, h('h3', { text: 'New wedding album' }), err, form.el,
    h('div', { class: 'modal-actions' }, h('button', { class: 'btn btn-ghost btn-sm', onclick: () => close(), text: 'Cancel' }), btn)));
}

// ---------------------------------------------------------------- single album
async function renderAlbum(id, tab = 'photos') {
  if (!['photos', 'upload', 'qr', 'details'].includes(tab)) tab = 'photos';
  let album = (await adm(`/albums/${id}`)).album;
  let alive = true;
  let timer = null;
  let uploader = null;
  const photoState = { page: 1, status: '', selected: new Set(), data: null };

  const headBox = h('div');
  const body = h('div');
  const tabs = h('div', { class: 'tabs', role: 'tablist' }, [['photos', 'Photos'], ['upload', 'Upload'], ['qr', 'QR code & sharing'], ['details', 'Details & access']].map(([k, label]) =>
    h('button', { class: k === tab ? 'active' : '', role: 'tab', onclick: () => { if (uploader?.running) { toast('Uploading in progress - stay on this tab until it finishes.', 'err'); return; } location.hash = `#/albums/${id}/${k}`; }, text: label })));
  setView(h('a', { class: 'crumb', href: '#/albums', text: '← All albums' }), headBox, tabs, body);

  function renderHead() {
    const c = album.counts;
    const busy = c.processing + c.uploading;
    const pct = c.total ? Math.round(((c.ready + c.failed) / c.total) * 100) : 0;
    headBox.replaceChildren(
      h('div', { class: 'page-head', style: 'margin-top:10px' },
        h('div', {}, h('p', { class: 'eyebrow', text: [fmtDate(album.eventDate), album.venue].filter(Boolean).join(' · ') || album.title }), h('h1', { text: `${album.brideName} & ${album.groomName}` })),
        h('div', {}, statusTag(album))),
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', { text: num(c.ready) }), h('span', { text: 'Photos ready' })),
        h('div', { class: 'stat' }, h('b', { text: num(busy) }), h('span', { text: 'Processing' })),
        h('div', { class: 'stat' }, h('b', { text: num(c.faces) }), h('span', { text: 'Faces indexed' })),
        h('div', { class: 'stat' }, h('b', { text: fmtBytes(c.bytes) }), h('span', { text: 'Storage' })),
        h('div', { class: 'stat' }, h('b', { text: num(album.qr.scans) }), h('span', { text: 'QR scans' }))),
      busy > 0 && h('div', { class: 'panel pbox' },
        h('div', { class: 'row' }, h('span', { text: `AI is processing your photos: ${num(c.ready + c.failed)} of ${num(c.total)} done` }), h('span', { text: `${pct}%` })),
        h('div', { class: 'progress' }, h('i', { style: `width:${pct}%` }))),
      busy === 0 && c.ready > 0 && !uploader?.running && h('div', { class: 'alert alert-ok', text: `Album ready: ${num(c.ready)} photos processed and searchable.${c.failed ? ` ${c.failed} failed.` : ''}` }));
  }

  async function reloadAlbum() {
    album = (await adm(`/albums/${id}`)).album;
    renderHead();
  }

  function poll() {
    clearTimeout(timer);
    if (!alive) return;
    timer = setTimeout(async () => {
      try {
        const before = album.counts.processing + album.counts.uploading;
        await reloadAlbum();
        const after = album.counts.processing + album.counts.uploading;
        if (tab === 'photos' && (before > 0 || after > 0)) await loadPhotos(true);
        if (before > 0 && after === 0) toast('All photos are processed. The album is ready!', 'ok');
      } catch (e) { if (e.code === 'UNAUTHENTICATED') return; }
      poll();
    }, 4000);
  }

  // ---------------- photos tab
  const grid = h('div', { class: 'pgrid' });
  const pager = h('div', { class: 'pager' });
  const bulk = h('div', { class: 'toolbar' });

  async function loadPhotos(silent) {
    const qs = new URLSearchParams({ page: photoState.page, limit: 60, status: photoState.status });
    const data = await adm(`/albums/${id}/photos?${qs}`);
    photoState.data = data;
    if (!data.photos.length && photoState.page > 1) { photoState.page -= 1; return loadPhotos(silent); }
    grid.replaceChildren(...data.photos.map(photoTile));
    if (!data.photos.length) grid.replaceChildren(h('p', { class: 'muted', text: photoState.status ? 'No photos with this status.' : 'No photos yet. Use the Upload tab to add some.' }));
    const pages = Math.max(1, Math.ceil(data.total / data.limit));
    pager.replaceChildren(
      h('button', { class: 'btn btn-ghost btn-sm', disabled: photoState.page <= 1, onclick: () => { photoState.page -= 1; loadPhotos(); }, text: '← Prev' }),
      h('span', { class: 'mini muted', text: `Page ${photoState.page} of ${pages} · ${num(data.total)} photos` }),
      h('button', { class: 'btn btn-ghost btn-sm', disabled: photoState.page >= pages, onclick: () => { photoState.page += 1; loadPhotos(); }, text: 'Next →' }));
    renderBulk();
  }

  function photoTile(p) {
    const tagCls = { ready: 'ok', failed: 'bad', duplicate: 'off' }[p.status] || 'warn';
    const ck = h('input', { type: 'checkbox', class: 'ck', checked: photoState.selected.has(p.id), 'aria-label': `Select ${p.name}` });
    const el = h('div', { class: `ph${photoState.selected.has(p.id) ? ' sel' : ''}`, title: p.name, onclick: () => photoModal(p) },
      p.thumbUrl ? h('img', { src: p.thumbUrl, alt: p.name, loading: 'lazy' }) : h('div', { class: 'ph-ph', text: p.status === 'failed' ? 'Failed' : p.name }),
      ck, p.status !== 'ready' && h('span', { class: `tag ${tagCls} st`, text: p.status === 'uploading' ? 'uploading' : p.status === 'queued' ? 'queued' : p.status }),
      p.status === 'ready' && h('span', { class: 'faces', text: `${p.faces} face${p.faces === 1 ? '' : 's'}` }),
      p.isCover && h('span', { class: 'tag cover-flag', text: 'Cover' }));
    ck.addEventListener('click', (e) => { e.stopPropagation(); if (ck.checked) photoState.selected.add(p.id); else photoState.selected.delete(p.id); el.classList.toggle('sel', ck.checked); renderBulk(); });
    return el;
  }

  function renderBulk() {
    const c = album.counts;
    const n = photoState.selected.size;
    bulk.replaceChildren(
      h('select', { class: 'select', style: 'width:auto', 'aria-label': 'Filter photos', onchange: (e) => { photoState.status = e.target.value; photoState.page = 1; loadPhotos(); } },
        [['', 'All photos'], ['ready', 'Ready'], ['processing', 'Processing'], ['failed', `Failed${c.failed ? ` (${c.failed})` : ''}`], ['duplicate', `Duplicates${c.duplicates ? ` (${c.duplicates})` : ''}`]].map(([v, l]) => h('option', { value: v, selected: v === photoState.status, text: l }))),
      h('div', { class: 'grow' }),
      c.failed > 0 && h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { const r = await adm(`/albums/${id}/photos/retry-failed`, { method: 'POST' }).catch(fail); if (r) { toast(`${r.requeued} photo(s) queued again.`, 'ok'); await reloadAlbum(); loadPhotos(); poll(); } }, text: 'Retry failed' }),
      c.duplicates > 0 && h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { if (!await confirmDialog({ title: 'Remove duplicates?', message: 'Duplicate uploads are skipped from the album. This deletes their files.', confirmText: 'Remove', danger: true })) return; const r = await adm(`/albums/${id}/photos/delete-duplicates`, { method: 'POST' }).catch(fail); if (r) { toast(`${r.deleted} duplicate(s) removed.`, 'ok'); await reloadAlbum(); loadPhotos(); } }, text: 'Remove duplicates' }),
      h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { const all = photoState.data?.photos || []; const everything = all.length && all.every((p) => photoState.selected.has(p.id)); all.forEach((p) => (everything ? photoState.selected.delete(p.id) : photoState.selected.add(p.id))); loadPhotos(); }, text: 'Select page' }),
      n > 0 && h('button', { class: 'btn btn-danger btn-sm', onclick: () => deleteSelected(), text: `Delete ${n} selected` }));
  }

  async function deleteSelected() {
    const ids = [...photoState.selected];
    if (!await confirmDialog({ title: `Delete ${ids.length} photo${ids.length === 1 ? '' : 's'}?`, message: 'The original files, thumbnails and face data will be permanently removed. This cannot be undone.', confirmText: 'Delete', danger: true })) return;
    try { const r = await adm(`/albums/${id}/photos/delete`, { method: 'POST', body: { photoIds: ids } }); photoState.selected.clear(); toast(`${r.deleted} photo(s) deleted.`, 'ok'); await reloadAlbum(); await loadPhotos(); } catch (e) { fail(e); }
  }

  function photoModal(p) {
    let close;
    const fileInput = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp', class: 'hidden' });
    const bar = h('div', { class: 'progress hidden', style: 'margin-top:12px' }, h('i'));
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files[0]; if (!f) return;
      bar.classList.remove('hidden');
      try {
        const pre = await adm(`/albums/${id}/photos/${p.id}/replace/presign`, { method: 'POST', body: { name: f.name, size: f.size } });
        await putFile(pre.url, f, pre.contentType, (loaded) => { bar.firstChild.style.width = `${Math.round((loaded / f.size) * 100)}%`; });
        await adm(`/albums/${id}/photos/${p.id}/replace/complete`, { method: 'POST' });
        close(); toast('Photo replaced. Faces are being re-indexed.', 'ok'); await reloadAlbum(); await loadPhotos(); poll();
      } catch (e) { bar.classList.add('hidden'); fail(e); }
    });
    close = openModal(h('div', { class: 'modal' },
      h('h3', { text: p.name }),
      p.thumbUrl && h('img', { src: p.thumbUrl, alt: p.name, style: 'width:100%;max-height:320px;object-fit:contain;background:var(--cream);border-radius:12px;margin-bottom:12px' }),
      h('p', { class: 'mini muted', text: [p.status, fmtBytes(p.size), p.width ? `${p.width}×${p.height}` : '', p.status === 'ready' ? `${p.faces} faces` : ''].filter(Boolean).join(' · ') }),
      p.error && h('div', { class: 'alert alert-err', text: p.error }),
      bar, fileInput,
      h('div', { class: 'modal-actions', style: 'justify-content:space-between' },
        h('div', { class: 'btnrow' },
          p.status === 'ready' && !p.isCover && h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { try { await adm(`/albums/${id}`, { method: 'PATCH', body: { coverPhotoId: p.id } }); close(); toast('Cover photo updated.', 'ok'); await reloadAlbum(); loadPhotos(); } catch (e) { fail(e); } }, text: 'Set as cover' }),
          ['ready', 'failed', 'duplicate'].includes(p.status) && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => fileInput.click(), text: 'Replace file' }),
          h('button', { class: 'btn btn-danger btn-sm', onclick: async () => { if (!await confirmDialog({ title: 'Delete this photo?', message: 'The original and all derived files will be permanently removed.', confirmText: 'Delete', danger: true })) return; try { await adm(`/albums/${id}/photos/${p.id}`, { method: 'DELETE' }); photoState.selected.delete(p.id); close(); toast('Photo deleted.', 'ok'); await reloadAlbum(); loadPhotos(); } catch (e) { fail(e); } }, text: 'Delete' })),
        h('button', { class: 'btn btn-dark btn-sm', onclick: () => close(), text: 'Close' }))));
  }

  // ---------------- upload tab
  function uploadTab() {
    uploader = uploader || new Uploader(id, () => { reloadAlbum(); poll(); });
    const dropEl = h('div', { class: 'drop' });
    const fileIn = h('input', { type: 'file', multiple: true, accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp', class: 'hidden' });
    const dirIn = h('input', { type: 'file', multiple: true, webkitdirectory: true, class: 'hidden' });
    const status = h('div');
    const addFiles = (list) => { uploader.add([...list]); draw(); };
    fileIn.addEventListener('change', () => { addFiles(fileIn.files); fileIn.value = ''; });
    dirIn.addEventListener('change', () => { addFiles(dirIn.files); dirIn.value = ''; });
    ['dragenter', 'dragover'].forEach((ev) => dropEl.addEventListener(ev, (e) => { e.preventDefault(); dropEl.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((ev) => dropEl.addEventListener(ev, (e) => { e.preventDefault(); dropEl.classList.remove('over'); }));
    dropEl.addEventListener('drop', async (e) => { addFiles(await filesFromDrop(e.dataTransfer)); });

    function draw() {
      const u = uploader;
      dropEl.replaceChildren(
        h('h3', { text: 'Drop wedding photos here' }),
        h('p', { class: 'muted', text: 'JPG, JPEG, PNG or WebP. Thousands at once is fine - originals upload straight to private cloud storage.' }),
        h('div', { class: 'btns' },
          h('button', { class: 'btn btn-dark btn-sm', onclick: () => fileIn.click(), disabled: u.running, text: 'Choose photos' }),
          h('button', { class: 'btn btn-ghost btn-sm', onclick: () => dirIn.click(), disabled: u.running, text: 'Choose a folder' })),
        fileIn, dirIn);
      const total = u.items.length;
      const done = u.items.filter((i) => i.state === 'done').length;
      const errs = u.items.filter((i) => i.state === 'error');
      const pending = u.items.filter((i) => i.state === 'pending').length;
      const pct = u.totalBytes ? Math.round((u.loadedBytes() / u.totalBytes) * 100) : 0;
      status.replaceChildren(
        u.skipped.length > 0 && h('div', { class: 'alert alert-info', text: `${u.skipped.length} file(s) skipped (not JPG, JPEG, PNG or WebP).` }),
        total > 0 && h('div', { class: 'panel pbox', style: 'margin-top:16px' },
          h('div', { class: 'row' },
            h('span', { text: u.running ? `Uploading… ${num(done)} of ${num(total)} files (${fmtBytes(u.loadedBytes())} of ${fmtBytes(u.totalBytes)})` : pending ? `${num(total)} files ready to upload (${fmtBytes(u.totalBytes)})` : `Finished: ${num(done)} of ${num(total)} uploaded${errs.length ? `, ${errs.length} failed` : ''}` }),
            h('span', { text: `${pct}%` })),
          h('div', { class: 'progress' }, h('i', { style: `width:${pct}%` })),
          h('div', { class: 'btnrow', style: 'margin-top:14px' },
            pending > 0 && !u.running && h('button', { class: 'btn btn-gold btn-sm', onclick: () => { u.start(draw); draw(); }, text: `Start upload (${num(pending)})` }),
            u.running && h('button', { class: 'btn btn-danger btn-sm', onclick: () => { u.cancel(); draw(); }, text: 'Cancel' }),
            errs.length > 0 && !u.running && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { u.retryFailed(); u.start(draw); draw(); }, text: `Retry ${errs.length} failed` }),
            !u.running && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => { u.clear(); draw(); }, text: 'Clear list' })),
          errs.length > 0 && h('div', { class: 'uplist' }, errs.slice(0, 200).map((i) => h('div', {}, h('span', { text: i.file.name }), h('span', { class: 'e', text: i.error })))),
          done > 0 && !u.running && pending === 0 && h('p', { class: 'help', style: 'margin:12px 0 0', text: 'Upload complete. The AI is now detecting and indexing faces in the background - you can leave this page; progress is shown at the top of the album.' })));
    }
    u_redraw = draw;
    draw();
    return h('div', {}, dropEl, status);
  }
  let u_redraw = null;

  // ---------------- QR tab
  function qrTab() {
    const q = album.qr;
    const wrap = h('div', { class: 'panel' }, h('h2', { text: 'QR code & sharing' }));
    if (!q.active) {
      wrap.append(h('p', { class: 'muted', text: 'The QR code is disabled. Guests cannot open this album until you generate a new code.' }),
        h('button', { class: 'btn btn-gold', onclick: regenerate, text: 'Generate new QR code' }));
      return wrap;
    }
    const link = h('input', { class: 'input', readonly: true, value: q.url, 'aria-label': 'Album link' });
    const base = `/api/admin/albums/${id}`;
    wrap.append(h('div', { class: 'qrbox' },
      h('img', { src: `${base}/qr.png?size=640&v=${q.token}`, alt: 'Album QR code' }),
      h('div', {},
        h('p', { class: 'muted', text: 'Guests scan this code to open the album. It stays valid no matter how many photos you add.' }),
        h('label', { class: 'mini muted', text: 'Album link' }),
        h('div', { class: 'copyrow' }, link, h('button', { class: 'btn btn-dark btn-sm', onclick: async () => { try { await navigator.clipboard.writeText(q.url); } catch { link.select(); document.execCommand('copy'); } toast('Link copied.', 'ok'); }, text: 'Copy' })),
        h('div', { class: 'btnrow' },
          h('a', { class: 'btn btn-gold btn-sm', href: `${base}/qr.png?size=2400&download=1`, text: 'Download PNG' }),
          h('a', { class: 'btn btn-gold btn-sm', href: `${base}/qr.pdf`, text: 'Download printable PDF' }),
          h('a', { class: 'btn btn-ghost btn-sm', href: q.url, target: '_blank', rel: 'noopener', text: 'Open guest page' }),
          navigator.share && h('button', { class: 'btn btn-ghost btn-sm', onclick: () => navigator.share({ title: `${album.brideName} & ${album.groomName} wedding photos`, text: 'Find your photos from the wedding:', url: q.url }).catch(() => {}), text: 'Share…' }),
          h('a', { class: 'btn btn-ghost btn-sm', target: '_blank', rel: 'noopener', href: `https://wa.me/?text=${encodeURIComponent(`Find your photos from ${album.brideName} & ${album.groomName}'s wedding: ${q.url}`)}`, text: 'WhatsApp' })),
        h('hr', { style: 'border:0;border-top:1px solid var(--line);margin:22px 0' }),
        h('div', { class: 'btnrow' },
          h('button', { class: 'btn btn-ghost btn-sm', onclick: regenerate, text: 'Regenerate QR' }),
          h('button', { class: 'btn btn-danger btn-sm', onclick: disableQr, text: 'Disable QR' })),
        h('p', { class: 'help', style: 'margin-top:10px', text: 'Regenerating creates a new code and permanently disables the old one (printed copies stop working).' }))));
    return wrap;
  }
  async function regenerate() {
    if (album.qr.active && !await confirmDialog({ title: 'Regenerate QR code?', message: 'The current QR code will stop working immediately. Any printed copies will need to be replaced.', confirmText: 'Regenerate', danger: true })) return;
    try { album = (await adm(`/albums/${id}/qr/regenerate`, { method: 'POST' })).album; toast('New QR code generated.', 'ok'); renderHead(); show(); } catch (e) { fail(e); }
  }
  async function disableQr() {
    if (!await confirmDialog({ title: 'Disable QR code?', message: 'Guests will no longer be able to open this album with the QR code or link.', confirmText: 'Disable', danger: true })) return;
    try { album = (await adm(`/albums/${id}/qr/disable`, { method: 'POST' })).album; toast('QR code disabled.', 'ok'); show(); } catch (e) { fail(e); }
  }

  // ---------------- details tab
  function detailsTab() {
    const form = albumForm(album);
    const save = h('button', { class: 'btn btn-dark btn-sm', text: 'Save details' });
    save.addEventListener('click', async () => {
      if (!form.valid()) return toast('Album name and both names are required.', 'err');
      save.disabled = true;
      try { album = (await adm(`/albums/${id}`, { method: 'PATCH', body: form.value() })).album; toast('Details saved.', 'ok'); renderHead(); } catch (e) { fail(e); } finally { save.disabled = false; }
    });

    const enabled = h('input', { type: 'checkbox', checked: album.accessEnabled });
    const dl = h('input', { type: 'checkbox', checked: album.allowDownloads });
    const feat = h('input', { type: 'checkbox', checked: album.isFeatured });
    const pass = h('input', { class: 'input', type: 'text', autocomplete: 'off', placeholder: album.hasPasscode ? 'Passcode is set - type to change' : 'No passcode (anyone with the QR can open)' });
    const exp = h('input', { class: 'input', type: 'datetime-local', value: toLocalInput(album.accessExpiresAt) });
    const saveAccess = h('button', { class: 'btn btn-dark btn-sm', text: 'Save access settings' });
    saveAccess.addEventListener('click', async () => {
      const body = { accessEnabled: enabled.checked, allowDownloads: dl.checked, isFeatured: feat.checked, accessExpiresAt: exp.value ? new Date(exp.value).toISOString() : null };
      if (pass.value.trim()) body.passcode = pass.value.trim();
      saveAccess.disabled = true;
      try { album = (await adm(`/albums/${id}`, { method: 'PATCH', body })).album; pass.value = ''; toast('Access settings saved.', 'ok'); renderHead(); show(); } catch (e) { fail(e); } finally { saveAccess.disabled = false; }
    });

    return h('div', {},
      h('div', { class: 'panel' }, h('h2', { text: 'Wedding details' }), form.el, save),
      h('div', { class: 'panel' }, h('h2', { text: 'Guest access' }),
        h('label', { class: 'switch' }, enabled, h('span', { text: 'Album is open to guests' })),
        h('label', { class: 'switch' }, dl, h('span', { text: 'Allow guests to download photos' })),
        h('label', { class: 'switch' }, feat, h('span', { text: 'Show on the website homepage (Featured albums)' })),
        h('div', { class: 'grid2' },
          field('Passcode (optional)', pass, 'Guests must enter it after scanning the QR. Minimum 4 characters.'),
          field('Access expires (optional)', exp, 'After this time the album closes automatically.')),
        h('div', { class: 'btnrow' }, saveAccess,
          album.hasPasscode && h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { try { album = (await adm(`/albums/${id}`, { method: 'PATCH', body: { clearPasscode: true } })).album; toast('Passcode removed.', 'ok'); show(); } catch (e) { fail(e); } }, text: 'Remove passcode' }))),
      h('div', { class: 'panel', style: 'border-color:#efc4ba' }, h('h2', { text: 'Danger zone' }),
        h('p', { class: 'muted', text: 'Deleting an album permanently removes its photos, thumbnails, face data and QR code.' }),
        h('button', { class: 'btn btn-danger btn-sm', onclick: async () => {
          if (!await confirmDialog({ title: `Delete "${album.title}"?`, message: `All ${num(album.counts.total)} photos and face data will be permanently deleted. This cannot be undone.`, confirmText: 'Delete album', danger: true })) return;
          try { await adm(`/albums/${id}`, { method: 'DELETE' }); toast('Album deleted.', 'ok'); location.hash = '#/albums'; } catch (e) { fail(e); }
        }, text: 'Delete this album' })));
  }

  function show() {
    if (tab === 'photos') { body.replaceChildren(bulk, grid, pager); renderBulk(); loadPhotos().catch(fail); }
    else if (tab === 'upload') body.replaceChildren(uploadTab());
    else if (tab === 'qr') body.replaceChildren(qrTab());
    else body.replaceChildren(detailsTab());
  }

  renderHead();
  show();
  poll();

  const beforeUnload = (e) => { if (uploader?.running) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', beforeUnload);
  if (uploader) uploader.onChange = () => u_redraw?.();
  return () => { alive = false; clearTimeout(timer); window.removeEventListener('beforeunload', beforeUnload); if (uploader?.running) uploader.cancel(); };

  // Uploader updates need access to the redraw function created inside uploadTab().
}

// ---------------------------------------------------------------- bulk uploader (direct-to-storage, resumable per file)
const EXT = /\.(jpe?g|png|webp)$/i;

function putFile(url, file, contentType, onProgress, registerAbort) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    registerAbort?.(() => xhr.abort());
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Storage rejected the upload (${xhr.status}).`)));
    xhr.onerror = () => reject(new Error('Network error while uploading.'));
    xhr.onabort = () => reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
    xhr.send(file);
  });
}

class Uploader {
  constructor(albumId, onFinished) {
    this.albumId = albumId; this.onFinished = onFinished;
    this.items = []; this.skipped = []; this.running = false; this.cancelled = false;
    this.totalBytes = 0; this.aborts = new Set(); this.onChange = null;
  }
  add(files) {
    const known = new Set(this.items.map((i) => `${i.file.name}|${i.file.size}|${i.file.lastModified}`));
    for (const f of files) {
      if (!EXT.test(f.name)) { this.skipped.push(f.name); continue; }
      const key = `${f.name}|${f.size}|${f.lastModified}`;
      if (known.has(key)) continue;
      known.add(key);
      this.items.push({ file: f, state: 'pending', loaded: 0, error: '' });
      this.totalBytes += f.size;
    }
  }
  loadedBytes() { return this.items.reduce((s, i) => s + (i.state === 'done' ? i.file.size : i.loaded), 0); }
  clear() { if (this.running) return; this.items = []; this.skipped = []; this.totalBytes = 0; }
  retryFailed() { this.items.forEach((i) => { if (i.state === 'error') { i.state = 'pending'; i.error = ''; i.loaded = 0; } }); }
  cancel() { this.cancelled = true; this.aborts.forEach((a) => a()); }
  notify() { this.onChange?.(); }

  async start(redraw) {
    if (this.running) return;
    this.running = true; this.cancelled = false;
    const draw = () => { redraw?.(); this.onChange?.(); };
    let lastDraw = 0;
    const throttled = () => { const n = Date.now(); if (n - lastDraw > 250) { lastDraw = n; draw(); } };
    try {
      const todo = this.items.filter((i) => i.state === 'pending');
      for (let c = 0; c < todo.length && !this.cancelled; c += 100) {
        const chunk = todo.slice(c, c + 100);
        let presigned;
        try {
          presigned = (await adm(`/albums/${this.albumId}/uploads/presign`, { method: 'POST', body: { files: chunk.map((i) => ({ name: i.file.name, size: i.file.size })) } })).files;
        } catch (e) { chunk.forEach((i) => { i.state = 'error'; i.error = e.message; }); draw(); continue; }

        const finished = [];
        const queue = chunk.map((item, idx) => ({ item, pre: presigned[idx] }));
        const worker = async () => {
          while (queue.length && !this.cancelled) {
            const { item, pre } = queue.shift();
            if (pre.error) { item.state = 'error'; item.error = pre.error; continue; }
            item.state = 'uploading';
            let lastErr;
            for (let attempt = 1; attempt <= 3 && !this.cancelled; attempt += 1) {
              try {
                await putFile(pre.url, item.file, pre.contentType, (l) => { item.loaded = l; throttled(); }, (a) => { this.aborts.add(a); });
                item.state = 'done'; item.loaded = item.file.size; finished.push(pre.photoId); lastErr = null; break;
              } catch (e) { lastErr = e; if (e.cancelled) break; item.loaded = 0; await sleep(800 * attempt); }
            }
            if (item.state !== 'done') { item.state = this.cancelled ? 'pending' : 'error'; item.error = lastErr?.message || 'Upload failed.'; }
            throttled();
          }
        };
        await Promise.all(Array.from({ length: 4 }, worker));
        this.aborts.clear();
        // Tell the server which uploads finished: it verifies them and queues AI processing.
        for (let k = 0; k < finished.length; k += 200) {
          try { await adm(`/albums/${this.albumId}/uploads/complete`, { method: 'POST', body: { photoIds: finished.slice(k, k + 200) } }); }
          catch (e) { toast(`Could not finalise some uploads: ${e.message}`, 'err'); }
        }
        this.onFinished?.();
        draw();
      }
    } finally {
      this.running = false;
      draw();
      if (this.cancelled) toast('Upload cancelled. Files already uploaded are kept.');
      else if (this.items.every((i) => i.state === 'done')) toast('Upload complete! AI processing has started.', 'ok');
      this.onFinished?.();
    }
  }
}

// Read files (and folders) from a drag-and-drop event.
async function filesFromDrop(dt) {
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) await new Promise((res) => entry.file((f) => { out.push(f); res(); }, res));
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
        if (!batch.length) break;
        for (const e of batch) await walk(e);
      }
    }
  };
  const entries = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.length) { for (const e of entries) await walk(e); return out; }
  return [...dt.files];
}

// ---------------------------------------------------------------- messages
async function renderMessages() {
  const { messages } = await adm('/messages');
  const list = h('div');
  const draw = (items) => {
    list.replaceChildren(...(items.length ? items.map((m) => h('div', { class: `msg${m.isRead ? '' : ' unread'}` },
      h('div', { class: 'meta' }, h('b', { text: m.name }), h('a', { href: `mailto:${m.email}`, text: m.email }), m.phone && h('span', { text: m.phone }), h('span', { text: fmtDateTime(m.createdAt) })),
      h('p', { text: m.message }),
      h('div', { class: 'btnrow' },
        h('button', { class: 'btn btn-ghost btn-sm', onclick: async () => { m.isRead = !m.isRead; await adm(`/messages/${m.id}`, { method: 'PATCH', body: { isRead: m.isRead } }).catch(fail); draw(items); refreshUnread(); }, text: m.isRead ? 'Mark unread' : 'Mark read' }),
        h('button', { class: 'btn btn-danger btn-sm', onclick: async () => { if (!await confirmDialog({ title: 'Delete message?', message: 'This cannot be undone.', confirmText: 'Delete', danger: true })) return; await adm(`/messages/${m.id}`, { method: 'DELETE' }).catch(fail); items.splice(items.indexOf(m), 1); draw(items); refreshUnread(); }, text: 'Delete' })))) : [h('p', { class: 'muted', text: 'No messages yet.' })]));
  };
  draw(messages);
  setView(h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow', text: 'Website' }), h('h1', { text: 'Contact messages' }))), list);
  refreshUnread();
}

// ---------------------------------------------------------------- settings
async function renderSettings() {
  const me = await adm('/me');
  const cur = h('input', { class: 'input', type: 'password', autocomplete: 'current-password' });
  const nw = h('input', { class: 'input', type: 'password', autocomplete: 'new-password' });
  const nw2 = h('input', { class: 'input', type: 'password', autocomplete: 'new-password' });
  const btn = h('button', { class: 'btn btn-dark btn-sm', text: 'Change password' });
  btn.addEventListener('click', async () => {
    if (nw.value.length < 10) return toast('New password must be at least 10 characters.', 'err');
    if (nw.value !== nw2.value) return toast('The new passwords do not match.', 'err');
    btn.disabled = true;
    try { await adm('/change-password', { method: 'POST', body: { currentPassword: cur.value, newPassword: nw.value } }); cur.value = nw.value = nw2.value = ''; toast('Password changed.', 'ok'); } catch (e) { fail(e); } finally { btn.disabled = false; }
  });
  setView(h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow', text: 'Account' }), h('h1', { text: 'Settings' }))),
    h('div', { class: 'panel', style: 'max-width:520px' }, h('h2', { text: 'Change password' }), h('p', { class: 'muted', text: `Signed in as ${me.email}` }),
      field('Current password', cur), field('New password', nw, 'At least 10 characters.'), field('Repeat new password', nw2), btn));
}

route();
refreshUnread();

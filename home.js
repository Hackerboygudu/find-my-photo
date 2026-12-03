import { $, h, api, ICONS, initReveal, fmtDate, num } from './common.js';

$('#menuBtn').innerHTML = ICONS.menu;
$('#year').textContent = new Date().getFullYear();

// Sticky nav styling + mobile menu
const nav = $('#nav');
const onScroll = () => nav.classList.toggle('solid', window.scrollY > 40);
onScroll();
window.addEventListener('scroll', onScroll, { passive: true });
const links = $('#navLinks');
const menuBtn = $('#menuBtn');
const setMenu = (open) => {
  links.classList.toggle('open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
  menuBtn.innerHTML = open ? ICONS.close : ICONS.menu;
};
menuBtn.addEventListener('click', () => setMenu(!links.classList.contains('open')));
links.addEventListener('click', (e) => { if (e.target.closest('a')) setMenu(false); });

// "Open album" from pasted link or code
$('#findForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = $('#albumCode').value.trim();
  const err = $('#findErr');
  err.textContent = '';
  const m = raw.match(/\/a\/([A-Za-z0-9_-]{8,40})/) || raw.match(/^([A-Za-z0-9_-]{8,40})$/);
  if (!m) { err.textContent = 'That does not look like an album link. Please paste the full link or code you were given.'; return; }
  location.href = `/a/${m[1]}`;
});

// Contact details + form
api('/api/public/site').then((s) => {
  const items = [];
  if (s.email) items.push(h('li', {}, 'Email: ', h('a', { href: `mailto:${s.email}`, text: s.email })));
  if (s.phone) items.push(h('li', {}, 'Phone: ', h('a', { href: `tel:${s.phone.replace(/[^+\d]/g, '')}`, text: s.phone })));
  if (s.whatsapp) items.push(h('li', {}, 'WhatsApp: ', h('a', { href: `https://wa.me/${s.whatsapp.replace(/\D/g, '')}`, text: s.whatsapp, target: '_blank', rel: 'noopener' })));
  if (s.instagram) items.push(h('li', {}, 'Instagram: ', h('a', { href: /^https?:/.test(s.instagram) ? s.instagram : `https://instagram.com/${s.instagram.replace(/^@/, '')}`, text: s.instagram, target: '_blank', rel: 'noopener' })));
  if (s.address) items.push(h('li', { text: s.address }));
  $('#contactList').append(...items);
}).catch(() => {});

$('#contactForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const out = $('#contactMsg');
  const btn = $('button[type=submit]', form);
  const data = Object.fromEntries(new FormData(form));
  out.className = ''; out.textContent = '';
  if (!data.name.trim() || !data.email.trim() || !data.message.trim()) {
    out.className = 'alert alert-err'; out.textContent = 'Please fill in your name, email and message.'; return;
  }
  btn.disabled = true;
  try {
    await api('/api/public/contact', { method: 'POST', body: data });
    form.reset();
    out.className = 'alert alert-ok'; out.textContent = 'Thank you! Your message has been sent. We will get back to you soon.';
  } catch (err) {
    out.className = 'alert alert-err'; out.textContent = err.message;
  } finally { btn.disabled = false; }
});

// Featured albums
(async () => {
  const grid = $('#albumGrid');
  try {
    const { albums } = await api('/api/public/featured');
    if (!albums.length) { $('#albumsEmpty').hidden = false; return; }
    for (const a of albums) {
      grid.append(h('a', { class: `album-card reveal${a.coverUrl ? '' : ' nocover'}`, href: `/a/${a.token}` },
        a.coverUrl && h('img', { src: a.coverUrl, alt: `${a.brideName} and ${a.groomName}`, loading: 'lazy', decoding: 'async' }),
        a.locked && h('span', { class: 'lock', text: 'Private' }),
        h('div', { class: 'meta' },
          h('h3', { text: `${a.brideName} & ${a.groomName}` }),
          h('small', { text: [fmtDate(a.eventDate, { month: 'long', year: 'numeric' }), a.photoCount ? `${num(a.photoCount)} photos` : ''].filter(Boolean).join(' · ') }))));
    }
    initReveal();
  } catch { $('#albumsEmpty').hidden = false; }
})();

initReveal();

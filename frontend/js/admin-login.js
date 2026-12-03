import { $, api } from './common.js';

// Already signed in? Go straight to the dashboard.
api('/api/admin/me').then(() => { location.replace('/admin'); }).catch(() => {});

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#err');
  const btn = $('#btn');
  err.classList.add('hidden');
  const email = $('#email').value.trim();
  const password = $('#password').value;
  if (!email || !password) { err.textContent = 'Please enter your email and password.'; err.classList.remove('hidden'); return; }
  btn.disabled = true;
  try {
    await api('/api/admin/login', { method: 'POST', body: { email, password }, headers: { 'X-Requested-With': 'ep-admin' } });
    location.replace('/admin');
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
    btn.disabled = false;
    $('#password').select();
  }
});

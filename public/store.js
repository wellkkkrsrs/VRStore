'use strict';

const accountToken = document.querySelector('[data-account-token]');
if (accountToken) {
  accountToken.value = location.hash.slice(1);
  if (location.hash) history.replaceState(null, '', location.pathname);
}

function valuesFrom(form) {
  const result = {};
  for (const control of form.elements) {
    if (!control.name || control.disabled || control.dataset.path !== undefined || (control.type === 'radio' && !control.checked)) continue;
    if (control.dataset.optional !== undefined && !control.value.trim()) continue;
    switch (control.dataset.type) {
      case 'boolean': result[control.name] = control.checked; break;
      case 'number': result[control.name] = Number(control.value); break;
      case 'json': result[control.name] = JSON.parse(control.value); break;
      case 'date': result[control.name] = new Date(control.value).toISOString(); break;
      default: result[control.name] = control.value;
    }
  }
  return result;
}

function statusFor(box, message, error = false, secret) {
  box.hidden = false;
  box.dataset.error = String(error);
  box.textContent = message;
  if (secret) {
    const code = document.createElement('code');
    code.className = 'confirmation-code';
    code.textContent = secret;
    box.append(document.createElement('br'), code);
  }
}

for (const form of document.querySelectorAll('form[data-api]')) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const button = form.querySelector('button[type="submit"]');
    const box = form.querySelector('.form-status');
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Aguarde…';
    form.setAttribute('aria-busy', 'true');
    statusFor(box, 'Processando a solicitação.');
    try {
      const values = valuesFrom(form);
      const path = form.querySelector('[data-path]');
      const api = path ? form.dataset.api.replace('{id}', encodeURIComponent(path.value)) : form.dataset.api;
      const headers = { Accept: 'application/json' };
      const body = Object.keys(values).length ? JSON.stringify(values) : undefined;
      if (body) headers['Content-Type'] = 'application/json';
      if (api === '/api/v1/checkout') {
        const stored = JSON.parse(sessionStorage.getItem('vrstore:checkout') ?? 'null');
        const key = stored?.body === body ? stored.key : crypto.randomUUID();
        sessionStorage.setItem('vrstore:checkout', JSON.stringify({ body, key }));
        headers['Idempotency-Key'] = key;
      }
      const response = await fetch(api, { method: form.dataset.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(16000) });
      const data = response.status === 204 ? {} : await response.json();
      if (!response.ok) {
        if (data.error?.code === 'otp_required' || data.error?.code === 'invalid_otp') {
          const details = form.querySelector('.otp-details');
          if (details) {
            details.open = true;
            details.querySelector('input').focus();
          }
        }
        statusFor(box, data.error?.message ?? 'Não foi possível concluir. Tente novamente.', true);
        if (data.error?.code === 'session_required' && !api.endsWith('/login')) {
          const link = document.createElement('a');
          link.href = '/entrar';
          link.textContent = 'Entrar novamente';
          box.append(document.createElement('br'), link);
        }
        return;
      }
      if (data.url) {
        const target = new URL(data.url);
        if (target.origin !== 'https://checkout.stripe.com') throw new Error('Invalid checkout destination');
        window.location.assign(target.href);
        return;
      }
      if (data.orderId && api === '/api/v1/checkout') {
        window.location.assign(`/pedidos/${encodeURIComponent(data.orderId)}`);
        return;
      }
      if (form.dataset.next) {
        window.location.assign(form.dataset.next);
        return;
      }
      statusFor(box, data.message ?? 'Operação concluída.', false, data.secret);
      for (const control of form.querySelectorAll('input[type="password"], input[autocomplete="one-time-code"]')) control.value = '';
    } catch {
      statusFor(box, 'Falha na conexão. Confira sua rede e tente novamente.', true);
    } finally {
      button.disabled = false;
      button.textContent = original;
      form.removeAttribute('aria-busy');
    }
  });
}

'use strict';

const accountToken = document.querySelector('[data-account-token]');
if (accountToken) {
  accountToken.value = location.hash.slice(1);
  if (location.hash) history.replaceState(null, '', location.pathname);
}

function readImage(file) {
  if (!file || file.size > 2097152) throw new Error('Selecione JPEG, PNG ou WebP de até 2 MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem.'));
    reader.readAsDataURL(file);
  });
}

async function valuesFrom(form) {
  const result = {};
  for (const control of form.elements) {
    if (!control.name || control.disabled || control.dataset.path !== undefined || (control.type === 'radio' && !control.checked)) continue;
    if (control.dataset.optional !== undefined && !control.value.trim()) continue;
    const group = control.dataset.group;
    const target = group ? result[group] ??= {} : result;
    if (control.dataset.nullable !== undefined && !control.value.trim()) {
      target[control.name] = null;
      continue;
    }
    if (control.type === 'file') {
      target[control.name] = (await readImage(control.files[0])).split(',')[1];
      continue;
    }
    switch (control.dataset.type) {
      case 'boolean': target[control.name] = control.checked; break;
      case 'number': target[control.name] = Number(control.value); break;
      case 'json': target[control.name] = JSON.parse(control.value); break;
      case 'date': target[control.name] = new Date(control.value).toISOString(); break;
      case 'list': target[control.name] = control.value.split(',').map(entry => entry.trim()).filter(Boolean); break;
      case 'multiple': target[control.name] = Array.from(control.selectedOptions, option => option.value); break;
      default: target[control.name] = control.value;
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

for (const button of document.querySelectorAll('[data-show-password]')) {
  button.addEventListener('click', () => {
    const input = button.parentElement.querySelector('input');
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.textContent = visible ? 'Ocultar senha' : 'Mostrar senha';
  });
}

for (const control of document.querySelectorAll('[data-image-upload]')) {
  control.addEventListener('change', async () => {
    const preview = control.form.querySelector('.image-preview');
    const file = control.files[0];
    if (preview.dataset.url) URL.revokeObjectURL(preview.dataset.url);
    preview.removeAttribute('src');
    preview.hidden = true;
    if (file && file.size <= 2097152 && ['image/jpeg','image/png','image/webp'].includes(file.type)) {
      preview.dataset.url = URL.createObjectURL(file);
      preview.src = preview.dataset.url;
      preview.hidden = false;
    }
  });
}

for (const form of document.querySelectorAll('.admin-filters')) form.addEventListener('submit', () => {
  for (const input of form.querySelectorAll('[data-filter]')) if (!input.value) input.disabled = true;
  const results = document.querySelector('.admin-catalog-results');
  if (results) results.setAttribute('aria-busy','true');
});
window.addEventListener('pageshow', () => {
  document.querySelector('.admin-catalog-results')?.removeAttribute('aria-busy');
  for (const input of document.querySelectorAll('.admin-filters [data-filter]')) input.disabled = false;
});

const unsaved = new Set();
window.addEventListener('beforeunload', event => {
  if (unsaved.size) event.preventDefault();
});

function confirmOperation(button) {
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', 'Confirme a operação');
  const heading = document.createElement('p');
  heading.textContent = `Confirma a operação “${button.textContent.trim()}”?`;
  const actions = document.createElement('form');
  actions.method = 'dialog';
  for (const [label,value,style] of [['Cancelar','cancel','secondary'],['Confirmar','confirm','primary']]) {
    const action = document.createElement('button');
    action.className = 'button ' + style;
    action.value = value;
    action.textContent = label;
    actions.append(action);
  }
  dialog.append(heading, actions);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    dialog.showModal();
    actions.elements[0].focus();
  });
}

for (const form of document.querySelectorAll('form[data-api]')) {
  const admin = form.closest('.admin-workspace');
  if (admin) {
    const note = document.createElement('p');
    note.className = 'unsaved-note';
    note.textContent = 'Alterações não salvas';
    note.hidden = true;
    form.prepend(note);
    form.addEventListener('input', () => { unsaved.add(form); note.hidden = false; });
    form.addEventListener('vrstore-saved', () => { unsaved.delete(form); note.hidden = true; });
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.getAttribute('aria-busy') === 'true') return;
    const button = form.querySelector('button[type="submit"]');
    const box = form.querySelector('.form-status');
    const original = button.textContent;
    button.disabled = true;
    button.textContent = 'Aguarde…';
    form.setAttribute('aria-busy', 'true');
    try {
      if (form.classList.contains('destructive-action') && !await confirmOperation(button)) return;
      statusFor(box, 'Processando a solicitação.');
      const values = await valuesFrom(form);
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
        if ((data.error?.code === 'session_required' || data.error?.code === 'reauthentication_required') && !api.endsWith('/login')) {
          const link = document.createElement('a');
          link.href = data.error.code === 'session_required' ? '/entrar' : '/conta/seguranca';
          link.textContent = data.error.code === 'session_required' ? 'Entrar novamente' : 'Confirmar identidade';
          box.append(document.createElement('br'), link);
        }
        return;
      }
      form.dispatchEvent(new Event('vrstore-saved'));
      if (api === '/api/v1/auth/login' && ['/admin','/conta'].includes(data.next)) {
        window.location.assign(data.next);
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
      for (const control of form.querySelectorAll('input[autocomplete$="-password"], input[autocomplete="one-time-code"]')) control.value = '';
    } catch {
      statusFor(box, 'Falha na conexão. Confira sua rede e tente novamente.', true);
    } finally {
      button.disabled = false;
      button.textContent = original;
      form.removeAttribute('aria-busy');
    }
  });
}

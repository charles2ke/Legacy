// Requests to the server and status messages, shared by the pages that need it.

let csrfToken;

export async function request(url, options = {}, retried = false) {
  const method = options.method || 'GET';
  const headers = { Accept: 'application/json', ...(options.headers || {}) };
  if (!['GET', 'HEAD'].includes(method)) {
    csrfToken ||= (await (await fetch('/api/csrf')).json()).token;
    headers['x-csrf-token'] = csrfToken;
    headers['content-type'] ||= 'application/json';
  }
  const response = await fetch(url, { ...options, method, headers });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    // A new session, such as the one issued after a password change, has a
    // new token. The rejected request did nothing, so it is safe to retry.
    if (response.status === 403 && body?.error === 'Invalid CSRF token' && !retried) {
      csrfToken = undefined;
      return request(url, options, true);
    }
    const error = new Error(body?.error || 'Request failed');
    error.status = response.status;
    error.details = body?.details;
    error.twoFactorRequired = body?.twoFactorRequired === true;
    throw error;
  }
  return body;
}

export function send(url, method, body = {}) {
  return request(url, { method, body: JSON.stringify(body) });
}

export function message(text, error = false, output = document.querySelector('[data-message]')) {
  if (!output) return;
  output.textContent = text;
  output.classList.toggle('error', error);
  output.focus();
}

export function errorText(error) {
  return `${error.message}${error.details ? `: ${error.details.join('; ')}` : ''}`;
}

/** SQLite times have no zone and are UTC; ISO times say so themselves. */
export function dateText(value) {
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return date.toLocaleString('en', { dateStyle: 'long', timeStyle: 'short' });
}

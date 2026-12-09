const { getEnv } = require('../runtime');

async function partnerCheck(playerId) {
  const base = String(getEnv('MOBCASH_API_BASE_URL') || '').trim();
  if (!base) {
    return { status: 'not_configured', message: 'Partner Check API is not configured on the server.' };
  }

  let endpoint;
  try {
    endpoint = new URL('cashdbcore/VerifyAgent', base.endsWith('/') ? base : base + '/');
    if (endpoint.protocol !== 'https:') {
      return { status: 'not_configured', message: 'Partner Check API must use HTTPS.' };
    }
    endpoint.searchParams.set('userId', String(playerId));
  } catch (_) {
    return { status: 'not_configured', message: 'Partner Check API base URL is invalid.' };
  }

  const headers = { Accept: 'application/json' };
  const headerName = String(getEnv('MOBCASH_API_AUTH_HEADER') || '').trim();
  const headerValue = String(getEnv('MOBCASH_API_AUTH_VALUE') || '');
  if (headerName && headerValue) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(headerName) || /[\\r\\n]/.test(headerValue)) {
      return { status: 'not_configured', message: 'Partner Check authentication settings are invalid.' };
    }
    headers[headerName] = headerValue;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(endpoint.toString(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== 'object') {
      return {
        status: response.status >= 500 ? 'unknown' : 'failed',
        message: 'Partner Check service did not return a successful response.'
      };
    }

    const messageData = data.Message && typeof data.Message === 'object' ? data.Message : {};
    if (data.Success !== true) {
      return {
        status: 'failed',
        message: typeof messageData.Message === 'string' && messageData.Message
          ? messageData.Message
          : 'Company Partner Check was not accepted.'
      };
    }

    return {
      status: 'sent',
      message: typeof messageData.Message === 'string' ? messageData.Message : 'Company Partner Check accepted.',
      messageId: Number.isInteger(Number(messageData.MesId)) ? Number(messageData.MesId) : null
    };
  } catch (error) {
    return {
      status: 'unknown',
      message: error && error.name === 'AbortError'
        ? 'Partner Check response timed out; check the player account before retrying.'
        : 'Could not reach the Partner Check service.'
    };
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = { partnerCheck };

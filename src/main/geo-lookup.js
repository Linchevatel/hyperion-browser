const { execFile } = require('child_process');

const GEO_PROVIDERS = [
  {
    name: 'ip-api',
    url: 'http://ip-api.com/json',
    timeoutSec: 3
  },
  {
    name: 'ipwho.is',
    url: 'https://ipwho.is/',
    timeoutSec: 5
  },
  {
    name: 'ipinfo.io',
    url: 'https://ipinfo.io/json',
    timeoutSec: 5
  }
];

function buildCurlProxyUrl(proxy) {
  if (!proxy || !proxy.host || !proxy.port) return null;
  let proto = String(proxy.protocol || 'socks5').toLowerCase();
  if (proto === 'socks5') proto = 'socks5h';
  else if (proto === 'socks4') proto = 'socks4a';
  if (proxy.user) {
    const pass = proxy.pass != null ? String(proxy.pass) : '';
    return `${proto}://${encodeURIComponent(proxy.user)}:${encodeURIComponent(pass)}@${proxy.host}:${proxy.port}`;
  }
  return `${proto}://${proxy.host}:${proxy.port}`;
}

function normalizeGeoResponse(providerName, raw) {
  if (!raw || typeof raw !== 'object') return null;

  if (providerName === 'ip-api') {
    if (raw.status !== 'success' || !raw.query) return null;
    return {
      status: 'success',
      provider: 'ip-api',
      query: raw.query,
      country: raw.country || '',
      countryCode: raw.countryCode || '',
      city: raw.city || '',
      timezone: raw.timezone || '',
      isp: raw.isp || raw.org || ''
    };
  }

  if (providerName === 'ipwho.is') {
    if (raw.success !== true || !raw.ip) return null;
    return {
      status: 'success',
      provider: 'ipwho.is',
      query: raw.ip,
      country: raw.country || raw.country_code || '',
      countryCode: raw.country_code || '',
      city: raw.city || '',
      timezone: (raw.timezone && raw.timezone.id) || (typeof raw.timezone === 'string' ? raw.timezone : ''),
      isp: (raw.connection && (raw.connection.isp || raw.connection.org)) || ''
    };
  }

  if (providerName === 'ipinfo.io') {
    if (!raw.ip || !raw.country) return null;
    return {
      status: 'success',
      provider: 'ipinfo.io',
      query: raw.ip,
      country: raw.country || '',
      countryCode: raw.country || '',
      city: raw.city || '',
      timezone: raw.timezone || '',
      isp: raw.org || ''
    };
  }

  return null;
}

function defaultFetchViaCurl(proxyUrl, endpointUrl, timeoutSec) {
  return new Promise((resolve) => {
    const connectSec = Math.min(2, timeoutSec);
    const curlArgs = [
      '-s',
      '--connect-timeout', String(connectSec),
      '--max-time', String(timeoutSec),
      '-x', proxyUrl,
      endpointUrl
    ];
    execFile('curl', curlArgs, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        resolve(null);
      }
    });
  });
}

async function queryProxyGeo(proxy, options = {}) {
  const proxyUrl = buildCurlProxyUrl(proxy);
  if (!proxyUrl) return null;

  const fetchEndpoint = options.fetchEndpoint || defaultFetchViaCurl;
  const providers = options.providers || GEO_PROVIDERS;

  for (const provider of providers) {
    try {
      const raw = await fetchEndpoint(proxyUrl, provider.url, provider.timeoutSec || 4, provider);
      const normalized = normalizeGeoResponse(provider.name, raw);
      if (normalized) return normalized;
    } catch (e) {
      // try next provider
    }
  }
  return null;
}

module.exports = {
  GEO_PROVIDERS,
  buildCurlProxyUrl,
  normalizeGeoResponse,
  queryProxyGeo
};

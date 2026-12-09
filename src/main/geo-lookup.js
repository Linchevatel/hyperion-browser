const { execFile } = require('child_process');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { createSocks5Bridge, createHttpAuthBridge } = require('./socks5-bridge');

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
    const hasCoords = Number.isFinite(raw.lat) && Number.isFinite(raw.lon);
    return {
      status: 'success',
      provider: 'ip-api',
      query: raw.query,
      country: raw.country || '',
      countryCode: raw.countryCode || '',
      city: raw.city || '',
      timezone: raw.timezone || '',
      isp: raw.isp || raw.org || '',
      ...(hasCoords ? { lat: raw.lat, lon: raw.lon } : {})
    };
  }

  if (providerName === 'ipwho.is') {
    if (raw.success !== true || !raw.ip) return null;
    const hasCoords = Number.isFinite(raw.latitude) && Number.isFinite(raw.longitude);
    return {
      status: 'success',
      provider: 'ipwho.is',
      query: raw.ip,
      country: raw.country || raw.country_code || '',
      countryCode: raw.country_code || '',
      city: raw.city || '',
      timezone: (raw.timezone && raw.timezone.id) || (typeof raw.timezone === 'string' ? raw.timezone : ''),
      isp: (raw.connection && (raw.connection.isp || raw.connection.org)) || '',
      ...(hasCoords ? { lat: raw.latitude, lon: raw.longitude } : {})
    };
  }

  if (providerName === 'ipinfo.io') {
    if (!raw.ip || !raw.country) return null;
    let lat = null;
    let lon = null;
    if (typeof raw.loc === 'string') {
      const locParts = raw.loc.split(',').map(s => Number(s.trim()));
      if (locParts.length >= 2 && Number.isFinite(locParts[0]) && Number.isFinite(locParts[1])) {
        lat = locParts[0];
        lon = locParts[1];
      }
    }
    const hasCoords = lat !== null && lon !== null;
    return {
      status: 'success',
      provider: 'ipinfo.io',
      query: raw.ip,
      country: raw.country || '',
      countryCode: raw.country || '',
      city: raw.city || '',
      timezone: raw.timezone || '',
      isp: raw.org || '',
      ...(hasCoords ? { lat, lon } : {})
    };
  }

  return null;
}

function fetchHttpOverHttpProxy(proxyHost, proxyPort, endpointUrl, timeoutMs, proxyAuthHeader = null) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(endpointUrl);
    } catch (e) {
      return resolve(null);
    }

    const isHttps = parsed.protocol === 'https:';
    const targetPort = parsed.port ? parseInt(parsed.port, 10) : (isHttps ? 443 : 80);
    const reqPath = (parsed.pathname || '/') + (parsed.search || '');

    if (!isHttps) {
      const headers = {
        Host: parsed.host,
        'User-Agent': 'Hyperion-Geo/1.0',
        Accept: 'application/json',
        Connection: 'close'
      };
      if (proxyAuthHeader) headers['Proxy-Authorization'] = proxyAuthHeader;

      const req = http.request({
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: endpointUrl,
        headers,
        timeout: timeoutMs
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        let body = '';
        res.on('data', c => { if (body.length < 65536) body += c; });
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
      return;
    }

    const connectHeaders = {
      Host: `${parsed.hostname}:${targetPort}`,
      'User-Agent': 'Hyperion-Geo/1.0'
    };
    if (proxyAuthHeader) connectHeaders['Proxy-Authorization'] = proxyAuthHeader;

    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
      headers: connectHeaders,
      timeout: timeoutMs
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        try { socket.destroy(); } catch (e) {}
        return resolve(null);
      }
      const tlsSocket = tls.connect({
        socket,
        servername: net.isIP(parsed.hostname) === 0 ? parsed.hostname : undefined
      });
      const req = https.request({
        host: parsed.hostname,
        port: targetPort,
        path: reqPath,
        method: 'GET',
        createConnection: () => tlsSocket,
        headers: {
          Host: parsed.host,
          'User-Agent': 'Hyperion-Geo/1.0',
          Accept: 'application/json',
          Connection: 'close'
        },
        timeout: timeoutMs
      }, (httpsRes) => {
        if (httpsRes.statusCode !== 200) {
          httpsRes.resume();
          return resolve(null);
        }
        let body = '';
        httpsRes.on('data', c => { if (body.length < 65536) body += c; });
        httpsRes.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.end();
    });

    connectReq.on('error', () => resolve(null));
    connectReq.on('timeout', () => { connectReq.destroy(); resolve(null); });
    connectReq.end();
  });
}

async function fetchViaNodeProxy(proxy, endpointUrl, timeoutSec) {
  if (!proxy || !proxy.host || !proxy.port) return null;
  const proto = String(proxy.protocol || 'socks5').toLowerCase();
  const port = parseInt(proxy.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const user = proxy.user != null ? String(proxy.user) : '';
  const pass = proxy.pass != null ? String(proxy.pass) : '';
  const timeoutMs = Math.max(1500, (timeoutSec || 4) * 1000);

  if (proto === 'socks5' || proto === 'socks5h') {
    const bridge = await createSocks5Bridge(proxy.host, port, user, pass, { handshakeTimeoutMs: timeoutMs });
    try {
      return await fetchHttpOverHttpProxy('127.0.0.1', bridge.port, endpointUrl, timeoutMs);
    } finally {
      await bridge.close();
    }
  }

  if (proto === 'http' || proto === 'https') {
    if (user) {
      const bridge = await createHttpAuthBridge(proxy.host, port, user, pass, {
        protocol: proto,
        handshakeTimeoutMs: timeoutMs
      });
      try {
        return await fetchHttpOverHttpProxy('127.0.0.1', bridge.port, endpointUrl, timeoutMs);
      } finally {
        await bridge.close();
      }
    }
    if (proto === 'http') {
      return await fetchHttpOverHttpProxy(proxy.host, port, endpointUrl, timeoutMs);
    }
    const bridge = await createHttpAuthBridge(proxy.host, port, '', '', {
      protocol: 'https',
      handshakeTimeoutMs: timeoutMs
    });
    try {
      return await fetchHttpOverHttpProxy('127.0.0.1', bridge.port, endpointUrl, timeoutMs);
    } finally {
      await bridge.close();
    }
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
    execFile('curl', curlArgs, { windowsHide: true }, (err, stdout) => {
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

  const customFetch = options.fetchEndpoint || null;
  const providers = options.providers || GEO_PROVIDERS;

  for (const provider of providers) {
    try {
      let raw = null;
      if (customFetch) {
        raw = await customFetch(proxyUrl, provider.url, provider.timeoutSec || 4, provider);
      } else {
        raw = await defaultFetchViaCurl(proxyUrl, provider.url, provider.timeoutSec || 4);
        if (!raw) {
          raw = await fetchViaNodeProxy(proxy, provider.url, provider.timeoutSec || 4);
        }
      }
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
  fetchViaNodeProxy,
  queryProxyGeo
};

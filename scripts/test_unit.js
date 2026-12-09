#!/usr/bin/env node
/**
 * Unit and integration tests for Hyperion Browser core modules.
 * Run: node scripts/test_unit.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

const {
  createSocks5Bridge,
  createHttpAuthBridge,
  injectHttpProxyAuth,
  parseClientProxyRequest,
  getSocks5ReplyLength,
  buildSocks5ConnectRequest
} = require(path.join(ROOT, 'src', 'main', 'socks5-bridge.js'));

const {
  validateHttpUrl,
  cleanStaleProfileLocks,
  buildFontsConfigXml,
  setupProfileFontConfig,
  buildChromeArgs,
  clearProfileCaches,
  gracefulTerminateProcess,
  isVirtualOrSoftwareDisplayAdapter,
  shouldUseSoftwareWebglFallback
} = require(path.join(ROOT, 'src', 'main', 'chrome-launcher.js'));

const updater = require(path.join(ROOT, 'updater.js'));
const fpMod = require(path.join(ROOT, 'fingerprint.js'));
const extInstaller = require(path.join(ROOT, 'src', 'main', 'ext-installer.js'));
const cookieManager = require(path.join(ROOT, 'src', 'main', 'cookie-manager.js'));
const warmupRunner = require(path.join(ROOT, 'src', 'main', 'warmup-runner.js'));
const downloadEngine = require(path.join(ROOT, 'scripts', 'download_engine.js'));

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// =========================================================================
// 1. SOCKS5 BRIDGE UNIT TESTS
// =========================================================================
test('socks5-bridge: parseClientProxyRequest handles CONNECT, IPv6, HTTP absolute-URI & incomplete headers', () => {
  assert.strictEqual(parseClientProxyRequest(Buffer.from('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443')), null);

  const oversized = Buffer.alloc(65 * 1024, 'a');
  assert.ok(parseClientProxyRequest(oversized).error);

  const c1 = parseClientProxyRequest(Buffer.from('CONNECT example.com:8443 HTTP/1.1\r\nHost: example.com:8443\r\n\r\n'));
  assert.deepStrictEqual(c1, {
    method: 'CONNECT',
    targetHost: 'example.com',
    targetPort: 8443,
    rewrittenRequest: null
  });

  const c1b = parseClientProxyRequest(Buffer.from('CONNECT example.com:8443 HTTP/1.1\r\nHost: example.com:8443\r\n\r\nEARLY-TLS'));
  assert.strictEqual(c1b.method, 'CONNECT');
  assert.strictEqual(c1b.rewrittenRequest.toString('utf8'), 'EARLY-TLS');

  const c2 = parseClientProxyRequest(Buffer.from('CONNECT [2001:db8::1]:443 HTTP/1.1\r\n\r\n'));
  assert.strictEqual(c2.targetHost, '2001:db8::1');
  assert.strictEqual(c2.targetPort, 443);

  const httpReq = parseClientProxyRequest(Buffer.from(
    'GET http://example.org:8080/path?q=1 HTTP/1.1\r\n' +
    'Host: example.org:8080\r\n' +
    'Proxy-Connection: keep-alive\r\n' +
    'Connection: keep-alive\r\n' +
    'Proxy-Authorization: Basic abc=\r\n' +
    'User-Agent: Test\r\n\r\nBODY'
  ));
  assert.strictEqual(httpReq.method, 'GET');
  assert.strictEqual(httpReq.targetHost, 'example.org');
  assert.strictEqual(httpReq.targetPort, 8080);
  const rewritten = httpReq.rewrittenRequest.toString('utf8');
  assert.ok(rewritten.startsWith('GET /path?q=1 HTTP/1.1\r\n'));
  assert.ok(!/Proxy-Connection:/i.test(rewritten));
  assert.ok(!/Proxy-Authorization:/i.test(rewritten));
  assert.ok(!/Connection: keep-alive/i.test(rewritten));
  assert.ok(/\r\nConnection: close\r\n/i.test(rewritten));
  assert.ok(rewritten.endsWith('\r\n\r\nBODY'));
});

test('socks5-bridge: getSocks5ReplyLength & buildSocks5ConnectRequest', () => {
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00])), null);
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00, 0x01])), 10);
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00, 0x04])), 22);
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00, 0x03])), null);
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00, 0x03, 5])), 12);
  assert.strictEqual(getSocks5ReplyLength(Buffer.from([0x05, 0x00, 0x00, 0x99])), -1);

  const req = buildSocks5ConnectRequest('abc.io', 443);
  assert.strictEqual(req[0], 0x05);
  assert.strictEqual(req[3], 0x03);
  assert.strictEqual(req[4], 6);
  assert.strictEqual(req.slice(5, 11).toString('utf8'), 'abc.io');
  assert.strictEqual(req.readUInt16BE(11), 443);
});

test('socks5-bridge: end-to-end fragmented CONNECT with auth & early payload', async () => {
  const seenAuth = [];
  const seenTargets = [];

  const mockSocks = net.createServer((sock) => {
    let phase = 'GREET';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      if (phase === 'STREAM') {
        sock.write(chunk); // Echo tunnel
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'GREET' && buf.length >= 3) {
        buf = buf.slice(3);
        phase = 'AUTH';
        // Send GREET byte-by-byte to test framing
        sock.write(Buffer.from([0x05]));
        setTimeout(() => sock.write(Buffer.from([0x02])), 15);
      } else if (phase === 'AUTH' && buf.length >= 2) {
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen];
        if (buf.length < 3 + uLen + pLen) return;
        const u = buf.slice(2, 2 + uLen).toString('utf8');
        const p = buf.slice(3 + uLen, 3 + uLen + pLen).toString('utf8');
        seenAuth.push({ u, p });
        buf = buf.slice(3 + uLen + pLen);
        phase = 'CONNECT';
        sock.write(Buffer.from([0x01, 0x00]));
      } else if (phase === 'CONNECT' && buf.length >= 5) {
        const hostLen = buf[4];
        if (buf.length < 7 + hostLen) return;
        const host = buf.slice(5, 5 + hostLen).toString('utf8');
        const port = buf.readUInt16BE(5 + hostLen);
        seenTargets.push({ host, port });
        buf = buf.slice(7 + hostLen);
        phase = 'STREAM';
        // Reply + early server greeting bundled in the same write!
        sock.write(Buffer.concat([
          Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
          Buffer.from('HELLO-TUNNEL')
        ]));
      }
    });
  });

  await new Promise(res => mockSocks.listen(0, '127.0.0.1', res));
  const socksPort = mockSocks.address().port;
  const bridge = await createSocks5Bridge('127.0.0.1', socksPort, 'alice', 's3cr3t');

  try {
    const received = await new Promise((resolve, reject) => {
      const client = net.connect(bridge.port, '127.0.0.1', () => {
        // Send fragmented CONNECT
        client.write('CONNECT target.example:443 ');
        setTimeout(() => client.write('HTTP/1.1\r\nHost: target.example:443\r\n\r\n'), 10);
      });
      let data = '';
      let sentPing = false;
      client.on('data', (c) => {
        data += c.toString('utf8');
        if (data.includes('200 Connection Established') && !sentPing) {
          sentPing = true;
          client.write('PING-DATA');
        }
        if (data.includes('HELLO-TUNNEL') && data.includes('PING-DATA')) {
          client.end();
          resolve(data);
        }
      });
      client.on('error', reject);
      setTimeout(() => reject(new Error('CONNECT tunnel timeout: ' + data)), 4000);
    });

    assert.deepStrictEqual(seenAuth, [{ u: 'alice', p: 's3cr3t' }]);
    assert.deepStrictEqual(seenTargets, [{ host: 'target.example', port: 443 }]);
    assert.ok(received.includes('HTTP/1.1 200 Connection Established\r\n\r\n'));
    assert.ok(received.includes('HELLO-TUNNEL'));
    assert.ok(received.includes('PING-DATA'));
  } finally {
    await bridge.close();
    await new Promise(res => mockSocks.close(res));
  }
});

test('socks5-bridge: end-to-end plain HTTP GET without auth strips proxy headers', async () => {
  let receivedUpstream = '';

  const mockSocks = net.createServer((sock) => {
    let phase = 'GREET';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      if (phase === 'STREAM') {
        receivedUpstream += chunk.toString('utf8');
        if (receivedUpstream.includes('\r\n\r\n')) {
          sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK');
        }
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'GREET' && buf.length >= 3) {
        buf = buf.slice(3);
        phase = 'CONNECT';
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (phase === 'CONNECT' && buf.length >= 5) {
        const hostLen = buf[4];
        if (buf.length < 7 + hostLen) return;
        const remainder = buf.slice(7 + hostLen);
        phase = 'STREAM';
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (remainder.length > 0) {
          receivedUpstream += remainder.toString('utf8');
          if (receivedUpstream.includes('\r\n\r\n')) {
            sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK');
          }
        }
      }
    });
  });

  await new Promise(res => mockSocks.listen(0, '127.0.0.1', res));
  const bridge = await createSocks5Bridge('127.0.0.1', mockSocks.address().port, '', '');

  try {
    const resp = await new Promise((resolve, reject) => {
      const client = net.connect(bridge.port, '127.0.0.1', () => {
        client.write(
          'GET http://mock.local/hello?x=1 HTTP/1.1\r\n' +
          'Host: mock.local\r\n' +
          'Proxy-Connection: keep-alive\r\n\r\n'
        );
      });
      let out = '';
      client.on('data', c => { out += c.toString('utf8'); });
      client.on('end', () => resolve(out));
      client.on('error', reject);
      setTimeout(() => reject(new Error('HTTP proxy timeout')), 4000);
    });

    assert.ok(receivedUpstream.startsWith('GET /hello?x=1 HTTP/1.1\r\n'));
    assert.ok(!/Proxy-Connection/i.test(receivedUpstream));
    assert.ok(/\r\nConnection: close\r\n/i.test(receivedUpstream));
    assert.ok(resp.endsWith('OK'));
  } finally {
    await bridge.close();
    await new Promise(res => mockSocks.close(res));
  }
});

test('socks5-bridge: CONNECT forwards early client payload & bridge.close() destroys active sockets', async () => {
  let receivedFromClient = '';

  const mockSocks = net.createServer((sock) => {
    let phase = 'GREET';
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      if (phase === 'STREAM') {
        receivedFromClient += chunk.toString('utf8');
        sock.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      if (phase === 'GREET' && buf.length >= 3) {
        buf = buf.slice(3);
        phase = 'CONNECT';
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (phase === 'CONNECT' && buf.length >= 5) {
        const hostLen = buf[4];
        if (buf.length < 7 + hostLen) return;
        const remainder = buf.slice(7 + hostLen);
        phase = 'STREAM';
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        if (remainder.length > 0) {
          receivedFromClient += remainder.toString('utf8');
          sock.write(remainder);
        }
      }
    });
  });

  await new Promise(res => mockSocks.listen(0, '127.0.0.1', res));
  const bridge = await createSocks5Bridge('127.0.0.1', mockSocks.address().port, '', '');

  try {
    const client = net.connect(bridge.port, '127.0.0.1', () => {
      // Send CONNECT headers + early client bytes in one packet
      client.write('CONNECT early.example:443 HTTP/1.1\r\nHost: early.example:443\r\n\r\nEARLY-CLIENT-HELLO');
    });

    await new Promise((resolve, reject) => {
      let data = '';
      client.on('data', (c) => {
        data += c.toString('utf8');
        if (data.includes('200 Connection Established') && data.includes('EARLY-CLIENT-HELLO')) {
          resolve();
        }
      });
      client.on('error', reject);
      setTimeout(() => reject(new Error('Early CONNECT payload timeout: ' + data)), 4000);
    });
    assert.ok(receivedFromClient.includes('EARLY-CLIENT-HELLO'));

    // Now close bridge while socket is still open -> bridge.close() must resolve promptly & destroy socket
    const closedPromise = new Promise((resolve) => client.once('close', resolve));
    await bridge.close();
    await closedPromise;
  } finally {
    await new Promise(res => mockSocks.close(res));
  }
});

// =========================================================================
// 2. CHROME LAUNCHER UNIT TESTS
// =========================================================================
test('chrome-launcher: validateHttpUrl', () => {
  assert.strictEqual(validateHttpUrl('https://api.proxy.local/rotate?id=1').valid, true);
  assert.strictEqual(validateHttpUrl('http://127.0.0.1:8080/rotate').valid, true);
  assert.strictEqual(validateHttpUrl('file:///etc/passwd').valid, false);
  assert.strictEqual(validateHttpUrl('javascript:alert(1)').valid, false);
  assert.strictEqual(validateHttpUrl('').valid, false);
  assert.strictEqual(validateHttpUrl('not a url').valid, false);
});

test('chrome-launcher: cleanStaleProfileLocks & clearProfileCaches preserve user data', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-prof-'));
  try {
    // Broken symlink lock + regular lock + Preferences + Cache
    fs.symlinkSync('/nonexistent/target', path.join(tmpDir, 'SingletonLock'));
    fs.writeFileSync(path.join(tmpDir, 'SingletonCookie'), '123');
    fs.writeFileSync(path.join(tmpDir, 'SingletonSocket'), '456');

    const defaultDir = path.join(tmpDir, 'Default');
    fs.mkdirSync(path.join(defaultDir, 'Cache'), { recursive: true });
    fs.mkdirSync(path.join(defaultDir, 'GPUCache'), { recursive: true });
    fs.writeFileSync(path.join(defaultDir, 'Cache', 'f_0001'), 'cached');
    fs.writeFileSync(path.join(defaultDir, 'Preferences'), '{"ok":true}');
    fs.writeFileSync(path.join(defaultDir, 'Cookies'), 'sqlite-cookies');

    cleanStaleProfileLocks(tmpDir);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'SingletonCookie')), false);
    assert.strictEqual(fs.existsSync(path.join(tmpDir, 'SingletonSocket')), false);
    assert.throws(() => fs.lstatSync(path.join(tmpDir, 'SingletonLock')));

    const cleared = clearProfileCaches(tmpDir);
    assert.strictEqual(cleared, true);
    assert.strictEqual(fs.existsSync(path.join(defaultDir, 'Cache')), false);
    assert.strictEqual(fs.existsSync(path.join(defaultDir, 'GPUCache')), false);
    assert.strictEqual(fs.existsSync(path.join(defaultDir, 'Preferences')), true);
    assert.strictEqual(fs.existsSync(path.join(defaultDir, 'Cookies')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome-launcher: buildChromeArgs applies desktop DPR, mobile flags, WebGL preset b64 & includeUrls=false', () => {
  const macFp = fpMod.generateFingerprint('macos', 'test-mac-1', '154');
  macFp.screen.pixel_ratio = 2;

  const argsDesktop = buildChromeArgs({
    profile: { os: 'macos', start_urls: ['https://example.com'] },
    profileDir: '/tmp/p1',
    fp: macFp,
    webglPresetsDir: path.join(ROOT, 'data', 'webgl_presets'),
    includeUrls: true
  });
  assert.ok(argsDesktop.includes('--force-device-scale-factor=2'));
  assert.ok(!argsDesktop.includes('--touch-events=enabled'));
  assert.ok(argsDesktop.includes('https://example.com'));

  const winFp = fpMod.generateFingerprint('windows', 'test-win-1', '154', {
    webgl: { preset: 'windows_generic_angle' }
  });
  const argsWin = buildChromeArgs({
    profile: { os: 'windows', start_urls: ['https://example.com'] },
    profileDir: '/tmp/p1w',
    fp: winFp,
    webglPresetsDir: path.join(ROOT, 'data', 'webgl_presets'),
    includeUrls: true
  });
  assert.ok(argsWin.some(a => a.startsWith('--fingerprint-webgl-preset-b64=')));

  // With extensions & unsafe URLs: --disable-features must be merged into one flag, and -- must guard valid URLs
  const argsExt = buildChromeArgs({
    profile: { os: 'linux', start_urls: ['--gpu-launcher=evil', 'file:///etc/passwd', 'https://example.org/app'] },
    profileDir: '/tmp/p1e',
    fp: macFp,
    extPaths: ['/tmp/helper_ext'],
    includeUrls: true
  });
  const disableFeatureFlags = argsExt.filter(a => a.startsWith('--disable-features='));
  assert.strictEqual(disableFeatureFlags.length, 1);
  assert.strictEqual(disableFeatureFlags[0], '--disable-features=DnsOverHttps,AsyncDns,ExtensionManifestV2DeprecationWarning');
  assert.ok(!argsExt.includes('--gpu-launcher=evil'));
  assert.ok(!argsExt.includes('file:///etc/passwd'));
  const sepIdx = argsExt.indexOf('--');
  assert.ok(sepIdx !== -1);
  assert.deepStrictEqual(argsExt.slice(sepIdx), ['--', 'https://example.org/app']);

  const mobFp = fpMod.generateFingerprint('android', 'test-mob-1', '154');
  const argsWarmup = buildChromeArgs({
    profile: { os: 'android', start_urls: ['https://example.com'] },
    profileDir: '/tmp/p2',
    fp: mobFp,
    proxyServerUrl: 'http://127.0.0.1:9999',
    includeUrls: false
  });
  assert.ok(argsWarmup.includes('--touch-events=enabled'));
  assert.ok(argsWarmup.includes('--use-mobile-user-agent'));
  assert.ok(argsWarmup.includes('--proxy-server=http://127.0.0.1:9999'));
  assert.ok(!argsWarmup.includes('https://example.com'));
});

test('chrome-launcher: buildFontsConfigXml escapes XML & setupProfileFontConfig', () => {
  const linuxXml = buildFontsConfigXml('/app/fonts', '/tmp/fc', true);
  assert.ok(linuxXml.includes('/etc/fonts/fonts.conf'));
  assert.ok(!linuxXml.includes('<rejectfont>'));

  const spoofXml = buildFontsConfigXml('/app/fonts&1<2>"3\'4', '/tmp/fc&cache', false);
  assert.ok(spoofXml.includes('<rejectfont>'));
  assert.ok(spoofXml.includes('<prefer><family>Arial</family></prefer>'));
  assert.ok(spoofXml.includes('/app/fonts&amp;1&lt;2&gt;&quot;3&apos;4'));
  assert.ok(spoofXml.includes('/tmp/fc&amp;cache'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-font-'));
  try {
    const env = {};
    const conf = setupProfileFontConfig(tmpDir, path.join(ROOT, 'fonts'), 'windows', env);
    assert.ok(conf && fs.existsSync(conf));
    assert.strictEqual(env.FONTCONFIG_FILE, conf);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome-launcher: gracefulTerminateProcess sends SIGTERM before SIGKILL fallback', async () => {
  // Case 1: Child handles SIGTERM cleanly
  const termFile = path.join(os.tmpdir(), `hyp-term-${Date.now()}-${Math.random()}`);
  const child1 = spawn(process.execPath, [
    '-e',
    `const fs=require('fs'); process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(termFile)}, 'SIGTERM'); process.exit(0); }); setInterval(()=>{}, 1000);`
  ], { detached: true, stdio: 'ignore' });

  await new Promise(r => setTimeout(r, 120));
  await gracefulTerminateProcess(child1, { graceMs: 1500 });
  assert.strictEqual(fs.readFileSync(termFile, 'utf8'), 'SIGTERM');
  fs.unlinkSync(termFile);

  // Case 2: Child ignores SIGTERM -> SIGKILL kicks in after graceMs
  const child2 = spawn(process.execPath, [
    '-e',
    `process.on('SIGTERM', () => {}); setInterval(()=>{}, 1000);`
  ], { detached: true, stdio: 'ignore' });

  await new Promise(r => setTimeout(r, 120));
  const t0 = Date.now();
  await gracefulTerminateProcess(child2, { graceMs: 250 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 200, `Expected >=200ms wait before SIGKILL, got ${elapsed}ms`);
  // Verify child2 is actually dead
  let alive = true;
  try { process.kill(child2.pid, 0); } catch (e) { alive = false; }
  assert.strictEqual(alive, false);

  // Case 3: Even if proc.killed becomes true when SIGTERM is sent, SIGKILL must still fire if process didn't exit
  const { EventEmitter } = require('events');
  const mockProc = new EventEmitter();
  mockProc.pid = 999999999; // invalid pid -> sendSignalToProcessGroup falls back to mockProc.kill()
  mockProc.killed = false;
  mockProc.exitCode = null;
  mockProc.signalCode = null;
  const signals = [];
  mockProc.kill = (sig) => {
    signals.push(sig);
    mockProc.killed = true;
    if (sig === 'SIGKILL') {
      mockProc.signalCode = 'SIGKILL';
      mockProc.emit('exit', null, 'SIGKILL');
    }
  };
  await gracefulTerminateProcess(mockProc, { graceMs: 50 });
  assert.deepStrictEqual(signals, ['SIGTERM', 'SIGKILL']);
});

// =========================================================================
// 3. UPDATER UNIT TESTS
// =========================================================================
test('updater: isNewerVersion, isAllowedUpdateUrl, parseSha256Sums & verifyDownloadedUpdate (fail-closed)', async () => {
  assert.strictEqual(updater.isNewerVersion('v1.0.26', '1.0.25'), true);
  assert.strictEqual(updater.isNewerVersion('1.1.0', '1.0.25'), true);
  assert.strictEqual(updater.isNewerVersion('1.0.25', '1.0.25'), false);
  assert.strictEqual(updater.isNewerVersion('154.0.8037.97', '1.0.25'), false);

  assert.strictEqual(updater.isAllowedUpdateUrl('https://github.com/Linchevatel/hyperion-browser/releases/download/v1.0.26/Hyperion.AppImage'), true);
  assert.strictEqual(updater.isAllowedUpdateUrl('https://objects.githubusercontent.com/github-production-release-asset/foo'), true);
  assert.strictEqual(updater.isAllowedUpdateUrl('http://github.com/foo'), false);
  assert.strictEqual(updater.isAllowedUpdateUrl('https://evilgithub.com/foo'), false);

  const sums = updater.parseSha256Sums(
    'a'.repeat(64) + '  dist/Hyperion-1.0.26.AppImage\n' +
    'B'.repeat(64) + ' *Hyperion Setup 1.0.26.exe\n'
  );
  assert.strictEqual(sums.get('Hyperion-1.0.26.AppImage'), 'a'.repeat(64));
  assert.strictEqual(sums.get('Hyperion Setup 1.0.26.exe'), 'b'.repeat(64));

  const tmpFile = path.join(os.tmpdir(), `hyp-sha-${Date.now()}.bin`);
  try {
    const content = Buffer.from('hyperion-update-payload');
    fs.writeFileSync(tmpFile, content);
    const expected = crypto.createHash('sha256').update(content).digest('hex');

    const ok = await updater.verifyFileSha256(tmpFile, expected);
    assert.strictEqual(ok.valid, true);

    const bad = await updater.verifyFileSha256(tmpFile, '0'.repeat(64));
    assert.strictEqual(bad.valid, false);

    const dlUrl = 'https://github.com/Linchevatel/hyperion-browser/releases/download/v1.0.26/Hyperion.AppImage';
    const sumUrl = 'https://github.com/Linchevatel/hyperion-browser/releases/download/v1.0.26/SHA256SUMS.txt';

    const verified = await updater.verifyDownloadedUpdate({
      filePath: tmpFile,
      downloadUrl: dlUrl,
      expectedDownloadUrl: dlUrl,
      checksumUrl: sumUrl,
      assetName: 'Hyperion.AppImage',
      fetchTextFn: async () => `${expected}  Hyperion.AppImage\n`
    });
    assert.strictEqual(verified.verified, true);

    await assert.rejects(() => updater.verifyDownloadedUpdate({
      filePath: tmpFile,
      downloadUrl: dlUrl,
      expectedDownloadUrl: 'https://github.com/Linchevatel/hyperion-browser/releases/download/v1.0.26/Other.AppImage'
    }), /does not match/);

    await assert.rejects(() => updater.verifyDownloadedUpdate({
      filePath: tmpFile,
      downloadUrl: dlUrl,
      expectedDownloadUrl: dlUrl,
      checksumUrl: sumUrl,
      assetName: 'Hyperion.AppImage',
      fetchTextFn: async () => null
    }), /Failed to fetch SHA256SUMS/);

    await assert.rejects(() => updater.verifyDownloadedUpdate({
      filePath: tmpFile,
      downloadUrl: dlUrl,
      expectedDownloadUrl: dlUrl,
      checksumUrl: sumUrl,
      assetName: 'Hyperion.AppImage',
      fetchTextFn: async () => `${expected}  DifferentAsset.AppImage\n`
    }), /not found in SHA256SUMS/);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

// =========================================================================
// 4. FINGERPRINT & WARMUP ROBOT TESTS
// =========================================================================
test('fingerprint: getKitDictionaries exposes preset & overrides preserve webgl.preset', () => {
  const dicts = fpMod.getKitDictionaries();
  assert.ok(dicts.GPU_PROFILES.windows.length > 0);
  assert.ok(dicts.GPU_PROFILES.linux.length > 0);
  assert.ok(dicts.GPU_PROFILES.windows.some(g => g.preset), 'Expected Windows GPU kit entries to expose preset');

  const fp = fpMod.generateFingerprint('windows', 'unit-seed-1', '154', {
    hardware: { memory: 64 },
    webgl: { preset: 'custom_test_preset', unmasked_renderer: 'ANGLE (Test)' }
  });
  assert.strictEqual(fp.hardware.memory, 64);
  assert.strictEqual(fp.hardware.device_memory, 32);
  assert.strictEqual(fp.webgl.preset, 'custom_test_preset');

  const mobFp = fpMod.generateFingerprint('android', 'unit-seed-2', '154', {
    hardware: { memory: 16 }
  });
  assert.strictEqual(mobFp.hardware.device_memory, 8);
});

test('warmup_robot.py: build_warmup_args & URL validation prevent flag injection', () => {
  const out = execFileSync('python3', [
    '-B',
    '-c',
    `
import json, sys
sys.path.insert(0, ${JSON.stringify(ROOT)})
import warmup_robot
merged = warmup_robot.build_warmup_args(
    '/usr/bin/google-chrome',
    '/tmp/prof',
    proxy='http://127.0.0.1:5555',
    extra_args=['--user-data-dir=/tmp/prof', '--headless', '--fingerprint-platform=Win32', '--proxy-server=http://127.0.0.1:1234']
)
checks = {
    'valid_https': warmup_robot.is_valid_http_url('https://example.com'),
    'valid_http': warmup_robot.is_valid_http_url('http://example.com/a?b=1'),
    'reject_flag': warmup_robot.is_valid_http_url('--gpu-launcher=evil'),
    'reject_file': warmup_robot.is_valid_http_url('file:///etc/passwd')
}
print(json.dumps({'args': merged, 'checks': checks}))
`
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  const args = parsed.args;
  assert.strictEqual(args.filter(a => a.startsWith('--user-data-dir=')).length, 1);
  assert.strictEqual(args.filter(a => a.startsWith('--proxy-server=')).length, 1);
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:5555'));
  assert.ok(args.includes('--fingerprint-platform=Win32'));
  assert.ok(args.some(a => a.startsWith('--headless=')));
  assert.deepStrictEqual(parsed.checks, {
    valid_https: true,
    valid_http: true,
    reject_flag: false,
    reject_file: false
  });
});

test('socks5-bridge: injectHttpProxyAuth & createHttpAuthBridge preemptively inject Proxy-Authorization', async () => {
  const inj = injectHttpProxyAuth(
    Buffer.from('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic old=\r\n\r\nTLS'),
    'u1', 'p1'
  );
  const injStr = inj.payload.toString('utf8');
  assert.ok(!injStr.includes('Basic old='));
  assert.ok(injStr.includes('Proxy-Authorization: Basic ' + Buffer.from('u1:p1').toString('base64')));
  assert.ok(injStr.endsWith('\r\n\r\nTLS'));

  const injNoUser = injectHttpProxyAuth(
    Buffer.from('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\nTLS'),
    '', ''
  );
  assert.strictEqual(/Proxy-Authorization:/i.test(injNoUser.payload.toString('utf8')), false);

  let seenAuth = '';
  const mockHttpProxy = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.includes('\r\n\r\n')) {
        const m = buf.match(/Proxy-Authorization:\s*(.+)\r\n/i);
        seenAuth = m ? m[1].trim() : '';
        sock.end('HTTP/1.1 200 Connection Established\r\n\r\nOK');
      }
    });
  });
  await new Promise(r => mockHttpProxy.listen(0, '127.0.0.1', r));
  const bridge = await createHttpAuthBridge('127.0.0.1', mockHttpProxy.address().port, 'u1', 'p1');
  try {
    const out = await new Promise((resolve, reject) => {
      const cli = net.connect(bridge.port, '127.0.0.1', () => {
        cli.write('CONNECT target.test:443 HTTP/1.1\r\nHost: target.test:443\r\n\r\n');
      });
      let acc = '';
      cli.on('data', d => { acc += d.toString('utf8'); });
      cli.on('end', () => resolve(acc));
      cli.on('error', reject);
      setTimeout(() => reject(new Error('HTTP auth bridge timeout')), 3000);
    });
    assert.strictEqual(seenAuth, 'Basic ' + Buffer.from('u1:p1').toString('base64'));
    assert.ok(out.includes('200 Connection Established'));
  } finally {
    await bridge.close();
    await new Promise(r => mockHttpProxy.close(r));
  }
});

test('chrome-launcher: gracefulTerminateProcess supports SIGINT root-PID option', async () => {
  const { EventEmitter } = require('events');
  const mockProc = new EventEmitter();
  mockProc.pid = 999999998;
  mockProc.exitCode = null;
  mockProc.signalCode = null;
  const signals = [];
  mockProc.kill = (sig) => {
    signals.push(sig);
    if (sig === 'SIGINT') {
      mockProc.exitCode = 0;
      mockProc.emit('exit', 0, null);
    }
  };
  await gracefulTerminateProcess(mockProc, {
    graceMs: 200,
    gracefulSignal: 'SIGINT',
    targetProcessGroup: false
  });
  assert.deepStrictEqual(signals, ['SIGINT']);
});

test('cookie_manager.py: creates Chromium v24 schema and decrypts v10 SHA256-prefixed cookies', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-ck-'));
  try {
    const dbPath = path.join(tmpDir, 'Default', 'Cookies');
    const importPayload = [{
      domain: '127.0.0.1',
      name: 'imp_ck',
      value: 'imp_val',
      path: '/',
      expirationDate: Math.floor(Date.now() / 1000) + 3600,
      secure: false,
      httpOnly: true,
      sameSite: 'lax'
    }];
    const impOut = execFileSync('python3', [path.join(ROOT, 'cookie_manager.py'), 'import', dbPath], {
      input: JSON.stringify(importPayload),
      encoding: 'utf8'
    });
    assert.strictEqual(JSON.parse(impOut).count, 1);

    // Also insert a Chromium >=130 v10 encrypted row (with SHA-256(host_key) 32-byte prefix)
    const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
    const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const plain = Buffer.concat([
      crypto.createHash('sha256').update('enc.example').digest(),
      Buffer.from('decrypted_secret_158', 'utf8')
    ]);
    const encBlob = Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()]);

    execFileSync('python3', [
      '-c',
      `import sqlite3, sys; c = sqlite3.connect(sys.argv[1]); ` +
      `assert dict(c.execute("SELECT key, value FROM meta"))["version"] == "24"; ` +
      `cols = {r[1] for r in c.execute("PRAGMA table_info(cookies)")}; ` +
      `assert {"source_type", "has_cross_site_ancestor"}.issubset(cols); ` +
      `c.execute("INSERT INTO cookies VALUES (1,'enc.example','','v10_ck','',?,'/',1,0,0,1,1,1,1,-1,2,443,1,1,0)", (bytes.fromhex(sys.argv[2]),)); ` +
      `c.commit()`,
      dbPath,
      encBlob.toString('hex')
    ]);

    const expOut = execFileSync('python3', [path.join(ROOT, 'cookie_manager.py'), 'export', dbPath], { encoding: 'utf8' });
    const exported = JSON.parse(expOut);
    assert.strictEqual(exported.success, true);
    const c1 = exported.cookies.find(c => c.name === 'imp_ck');
    const c2 = exported.cookies.find(c => c.name === 'v10_ck');
    assert.strictEqual(c1.value, 'imp_val');
    assert.strictEqual(c1.sameSite, 'lax');
    assert.strictEqual(c2.value, 'decrypted_secret_158');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('geo-lookup: multi-provider normalization and fallback when ip-api fails', async () => {
  const { normalizeGeoResponse, queryProxyGeo, buildCurlProxyUrl } = require('../src/main/geo-lookup');

  assert.strictEqual(buildCurlProxyUrl({ protocol: 'socks5', host: '127.0.0.1', port: 1080 }), 'socks5h://127.0.0.1:1080');
  assert.strictEqual(buildCurlProxyUrl({ protocol: 'socks4', host: '127.0.0.1', port: 1080 }), 'socks4a://127.0.0.1:1080');
  assert.strictEqual(buildCurlProxyUrl({ protocol: 'socks5', host: '127.0.0.1', port: 1080, user: 'tok', pass: '' }), 'socks5h://tok:@127.0.0.1:1080');
  assert.strictEqual(buildCurlProxyUrl({ host: '1.2.3.4' }), null);

  assert.deepStrictEqual(normalizeGeoResponse('ipwho.is', {
    success: true,
    ip: '45.59.170.90',
    country: 'Netherlands',
    country_code: 'NL',
    city: 'Amsterdam',
    timezone: { id: 'Europe/Amsterdam' },
    connection: { isp: 'EXTRAVM LLC' }
  }), {
    status: 'success',
    provider: 'ipwho.is',
    query: '45.59.170.90',
    country: 'Netherlands',
    countryCode: 'NL',
    city: 'Amsterdam',
    timezone: 'Europe/Amsterdam',
    isp: 'EXTRAVM LLC'
  });

  assert.deepStrictEqual(normalizeGeoResponse('ipinfo.io', {
    ip: '95.25.240.69',
    country: 'RU',
    city: 'Kaluga',
    timezone: 'Europe/Moscow',
    org: 'AS8402 Vimpelcom'
  }), {
    status: 'success',
    provider: 'ipinfo.io',
    query: '95.25.240.69',
    country: 'RU',
    countryCode: 'RU',
    city: 'Kaluga',
    timezone: 'Europe/Moscow',
    isp: 'AS8402 Vimpelcom'
  });

  const tried = [];
  const res = await queryProxyGeo(
    { protocol: 'socks5', host: '127.0.0.1', port: 1080, user: 'u', pass: 'p' },
    {
      fetchEndpoint: async (proxyUrl, url) => {
        tried.push({ proxyUrl, url });
        if (url.includes('ip-api.com')) return null; // simulate ISP block / timeout
        if (url.includes('ipwho.is')) {
          return {
            success: true,
            ip: '45.59.170.90',
            country: 'Netherlands',
            country_code: 'NL',
            city: 'Amsterdam',
            timezone: { id: 'Europe/Amsterdam' },
            connection: { isp: 'EXTRAVM LLC' }
          };
        }
        return null;
      }
    }
  );
  assert.strictEqual(tried.length, 2);
  assert.strictEqual(tried[0].proxyUrl, 'socks5h://u:p@127.0.0.1:1080');
  assert.strictEqual(res.status, 'success');
  assert.strictEqual(res.timezone, 'Europe/Amsterdam');
  assert.strictEqual(res.countryCode, 'NL');
});

test('profile-helper: safe onAuthRequired (isProxy + retry loop guard), non-HTTPS content.js & masked RTCPeerConnection', () => {
  const vm = require('vm');
  const { buildProfileHelperFiles } = require(path.join(ROOT, 'src', 'main', 'profile-helper.js'));

  // 1. No credentials -> no webRequest/background.js
  const noAuth = buildProfileHelperFiles({
    user: null,
    pass: null,
    os: 'windows',
    profileId: 'p-1',
    speechVoices: ['Microsoft David - English (United States):en-US:local'],
    webrtcMode: 'disabled'
  });
  assert.strictEqual(noAuth.manifest.background, undefined);
  assert.strictEqual(noAuth.manifest.permissions.includes('webRequest'), false);
  assert.strictEqual(noAuth.manifest.content_scripts[0].match_origin_as_fallback, true);

  // Execute content.js in a non-HTTPS (no navigator.mediaDevices) mock window
  class MockDOMException extends Error {
    constructor(msg, name) { super(msg); this.name = name; }
  }
  function MockVoice() {}
  const mockWin = {
    DOMException: MockDOMException,
    SpeechSynthesisVoice: MockVoice,
    navigator: {}, // non-secure HTTP context: navigator.mediaDevices is undefined
    speechSynthesis: { getVoices: () => [] },
    RTCPeerConnection: function RealRTC() {},
    webkitRTCPeerConnection: function RealWebkitRTC() {}
  };
  mockWin.window = mockWin;
  vm.runInNewContext(noAuth.contentJs, mockWin);

  // Speech voices & WebRTC blocking must STILL apply when navigator.mediaDevices is undefined!
  const voices = mockWin.speechSynthesis.getVoices();
  assert.strictEqual(voices.length, 1);
  assert.strictEqual(voices[0].name, 'Microsoft David - English (United States)');
  assert.ok(voices[0] instanceof MockVoice);
  assert.strictEqual(mockWin.RTCPeerConnection.toString(), 'function RTCPeerConnection() { [native code] }');
  assert.throws(() => new mockWin.RTCPeerConnection(), /WebRTC is disabled by browser policy/);
  assert.throws(() => new mockWin.webkitRTCPeerConnection(), /WebRTC is disabled by browser policy/);

  // 2. Fallback proxy auth with empty password -> must reject non-proxy 401 and prevent retry loops
  const withAuth = buildProfileHelperFiles({ user: 'tok', pass: '', webrtcMode: 'proxy_only' });
  assert.strictEqual(withAuth.manifest.permissions.includes('webRequest'), true);
  assert.strictEqual(withAuth.manifest.permissions.includes('webRequestAuthProvider'), true);

  let authListener = null;
  let completedListener = null;
  const mockChrome = {
    webRequest: {
      onAuthRequired: { addListener: (fn) => { authListener = fn; } },
      onCompleted: { addListener: (fn) => { completedListener = fn; } },
      onErrorOccurred: { addListener: () => {} }
    }
  };
  vm.runInNewContext(withAuth.backgroundJs, { chrome: mockChrome, Set });
  assert.ok(typeof authListener === 'function');

  const norm = (v) => JSON.parse(JSON.stringify(v));
  // Regular site 401 (isProxy=false) MUST NOT receive proxy credentials
  assert.deepStrictEqual(norm(authListener({ requestId: 'r1', isProxy: false })), {});
  // First proxy 407 (isProxy=true) receives credentials
  assert.deepStrictEqual(norm(authListener({ requestId: 'r2', isProxy: true })), {
    authCredentials: { username: 'tok', password: '' }
  });
  // Repeated 407 for same requestId cancels instead of looping
  assert.deepStrictEqual(norm(authListener({ requestId: 'r2', isProxy: true })), { cancel: true });
  // After completion, requestId is cleared
  completedListener({ requestId: 'r2' });
  assert.deepStrictEqual(norm(authListener({ requestId: 'r2', isProxy: true })), {
    authCredentials: { username: 'tok', password: '' }
  });
});

test('chrome-launcher: webrtc_mode=real omits disable_non_proxied_udp and --disable-webrtc', () => {
  const realFp = fpMod.generateFingerprint('windows', 'test-webrtc-real', '158', { webrtc_mode: 'real' });
  const realArgs = buildChromeArgs({
    profile: { os: 'windows', start_urls: ['https://example.com'] },
    profileDir: '/tmp/p-real',
    fp: realFp,
    includeUrls: false
  });
  assert.strictEqual(realArgs.some(a => a.includes('webrtc-ip-handling-policy')), false);
  assert.strictEqual(realArgs.includes('--disable-webrtc'), false);

  const proxyOnlyFp = fpMod.generateFingerprint('windows', 'test-webrtc-po', '158', { webrtc_mode: 'proxy_only' });
  const poArgs = buildChromeArgs({
    profile: { os: 'windows', start_urls: ['https://example.com'] },
    profileDir: '/tmp/p-po',
    fp: proxyOnlyFp,
    includeUrls: false
  });
  assert.ok(poArgs.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(poArgs.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.strictEqual(poArgs.includes('--disable-webrtc'), false);
});

test('cookie_manager.py: does not spawn openssl when cryptography fails on invalid v10 ciphertext', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-ossl-'));
  try {
    const marker = path.join(tmpDir, 'openssl_called.txt');
    const fakeBinDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(path.join(fakeBinDir, 'openssl'), `#!/usr/bin/env sh
echo "called" > ${JSON.stringify(marker)}
exit 1
`, { mode: 0o755 });

    // 1. With cryptography present (real if installed, or stubbed raising padding error),
    //    invalid ciphertext must NOT fall back to spawning openssl.
    const pyScriptNoFallback = `
import sys, types
sys.path.insert(0, ${JSON.stringify(ROOT)})
try:
    import cryptography.hazmat.primitives.ciphers
    import cryptography.hazmat.primitives.padding
except ImportError:
    c_pkg = types.ModuleType("cryptography")
    h_pkg = types.ModuleType("cryptography.hazmat")
    p_pkg = types.ModuleType("cryptography.hazmat.primitives")
    ci_mod = types.ModuleType("cryptography.hazmat.primitives.ciphers")
    pa_mod = types.ModuleType("cryptography.hazmat.primitives.padding")
    class _Dec:
        def update(self, b): return b
        def finalize(self): return b""
    class _Cipher:
        def __init__(self, *a, **k): pass
        def decryptor(self): return _Dec()
    class _Alg:
        def __init__(self, k): pass
    class _Mode:
        def __init__(self, iv): pass
    class _Unpad:
        def update(self, b): return b
        def finalize(self): raise ValueError("Invalid padding bytes.")
    class _PKCS7:
        def __init__(self, n): pass
        def unpadder(self): return _Unpad()
    ci_mod.Cipher = _Cipher
    ci_mod.algorithms = types.SimpleNamespace(AES=_Alg)
    ci_mod.modes = types.SimpleNamespace(CBC=_Mode)
    pa_mod.PKCS7 = _PKCS7
    sys.modules.update({
        "cryptography": c_pkg,
        "cryptography.hazmat": h_pkg,
        "cryptography.hazmat.primitives": p_pkg,
        "cryptography.hazmat.primitives.ciphers": ci_mod,
        "cryptography.hazmat.primitives.padding": pa_mod,
    })
import cookie_manager
print(repr(cookie_manager._decrypt_v10_linux(b"v10" + b"\\x00" * 16, "example.com")))
`;
    const out = execFileSync('python3', ['-B', '-c', pyScriptNoFallback], {
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
      encoding: 'utf8'
    });
    assert.strictEqual(out.trim(), "''");
    assert.strictEqual(fs.existsSync(marker), false, 'openssl must not be spawned on cryptography padding failure');

    // 2. When cryptography is missing (ImportError), openssl fallback IS attempted on Linux.
    if (process.platform === 'linux') {
      const pyScriptFallback = `
import sys
sys.path.insert(0, ${JSON.stringify(ROOT)})
sys.modules["cryptography"] = None
import cookie_manager
print(repr(cookie_manager._decrypt_v10_linux(b"v10" + b"\\x00" * 16, "example.com")))
`;
      const out2 = execFileSync('python3', ['-B', '-c', pyScriptFallback], {
        env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` },
        encoding: 'utf8'
      });
      assert.strictEqual(out2.trim(), "''");
      assert.strictEqual(fs.existsSync(marker), true, 'openssl fallback should run when cryptography raises ImportError');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createSocks5Bridge & createHttpAuthBridge: support empty password when user is set', async () => {
  let socksSawEmptyPass = false;
  const mockSocks = net.createServer((sock) => {
    let phase = 'GREET';
    let buf = Buffer.alloc(0);
    sock.on('data', (c) => {
      if (phase === 'STREAM') { sock.write(c); return; }
      buf = Buffer.concat([buf, c]);
      if (phase === 'GREET' && buf.length >= 3) {
        assert.strictEqual(buf[2], 0x02);
        buf = buf.slice(3);
        phase = 'AUTH';
        sock.write(Buffer.from([0x05, 0x02]));
      } else if (phase === 'AUTH' && buf.length >= 4) {
        const uLen = buf[1];
        const u = buf.slice(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        if (u === 'tokonly' && pLen === 0) socksSawEmptyPass = true;
        phase = 'CONNECT';
        sock.write(Buffer.from([0x01, 0x00]));
      } else if (phase === 'CONNECT' && buf.length >= 5) {
        phase = 'STREAM';
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      }
    });
  });
  await new Promise(r => mockSocks.listen(0, '127.0.0.1', r));
  const bridge = await createSocks5Bridge('127.0.0.1', mockSocks.address().port, 'tokonly', '');
  try {
    const out = await new Promise((resolve, reject) => {
      const cli = net.connect(bridge.port, '127.0.0.1', () => {
        cli.write('CONNECT ex.test:443 HTTP/1.1\r\nHost: ex.test:443\r\n\r\n');
      });
      let acc = '';
      cli.on('data', d => {
        acc += d.toString('utf8');
        if (acc.includes('200 Connection Established')) { cli.end(); resolve(acc); }
      });
      cli.on('error', reject);
      setTimeout(() => reject(new Error('timeout')), 3000);
    });
    assert.ok(out.includes('200 Connection Established'));
    assert.strictEqual(socksSawEmptyPass, true);
  } finally {
    await bridge.close();
    await new Promise(r => mockSocks.close(r));
  }
});

test('warmup_robot.py: forwards SIGTERM as SIGINT to child process and exits cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-wrm-'));
  try {
    const sigFile = path.join(tmpDir, 'child_signal.txt');
    const fakeChrome = path.join(tmpDir, 'fake_chrome.py');
    fs.writeFileSync(fakeChrome, `#!/usr/bin/env python3
import signal, sys, time
def on_sigint(s, f):
    open(${JSON.stringify(sigFile)}, "w").write("SIGINT")
    sys.exit(0)
def on_sigterm(s, f):
    open(${JSON.stringify(sigFile)}, "w").write("SIGTERM")
    sys.exit(0)
signal.signal(signal.SIGINT, on_sigint)
signal.signal(signal.SIGTERM, on_sigterm)
time.sleep(10)
`, { mode: 0o755 });

    const py = spawn('python3', [path.join(ROOT, 'warmup_robot.py'), fakeChrome, path.join(tmpDir, 'prof'), 'none'], {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    py.stdin.end('https://example.com\nhttps://example.org\n');

    await new Promise((resolve, reject) => {
      let out = '';
      py.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes('"type": "progress"')) resolve();
      });
      py.on('error', reject);
      setTimeout(() => reject(new Error('warmup did not emit progress in time')), 4000);
    });

    // Wait briefly for fakeChrome python child to install signal handlers
    await new Promise(r => setTimeout(r, 250));
    await gracefulTerminateProcess(py, { graceMs: 2000 });
    assert.strictEqual(fs.readFileSync(sigFile, 'utf8'), 'SIGINT');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. STATIC CSP & HYGIENE GUARDRAILS
// =========================================================================
test('frontend CSP & hygiene: no inline handlers or native alert() calls', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(html.includes('http-equiv="Content-Security-Policy"'), 'CSP meta tag missing');
  assert.ok(html.includes("script-src 'self'"), 'Strict script-src self missing');
  assert.strictEqual(/\son(?:click|change|input|keydown|submit|load|error)=/i.test(html), false, 'Inline on*= found in index.html');

  const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  assert.strictEqual(/\balert\s*\(/.test(appJs), false, 'Native alert() found in app.js');
  assert.strictEqual(/\son(?:click|change)=["']/i.test(appJs), false, 'Inline onclick/onchange template found in app.js');
});

// =========================================================================
// 6. PURE-NODE MODULES & WINDOWS OUT-OF-THE-BOX COMPATIBILITY TESTS
// =========================================================================
function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, data, deflate = false } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const method = deflate ? 8 : 0;
    const compBuf = deflate ? require('zlib').deflateRawSync(rawBuf) : rawBuf;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, compBuf);
    cdParts.push(cd);
    offset += local.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('ext-installer.js: extracts CRX3 (stored + deflated + __MSG_*__ locale) & blocks zip-slip', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-ext-'));
  try {
    const zipBuf = buildTestZip([
      {
        name: 'manifest.json',
        data: JSON.stringify({ name: '__MSG_extName__', version: '2.4.1', manifest_version: 3 }),
        deflate: true
      },
      {
        name: '_locales/en/messages.json',
        data: JSON.stringify({ extName: { message: 'Hyperion Test Ext' } }),
        deflate: false
      }
    ]);
    const crxHeader = Buffer.from('Cr24\x03\x00\x00\x00\x00\x00\x00\x00', 'binary');
    const crxBuf = Buffer.concat([crxHeader, zipBuf]);

    const outDir = path.join(tmpDir, 'ok_ext');
    const res = extInstaller.extractCrxBuffer(crxBuf, outDir, 'abcdefghijklmnopabcdefghijklmnop');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.name, 'Hyperion Test Ext');
    assert.strictEqual(res.version, '2.4.1');
    assert.ok(fs.existsSync(path.join(outDir, 'manifest.json')));

    // Zip-slip guard
    const evilZip = buildTestZip([{ name: '../escaped.txt', data: 'evil' }]);
    const evilRes = extInstaller.extractCrxBuffer(evilZip, path.join(tmpDir, 'evil_ext'), 'evil');
    assert.strictEqual(evilRes.success, false);
    assert.strictEqual(evilRes.error_code, 'extract_error');

    // Empty / invalid CRX codes
    assert.strictEqual(extInstaller.extractCrxBuffer(Buffer.alloc(0), outDir).error_code, 'mv2_deprecated');
    assert.strictEqual(extInstaller.extractCrxBuffer(Buffer.from('not-a-crx'), outDir).error_code, 'invalid_crx');

    // installExtension HTTP error mapping
    const r404 = await extInstaller.installExtension('id1', outDir, {
      maxAttempts: 1,
      downloadFn: async () => { const e = new Error('Not Found'); e.httpStatus = 404; throw e; }
    });
    assert.strictEqual(r404.error_code, 'not_found');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cookie-manager.js: node:sqlite v24 roundtrip, WAL snapshot export, Linux v10 & Windows DPAPI+AES-GCM', () => {
  const { DatabaseSync } = require('node:sqlite');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-cm-'));
  try {
    const dbPath = path.join(tmpDir, 'UserData', 'Default', 'Cookies');
    const importedCount = cookieManager.importCookies(dbPath, [
      { domain: '.example.org', name: 'sid', value: 'v1', path: '/', expirationDate: 1900000000, secure: true, httpOnly: true, sameSite: 'strict' }
    ]);
    assert.strictEqual(importedCount, 1);

    // Enable WAL and add Linux v10 + Windows AES-256-GCM rows (both with SHA256(host_key) prefix)
    const linuxKey = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
    const linuxCipher = crypto.createCipheriv('aes-128-cbc', linuxKey, Buffer.alloc(16, 0x20));
    const linuxPlain = Buffer.concat([crypto.createHash('sha256').update('lin.test').digest(), Buffer.from('lin_secret', 'utf8')]);
    const linuxBlob = Buffer.concat([Buffer.from('v10'), linuxCipher.update(linuxPlain), linuxCipher.final()]);

    const winMasterKey = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const gcmCipher = crypto.createCipheriv('aes-256-gcm', winMasterKey, nonce);
    const winPlain = Buffer.concat([crypto.createHash('sha256').update('win.test').digest(), Buffer.from('win_secret', 'utf8')]);
    const winEnc = Buffer.concat([gcmCipher.update(winPlain), gcmCipher.final()]);
    const winTag = gcmCipher.getAuthTag();
    const winBlob = Buffer.concat([Buffer.from('v10'), nonce, winEnc, winTag]);

    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL');
      db.prepare("INSERT INTO cookies (creation_utc, host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, is_persistent, priority, samesite) VALUES (1,'lin.test','lck','',?, '/',1,0,0,1,1,1,1,1)").run(linuxBlob);
      db.prepare("INSERT INTO cookies (creation_utc, host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, last_access_utc, has_expires, is_persistent, priority, samesite) VALUES (1,'win.test','wck','',?, '/',1,1,1,1,1,1,1,0)").run(winBlob);
    } finally {
      // Keep WAL changes intact and export via snapshot copy
      db.close();
    }

    const linExport = cookieManager.exportCookies(dbPath, { platform: 'linux' });
    assert.strictEqual(linExport.find(c => c.name === 'sid').sameSite, 'strict');
    assert.strictEqual(linExport.find(c => c.name === 'sid').expirationDate, 1900000000);
    assert.strictEqual(linExport.find(c => c.name === 'lck').value, 'lin_secret');

    const localStatePath = path.join(tmpDir, 'UserData', 'Local State');
    const fakeDpapiBlob = Buffer.concat([Buffer.from('DPAPI'), Buffer.from('ENC_KEY_PAYLOAD')]);
    fs.writeFileSync(localStatePath, JSON.stringify({ os_crypt: { encrypted_key: fakeDpapiBlob.toString('base64') } }));

    const winExport = cookieManager.exportCookies(dbPath, {
      platform: 'win32',
      localStatePath,
      dpapiDecryptFn: (raw) => {
        assert.strictEqual(raw.toString('utf8'), 'ENC_KEY_PAYLOAD');
        return winMasterKey;
      }
    });
    assert.strictEqual(winExport.find(c => c.name === 'wck').value, 'win_secret');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('warmup-runner.js: CDP WebSocket session navigates URLs and handles AbortSignal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-cdpw-'));
  try {
    const fakeChrome = path.join(tmpDir, 'fake_cdp_chrome.js');
    const visitedLog = path.join(tmpDir, 'visited.json');
    fs.writeFileSync(fakeChrome, `
      const http = require('http');
      const crypto = require('crypto');
      const fs = require('fs');
      const path = require('path');

      const args = process.argv.slice(2);
      const udArg = args.find(a => a.startsWith('--user-data-dir='));
      const profDir = udArg.slice('--user-data-dir='.length);
      const visited = [];

      function sendWsText(sock, text) {
        const payload = Buffer.from(text, 'utf8');
        const len = payload.length;
        const header = len < 126
          ? Buffer.from([0x81, len])
          : Buffer.from([0x81, 126, (len >> 8) & 0xff, len & 0xff]);
        sock.write(Buffer.concat([header, payload]));
      }

      const srv = http.createServer();
      srv.on('upgrade', (req, sock) => {
        const key = req.headers['sec-websocket-key'];
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
        let buf = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const masked = (buf[1] & 0x80) !== 0;
            let plen = buf[1] & 0x7f;
            let off = 2;
            if (plen === 126) { if (buf.length < 4) return; plen = buf.readUInt16BE(2); off = 4; }
            const need = off + (masked ? 4 : 0) + plen;
            if (buf.length < need) return;
            let payload = buf.subarray(off + (masked ? 4 : 0), need);
            if (masked) {
              const mask = buf.subarray(off, off + 4);
              const dec = Buffer.alloc(plen);
              for (let i = 0; i < plen; i++) dec[i] = payload[i] ^ mask[i % 4];
              payload = dec;
            }
            buf = buf.subarray(need);
            if (payload.length === 0) continue;
            let msg;
            try { msg = JSON.parse(payload.toString('utf8')); } catch (e) { continue; }
            if (msg.method === 'Target.createTarget') {
              sendWsText(sock, JSON.stringify({ id: msg.id, result: { targetId: 't1' } }));
            } else if (msg.method === 'Target.attachToTarget') {
              sendWsText(sock, JSON.stringify({ id: msg.id, result: { sessionId: 's1' } }));
            } else if (msg.method === 'Page.navigate') {
              visited.push(msg.params.url);
              sendWsText(sock, JSON.stringify({ id: msg.id, result: { frameId: 'f1' } }));
            } else if (msg.method === 'Browser.close') {
              fs.writeFileSync(${JSON.stringify(visitedLog)}, JSON.stringify(visited));
              sendWsText(sock, JSON.stringify({ id: msg.id, result: {} }));
              setTimeout(() => process.exit(0), 20);
            } else {
              sendWsText(sock, JSON.stringify({ id: msg.id, result: {} }));
            }
          }
        });
      });

      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        fs.writeFileSync(path.join(profDir, 'DevToolsActivePort'), port + '\\n/devtools/browser/test\\n');
      });
    `);

    // Helper script or ELECTRON_RUN_AS_NODE? Notice runWarmupSession spawns chromeBin directly.
    // On Unix we use a tiny sh/node launcher; cross-platform safe via node executable wrapper if needed:
    const prof1 = path.join(tmpDir, 'prof1');
    const launcher1 = path.join(tmpDir, process.platform === 'win32' ? 'fake.cmd' : 'fake.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(launcher1, `@echo off\r\n"${process.execPath}" "${fakeChrome}" %*\r\n`);
    } else {
      fs.writeFileSync(launcher1, `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeChrome}" "$@"\n`, { mode: 0o755 });
    }

    const progress = [];
    const res = await warmupRunner.runWarmupSession({
      chromeBin: launcher1,
      profileDir: prof1,
      urls: ['https://example.com', 'https://wikipedia.org'],
      visitDurationMs: 25,
      cdpWaitTimeoutMs: 4000,
      onProgress: (p) => progress.push(p)
    });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.visited, 2);
    assert.strictEqual(progress.length, 2);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(visitedLog, 'utf8')), ['https://example.com', 'https://wikipedia.org']);

    // AbortSignal cancels cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const prof2 = path.join(tmpDir, 'prof2');
    const resAbort = await warmupRunner.runWarmupSession({
      chromeBin: launcher1,
      profileDir: prof2,
      urls: ['https://example.com', 'https://wikipedia.org'],
      visitDurationMs: 2000,
      cdpWaitTimeoutMs: 4000,
      signal: ac.signal
    });
    assert.strictEqual(resAbort.success, false);
    assert.strictEqual(resAbort.cancelled, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome-launcher.js: Windows enginePatched=false, 28k cmd limit & taskkill/PowerShell cleanup', async () => {
  const winFp = fpMod.generateFingerprint('windows', 'win-cmd-limit', '158');
  const unpatchedArgs = buildChromeArgs({
    profile: { os: 'windows', start_urls: ['https://example.com'] },
    profileDir: 'C:\\Users\\test\\profile_1',
    fp: winFp,
    webglPresetsDir: path.join(ROOT, 'data', 'webgl_presets'),
    enginePatched: false,
    hostPlatform: 'win32'
  });
  assert.strictEqual(unpatchedArgs.some(a => a.startsWith('--fingerprint-webgl-preset-b64=')), false);

  // Near 32k CreateProcessW command line limit on Windows -> omit huge WebGL preset b64
  const hugeFp = { ...winFp, user_agent: 'A'.repeat(29000) };
  const hugeArgs = buildChromeArgs({
    profile: { os: 'windows', start_urls: ['https://example.com'] },
    profileDir: 'C:\\Users\\test\\profile_2',
    fp: hugeFp,
    webglPresetsDir: path.join(ROOT, 'data', 'webgl_presets'),
    enginePatched: true,
    hostPlatform: 'win32'
  });
  assert.strictEqual(hugeArgs.some(a => a.startsWith('--fingerprint-webgl-preset-b64=')), false);

  // Windows gracefulTerminateProcess uses taskkill /T then /T /F and PowerShell HYP_PROF_DIR fallback
  const { EventEmitter } = require('events');
  const hungProc = new EventEmitter();
  hungProc.pid = 424242;
  hungProc.exitCode = null;
  hungProc.signalCode = null;
  hungProc.kill = () => {};

  const cmds = [];
  await gracefulTerminateProcess(hungProc, {
    profileId: 'win1',
    profileDir: 'C:\\Temp\\profile_win1',
    graceMs: 40,
    hostPlatform: 'win32',
    execFileFn: async (bin, args, opts) => {
      cmds.push({ bin, args, envProfDir: opts?.env?.HYP_PROF_DIR });
      return { stdout: '', stderr: '' };
    }
  });
  assert.ok(cmds.some(c => c.bin === 'taskkill' && c.args.includes('/T') && !c.args.includes('/F')));
  assert.ok(cmds.some(c => c.bin === 'taskkill' && c.args.includes('/T') && c.args.includes('/F')));
  assert.ok(cmds.some(c => c.bin === 'powershell.exe' && c.envProfDir === 'C:\\Temp\\profile_win1'));
});

test('profile-helper.js: cross-OS MediaDevices, DST-accurate Timezone & unpatched JS fallback', async () => {
  const vm = require('vm');
  const { buildProfileHelperFiles } = require(path.join(ROOT, 'src', 'main', 'profile-helper.js'));
  const fp = fpMod.generateFingerprint('macos', 'helper-fallback-seed', '158', {
    timezone: 'America/New_York',
    webgl: {
      unmasked_vendor: 'Google Inc. (Apple)',
      unmasked_renderer: 'ANGLE (Apple, Apple M2 Pro, OpenGL 4.1)',
      preset: 'windows_generic_angle'
    }
  });
  const presetData = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'webgl_presets', 'windows_generic_angle.json'), 'utf8'));

  const files = buildProfileHelperFiles({
    os: 'macos',
    profileId: 'mac-prof-1',
    hostPlatform: 'win32', // cross-OS: Windows host spoofing macOS
    timezone: 'America/New_York',
    enginePatched: false,
    fp,
    webglPresetData: presetData
  });

  function FakeNavigator() {}
  function FakeScreen() {}
  function FakeWebGL() {}
  function FakeWebGL2() {}
  function FakeShaderPrec() {}
  function FakeCanvasCtx2D() {}
  function FakeAudioBuffer() {}

  FakeWebGL.prototype.getParameter = (p) => {
    if (p === 3379) return 4096;
    if (p === 3386) return new Int32Array([4096, 4096]);
    if (p === 33901) return new Float32Array([1, 512]);
    return null;
  };
  FakeWebGL.prototype.getSupportedExtensions = () => ['WEBGL_debug_renderer_info', 'EXT_fake_blocked_ext'];
  FakeWebGL.prototype.getExtension = (n) => ({ name: n });
  FakeWebGL.prototype.getShaderPrecisionFormat = () => {
    const o = Object.create(FakeShaderPrec.prototype);
    o.rangeMin = 15;
    o.rangeMax = 15;
    o.precision = 10;
    return o;
  };
  FakeWebGL2.prototype.getParameter = FakeWebGL.prototype.getParameter;
  FakeWebGL2.prototype.getSupportedExtensions = () => ['WEBGL_debug_renderer_info', 'EXT_fake_blocked_ext'];
  FakeWebGL2.prototype.getExtension = (n) => ({ name: n });
  FakeWebGL2.prototype.getShaderPrecisionFormat = FakeWebGL.prototype.getShaderPrecisionFormat;

  FakeCanvasCtx2D.prototype.getImageData = () => ({
    width: 4,
    height: 4,
    data: new Uint8ClampedArray(64).fill(200)
  });
  const audioBacking = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  FakeAudioBuffer.prototype.getChannelData = () => audioBacking;

  const navInst = Object.create(FakeNavigator.prototype);
  navInst.mediaDevices = {
    enumerateDevices: async () => [{ deviceId: 'host', kind: 'audioinput', label: 'Microphone (Realtek Audio)', groupId: 'g1' }]
  };
  const scrInst = Object.create(FakeScreen.prototype);

  const sandbox = {
    Navigator: FakeNavigator,
    Screen: FakeScreen,
    WebGLRenderingContext: FakeWebGL,
    WebGL2RenderingContext: FakeWebGL2,
    WebGLShaderPrecisionFormat: FakeShaderPrec,
    CanvasRenderingContext2D: FakeCanvasCtx2D,
    AudioBuffer: FakeAudioBuffer,
    navigator: navInst,
    screen: scrInst
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(files.contentJs, sandbox);

  // 1. Cross-OS MediaDevices & clean Function.prototype.toString masking (no own .toString property)
  const devs = await sandbox.navigator.mediaDevices.enumerateDevices();
  assert.ok(devs.some(d => d.label.includes('MacBook') || d.label.includes('FaceTime')));
  assert.strictEqual(devs.some(d => d.label.includes('Realtek')), false);
  assert.strictEqual(vm.runInContext("Function.prototype.toString.call(navigator.mediaDevices.enumerateDevices)", sandbox), 'function enumerateDevices() { [native code] }');
  assert.strictEqual(vm.runInContext("Object.prototype.hasOwnProperty.call(navigator.mediaDevices.enumerateDevices, 'toString')", sandbox), false);

  // 2. DST-accurate Timezone + consistent Date getters (Jan UTC-5: 12:00Z = 07:00, Jul UTC-4: 12:00Z = 08:00)
  assert.strictEqual(vm.runInContext("new Date('2025-01-15T12:00:00Z').getTimezoneOffset()", sandbox), 300);
  assert.strictEqual(vm.runInContext("new Date('2025-01-15T12:00:00Z').getHours()", sandbox), 7);
  assert.strictEqual(vm.runInContext("new Date('2025-07-15T12:00:00Z').getTimezoneOffset()", sandbox), 240);
  assert.strictEqual(vm.runInContext("new Date('2025-07-15T12:00:00Z').getHours()", sandbox), 8);
  assert.strictEqual(vm.runInContext("new Date('2025-01-01T02:30:00Z').getFullYear()", sandbox), 2024);
  assert.strictEqual(vm.runInContext("new Date('2025-01-01T02:30:00Z').getMonth()", sandbox), 11);
  assert.strictEqual(vm.runInContext("new Date('2025-01-01T02:30:00Z').getDate()", sandbox), 31);
  assert.strictEqual(vm.runInContext("new Date('2025-01-01T02:30:00Z').getDay()", sandbox), 2);
  assert.strictEqual(vm.runInContext('new Intl.DateTimeFormat().resolvedOptions().timeZone', sandbox), 'America/New_York');

  // 2b. Linux hostPlatform does NOT hook Date.prototype / Intl.DateTimeFormat (relies on native TZ env)
  const linuxFiles = buildProfileHelperFiles({
    os: 'windows',
    profileId: 'lin-prof-1',
    hostPlatform: 'linux',
    timezone: 'America/New_York',
    enginePatched: true
  });
  const linSandbox = { navigator: {}, window: null };
  linSandbox.window = linSandbox;
  vm.createContext(linSandbox);
  const origTzFn = vm.runInContext('Date.prototype.getTimezoneOffset', linSandbox);
  vm.runInContext(linuxFiles.contentJs, linSandbox);
  assert.strictEqual(vm.runInContext('Date.prototype.getTimezoneOffset', linSandbox), origTzFn);

  // 3. JS Antidetect Fallback
  assert.strictEqual(sandbox.navigator.webdriver, false);
  assert.strictEqual(sandbox.navigator.platform, 'MacIntel');
  assert.strictEqual(sandbox.navigator.hardwareConcurrency, fp.hardware.concurrency);
  assert.strictEqual(sandbox.navigator.deviceMemory, fp.hardware.device_memory);
  const hev = await sandbox.navigator.userAgentData.getHighEntropyValues(['platformVersion', 'architecture']);
  assert.strictEqual(hev.platform, 'macOS');
  assert.strictEqual(hev.platformVersion, '14.5.0');

  assert.strictEqual(sandbox.screen.width, fp.screen.width);
  assert.strictEqual(sandbox.screen.availHeight, fp.screen.avail_height);

  // 4. WebGL preset intvec/floatvec & flat shader_precision + instanceof WebGLShaderPrecisionFormat
  const gl = Object.create(FakeWebGL.prototype);
  assert.strictEqual(gl.getParameter(37445), 'Google Inc. (Apple)');
  assert.strictEqual(gl.getParameter(37446), 'ANGLE (Apple, Apple M2 Pro, OpenGL 4.1)');
  assert.strictEqual(gl.getExtension('EXT_fake_blocked_ext'), null);
  const maxVp = gl.getParameter(3386);
  const SandboxInt32Array = vm.runInContext('Int32Array', sandbox);
  const SandboxFloat32Array = vm.runInContext('Float32Array', sandbox);
  assert.ok(maxVp instanceof SandboxInt32Array, 'MAX_VIEWPORT_DIMS must be Int32Array for intvec preset');
  assert.deepStrictEqual(Array.from(maxVp), [32767, 32767]);
  const ptRange = gl.getParameter(33901);
  assert.ok(ptRange instanceof SandboxFloat32Array, 'ALIASED_POINT_SIZE_RANGE must be Float32Array for floatvec preset');
  assert.deepStrictEqual(Array.from(ptRange), [1, 1024]);
  const prec = gl.getShaderPrecisionFormat(35632, 36336);
  assert.ok(prec instanceof FakeShaderPrec, 'getShaderPrecisionFormat must keep WebGLShaderPrecisionFormat prototype');
  assert.strictEqual(prec.rangeMin, 127);
  assert.strictEqual(prec.rangeMax, 127);
  assert.strictEqual(prec.precision, 23);

  // Canvas & AudioBuffer deterministic noise (and AudioBuffer idempotent on repeat read)
  const img = Object.create(FakeCanvasCtx2D.prototype).getImageData(0, 0, 4, 4);
  assert.ok(img.data[0] >= 199 && img.data[0] <= 201);
  const ab = Object.create(FakeAudioBuffer.prototype);
  const firstRead = ab.getChannelData(0)[0];
  const secondRead = ab.getChannelData(0)[0];
  assert.notStrictEqual(firstRead, 0.5);
  assert.strictEqual(firstRead, secondRead);
});

test('updater.js: selectUpdateAsset picks Windows NSIS vs Portable vs Linux AppImage cleanly', () => {
  const assets = [
    { name: 'Hyperion-Browser-1.0.27.AppImage', browser_download_url: 'https://github.com/a/Hyperion.AppImage' },
    { name: 'Hyperion-Browser-Setup-1.0.27.exe', browser_download_url: 'https://github.com/a/Setup.exe' },
    { name: 'Hyperion-Browser-Portable-1.0.27.exe', browser_download_url: 'https://github.com/a/Portable.exe' }
  ];
  assert.strictEqual(updater.selectUpdateAsset(assets, { isWin: true, isPortable: false }).name, 'Hyperion-Browser-Setup-1.0.27.exe');
  assert.strictEqual(updater.selectUpdateAsset(assets, { isWin: true, isPortable: true }).name, 'Hyperion-Browser-Portable-1.0.27.exe');
  assert.strictEqual(updater.selectUpdateAsset(assets, { isWin: false }).name, 'Hyperion-Browser-1.0.27.AppImage');
  assert.strictEqual(updater.selectUpdateAsset([assets[0]], { isWin: true, isPortable: false }), null);
});

test('fingerprint.js: Windows default preset, macOS Silicon/Intel arch & screen overrides availHeight', () => {
  const winFp = fpMod.generateFingerprint('windows', 'win-preset-test', '158');
  assert.strictEqual(winFp.webgl.preset, 'windows_generic_angle');

  const macArm = fpMod.generateFingerprint('macos', 'mac-arm-test', '158', {
    webgl: { unmasked_renderer: 'ANGLE (Apple, Apple M3 Max, OpenGL 4.1)' }
  });
  assert.strictEqual(macArm.client_hints.architecture, 'arm');

  const macIntel = fpMod.generateFingerprint('macos', 'mac-intel-test', '158', {
    webgl: { unmasked_renderer: 'ANGLE (AMD, AMD Radeon Pro 5500M OpenGL Engine, OpenGL 4.1)' }
  });
  assert.strictEqual(macIntel.client_hints.architecture, 'x86');

  const resized = fpMod.generateFingerprint('windows', 'resize-test', '158', {
    screen: { width: 2560, height: 1440 }
  });
  assert.strictEqual(resized.screen.width, 2560);
  assert.strictEqual(resized.screen.height, 1440);
  assert.strictEqual(resized.screen.avail_width, 2560);
  assert.strictEqual(resized.screen.avail_height, 1400);
});

test('download_engine.js: scans across chromium-core-* releases for platform asset', async () => {
  const mockReleases = [
    {
      tag_name: 'chromium-core-159',
      draft: false,
      assets: [{ name: 'chromium-159-linux-x64.tar.xz', browser_download_url: 'https://example.com/159-linux.tar.xz' }]
    },
    {
      tag_name: 'chromium-core-158',
      draft: false,
      assets: [{ name: 'chromium-158-windows-x64.zip', browser_download_url: 'https://example.com/158-win.zip' }]
    }
  ];
  const picked = await downloadEngine.getDownloadUrl('win64', async () => mockReleases);
  assert.strictEqual(picked.patched, true);
  assert.strictEqual(picked.version, '158');
  assert.strictEqual(picked.url, 'https://example.com/158-win.zip');
});

test('geo-lookup.js: fetchViaNodeProxy uses proxy.host for unauthenticated HTTP proxy', async () => {
  const { fetchViaNodeProxy } = require('../src/main/geo-lookup');
  const http = require('http');
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', query: '8.8.8.8' }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const okRes = await fetchViaNodeProxy({ protocol: 'http', host: '127.0.0.1', port }, 'http://ip-api.com/json', 3);
    assert.strictEqual(okRes && okRes.query, '8.8.8.8');
    // Unreachable host must NOT fall back to 127.0.0.1 on the same port
    const remoteRes = await fetchViaNodeProxy({ protocol: 'http', host: '192.0.2.1', port }, 'http://ip-api.com/json', 1.5);
    assert.strictEqual(remoteRes, null);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('chrome-launcher.js: detectPatchedChromeBinary & detectEngineMajorVersion work without hyperion-engine.json', () => {
  const { detectPatchedChromeBinary, detectEngineMajorVersion } = require(path.join(ROOT, 'src', 'main', 'chrome-launcher.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-eng-'));
  try {
    const patchedBin = path.join(tmpDir, 'chrome');
    fs.writeFileSync(patchedBin, Buffer.concat([Buffer.from('ELF'), Buffer.alloc(64), Buffer.from('fingerprint-platform\x00')]));
    assert.strictEqual(detectPatchedChromeBinary(patchedBin, { noCache: true }), true);

    // Windows layout: chrome.exe stub + chrome.dll carrying Blink switches
    const winDir = path.join(tmpDir, 'win');
    fs.mkdirSync(winDir);
    const winExe = path.join(winDir, 'chrome.exe');
    const winDll = path.join(winDir, 'chrome.dll');
    fs.writeFileSync(winExe, 'MZ');
    fs.writeFileSync(winDll, 'binary --fingerprint-platform switch');
    assert.strictEqual(detectPatchedChromeBinary(winExe, { noCache: true }), true);

    const stockBin = path.join(tmpDir, 'stock_chrome');
    fs.writeFileSync(stockBin, 'ELF vanilla chromium binary');
    assert.strictEqual(detectPatchedChromeBinary(stockBin, { noCache: true }), false);

    assert.strictEqual(
      detectEngineMajorVersion(stockBin, {
        noCache: true,
        execFileSyncFn: () => 'Chromium 155.0.8053.0'
      }),
      '155'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ext-installer.js: CRX2/CRX3 header offset parsing & case-insensitive __MSG_*__ lookup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-crx2-'));
  try {
    const zipBuf = buildTestZip([
      { name: 'manifest.json', data: JSON.stringify({ name: '__MSG_appTitle__', default_locale: 'en_US', version: '1.2.3' }) },
      { name: '_locales/en_US/messages.json', data: JSON.stringify({ APPTITLE: { message: 'Case Insensitive Ext' } }) }
    ]);
    // CRX2 header containing decoy PK\x03\x04 inside signature bytes
    const pubKey = Buffer.from('PUBKEY');
    const sig = Buffer.from([0x01, 0x50, 0x4b, 0x03, 0x04, 0x99]);
    const crx2 = Buffer.alloc(16);
    crx2.write('Cr24', 0, 'ascii');
    crx2.writeUInt32LE(2, 4);
    crx2.writeUInt32LE(pubKey.length, 8);
    crx2.writeUInt32LE(sig.length, 12);
    const res = extInstaller.extractCrxBuffer(Buffer.concat([crx2, pubKey, sig, zipBuf]), path.join(tmpDir, 'out'), 'id');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.name, 'Case Insensitive Ext');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('warmup-runner.js: aborts quickly without 3.5s Browser.close wait & rejects closed WS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-wfast-'));
  try {
    const fakeProc = path.join(tmpDir, 'slow_chrome.js');
    fs.writeFileSync(fakeProc, 'setInterval(() => {}, 1000);');
    const launcher = path.join(tmpDir, process.platform === 'win32' ? 'slow.cmd' : 'slow.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${fakeProc}" %*\r\n`);
    } else {
      fs.writeFileSync(launcher, `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakeProc}" "$@"\n`, { mode: 0o755 });
    }
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const t0 = Date.now();
    const res = await warmupRunner.runWarmupSession({
      chromeBin: launcher,
      profileDir: path.join(tmpDir, 'prof'),
      urls: ['https://example.com'],
      cdpWaitTimeoutMs: 4000,
      signal: ac.signal
    });
    const elapsed = Date.now() - t0;
    assert.strictEqual(res.cancelled, true);
    assert.ok(elapsed < 2200, `Expected fast abort cleanup < 2200ms, got ${elapsed}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome-launcher.js: software WebGL fallback detects basic/virtual Windows GPUs and appends SwiftShader flags', () => {
  assert.strictEqual(isVirtualOrSoftwareDisplayAdapter({
    Name: 'Microsoft Basic Display Adapter',
    AdapterCompatibility: '(Standard display types)',
    PNPDeviceID: 'PCI\\VEN_1234&DEV_1111'
  }), true);
  assert.strictEqual(isVirtualOrSoftwareDisplayAdapter({
    Name: 'Базовый видеоадаптер (Майкрософт)',
    InfSection: 'MSBDA',
    PNPDeviceID: 'PCI\\VEN_1AF4&DEV_1050'
  }), true);
  for (const pnp of [
    'PCI\\VEN_1AF4&DEV_1050',
    'PCI\\VEN_15AD&DEV_0405',
    'PCI\\VEN_80EE&DEV_BEEF',
    'PCI\\VEN_1013&DEV_00B8'
  ]) {
    assert.strictEqual(isVirtualOrSoftwareDisplayAdapter({ Name: 'Display', PNPDeviceID: pnp }), true);
  }
  assert.strictEqual(isVirtualOrSoftwareDisplayAdapter({
    Name: 'NVIDIA GeForce RTX 3060',
    AdapterCompatibility: 'NVIDIA',
    PNPDeviceID: 'PCI\\VEN_10DE&DEV_2504'
  }), false);

  assert.strictEqual(shouldUseSoftwareWebglFallback({ software_webgl: true }, { platform: 'linux' }), true);
  assert.strictEqual(shouldUseSoftwareWebglFallback({ software_webgl: false }, { platform: 'win32' }), false);
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, { platform: 'linux' }), false);

  const vmOut = JSON.stringify({
    Name: 'Microsoft Basic Display Adapter',
    AdapterCompatibility: '(Standard display types)',
    PNPDeviceID: 'PCI\\VEN_1234&DEV_1111'
  });
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, {
    platform: 'win32',
    execFileSyncFn: () => vmOut
  }), true);

  const mixedOut = JSON.stringify([
    { Name: 'Microsoft Basic Display Adapter', PNPDeviceID: 'ROOT\\BASICDISPLAY', InfSection: 'MSBDA' },
    { Name: 'Intel(R) UHD Graphics 630', PNPDeviceID: 'PCI\\VEN_8086&DEV_3E92', InfSection: 'iCFL_w10_DS' }
  ]);
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, {
    platform: 'win32',
    execFileSyncFn: () => mixedOut
  }), false);

  // Transient PowerShell timeout/failure must NOT poison cache with false
  const testCache = { value: null };
  let calls = 0;
  const flakyExec = () => {
    calls++;
    if (calls === 1) throw new Error('ETIMEDOUT');
    return JSON.stringify({ Name: 'Видеоадаптер', InfSection: 'MSBDA' });
  };
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, {
    platform: 'win32',
    useCache: true,
    _cacheStore: testCache,
    execFileSyncFn: flakyExec
  }), false);
  assert.strictEqual(testCache.value, null);
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, {
    platform: 'win32',
    useCache: true,
    _cacheStore: testCache,
    execFileSyncFn: flakyExec
  }), true);
  assert.strictEqual(testCache.value, true);
  assert.strictEqual(shouldUseSoftwareWebglFallback({}, {
    platform: 'win32',
    useCache: true,
    _cacheStore: testCache,
    execFileSyncFn: flakyExec
  }), true);
  assert.strictEqual(calls, 2);

  const argsSw = buildChromeArgs({
    profile: { id: 'p-sw', os: 'windows' },
    profileDir: 'C:\\tmp\\prof',
    fp: { user_agent: 'UA', hardware: {}, screen: {}, webgl: {} },
    enginePatched: false,
    softwareWebgl: true,
    hostPlatform: 'win32'
  });
  assert.ok(argsSw.includes('--use-gl=angle'));
  assert.ok(argsSw.includes('--use-angle=swiftshader'));
  assert.ok(argsSw.includes('--enable-unsafe-swiftshader'));

  const argsHw = buildChromeArgs({
    profile: { id: 'p-hw', os: 'windows' },
    profileDir: 'C:\\tmp\\prof',
    fp: { user_agent: 'UA', hardware: {}, screen: {}, webgl: {} },
    enginePatched: false,
    softwareWebgl: false,
    hostPlatform: 'win32'
  });
  assert.ok(!argsHw.includes('--enable-unsafe-swiftshader'));
});

test('chrome-launcher.js: Stage 1 buildChromeArgs emits screen avail/colorDepth & Client Hints switches', () => {
  const args = buildChromeArgs({
    profile: { id: 'p-stage1', os: 'windows' },
    profileDir: '/tmp/prof_stage1',
    fp: {
      user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      platform: 'Win32',
      hardware: { concurrency: 8, memory: 16 },
      screen: { width: 1920, height: 1080, avail_width: 1920, avail_height: 1040, color_depth: 24 },
      webgl: { unmasked_vendor: 'Google Inc. (NVIDIA)', unmasked_renderer: 'ANGLE (NVIDIA)' },
      client_hints: {
        platform_version: '15.0.0',
        architecture: 'x86',
        bitness: '64',
        model: ''
      }
    },
    enginePatched: true,
    hostPlatform: 'win32'
  });
  assert.ok(args.includes('--fingerprint-screen-avail-width=1920'));
  assert.ok(args.includes('--fingerprint-screen-avail-height=1040'));
  assert.ok(args.includes('--fingerprint-color-depth=24'));
  assert.ok(args.includes('--fingerprint-ch-platform-version=15.0.0'));
  assert.ok(args.includes('--fingerprint-ch-arch=x86'));
  assert.ok(args.includes('--fingerprint-ch-bitness=64'));
  assert.ok(args.includes('--fingerprint-ch-model='));
});

test('download_engine.js: preferredVersion prioritization, SHA256SUMS parsing & CLI args', async () => {
  const mockReleases = [
    {
      tag_name: 'chromium-core-159.0.0.1',
      draft: false,
      assets: [
        { name: 'hyperion-chromium-159.0.0.1-windows-x64.zip', browser_download_url: 'https://example.com/159-win.zip' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/159-sums.txt' }
      ]
    },
    {
      tag_name: 'chromium-core-158.0.8127.107',
      draft: false,
      assets: [
        { name: 'hyperion-chromium-158.0.8127.107-windows-x64.zip', browser_download_url: 'https://example.com/158-win.zip' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/158-sums.txt' }
      ]
    }
  ];
  const exact = await downloadEngine.getDownloadUrl('win64', async () => mockReleases, {
    preferredVersion: '158.0.8127.107'
  });
  assert.strictEqual(exact.version, '158.0.8127.107');
  assert.strictEqual(exact.assetName, 'hyperion-chromium-158.0.8127.107-windows-x64.zip');
  assert.strictEqual(exact.checksumUrl, 'https://example.com/158-sums.txt');

  const sha = 'a'.repeat(64);
  const parsedSha = downloadEngine.parseSha256Sums(
    `${'b'.repeat(64)}  other.tar.xz\n${sha} *hyperion-chromium-158.0.8127.107-windows-x64.zip\n`,
    'hyperion-chromium-158.0.8127.107-windows-x64.zip'
  );
  assert.strictEqual(parsedSha, sha);
  assert.strictEqual(downloadEngine.parseTargetVersion(['--version=158.0.8127.107']), '158.0.8127.107');
  assert.strictEqual(downloadEngine.parseLocalArchive(['--archive=/tmp/core.zip']), '/tmp/core.zip');

  // exactVersion must reject older chromium-core releases instead of silently downgrading
  const onlyOlder = [
    {
      tag_name: 'chromium-core-155.0.7000.1',
      draft: false,
      assets: [
        { name: 'hyperion-chromium-155.0.7000.1-linux-x64.tar.xz', browser_download_url: 'https://example.com/155-lin.tar.xz' }
      ]
    }
  ];
  const exactMissing = await downloadEngine.getDownloadUrl('linux64', async (u) => {
    if (u.includes('api.github.com/repos/Linchevatel')) return onlyOlder;
    return null;
  }, {
    preferredVersion: '158.0.8127.107-1',
    exactVersion: true
  });
  assert.strictEqual(exactMissing.patched, false);

  const exactSrcMatch = await downloadEngine.getDownloadUrl('linux64', async () => mockReleases.map(r => ({
    ...r,
    assets: r.assets.map(a => ({ ...a, name: a.name.replace('windows-x64.zip', 'linux-x64.tar.xz') }))
  })), {
    preferredVersion: '158.0.8127.107-1',
    exactVersion: true
  });
  assert.strictEqual(exactSrcMatch.patched, true);
  assert.strictEqual(exactSrcMatch.version, '158.0.8127.107');
});

test('package_chromium_core.js: collects & stages Windows/Linux runtime bundles with hyperion-engine.json', () => {
  const pkgCore = require(path.join(ROOT, 'scripts', 'package_chromium_core.js'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-pkg-'));
  try {
    const winOut = path.join(tmpDir, 'win-out');
    const winStage = path.join(tmpDir, 'win-stage');
    fs.mkdirSync(path.join(winOut, 'locales'), { recursive: true });
    fs.writeFileSync(path.join(winOut, 'chrome.exe'), 'MZ');
    fs.writeFileSync(path.join(winOut, 'chrome.dll'), 'DLL');
    fs.writeFileSync(path.join(winOut, '158.0.8127.107.manifest'), '<assembly/>');
    fs.writeFileSync(path.join(winOut, 'chrome.pdb'), 'DEBUG_PDB_IGNORED');
    fs.writeFileSync(path.join(winOut, 'locales', 'en-US.pak'), 'PAK');

    const res = pkgCore.stageChromiumBundle({
      outDir: winOut,
      stageDir: winStage,
      platform: 'win64',
      version: '158.0.8127.107',
      patched: true
    });
    assert.ok(res.files.includes('chrome.exe'));
    assert.ok(res.files.includes('158.0.8127.107.manifest'));
    assert.strictEqual(fs.existsSync(path.join(winStage, 'chrome.pdb')), false);
    assert.strictEqual(fs.existsSync(path.join(winStage, 'locales', 'en-US.pak')), true);
    const meta = JSON.parse(fs.readFileSync(path.join(winStage, 'hyperion-engine.json'), 'utf8'));
    assert.strictEqual(meta.version, '158.0.8127.107');
    assert.strictEqual(meta.patched, true);
    assert.strictEqual(meta.platform, 'win64');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chrome-launcher.js: ensureWindowsSandboxPermissions checks Get-Acl first, grants S-1-15-2-1 RX when missing, and caches cleanly', () => {
  const cl = require('../src/main/chrome-launcher');

  // 1. When S-1-15-2-1 RX is already present (e.g. Program Files or post-NSIS), skip icacls /T and cache
  const preGrantedCache = new Set();
  const preGrantedCmds = [];
  const okPreGranted = cl.ensureWindowsSandboxPermissions('C:\\Program Files\\Hyperion Browser\\resources\\chrome\\chrome.exe', {
    platform: 'win32',
    useCache: true,
    _cacheStore: preGrantedCache,
    execFileSyncFn: (cmd) => {
      preGrantedCmds.push(cmd);
      return cmd === 'powershell.exe' ? 'OK\r\n' : '';
    }
  });
  assert.strictEqual(okPreGranted, true);
  assert.deepStrictEqual(preGrantedCmds, ['powershell.exe']);
  assert.strictEqual(
    cl.ensureWindowsSandboxPermissions('C:\\Program Files\\Hyperion Browser\\resources\\chrome\\chrome.exe', {
      platform: 'win32',
      useCache: true,
      _cacheStore: preGrantedCache,
      execFileSyncFn: () => { throw new Error('should hit cache'); }
    }),
    true
  );

  // 2. When S-1-15-2-1 RX is missing, run icacls /grant and cache
  const cache = new Set();
  const cmds = [];
  let lastIcaclsArgs = null;
  const ok = cl.ensureWindowsSandboxPermissions('C:\\Users\\user\\AppData\\Local\\Programs\\hyperion-browser\\resources\\chrome\\chrome.exe', {
    platform: 'win32',
    useCache: true,
    _cacheStore: cache,
    execFileSyncFn: (cmd, args) => {
      cmds.push(cmd);
      if (cmd === 'icacls.exe') lastIcaclsArgs = args;
      return '';
    }
  });
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(cmds, ['powershell.exe', 'icacls.exe']);
  assert.deepStrictEqual(lastIcaclsArgs, [
    'C:\\Users\\user\\AppData\\Local\\Programs\\hyperion-browser\\resources\\chrome',
    '/grant',
    '*S-1-15-2-1:(OI)(CI)RX',
    '/T',
    '/Q'
  ]);

  // Second call on same dir should hit cache
  const okCached = cl.ensureWindowsSandboxPermissions('C:\\Users\\user\\AppData\\Local\\Programs\\hyperion-browser\\resources\\chrome\\chrome.exe', {
    platform: 'win32',
    useCache: true,
    _cacheStore: cache,
    execFileSyncFn: () => {
      cmds.push('unexpected');
      return '';
    }
  });
  assert.strictEqual(okCached, true);
  assert.strictEqual(cmds.length, 2);

  // Linux host should be a no-op
  assert.strictEqual(cl.ensureWindowsSandboxPermissions('/opt/hyperion/chrome', { platform: 'linux' }), false);

  // Error on icacls must not poison cache
  const errCache = new Set();
  let icaclsAttempts = 0;
  const failFirst = cl.ensureWindowsSandboxPermissions('C:\\temp\\chrome\\chrome.exe', {
    platform: 'win32',
    useCache: true,
    _cacheStore: errCache,
    execFileSyncFn: (cmd) => {
      if (cmd === 'powershell.exe') return '';
      icaclsAttempts++;
      if (icaclsAttempts === 1) throw new Error('busy');
      return '';
    }
  });
  assert.strictEqual(failFirst, false);
  const recoverSecond = cl.ensureWindowsSandboxPermissions('C:\\temp\\chrome\\chrome.exe', {
    platform: 'win32',
    useCache: true,
    _cacheStore: errCache,
    execFileSyncFn: (cmd) => {
      if (cmd === 'powershell.exe') return '';
      icaclsAttempts++;
      return '';
    }
  });
  assert.strictEqual(recoverSecond, true);
  assert.strictEqual(icaclsAttempts, 2);
});

test('Stage 2 fingerprint & launcher: rects_seed, webgpu, fonts, geo coords, nativeTimezone & args', () => {
  const fpMod = require(path.join(ROOT, 'fingerprint.js'));
  const cl = require(path.join(ROOT, 'src', 'main', 'chrome-launcher.js'));
  const { normalizeGeoResponse } = require(path.join(ROOT, 'src', 'main', 'geo-lookup.js'));
  const { buildProfileHelperFiles } = require(path.join(ROOT, 'src', 'main', 'profile-helper.js'));

  const winFp = fpMod.generateFingerprint('windows', 'stage2-win-1', 158);
  const macFp = fpMod.generateFingerprint('macos', 'stage2-mac-1', 158);
  assert.ok(winFp.rects_seed > 0);
  assert.ok(macFp.rects_seed > 0);
  assert.notStrictEqual(winFp.rects_seed, macFp.rects_seed);
  assert.ok(winFp.webgpu && winFp.webgpu.vendor);
  assert.ok(Array.isArray(macFp.fonts) && macFp.fonts.includes('Helvetica') && !macFp.fonts.includes('Segoe UI'));
  assert.ok(Array.isArray(winFp.fonts) && winFp.fonts.includes('Segoe UI'));

  const geoApi = normalizeGeoResponse('ip-api', {
    status: 'success', query: '1.2.3.4', country: 'Germany', countryCode: 'DE', city: 'Frankfurt', timezone: 'Europe/Berlin', isp: 'Hetzner', lat: 50.1109, lon: 8.6821
  });
  assert.strictEqual(geoApi.lat, 50.1109);
  assert.strictEqual(geoApi.lon, 8.6821);

  const geoInfo = normalizeGeoResponse('ipinfo.io', {
    ip: '5.6.7.8', country: 'US', city: 'New York', timezone: 'America/New_York', org: 'AS1', loc: '40.7128,-74.0060'
  });
  assert.strictEqual(geoInfo.lat, 40.7128);
  assert.strictEqual(geoInfo.lon, -74.006);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-s2-'));
  try {
    const fontsDir = path.join(tmpDir, 'fonts');
    fs.mkdirSync(fontsDir, { recursive: true });
    const winArgs = cl.buildChromeArgs({
      profile: { id: 'p2', os: 'windows', proxy: { enabled: true, proxyIp: '1.2.3.4', lat: 50.11, lon: 8.68 } },
      profileDir: tmpDir,
      fp: { ...macFp, webrtc_mode: 'proxy_only' },
      enginePatched: true,
      hostPlatform: 'win32',
      timezone: 'Europe/Berlin',
      fontsDir
    });
    assert.ok(winArgs.some(a => a.startsWith('--fingerprint-rects-seed=')));
    assert.ok(winArgs.includes('--fingerprint-timezone=Europe/Berlin'));
    assert.ok(winArgs.some(a => a.startsWith('--fingerprint-webgpu-vendor=')));
    assert.ok(winArgs.includes('--fingerprint-webrtc-ip=1.2.3.4'));
    assert.ok(winArgs.includes('--fingerprint-geo=50.11,8.68,50'));
    assert.ok(winArgs.some(a => a.startsWith('--fingerprint-fonts=') && a.includes('Helvetica') && !a.includes('Segoe UI')));
    assert.ok(winArgs.includes(`--fingerprint-fonts-dir=${fontsDir}`));

    // Disabled proxy must NOT leak stale proxyIp or lat/lon from profile.proxy
    const disabledProxyArgs = cl.buildChromeArgs({
      profile: { id: 'p2-off', os: 'windows', proxy: { enabled: false, proxyIp: '1.2.3.4', lat: 50.11, lon: 8.68, accuracy: 25 } },
      profileDir: tmpDir,
      fp: { ...macFp, webrtc_mode: 'proxy_only' },
      enginePatched: true,
      hostPlatform: 'win32',
      fontsDir
    });
    assert.ok(!disabledProxyArgs.some(a => a.startsWith('--fingerprint-webrtc-ip=')), 'Disabled proxy must not emit --fingerprint-webrtc-ip');
    assert.ok(!disabledProxyArgs.some(a => a.startsWith('--fingerprint-geo=')), 'Disabled proxy must not emit --fingerprint-geo');

    // detectNativeTimezoneSupport binary marker detection + cache
    const fakeBin = path.join(tmpDir, 'chrome');
    fs.writeFileSync(fakeBin, 'ELF...--fingerprint-platform...--fingerprint-timezone...END');
    assert.strictEqual(cl.detectPatchedChromeBinary(fakeBin, { noCache: true }), true);
    assert.strictEqual(cl.detectNativeTimezoneSupport(fakeBin, { noCache: true }), true);
    const oldBin = path.join(tmpDir, 'chrome-s1');
    fs.writeFileSync(oldBin, 'ELF...--fingerprint-platform...ONLY');
    assert.strictEqual(cl.detectNativeTimezoneSupport(oldBin, { noCache: true }), false);

    // profile-helper with nativeTimezone: true must NOT override Date.prototype.getTimezoneOffset
    const nativeHelper = buildProfileHelperFiles({
      os: 'windows',
      profileId: 'p2',
      hostPlatform: 'win32',
      timezone: 'Europe/Berlin',
      nativeTimezone: true,
      enginePatched: true,
      fp: winFp
    });
    assert.strictEqual(nativeHelper.contentJs.includes('const targetTz = null;'), true);

    const unpatchedHelper = buildProfileHelperFiles({
      os: 'windows',
      profileId: 'p2',
      hostPlatform: 'win32',
      timezone: 'Europe/Berlin',
      nativeTimezone: false,
      enginePatched: false,
      fp: winFp
    });
    assert.strictEqual(unpatchedHelper.contentJs.includes('navigator.gpu.requestAdapter'), true);
    assert.strictEqual(unpatchedHelper.contentJs.includes('getBoundingClientRect'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 3: locale/accept-language/media-devices/speech-voices/battery flags, Linux cross-OS font filter & clean native profile-helper', () => {
  const vm = require('vm');
  const cl = require(path.join(ROOT, 'src', 'main', 'chrome-launcher.js'));
  const { buildProfileHelperFiles } = require(path.join(ROOT, 'src', 'main', 'profile-helper.js'));

  assert.strictEqual(cl.buildAcceptLanguageList('en-US'), 'en-US,en');
  assert.strictEqual(cl.buildAcceptLanguageList('ru-RU'), 'ru-RU,ru,en-US,en');
  assert.strictEqual(cl.buildBatteryFlag('windows', 'p-win'), '1,0,inf,1');
  const macBat = cl.buildBatteryFlag('macos', 'p-mac');
  assert.match(macBat, /^1,\d+,inf,(0\.\d+|1)$/);
  const [macBatChg, macBatCt, , macBatLvl] = macBat.split(',');
  assert.strictEqual(macBatChg, '1');
  if (Number(macBatLvl) < 1) {
    assert.ok(Number(macBatCt) > 0);
  } else {
    assert.strictEqual(Number(macBatCt), 0);
  }

  const macFp = fpMod.generateFingerprint('macos', 's3-mac-seed', '158', { locale: 'en-US' });
  const linFp = fpMod.generateFingerprint('linux', 's3-lin-seed', '158', { locale: 'ru-RU' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-unit-s3-'));
  try {
    // 1. Linux host spoofing macOS must emit --fingerprint-fonts (without --fingerprint-fonts-dir) + Stage 3 flags
    const linHostMacArgs = cl.buildChromeArgs({
      profile: { id: 's3-mac', os: 'macos' },
      profileDir: tmpDir,
      fp: macFp,
      enginePatched: true,
      hostPlatform: 'linux'
    });
    assert.ok(linHostMacArgs.includes('--fingerprint-locale=en-US'));
    assert.ok(linHostMacArgs.includes('--fingerprint-accept-language=en-US,en'));
    assert.ok(linHostMacArgs.some(a => a.startsWith('--fingerprint-fonts=') && a.includes('Helvetica') && !a.includes('Liberation Sans')));
    assert.ok(!linHostMacArgs.some(a => a.startsWith('--fingerprint-fonts-dir=')));

    const mediaFlag = linHostMacArgs.find(a => a.startsWith('--fingerprint-media-devices='));
    assert.ok(mediaFlag);
    const decodedDevs = JSON.parse(Buffer.from(mediaFlag.split('=')[1], 'base64url').toString('utf8'));
    assert.ok(Array.isArray(decodedDevs) && decodedDevs.some(d => d.l && d.l.includes('MacBook')));

    const voicesFlag = linHostMacArgs.find(a => a.startsWith('--fingerprint-speech-voices='));
    assert.ok(voicesFlag);
    const decodedVoices = JSON.parse(Buffer.from(voicesFlag.split('=')[1], 'base64url').toString('utf8'));
    assert.ok(Array.isArray(decodedVoices) && decodedVoices.length > 0 && typeof decodedVoices[0].n === 'string');

    assert.ok(linHostMacArgs.some(a => /^--fingerprint-battery=1,\d+,inf,/.test(a)));

    // 2. Linux host spoofing Linux keeps Linux fonts unfiltered unless win32, uses Linux MediaDevices (no Realtek/communications), and emits ru-RU accept-language
    const linHostLinArgs = cl.buildChromeArgs({
      profile: { id: 's3-lin', os: 'linux' },
      profileDir: tmpDir,
      fp: linFp,
      enginePatched: true,
      hostPlatform: 'linux'
    });
    assert.ok(linHostLinArgs.includes('--fingerprint-locale=ru-RU'));
    assert.ok(linHostLinArgs.includes('--fingerprint-accept-language=ru-RU,ru,en-US,en'));
    assert.ok(!linHostLinArgs.some(a => a.startsWith('--fingerprint-fonts=')));
    const linMediaFlag = linHostLinArgs.find(a => a.startsWith('--fingerprint-media-devices='));
    assert.ok(linMediaFlag);
    const decodedLinDevs = JSON.parse(Buffer.from(linMediaFlag.split('=')[1], 'base64url').toString('utf8'));
    assert.ok(decodedLinDevs.some(d => d.l && d.l.includes('Built-in Audio Analog Stereo')));
    assert.ok(decodedLinDevs.some(d => d.l && d.l.includes('Integrated Webcam')));
    assert.strictEqual(decodedLinDevs.some(d => d.d === 'communications' || (d.l && d.l.includes('Realtek'))), false);

    const linVoicesFlag = linHostLinArgs.find(a => a.startsWith('--fingerprint-speech-voices='));
    assert.ok(linVoicesFlag);
    const decodedLinVoices = JSON.parse(Buffer.from(linVoicesFlag.split('=')[1], 'base64url').toString('utf8'));
    assert.ok(Array.isArray(decodedLinVoices));
    assert.strictEqual(decodedLinVoices.length, (linFp.speech_voices || []).length);
    if (decodedLinVoices.length > 0) {
      assert.strictEqual(decodedLinVoices[0].r, 1);
    }

    const emptyVoicesArgs = cl.buildChromeArgs({
      profile: { id: 's3-empty-v', os: 'linux' },
      profileDir: tmpDir,
      fp: { ...linFp, speech_voices: [] },
      enginePatched: true,
      hostPlatform: 'linux'
    });
    const emptyVoicesFlag = emptyVoicesArgs.find(a => a.startsWith('--fingerprint-speech-voices='));
    assert.ok(emptyVoicesFlag);
    assert.deepStrictEqual(JSON.parse(Buffer.from(emptyVoicesFlag.split('=')[1], 'base64url').toString('utf8')), []);

    // 3. detectStage3Support checks fingerprint-media-devices marker
    const s3Bin = path.join(tmpDir, 'chrome-s3');
    fs.writeFileSync(s3Bin, 'ELF...--fingerprint-platform...--fingerprint-timezone...--fingerprint-media-devices...END');
    assert.strictEqual(cl.detectStage3Support(s3Bin, { noCache: true }), true);
    const s2Bin = path.join(tmpDir, 'chrome-s2');
    fs.writeFileSync(s2Bin, 'ELF...--fingerprint-platform...--fingerprint-timezone...END');
    assert.strictEqual(cl.detectStage3Support(s2Bin, { noCache: true }), false);

    // 4. profile-helper with Stage 3 native flags leaves Function.prototype.toString / MediaDevices / SpeechSynthesis completely untouched and omits content_scripts
    const s3Helper = buildProfileHelperFiles({
      os: 'macos',
      profileId: 's3-mac',
      speechVoices: macFp.speech_voices,
      webrtcMode: 'proxy_only',
      hostPlatform: 'win32',
      timezone: 'America/New_York',
      nativeTimezone: true,
      nativeMediaDevices: true,
      nativeSpeechVoices: true,
      enginePatched: true,
      fp: macFp
    });
    assert.strictEqual(s3Helper.manifest.content_scripts, undefined);
    assert.strictEqual(s3Helper.contentJs.includes('Function.prototype'), false);
    const s3Sandbox = {
      navigator: { mediaDevices: { enumerateDevices: async () => [] } },
      speechSynthesis: { getVoices: () => [] },
      window: null
    };
    s3Sandbox.window = s3Sandbox;
    vm.createContext(s3Sandbox);
    const origToStr = vm.runInContext('Function.prototype.toString', s3Sandbox);
    const origEnum = s3Sandbox.navigator.mediaDevices.enumerateDevices;
    const origVoices = s3Sandbox.speechSynthesis.getVoices;
    vm.runInContext(s3Helper.contentJs, s3Sandbox);
    assert.strictEqual(vm.runInContext('Function.prototype.toString', s3Sandbox), origToStr);
    assert.strictEqual(s3Sandbox.navigator.mediaDevices.enumerateDevices, origEnum);
    assert.strictEqual(s3Sandbox.speechSynthesis.getVoices, origVoices);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// RUNNER
// =========================================================================
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ✓ ${t.name}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${t.name}`);
      console.error(`    ${err && err.stack ? err.stack : err}`);
    }
  }
  console.log(`\nUnit tests: ${tests.length - failed}/${tests.length} passed.`);
  process.exit(failed > 0 ? 1 : 0);
})();

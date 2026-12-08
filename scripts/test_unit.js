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
  gracefulTerminateProcess
} = require(path.join(ROOT, 'src', 'main', 'chrome-launcher.js'));

const updater = require(path.join(ROOT, 'updater.js'));
const fpMod = require(path.join(ROOT, 'fingerprint.js'));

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

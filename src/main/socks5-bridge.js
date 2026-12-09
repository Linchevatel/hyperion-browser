const net = require('net');

const MAX_HEADER_BYTES = 64 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15000;

/**
 * Parse an HTTP proxy client's initial request buffer (up to \r\n\r\n).
 * Returns null if incomplete, { error } if invalid, or parsed request info.
 */
function parseClientProxyRequest(buf) {
  const headerEnd = buf.indexOf('\r\n\r\n');
  if (headerEnd === -1) {
    if (buf.length > MAX_HEADER_BYTES) {
      return { error: 'HTTP header too large' };
    }
    return null;
  }

  const headRaw = buf.slice(0, headerEnd).toString('utf8');
  const bodyRemainder = buf.slice(headerEnd + 4);
  const lines = headRaw.split('\r\n');
  const requestLine = lines[0] || '';
  const parts = requestLine.split(' ');
  if (parts.length < 3) {
    return { error: 'Malformed HTTP request line' };
  }

  const method = parts[0].toUpperCase();
  const target = parts[1];
  const version = parts.slice(2).join(' ');

  let targetHost = '';
  let targetPort = method === 'CONNECT' ? 443 : 80;
  let rewrittenRequest = null;

  if (method === 'CONNECT') {
    // Handle [ipv6]:port or host:port
    const ipv6Match = target.match(/^\[([^\]]+)\]:(\d+)$/);
    if (ipv6Match) {
      targetHost = ipv6Match[1];
      targetPort = parseInt(ipv6Match[2], 10);
    } else {
      const colonIdx = target.lastIndexOf(':');
      if (colonIdx !== -1) {
        targetHost = target.slice(0, colonIdx);
        targetPort = parseInt(target.slice(colonIdx + 1), 10) || 443;
      } else {
        targetHost = target;
      }
    }
    if (bodyRemainder.length > 0) {
      rewrittenRequest = bodyRemainder;
    }
  } else {
    let originPath = target;
    try {
      if (/^https?:\/\//i.test(target)) {
        const parsed = new URL(target);
        targetHost = parsed.hostname;
        targetPort = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
        originPath = (parsed.pathname || '/') + (parsed.search || '');
      } else {
        // Relative URI — inspect Host header
        const hostHeader = lines.slice(1).find(l => /^host:/i.test(l));
        if (hostHeader) {
          const val = hostHeader.replace(/^host:\s*/i, '').trim();
          const ipv6Match = val.match(/^\[([^\]]+)\](?::(\d+))?$/);
          if (ipv6Match) {
            targetHost = ipv6Match[1];
            targetPort = ipv6Match[2] ? parseInt(ipv6Match[2], 10) : 80;
          } else {
            const [h, pt] = val.split(':');
            targetHost = h;
            targetPort = pt ? parseInt(pt, 10) : 80;
          }
        }
      }
    } catch (e) {
      return { error: 'Invalid proxy target URL' };
    }

    // Rewrite absolute-form request line to origin-form, strip hop-by-hop headers,
    // and force Connection: close so Chromium won't reuse the single-target TCP tunnel for another host.
    const filteredHeaders = lines.slice(1).filter(line => {
      return !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(line);
    });
    filteredHeaders.push('Connection: close');
    const rebuiltHead = [`${method} ${originPath} ${version}`, ...filteredHeaders].join('\r\n') + '\r\n\r\n';
    rewrittenRequest = Buffer.concat([Buffer.from(rebuiltHead, 'utf8'), bodyRemainder]);
  }

  if (!targetHost || !Number.isFinite(targetPort) || targetPort < 1 || targetPort > 65535) {
    return { error: 'Invalid target host or port' };
  }

  return {
    method,
    targetHost,
    targetPort,
    rewrittenRequest
  };
}

function getSocks5ReplyLength(buf) {
  if (buf.length < 4) return null;
  const atyp = buf[3];
  if (atyp === 0x01) return 10; // IPv4 (4 + 4 + 2)
  if (atyp === 0x04) return 22; // IPv6 (4 + 16 + 2)
  if (atyp === 0x03) {
    if (buf.length < 5) return null;
    return 4 + 1 + buf[4] + 2; // Domain
  }
  return -1; // Unsupported ATYP
}

function buildSocks5ConnectRequest(targetHost, targetPort) {
  const hostBuf = Buffer.from(targetHost, 'utf8');
  if (hostBuf.length > 255) {
    throw new Error('Target hostname exceeds 255 bytes');
  }
  return Buffer.concat([
    Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
    hostBuf,
    Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
  ]);
}

function createSocks5Bridge(remoteHost, remotePort, user, pass, options = {}) {
  const handshakeTimeoutMs = options.handshakeTimeoutMs || DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const listenHost = options.listenHost || '127.0.0.1';
  const listenPort = options.listenPort || 0;
  const useAuth = Boolean(user);
  const safeUser = user != null ? String(user) : '';
  const safePass = pass != null ? String(pass) : '';
  const activeSockets = new Set();

  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  };

  const server = net.createServer((clientSocket) => {
    let remoteSocket = null;
    let clientBuffer = Buffer.alloc(0);
    let handshakeDone = false;

    trackSocket(clientSocket);

    const cleanup = () => {
      if (clientSocket && !clientSocket.destroyed) clientSocket.destroy();
      if (remoteSocket && !remoteSocket.destroyed) remoteSocket.destroy();
    };

    clientSocket.setTimeout(handshakeTimeoutMs, cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('close', () => {
      if (remoteSocket && !remoteSocket.destroyed) remoteSocket.destroy();
    });

    const onClientData = (chunk) => {
      if (handshakeDone) return;
      clientBuffer = Buffer.concat([clientBuffer, chunk]);
      const parsed = parseClientProxyRequest(clientBuffer);
      if (parsed === null) return; // Wait for full HTTP headers
      if (parsed.error) {
        cleanup();
        return;
      }

      handshakeDone = true;
      clientSocket.removeListener('data', onClientData);
      // Pause client while SOCKS5 tunnel is established so body/TLS packets aren't lost
      clientSocket.pause();

      const { method, targetHost, targetPort, rewrittenRequest } = parsed;

      remoteSocket = net.connect(remotePort, remoteHost, () => {
        // Method 0x02 (username/password) if credentials exist, else 0x00 (no auth)
        remoteSocket.write(Buffer.from([0x05, 0x01, useAuth ? 0x02 : 0x00]));
      });
      trackSocket(remoteSocket);

      remoteSocket.setTimeout(handshakeTimeoutMs, cleanup);
      remoteSocket.on('error', cleanup);
      remoteSocket.on('close', () => {
        if (clientSocket && !clientSocket.destroyed) clientSocket.destroy();
      });

      let state = 'GREET';
      let remoteBuffer = Buffer.alloc(0);

      const sendConnect = () => {
        let reqBuf;
        try {
          reqBuf = buildSocks5ConnectRequest(targetHost, targetPort);
        } catch (e) {
          cleanup();
          return;
        }
        state = 'CONNECT';
        remoteSocket.write(reqBuf);
      };

      const onRemoteData = (rChunk) => {
        remoteBuffer = Buffer.concat([remoteBuffer, rChunk]);

        while (state !== 'STREAM') {
          if (state === 'GREET') {
            if (remoteBuffer.length < 2) return;
            const ver = remoteBuffer[0];
            const selectedMethod = remoteBuffer[1];
            remoteBuffer = remoteBuffer.slice(2);

            const expectedMethod = useAuth ? 0x02 : 0x00;
            if (ver !== 0x05 || selectedMethod !== expectedMethod) {
              cleanup();
              return;
            }

            if (useAuth) {
              const uBuf = Buffer.from(safeUser, 'utf8');
              const pBuf = Buffer.from(safePass, 'utf8');
              if (uBuf.length > 255 || pBuf.length > 255) {
                cleanup();
                return;
              }
              const authBuf = Buffer.concat([
                Buffer.from([0x01, uBuf.length]),
                uBuf,
                Buffer.from([pBuf.length]),
                pBuf
              ]);
              state = 'AUTH';
              remoteSocket.write(authBuf);
            } else {
              sendConnect();
            }
          } else if (state === 'AUTH') {
            if (remoteBuffer.length < 2) return;
            const status = remoteBuffer[1];
            remoteBuffer = remoteBuffer.slice(2);
            if (status !== 0x00) {
              cleanup();
              return;
            }
            sendConnect();
          } else if (state === 'CONNECT') {
            const replyLen = getSocks5ReplyLength(remoteBuffer);
            if (replyLen === null) return;
            if (replyLen < 0 || remoteBuffer.length < replyLen) {
              if (replyLen < 0) cleanup();
              return;
            }

            const rep = remoteBuffer[1];
            remoteBuffer = remoteBuffer.slice(replyLen);
            if (rep !== 0x00) {
              cleanup();
              return;
            }

            state = 'STREAM';
            remoteSocket.removeListener('data', onRemoteData);
            clientSocket.setTimeout(0);
            remoteSocket.setTimeout(0);

            if (method === 'CONNECT') {
              clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => {
                if (rewrittenRequest && rewrittenRequest.length > 0 && !remoteSocket.destroyed) {
                  remoteSocket.write(rewrittenRequest);
                }
                if (remoteBuffer.length > 0 && !clientSocket.destroyed) {
                  clientSocket.write(remoteBuffer);
                  remoteBuffer = Buffer.alloc(0);
                }
                clientSocket.resume();
                clientSocket.pipe(remoteSocket);
                remoteSocket.pipe(clientSocket);
              });
            } else {
              if (rewrittenRequest && rewrittenRequest.length > 0) {
                remoteSocket.write(rewrittenRequest);
              }
              if (remoteBuffer.length > 0 && !clientSocket.destroyed) {
                clientSocket.write(remoteBuffer);
                remoteBuffer = Buffer.alloc(0);
              }
              clientSocket.resume();
              clientSocket.pipe(remoteSocket);
              remoteSocket.pipe(clientSocket);
            }
          }
        }
      };

      remoteSocket.on('data', onRemoteData);
    };

    clientSocket.on('data', onClientData);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, listenHost, () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((res) => {
          for (const sock of activeSockets) {
            try { sock.destroy(); } catch (e) {}
          }
          activeSockets.clear();
          server.close(() => res());
        })
      });
    });
  });
}

function injectHttpProxyAuth(buf, user, pass) {
  const headerEnd = buf.indexOf('\r\n\r\n');
  if (headerEnd === -1) {
    if (buf.length > MAX_HEADER_BYTES) {
      return { error: 'HTTP header too large' };
    }
    return null;
  }

  const headRaw = buf.slice(0, headerEnd).toString('utf8');
  const bodyRemainder = buf.slice(headerEnd + 4);
  const lines = headRaw.split('\r\n');
  const requestLine = lines[0] || '';
  const parts = requestLine.split(' ');
  if (parts.length < 3) {
    return { error: 'Malformed HTTP request line' };
  }

  const isConnect = parts[0].toUpperCase() === 'CONNECT';
  const hasAuthUser = user != null && String(user) !== '';
  const safeUser = hasAuthUser ? String(user) : '';
  const safePass = pass != null ? String(pass) : '';

  const filteredHeaders = lines.slice(1).filter((line) => {
    if (hasAuthUser && /^proxy-authorization:/i.test(line)) return false;
    if (!isConnect && /^(proxy-connection|connection|keep-alive):/i.test(line)) return false;
    return true;
  });
  if (hasAuthUser) {
    const authHeader = 'Proxy-Authorization: Basic ' + Buffer.from(`${safeUser}:${safePass}`, 'utf8').toString('base64');
    filteredHeaders.push(authHeader);
  }
  if (!isConnect) {
    filteredHeaders.push('Proxy-Connection: close');
    filteredHeaders.push('Connection: close');
  }

  const rebuiltHead = [requestLine, ...filteredHeaders].join('\r\n') + '\r\n\r\n';
  return {
    isConnect,
    payload: Buffer.concat([Buffer.from(rebuiltHead, 'utf8'), bodyRemainder])
  };
}

function rewriteProxyResponseHeaders(headRaw) {
  const lines = headRaw.split('\r\n');
  const statusLine = lines[0] || '';
  const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})\b/i);
  const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0;

  let contentLength = null;
  let isChunked = false;
  const filtered = lines.slice(1).filter((line) => {
    if (/^(connection|proxy-connection|keep-alive):/i.test(line)) return false;
    const clMatch = line.match(/^content-length:\s*(\d+)/i);
    if (clMatch) contentLength = parseInt(clMatch[1], 10);
    if (/^transfer-encoding:\s*.*chunked/i.test(line)) isChunked = true;
    return true;
  });

  if (statusCode === 204 || statusCode === 304) {
    contentLength = 0;
  }
  if (isChunked) {
    contentLength = null;
  }

  filtered.push('Connection: close');
  filtered.push('Proxy-Connection: close');

  return {
    statusCode,
    contentLength,
    isChunked,
    headBuf: Buffer.from([statusLine, ...filtered].join('\r\n') + '\r\n\r\n', 'utf8')
  };
}

function createHttpAuthBridge(remoteHost, remotePort, user, pass, options = {}) {
  const tls = require('tls');
  const handshakeTimeoutMs = options.handshakeTimeoutMs || DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const listenHost = options.listenHost || '127.0.0.1';
  const listenPort = options.listenPort || 0;
  const isTlsProxy = String(options.protocol || 'http').toLowerCase() === 'https';
  const activeSockets = new Set();

  const trackSocket = (sock) => {
    if (!sock) return;
    activeSockets.add(sock);
    sock.once('close', () => activeSockets.delete(sock));
  };

  const server = net.createServer((clientSocket) => {
    let remoteSocket = null;
    let clientBuffer = Buffer.alloc(0);
    let handshakeDone = false;

    trackSocket(clientSocket);

    const cleanup = () => {
      if (clientSocket && !clientSocket.destroyed) clientSocket.destroy();
      if (remoteSocket && !remoteSocket.destroyed) remoteSocket.destroy();
    };

    clientSocket.setTimeout(handshakeTimeoutMs, cleanup);
    clientSocket.on('error', cleanup);
    clientSocket.on('close', () => {
      if (remoteSocket && !remoteSocket.destroyed) remoteSocket.destroy();
    });

    const onClientData = (chunk) => {
      if (handshakeDone) return;
      clientBuffer = Buffer.concat([clientBuffer, chunk]);
      const rewritten = injectHttpProxyAuth(clientBuffer, user, pass);
      if (rewritten === null) return;
      if (rewritten.error) {
        cleanup();
        return;
      }

      handshakeDone = true;
      clientSocket.removeListener('data', onClientData);
      clientSocket.pause();

      const onConnected = () => {
        let remoteBuffer = Buffer.alloc(0);
        let responseDone = false;

        const onClientBody = (d) => {
          if (responseDone || !remoteSocket || remoteSocket.destroyed) {
            cleanup();
            return;
          }
          remoteSocket.write(d);
        };

        const finishNonTunnel = () => {
          responseDone = true;
          clientSocket.removeListener('data', onClientBody);
          if (remoteSocket && !remoteSocket.destroyed) {
            remoteSocket.destroy();
          }
          if (clientSocket && !clientSocket.destroyed) {
            clientSocket.end();
          }
        };

        const onRemoteData = (rChunk) => {
          remoteBuffer = Buffer.concat([remoteBuffer, rChunk]);

          while (!responseDone) {
            const headerEnd = remoteBuffer.indexOf('\r\n\r\n');
            if (headerEnd === -1) {
              if (remoteBuffer.length > MAX_HEADER_BYTES) {
                cleanup();
              }
              return;
            }

            const headRaw = remoteBuffer.slice(0, headerEnd).toString('utf8');
            const bodyRemainder = remoteBuffer.slice(headerEnd + 4);
            const parsedResp = rewriteProxyResponseHeaders(headRaw);

            // Handle interim 1xx (e.g., 100 Continue) before final response headers
            if (!rewritten.isConnect && parsedResp.statusCode >= 100 && parsedResp.statusCode < 200) {
              if (!clientSocket.destroyed) {
                clientSocket.write(remoteBuffer.slice(0, headerEnd + 4));
              }
              remoteBuffer = bodyRemainder;
              continue;
            }

            remoteSocket.removeListener('data', onRemoteData);
            clientSocket.setTimeout(0);
            remoteSocket.setTimeout(0);

            if (rewritten.isConnect && parsedResp.statusCode >= 200 && parsedResp.statusCode < 300) {
              // Opaque 2xx CONNECT tunnel established
              if (!clientSocket.destroyed) {
                clientSocket.write(remoteBuffer);
              }
              remoteBuffer = Buffer.alloc(0);
              clientSocket.resume();
              clientSocket.pipe(remoteSocket);
              remoteSocket.pipe(clientSocket);
              return;
            }

            // Either non-2xx CONNECT rejection or plain HTTP response:
            // never allow socket reuse on the proxy bridge.
            if (rewritten.isConnect) {
              clientSocket.removeListener('data', onClientBody);
              clientSocket.on('data', cleanup);
              clientSocket.resume();
            }

            if (!clientSocket.destroyed) {
              clientSocket.write(parsedResp.headBuf);
            }

            if (parsedResp.contentLength !== null) {
              let sentBody = 0;
              if (bodyRemainder.length > 0 && !clientSocket.destroyed) {
                const slice = bodyRemainder.slice(0, parsedResp.contentLength);
                if (slice.length > 0) {
                  clientSocket.write(slice);
                  sentBody += slice.length;
                }
              }
              if (sentBody >= parsedResp.contentLength) {
                finishNonTunnel();
                return;
              }
              const onBodyChunk = (chunk) => {
                const remaining = parsedResp.contentLength - sentBody;
                const slice = chunk.slice(0, Math.max(0, remaining));
                if (slice.length > 0 && !clientSocket.destroyed) {
                  clientSocket.write(slice);
                  sentBody += slice.length;
                }
                if (sentBody >= parsedResp.contentLength) {
                  remoteSocket.removeListener('data', onBodyChunk);
                  finishNonTunnel();
                }
              };
              remoteSocket.on('data', onBodyChunk);
              remoteSocket.once('end', finishNonTunnel);
            } else {
              if (bodyRemainder.length > 0 && !clientSocket.destroyed) {
                clientSocket.write(bodyRemainder);
              }
              remoteSocket.pipe(clientSocket);
              remoteSocket.once('end', () => {
                responseDone = true;
                clientSocket.removeListener('data', onClientBody);
              });
            }
            return;
          }
        };

        remoteSocket.on('data', onRemoteData);
        if (!remoteSocket.destroyed) {
          remoteSocket.write(rewritten.payload);
        }
        if (!rewritten.isConnect) {
          clientSocket.on('data', onClientBody);
          clientSocket.resume();
        }
      };

      if (isTlsProxy) {
        const tlsOptions = {
          host: remoteHost,
          port: remotePort
        };
        if (net.isIP(remoteHost) === 0) {
          tlsOptions.servername = remoteHost;
        }
        remoteSocket = tls.connect(tlsOptions, onConnected);
      } else {
        remoteSocket = net.connect(remotePort, remoteHost, onConnected);
      }

      trackSocket(remoteSocket);
      remoteSocket.setTimeout(handshakeTimeoutMs, cleanup);
      remoteSocket.on('error', cleanup);
      remoteSocket.on('close', () => {
        if (clientSocket && !clientSocket.destroyed) clientSocket.destroy();
      });
    };

    clientSocket.on('data', onClientData);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, listenHost, () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((res) => {
          for (const sock of activeSockets) {
            try { sock.destroy(); } catch (e) {}
          }
          activeSockets.clear();
          server.close(() => res());
        })
      });
    });
  });
}

module.exports = {
  createSocks5Bridge,
  createHttpAuthBridge,
  injectHttpProxyAuth,
  rewriteProxyResponseHeaders,
  parseClientProxyRequest,
  getSocks5ReplyLength,
  buildSocks5ConnectRequest
};

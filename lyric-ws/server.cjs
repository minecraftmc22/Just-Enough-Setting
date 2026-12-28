// mods/Just-Enough-Setting/lyric-ws/server.cjs
// 歌词 WebSocket 服务（跑在 Electron 主进程）：只监听本机 127.0.0.1，端口可配置并持久化。
//
// 协议：
//   - 连接：ws://127.0.0.1:<port>/（也可带 ?mode=line 或 ?mode=word 自动订阅）
//   - 请求：{"type":"subscribe","mode":"line"|"word"}  设置订阅并立即回一份当前歌词，之后有变化就推
//           {"type":"get","mode":"line"|"word"}        只回一份当前歌词
//           {"type":"unsubscribe"}                      取消订阅
//   - 回复：{"type":"lyric","mode":"line"|"word",song:{id,title,artist,album,coverUrl},state,position,duration,lineCount,
//            line:{...},previousLine,nextLine}；word 模式另含 word / words / revealedWords / wordCount。
//
// 歌词内容由渲染侧（lyric-ws/bridge.mjs + protocol.mjs）整理后经 rpc 送来；这里只做去重广播。
// 没有鉴权也没有 TLS，所以固定只绑回环地址；另外校验浏览器 Origin，只接受本地脚本、本机页面
// 与 file:// / opaque 页面，避免任意网页用 WebSocket 读走当前歌词。

'use strict';

const http = require('node:http');
const ws = require('../remote/ws.cjs');

const DEFAULT_PORT = 8765;
const HOST = '127.0.0.1';
const STORAGE_KEYS = Object.freeze({
  enabled: 'lyricWs.enabled.v1',
  port: 'lyricWs.port.v1',
});
const MODES = Object.freeze(['line', 'word']);
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_CLIENTS = 32;

const normalizeMode = (value) => {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'line' || text === 'lines') return 'line';
  if (text === 'word' || text === 'words') return 'word';
  return '';
};

const normalizePort = (value) => {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const next = Number(value.trim());
    return next >= 0 && next <= 65535 ? next : null;
  }
  return null;
};

/** 浏览器 Origin：本地脚本没有 Origin 一律放行；只拦非本机网页。 */
const isLocalOrigin = (raw) => {
  if (raw === undefined || raw === null || raw === '') return true;
  const text = String(raw).trim();
  if (!text || text.toLowerCase() === 'null') return true;
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'file:') return true;
    if (!['http:', 'https:', 'ws:', 'wss:', 'app:', 'tauri:'].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host === '[::1]'
      || host.endsWith('.localhost');
  } catch {
    return false;
  }
};

const emptyPayload = (mode) => (mode === 'word'
  ? {
    type: 'lyric',
    mode: 'word',
    song: null,
    state: 'stopped',
    position: 0,
    duration: 0,
    lineCount: 0,
    line: null,
    revealedWords: 0,
    wordCount: 0,
    word: null,
    words: [],
  }
  : {
    type: 'lyric',
    mode: 'line',
    song: null,
    state: 'stopped',
    position: 0,
    duration: 0,
    lineCount: 0,
    line: null,
  });

const sendJson = (res, status, body) => {
  try {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
  } catch { /* 连接可能已关闭 */ }
};

/** 校验并克隆一条渲染侧送来的消息；坏数据不进入广播。 */
const sanitizePayload = (value, mode) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.type !== 'lyric' || value.mode !== mode) return null;
  try {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 把客户端发来的请求归一化成动作与模式。 */
const parseRequest = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { action: 'invalid' };
  const rawType = String(value.type ?? value.action ?? value.request ?? '').trim().toLowerCase();
  const rawMode = String(value.mode ?? '').trim().toLowerCase();
  const mode = normalizeMode(rawMode);

  if (rawType === 'unsubscribe' || rawType === 'stop') return { action: 'unsubscribe' };
  if (['subscribe', 'sub', 'watch'].includes(rawType)) {
    if (rawMode && !mode) return { action: 'invalid-mode' };
    return { action: 'subscribe', mode: mode || 'line' };
  }
  if (['get', 'request', 'fetch'].includes(rawType)) {
    if (rawMode && !mode) return { action: 'invalid-mode' };
    return { action: 'get', mode: mode || 'line' };
  }
  const typeMode = normalizeMode(rawType);
  if (typeMode) {
    if (rawMode && !mode) return { action: 'invalid-mode' };
    return { action: 'get', mode: typeMode };
  }
  // 兼容只写 {"mode":"word"} 的客户端：默认按订阅处理。
  if (!rawType && rawMode) {
    if (!mode) return { action: 'invalid-mode' };
    return { action: 'subscribe', mode };
  }
  return { action: 'invalid' };
};

function createLyricWsServer({ api = null, log = null } = {}) {
  const rawStorage = api?.storage ?? null;
  const storage = rawStorage && typeof rawStorage.get === 'function'
    ? rawStorage
    : (rawStorage?.data && typeof rawStorage.data.get === 'function' ? rawStorage.data : null);

  let enabled = false;
  let port = DEFAULT_PORT;
  let server = null;
  let wsServer = null;
  let startError = '';
  let startPromise = null;
  let pendingListen = null;
  let currentPayloads = { line: null, word: null };
  let lastSent = { line: '', word: '' };

  const persist = (key, value) => {
    if (!storage || typeof storage.set !== 'function') return;
    Promise.resolve(storage.set(key, value)).catch((error) => {
      log?.warn?.(`[lyric-ws] could not persist ${key}`, error);
    });
  };

  const readStored = (key) => {
    if (!storage) return Promise.resolve(undefined);
    return Promise.resolve(storage.get(key)).catch((error) => {
      log?.warn?.(`[lyric-ws] could not read ${key}`, error);
      return undefined;
    });
  };

  const ready = Promise.all([readStored(STORAGE_KEYS.enabled), readStored(STORAGE_KEYS.port)])
    .then(([storedEnabled, storedPort]) => {
      enabled = storedEnabled === true;
      const stored = normalizePort(storedPort);
      if (stored !== null) port = stored;
    });

  const clientCounts = () => {
    const counts = { total: 0, line: 0, word: 0 };
    if (!wsServer) return counts;
    for (const client of wsServer.clients) {
      counts.total += 1;
      if (client.meta?.mode === 'line') counts.line += 1;
      else if (client.meta?.mode === 'word') counts.word += 1;
    }
    return counts;
  };

  const status = () => {
    const running = Boolean(server && server.listening);
    const actualPort = running ? Number(server.address()?.port) || 0 : 0;
    return {
      available: true,
      reason: startError || '',
      enabled,
      running,
      port,
      actualPort,
      host: HOST,
      url: running && actualPort > 0 ? `ws://${HOST}:${actualPort}/` : '',
      clients: clientCounts(),
    };
  };

  const broadcastMode = (mode, text) => {
    if (!wsServer) return;
    for (const client of [...wsServer.clients]) {
      if (client.meta?.mode !== mode || !client.isOpen()) continue;
      client.send(text);
    }
  };

  const sendCurrent = (client, mode) => {
    const payload = currentPayloads[mode] || emptyPayload(mode);
    try {
      client.send(JSON.stringify(payload));
    } catch { /* 连接可能刚断 */ }
  };

  const sendError = (client, error) => {
    client.send(JSON.stringify({ type: 'error', error }));
  };

  const handleClientMessage = (client, text) => {
    if (typeof text !== 'string' || text.length === 0) {
      sendError(client, 'invalid-request');
      return;
    }
    if (text.length > MAX_REQUEST_BYTES) {
      sendError(client, 'request-too-large');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError(client, 'invalid-json');
      return;
    }
    const request = parseRequest(parsed);
    if (request.action === 'subscribe') {
      client.meta.mode = request.mode;
      sendCurrent(client, request.mode);
      return;
    }
    if (request.action === 'get') {
      sendCurrent(client, request.mode);
      return;
    }
    if (request.action === 'unsubscribe') {
      client.meta.mode = null;
      client.send(JSON.stringify({ type: 'unsubscribed' }));
      return;
    }
    if (request.action === 'invalid-mode') {
      sendError(client, 'invalid-mode');
      return;
    }
    sendError(client, 'invalid-request');
  };

  const ingest = (payloads) => {
    if (!payloads || typeof payloads !== 'object') return false;
    let accepted = false;
    for (const mode of MODES) {
      const next = sanitizePayload(payloads[mode], mode);
      if (!next) continue;
      accepted = true;
      currentPayloads[mode] = next;
      const text = JSON.stringify(next);
      if (text === lastSent[mode]) continue;
      lastSent[mode] = text;
      broadcastMode(mode, text);
    }
    return accepted;
  };

  const handleHttp = (req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${HOST}`).pathname;
    } catch { /* 用默认 / */ }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/health')) {
      sendJson(res, 200, {
        ok: true,
        service: 'just-enough-setting-lyric-ws',
        modes: MODES,
        clients: clientCounts(),
      });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not-found' });
  };

  const listenOn = (portToUse) => {
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    let settled = false;
    const settle = (settleFn, value) => {
      if (settled) return;
      settled = true;
      settleFn(value);
    };

    const next = http.createServer((req, res) => {
      try {
        handleHttp(req, res);
      } catch (error) {
        log?.warn?.('[lyric-ws] request handler threw', error);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal' });
      }
    });
    const nextWs = ws.attach(next, {
      log,
      onConnection: (client, req) => {
        if (!isLocalOrigin(req.headers.origin)) {
          client.send(JSON.stringify({ type: 'error', error: 'origin-not-allowed' }));
          client.close();
          return;
        }
        if (nextWs.clients.size > MAX_CLIENTS) {
          client.send(JSON.stringify({ type: 'error', error: 'too-many-clients' }));
          client.close();
          return;
        }
        client.meta.mode = null;
        try {
          const url = new URL(req.url || '/', `http://${HOST}`);
          const queryMode = normalizeMode(url.searchParams.get('mode') || '');
          if (queryMode) client.meta.mode = queryMode;
        } catch { /* 忽略解析不了的 URL */ }
        client.onMessage((text) => handleClientMessage(client, text));
        if (client.meta.mode) sendCurrent(client, client.meta.mode);
      },
    });
    nextWs.startHeartbeat(10000);

    const discard = () => {
      try { nextWs.stopHeartbeat(); } catch { /* noop */ }
      try { nextWs.closeAll(); } catch { /* noop */ }
      try { next.close(); } catch { /* noop */ }
      if (server === next) { server = null; wsServer = null; }
    };
    const onError = (error) => {
      next.removeListener('listening', onListening);
      if (pendingListen?.next === next) pendingListen = null;
      discard();
      settle(rejectPromise, error);
    };
    const onListening = () => {
      next.removeListener('error', onError);
      if (pendingListen?.next === next) pendingListen = null;
      if (settled) {
        discard();
        return;
      }
      next.on('error', (error) => {
        startError = error?.message || String(error);
        log?.warn?.('[lyric-ws] server error', error);
      });
      server = next;
      wsServer = nextWs;
      settle(resolvePromise, status());
    };
    const handle = {
      next,
      cancel: () => {
        if (settled) return;
        next.removeListener('listening', onListening);
        next.removeListener('error', onError);
        if (pendingListen === handle) pendingListen = null;
        discard();
        settle(rejectPromise, new Error('cancelled'));
      },
    };
    pendingListen = handle;
    next.once('error', onError);
    next.once('listening', onListening);
    try {
      next.listen(portToUse, HOST);
    } catch (error) {
      onError(error);
    }
    return promise;
  };

  const start = () => {
    if (server && server.listening) return Promise.resolve(status());
    // 同一次启动被并发调用时复用同一个 Promise，绝不创建第二对 HTTP/WS 实例。
    if (startPromise) return startPromise;
    startError = '';
    currentPayloads = { line: null, word: null };
    lastSent = { line: '', word: '' };
    let current;
    current = listenOn(port).catch((error) => {
      // 用户刚好关掉服务时取消启动不是错误，别把 cancelled 留在状态里。
      if (error?.message !== 'cancelled') startError = error?.message || String(error);
      throw error;
    }).finally(() => {
      if (startPromise === current) startPromise = null;
    });
    startPromise = current;
    return current;
  };

  const stop = () => {
    startError = '';
    // 启动还没进入 listening 时也要能取消：否则旧启动的 Promise 永远不 settle，
    // 它迟到的 listening 还会覆盖掉接下来的状态。
    startPromise = null;
    if (pendingListen) {
      const pending = pendingListen;
      pendingListen = null;
      pending.cancel();
    }
    if (wsServer) {
      try { wsServer.stopHeartbeat(); } catch { /* noop */ }
      try { wsServer.closeAll(); } catch { /* noop */ }
      wsServer = null;
    }
    if (server) {
      const old = server;
      server = null;
      try { old.close(); } catch { /* noop */ }
    }
    currentPayloads = { line: null, word: null };
    lastSent = { line: '', word: '' };
  };

  return {
    ready,
    start,
    stop,
    ingest,
    status,
    setEnabled(value) {
      if (typeof value !== 'boolean') return enabled;
      enabled = value;
      persist(STORAGE_KEYS.enabled, enabled);
      return enabled;
    },
    setPort(value) {
      const next = normalizePort(value);
      if (next === null) return null;
      port = next;
      persist(STORAGE_KEYS.port, port);
      return port;
    },
    get enabled() {
      return enabled;
    },
    get port() {
      return port;
    },
  };
}

module.exports = {
  createLyricWsServer,
  DEFAULT_PORT,
  HOST,
  STORAGE_KEYS,
  normalizeMode,
  normalizePort,
};

/*
 * 最小 WebSocket 服务端（RFC 6455 子集），零依赖。
 *
 * 为什么不打包 `ws` npm 包：模组受宿主 computeModDigest 的 2000 文件 / 64MB 上限约束，
 * 而这里只需要服务端最基本的能力——握手、收文本帧、发文本帧、ping/pong、广播、关闭。
 * 手写约 200 行、纯 Node 内置模块，比 esbuild 打一个 vendor.cjs 更省事也更透明。
 *
 * 支持的帧：Text(0x1)、Close(0x8)、Ping(0x9)、Pong(0xA)、Continuation(0x0)。
 * 客户端（浏览器 / OkHttp）发来的帧必须带掩码，按规范解码；服务端发帧不掩码。
 * 不支持：二进制帧当文本处理、permessage-deflate 扩展（客户端不带这个扩展时无所谓）。
 */

'use strict';

const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xA };
const MAX_FRAME = 8 * 1024 * 1024; // 单条消息上限 8MB（歌词分片后远小于此）

const acceptKey = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');

/** 编码一个服务端帧（不掩码）。 */
const encodeFrame = (opcode, payload) => {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, data]);
};

/**
 * 把一个升级到 WebSocket 的 socket 包成 client。
 * @returns {{send:Function, ping:Function, close:Function, onMessage:Function, meta:object, isOpen:Function}}
 */
function wrapSocket(socket, head) {
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let open = true;
  let fragments = [];
  let fragOpcode = 0;
  let messageHandler = null;
  let closeHandler = null;
  // meta 是给调用方挂信息的（deviceName / tokenHash），顺便记三个时间戳当存活判据：
  // connectedAt 握手成功、lastActivityAt 收到过任何帧、lastPongAt 收到过 pong。
  // 手机被系统冻结时这三样都会停，服务端据此知道「它只是睡着了」，而不是真的下线。
  const meta = { connectedAt: Date.now(), lastActivityAt: Date.now(), lastPongAt: 0 };

  const cleanup = () => {
    if (!open) return;
    open = false;
    try { closeHandler?.(); } catch { /* 用户回调不打断清理 */ }
  };

  socket.on('error', () => cleanup());
  socket.on('close', () => cleanup());
  socket.on('end', () => cleanup());

  socket.on('data', (chunk) => {
    if (!open) return;
    meta.lastActivityAt = Date.now();
    buffer = Buffer.concat([buffer, chunk]);
    try {
      parse();
    } catch (error) {
      // 帧格式错误：直接关闭，避免死循环。
      try { socket.destroy(); } catch { /* noop */ }
      cleanup();
    }
  });

  function parse() {
    while (open && buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) throw new Error('rsv bits set (no extensions negotiated)');

      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const high = buffer.readUInt32BE(2);
        if (high !== 0) throw new Error('frame too large');
        len = buffer.readUInt32BE(6);
        offset = 10;
      }
      if (len > MAX_FRAME) throw new Error('frame exceeds limit');
      if (!masked) throw new Error('client frame must be masked');

      if (buffer.length < offset + 4 + len) return; // 帧未收齐
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(len);
      const start = offset + 4;
      for (let i = 0; i < len; i += 1) payload[i] = buffer[start + i] ^ mask[i & 3];
      buffer = buffer.subarray(start + len);

      handleFrame(fin, opcode, payload);
    }
  }

  function handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP.PING:
        try { socket.write(encodeFrame(OP.PONG, payload)); } catch { /* noop */ }
        break;
      case OP.PONG:
        // 心跳的回执：这是判断「对面还活着」最可靠的信号，比业务帧稳（暂停时业务帧会静默）。
        meta.lastPongAt = Date.now();
        break;
      case OP.CLOSE:
        try { socket.write(encodeFrame(OP.CLOSE, Buffer.alloc(0))); } catch { /* noop */ }
        try { socket.end(); } catch { /* noop */ }
        cleanup();
        break;
      case OP.TEXT:
      case OP.BINARY:
      case OP.CONT:
        if (opcode === OP.CONT) {
          fragments.push(payload);
        } else {
          fragOpcode = opcode;
          fragments = [payload];
        }
        if (fin) {
          const merged = Buffer.concat(fragments);
          fragments = [];
          const text = merged.toString('utf8');
          try { messageHandler?.(text); } catch { /* 用户回调异常不打断解析 */ }
        }
        break;
      default:
        throw new Error(`unknown opcode ${opcode}`);
    }
  }

  const client = {
    meta,
    isOpen: () => open,
    send(text) {
      if (!open || socket.destroyed) return false;
      try {
        socket.write(encodeFrame(OP.TEXT, text));
        return true;
      } catch { return false; }
    },
    ping() {
      if (!open || socket.destroyed) return;
      try { socket.write(encodeFrame(OP.PING, Buffer.alloc(0))); } catch { /* noop */ }
    },
    close() {
      if (!open) return;
      try { socket.write(encodeFrame(OP.CLOSE, Buffer.alloc(0))); } catch { /* noop */ }
      try { socket.end(); } catch { /* noop */ }
      cleanup();
    },
    onMessage(handler) { messageHandler = handler; },
    onClose(handler) { closeHandler = handler; },
  };
  return client;
}

/**
 * 把一个 node:http server 升级成 WebSocket 服务端。
 * @param {import('node:http').Server} server
 * @param {object} options
 * @param {(client:object, req:object)=>void} options.onConnection 新连接回调（在这里做鉴权）
 * @param {(client:object)=>void} [options.onDisconnect] 连接断开回调（用 meta 记录最后活跃时间）
 * @returns {{clients:Set, broadcast:(text:string)=>void, closeAll:()=>void, startHeartbeat:()=>void, stopHeartbeat:()=>void}}
 */
function attach(server, { onConnection = null, onDisconnect = null, log = null } = {}) {
  const clients = new Set();
  let heartbeat = null;

  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const connection = String(req.headers.connection || '').toLowerCase();
    if (upgrade !== 'websocket' || !connection.includes('upgrade') || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = acceptKey(key);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    );
    const client = wrapSocket(socket, head);
    clients.add(client);
    client.onClose(() => {
      clients.delete(client);
      // 断开时把「最后一次还活着的时间」交出去：手机被冻结后 socket 被系统 abort，
      // 上层要拿这个时间做在线宽限，否则面板会立刻显示离线。
      try { onDisconnect?.(client); } catch { /* 用户回调异常不影响清理 */ }
    });
    try {
      onConnection?.(client, req);
    } catch (error) {
      log?.warn?.('remote ws connection handler threw', error);
      client.close();
    }
  });

  const broadcast = (text) => {
    for (const client of clients) client.send(text);
  };
  const closeAll = () => {
    for (const client of [...clients]) client.close();
    clients.clear();
  };
  /**
   * 心跳：每 intervalMs 发一次 ping，同时清掉「看着连着、其实早就死了」的连接。
   *
   * ping 只发不收的时候，被冻结/掉网的手机 socket 会一直赖在 clients 里，面板永远显示在线、
   * 广播也一直往它身上写——所以这里按 lastActivityAt（任何帧都算，含 pong）判死：
   * 超过 4 个心跳周期没有任何动静就主动关掉，让上层走「宽限 → 离线」的判定。
   */
  const startHeartbeat = (intervalMs = 10000) => {
    if (heartbeat) return;
    const deadAfterMs = intervalMs * 4;
    heartbeat = setInterval(() => {
      const now = Date.now();
      for (const client of clients) {
        if (!client.isOpen()) {
          clients.delete(client);
          continue;
        }
        const seen = client.meta?.lastActivityAt || client.meta?.connectedAt || 0;
        if (seen && now - seen > deadAfterMs) {
          log?.warn?.('remote ws dropped silent client', { deviceName: client.meta?.deviceName, silentMs: now - seen });
          client.close();
          continue;
        }
        client.ping();
      }
    }, intervalMs);
    heartbeat.unref?.();
  };
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };

  return { clients, broadcast, closeAll, startHeartbeat, stopHeartbeat };
}

module.exports = { attach, encodeFrame };

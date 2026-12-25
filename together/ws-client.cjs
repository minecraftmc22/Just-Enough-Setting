// mods/Just-Enough-Setting/together/ws-client.cjs
// 零依赖 WebSocket 客户端（RFC 6455 子集），只服务 Listen Together 连接 Canopy-Server。
//
// 支持 ws:// / wss://、Upgrade 握手与 Sec-WebSocket-Accept 校验、掩码发送、服务端
// 7/16/64 位长度帧、分片重组、Ping/Pong 与 Close。不支持扩展、二进制消息（按文本处理）。
// 所有回调都包了 try/catch，协议错误通过 onError/onClose 上报，不会让主进程崩溃。

'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { LIMITS } = require('./protocol.cjs');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xA };
const MAX_FRAME = LIMITS?.WS_MAX_FRAME || 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15000;
const CLOSE_FLUSH_MS = 1000;

const acceptKey = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');

/** 客户端发出的帧必须带掩码（RFC 6455 §5.3）。 */
function encodeClientFrame(opcode, payload) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
    const len = data.length;
    let header;
    if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = 0x80 | len;
    } else if (len <= 0xffff) {
        header = Buffer.alloc(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.alloc(10);
        header[1] = 0x80 | 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len, 6);
    }
    header[0] = 0x80 | (opcode & 0x0f); // FIN=1
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ mask[i & 3];
    return Buffer.concat([header, mask, masked]);
}

/** 关闭帧载荷：2 字节状态码 + UTF-8 原因（控制帧总长 <=125）。 */
function closePayload(code, reason) {
    const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
    const out = Buffer.alloc(2 + reasonBuf.length);
    out.writeUInt16BE(Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000, 0);
    reasonBuf.copy(out, 2);
    return out;
}

function parseWsUrl(url) {
    const parsed = new URL(String(url || ''));
    const secure = parsed.protocol === 'wss:';
    if (!secure && parsed.protocol !== 'ws:') throw new Error('ws-client supports only ws:// and wss://');
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!hostname) throw new Error('ws-client URL has no host');
    const port = parsed.port ? Number(parsed.port) : (secure ? 443 : 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('ws-client URL has an invalid port');
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    return { secure, hostname, port, path };
}

/**
 * @param {object} options
 * @param {string} options.url ws:// 或 wss:// 地址
 * @param {Record<string,string>} [options.headers] 额外握手头（Origin、User-Agent 等）
 * @param {()=>void} [options.onOpen]
 * @param {(text:string)=>void} [options.onMessage] 仅文本消息
 * @param {(info:{code:number,reason:string})=>void} [options.onClose] 每次连接结束只触发一次
 * @param {(error:Error)=>void} [options.onError]
 * @param {{warn?:Function,error?:Function}} [options.log]
 */
function createWsClient({ url, headers = {}, onOpen = null, onMessage = null, onClose = null, onError = null, log = null } = {}) {
    let state = 'idle'; // idle | connecting | open | closing | closed
    let socket = null;
    let request = null;
    let buffer = Buffer.alloc(0);
    let fragments = [];
    let fragmentBytes = 0;
    let closeEmitted = false;
    let closeInfo = { code: 1006, reason: '' };
    let handshakeTimer = null;
    let closeTimer = null;

    const invoke = (fn, ...args) => {
        if (typeof fn !== 'function') return;
        try { fn(...args); } catch (error) { log?.warn?.('[together] ws callback failed', error); }
    };
    const emitError = (error) => {
        const err = error instanceof Error ? error : new Error(String(error));
        invoke(onError, err);
    };
    const clearTimers = () => {
        if (handshakeTimer) clearTimeout(handshakeTimer);
        if (closeTimer) clearTimeout(closeTimer);
        handshakeTimer = null;
        closeTimer = null;
    };
    const emitClose = (code, reason) => {
        if (closeEmitted) return;
        closeEmitted = true;
        state = 'closed';
        clearTimers();
        request = null;
        socket = null;
        buffer = Buffer.alloc(0);
        fragments = [];
        fragmentBytes = 0;
        invoke(onClose, { code: Number.isFinite(code) ? code : 1006, reason: String(reason || '') });
    };

    const writeFrame = (opcode, payload) => {
        if (!socket || socket.destroyed) return false;
        try {
            socket.write(encodeClientFrame(opcode, payload));
            return true;
        } catch {
            return false;
        }
    };

    const deliverText = (payload) => {
        const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload ?? '');
        invoke(onMessage, text);
    };

    /** 协议级错误：先发 Close(1002)，再通知并结束。 */
    const protocolFail = (error) => {
        state = 'closing';
        writeFrame(OP.CLOSE, closePayload(1002, 'protocol error'));
        try { socket?.end(); } catch { /* 已断开 */ }
        emitError(error);
        emitClose(1002, error?.message || 'protocol error');
    };

    function handleFrame(fin, opcode, payload) {
        if (opcode === OP.PING) {
            writeFrame(OP.PONG, payload);
            return;
        }
        if (opcode === OP.PONG) return;
        if (opcode === OP.CLOSE) {
            let code = 1000;
            let reason = '';
            if (payload.length >= 2) {
                code = payload.readUInt16BE(0);
                reason = payload.subarray(2).toString('utf8');
            } else if (payload.length === 1) {
                code = 1002;
            } else if (state === 'closing') {
                code = closeInfo.code || 1000;
            }
            if (state === 'open') {
                // 服务端发起关闭：回一个 Close 再断开。
                writeFrame(OP.CLOSE, closePayload(code || 1000, ''));
                try { socket?.end(); } catch { /* 已断开 */ }
            }
            closeInfo = { code: code || 1006, reason };
            emitClose(code || 1006, reason);
            return;
        }
        if (opcode === OP.TEXT || opcode === OP.BINARY) {
            if (fragments.length) throw new Error('new data frame while fragmented');
            if (fin) {
                deliverText(payload);
            } else {
                fragments = [payload];
                fragmentBytes = payload.length;
            }
            return;
        }
        if (opcode === OP.CONT) {
            if (!fragments.length) throw new Error('unexpected continuation frame');
            fragmentBytes += payload.length;
            if (fragmentBytes > MAX_FRAME) throw new Error('message exceeds limit');
            fragments.push(payload);
            if (fin) {
                const merged = Buffer.concat(fragments);
                fragments = [];
                fragmentBytes = 0;
                deliverText(merged);
            }
            return;
        }
        throw new Error(`unknown opcode ${opcode}`);
    }

    function parseFrames() {
        while (state === 'open' || state === 'closing') {
            if (buffer.length < 2) return;
            const b0 = buffer[0];
            const b1 = buffer[1];
            const fin = (b0 & 0x80) !== 0;
            const rsv = b0 & 0x70;
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;
            if (rsv !== 0) throw new Error('reserved bits set (no extensions negotiated)');
            if (len === 126) {
                if (buffer.length < 4) return;
                len = buffer.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (buffer.length < 10) return;
                if (buffer.readUInt32BE(2) !== 0) throw new Error('frame too large');
                len = buffer.readUInt32BE(6);
                offset = 10;
            }
            if (len > MAX_FRAME) throw new Error('frame exceeds limit');
            if (masked) throw new Error('server frame must not be masked');
            if (opcode >= 0x8 && (!fin || len > 125)) throw new Error('invalid control frame');
            if (buffer.length < offset + len) return;
            const payload = buffer.subarray(offset, offset + len);
            buffer = buffer.subarray(offset + len);
            handleFrame(fin, opcode, payload);
        }
    }

    function attachSocket(sock) {
        sock.setNoDelay?.(true);
        sock.setKeepAlive?.(true, 30000);
        sock.on('data', (chunk) => {
            if (state !== 'open' && state !== 'closing') return;
            buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
            try {
                parseFrames();
            } catch (error) {
                protocolFail(error);
            }
        });
        sock.on('error', (error) => {
            if (closeEmitted) return;
            emitError(error);
            if (state === 'open' || state === 'closing') {
                closeInfo = { code: 1006, reason: error?.message || 'socket error' };
                try { sock.destroy(); } catch { /* 已断开 */ }
                emitClose(closeInfo.code, closeInfo.reason);
            }
        });
        sock.on('end', () => {
            if (closeEmitted) return;
            try { sock.end(); } catch { /* 已断开 */ }
            emitClose(state === 'closing' ? closeInfo.code : 1006, state === 'closing' ? closeInfo.reason : 'connection ended');
        });
        sock.on('close', () => {
            if (closeEmitted) return;
            emitClose(state === 'closing' ? closeInfo.code : 1006, state === 'closing' ? closeInfo.reason : 'connection closed');
        });
    }

    const connect = () => {
        if (state === 'connecting' || state === 'open') return false;
        let target;
        try {
            target = parseWsUrl(url);
        } catch (error) {
            state = 'closed';
            closeEmitted = false;
            emitError(error);
            emitClose(1006, error.message);
            return false;
        }
        state = 'connecting';
        closeEmitted = false;
        closeInfo = { code: 1006, reason: '' };
        buffer = Buffer.alloc(0);
        fragments = [];
        fragmentBytes = 0;

        const key = crypto.randomBytes(16).toString('base64');
        const expected = acceptKey(key);
        const requestHeaders = {
            ...headers,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Key': key,
        };
        const lib = target.secure ? https : http;
        let settled = false;
        let req;
        try {
            req = lib.request({
                hostname: target.hostname,
                port: target.port,
                path: target.path,
                method: 'GET',
                headers: requestHeaders,
            });
        } catch (error) {
            state = 'closed';
            emitError(error);
            emitClose(1006, error?.message || 'request failed');
            return false;
        }
        request = req;
        handshakeTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            const error = Object.assign(new Error('WebSocket handshake timed out'), { code: 'ETIMEDOUT' });
            try { req.destroy(); } catch { /* 已销毁 */ }
            state = 'closed';
            emitError(error);
            emitClose(1006, error.message);
        }, HANDSHAKE_TIMEOUT_MS);
        handshakeTimer.unref?.();

        const fail = (error) => {
            if (settled) return;
            settled = true;
            clearTimers();
            try { req.destroy(); } catch { /* 已销毁 */ }
            state = 'closed';
            emitError(error);
            emitClose(1006, error?.message || 'handshake failed');
        };

        req.on('upgrade', (res, sock, head) => {
            if (settled) { try { sock.destroy(); } catch { /* 已断开 */ } return; }
            const upgrade = String(res.headers.upgrade || '').toLowerCase();
            const connection = String(res.headers.connection || '').toLowerCase();
            const accept = String(res.headers['sec-websocket-accept'] || '');
            if (res.statusCode !== 101 || upgrade !== 'websocket' || !connection.includes('upgrade') || accept !== expected) {
                const error = Object.assign(new Error(`WebSocket handshake rejected (${res.statusCode || 'invalid'})`), {
                    code: 'EWSHANDSHAKE',
                    statusCode: res.statusCode,
                });
                try { sock.destroy(); } catch { /* 已断开 */ }
                fail(error);
                return;
            }
            settled = true;
            clearTimers();
            socket = sock;
            state = 'open';
            buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
            attachSocket(sock);
            invoke(onOpen);
            if (buffer.length && (state === 'open' || state === 'closing')) {
                try { parseFrames(); } catch (error) { protocolFail(error); }
            }
        });
        req.on('response', (res) => {
            try { res.resume?.(); } catch { /* 无需读 body */ }
            const error = Object.assign(new Error(`WebSocket upgrade failed (HTTP ${res.statusCode})`), {
                code: 'EWSHANDSHAKE',
                statusCode: res.statusCode,
            });
            fail(error);
        });
        req.on('error', (error) => fail(error));
        req.end();
        return true;
    };

    const send = (text) => {
        if (state !== 'open' || !socket || socket.destroyed || !socket.writable) return false;
        try {
            const data = Buffer.from(String(text ?? ''), 'utf8');
            if (data.length > MAX_FRAME) return false;
            socket.write(encodeClientFrame(OP.TEXT, data));
            return true;
        } catch {
            return false;
        }
    };

    const close = (code = 1000, reason = '') => {
        const validCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
        if (state === 'open') {
            closeInfo = { code: validCode, reason: String(reason || '').slice(0, 120) };
            state = 'closing';
            writeFrame(OP.CLOSE, closePayload(validCode, closeInfo.reason));
            try { socket?.end(); } catch { /* 已断开 */ }
            closeTimer = setTimeout(() => {
                const sock = socket;
                emitClose(closeInfo.code, closeInfo.reason);
                try { sock?.destroy(); } catch { /* 已断开 */ }
            }, CLOSE_FLUSH_MS);
            closeTimer.unref?.();
            return;
        }
        if (state === 'connecting') {
            clearTimers();
            try { request?.destroy(); } catch { /* 已销毁 */ }
            closeInfo = { code: validCode, reason: '' };
            emitClose(validCode, '');
        }
    };

    return {
        connect,
        send,
        close,
        isOpen: () => state === 'open' && Boolean(socket) && !socket.destroyed,
        getState: () => state,
    };
}

module.exports = { createWsClient, encodeClientFrame, acceptKey };

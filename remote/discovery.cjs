/*
 * 手机遥控：局域网自动发现（UDP 广播）。
 *
 * 手机端在配对页点「局域网」时会往 255.255.255.255:47823（以及各网卡的子网广播地址）发一个
 * `{"folia":"remote.discover","v":1}`。这里收到就回一条 announce，告诉它：这台电脑叫什么、
 * 服务在哪个地址与端口、模组是什么版本、已经配对了几台。手机把搜到的列表画出来，用户点一台，
 * 再输电脑上显示的 6 位配对码即可——省掉「去电脑上看 IP、再手打一遍」这一步。
 *
 * 几件刻意为之的事：
 *   - 只回给请求方的地址，不做主动广播：电脑不该在局域网里一直喊「我在这儿」。
 *   - 只回非敏感信息（没有 token、没有配对码）。配对仍然要码，发现不等于授权。
 *   - 绑定失败（端口被别的实例占了、防火墙/沙箱不让 listen）只记一条日志，绝不影响 HTTP 服务：
 *     发现不到还能手动输入地址，主功能不能被一个可选项拖下水。
 */

'use strict';

const dgram = require('node:dgram');

/** 固定端口：手机端硬编码同一个值，不需要用户填。 */
const DISCOVERY_PORT = 47823;
const DISCOVER_MESSAGE = 'remote.discover';
const ANNOUNCE_MESSAGE = 'remote.announce';

/**
 * @param {object} options
 * @param {object} [options.log]
 * @param {(remoteAddress:string)=>(object|null)} options.getInfo 生成 announce 载荷；返回 null 表示这次不回
 * @param {number} [options.port] 监听端口（测试可换）
 */
function createDiscovery({ log = null, getInfo, port = DISCOVERY_PORT }) {
  let socket = null;
  /** 绑定失败过就不再每轮 start 时重试，免得日志被刷屏。 */
  let bindFailed = false;

  const stop = () => {
    if (!socket) return;
    const old = socket;
    socket = null;
    try { old.close(); } catch { /* 已经关了 */ }
  };

  /** 尽力启动：返回是否真的在监听。 */
  const start = () => {
    if (socket) return true;
    if (bindFailed) return false;
    try {
      const next = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket = next;
      next.on('error', (error) => {
        log?.warn?.('remote discovery: socket error', error);
        bindFailed = true;
        stop();
      });
      next.on('message', (message, rinfo) => {
        let payload = null;
        try {
          payload = JSON.parse(message.toString('utf8'));
        } catch {
          return; // 端口上别的东西也能收到，认不出来的直接忽略。
        }
        if (!payload || payload.folia !== DISCOVER_MESSAGE) return;
        let info = null;
        try {
          info = getInfo?.(rinfo.address) ?? null;
        } catch (error) {
          log?.warn?.('remote discovery: could not build the announce payload', error);
          return;
        }
        if (!info) return;
        // 认准发信人的地址与端口回，不发广播：局域网里的其他机器不该看到这台电脑在哪儿。
        try {
          socket?.send(Buffer.from(JSON.stringify({
            folia: ANNOUNCE_MESSAGE,
            v: 1,
            ...info,
          }), 'utf8'), rinfo.port, rinfo.address, () => {});
        } catch (error) {
          log?.warn?.('remote discovery: reply failed', error);
        }
      });
      next.bind(port, '0.0.0.0', () => {
        try {
          next.setBroadcast(true);
        } catch { /* 回单播用不上广播开关，失败也无所谓 */ }
      });
      return true;
    } catch (error) {
      log?.warn?.('remote discovery: could not bind', error);
      bindFailed = true;
      stop();
      return false;
    }
  };

  return {
    start,
    stop,
    port,
    get running() { return Boolean(socket); },
  };
}

module.exports = { createDiscovery, DISCOVERY_PORT, DISCOVER_MESSAGE, ANNOUNCE_MESSAGE };

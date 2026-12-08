/*
 * 手机遥控：配对码、token 与设备表。
 *
 * 全部在 main 侧管理——配对码 6 位数字、90 秒有效、用后即焚；token 是 32 字节随机 hex，
 * 只把 sha256(token) 存进 api.storage（明文 token 只发给手机一次，落盘的是哈希）。
 * 撤销设备 = 删掉那个哈希，该 token 立刻失效并被踢下线。
 *
 * api.storage 是异步的 get/set/has/delete/keys（需 filesystem.data 权限）；
 * 权限没给时退回这次会话内有效，功能照常。
 */

'use strict';

const crypto = require('node:crypto');

const CODE_TTL_MS = 90 * 1000;
const TOKEN_BYTES = 32;
const STORAGE_KEY = 'remote.devices.v1';
const PORT_KEY = 'remote.port.v1';
const ENABLED_KEY = 'remote.enabled.v1';

// 防穷举：配对码只有 6 位数字（100 万种组合），服务又监听在 0.0.0.0，
// 不设限的话同网段任何设备都能在码的有效期内高速 POST /api/pair 硬试。
// 两层限制：
//   1. 同一张码累计错 CODE_MAX_FAILURES 次 → 立即作废换新（正常用户无感，面板本来就自动补码）；
//   2. 同一 IP 连续错 IP_MAX_FAILURES 次 → 指数退避冷却（30s 起、翻倍、封顶 15 分钟）。
const CODE_MAX_FAILURES = 5;
const IP_MAX_FAILURES = 5;
const IP_BASE_BACKOFF_MS = 30 * 1000;
const IP_MAX_BACKOFF_MS = 15 * 60 * 1000;
// 失败 IP 表的上限：纯防内存被撑爆（攻击者伪造大量源 IP 的场景有限，够用了）。
const IP_TABLE_LIMIT = 64;

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

/** 生成 6 位配对码（不足补零）。 */
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

/**
 * @param {object} options
 * @param {object} [options.storage] `api.storage`：异步 get/set
 * @param {object} [options.log] `api.log`
 */
function createPairing({ storage = null, log = null } = {}) {
  /** @type {Array<{tokenHash:string, deviceName:string, note?:string, pairedAt:number, lastSeen:number,
   *   ip:string, platform?:string, osVersion?:string, appVersion?:string, infoAt?:number}>} */
  let devices = [];
  let code = newCode();
  let codeExpiresAt = Date.now() + CODE_TTL_MS;
  /** 当前这张码已经吃了几次错误尝试（换码即清零）。 */
  let codeFailures = 0;
  /** ip -> { fails, backoffMs, blockedUntil }：同一来源的连续失败与退避冷却。 */
  const ipFailures = new Map();
  let enabled = false;
  let port = 0; // 0 = 系统分配

  const persist = () => {
    if (!storage?.set) return;
    Promise.resolve(storage.set(STORAGE_KEY, devices)).catch((error) => {
      log?.warn?.('remote: could not persist device list', error);
    });
  };
  const persistPort = () => {
    if (!storage?.set) return;
    Promise.resolve(storage.set(PORT_KEY, port)).catch(() => {});
  };
  const persistEnabled = () => {
    if (!storage?.set) return;
    Promise.resolve(storage.set(ENABLED_KEY, enabled)).catch(() => {});
  };

  /**
   * 恢复完成信号。
   *
   * 总开关会持久化（用户开过一次，下次启动 Folia 就该还是开着的），但 `api.storage` 只有异步 get，
   * 而恢复之前内存里的 enabled 一定是 false。主进程要按「恢复后的」值决定要不要 listen，
   * 所以必须有一个能被 await 的东西——否则读到的永远是默认的 false，开关看着存住了却再也不会自动起。
   */
  const ready = storage?.get
    ? Promise.all([
      Promise.resolve(storage.get(STORAGE_KEY)).catch(() => null),
      Promise.resolve(storage.get(PORT_KEY)).catch(() => null),
      Promise.resolve(storage.get(ENABLED_KEY)).catch(() => null),
    ]).then(([storedDevices, storedPort, storedEnabled]) => {
      if (Array.isArray(storedDevices)) {
        devices = storedDevices.filter((item) => item && typeof item.tokenHash === 'string');
      }
      if (Number.isInteger(storedPort) && storedPort >= 0 && storedPort <= 65535) port = storedPort;
      // 只认显式的 true：老版本从没写过这个键、或者键被写坏了，都按默认的「关」处理。
      enabled = storedEnabled === true;
    }).catch((error) => {
      log?.warn?.('remote: could not restore settings', error);
    })
    : Promise.resolve();

  const regenerate = () => {
    code = newCode();
    codeExpiresAt = Date.now() + CODE_TTL_MS;
    codeFailures = 0;
    return info();
  };

  /** 来源 IP 归一化（去 IPv6 映射前缀）；空串表示拿不到来源（单测 / 本机回环），不做 IP 记账。 */
  const peerOf = (ip) => String(ip || '').replace(/^::ffff:/, '').trim();

  /**
   * 记一次失败尝试。
   * 返回该来源新进入的冷却截止时间（没触发退避则回 null），给日志和响应用。
   */
  const noteFailure = (peer) => {
    codeFailures += 1;
    if (codeFailures >= CODE_MAX_FAILURES) {
      // 这张码已经被盯上了：立即作废换新，让已累积的尝试全部归零。
      // 换出来的新码攻击者拿不到，穷举要在剩余 TTL 内从零开始，5 次就断一次，数学上不再成立。
      code = newCode();
      codeExpiresAt = Date.now() + CODE_TTL_MS;
      codeFailures = 0;
      log?.warn?.(`remote: pairing code rotated after ${CODE_MAX_FAILURES} failed attempts`);
    }
    if (!peer) return null;
    let record = ipFailures.get(peer);
    if (!record) {
      if (ipFailures.size >= IP_TABLE_LIMIT) {
        // 表满了：先清掉已出冷却期的；还满就丢最先记的那条（Map 保持插入序）。
        const now = Date.now();
        for (const [key, item] of ipFailures) {
          if ((item.blockedUntil || 0) <= now) ipFailures.delete(key);
        }
        if (ipFailures.size >= IP_TABLE_LIMIT) ipFailures.delete(ipFailures.keys().next().value);
      }
      record = { fails: 0, backoffMs: 0, blockedUntil: 0 };
      ipFailures.set(peer, record);
    }
    record.fails += 1;
    if (record.fails >= IP_MAX_FAILURES) {
      record.backoffMs = record.backoffMs > 0
        ? Math.min(record.backoffMs * 2, IP_MAX_BACKOFF_MS)
        : IP_BASE_BACKOFF_MS;
      record.blockedUntil = Date.now() + record.backoffMs;
      record.fails = 0;
      log?.warn?.(`remote: pairing attempts from ${peer} blocked for ${Math.round(record.backoffMs / 1000)}s`);
      return record.blockedUntil;
    }
    return null;
  };

  const info = () => ({
    code,
    expiresAt: codeExpiresAt,
    ttlMs: CODE_TTL_MS,
    enabled,
    port,
    devices: devices.map((device) => ({
      tokenHash: device.tokenHash,
      deviceName: device.deviceName,
      // 备注只在本机面板上有意义：给设备起个认得出的名字，配对记录本身不动。
      note: device.note || '',
      pairedAt: device.pairedAt,
      lastSeen: device.lastSeen,
      ip: device.ip || '',
      // 手机连上时报的系统 / App 版本（旧版手机不上报时是空串，面板就不显示这一段）。
      platform: device.platform || '',
      osVersion: device.osVersion || '',
      appVersion: device.appVersion || '',
      infoAt: device.infoAt || 0,
    })),
  });

  /**
   * 记下手机报上来的平台与版本：纯展示信息，不参与鉴权。
   *
   * 只在真的变了的时候落盘——手机每重连一次都会报同一份，没必要每次都写 storage。
   */
  const noteDeviceInfo = (tokenHash, source = {}) => {
    const device = devices.find((item) => item.tokenHash === tokenHash);
    if (!device) return false;
    const platform = String(source.platform || '').trim().slice(0, 24);
    const osVersion = String(source.osVersion || '').trim().slice(0, 40);
    const appVersion = String(source.appVersion || '').trim().slice(0, 32);
    let changed = false;
    if (platform && device.platform !== platform) { device.platform = platform; changed = true; }
    if (osVersion && device.osVersion !== osVersion) { device.osVersion = osVersion; changed = true; }
    if (appVersion && device.appVersion !== appVersion) { device.appVersion = appVersion; changed = true; }
    if (!changed) return false;
    device.infoAt = Date.now();
    persist();
    return true;
  };

  /** 设备备注：空串表示清掉。返回 false 只表示「没有这台设备」。 */
  const setNote = (tokenHash, note) => {
    const device = devices.find((item) => item.tokenHash === tokenHash);
    if (!device) return false;
    const next = String(note ?? '').trim().slice(0, 40);
    if ((device.note || '') === next) return true;
    if (next) device.note = next;
    else delete device.note;
    persist();
    return true;
  };

  const setEnabled = (value) => {
    enabled = Boolean(value);
    persistEnabled();
    return enabled;
  };
  const setPort = (value) => {
    const next = Number(value);
    port = Number.isInteger(next) && next >= 0 && next <= 65535 ? next : 0;
    persistPort();
    return port;
  };

  /** 校验配对码 + 签发 token。一张码只能用一次，用完立刻换新的一张给下一台设备。 */
  const pair = (candidate, deviceName, ip = '', source = {}) => {
    const now = Date.now();
    const peer = peerOf(ip);
    // 退避中的来源直接拒绝：码对不对都不看，猜码的速度被压到退避节奏上。
    const record = peer ? ipFailures.get(peer) : null;
    if (record && record.blockedUntil > now) {
      return { ok: false, error: 'too-many-attempts', retryAfterMs: record.blockedUntil - now };
    }
    if (!code || now > codeExpiresAt || String(candidate ?? '') !== code) {
      noteFailure(peer);
      return { ok: false, error: 'invalid-or-expired-code' };
    }
    // 设备表有上限：一台上限 8 个（手机 + 平板 + 备用机够用了），满了先踢掉最久没联系的，
    // 避免长期使用后越堆越多。踢掉的那台下次连接会被拒，需要重新配对。
    if (devices.length >= 8) {
      devices.sort((a, b) => (a.lastSeen || 0) - (b.lastSeen || 0));
      devices = devices.slice(devices.length - 7);
    }
    const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const tokenHash = sha256(token);
    const name = String(deviceName || '未命名设备').slice(0, 80);
    devices.push({
      tokenHash,
      deviceName: name,
      pairedAt: now,
      lastSeen: now,
      ip: peer.slice(0, 48),
      // 配对请求里顺手带上来的版本信息：面板一配上就能显示，不用等第一次 WS 连接。
      platform: String(source.platform || '').trim().slice(0, 24),
      osVersion: String(source.osVersion || '').trim().slice(0, 40),
      appVersion: String(source.appVersion || '').trim().slice(0, 32),
      infoAt: now,
    });
    // 配完就换一张新码，而不是清空。
    // 清空的话面板上是一片「—— —— ——」，第二台手机再扫旧码必然失败，看起来就像
    // 「配过一次就不让配了」。换新码后：一次配对仍然只用掉一张码（用过的立刻作废），
    // 但界面上始终有一张能给下一台设备扫的。
    // （面板本来就会在过期后自动补一张，所以这里也不会比以前更容易被蹭。）
    code = newCode();
    codeExpiresAt = Date.now() + CODE_TTL_MS;
    codeFailures = 0;
    // 配对成功说明不是在猜码：这个来源的失败史清零。
    if (peer) ipFailures.delete(peer);
    persist();
    return { ok: true, token, tokenHash, deviceName: name };
  };

  /** 校验 token；成功时更新 lastSeen 与来源 IP（不落盘，避免高频写）。 */
  const verify = (token, ip = '') => {
    if (typeof token !== 'string' || token.length !== TOKEN_BYTES * 2) return null;
    const tokenHash = sha256(token);
    const device = devices.find((item) => item.tokenHash === tokenHash);
    if (!device) return null;
    device.lastSeen = Date.now();
    // 只把这个当展示信息（面板上「哪台设备」），不参与任何鉴权判断。
    if (ip) device.ip = String(ip).replace(/^::ffff:/, '').slice(0, 48);
    return device;
  };

  /** 撤销设备：按 tokenHash 删除；返回是否删掉了东西。 */
  const revoke = (tokenHash) => {
    const before = devices.length;
    devices = devices.filter((item) => item.tokenHash !== tokenHash);
    if (devices.length !== before) persist();
    return devices.length !== before;
  };

  const deviceCount = () => devices.length;

  return {
    info, regenerate, setEnabled, setPort, pair, verify, revoke, deviceCount, ready,
    noteDeviceInfo, setNote,
    get enabled() { return enabled; },
    get port() { return port; },
  };
}

module.exports = { createPairing };

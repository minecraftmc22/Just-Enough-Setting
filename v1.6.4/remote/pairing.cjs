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

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

/** 生成 6 位配对码（不足补零）。 */
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

/**
 * @param {object} options
 * @param {object} [options.storage] `api.storage`：异步 get/set
 * @param {object} [options.log] `api.log`
 */
function createPairing({ storage = null, log = null } = {}) {
  /** @type {Array<{tokenHash:string, deviceName:string, pairedAt:number, lastSeen:number, ip:string}>} */
  let devices = [];
  let code = newCode();
  let codeExpiresAt = Date.now() + CODE_TTL_MS;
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
    return info();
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
      pairedAt: device.pairedAt,
      lastSeen: device.lastSeen,
      ip: device.ip || '',
    })),
  });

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
  const pair = (candidate, deviceName, ip = '') => {
    const now = Date.now();
    if (!code || now > codeExpiresAt || String(candidate ?? '') !== code) {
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
      ip: String(ip || '').replace(/^::ffff:/, '').slice(0, 48),
    });
    // 配完就换一张新码，而不是清空。
    // 清空的话面板上是一片「—— —— ——」，第二台手机再扫旧码必然失败，看起来就像
    // 「配过一次就不让配了」。换新码后：一次配对仍然只用掉一张码（用过的立刻作废），
    // 但界面上始终有一张能给下一台设备扫的。
    // （面板本来就会在过期后自动补一张，所以这里也不会比以前更容易被蹭。）
    code = newCode();
    codeExpiresAt = Date.now() + CODE_TTL_MS;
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
    get enabled() { return enabled; },
    get port() { return port; },
  };
}

module.exports = { createPairing };

/*
 * main 入口：Steam 状态。
 *
 * 这一层是跑在 Electron 主进程里的 Node，所以能 require npm 包、能开长连接 ——
 * 渲染侧做不到的正是这两件事（`window.electron` 是 contextBridge 暴露的只读桥，
 * 模组没法从渲染进程改写它）。
 *
 * 真正的 Steam 协议实现在 `steam/vendor.cjs`（esbuild 产物，源码是 `steam/connector.mjs`）。
 * 这里只做三件事：把连接器挂到宿主给的生命周期上、把它的能力暴露成 RPC、以及在
 * 依赖缺失时降级成"功能不可用"而不是让整个模组挂掉。
 */

'use strict';

const path = require('node:path');

/** 手机遥控服务器的不可用降级状态（形状与 remote.status() 一致，整页不用分支处理）。 */
const createRemoteUnavailable = (reason) => ({
  available: false,
  reason: String(reason || 'unknown'),
  running: false,
  host: '',
  port: 0,
  online: 0,
  code: '',
  expiresAt: 0,
  ttlMs: 0,
  enabled: false,
  devices: [],
});

/** 连接器缺失时的统一答复：形状与 connector.status() 一致，面板不用分支处理。 */
const createUnavailableStatus = (reason) => ({
  available: false,
  reason: String(reason || 'unknown'),
  state: 'error',
  accountName: '',
  steamId: '',
  personaName: '',
  guardDomain: null,
  guardWrong: false,
  playing: '',
  pending: '',
  online: false,
  needsGuard: false,
  lastError: 'steam-dependency-missing',
  lastErrorCode: null,
  lastErrorName: null,
  updatedAt: Date.now(),
  onlineSince: 0,
  maxLength: 128,
});

module.exports = function activate(api) {
  const log = api.log;
  let connector = null;
  let loadFailure = '';
  let restored = false;

  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const vendor = require(path.join(__dirname, 'steam', 'vendor.cjs'));
    const factory = vendor.createSteamConnector || vendor.default;
    if (typeof factory !== 'function') {
      throw new Error('steam vendor does not export createSteamConnector');
    }
    // `api.storage` 是宿主给这个模组的数据文件（需要 filesystem.data 权限）；
    // Folium 1.5 把它放在 `api.storage.data` 下面，Folium 2 起只有 api.storage 本身。
    // 权限没给时退回"这次会话里有效"的凭据。
    const storage = api.storage ?? null;
    connector = factory({ storage, log });
  } catch (error) {
    loadFailure = error?.message || String(error);
    log?.error?.('the Steam connector could not be loaded', error);
  }

  const unavailable = () => createUnavailableStatus(loadFailure);
  const call = (method, ...args) => {
    if (!connector) return unavailable();
    try {
      return connector[method](...args);
    } catch (error) {
      log?.error?.(`steam connector ${method} failed`, error);
      return { ok: false, error: { message: error?.message || String(error) } };
    }
  };

  // 名字要匹配宿主校验的 /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/ —— 冒号不在允许集合里，
  // 写成 `steam:status` 会在 activate 这一行直接抛错（整个 main 入口跟着废掉）。
  api.rpc.handle('steam.status', () => (connector ? connector.status() : unavailable()));
  api.rpc.handle('steam.publish', (text) => call('publish', text));

  // 只有在渲染侧真的用这个功能时才登录：装了模组但只想要 SMTC / 网页标题的人，
  // 不该因为启用了模组就被动连上 Steam。
  api.rpc.handle('steam.restore', async () => {
    if (!connector) return unavailable();
    if (restored) return connector.status();
    restored = true;
    await connector.restore();
    return connector.status();
  });

  api.rpc.handle('steam.login', async (details) => {
    if (!connector) return unavailable();
    restored = true;
    const result = await connector.login(details || {});
    return { ...result, status: connector.status() };
  });

  api.rpc.handle('steam.guard', (code) => {
    if (!connector) return unavailable();
    const result = connector.submitGuard(code);
    return { ...result, status: connector.status() };
  });

  api.rpc.handle('steam.logout', () => {
    if (!connector) return unavailable();
    return { ...call('logout'), status: connector.status() };
  });

  api.rpc.handle('steam.forget', async () => {
    if (!connector) return unavailable();
    await connector.forget();
    restored = false;
    return { ok: true, status: connector.status() };
  });

  // ---------------------------------------------------------------- 手机遥控
  //
  // 与 Steam 完全独立的命名空间（remote.* vs steam.*）。服务器默认不启动：
  // 用户在整页打开开关后才会 listen。容器里没有 require 到 remote/server 时降级成 unavailable。
  let remote = null;
  let remoteLoadFailure = '';
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const { createRemoteServer } = require(path.join(__dirname, 'remote', 'server.cjs'));
    remote = createRemoteServer({
      api,
      log,
      // 手机的控制命令 → 推给渲染侧的 remote-bridge 执行（payload ≤64KB）。
      onCommand: (command) => {
        if (typeof api.rpc.send === 'function') api.rpc.send('remote.command', command);
      },
      // 手机改了 SMTC 配置 → 同样推给渲染侧去写设置（宿主的校验与落盘都在那边）。
      onConfigApply: (patch) => {
        if (typeof api.rpc.send === 'function') api.rpc.send('remote.applySettings', patch);
      },
    });
  } catch (error) {
    remoteLoadFailure = error?.message || String(error);
    log?.error?.('the remote server could not be loaded', error);
  }

  const remoteStatus = () => (remote ? remote.status() : createRemoteUnavailable(remoteLoadFailure));

  /** 通知渲染侧开始/停止采集（Folium 1.7+ 才有 rpc.send；老宿主下 bridge 不启动）。 */
  const notifyBridge = (active) => {
    if (typeof api.rpc.send === 'function') api.rpc.send('remote.active', { active });
  };

  // 状态采集：渲染侧经 rpc.call 推来的 state / position / lyrics 交给服务器广播。
  api.rpc.handle('remote.state', (payload) => { remote?.ingest('state', payload); return { ok: Boolean(remote) }; });  api.rpc.handle('remote.position', (payload) => { remote?.ingest('position', payload); return { ok: Boolean(remote) }; });
  api.rpc.handle('remote.lyrics', (payload) => {
    // 分片歌词在 main 侧拼装完整后再作为一次 state 广播。
    if (!remote) return { ok: false };
    if (payload && payload.chunkCount > 1) {
      // 多片：由 server 内部按 songId 累积（简化：这里直接把单片交给 ingest，手机端按 songId 去重合并）。
      remote.ingest('lyricChunk', payload);
    } else {
      remote.ingest('lyrics', payload);
    }
    return { ok: true };
  });

  // 当前 SMTC 配置：渲染侧每次读/写设置后推一份上来，手机设置页读的就是这份。
  api.rpc.handle('remote.config', (payload) => (remote ? remote.setConfig(payload) : { ok: false }));
  // 手机上的「播放列表」：队列同样只能在渲染侧读（folium.playback.getQueue 在 client），
  // 这里收下后由 server 存一份并广播给所有手机。
  api.rpc.handle('remote.queue', (payload) => { remote?.ingest('queue', payload); return { ok: Boolean(remote) }; });
  // 电脑端主窗口的「穿透 / 置顶」：开关本身在渲染侧（那里才拿得到宿主的窗口桥），
  // 这里只负责把渲染侧读到的真值广播给手机。
  api.rpc.handle('remote.window', (payload) => { remote?.ingest('window', payload); return { ok: Boolean(remote) }; });

  // 整页遥控区用这些接口：读取状态、刷新配对码、开关服务器、改端口、撤销设备。
  api.rpc.handle('remote.status', () => remoteStatus());
  api.rpc.handle('remote.regenerate', () => (remote ? remote.regenerate() : createRemoteUnavailable(remoteLoadFailure)));
  // 面板上的「添加配对设备」：换一张新码。一次只消耗一张码（用过立刻作废），
  // 但随时能再要一张，所以手机、平板、备用机可以连着配。
  api.rpc.handle('remote.addDevice', () => {
    if (!remote) return { ok: false, error: 'unavailable', status: createRemoteUnavailable(remoteLoadFailure) };
    // 没开服务就没有监听端口，码给出去了也连不上：让界面先让用户打开开关。
    if (!remote.enabled) return { ok: false, error: 'not-enabled', status: remoteStatus() };
    remote.regenerate();
    return { ok: true, status: remoteStatus() };
  });
  api.rpc.handle('remote.setEnabled', (value) => {
    if (!remote) return { ok: false, status: createRemoteUnavailable(remoteLoadFailure) };
    remote.setEnabled(value);
    // 开 → 启动服务器；关 → 停掉。start/stop 出错交给调用方展示，不影响 Steam。
    if (remote.enabled) {
      return remote.start()
        .then(() => { notifyBridge(true); return { ok: true, status: remote.status() }; })
        .catch((error) => ({ ok: false, error: error?.message || String(error), status: remote.status() }));
    }
    remote.stop();
    notifyBridge(false);
    return { ok: true, status: remote.status() };
  });
  api.rpc.handle('remote.setPort', (value) => {
    if (!remote) return { ok: false, status: createRemoteUnavailable(remoteLoadFailure) };
    const wasRunning = remote.status().running;
    if (wasRunning) remote.stop();
    const port = remote.setPort(value);
    let started = false;
    if (wasRunning && remote.enabled) {
      started = true;
    }
    return { ok: true, port, needsRestart: started };
  });
  // 删掉一台已配对设备：顺带回一份最新状态，面板不用再等下一轮轮询才看到列表变化。
  api.rpc.handle('remote.revoke', (tokenHash) => {
    if (!remote || typeof tokenHash !== 'string' || !tokenHash) return { ok: false, status: remoteStatus() };
    const ok = remote.revoke(tokenHash);
    return { ok, status: remoteStatus() };
  });

  // 停用时把长连接关掉。`api.onDispose` 与 activate 返回的函数都会走到这里（宿主两条都认），
  // 所以用一次性开关兜住，别让 connector.dispose 跑第二遍。
  // （Folium 1.5 把这一步叫 `api.lifecycle.onDeactivate`，Folium 2 起没有这个名字了。）
  let disposed = false;
  const shutdown = () => {
    if (disposed) return;
    disposed = true;
    try {
      connector?.dispose();
    } catch (error) {
      log?.warn?.('could not shut the Steam connector down', error);
    }
    // 遥控服务器也一定要关：端口释放、所有 ws 连接踢掉。
    try {
      remote?.stop();
      notifyBridge(false);
    } catch (error) {
      log?.warn?.('could not shut the remote server down', error);
    }
  };

  if (typeof api.onDispose === 'function') api.onDispose(shutdown);

  return shutdown;
};

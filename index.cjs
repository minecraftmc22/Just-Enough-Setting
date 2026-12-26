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
  portFallback: null,
  online: 0,
  code: '',
  expiresAt: 0,
  ttlMs: 0,
  enabled: false,
  devices: [],
  discovery: false,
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
  guardMode: null,
  guardRemote: false,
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

  api.rpc.handle('steam.guard', async (code) => {
    if (!connector) return unavailable();
    const result = await connector.submitGuard(code);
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
  // 发现应答里自报的名字与版本：手机上的列表靠它区分「搜到的是哪台电脑、什么版本」。
  let modMeta = { name: 'Just Enough Setting', version: '' };
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const pkg = require(path.join(__dirname, 'mod.json'));
    if (pkg && pkg.version) modMeta = { name: `Just Enough Setting ${pkg.version}`, version: String(pkg.version) };
  } catch { /* 读不到清单就只报主机名 */ }
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const { createRemoteServer } = require(path.join(__dirname, 'remote', 'server.cjs'));
    remote = createRemoteServer({
      api,
      log,
      appName: modMeta.name,
      appVersion: modMeta.version,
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

  /**
   * 配置恢复完成的信号。
   *
   * 总开关现在是持久化的，而 `api.storage` 只有异步 get：恢复之前内存里的 enabled 一定是 false。
   * 所有会读 enabled / 设备表的 rpc 都要先等这一步，否则面板刚打开那一两秒会看到「关着、零台设备」。
   */
  const remoteReady = remote ? remote.ready : Promise.resolve();

  /** 通知渲染侧开始/停止采集（Folium 1.7+ 才有 rpc.send；老宿主下 bridge 不启动）。 */
  const notifyBridge = (active) => {
    if (typeof api.rpc.send === 'function') api.rpc.send('remote.active', { active });
  };

  // 状态采集：渲染侧经 rpc.call 推来的 state / position / lyrics 交给服务器广播。
  api.rpc.handle('remote.state', (payload) => { remote?.ingest('state', payload); return { ok: Boolean(remote) }; });
  api.rpc.handle('remote.position', (payload) => { remote?.ingest('position', payload); return { ok: Boolean(remote) }; });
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
  // 播放列表左侧的封面表：与队列版本绑定，分片合并后由服务器广播给手机。
  api.rpc.handle('remote.queueCovers', (payload) => { remote?.ingest('queueCovers', payload); return { ok: Boolean(remote) }; });
  // 电脑端主窗口的「穿透 / 置顶」：开关本身在渲染侧（那里才拿得到宿主的窗口桥），
  // 这里只负责把渲染侧读到的真值广播给手机。
  api.rpc.handle('remote.window', (payload) => { remote?.ingest('window', payload); return { ok: Boolean(remote) }; });
  // 主题、在线搜索与歌词样式也由渲染侧采集：这三个 rpc.handle 之前漏注册，
  // 手机点搜索 / 打开样式只会看到「没反应」或「正在读取」，所以和 state / queue 一样在这里登记。
  api.rpc.handle('remote.theme', (payload) => { remote?.ingest('theme', payload); return { ok: Boolean(remote) }; });
  api.rpc.handle('remote.omni', (payload) => { remote?.ingest('omni', payload); return { ok: Boolean(remote) }; });
  api.rpc.handle('remote.lyricStyles', (payload) => { remote?.ingest('lyricStyles', payload); return { ok: Boolean(remote) }; });

  // 整页遥控区用这些接口：读取状态、刷新配对码、开关服务器、改端口、撤销设备。
  api.rpc.handle('remote.status', async () => { await remoteReady; return remoteStatus(); });
  api.rpc.handle('remote.regenerate', () => (remote ? remote.regenerate() : createRemoteUnavailable(remoteLoadFailure)));
  // 面板上的「添加配对设备」：换一张新码。一次只消耗一张码（用过立刻作废），
  // 但随时能再要一张，所以手机、平板、备用机可以连着配。
  api.rpc.handle('remote.addDevice', async () => {
    if (!remote) return { ok: false, error: 'unavailable', status: createRemoteUnavailable(remoteLoadFailure) };
    await remoteReady;
    // 没开服务就没有监听端口，码给出去了也连不上：让界面先让用户打开开关。
    if (!remote.enabled) return { ok: false, error: 'not-enabled', status: remoteStatus() };
    remote.regenerate();
    return { ok: true, status: remoteStatus() };
  });
  api.rpc.handle('remote.setEnabled', async (value) => {
    if (!remote) return { ok: false, status: createRemoteUnavailable(remoteLoadFailure) };
    await remoteReady;
    remote.setEnabled(value);
    // 开 → 启动服务器；关 → 停掉。start/stop 出错交给调用方展示，不影响 Steam。
    if (remote.enabled) {
      try {
        await remote.start();
        notifyBridge(true);
        return { ok: true, status: remote.status() };
      } catch (error) {
        return { ok: false, error: error?.message || String(error), status: remote.status() };
      }
    }
    remote.stop();
    notifyBridge(false);
    return { ok: true, status: remote.status() };
  });
  // 改端口：以前只 stop 不 start，界面上的开关还是开着、实际却已经没在监听（手机上直接连不上）。
  // 现在按新端口原地重启；重启失败就把错误回给面板，并把状态一并带回去。
  api.rpc.handle('remote.setPort', async (value) => {
    if (!remote) return { ok: false, status: createRemoteUnavailable(remoteLoadFailure) };
    await remoteReady;
    const wasRunning = remote.status().running;
    if (wasRunning) remote.stop();
    const port = remote.setPort(value);
    if (wasRunning && remote.enabled) {
      try {
        await remote.start();
      } catch (error) {
        return {
          ok: false,
          port,
          restartFailed: true,
          error: error?.message || String(error),
          status: remote.status(),
        };
      }
    }
    return { ok: true, port, status: remote.status() };
  });
  // 删掉一台已配对设备：顺带回一份最新状态，面板不用再等下一轮轮询才看到列表变化。
  api.rpc.handle('remote.revoke', async (tokenHash) => {
    if (!remote || typeof tokenHash !== 'string' || !tokenHash) {
      return { ok: false, status: remoteStatus() };
    }
    await remoteReady;
    const ok = remote.revoke(tokenHash);
    return { ok, status: remoteStatus() };
  });

  // 断开某台设备的连接（保留配对）：先告诉手机「是电脑端断的」，再关 socket。
  // 手机端收到 kind=disconnected 会停在未连接，不会立刻自己重连回来。
  api.rpc.handle('remote.disconnect', async (tokenHash) => {
    if (!remote || typeof tokenHash !== 'string' || !tokenHash) {
      return { ok: false, status: remoteStatus() };
    }
    await remoteReady;
    const closed = remote.disconnectDevice(tokenHash);
    return { ok: true, closed, status: remoteStatus() };
  });

  // 设备备注：只写本机设备表，不动 token / 配对关系。
  api.rpc.handle('remote.note', async (payload) => {
    if (!remote || !payload || typeof payload.tokenHash !== 'string' || !payload.tokenHash) {
      return { ok: false, status: remoteStatus() };
    }
    await remoteReady;
    const ok = remote.setNote(payload.tokenHash, payload.note);
    return { ok, status: remoteStatus() };
  });

  // 配套 App 的下载地址：安卓 / 苹果各自最新的 GitHub Release。
  // 面板上的「手机配套 APP 下载」用这条；手机扫二维码后打开的那个落地页走
  // 服务器自己的 /api/app-download（同一份缓存），不经过 rpc。
  api.rpc.handle('remote.appLinks', async (payload) => {
    const fallback = {
      android: { version: '', tag: '', url: 'https://github.com/minecraftmc22/folia-remote/releases/latest', apkUrl: '' },
      ios: { version: '', tag: '', url: 'https://github.com/minecraftmc22/folia-remote/releases?q=ios-', apkUrl: '' },
      fetchedAt: 0,
    };
    if (!remote) return { ok: false, error: remoteLoadFailure, ...fallback };
    const links = await remote.refreshAppLinks(payload?.force === true);
    return { ok: true, ...links };
  });

  // 渲染侧把一起听的搜索 / 公开房间列表 / 错误等帧经这里交给手机遥控服务器缓存并广播。
  // J 的 remote/server.cjs 提供 ingestTogether({ kind, payload })；没有时退回 ingest(kind, payload)。
  api.rpc.handle('remote.together', (arg) => {
    if (!remote) return { ok: false, error: 'unavailable' };
    const frame = arg && typeof arg === 'object' ? arg : {};
    const kind = typeof frame.kind === 'string' ? frame.kind : '';
    if (!kind.startsWith('together.')) return { ok: false, error: 'invalid-arguments' };
    try {
      if (typeof remote.ingestTogether === 'function') remote.ingestTogether(frame);
      else if (typeof remote.ingest === 'function') {
        remote.ingest(kind, frame.payload && typeof frame.payload === 'object' ? frame.payload : {});
      }
      return { ok: true };
    } catch (error) {
      log?.warn?.('[together] could not forward remote.together frame', error);
      return { ok: false, error: 'internal' };
    }
  });

  // ---------------------------------------------------------------- 一起听
  //
  // 与 Steam / 手机遥控独立的命名空间（together.*）。连接 Canopy-Server、
  // 维护权威快照缓存；事件经 together.event 推给渲染侧，房间视图再经 onRemoteFrame
  // 交给手机遥控服务器缓存/广播（remote.ingest 由 J 的工作流维护）。
  const createTogetherUnavailableStatus = (reason) => ({
    available: false,
    reason: String(reason || 'unavailable'),
    serverUrl: '',
    defaultServerUrl: '',
    loggedIn: false,
    user: null,
    friends: [],
    friendRequests: { incoming: [], outgoing: [] },
    blocks: [],
    roomsHistory: [],
    announcement: null,
    unread: { dm: 0 },
    room: null,
    connection: { state: 'disconnected', reconnectCount: 0, lastConnectedAt: 0 },
    settings: { autoRejoin: true, offsetSeconds: 0, soundEnabled: true },
    lastError: String(reason || 'unavailable'),
    rttMs: 0,
    serverUpgrade: null,
  });

  let together = null;
  let togetherLoadFailure = '';
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const { createTogetherClient } = require(path.join(__dirname, 'together', 'client.cjs'));
    // 兼容 Folium 1.5 的 api.storage.data 与现在的 api.storage（两者都可能没有权限）。
    const rawStorage = api.storage ?? null;
    let togetherStorage = null;
    if (rawStorage && typeof rawStorage.get === 'function') togetherStorage = rawStorage;
    else if (rawStorage && !rawStorage.get && rawStorage.data && typeof rawStorage.data.get === 'function') {
      togetherStorage = rawStorage.data;
    }
    together = createTogetherClient({
      api,
      storage: togetherStorage,
      log,
      onEvent: (payload) => {
        try {
          if (typeof api.rpc.send === 'function') api.rpc.send('together.event', payload);
        } catch (error) {
          log?.warn?.('[together] could not send event to renderer', error);
        }
      },
      onRemoteFrame: (kind, payload) => {
        try {
          remote?.ingest?.(kind, payload);
        } catch (error) {
          log?.warn?.('[together] could not relay a frame to the remote server', error);
        }
      },
    });
  } catch (error) {
    togetherLoadFailure = error?.message || String(error);
    log?.error?.('[together] the client could not be loaded', error);
  }

  // 手机遥控服务器若提供了 attachTogether（J 维护），把客户端交过去；没有就只走 onRemoteFrame。
  if (together && remote && typeof remote.attachTogether === 'function') {
    try {
      remote.attachTogether(together);
    } catch (error) {
      log?.warn?.('[together] could not attach the client to the remote server', error);
    }
  }

  const togetherReady = together ? together.ready : Promise.resolve();
  const togetherCall = (method) => async (payload) => {
    if (!together) return { ok: false, error: 'unavailable', message: togetherLoadFailure || 'unavailable' };
    try {
      await togetherReady;
      return await together[method](payload);
    } catch (error) {
      log?.warn?.(`[together] ${method} failed`, error);
      return { ok: false, error: 'internal', message: error?.message || String(error) };
    }
  };

  api.rpc.handle('together.status', async () => {
    if (!together) return createTogetherUnavailableStatus(togetherLoadFailure);
    try {
      await togetherReady;
      return together.status();
    } catch (error) {
      log?.warn?.('[together] status failed', error);
      return { ...createTogetherUnavailableStatus(error?.message || String(error)), available: true };
    }
  });
  api.rpc.handle('together.setServer', togetherCall('setServer'));
  api.rpc.handle('together.register', togetherCall('register'));
  api.rpc.handle('together.login', togetherCall('login'));
  api.rpc.handle('together.logout', togetherCall('logout'));
  api.rpc.handle('together.updateProfile', togetherCall('updateProfile'));
  api.rpc.handle('together.uploadAvatar', togetherCall('uploadAvatar'));
  api.rpc.handle('together.clearAvatar', togetherCall('clearAvatar'));
  api.rpc.handle('together.changePassword', togetherCall('changePassword'));
  api.rpc.handle('together.friends.request', togetherCall('friendsRequest'));
  api.rpc.handle('together.friends.respond', togetherCall('friendsRespond'));
  api.rpc.handle('together.friends.remove', togetherCall('friendsRemove'));
  api.rpc.handle('together.blocks.add', togetherCall('blocksAdd'));
  api.rpc.handle('together.blocks.remove', togetherCall('blocksRemove'));
  api.rpc.handle('together.rooms.public', togetherCall('roomsPublic'));
  api.rpc.handle('together.rooms.history', togetherCall('roomsHistory'));
  api.rpc.handle('together.rooms.create', togetherCall('roomsCreate'));
  api.rpc.handle('together.rooms.join', togetherCall('roomsJoin'));
  api.rpc.handle('together.rooms.leave', togetherCall('roomsLeave'));
  api.rpc.handle('together.rooms.settings', togetherCall('roomsSettings'));
  api.rpc.handle('together.rooms.transferHost', togetherCall('roomsTransferHost'));
  api.rpc.handle('together.rooms.kick', togetherCall('roomsKick'));
  api.rpc.handle('together.rooms.mute', togetherCall('roomsMute'));
  api.rpc.handle('together.rooms.permissions', togetherCall('roomsPermissions'));
  api.rpc.handle('together.rooms.invite', togetherCall('roomsInvite'));
  api.rpc.handle('together.rooms.respondJoin', togetherCall('roomsRespondJoin'));
  api.rpc.handle('together.rooms.uploadCover', togetherCall('roomsUploadCover'));
  api.rpc.handle('together.queue.add', togetherCall('queueAdd'));
  api.rpc.handle('together.queue.remove', togetherCall('queueRemove'));
  api.rpc.handle('together.queue.move', togetherCall('queueMove'));
  api.rpc.handle('together.queue.play', togetherCall('queuePlay'));
  api.rpc.handle('together.queue.replace', togetherCall('queueReplace'));
  api.rpc.handle('together.queue.applyPlaylist', togetherCall('queueApplyPlaylist'));
  api.rpc.handle('together.favorites.toggle', togetherCall('favoritesToggle'));
  api.rpc.handle('together.lyrics.get', togetherCall('lyricsGet'));
  api.rpc.handle('together.chat.send', togetherCall('chatSend'));
  api.rpc.handle('together.dm.send', togetherCall('dmSend'));
  api.rpc.handle('together.dm.history', togetherCall('dmHistory'));
  api.rpc.handle('together.dm.read', togetherCall('dmRead'));
  api.rpc.handle('together.playlists.list', togetherCall('playlistsList'));
  api.rpc.handle('together.playlists.create', togetherCall('playlistsCreate'));
  api.rpc.handle('together.playlists.update', togetherCall('playlistsUpdate'));
  api.rpc.handle('together.playlists.delete', togetherCall('playlistsDelete'));
  api.rpc.handle('together.history', togetherCall('history'));
  // 用户协议：公开接口，客户端内部带兜底文案，永远 { ok: true }。
  api.rpc.handle('together.agreement', togetherCall('agreement'));
  // 政策同意记录：每台服务器一份（together.consent.v1），UI 拿它做「一起听」的功能门禁。
  api.rpc.handle('together.consent.get', togetherCall('consentGet'));
  api.rpc.handle('together.consent.accept', togetherCall('consentAccept'));
  api.rpc.handle('together.consent.revoke', togetherCall('consentRevoke'));
  api.rpc.handle('together.settings.autoRejoin', togetherCall('settingsAutoRejoin'));
  api.rpc.handle('together.settings.offset', togetherCall('settingsOffset'));
  api.rpc.handle('together.settings.sound', togetherCall('settingsSound'));
  api.rpc.handle('together.playback.anchor', togetherCall('playbackAnchor'));
  api.rpc.handle('together.playback.command', togetherCall('playbackCommand'));
  api.rpc.handle('together.lyrics.push', togetherCall('lyricsPush'));
  api.rpc.handle('together.execResult', togetherCall('execResult'));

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
    try {
      together?.dispose();
    } catch (error) {
      log?.warn?.('[together] could not shut the client down', error);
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

  // 开关持久化之后，启动时得自己把服务拉起来：用户上次开着，这次打开 Folia 手机就该能直接连上，
  // 而不是每次都要去面板上再点一次。等 restore 完再判断（否则读到的永远是默认的 false），
  // 并且要在 onDispose 之后才挂，避免恢复还没完就被停用。
  void (async () => {
    await remoteReady;
    if (disposed || !remote || !remote.enabled) return;
    try {
      await remote.start();
      // 渲染侧这会儿可能还没挂好监听：bridge 那边启动时会主动问一次 remote.status 兜底。
      notifyBridge(true);
      log?.info?.('remote: restored the enabled remote server');
    } catch (error) {
      // 端口被别的程序占了之类：留着 enabled，面板会显示启动失败，用户可以改端口再开。
      log?.warn?.('remote: could not restore the remote server', error);
      notifyBridge(false);
    }
  })();

  return shutdown;
};

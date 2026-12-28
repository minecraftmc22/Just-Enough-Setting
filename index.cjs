/*
 * main 入口：手机遥控服务器、歌词 WebSocket 服务器与「一起听」客户端。
 *
 * 这一层是跑在 Electron 主进程里的 Node：手机遥控要 listen 端口、开 UDP 发现与 WebSocket，
 * 歌词 WebSocket 要监听本机端口并广播当前歌词，一起听要连用户的 Canopy-Server；渲染侧做不到的
 * 正是这些。Steam 的「正在玩」已在 1.10.0 拆到附属模组 Just-Enough-Setting Steam，这里不含 Steam 代码。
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

module.exports = function activate(api) {
  const log = api.log;

  // 1.10.0 把 Steam 状态拆到了附属模组 Just-Enough-Setting Steam：本模组旧的 api.storage 里
  // 可能还留着当时的刷新令牌与账号名（1.9.5 及以前存在这里）。功能已不在 JES，顺手清掉这两键。
  try {
    const storage = api.storage ?? null;
    if (storage && typeof storage.delete === 'function') {
      void Promise.allSettled([storage.delete('steam.refreshToken'), storage.delete('steam.accountName')]);
    }
  } catch (error) {
    log?.warn?.('could not clear legacy Steam credentials', error);
  }

  // ---------------------------------------------------------------- 手机遥控
  //
  // 与一起听完全独立的命名空间（remote.* vs together.*）。服务器默认不启动：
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

  // ---------------------------------------------------------------- 歌词 WebSocket
  //
  // 与手机遥控独立的命名空间（lyricWs.*），独立端口与开关；只监听 127.0.0.1。
  // 歌词内容由渲染侧的 lyric-ws/bridge.mjs 整理后经 lyricWs.payloads 推来，这里只负责广播。
  let lyricWs = null;
  let lyricWsModule = null;
  let lyricWsLoadFailure = '';
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    lyricWsModule = require(path.join(__dirname, 'lyric-ws', 'server.cjs'));
    lyricWs = lyricWsModule.createLyricWsServer({ api, log });
  } catch (error) {
    lyricWsLoadFailure = error?.message || String(error);
    log?.error?.('[lyric-ws] the server could not be loaded', error);
  }

  const createLyricWsUnavailable = (reason) => ({
    available: false,
    reason: String(reason || 'unknown'),
    enabled: false,
    running: false,
    port: 0,
    actualPort: 0,
    host: '127.0.0.1',
    url: '',
    clients: { total: 0, line: 0, word: 0 },
  });
  const lyricWsStatus = () => (lyricWs ? lyricWs.status() : createLyricWsUnavailable(lyricWsLoadFailure));
  const lyricWsReady = lyricWs ? lyricWs.ready : Promise.resolve();
  const notifyLyricWs = (active) => {
    if (typeof api.rpc.send === 'function') api.rpc.send('lyricWs.active', { active });
  };
  /** 所有会启停 / 改端口的操作串行执行，避免快速连点把 start/stop 交错。 */
  let lyricWsOps = Promise.resolve();
  const runLyricWsOp = (task) => {
    const next = lyricWsOps.then(task, task);
    lyricWsOps = next.catch(() => {});
    return next;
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
    // 开 → 启动服务器；关 → 停掉。start/stop 出错交给调用方展示，不影响其它功能。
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

  // 歌词 WebSocket：状态、开关、端口与渲染侧送来的当前歌词。
  api.rpc.handle('lyricWs.payloads', (payload) => ({ ok: Boolean(lyricWs?.ingest(payload)) }));
  api.rpc.handle('lyricWs.status', async () => { await lyricWsReady; return lyricWsStatus(); });
  api.rpc.handle('lyricWs.setEnabled', (value) => runLyricWsOp(async () => {
    if (!lyricWs) return { ok: false, error: 'unavailable', status: createLyricWsUnavailable(lyricWsLoadFailure) };
    await lyricWsReady;
    if (disposed) return { ok: false, error: 'unavailable', status: lyricWsStatus() };
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'invalid-value', status: lyricWs.status() };
    }
    lyricWs.setEnabled(value);
    if (lyricWs.enabled) {
      try {
        await lyricWs.start();
        if (disposed) {
          lyricWs.stop();
          notifyLyricWs(false);
          return { ok: false, error: 'unavailable', status: lyricWsStatus() };
        }
        notifyLyricWs(true);
        return { ok: true, status: lyricWs.status() };
      } catch (error) {
        notifyLyricWs(false);
        return { ok: false, error: error?.message || String(error), status: lyricWs.status() };
      }
    }
    lyricWs.stop();
    notifyLyricWs(false);
    return { ok: true, status: lyricWs.status() };
  }));
  api.rpc.handle('lyricWs.setPort', (value) => runLyricWsOp(async () => {
    if (!lyricWs) return { ok: false, error: 'unavailable', status: createLyricWsUnavailable(lyricWsLoadFailure) };
    await lyricWsReady;
    if (disposed) return { ok: false, error: 'unavailable', status: lyricWsStatus() };
    const port = lyricWsModule?.normalizePort ? lyricWsModule.normalizePort(value) : null;
    if (port === null) {
      return { ok: false, error: 'invalid-port', status: lyricWs.status() };
    }
    const wasRunning = lyricWs.status().running;
    if (wasRunning) {
      notifyLyricWs(false);
      lyricWs.stop();
    }
    const saved = lyricWs.setPort(port);
    // enabled 为真就说明用户仍希望服务开着：之前因端口失败没跑起来，换端口后也要重试启动。
    if (lyricWs.enabled) {
      try {
        await lyricWs.start();
        if (disposed) {
          lyricWs.stop();
          notifyLyricWs(false);
          return { ok: false, port: saved, error: 'unavailable', status: lyricWsStatus() };
        }
        notifyLyricWs(true);
        return { ok: true, port: saved, status: lyricWs.status() };
      } catch (error) {
        notifyLyricWs(false);
        return {
          ok: false,
          port: saved,
          restartFailed: true,
          error: error?.message || String(error),
          status: lyricWs.status(),
        };
      }
    }
    return { ok: true, port: saved, status: lyricWs.status() };
  }));

  // ---------------------------------------------------------------- 一起听
  //
  // 与手机遥控独立的命名空间（together.*）。连接 Canopy-Server、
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
  // 所以用一次性开关兜住，别让清理跑第二遍。
  // （Folium 1.5 把这一步叫 `api.lifecycle.onDeactivate`，Folium 2 起没有这个名字了。）
  let disposed = false;
  const shutdown = () => {
    if (disposed) return;
    disposed = true;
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
    // 歌词 WebSocket 同样要释放端口并通知渲染侧停止采集。
    try {
      lyricWs?.stop();
      notifyLyricWs(false);
    } catch (error) {
      log?.warn?.('[lyric-ws] could not shut the server down', error);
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

  // 歌词 WebSocket 的开关同样持久化：上次开着就恢复监听，失败时保留 enabled 让面板显示原因。
  void runLyricWsOp(async () => {
    await lyricWsReady;
    if (disposed || !lyricWs || !lyricWs.enabled) return;
    try {
      await lyricWs.start();
      if (disposed) {
        lyricWs.stop();
        notifyLyricWs(false);
        return;
      }
      notifyLyricWs(true);
      log?.info?.('[lyric-ws] restored the enabled lyric WebSocket server');
    } catch (error) {
      log?.warn?.('[lyric-ws] could not restore the lyric WebSocket server', error);
      notifyLyricWs(false);
    }
  });

  return shutdown;
};

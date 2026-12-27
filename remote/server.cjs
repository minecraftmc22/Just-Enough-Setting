/*
 * 手机遥控：局域网 HTTP + WebSocket 服务器（跑在 Electron 主进程）。
 *
 * 职责边界：
 *   - 这里只负责“网络这一层”：配对、鉴权、把 client 推来的播放状态广播给手机，
 *     把手机的控制命令通过 onCommand 回调交给上层（再经 rpc.send 到 client 执行）。
 *   - 播放状态的采集在渲染进程（lib/remote-bridge.mjs），它经 rpc.call 把数据送进来，
 *     由 ingest() 收下并广播。真正的 playback.* 调用只在 client 发生。
 *
 * 安全：
 *   - 总开关默认关，用户在整页显式打开才 listen。
 *   - 除 /api/pair 外的所有请求都要带 token（查询串或 Authorization）。
 *   - 配对码 6 位、90 秒、用后即焚；token 32 字节随机。
 *   - 不做端口映射 / UPnP，只监听本机所有网卡（手机需在同一局域网）。
 *
 * 生命周期：start()/stop() 成对，失败时抛错给上层降级处理，不影响其它功能。
 */

'use strict';

const http = require('node:http');
const os = require('node:os');
const { createPairing } = require('./pairing.cjs');
const { createDiscovery } = require('./discovery.cjs');
const { createAppLinks } = require('./app-links.cjs');
const { pairPageHtml } = require('./pair-page.cjs');
const ws = require('./ws.cjs');

const JSON_TYPE = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
const COVER_PROXY_TIMEOUT_MS = 8000;
const COVER_MAX_BYTES = 8 * 1024 * 1024;

/** 取消响应体并吞掉取消 Promise 的拒绝（流可能已关闭 / 已锁）。 */
const cancelBody = (value) => {
  try {
    const pending = value?.cancel?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch { /* 已取消 */ }
};

/** 按流累计封面字节数，超过上限立即取消流，避免先完整读进内存再判断。 */
const readCoverBytes = async (upstream, controller, maxBytes = COVER_MAX_BYTES) => {
  const chunks = [];
  let total = 0;
  const append = (value) => {
    if (!value) return;
    const size = typeof value.byteLength === 'number' ? value.byteLength : (Number(value.length) || 0);
    if (size <= 0) return;
    if (total + size > maxBytes) {
      const error = new Error('image too large');
      error.tooLarge = true;
      throw error;
    }
    chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    total += size;
  };
  const body = upstream.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        try {
          append(value);
        } catch (error) {
          try {
            const pending = reader.cancel();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch { /* 已取消 */ }
          controller.abort();
          throw error;
        }
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* 忽略 */ }
    }
    return Buffer.concat(chunks, total);
  }
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    try {
      for await (const value of body) append(value);
    } catch (error) {
      try { body.destroy?.(); } catch { /* 已取消 */ }
      controller.abort();
      throw error;
    }
    return Buffer.concat(chunks, total);
  }
  return Buffer.alloc(0);
};

const sendJson = (res, status, body) => {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { ...JSON_TYPE, 'Content-Length': data.length });
  res.end(data);
};

/**
 * 落地页（扫码后用手机浏览器打开的那一张）。只放行内联样式/脚本与同源请求：
 * 页面不需要任何外部资源，把口子收窄一点，这张码被谁扫到都只是张只读的配对说明。
 */
const sendHtml = (res, html) => {
  const data = Buffer.from(html, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': data.length,
    // frame-src 必须放开 fmp:：落地页靠一个隐藏 iframe 去试 `fmp://` 拉起 App，
    // 不写这条时默认回落到 default-src 'self'，浏览器会直接拦掉这个 frame，
    // 装了 App 也拉不起来（只能靠用户点「再试一次」的顶层跳转）。
    'Content-Security-Policy': "default-src 'self'; img-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-src fmp:",
    'Referrer-Policy': 'no-referrer',
  });
  res.end(data);
};

/** 手机浏览器给什么语言就用什么语言；没带、或者只给了 `*`（脚本 / curl）时按中文。 */
const langOf = (req) => {
  const header = String(req.headers['accept-language'] || '').trim();
  if (!header) return 'zh';
  if (/zh/i.test(header)) return 'zh';
  // 明确是某个具体语言（en-US、ja 之类）才用英文；`*` 这种通配按中文——这个模组的用户以中文为主。
  return /^[a-z]{2}/i.test(header) ? 'en' : 'zh';
};

const readJson = (req, limitBytes = 8192) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limitBytes) {
      reject(new Error('payload too large'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    try {
      resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
    } catch (error) {
      reject(error);
    }
  });
  req.on('error', reject);
});

/**
 * 虚拟网卡的名字（Hyper-V / VMware / VirtualBox / WSL / Docker / Tailscale / 各种 VPN）。
 * 这些地址通常只有本机可达，手机连不上，排序时压到最后。
 */
const VIRTUAL_IFACE = /(vEthernet|VMware|VirtualBox|vbox|Hyper-V|WSL|Docker|br-|veth|Tailscale|ZeroTier|utun|tun\d|tap\d|Loopback|Bluetooth|Npcap|Radmin|Hamachi)/i;

/** 所有可给手机连的 IPv4，按「像真实局域网」排序。 */
const lanAddresses = () => {
  const found = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const address = item.address;
      let score = 0;
      if (/^192\.168\./.test(address)) score += 40;
      else if (/^10\./.test(address)) score += 30;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 20;
      else if (/^169\.254\./.test(address)) score -= 50; // 链路本地，基本连不上
      if (VIRTUAL_IFACE.test(name)) score -= 60;
      found.push({ name, address, score });
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found;
};

/** 取一个最可能给手机连的局域网 IPv4（跳过回环与虚拟网卡）。 */
const lanAddress = () => lanAddresses()[0]?.address || '127.0.0.1';

/** 前三个点分字段：判断两个地址是不是同一个 /24。 */
const subnetOf = (address) => String(address || '').split('.').slice(0, 3).join('.');

/**
 * 给某个请求方挑一个地址。
 *
 * 多网卡（有线 + 无线 + 虚拟机网桥）时,回错网段手机就连不上；请求方与哪个候选地址同 /24 就用哪个。
 */
const addressFor = (remoteAddress) => {
  const list = lanAddresses();
  const same = list.find((item) => subnetOf(item.address) === subnetOf(remoteAddress));
  return same?.address || list[0]?.address || '127.0.0.1';
};

/**
 * @param {object} options
 * @param {object} options.api `api`（main 入口的宿主 API）
 * @param {object} options.log
 * @param {(command:object)=>void} options.onCommand 收到手机控制命令时回调
 * @param {(patch:object)=>void} options.onConfigApply 手机改了 SMTC 配置时回调（交渲染侧写设置）
 * @param {string} [options.appName] 发现应答里显示的名字（手机上的列表就靠它区分几台电脑）
 * @param {string} [options.appVersion] 发现应答里自报的模组版本
 */
function createRemoteServer({
  api, log = null, onCommand = null, onConfigApply = null, appName = '', appVersion = '',
}) {
  const pairing = createPairing({ storage: api?.storage, log });
  // 配套 App 的下载地址（GitHub Releases 最新版，安卓 / iOS 各一个）。缓存在 api.storage 里，
  // 面板上的下载按钮与扫码落地页共用同一份结果。
  const appLinks = createAppLinks({ storage: api?.storage, log });
  let server = null;
  let wsServer = null;
  let discovery = null;
  /** 最近一次全量快照（歌曲/状态/时长/歌词），新连接立刻能拿到。 */
  let snapshot = null;
  /** 渲染侧推上来的当前 SMTC 配置（编排 + 选项），手机进设置页要立刻看到真值。 */
  let configSnapshot = null;
  let startError = '';
  /**
   * 绑定固定端口失败后改用系统分配端口时，记一笔「本来想用哪个、实际用了哪个」。
   * Windows 会把一批端口留给 Hyper-V / WSL，或者被别的进程独占，这时 listen 会抛
   * EACCES / EADDRINUSE，固定端口一踩上就整个遥控服务起不来（用户看到的就是
   * `listen EACCES: permission denied 0.0.0.0:1919`）。面板要靠这个字段解释清楚。
   */
  let portFallback = null;
  /** 最近一次播放队列（手机「播放列表」页）。单独存，新连接进来直接给一份。 */
  let queueSnapshot = null;
  /** 队列左侧封面缩略图（按队列版本合并的分片表）。单独存，新连接进来直接给一份。 */
  let queueCoversSnapshot = null;
  /** 电脑端主窗口的「穿透 / 置顶」开关。单独存，新连接进来先补一份。 */
  let windowSnapshot = null;
  /** 宿主主题（--folium-accent 等手机端「主题跟随」用）。单独存，新连接进来先补一份。 */
  let themeSnapshot = null;
  /** 在线搜索的最近一次结果（手机「在线搜索」页）。存最近的，手机重连时不再补发。 */
  let omniSnapshot = null;
  /** 电脑端歌词样式列表 + 当前值（手机「歌词样式」选择）。单独存，新连接进来先补一份。 */
  let lyricStylesSnapshot = null;
  /** 歌词分片累积：songId -> Map<chunkIndex, lines[]>。收齐后合成一条 state 广播。 */
  const lyricChunks = new Map();

  // ---------------------------------------------------------------- 一起听（Together）中继
  //
  // 主进程的 together client 通过 onRemoteFrame/attachTogether 把房间变化送到这里
  // （`ingest('together.*', payload)`）。这里的职责只到“缓存最新帧 + 广播给手机”：
  // 房间权威状态在主进程，手机端协议见 docs/protocol.md 的
  // "JES LAN remote protocol extensions (phone App)"。
  /**
   * 主进程的 together client 引用（attachTogether 设置）。C 目前主要靠 onRemoteFrame
   * 主动推帧；如果 client 暴露了 getRemoteSnapshot()，新手机连上时也会顺手拉一份。
   */
  let togetherClient = null;
  /** 以下 *_Snapshot 都是“最新一帧原样缓存”，新手机连上时按协议顺序补发。 */
  let togetherRoomSnapshot = null;
  let togetherQueueSnapshot = null;
  let togetherFavoritesSnapshot = null;
  let togetherPlaybackSnapshot = null;
  let togetherChatHistorySnapshot = null;
  let togetherPublicRoomsSnapshot = null;
  /**
   * 歌词分片缓存：songKey -> { chunked, chunkCount, chunks: Map<chunkIndex, lines[]>, bytes, at }。
   * 主进程可以发整份 lines（没有 chunkIndex/chunkCount），也可以按 48KB 分片发；
   * 两种都接受，新手机连上时只补发最近一首歌的缓存分片。
   */
  const togetherLyrics = new Map();
  let togetherLyricsLatestSongKey = '';
  const TOGETHER_LYRICS_MAX_CHUNKS = 20;
  const TOGETHER_LYRICS_MAX_BYTES = 1024 * 1024;
  const TOGETHER_LYRICS_MAX_SONGS = 4;
  const TOGETHER_CHAT_HISTORY_LIMIT = 100;

  /** 歌词分片缓存只留最近几首，避免长时间听歌把内存堆起来（Map 按插入序，删最旧的）。 */
  const pruneTogetherLyrics = () => {
    while (togetherLyrics.size > TOGETHER_LYRICS_MAX_SONGS) {
      const oldestKey = togetherLyrics.keys().next().value;
      if (oldestKey === undefined) break;
      togetherLyrics.delete(oldestKey);
      if (togetherLyricsLatestSongKey === oldestKey) togetherLyricsLatestSongKey = '';
    }
  };

  /** 退出房间（active:false）时把会话相关的缓存都清掉，新手机只拿到 active:false。 */
  const clearTogetherSessionCaches = () => {
    togetherQueueSnapshot = null;
    togetherFavoritesSnapshot = null;
    togetherPlaybackSnapshot = null;
    togetherChatHistorySnapshot = null;
    togetherLyrics.clear();
    togetherLyricsLatestSongKey = '';
  };

  /**
   * 缓存并广播一条 together.* 帧。
   *
   * - together.room：完整快照。active:false 清空会话缓存；active:true 时顺带把快照里的
   *   queue/favorites/playback/messages 同步进各自缓存，保证新手机拿到的子帧不会比快照旧。
   * - together.queue / favorites / playback / chatHistory / publicRooms：覆盖缓存并广播。
   * - together.chat：广播并追加到最近聊天缓存；together.chatClear：清空聊天缓存并广播。
   * - together.lyrics：按 songKey 缓存分片（最多 20 片 / 1MB）；整份或分片都支持。
   * - together.search / together.error：一次性应答，只广播不缓存。
   */
  const ingestTogetherFrame = (kind, payload) => {
    const data = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    let frame = { ...data, kind };
    if (kind === 'together.room') {
      const active = data.active === true || (data.active === undefined && Boolean(data.room));
      frame = { ...data, kind, active };
      togetherRoomSnapshot = frame;
      if (!active) {
        clearTogetherSessionCaches();
      } else {
        if (Array.isArray(data.queue)) togetherQueueSnapshot = { kind: 'together.queue', queue: data.queue };
        if (Array.isArray(data.favorites)) togetherFavoritesSnapshot = { kind: 'together.favorites', favorites: data.favorites };
        if (data.playback && typeof data.playback === 'object') {
          togetherPlaybackSnapshot = { kind: 'together.playback', playback: data.playback };
        }
        if (Array.isArray(data.messages)) {
          togetherChatHistorySnapshot = {
            kind: 'together.chatHistory',
            messages: data.messages.slice(-TOGETHER_CHAT_HISTORY_LIMIT),
          };
        }
      }
    } else if (kind === 'together.queue') {
      frame = { ...data, kind, queue: Array.isArray(data.queue) ? data.queue : [] };
      togetherQueueSnapshot = frame;
    } else if (kind === 'together.favorites') {
      frame = { ...data, kind, favorites: Array.isArray(data.favorites) ? data.favorites : [] };
      togetherFavoritesSnapshot = frame;
    } else if (kind === 'together.playback') {
      frame = { ...data, kind };
      togetherPlaybackSnapshot = frame;
    } else if (kind === 'together.chatHistory') {
      const messages = Array.isArray(data.messages) ? data.messages : [];
      frame = { ...data, kind, messages: messages.slice(-TOGETHER_CHAT_HISTORY_LIMIT) };
      togetherChatHistorySnapshot = frame;
    } else if (kind === 'together.chat') {
      frame = { ...data, kind };
      // 主进程不一定另外再推一份 chatHistory；这里顺带记进最近记录，新手机也能看到最近几句。
      const message = frame.message;
      if (message && typeof message === 'object') {
        const history = togetherChatHistorySnapshot?.messages || [];
        const id = message.id;
        const next = id && history.some((item) => item?.id === id) ? history : [...history, message];
        togetherChatHistorySnapshot = {
          kind: 'together.chatHistory',
          messages: next.slice(-TOGETHER_CHAT_HISTORY_LIMIT),
        };
      }
    } else if (kind === 'together.chatClear') {
      togetherChatHistorySnapshot = null;
      frame = { ...data, kind };
    } else if (kind === 'together.lyrics') {
      const songKey = String(data.songKey || '');
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const chunkFieldsPresent = Number.isInteger(data.chunkIndex) && Number.isInteger(data.chunkCount);
      const chunked = chunkFieldsPresent
        && data.chunkCount >= 1
        && data.chunkIndex >= 0
        && data.chunkIndex < data.chunkCount;
      frame = chunked
        ? { ...data, kind, songKey, chunkIndex: data.chunkIndex, chunkCount: data.chunkCount, lines }
        : { ...data, kind, songKey, lines };
      if (songKey) {
        togetherLyricsLatestSongKey = songKey;
        // 超过协议分片上限或单首超过 1MB 时不缓存（当前帧仍然广播），新手机按需再 lyricsGet。
        if (chunked ? data.chunkCount <= TOGETHER_LYRICS_MAX_CHUNKS : true) {
          const chunkIndex = chunked ? data.chunkIndex : 0;
          const chunkCount = chunked ? data.chunkCount : 1;
          let entry = togetherLyrics.get(songKey);
          if (!entry || entry.chunked !== chunked || entry.chunkCount !== chunkCount) {
            entry = { chunked, chunkCount, chunks: new Map(), bytes: 0, at: 0 };
          } else {
            togetherLyrics.delete(songKey); // 重新插入，保持 Map 的最近使用顺序
          }
          const size = Buffer.byteLength(JSON.stringify(lines), 'utf8');
          const previous = entry.chunks.get(chunkIndex);
          if (previous !== undefined) {
            entry.bytes = Math.max(0, entry.bytes - Buffer.byteLength(JSON.stringify(previous), 'utf8'));
          }
          entry.chunks.set(chunkIndex, lines);
          entry.bytes += size;
          entry.at = Date.now();
          if (entry.bytes > TOGETHER_LYRICS_MAX_BYTES) {
            togetherLyrics.delete(songKey);
            // latest 仍指向 songKey（只是没有缓存了）：不会再把上一首的旧词补发给新手机。
          } else {
            togetherLyrics.set(songKey, entry);
            pruneTogetherLyrics();
          }
        }
      }
    } else if (kind === 'together.publicRooms') {
      frame = { ...data, kind, rooms: Array.isArray(data.rooms) ? data.rooms : [] };
      togetherPublicRoomsSnapshot = frame;
    }
    if (wsServer) wsServer.broadcast(JSON.stringify(frame));
  };

  /** 新手机连上时要补发的 together 帧：房间 → 队列 → 收藏 → 播放 → 聊天 → 歌词 → 公开房间。 */
  const togetherInitialFrames = () => {
    const frames = [togetherRoomSnapshot || { kind: 'together.room', active: false }];
    if (togetherQueueSnapshot) frames.push(togetherQueueSnapshot);
    if (togetherFavoritesSnapshot) frames.push(togetherFavoritesSnapshot);
    if (togetherPlaybackSnapshot) frames.push(togetherPlaybackSnapshot);
    if (togetherChatHistorySnapshot) frames.push(togetherChatHistorySnapshot);
    const playingSong = togetherRoomSnapshot?.playback?.song || togetherPlaybackSnapshot?.playback?.song || null;
    const playingKey = playingSong?.source && playingSong?.id ? `${playingSong.source}:${playingSong.id}` : '';
    // 已经切到下一首时，别把上一首的缓存歌词当成当前歌词补发给新手机（手机端按 songKey 归并）。
    const lyricsRelevant = !playingKey || playingKey === togetherLyricsLatestSongKey;
    if (togetherLyricsLatestSongKey && lyricsRelevant) {
      const entry = togetherLyrics.get(togetherLyricsLatestSongKey);
      if (entry) {
        if (entry.chunked) {
          for (let index = 0; index < entry.chunkCount; index += 1) {
            const lines = entry.chunks.get(index);
            if (lines) {
              frames.push({
                kind: 'together.lyrics',
                songKey: togetherLyricsLatestSongKey,
                chunkIndex: index,
                chunkCount: entry.chunkCount,
                lines,
              });
            }
          }
        } else {
          const lines = entry.chunks.get(0);
          if (lines) {
            frames.push({ kind: 'together.lyrics', songKey: togetherLyricsLatestSongKey, lines });
          }
        }
      }
    }
    if (togetherPublicRoomsSnapshot) frames.push(togetherPublicRoomsSnapshot);
    return frames;
  };

  /**
   * 如果主进程的 together client 暴露了 getRemoteSnapshot()，新手机连上时就顺手拉一份
   * 发给它（支持同步返回或 Promise）。缓存帧已经在前面发过，这份是主进程的当前真值。
   */
  const pullTogetherSnapshotInto = (client) => {
    if (!togetherClient || typeof togetherClient.getRemoteSnapshot !== 'function') return;
    let current = null;
    try {
      current = togetherClient.getRemoteSnapshot();
    } catch (error) {
      log?.warn?.('remote: together snapshot unavailable', error);
      return;
    }
    const sendValue = (value) => {
      if (!value || typeof value !== 'object' || !client.isOpen()) return;
      const frame = typeof value.kind === 'string' && value.kind.startsWith('together.')
        ? value
        : { ...value, kind: 'together.room', active: value.active === true || Boolean(value.room) };
      client.send(JSON.stringify(frame));
    };
    if (current && typeof current.then === 'function') {
      Promise.resolve(current)
        .then(sendValue)
        .catch((error) => log?.warn?.('remote: together snapshot failed', error));
      return;
    }
    sendValue(current);
  };

  const onlineCount = () => onlineTokens().size;

  /**
   * 断线宽限：手机锁屏 / 进后台后，厂商 ROM 会把进程连网络一起冻住（实测静默 88~120 秒），
   * 这期间一个帧都发不出来，socket 还会被系统 abort。如果只按「活连接」判在线，面板会在
   * 整段冻结期里显示「设备已离线」，而它其实只是睡着了。
   * 所以改成「活连接，或宽限期内有过动静」——宽限取 150 秒，覆盖实测冻结时长并留余量。
   */
  const ONLINE_GRACE_MS = 150_000;

  /** tokenHash -> 最后一次确认它还活着的时间（WS 帧 / pong / 带 token 的 HTTP 请求）。 */
  const lastSeenByToken = new Map();
  const touchToken = (tokenHash, at = Date.now()) => {
    if (!tokenHash || !Number.isFinite(at) || at <= 0) return;
    if (at > (lastSeenByToken.get(tokenHash) || 0)) lastSeenByToken.set(tokenHash, at);
  };

  /** 当前真的挂着连接（且没被心跳判死）的 tokenHash。 */
  const liveTokens = () => {
    const set = new Set();
    if (!wsServer) return set;
    for (const client of wsServer.clients) {
      const hash = client?.meta?.tokenHash;
      if (!hash || !client.isOpen()) continue;
      set.add(hash);
      touchToken(hash, Math.max(client.meta.lastActivityAt || 0, client.meta.connectedAt || 0));
    }
    return set;
  };

  /** 当前「算在线」的 tokenHash：活连接 + 宽限期内的（面板据此显示在线 / 暂歇 / 离线）。 */
  const onlineTokens = () => {
    const set = liveTokens();
    const now = Date.now();
    for (const [hash, at] of lastSeenByToken) {
      if (now - at <= ONLINE_GRACE_MS) set.add(hash);
    }
    return set;
  };

  /** 单台设备的连接状态：online=真的连着，idle=宽限期内（多半是被系统冻结），offline=离线。 */
  const deviceConnection = (device, live) => {
    if (live.has(device.tokenHash)) return 'online';
    const seen = Math.max(
      Number(device.lastSeen) || 0,
      lastSeenByToken.get(device.tokenHash) || 0,
    );
    return seen > 0 && Date.now() - seen <= ONLINE_GRACE_MS ? 'idle' : 'offline';
  };

  /** 封面代理白名单：当前歌曲、当前队列与最近一次搜索结果里出现过的封面地址。 */
  const isAllowedCover = (target) => {
    if (!target) return false;
    if (target === snapshot?.coverUrl) return true;
    const covers = queueCoversSnapshot?.covers || {};
    if (Object.values(covers).includes(target)) return true;
    return (omniSnapshot?.results || []).some((song) => song?.c === target);
  };

  /** 当前算在线的 tokenHash 数：面板顶部的「在线」就是这个，和下面的设备表保持一致。 */
  const status = () => {
    const info = pairing.info();
    const live = liveTokens();
    const online = onlineTokens();
    return {
      available: !startError,
      reason: startError,
      // pairing.info() 里的 port 是「配置值」（0=系统分配），必须排在前面，
      // 让下面的实际监听端口覆盖它，否则手机扫到的是 0。
      ...info,
      // 设备表补一项 online：面板上「这台手机现在连着没有」比「最后活跃」直观得多。
      // connection 多给一档 idle：宽限期内没帧（多半是被系统冻结），既不谎报在线也不谎报离线。
      devices: info.devices.map((device) => {
        const connection = deviceConnection(device, live);
        return { ...device, online: connection !== 'offline', connection };
      }),
      running: Boolean(server && server.listening),
      host: lanAddress(),
      // 全部候选地址：手机连不上时界面可以让用户换一个手输（虚拟网卡常抢在真网卡前面）。
      addresses: lanAddresses().map(({ name, address }) => ({ name, address })),
      port: server && server.listening ? server.address().port : pairing.port,
      // 固定端口被系统拒绝、本次改用系统分配端口时，面板据此解释「为什么端口不是我填的那个」。
      // null = 没发生回退。requested 是用户配置值（不改配置，下次启动还会再试一次）。
      portFallback: portFallback ? { ...portFallback } : null,
      online: online.size,
      // 局域网发现有没有真的在听：绑定失败（防火墙 / 端口被占）时面板能说清楚，
      // 而不是让用户对着「手机搜不到」猜。
      discovery: Boolean(discovery?.running),
    };
  };

  /**
   * 发现应答的内容。只在服务真的 listening 时回应：没开服务却让手机搜到一台连不上的电脑，
   * 比搜不到更让人困惑。
   */
  const announceInfo = (remoteAddress) => {
    if (!server || !server.listening) return null;
    let devices = 0;
    try { devices = pairing.info().devices.length; } catch { devices = 0; }
    return {
      name: os.hostname() || 'Folia',
      app: appName,
      version: appVersion,
      host: addressFor(remoteAddress),
      port: server.address().port,
      devices,
      // 发现只解决「在哪儿」，配对仍然要电脑上那张 6 位码。
      needsCode: true,
    };
  };

  /** client 经 rpc.call 推来的状态/进度/歌词，收下并广播。 */
  const ingest = (kind, payload) => {
    if (kind === 'state') {
      const previousSongId = snapshot?.song?.id ?? null;
      snapshot = { ...(snapshot || {}), ...(payload || {}), kind: 'state', at: Date.now() };
      const nextSongId = snapshot.song?.id ?? null;
      // 换歌时先清掉上一首的歌词：state 通常比新的 lyrics 先到，不清就会让手机短暂显示串台的词。
      if (nextSongId !== previousSongId) {
        snapshot.lyrics = [];
        lyricChunks.clear();
      }
    } else if (kind === 'lyrics') {
      snapshot = { ...(snapshot || {}), lyrics: payload?.lines ?? [], songId: payload?.songId ?? snapshot?.songId, kind: 'state', at: Date.now() };
    } else if (kind === 'queue') {
      // 队列单独广播，不塞进 state：几百条一首，跟着每秒的进度包走会把 WS 撑爆。
      const data = payload && typeof payload === 'object' ? payload : {};
      queueSnapshot = {
        kind: 'queue',
        items: Array.isArray(data.items) ? data.items : [],
        length: Number(data.length) || 0,
        currentIndex: Number.isFinite(data.currentIndex) ? data.currentIndex : -1,
        queueKind: data.queueKind || 'queue',
        version: data.version || '',
        at: Date.now(),
      };
      if (wsServer) wsServer.broadcast(JSON.stringify(queueSnapshot));
      return;
    } else if (kind === 'queueCovers') {
      // 封面分片按队列版本合并：同版本的多片叠起来，换版本就从头收。
      const data = payload && typeof payload === 'object' ? payload : {};
      const version = String(data.version || '');
      const previous = queueCoversSnapshot?.version === version ? queueCoversSnapshot.covers : {};
      const covers = { ...previous };
      if (data.covers && typeof data.covers === 'object') {
        for (const [index, url] of Object.entries(data.covers)) {
          if (/^\d+$/.test(index) && typeof url === 'string' && /^https?:\/\//i.test(url)) covers[index] = url;
        }
      }
      queueCoversSnapshot = { kind: 'queueCovers', version, covers, at: Date.now() };
      if (wsServer) wsServer.broadcast(JSON.stringify(queueCoversSnapshot));
      return;
    } else if (kind === 'queuePage') {
      // 播放列表翻页（模组 1.8.2+）：手机滑到已加载的末尾再要下 500 首。
      // 这是一次请求的应答，不进 queueSnapshot——新连接仍然先拿第一页，随后自己按需翻页。
      const data = payload && typeof payload === 'object' ? payload : {};
      if (wsServer) {
        wsServer.broadcast(JSON.stringify({
          kind: 'queuePage',
          version: String(data.version || ''),
          offset: Number(data.offset) || 0,
          items: Array.isArray(data.items) ? data.items : [],
          length: Number(data.length) || 0,
          at: Date.now(),
        }));
      }
      return;
    } else if (kind === 'window') {
      // 主窗口的穿透 / 置顶。宿主没有公开接口后渲染侧只会推 available:false，
      // 这里照旧缓存并广播：协议保留，手机端据此隐藏那两个按钮。
      const data = payload && typeof payload === 'object' ? payload : {};
      windowSnapshot = {
        kind: 'window',
        available: data.available === true,
        clickThrough: data.clickThrough === true,
        alwaysOnTop: data.alwaysOnTop === true,
        at: Date.now(),
      };
      if (wsServer) wsServer.broadcast(JSON.stringify(windowSnapshot));
      return;
    } else if (kind === 'theme') {
      // 手机端的「主题跟随」。值只在换歌 / 切明暗时变（渲染侧已去重），照旧缓存并广播，
      // 新连接进来先补一份，进界面就是电脑端当前的配色。
      const data = payload && typeof payload === 'object' ? payload : {};
      themeSnapshot = {
        kind: 'theme',
        accent: String(data.accent || ''),
        primary: String(data.primary || ''),
        bg: String(data.bg || ''),
        at: Date.now(),
      };
      if (wsServer) wsServer.broadcast(JSON.stringify(themeSnapshot));
      return;
    } else if (kind === 'omni') {
      // 手机「在线搜索」的结果帧。这是一次搜索的应答：广播出去，但不给新连接补发
      // （重连进来的手机重新搜一次才有意义，补发旧结果反而误导）。
      const data = payload && typeof payload === 'object' ? payload : {};
      omniSnapshot = {
        kind: 'omni',
        searchId: String(data.searchId || ''),
        query: String(data.query || ''),
        providers: Array.isArray(data.providers) ? data.providers : [],
        results: Array.isArray(data.results)
          ? data.results.map((song) => ({
            i: song?.i,
            t: String(song?.t ?? ''),
            a: String(song?.a ?? ''),
            r: String(song?.r ?? ''),
            c: String(song?.c ?? ''),
          }))
          : [],
        hasMore: data.hasMore === true,
        error: String(data.error || ''),
        at: Date.now(),
      };
      if (wsServer) wsServer.broadcast(JSON.stringify(omniSnapshot));
      return;
    } else if (kind === 'lyricStyles') {
      // 电脑端歌词样式（宿主可视化模式列表 + 当前值）。新连接进来先补一份。
      const data = payload && typeof payload === 'object' ? payload : {};
      lyricStylesSnapshot = {
        kind: 'lyricStyles',
        available: data.available === true,
        current: String(data.current || ''),
        styles: Array.isArray(data.styles) ? data.styles : [],
        at: Date.now(),
      };
      if (wsServer) wsServer.broadcast(JSON.stringify(lyricStylesSnapshot));
      return;
    } else if (kind === 'lyricChunk') {
      // 分片累积：按 songId 归并，收齐 chunkCount 片后合成完整歌词。
      const { songId, chunkIndex, chunkCount, lines } = payload || {};
      if (!songId || !Number.isInteger(chunkIndex) || !Number.isInteger(chunkCount) || chunkCount < 1) return;
      let parts = lyricChunks.get(songId);
      if (!parts || parts.count !== chunkCount) {
        parts = { count: chunkCount, pieces: new Map() };
        lyricChunks.set(songId, parts);
      }
      parts.pieces.set(chunkIndex, Array.isArray(lines) ? lines : []);
      if (parts.pieces.size < chunkCount) return; // 没收齐
      const merged = [];
      for (let i = 0; i < chunkCount; i += 1) {
        const piece = parts.pieces.get(i);
        if (Array.isArray(piece)) merged.push(...piece);
      }
      lyricChunks.delete(songId);
      snapshot = { ...(snapshot || {}), lyrics: merged, songId, kind: 'state', at: Date.now() };
    } else if (typeof kind === 'string' && kind.startsWith('together.')) {
      // 一起听的帧有各自的缓存策略（见 ingestTogetherFrame），广播在 helper 里完成。
      ingestTogetherFrame(kind, payload);
      return;
    } else {
      // position 等高频小包：不改写快照主体，直接广播轻量消息。
      if (wsServer) wsServer.broadcast(JSON.stringify({ kind, ...(payload || {}) }));
      return;
    }
    if (wsServer) wsServer.broadcast(JSON.stringify(snapshot));
  };

  /**
   * 一起听帧的便捷入口（`attachTogether` 之外的可选帮手）：接受 `{ kind, payload }`、
   * 扁平的 `{ kind, ...fields }`，或者没有 kind 的完整房间快照（按 together.room 处理）。
   */
  const ingestTogether = (snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return false;
    if (typeof snapshot.kind === 'string' && snapshot.kind.startsWith('together.')) {
      const { kind, payload, ...rest } = snapshot;
      const body = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? { ...rest, ...payload }
        : rest;
      ingest(kind, body);
      return true;
    }
    ingest('together.room', snapshot);
    return true;
  };

  /** 渲染侧推上来的配置：存一份给新连接，同时广播给已连的手机。 */
  const setConfig = (payload) => {
    if (!payload || typeof payload !== 'object') return { ok: false, error: 'bad-config' };
    configSnapshot = {
      layout: payload.layout && typeof payload.layout === 'object' ? payload.layout : {},
      options: payload.options && typeof payload.options === 'object' ? payload.options : {},
    };
    if (wsServer) {
      wsServer.broadcast(JSON.stringify({ kind: 'config', ...configSnapshot }));
    }
    return { ok: true };
  };

  const configPayload = () => ({
    kind: 'config',
    layout: configSnapshot?.layout ?? {},
    options: configSnapshot?.options ?? {},
  });

  const tokenFrom = (req, url) => (
    url.searchParams.get('token') || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || ''
  );

  const handleRequest = async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    // 健康检查不需要鉴权，方便手机/脚本确认服务在线。
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'folia-remote', online: onlineCount() });
      return;
    }

    // 二维码落地页：二维码编码的是 http://host:port/pair#code，系统相机 / 微信扫了会打开它。
    // 页面先尝试 fmp:// 拉起配套 App，拉不起来就给出下载按钮（见 pair-page.cjs）。
    // 不需要鉴权：里面没有任何设备信息，配对码只在 URL 的 #片段里（不会发到这台服务器）。
    if ((pathname === '/pair' || pathname === '/pair/') && req.method === 'GET') {
      sendHtml(res, pairPageHtml({ lang: langOf(req) }));
      return;
    }

    // 落地页与面板上的下载按钮共用：安卓 / iOS 各自最新的 Release 地址。
    // 查 GitHub 可能慢（大陆直连常失败），所以先给缓存、后台再刷新。
    if (pathname === '/api/app-download' && req.method === 'GET') {
      const links = await appLinks.refresh();
      sendJson(res, 200, {
        ok: true,
        android: links.android,
        ios: links.ios,
        fetchedAt: links.fetchedAt,
      });
      return;
    }

    // 浏览器默认会来要图标：给个空的，省得在日志里刷 404。
    if (pathname === '/favicon.ico' && req.method === 'GET') {
      res.writeHead(204).end();
      return;
    }

    // 配对：唯一不需要 token 的写接口。
    if (pathname === '/api/pair' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        // 版本信息一并收下：面板上「这台手机是什么系统、App 哪个版本」配对完就能看到。
        const result = pairing.pair(body.code, body.deviceName, req.socket?.remoteAddress || '', {
          platform: body.platform,
          osVersion: body.osVersion,
          appVersion: body.appVersion,
        });
        if (!result.ok) {
          // 退避中的来源回 429 并带上冷却时长，其他失败照旧 401——
          // 手机端只看 ok/error，多出的字段不影响任何现有客户端。
          sendJson(res, result.error === 'too-many-attempts' ? 429 : 401, {
            ok: false,
            error: result.error,
            ...(result.retryAfterMs ? { retryAfterMs: result.retryAfterMs } : {}),
          });
          return;
        }
        // 把 tokenHash 附在响应里，方便手机端展示/核对；撤销用的就是它。
        sendJson(res, 200, { ok: true, token: result.token, tokenHash: result.tokenHash });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error?.message || 'bad-request' });
      }
      return;
    }

    const device = pairing.verify(tokenFrom(req, url), req.socket?.remoteAddress || '');
    if (!device) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (pathname === '/api/snapshot' && req.method === 'GET') {
      sendJson(res, 200, snapshot || { kind: 'state', song: null, state: 'stopped', position: 0, duration: 0, lyrics: [] });
      return;
    }

    if (pathname === '/api/cover' && req.method === 'GET') {
      const target = url.searchParams.get('url');
      if (!target || !/^https?:\/\//i.test(target)) {
        sendJson(res, 400, { ok: false, error: 'bad-url' });
        return;
      }
      // 只代理电脑端明确给过的封面地址：当前歌曲、当前队列、最近一次在线搜索结果。
      // 宽开的话这里就是「替已配对设备抓任意 http(s) 地址」的开放代理（SSRF——内网地址、云元数据都能探）。
      if (!isAllowedCover(target)) {
        sendJson(res, 403, { ok: false, error: 'cover-not-current' });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), COVER_PROXY_TIMEOUT_MS);
      timer.unref?.();
      let upstream = null;
      try {
        // 不自动跟跳转：Location 可能指向白名单之外（内网 / 云元数据等），只代理明确允许的地址。
        upstream = await fetch(target, { signal: controller.signal, redirect: 'manual' });
        if (upstream.redirected || (upstream.status >= 300 && upstream.status < 400)) {
          cancelBody(upstream.body);
          throw new Error('upstream redirect refused');
        }
        if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
        const type = upstream.headers.get('content-type') || 'image/jpeg';
        if (!/^image\//i.test(type)) {
          cancelBody(upstream.body);
          throw new Error('not an image');
        }
        const declared = Number(upstream.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > COVER_MAX_BYTES) {
          cancelBody(upstream.body);
          controller.abort();
          throw new Error('image too large');
        }
        const buf = await readCoverBytes(upstream, controller);
        if (buf.length > COVER_MAX_BYTES) throw new Error('image too large');
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600', 'Content-Length': buf.length });
        res.end(buf);
      } catch (error) {
        controller.abort();
        cancelBody(upstream?.body);
        log?.warn?.('remote cover proxy failed', error);
        sendJson(res, 502, { ok: false, error: 'cover-unavailable' });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    // 手机上的「SMTC 设置」页：先读当前配置，再提交改动。
    // 提交只往渲染侧递补丁，写设置与校验都在那边做（宿主负责夹区间、过滤未知片段），
    // 写完配置会经 remote.config 回到这里，再广播给所有手机——手机看到的永远是电脑端的真值。
    if (pathname === '/api/settings' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...configPayload() });
      return;
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      try {
        const body = await readJson(req, 32768);
        const patch = {};
        if (body && typeof body === 'object') {
          if (body.layout && typeof body.layout === 'object') patch.layout = body.layout;
          if (body.options && typeof body.options === 'object') patch.options = body.options;
        }
        if (!Object.keys(patch).length) {
          sendJson(res, 400, { ok: false, error: 'empty-patch' });
          return;
        }
        onConfigApply?.(patch);
        sendJson(res, 200, { ok: true });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error?.message || 'bad-request' });
      }
      return;
    }

    // 手机主动取消配对：把自己从设备表里删掉，之后这个 token 立刻失效。
    // 电脑端的面板也会同步少一行（靠 remote.status 的轮询）。
    if (pathname === '/api/unpair' && req.method === 'POST') {
      const removed = pairing.revoke(device.tokenHash);
      sendJson(res, 200, { ok: true, removed });
      return;
    }

    // 手机也可以用 HTTP 发命令（WS 不可用时的退路）。
    if (pathname === '/api/command' && req.method === 'POST') {
      try {
        const body = await readJson(req);
        onCommand?.(body);
        sendJson(res, 200, { ok: true });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error?.message || 'bad-request' });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not-found' });
  };

  /** 这些错误码都表示「这个端口现在不许/没法监听」，可以退一步让系统另选一个。 */
  const BIND_FALLBACK_CODES = new Set(['EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EPERM']);

  /**
   * 建一对 HTTP + WebSocket 服务并尝试监听 port。
   *
   * 绑定失败后**不能**复用同一个 server 二次 listen：`listen(port, host, cb)` 的 cb 会以
   * 'listening' 的 once 监听器留在实例上，第一次失败并不会把它摘掉，第二次成功时就会
   * 触发两遍（实测过，discovery 会被起两次、Promise 也会被 resolve 两次）。所以每次尝试
   * 都重建一对，失败的一对直接丢弃。
   */
  const listenOn = (port) => new Promise((resolve, reject) => {
    const next = http.createServer((req, res) => {
      handleRequest(req, res).catch((error) => {
        log?.warn?.('remote request handler threw', error);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal' });
      });
    });
    const nextWs = ws.attach(next, {
      log,
      onConnection: (client, req) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const device = pairing.verify(url.searchParams.get('token') || '', req.socket?.remoteAddress || '');
        if (!device) {
          // 带上 reason：手机端据此判断「被电脑端撤销了」，直接清掉本地配对回配对页，
          // 而不是无限重连一个永远 401 的服务。
          client.send(JSON.stringify({ kind: 'revoked', reason: 'unauthorized' }));
          client.close();
          return;
        }
        client.meta.deviceName = device.deviceName;
        client.meta.tokenHash = device.tokenHash;
        // 手机连上时会在查询串里带上 App 版本 / 平台 / 系统版本（模组 1.8.1+）。
        // 记进设备表后，面板上离线也能看到「最后上报的是哪个版本」。
        pairing.noteDeviceInfo(device.tokenHash, {
          platform: url.searchParams.get('pl'),
          osVersion: url.searchParams.get('os'),
          appVersion: url.searchParams.get('pv'),
        });
        // 一连上就先记一笔活跃：之后即使它被系统冻结、pong 停了，宽限期也从这算起。
        touchToken(device.tokenHash);
        // 新连接先发一份全量快照 + 当前配置，随后靠广播。
        client.send(JSON.stringify(snapshot || { kind: 'state', song: null, state: 'stopped', position: 0, duration: 0, lyrics: [] }));
        client.send(JSON.stringify(configPayload()));
        if (queueSnapshot) client.send(JSON.stringify(queueSnapshot));
        if (queueCoversSnapshot) client.send(JSON.stringify(queueCoversSnapshot));
        if (windowSnapshot) client.send(JSON.stringify(windowSnapshot));
        if (themeSnapshot) client.send(JSON.stringify(themeSnapshot));
        if (lyricStylesSnapshot) client.send(JSON.stringify(lyricStylesSnapshot));
        // 一起听的状态排在原有帧之后补发：房间快照及队列/收藏/播放/聊天/歌词/公开房间。
        for (const frame of togetherInitialFrames()) client.send(JSON.stringify(frame));
        pullTogetherSnapshotInto(client);
        client.onMessage((text) => {
          let command;
          try { command = JSON.parse(text); } catch { return; }
          if (command && typeof command === 'object') onCommand?.(command);
        });
      },
      // 断开时把最后活跃时间留给在线判定：手机被冻结后 socket 会被系统 abort，
      // 这不是「用户关掉了 App」，面板先显示「暂歇」，等宽限期过了再算离线。
      onDisconnect: (client) => {
        touchToken(
          client.meta?.tokenHash,
          Math.max(client.meta?.lastActivityAt || 0, client.meta?.lastPongAt || 0, client.meta?.connectedAt || 0),
        );
      },
    });
    nextWs.startHeartbeat(10000);
    server = next;
    wsServer = nextWs;

    const discard = () => {
      try { nextWs.stopHeartbeat(); } catch { /* noop */ }
      try { nextWs.closeAll(); } catch { /* noop */ }
      try { next.close(); } catch { /* noop */ }
      if (server === next) { server = null; wsServer = null; }
    };
    const onError = (error) => {
      next.removeListener('listening', onListening);
      discard();
      reject(error);
    };
    const onListening = () => {
      next.removeListener('error', onError);
      next.on('error', (error) => {
        startError = error?.message || String(error);
        log?.warn?.('remote server error', error);
      });
      // HTTP 先起来，发现随后：发现是可选增强，绑定失败（端口被占、沙箱限制）只记日志，
      // 手机照样能手输地址配对。
      try {
        discovery = createDiscovery({ log, getInfo: announceInfo });
        discovery.start();
      } catch (error) {
        log?.warn?.('remote discovery could not start', error);
        discovery = null;
      }
      resolve(status());
    };
    next.once('error', onError);
    next.once('listening', onListening);
    next.listen(port, '0.0.0.0');
  });

  const start = () => {
    if (server && server.listening) return status();
    startError = '';
    portFallback = null;

    return listenOn(pairing.port).catch((error) => {
      const code = error?.code;
      // 只有「用户填了固定端口、且是这个端口被系统拒绝」才回退；其它错误照常报给面板。
      if (pairing.port === 0 || !BIND_FALLBACK_CODES.has(code)) {
        startError = error?.message || String(error);
        throw error;
      }
      log?.warn?.(`remote: port ${pairing.port} cannot be bound (${code}); falling back to an OS-assigned port`, error);
      return listenOn(0).then(
        () => {
          const actual = server?.address?.()?.port || 0;
          portFallback = { requested: pairing.port, actual, reason: code };
          log?.warn?.(`remote: listening on ${actual} instead of ${pairing.port}`);
          // listenOn 里 resolve 的 status() 是在赋值之前算的，那时还没有 portFallback；
          // 重新取一份，保证 start() 的返回值和紧接着的 status() 完全一致。
          return status();
        },
        (fallbackError) => {
          startError = fallbackError?.message || String(fallbackError);
          throw fallbackError;
        },
      );
    });
  };

  const stop = () => {
    portFallback = null;
    if (discovery) {
      discovery.stop();
      discovery = null;
    }
    if (wsServer) {
      wsServer.stopHeartbeat();
      wsServer.closeAll();
      wsServer = null;
    }
    if (server) {
      const old = server;
      server = null;
      old.close();
    }
  };

  /**
   * 断开某台设备的连接，但**保留配对**。
   *
   * 和 revoke 的区别：那条会删掉 token（手机得重新扫码才能回来），这条只是把它请下线——
   * 先发一条 kind=disconnected 告诉手机「是电脑端断的，别马上重连」，再关 socket。
   * 手机端收到后停在未连接，用户手动点「连接」还能直接连回来。
   */
  const disconnectDevice = (tokenHash) => {
    if (!wsServer || !tokenHash) return 0;
    let closed = 0;
    for (const client of [...wsServer.clients]) {
      if (client.meta.tokenHash !== tokenHash) continue;
      client.send(JSON.stringify({ kind: 'disconnected', reason: 'by-host' }));
      client.close();
      closed += 1;
    }
    return closed;
  };

  return {
    ingest, status, start, stop, setConfig,
    /** 一起听帧入口（供主进程 onRemoteFrame 之外的地方直接喂快照）。 */
    ingestTogether,
    /**
     * 挂上主进程的 together client（可为 null 解绑）。这里只存引用：正常状态更新由
     * client 的 onRemoteFrame 回调调用 ingest('together.*'); 若 client 暴露
     * getRemoteSnapshot()，新手机连上时会再拉一次房间快照。
     */
    attachTogether: (client) => {
      togetherClient = client && typeof client === 'object' ? client : null;
      return Boolean(togetherClient);
    },
    disconnectDevice,
    /** 设备备注（面板「备注」按钮）。 */
    setNote: (tokenHash, note) => pairing.setNote(tokenHash, note),
    /** 配套 App 的下载地址（面板上的「手机配套 APP 下载」用；落地页走 HTTP 那条路）。 */
    appLinks: () => appLinks.links(),
    refreshAppLinks: (force = false) => appLinks.refresh({ force: Boolean(force) }),
    /** 配置恢复完成的信号：主进程要按恢复后的 enabled 决定是否 listen。 */
    ready: pairing.ready,
    // 换码后回一份完整状态：只回 pairing.info() 的话，面板会拿着「没有 online 字段」的设备表
    // 重画一遍，刚连上的那台会闪一下「离线」。
    regenerate: () => { pairing.regenerate(); return status(); },
    setEnabled: (value) => pairing.setEnabled(value),
    setPort: (value) => pairing.setPort(value),
    revoke: (tokenHash) => {
      const removed = pairing.revoke(tokenHash);
      if (removed && wsServer) {
        // 踢掉对应用户的在线连接，并明确告诉它「是被撤销了」——手机据此清本地配对。
        for (const client of [...wsServer.clients]) {
          if (client.meta.tokenHash === tokenHash) {
            client.send(JSON.stringify({ kind: 'revoked', reason: 'revoked-by-host' }));
            client.close();
          }
        }
      }
      return removed;
    },
    get enabled() { return pairing.enabled; },
  };
}

module.exports = { createRemoteServer };

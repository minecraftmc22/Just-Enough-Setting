/*
 * client 侧的手机遥控桥（渲染进程，主窗口）。
 *
 * 这一层把「播放器里发生的事」变成一条条消息，经 folium.rpc.call 推给 main 侧的
 * HTTP/WS 服务器；又监听 main 用 api.rpc.send 下发的控制命令，转成 folium.playback.*
 * 调用。真正的播放控制只在 client 发生——main 侧没有播放 API。
 *
 * 设计参照 steam-bridge.mjs：rpc 失败只记日志、不影响面板；dispose 彻底摘干净。
 * 歌词可能超过 64KB 的 rpc 上限，按行分片后再发。
 *
 * 只在用户于整页打开遥控开关时才 start()——不打开时一次 rpc 都不发，
 * 且所有采集订阅都不建立。
 */

const POSITION_TICK_MS = 1000;
const RPC_CHUNK_LIMIT = 48 * 1024;
const QUEUE_LIMIT = 500; // 宿主单次最多返回 500 条；更长的队列手机上只显示前 500
const TOGETHER_SEARCH_CACHE_LIMIT = 10;

// 与同目录其他模块一样带上入口的版本串，避免改完代码重载时命中旧模块。
const VERSION = new URL(import.meta.url).search;
const { alignWordsToLine, composeTarget, lineTranslation } = await import(`./compose.mjs${VERSION}`);
const {
  readConfig, toParamPatch, normalizeLayout, normalizeOptions,
} = await import(`./config.mjs${VERSION}`);

/**
 * 把歌词行序列化成紧凑 DTO，避免把宿主对象里的函数/循环引用带过去。
 *
 * 除了时间戳，还带上整行文本 `fullText`：西文歌词的词通常不带空格（空格只在 fullText 里），
 * 手机端直接拼 words 会得到 `HelloWorld`，所以先用 alignWordsToLine 把词间空隙补回词尾，
 * 这样 `words.map(w => w.text).join('') === fullText`，手机既能逐词高亮，文本又是对的。
 */
const serializeLines = (lines) => (Array.isArray(lines) ? lines : []).map((line) => {
  const fullText = String(line.fullText ?? '');
  const words = Array.isArray(line.words) ? line.words : [];
  const aligned = alignWordsToLine(words.map((word) => ({ text: String(word.text ?? '') })), fullText);
  return {
    startTime: Number(line.startTime) || 0,
    endTime: Number(line.endTime) || 0,
    fullText,
    // 译文跟着行走：手机上的「歌词翻译」开关只是显示/隐藏，不需要再向电脑要一次。
    translation: lineTranslation(line),
    words: words.map((word, index) => ({
      text: aligned[index] ?? String(word.text ?? ''),
      startTime: Number(word.startTime) || 0,
      endTime: Number(word.endTime) || 0,
    })),
  };
});

export const createRemoteBridge = ({ folium, settings = null, getContext = null, getTheme = null, log = null }) => {
  let running = false;
  let disposed = false;
  const unsubs = [];
  let ticker = null;
  let commandOff = null;
  let settingsOff = null;
  let applyOff = null;
  let songSeq = 0;
  /** 归一化后的配置缓存：1Hz 的进度包也要读它，别每秒都去解析一遍 JSON。 */
  let cachedConfig = null;
  /**
   * 手机上的「穿透 / 置顶」。宿主没有公开的窗口接口，所以这里恒为 available:false；
   * 仍然要回这一帧，手机端据此决定显不显示那两个按钮（而不是给了按钮点下去没反应）。
   */
  let lastWindow = { available: false, clickThrough: false, alwaysOnTop: false };
  /** 手机端的「主题跟随」：宿主主题变了才推（1Hz 轮询里比对，改动只在换歌 / 切明暗时发生）。 */
  let lastTheme = null;
  /** 在线搜索的结果缓存：searchId -> FoliumSong[]（playSearch / enqueueSearch 要拿原始 DTO 调宿主）。 */
  const omniCache = new Map();
  const OMNI_CACHE_LIMIT = 5;
  /** 一起听（Together）的搜索结果缓存：searchId -> FoliumSong[]（手机点加入队列时组 canonical song）。 */
  const togetherSearchCache = new Map();
  /** 歌曲封面缓存：ref / source:id -> coverUrl。队列每变一次就要几百首，别重复问宿主。 */
  const coverCache = new Map();
  const COVER_CACHE_LIMIT = 1200;
  /** 封面表分片：一个队列最多 500 首，整张塞一帧会顶到 rpc 上限。 */
  const COVER_CHUNK_LIMIT = 80;

  const call = async (name, payload) => {
    if (disposed || !folium?.rpc?.call) return null;
    try {
      return await folium.rpc.call(name, payload);
    } catch (error) {
      log?.warn?.(`remote rpc ${name} failed`, error);
      return null;
    }
  };

  const readPlayback = () => {
    try {
      return folium.playback?.getState?.() ?? null;
    } catch (error) {
      log?.warn?.('remote: playback state unavailable', error);
      return null;
    }
  };

  const readCoverUrl = (song) => {
    if (!song || typeof folium.omni?.describeSong !== 'function') return null;
    const key = String(song.ref || `${song.source || ''}:${song.id || ''}:${song.title || ''}`);
    if (coverCache.has(key)) return coverCache.get(key);
    let url = null;
    try {
      url = folium.omni.describeSong(song)?.coverUrl ?? null;
    } catch { url = null; }
    coverCache.set(key, url);
    if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
    return url;
  };

  /** 当前配置（归一化后）。缓存到下一次设置变化，见 invalidateConfig。 */
  const config = () => {
    if (!cachedConfig) {
      try {
        cachedConfig = readConfig(settings?.get?.() ?? {});
      } catch (error) {
        log?.warn?.('remote: could not read the mod settings', error);
        cachedConfig = null;
      }
    }
    return cachedConfig;
  };
  const invalidateConfig = () => { cachedConfig = null; };

  /**
   * 手机端的三行（通知标题 / 第二行 / 第三行）。
   *
   * 在渲染侧算，不在手机里算：片段引擎（compose.mjs）只有这一份实现，所以面板里的预览、
   * 系统媒体上的三行、手机上显示的三行永远出自同一条规则；手机端也就没必要用 Kotlin 复刻一遍
   * 连接符、进度条模板、逐词歌词这些事情。
   *
   * 关闭 phoneEnabled 时返回 null——手机端拿到 null 就用自己的原始歌名/歌手/专辑。
   */
  const phoneLines = () => {
    const current = config();
    if (!current || !current.options.phoneEnabled) return null;
    let context = {};
    try {
      context = (typeof getContext === 'function' ? getContext() : null) ?? {};
    } catch (error) {
      log?.warn?.('remote: could not read the composition context', error);
    }
    const title = composeTarget(current.layout.phoneTitle, context);
    return {
      // 标题行空着时退回歌曲名：通知没有标题看起来像出了问题，而空着多半是片段暂时没内容。
      title: title || (context.song?.title ?? ''),
      artist: composeTarget(current.layout.phoneArtist, context),
      album: composeTarget(current.layout.phoneAlbum, context),
    };
  };

  /**
   * 主窗口的「穿透 / 置顶」：宿主没有公开接口，模组只能明确回「不可用」。
   *
   * Folia 的 `window.electron` 是它自己界面用的桥（preload 用 contextBridge 暴露），不属于
   * Folium 契约，模组市场审查不接受模组调用；自己 `require('electron')` 去动 `BrowserWindow`
   * 同样不行——那两个开关由宿主维护（托盘勾选、穿透时的边缘解锁热区、壁纸模式拒绝穿透、
   * Wayland 下置顶不可用），绕过它宿主会一直显示「没穿透」，用户就点不回自己的窗口了。
   *
   * 所以这里恒回 available:false，手机端据此把按钮藏起来。要这个功能，得先请宿主在
   * Folium 契约里提供公开的窗口接口。
   */
  const pushWindow = () => {
    if (!running || disposed) return;
    void call('remote.window', lastWindow);
  };

  /**
   * 手机端「主题跟随」：读宿主契约注入的 --folium-* 主题变量（accent / primary / bg），
   * 变了才推一条 remote.theme——主题只在换歌 / 切明暗时变，1Hz 比对成本可以忽略。
   * 拿不到（模组 UI 没挂载、宿主是老版本）就不推，手机保持自己的默认配色。
   */
  const pushTheme = () => {
    if (!running || disposed || typeof getTheme !== 'function') return;
    let theme = null;
    try { theme = getTheme(); } catch { theme = null; }
    if (!theme || typeof theme !== 'object' || !theme.accent) return;
    const next = {
      accent: String(theme.accent),
      primary: String(theme.primary || ''),
      bg: String(theme.bg || ''),
    };
    if (lastTheme
      && lastTheme.accent === next.accent
      && lastTheme.primary === next.primary
      && lastTheme.bg === next.bg) return;
    lastTheme = next;
    void call('remote.theme', next);
  };

  /** 采集一份全量 state 并推送（不含歌词，歌词另发）。 */
  const pushState = () => {
    if (!running || disposed) return;
    const playback = readPlayback();
    if (!playback) return;
    const song = playback.song ?? null;
    void call('remote.state', {
      song: song ? {
        id: song.id ?? '',
        title: song.title ?? '',
        artist: song.artist ?? '',
        album: song.album ?? '',
      } : null,
      state: playback.state ?? 'stopped',
      position: Number.isFinite(playback.position) ? playback.position : 0,
      duration: Number.isFinite(playback.duration) ? playback.duration : 0,
      // 喜欢状态（宿主 getState 自带）：手机播放页的红心。没这个字段（老宿主）手机就不显示按钮。
      liked: Boolean(playback.liked),
      coverUrl: readCoverUrl(song),
      // 手机端的三行（通知/锁屏）随状态一起走：手机不解析编排，只显示这里算好的文本。
      phone: phoneLines(),
      seq: ++songSeq,
    });
  };

  /** 推 1Hz 的进度小包（不重发整份状态）。 */
  const pushPosition = () => {
    if (!running || disposed) return;
    const playback = readPlayback();
    if (!playback) return;
    void call('remote.position', {
      position: Number.isFinite(playback.position) ? playback.position : 0,
      state: playback.state ?? 'stopped',
      // 时长也要跟着走：切歌瞬间的 state 里 duration 往往还是 0（宿主还没解析新歌），
      // 手机要是只信那一条，进度条就会一直 0:00，直到下一次全量 state。
      duration: Number.isFinite(playback.duration) ? playback.duration : 0,
      // 手机端的三行可能含歌词 / 进度条片段，靠这个包按秒刷新；没有这类片段时就是三句短文本。
      phone: phoneLines(),
    });
  };

  /**
   * 换歌/歌词就绪时推歌词；按字节分片，每片独立 rpc.call 以避开 64KB 上限。
   *
   * 不能按「固定行数」分片再对超大的片砍成第一行：逐词时间戳密集的歌（说唱、RAP BATTLE 这类）
   * 几十行就能超过上限，一刀砍下去手机就只剩第一行。这里按每行实际序列化长度累加，
   * 超阈值就另起一片，保证每行都进得去、每片都不超限。
   */
  const pushLyrics = (providedLines = null) => {
    if (!running || disposed) return;
    let lines = [];
    try {
      // `lyrics.loaded` 事件自带 lines，优先用它：getLines() 在换歌瞬间还可能读到上一首。
      const source = Array.isArray(providedLines) ? providedLines : (folium.lyrics?.getLines?.() ?? []);
      lines = serializeLines(source);
    } catch (error) {
      log?.warn?.('remote: lyrics unavailable', error);
    }
    const songId = String(readPlayback()?.song?.id ?? '');
    const chunks = [];
    let chunk = [];
    let bytes = 0;
    for (const line of lines) {
      const size = JSON.stringify(line).length + 1; // +1 是数组元素间的逗号
      // 单行独占一片：宁可这一片大些，也不能像旧逻辑那样把整片砍成第一行丢掉后面的歌词。
      if (chunk.length && bytes + size > RPC_CHUNK_LIMIT) {
        chunks.push(chunk);
        chunk = [];
        bytes = 0;
      }
      chunk.push(line);
      bytes += size;
    }
    if (chunk.length) chunks.push(chunk);
    if (!chunks.length) chunks.push([]);
    const chunkCount = chunks.length;
    chunks.forEach((part, index) => {
      void call('remote.lyrics', { songId, chunkIndex: index, chunkCount, lines: part });
    });
  };

  /**
   * 推送播放队列（手机上的「播放列表」页）。
   *
   * 只在手机主动要（command `queue`）以及队列真的变了（queueChanged / 换歌）时推：
   * 1Hz 的进度包已经够小，队列一次几百条，不能每秒跟着走。
   */
  const pushQueue = () => {
    if (!running || disposed) return;
    const playback = folium.playback;
    if (typeof playback?.getQueue !== 'function') {
      // 老宿主没有 getQueue：明确告诉手机「读不到」，别让它一直停在「正在读取队列…」。
      void call('remote.queue', {
        items: [], length: 0, currentIndex: -1, queueKind: 'unavailable', version: '', at: Date.now(),
      });
      return;
    }
    let page = null;
    try {
      page = playback.getQueue({ offset: 0, limit: QUEUE_LIMIT });
    } catch (error) {
      log?.warn?.('remote: queue unavailable', error);
      return;
    }
    if (!page) return;
    // 键名压到一个字母：500 条一首 4 个字段，用完整键名会顶到 rpc 的 64KB 上限。
    const items = (Array.isArray(page.items) ? page.items : []).map((item) => ({
      i: Number(item?.index) || 0,
      t: String(item?.song?.title ?? ''),
      a: String(item?.song?.artist ?? ''),
      r: String(item?.song?.ref ?? ''),
    }));
    const version = String(page.version ?? '');
    void call('remote.queue', {
      items,
      length: Number(page.length) || items.length,
      currentIndex: Number.isFinite(page.currentIndex) ? page.currentIndex : -1,
      queueKind: page.kind ?? 'queue',
      version,
      at: Date.now(),
    }).then(() => { pushQueueCovers(page, version); });
  };

  /**
   * 播放列表左侧的封面缩略图。封面地址由宿主的 Omni 描述给出（同步、不再问网络），
   * 按 index 分片发给手机；本地歌曲没有封面时键就不出现，手机显示序号占位。
   */
  const pushQueueCovers = (page, version) => {
    if (!running || disposed || !page) return;
    const covers = {};
    (Array.isArray(page.items) ? page.items : []).forEach((item) => {
      const url = readCoverUrl(item?.song);
      if (url) covers[String(Number(item?.index))] = url;
    });
    const entries = Object.entries(covers);
    if (!entries.length) {
      void call('remote.queueCovers', { version, covers: {}, chunkIndex: 0, chunkCount: 1, at: Date.now() });
      return;
    }
    const chunkCount = Math.ceil(entries.length / COVER_CHUNK_LIMIT);
    for (let i = 0; i < chunkCount; i += 1) {
      const chunk = Object.fromEntries(entries.slice(i * COVER_CHUNK_LIMIT, (i + 1) * COVER_CHUNK_LIMIT));
      void call('remote.queueCovers', { version, covers: chunk, chunkIndex: i, chunkCount, at: Date.now() });
    }
  };

  /**
   * 播放列表翻页（模组 1.8.2 / App 1.10.10 起）。
   *
   * 进页面时先给第一页（QUEUE_LIMIT 首）；手机滑到已加载的末尾再要下一页，一次还是 QUEUE_LIMIT 首。
   * 每页都带同一个 version：队列刚被别处改过时，手机端会丢掉迟到的页、等下一份全量，
   * 不会把两个版本的队列拼在一起。
   */
  const pushQueuePage = (payload) => {
    if (!running || disposed) return;
    const playback = folium.playback;
    if (typeof playback?.getQueue !== 'function') return;
    const offset = Math.max(0, Math.floor(Number(payload?.offset) || 0));
    const limit = Math.min(QUEUE_LIMIT, Math.max(1, Math.floor(Number(payload?.limit) || QUEUE_LIMIT)));
    let page = null;
    try {
      page = playback.getQueue({ offset, limit });
    } catch (error) {
      log?.warn?.('remote: could not read a queue page', error);
      return;
    }
    if (!page) return;
    const items = (Array.isArray(page.items) ? page.items : []).map((item) => ({
      i: Number(item?.index) || 0,
      t: String(item?.song?.title ?? ''),
      a: String(item?.song?.artist ?? ''),
      r: String(item?.song?.ref ?? ''),
    }));
    const version = String(page.version ?? '');
    void call('remote.queuePage', {
      version,
      offset,
      items,
      length: Number(page.length) || items.length,
    }).then(() => { pushQueueCovers(page, version); });
  };

  /**
   * 电脑端歌词样式（宿主的可视化/歌词动画模式）：手机播放页的「歌词样式」选择。
   * 列表 + 当前值一起推；宿主没有 visualizer 服务（1.8 之前）就明确回不可用。
   */
  const pushLyricStyles = () => {
    if (!running || disposed) return;
    const visualizer = folium.visualizer;
    if (!visualizer || typeof visualizer.listModes !== 'function' || typeof visualizer.getMode !== 'function') {
      void call('remote.lyricStyles', { available: false, current: '', styles: [] });
      return;
    }
    try {
      const modes = visualizer.listModes() ?? [];
      void call('remote.lyricStyles', {
        available: true,
        current: String(visualizer.getMode() ?? ''),
        styles: modes.map((mode) => ({
          id: String(mode.id ?? ''),
          label: String(mode.label ?? mode.id ?? ''),
          kind: String(mode.kind ?? ''),
        })),
      });
    } catch (error) {
      log?.warn?.('remote: lyric styles unavailable', error);
      void call('remote.lyricStyles', { available: false, current: '', styles: [] });
    }
  };

  // ---------------------------------------------------------------- 一起听（Together）手机命令
  //
  // 手机的 together.* 命令在这里转成主进程的 together.* RPC（见 docs/protocol.md 的
  // "JES mod main ↔ renderer contract"）；主进程负责房间连接并把状态变化经 onRemoteFrame
  // 推回远端的 remote server。搜索 / 歌词 / 公开房间这类由渲染侧本地计算的应答，经
  // `remote.together`（主进程 index.cjs 的 handler 会转给 remote.ingest）广播给手机。
  // 注意：`remote.together` 是 J 与 C/index.cjs 的接线点，主进程需要注册
  // `api.rpc.handle('remote.together', (arg) => remote.ingest(arg.kind, arg.payload))`。

  /** 把抛出的 Error / 字符串整理成 together.error 的 error/message 字段。 */
  const togetherErrorDetails = (error, fallback = 'failed') => {
    if (typeof error === 'string' && error) return { error, message: error };
    return {
      error: String(error?.code || error?.message || fallback),
      ...(error?.message ? { message: String(error.message) } : {}),
    };
  };

  /** 主进程 RPC 出错时保留 error/message，供 together.error 帧使用。 */
  const invokeTogetherRpc = async (name, payload) => {
    if (disposed || !folium?.rpc?.call) return { ok: false, error: 'rpc-unavailable' };
    try {
      return await folium.rpc.call(name, payload);
    } catch (error) {
      log?.warn?.(`remote together rpc ${name} failed`, error);
      return { ok: false, ...togetherErrorDetails(error, 'rpc-failed') };
    }
  };

  /** 统一判断主进程 RPC 结果里的业务错误（`{ ok:false, error }` 或直接 `{ error }`）。 */
  const togetherErrorOf = (result) => {
    if (!result || typeof result !== 'object') return null;
    if (result.ok === false || result.error) {
      return {
        error: String(result.error || 'failed'),
        ...(result.message ? { message: String(result.message) } : {}),
        ...(result.requestId !== undefined && result.requestId !== null ? { requestId: result.requestId } : {}),
      };
    }
    return null;
  };

  /** 把渲染侧算出的 together 帧交给主进程广播（见上方 `remote.together` 说明）。 */
  const emitTogetherFrame = (kind, payload) => {
    if (disposed) return;
    void call('remote.together', { kind, payload });
  };

  /** 发一条 together.error；优先带回手机自己的 requestId，便于把错误对应到具体命令。 */
  const emitTogetherError = (errorLike, requestId = null) => {
    const source = errorLike && typeof errorLike === 'object' ? errorLike : { error: String(errorLike || 'failed') };
    const frame = { error: String(source.error || 'failed') };
    if (source.message) frame.message = String(source.message);
    const hasPhoneRequestId = requestId !== undefined && requestId !== null && requestId !== '';
    const rid = hasPhoneRequestId ? requestId : source.requestId;
    if (rid !== undefined && rid !== null && rid !== '') frame.requestId = rid;
    emitTogetherFrame('together.error', frame);
  };

  /** 手机 requestId 一并透传到主进程 RPC，方便等待方按 id 关联应答。 */
  const withRequestId = (params, requestId) => {
    const body = params && typeof params === 'object' ? { ...params } : {};
    if (requestId !== undefined && requestId !== null && requestId !== '') body.requestId = requestId;
    return body;
  };

  const requestIdFields = (requestId) => (
    requestId !== undefined && requestId !== null && requestId !== ''
      ? { requestId }
      : {}
  );

  const songKeyOf = (song) => (song && song.source && song.id ? `${song.source}:${song.id}` : '');

  /** canonical song 的校验与归一化（与 Canopy-Server 的 validateSong 字段一致）。 */
  const normalizeCanonicalSong = (song) => {
    if (!song || typeof song !== 'object') return null;
    const source = String(song.source ?? '').trim();
    const id = String(song.id ?? '').trim();
    if (!source || !id) return null;
    return {
      source,
      id,
      title: String(song.title ?? ''),
      artist: String(song.artist ?? ''),
      album: typeof song.album === 'string' ? song.album : '',
      durationMs: typeof song.durationMs === 'number' && Number.isFinite(song.durationMs) && song.durationMs >= 0
        ? song.durationMs
        : null,
      coverUrl: typeof song.coverUrl === 'string' && /^https?:\/\//i.test(song.coverUrl) ? song.coverUrl : null,
    };
  };

  /** 把 FoliumSong（搜索结果 / 本地播放歌曲 DTO）转成一起听协议的 canonical song。 */
  const buildCanonicalSong = (song) => {
    if (!song || typeof song !== 'object') return null;
    let details = null;
    try {
      details = folium.omni?.describeSong?.(song) ?? null;
    } catch { details = null; }
    return normalizeCanonicalSong({
      source: song.source,
      id: song.id,
      title: song.title,
      artist: song.artist,
      album: song.album,
      durationMs: details?.durationMs ?? null,
      coverUrl: details?.coverUrl ?? readCoverUrl(song),
    });
  };

  /** 手机上的歌词分片按 48KB 切，避免超过 rpc 上限；requestId 随每个分片帧带回。 */
  const emitTogetherLyrics = (songKey, lines, requestId = null) => {
    const list = Array.isArray(lines) ? lines : [];
    const chunks = [];
    let chunk = [];
    let bytes = 0;
    for (const line of list) {
      const size = JSON.stringify(line).length + 1;
      if (chunk.length && bytes + size > RPC_CHUNK_LIMIT) {
        chunks.push(chunk);
        chunk = [];
        bytes = 0;
      }
      chunk.push(line);
      bytes += size;
    }
    if (chunk.length || !chunks.length) chunks.push(chunk);
    const chunkCount = chunks.length;
    const extra = requestIdFields(requestId);
    chunks.forEach((part, index) => {
      emitTogetherFrame('together.lyrics', {
        songKey, chunkIndex: index, chunkCount, lines: part, ...extra,
      });
    });
  };

  /** 读最新的主进程房间状态（favorite/unfavorite/like 都基于它做幂等判断）。 */
  const readTogetherRoomState = async () => {
    const result = await invokeTogetherRpc('together.status', {});
    const error = togetherErrorOf(result);
    if (error) return { ok: false, error };
    const status = result && typeof result === 'object' ? result : {};
    return {
      ok: true,
      status,
      room: status.room && typeof status.room === 'object' ? status.room : null,
    };
  };

  /** 状态对象明确报不可用时，给 favorite/like 一个明确的失败原因（无房间时另判）。 */
  const unavailableTogetherError = (status) => (
    status?.available === false
      ? { error: 'unavailable', message: String(status.reason || status.lastError || 'Together is unavailable') }
      : null
  );

  const favoriteEntriesOf = (room) => (
    room && Array.isArray(room.favorites)
      ? room.favorites.filter((item) => item && typeof item === 'object')
      : []
  );

  const favoriteKeyOf = (item) => (
    typeof item?.songKey === 'string' && item.songKey
      ? item.songKey
      : songKeyOf(item?.song ?? item)
  );

  /**
   * 在房间收藏里按 songKey 找条目和完整 song。收藏条目没带完整 song 时，只在房间当前
   * playback/queue 里确实有同一首歌才回填；绝不凭空拼一个空歌（否则 toggle 会把空歌加进收藏）。
   */
  const findFavoriteSong = (room, key) => {
    const entry = favoriteEntriesOf(room).find((item) => favoriteKeyOf(item) === key);
    if (!entry) return { entry: null, song: null };
    const direct = normalizeCanonicalSong(entry.song) || normalizeCanonicalSong(entry);
    if (direct) return { entry, song: direct };
    const candidates = [];
    if (room?.playback?.song) candidates.push(room.playback.song);
    if (Array.isArray(room?.queue)) {
      candidates.push(...room.queue.map((item) => item?.song ?? item));
    }
    const matched = candidates.find((candidate) => songKeyOf(candidate) === key);
    return { entry, song: matched ? normalizeCanonicalSong(matched) : null };
  };

  /** 处理手机发来的一条 together.* 命令；所有失败都回 together.error 帧。 */
  const handleTogetherCommand = (type, payload) => {
    const requestId = payload?.requestId ?? null;
    const run = async () => {
      switch (type) {
        case 'together.join': {
          const params = { code: String(payload?.code ?? '').trim() };
          if (typeof payload?.password === 'string') params.password = payload.password;
          if (typeof payload?.message === 'string' && payload.message) params.message = payload.message;
          const result = await invokeTogetherRpc('together.rooms.join', withRequestId(params, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.create': {
          const params = { title: String(payload?.title ?? '').trim() };
          for (const key of [
            'isPublic', 'password', 'friendsOnly', 'requireApproval',
            'allowMemberPlayback', 'allowMemberQueue', 'announcement', 'description',
            'themeColor', 'initialQueue',
          ]) {
            if (payload?.[key] !== undefined) params[key] = payload[key];
          }
          if (payload?.maxMembers !== undefined) params.maxMembers = Number(payload.maxMembers);
          if (payload?.slowModeSec !== undefined) params.slowModeSec = Number(payload.slowModeSec);
          const result = await invokeTogetherRpc('together.rooms.create', withRequestId(params, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.leave': {
          const result = await invokeTogetherRpc('together.rooms.leave', withRequestId({}, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.chat': {
          const result = await invokeTogetherRpc('together.chat.send', withRequestId({ text: String(payload?.text ?? '') }, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.search': {
          // 与 client bridge 的 readSearchProviders 对齐：configured:false / 不支持搜索的源不返回，
          // selected 源排在最前；查询 trim 后最多 200 字。
          const rawQuery = String(payload?.query ?? '').trim();
          const providers = (() => {
            try {
              const rawList = folium.omni?.listProviders?.();
              const list = [];
              for (const provider of Array.isArray(rawList) ? rawList : []) {
                if (provider?.configured === false) continue;
                if (provider?.supports?.search === false) continue;
                const id = String(provider?.providerId ?? provider?.id ?? '');
                if (!id) continue;
                list.push({
                  id,
                  label: String(provider?.displayName ?? provider?.shortName ?? provider?.name ?? id),
                  selected: provider?.selected === true,
                });
              }
              return list.sort((a, b) => Number(b.selected) - Number(a.selected));
            } catch { return []; }
          })();
          if (!rawQuery) {
            emitTogetherError({ error: 'invalid-arguments', message: 'Search query is required' }, requestId);
            return;
          }
          const query = rawQuery.slice(0, 200);
          const extra = requestIdFields(requestId);
          if (typeof folium.omni?.searchSongs !== 'function') {
            emitTogetherFrame('together.search', {
              searchId: '', query, providers, results: [], error: 'omni-unavailable', ...extra,
            });
            return;
          }
          const searchId = `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
          const providerId = typeof payload?.providerId === 'string' && payload.providerId.trim()
            ? payload.providerId.trim()
            : undefined;
          try {
            const pageData = await folium.omni.searchSongs(query, {
              ...(providerId ? { providerId } : {}),
              limit: 30,
            });
            const songs = Array.isArray(pageData?.items) ? pageData.items : [];
            togetherSearchCache.set(searchId, songs);
            while (togetherSearchCache.size > TOGETHER_SEARCH_CACHE_LIMIT) {
              togetherSearchCache.delete(togetherSearchCache.keys().next().value);
            }
            emitTogetherFrame('together.search', {
              searchId,
              query,
              providers,
              results: songs.map((item, index) => ({
                i: index,
                t: String(item?.title ?? ''),
                a: String(item?.artist ?? ''),
                r: String(item?.album ?? ''),
                c: readCoverUrl(item) || '',
              })),
              error: '',
              ...extra,
            });
          } catch (error) {
            log?.warn?.('remote: together omni search failed', error);
            emitTogetherFrame('together.search', {
              searchId: '',
              query,
              providers,
              results: [],
              error: String(error?.code || error?.message || 'search-failed'),
              ...extra,
            });
          }
          return;
        }
        case 'together.queueAdd': {
          const songs = togetherSearchCache.get(String(payload?.searchId ?? ''));
          const index = Number(payload?.index);
          const song = Array.isArray(songs) && Number.isInteger(index) ? songs[index] : null;
          const canonical = buildCanonicalSong(song);
          if (!canonical) {
            emitTogetherError({ error: 'invalid-song', message: 'Search result is no longer available' }, requestId);
            return;
          }
          const position = payload?.position === 'next' ? 'next' : 'end';
          const result = await invokeTogetherRpc('together.queue.add', withRequestId({ song: canonical, position }, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.queueRemove': {
          const itemId = String(payload?.itemId ?? '');
          const result = await invokeTogetherRpc('together.queue.remove', withRequestId({ itemId }, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.queueMove': {
          const itemId = String(payload?.itemId ?? '');
          const toIndex = Number(payload?.toIndex);
          if (!itemId || !Number.isInteger(toIndex)) {
            emitTogetherError({ error: 'invalid-arguments', message: 'itemId and toIndex are required' }, requestId);
            return;
          }
          const result = await invokeTogetherRpc('together.queue.move', withRequestId({ itemId, toIndex }, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.queuePlay': {
          const itemId = String(payload?.itemId ?? '');
          const result = await invokeTogetherRpc('together.queue.play', withRequestId({ itemId }, requestId));
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.favorite': {
          const song = normalizeCanonicalSong(payload?.song);
          if (!song) {
            emitTogetherError({ error: 'invalid-song', message: 'A valid song is required' }, requestId);
            return;
          }
          const state = await readTogetherRoomState();
          if (!state.ok) {
            emitTogetherError(state.error, requestId);
            return;
          }
          const unavailable = unavailableTogetherError(state.status);
          if (unavailable) {
            emitTogetherError(unavailable, requestId);
            return;
          }
          if (!state.room) {
            emitTogetherError({ error: 'not-member', message: 'Not in a room' }, requestId);
            return;
          }
          // 幂等：已经收藏就不重复 toggle（toggle 会把它取消掉）。
          const key = songKeyOf(song);
          if (favoriteEntriesOf(state.room).some((item) => favoriteKeyOf(item) === key)) return;
          const result = await invokeTogetherRpc(
            'together.favorites.toggle',
            withRequestId({ song }, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.unfavorite': {
          const key = String(payload?.songKey ?? '').trim();
          if (!key) {
            emitTogetherError({ error: 'invalid-arguments', message: 'songKey is required' }, requestId);
            return;
          }
          const state = await readTogetherRoomState();
          if (!state.ok) {
            emitTogetherError(state.error, requestId);
            return;
          }
          // 不在房间 / 本来就不在收藏里：幂等成功，不 toggle、不拼空歌（避免把歌加进去）。
          if (!state.room) return;
          const { entry, song } = findFavoriteSong(state.room, key);
          if (!entry || !song) return;
          const result = await invokeTogetherRpc(
            'together.favorites.toggle',
            withRequestId({ song }, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.like': {
          const hasExplicit = payload?.song !== undefined && payload?.song !== null;
          const explicit = hasExplicit ? normalizeCanonicalSong(payload.song) : null;
          if (hasExplicit && !explicit) {
            emitTogetherError({ error: 'invalid-song', message: 'A valid song is required' }, requestId);
            return;
          }
          const state = await readTogetherRoomState();
          if (!state.ok) {
            emitTogetherError(state.error, requestId);
            return;
          }
          const unavailable = unavailableTogetherError(state.status);
          if (unavailable) {
            emitTogetherError(unavailable, requestId);
            return;
          }
          if (!state.room) {
            emitTogetherError({ error: 'not-member', message: 'Not in a room' }, requestId);
            return;
          }
          const song = explicit || normalizeCanonicalSong(state.room.playback?.song ?? state.room.song);
          if (!song) {
            emitTogetherError({ error: 'invalid-song', message: 'No song is playing' }, requestId);
            return;
          }
          const result = await invokeTogetherRpc(
            'together.favorites.toggle',
            withRequestId({ song }, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.playback': {
          const action = String(payload?.action ?? '');
          const actions = ['play', 'pause', 'seek', 'next', 'previous', 'loop', 'shuffle'];
          if (!actions.includes(action)) {
            emitTogetherError({ error: 'invalid-arguments', message: `Unknown playback action: ${action}` }, requestId);
            return;
          }
          const params = { action };
          if (payload?.position !== undefined && Number.isFinite(Number(payload.position))) {
            params.position = Number(payload.position);
          }
          if (typeof payload?.mode === 'string' && payload.mode) params.mode = payload.mode;
          const result = await invokeTogetherRpc(
            'together.playback.command',
            withRequestId(params, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) emitTogetherError(error, requestId);
          return;
        }
        case 'together.lyricsGet': {
          const songKey = String(payload?.songKey ?? '');
          if (!songKey) {
            emitTogetherError({ error: 'invalid-arguments', message: 'songKey is required' }, requestId);
            return;
          }
          const result = await invokeTogetherRpc(
            'together.lyrics.get',
            withRequestId({ songKey }, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) {
            emitTogetherError(error, requestId);
            return;
          }
          const lines = Array.isArray(result)
            ? result
            : (Array.isArray(result?.lines)
              ? result.lines
              : (Array.isArray(result?.lyrics?.lines) ? result.lyrics.lines : null));
          if (!lines) {
            emitTogetherError({ error: 'lyrics-not-found', message: 'Lyrics are not available' }, requestId);
            return;
          }
          emitTogetherLyrics(songKey, lines, requestId);
          return;
        }
        case 'together.rooms': {
          const result = await invokeTogetherRpc(
            'together.rooms.public',
            withRequestId({}, requestId),
          );
          const error = togetherErrorOf(result);
          if (error) {
            emitTogetherError(error, requestId);
            return;
          }
          const rooms = Array.isArray(result)
            ? result
            : (Array.isArray(result?.rooms) ? result.rooms : []);
          emitTogetherFrame('together.publicRooms', { rooms, ...requestIdFields(requestId) });
          return;
        }
        default:
          log?.warn?.(`remote: unknown together command ${type}`);
          emitTogetherError({ error: 'invalid-arguments', message: `Unknown together command: ${type}` }, requestId);
          return;
      }
    };
    void run().catch((error) => {
      log?.warn?.(`remote: together command ${type} failed`, error);
      emitTogetherError(togetherErrorDetails(error), requestId);
    });
  };

  /** 收到 main 下发的控制命令 → 调 playback。 */
  const handleCommand = (payload) => {
    if (!running || disposed || !payload || typeof payload !== 'object') return;
    const type = String(payload.type ?? '');
    // together.* 走主进程的 together RPC，不依赖宿主 playback（搜索等命令在无播放时也能用）。
    if (type.startsWith('together.')) {
      handleTogetherCommand(type, payload);
      return;
    }
    const playback = folium.playback;
    if (!playback) return;
    try {
      switch (type) {
        case 'toggle': playback.toggle?.(); break;
        case 'play': playback.play?.(); break;
        case 'pause': playback.pause?.(); break;
        case 'next': playback.next?.(); break;
        case 'previous': playback.previous?.(); break;
        case 'seek':
          if (Number.isFinite(Number(payload.seconds))) playback.seek?.(Number(payload.seconds));
          break;
        case 'setVolume':
          if (Number.isFinite(Number(payload.volume))) playback.setVolume?.(Math.max(0, Math.min(1, Number(payload.volume))));
          break;
        case 'queue':
          // 手机打开「播放列表」：只要队列，不需要顺带推状态。
          pushQueue();
          return;
        case 'queuePage':
          // 播放列表翻页：手机滑到已加载的末尾时再要 500 首（模组 1.8.2+）。
          pushQueuePage(payload);
          return;
        case 'shuffle':
          // 随机打乱队列（宿主保证当前这首仍在第一位）。打乱完推一份新队列，
          // 手机上的播放列表页立刻看到新顺序。
          if (typeof playback.shuffleQueue === 'function') {
            Promise.resolve(playback.shuffleQueue())
              .then(() => { pushQueue(); })
              .catch((error) => log?.warn?.('remote: shuffleQueue failed', error));
          }
          return;
        case 'like':
          // 喜欢 / 取消喜欢当前这首（宿主 toggleLike，与它自己播放页的红心一致）。
          if (typeof playback.toggleLike === 'function') playback.toggleLike();
          break;
        case 'removeQueue': {
          // 从队列里删掉若干首：读一份当前队列 → 过滤掉要删的位置 → 原子替换。
          // 带上手机看到的那份 version，队列刚被别处改过时宿主会整体拒绝（不会删错行）。
          const indexes = Array.isArray(payload.indexes)
            ? payload.indexes.map(Number).filter((value) => Number.isInteger(value))
            : [];
          if (!indexes.length) return;
          if (typeof playback.getQueue !== 'function' || typeof playback.replaceQueue !== 'function') {
            log?.warn?.('remote: removeQueue needs getQueue/replaceQueue (playback.queue permission)');
            return;
          }
          let page = null;
          try {
            page = playback.getQueue({ offset: 0, limit: QUEUE_LIMIT });
          } catch (error) {
            log?.warn?.('remote: could not read the queue for removal', error);
            return;
          }
          if (!page || (page.kind && page.kind !== 'queue')) return; // FM / 外部播放不接管
          const drop = new Set(indexes);
          const kept = (Array.isArray(page.items) ? page.items : [])
            .filter((item) => !drop.has(Number(item?.index)))
            .map((item) => item.song)
            .filter(Boolean);
          const expectedVersion = String(payload.version || page.version || '');
          Promise.resolve(playback.replaceQueue(kept, { expectedVersion }))
            .then(() => { pushQueue(); })
            .catch((error) => {
              // 版本不符等拒绝：推一份新队列让手机回到真值，删错了也比删错行强。
              log?.warn?.('remote: replaceQueue refused', error);
              pushQueue();
            });
          return;
        }
        case 'moveQueue': {
          // 拖动排序：把队列里的某一首移到另一个位置。读一份当前队列 → 重排 → 原子替换，
          // 与 removeQueue 同一条受控路径（宿主保证正在播的那首不受影响、版本不符整体拒绝）。
          // from/to 都是手机看到的那份队列里的绝对 index；version 用于 detect 并发改动。
          const from = Number(payload.from);
          const to = Number(payload.to);
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from === to) return;
          if (typeof playback.getQueue !== 'function' || typeof playback.replaceQueue !== 'function') {
            log?.warn?.('remote: moveQueue needs getQueue/replaceQueue (playback.queue permission)');
            return;
          }
          let page = null;
          try {
            page = playback.getQueue({ offset: 0, limit: QUEUE_LIMIT });
          } catch (error) {
            log?.warn?.('remote: could not read the queue for moving', error);
            return;
          }
          if (!page || (page.kind && page.kind !== 'queue')) return; // FM / 外部播放不接管
          const items = Array.isArray(page.items) ? page.items : [];
          const fromPos = items.findIndex((item) => Number(item?.index) === from);
          const toPos = items.findIndex((item) => Number(item?.index) === to);
          if (fromPos < 0 || toPos < 0 || fromPos >= items.length || toPos >= items.length) return;
          const songs = items.map((item) => item.song).filter(Boolean);
          const [moved] = songs.splice(fromPos, 1);
          songs.splice(toPos, 0, moved);
          const expectedVersion = String(payload.version || page.version || '');
          Promise.resolve(playback.replaceQueue(songs, { expectedVersion }))
            .then(() => { pushQueue(); })
            .catch((error) => {
              // 版本不符等拒绝：推一份新队列让手机回到真值。
              log?.warn?.('remote: moveQueue replaceQueue refused', error);
              pushQueue();
            });
          return;
        }
        case 'searchOnline': {
          // 在线搜索（宿主 Omni 源，Folium 1.7+）：结果回 kind:"omni" 一帧，
          // 原始 song DTO 留在 omniCache 里，手机点「播放 / 加入队列」时按 searchId+index 取回。
          const query = String(payload.query ?? '').trim();
          const searchId = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
          const providers = (() => {
            try {
              return (folium.omni?.listProviders?.() ?? [])
                .filter((provider) => provider?.supports?.search !== false)
                .map((provider) => ({
                  id: String(provider.providerId ?? ''),
                  label: String(provider.displayName ?? provider.shortName ?? provider.providerId ?? ''),
                  selected: provider.selected === true,
                }));
            } catch { return []; }
          })();
          if (!query || typeof folium.omni?.searchSongs !== 'function') {
            void call('remote.omni', { searchId: '', query, providers, results: [], error: 'omni-unavailable' });
            return;
          }
          Promise.resolve(folium.omni.searchSongs(query, {
            providerId: typeof payload.providerId === 'string' && payload.providerId ? payload.providerId : undefined,
            limit: 30,
          })).then((pageData) => {
            const songs = Array.isArray(pageData?.items) ? pageData.items : [];
            omniCache.set(searchId, songs);
            while (omniCache.size > OMNI_CACHE_LIMIT) omniCache.delete(omniCache.keys().next().value);
            void call('remote.omni', {
              searchId,
              query,
              providers,
              results: songs.map((item, index) => ({
                i: index,
                t: String(item?.title ?? ''),
                a: String(item?.artist ?? ''),
                r: String(item?.album ?? ''),
                c: readCoverUrl(item) || '',
              })),
              hasMore: pageData?.hasMore === true,
              error: '',
            });
          }).catch((error) => {
            log?.warn?.('remote: omni search failed', error);
            void call('remote.omni', {
              searchId: '', query, providers, results: [],
              error: String(error?.code || error?.message || 'search-failed'),
            });
          });
          return;
        }
        case 'playSearch': {
          // 播放 / 加队列搜索结果里的一首：DTO 从 omniCache 取（ref 只有宿主自己发的才认）。
          const songs = omniCache.get(String(payload.searchId ?? ''));
          const index = Number(payload.index);
          const song = Array.isArray(songs) && Number.isInteger(index) ? songs[index] : null;
          if (!song || typeof playback.playSong !== 'function') return;
          if (payload.enqueue === true) {
            try { playback.enqueue?.(song); } catch (error) { log?.warn?.('remote: enqueue failed', error); }
            return;
          }
          Promise.resolve(playback.playSong(song))
            .then(() => { pushState(); pushQueue(); })
            .catch((error) => log?.warn?.('remote: playSong failed', error));
          return;
        }
        case 'lyricStyles':
          pushLyricStyles();
          return;
        case 'setLyricStyle': {
          // 手机选了电脑端歌词样式（宿主可视化模式）。切完推一份新的列表（current 变了）。
          const id = String(payload.id ?? '');
          if (!id || typeof folium.visualizer?.setMode !== 'function') return;
          Promise.resolve(folium.visualizer.setMode(id))
            .then(() => { pushLyricStyles(); })
            .catch((error) => {
              log?.warn?.('remote: setMode refused', error);
              pushLyricStyles();
            });
          return;
        }
        case 'window':
          // 宿主没有公开的窗口接口，穿透 / 置顶做不了：回一条 available:false 让手机端隐藏按钮。
          pushWindow();
          return;
        case 'playItem': {
          // 点列表里的一行。带上 ref 时宿主会先核对那个位置还是不是这首歌（队列可能刚变过）。
          const index = Number(payload.index);
          if (!Number.isFinite(index) || typeof playback.playQueueItem !== 'function') {
            log?.warn?.(`remote: cannot play queue item ${payload.index}`);
            return;
          }
          const ref = typeof payload.ref === 'string' && payload.ref ? payload.ref : undefined;
          Promise.resolve(playback.playQueueItem(index, ref))
            .then(() => { pushState(); pushQueue(); })
            .catch((error) => log?.warn?.('remote: playQueueItem failed', error));
          return;
        }
        default:
          log?.warn?.(`remote: unknown command ${type}`);
          return;
      }
      // 控制后立刻回推一份状态，让手机尽快看到结果（不必等下一次 tick）。
      pushState();
    } catch (error) {
      log?.warn?.(`remote: command ${type} failed`, error);
    }
  };

  /** 把当前 SMTC 配置推给 main，手机进设置页就能直接看到电脑端的真值。 */
  const pushConfig = () => {
    if (!running || disposed || !settings) return;
    invalidateConfig();
    let current = null;
    try {
      current = readConfig(settings.get() ?? {});
    } catch (error) {
      log?.warn?.('remote: could not read the mod settings', error);
      return;
    }
    void call('remote.config', { layout: current.layout, options: current.options });
    // 编排一改，手机上的三行立刻就变——不用等下一个 1Hz 的进度包。
    pushState();
  };

  /**
   * 手机改了 SMTC 配置：这里只往宿主设置里写一个补丁，校验与落盘都由宿主负责。
   * 写成功会触发 settings.onChange → 再 pushConfig 一次，把归一化后的真值广播回所有手机。
   */
  const handleApplySettings = (payload) => {
    if (!running || disposed || !settings || !payload || typeof payload !== 'object') return;
    try {
      invalidateConfig();
      const current = readConfig(settings.get() ?? {});
      const next = {
        layout: payload.layout && typeof payload.layout === 'object'
          ? normalizeLayout(payload.layout)
          : current.layout,
        options: normalizeOptions(payload.options ?? {}, current.options),
      };
      settings.set(toParamPatch(next));
      // 宿主的 onChange 不一定同步触发，这里再推一次兜底（重复推同值是无害的）。
      pushConfig();
    } catch (error) {
      log?.warn?.('remote: could not apply settings from the phone', error);
    }
  };

  const start = () => {
    if (running || disposed) return;
    // 老宿主（1.7 之前）没有 rpc.on，控制命令用不了，但状态推送仍可用。
    if (!folium?.rpc?.call) return;
    running = true;

    if (typeof folium.rpc.on === 'function') {
      try {
        commandOff = folium.rpc.on('remote.command', handleCommand);
        // 手机在设置页改 SMTC 配置时 main 会下发这个；老宿主没有 rpc.on 就没有这项能力。
        applyOff = folium.rpc.on('remote.applySettings', handleApplySettings);
      } catch (error) {
        log?.warn?.('remote: rpc.on unavailable, commands will not work', error);
      }
    }

    // 面板上改了配置也要同步给手机（编排、歌词延迟都算）。
    try {
      settingsOff = settings?.onChange?.(() => pushConfig()) ?? null;
    } catch (error) {
      log?.warn?.('remote: could not watch the mod settings', error);
    }

    try {
      // 注意别写成 unsubs.push(...).filter(Boolean)：push 返回的是新长度（number），
      // 后面 .filter 一定抛 TypeError，于是每次 start 都白记一条「订阅失败」，看着像功能没起来。
      const offs = [
        // 换歌只推状态：此时 getLines() 可能还是上一首，等 lyrics.loaded 再推词。
        // 换歌时队列本身没变（version 不动），但「当前是哪一首」变了：顺手刷新一下高亮行。
        folium.events?.on?.('playback.songChanged', () => { pushState(); pushQueue(); }),
        folium.events?.on?.('playback.stateChanged', () => pushState()),
        folium.events?.on?.('playback.seeked', () => pushState()),
        folium.events?.on?.('lyrics.loaded', (event) => pushLyrics(event?.lines)),
        // 队列变了（加歌、删歌、随机播放重排、自动接下一首）就顺手给手机一份新的。
        folium.events?.on?.('playback.queueChanged', () => pushQueue()),
        // 喜欢状态变了（红心、或新歌带出了默认状态）就推一份新状态。
        folium.events?.on?.('playback.likeChanged', () => pushState()),
        // 电脑端歌词样式被别处（宿主播放面板/命令面板）切换时，同步给手机。
        folium.events?.on?.('visualizer.modeChanged', () => pushLyricStyles()),
      ].filter(Boolean);
      unsubs.push(...offs);
    } catch (error) {
      log?.warn?.('remote: could not subscribe to events', error);
    }

    pushState();
    pushLyrics();
    pushConfig();
    // 队列先给一份：手机中途才连上、或者模组重载后手机已经停在播放列表页时，也不至于空着。
    pushQueue();
    // 窗口开关也先回一帧 available:false：手机一进播放页就知道这两个按钮不该显示。
    pushWindow();
    pushTheme();
    // 歌词样式列表也先给一份：手机打开「样式」选择时不用再等一次往返。
    pushLyricStyles();
    ticker = setInterval(() => { pushPosition(); pushTheme(); }, POSITION_TICK_MS);
  };

  const stop = () => {
    running = false;
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
    unsubs.splice(0).forEach((off) => {
      try { off?.(); } catch { /* noop */ }
    });
    if (commandOff) {
      try { commandOff(); } catch { /* noop */ }
      commandOff = null;
    }
    if (applyOff) {
      try { applyOff(); } catch { /* noop */ }
      applyOff = null;
    }
    if (settingsOff) {
      try { settingsOff(); } catch { /* noop */ }
      settingsOff = null;
    }
  };

  const dispose = () => {
    stop();
    disposed = true;
  };

  return { start, stop, dispose, pushConfig, pushTheme, get running() { return running; } };
};

export default createRemoteBridge;

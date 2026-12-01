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
const LYRIC_CHUNK_LINES = 120; // 每片约多少行（按每行 ~40 字节估，远低于 64KB）
const RPC_CHUNK_LIMIT = 48 * 1024;
const QUEUE_LIMIT = 500; // 宿主单次最多返回 500 条；更长的队列手机上只显示前 500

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

export const createRemoteBridge = ({ folium, settings = null, getContext = null, log = null }) => {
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
  /** 电脑端主窗口的两个开关（手机上的「穿透 / 置顶」）。最近一次读到的真值。 */
  let lastWindow = { available: false, clickThrough: false, alwaysOnTop: false };
  let windowOff = null;
  let positionTicks = 0;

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
    try {
      const details = song && folium.omni?.describeSong?.(song);
      return details?.coverUrl ?? null;
    } catch { return null; }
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
   * 宿主（Folia）自己的窗口桥：`window.electron` 是 preload 用 contextBridge 暴露的那一份。
   *
   * 穿透与置顶必须走宿主的桥，不能自己去 require('electron') 调 BrowserWindow：这两个开关
   * 由宿主维护状态——托盘菜单里的勾选、鼠标穿透时的边缘解锁热区、壁纸模式下拒绝穿透、
   * Wayland 下置顶不可用。绕过它直接改真实窗口，宿主那边仍显示「没穿透」，解锁热区监视器
   * 也不会启动，用户就再也点不回自己的窗口了（只能重启 Folia）。
   */
  const hostWindow = () => {
    try {
      const bridge = typeof window !== 'undefined' ? window?.electron : null;
      return bridge && typeof bridge.setMainWindowClickThroughEnabled === 'function' ? bridge : null;
    } catch {
      return null;
    }
  };

  const pushWindow = () => {
    if (!running || disposed) return;
    void call('remote.window', lastWindow);
  };

  /**
   * 读一次真实状态，变了就推给手机。
   *
   * 宿主的托盘菜单同样能改这两个开关，所以光在命令里回推不够：手机上会显示成没点中。
   */
  const readWindow = async () => {
    const bridge = hostWindow();
    if (!bridge) {
      // 老宿主 / 浏览器宿主没有这个桥：明确回「不可用」，手机端据此把按钮藏起来，
      // 而不是给了按钮点下去没反应。
      const wasAvailable = lastWindow.available;
      lastWindow = { available: false, clickThrough: false, alwaysOnTop: false };
      if (wasAvailable) pushWindow();
      return lastWindow;
    }
    let clickThrough = lastWindow.clickThrough;
    let alwaysOnTop = lastWindow.alwaysOnTop;
    try {
      clickThrough = Boolean(await bridge.getMainWindowClickThroughEnabled?.());
      if (typeof bridge.getMainWindowAlwaysOnTop === 'function') {
        alwaysOnTop = Boolean(await bridge.getMainWindowAlwaysOnTop());
      }
    } catch (error) {
      log?.warn?.('remote: could not read the desktop window switches', error);
      return lastWindow;
    }
    const changed = lastWindow.available !== true
      || lastWindow.clickThrough !== clickThrough
      || lastWindow.alwaysOnTop !== alwaysOnTop;
    lastWindow = { available: true, clickThrough, alwaysOnTop };
    if (changed) pushWindow();
    return lastWindow;
  };

  /** 手机点了「穿透 / 置顶」：交给宿主执行，然后按它回的真值广播回去。 */
  const applyWindow = async (payload) => {
    const bridge = hostWindow();
    if (!bridge) {
      lastWindow = { available: false, clickThrough: false, alwaysOnTop: false };
      pushWindow();
      return;
    }
    try {
      if (typeof payload.clickThrough === 'boolean') {
        // 宿主可能拒绝（壁纸模式、macOS 壁纸会话）：返回值是它实际的状态，不是请求值。
        const actual = await bridge.setMainWindowClickThroughEnabled(payload.clickThrough);
        lastWindow = { ...lastWindow, available: true, clickThrough: Boolean(actual) };
      }
      if (typeof payload.alwaysOnTop === 'boolean' && typeof bridge.setMainWindowAlwaysOnTop === 'function') {
        const actual = await bridge.setMainWindowAlwaysOnTop(payload.alwaysOnTop);
        lastWindow = { ...lastWindow, available: true, alwaysOnTop: Boolean(actual) };
      }
    } catch (error) {
      log?.warn?.('remote: could not change the desktop window switches', error);
    }
    // 读回来再广播：Wayland 下置顶会被静默忽略，只有读回的值才是真的。
    await readWindow();
    pushWindow();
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
    // 宿主的托盘菜单也能改穿透 / 置顶，手机上的按钮得跟得上：每几秒读一次真值。
    // 不放在每秒的包里，是因为两个开关的变化频率远低于播放进度，没必要每秒两次 IPC。
    positionTicks += 1;
    if (positionTicks % 3 === 0) void readWindow();
  };

  /** 换歌/歌词就绪时推歌词；按帧分片，每片独立 rpc.call 以避开 64KB 上限。 */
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
    for (let i = 0; i < lines.length; i += LYRIC_CHUNK_LINES) {
      chunks.push(lines.slice(i, i + LYRIC_CHUNK_LINES));
    }
    if (!chunks.length) chunks.push([]);
    const chunkCount = chunks.length;
    chunks.forEach((chunk, index) => {
      let payload = { songId, chunkIndex: index, chunkCount, lines: chunk };
      // 兜底：极端长行时再退化成单行一片。
      if (JSON.stringify(payload).length > RPC_CHUNK_LIMIT) {
        payload = { songId, chunkIndex: index, chunkCount, lines: chunk.slice(0, 1) };
      }
      void call('remote.lyrics', payload);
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
    void call('remote.queue', {
      items,
      length: Number(page.length) || items.length,
      currentIndex: Number.isFinite(page.currentIndex) ? page.currentIndex : -1,
      queueKind: page.kind ?? 'queue',
      version: page.version ?? '',
      at: Date.now(),
    });
  };

  /** 收到 main 下发的控制命令 → 调 playback。 */
  const handleCommand = (payload) => {
    if (!running || disposed || !payload || typeof payload !== 'object') return;
    const playback = folium.playback;
    if (!playback) return;
    const type = String(payload.type ?? '');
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
        case 'window':
          // 电脑端主窗口的「穿透 / 置顶」。异步执行（宿主的桥都是 invoke），
          // 完成后由 applyWindow 自己广播真值，这里不能走下面那句同步的 pushState。
          void applyWindow(payload);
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

    // 宿主的穿透开关有变化（别人点了托盘、或用户从边缘热区退出）就立刻告诉手机。
    try {
      windowOff = hostWindow()?.onMainWindowClickThroughChanged?.(() => { void readWindow(); }) ?? null;
    } catch (error) {
      log?.warn?.('remote: could not watch the desktop window switches', error);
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
    // 窗口开关也先读一次：手机一进播放页就该看到「穿透」按钮是不是亮着的。
    void readWindow().then(() => pushWindow());
    ticker = setInterval(pushPosition, POSITION_TICK_MS);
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
    if (windowOff) {
      try { windowOff(); } catch { /* noop */ }
      windowOff = null;
    }
  };

  const dispose = () => {
    stop();
    disposed = true;
  };

  return { start, stop, dispose, pushConfig, get running() { return running; } };
};

export default createRemoteBridge;

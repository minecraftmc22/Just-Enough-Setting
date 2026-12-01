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

// 与同目录其他模块一样带上入口的版本串，避免改完代码重载时命中旧模块。
const VERSION = new URL(import.meta.url).search;
const { alignWordsToLine, composeTarget } = await import(`./compose.mjs${VERSION}`);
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
      unsubs.push(
        // 换歌只推状态：此时 getLines() 可能还是上一首，等 lyrics.loaded 再推词。
        folium.events?.on?.('playback.songChanged', () => pushState()),
        folium.events?.on?.('playback.stateChanged', () => pushState()),
        folium.events?.on?.('playback.seeked', () => pushState()),
        folium.events?.on?.('lyrics.loaded', (event) => pushLyrics(event?.lines)),
      ).filter(Boolean);
    } catch (error) {
      log?.warn?.('remote: could not subscribe to events', error);
    }

    pushState();
    pushLyrics();
    pushConfig();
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
  };

  const dispose = () => {
    stop();
    disposed = true;
  };

  return { start, stop, dispose, pushConfig, get running() { return running; } };
};

export default createRemoteBridge;

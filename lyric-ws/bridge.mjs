// mods/Just-Enough-Setting/lyric-ws/bridge.mjs
// 渲染侧的歌词采集桥：服务运行期间把当前歌曲 / 歌词整理成逐行与逐词消息，经 rpc 推给主进程。
//
// 只在主进程的歌词 WS 服务运行时 start；服务关闭或模组停用时 stop，并关闭为逐词推送而打开的
// 词精度排期。主进程重启端口时也会收到 active=false / active=true，桥会重新推一次当前快照。

const VERSION = new URL(import.meta.url).search;
const { buildLyricPayload } = await import(`./protocol.mjs${VERSION}`);

export const createLyricWsBridge = ({ folium, controller, log = null }) => {
  const coverCache = new Map();
  const COVER_CACHE_LIMIT = 120;
  const readCoverUrl = (song) => {
    if (!song || typeof song !== 'object') return '';
    if (typeof song.coverUrl === 'string' && song.coverUrl) return song.coverUrl;
    if (typeof song.cover === 'string' && song.cover) return song.cover;
    if (typeof folium?.omni?.describeSong !== 'function') return '';
    const key = String(song.ref || `${song.source || ''}:${song.id || ''}:${song.title || ''}`);
    if (coverCache.has(key)) return coverCache.get(key) || '';
    let url = '';
    try {
      const details = folium.omni.describeSong(song);
      if (details && typeof details.coverUrl === 'string') url = details.coverUrl;
    } catch { /* 宿主查询封面失败时忽略,不影响歌词推送 */ }
    coverCache.set(key, url);
    if (coverCache.size > COVER_CACHE_LIMIT) coverCache.delete(coverCache.keys().next().value);
    return url;
  };
  let running = false;
  let disposed = false;
  let unsubscribe = null;
  let pushing = false;
  let queued = false;
  /** 本桥自己的词精度消费者身份：与面板预览互不覆盖。 */
  const precisionConsumer = {};

  const call = async (payloads) => {
    try {
      return await folium?.rpc?.call?.('lyricWs.payloads', payloads);
    } catch (error) {
      log?.warn?.('[lyric-ws] could not push the lyric snapshot', error);
      return null;
    }
  };

  const readPayloads = () => {
    let snapshot = controller.getSnapshot();
    // controller 的 position / duration 只在播放事件和进度片段 ticker 里刷新；默认布局下
    // 它们会停在旧值。歌词推送每次只带一行，直接读一次当前播放状态成本很低。
    try {
      const playback = folium?.playback?.getState?.() ?? null;
      if (playback && typeof playback === 'object') {
        snapshot = {
          ...snapshot,
          playbackState: playback.state ?? snapshot.playbackState,
          position: Number.isFinite(playback.position) ? playback.position : snapshot.position,
          duration: Number.isFinite(playback.duration) ? playback.duration : snapshot.duration,
        };
      }
    } catch (error) {
      log?.warn?.('[lyric-ws] playback state unavailable', error);
    }
    const coverUrl = readCoverUrl(snapshot.song);
    if (coverUrl && snapshot.song && typeof snapshot.song === 'object') {
      snapshot = { ...snapshot, song: { ...snapshot.song, coverUrl } };
    }
    return {
      line: buildLyricPayload(snapshot, 'line'),
      word: buildLyricPayload(snapshot, 'word'),
    };
  };

  const flush = async () => {
    if (pushing) return;
    pushing = true;
    try {
      while (running && !disposed && queued) {
        queued = false;
        let payloads = null;
        try {
          payloads = readPayloads();
        } catch (error) {
          log?.warn?.('[lyric-ws] could not read the lyric snapshot', error);
          break;
        }
        await call(payloads);
      }
    } finally {
      pushing = false;
    }
  };

  const push = () => {
    if (!running || disposed) return;
    queued = true;
    void flush();
  };

  const start = () => {
    if (disposed || running) return;
    running = true;
    try {
      controller.setWordPrecisionConsumer?.(precisionConsumer, true);
    } catch (error) {
      log?.warn?.('[lyric-ws] could not enable word precision', error);
    }
    unsubscribe = controller.subscribe(() => push());
    push();
  };

  const stop = () => {
    if (!running) return;
    running = false;
    queued = false;
    try {
      unsubscribe?.();
    } catch { /* noop */ }
    unsubscribe = null;
    try {
      controller.setWordPrecisionConsumer?.(precisionConsumer, false);
    } catch (error) {
      log?.warn?.('[lyric-ws] could not restore word precision', error);
    }
  };

  return {
    start,
    stop,
    push,
    dispose() {
      stop();
      disposed = true;
    },
    get running() {
      return running;
    },
  };
};

export default createLyricWsBridge;

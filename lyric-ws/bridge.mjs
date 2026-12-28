// mods/Just-Enough-Setting/lyric-ws/bridge.mjs
// 渲染侧的歌词采集桥：服务运行期间把当前歌曲 / 歌词整理成逐行与逐词消息，经 rpc 推给主进程。
//
// 只在主进程的歌词 WS 服务运行时 start；服务关闭或模组停用时 stop，并关闭为逐词推送而打开的
// 词精度排期。主进程重启端口时也会收到 active=false / active=true，桥会重新推一次当前快照。

const VERSION = new URL(import.meta.url).search;
const { buildLyricPayload } = await import(`./protocol.mjs${VERSION}`);

export const createLyricWsBridge = ({ folium, controller, log = null }) => {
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

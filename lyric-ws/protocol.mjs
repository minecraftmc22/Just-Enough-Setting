// mods/Just-Enough-Setting/lyric-ws/protocol.mjs
// 歌词 WebSocket 的消息协议：把 controller 的当前快照整理成「逐行 / 逐词」两种消息。
//
// 发送与面板预览共用这里，保证 WebSocket 客户端收到的结构和界面里看到的预览是同一份。
// 主进程只负责网络传输与广播，不重复解析歌词。

// 同级导入带上入口的 ?v=<内容摘要>：避免改完代码重载时命中旧模块。详见 client.mjs 顶部说明。
const VERSION = new URL(import.meta.url).search;

const { alignWordsToLine, lineTranslation } = await import(`../lib/compose.mjs${VERSION}`);

export const LYRIC_WS_MODES = Object.freeze(['line', 'word']);

const finite = (value, fallback = 0) => {
  const next = Number(value);
  return Number.isFinite(next) ? next : fallback;
};

/** 把当前歌词行整理成协议里的 DTO：补回词间空格，带翻译与逐词时间。 */
const lineSnapshot = (line, index) => {
  if (!line || typeof line !== 'object') return null;
  const text = String(line.fullText ?? '');
  const rawWords = Array.isArray(line.words)
    ? line.words.filter((word) => word && typeof word.text === 'string')
    : [];
  const aligned = alignWordsToLine(rawWords.map((word) => ({ text: word.text })), text);
  return {
    index: Number.isInteger(index) ? index : -1,
    text,
    translation: lineTranslation(line),
    startTime: finite(line.startTime),
    endTime: finite(line.endTime),
    words: rawWords.map((word, wordIndex) => ({
      text: aligned[wordIndex] ?? word.text,
      startTime: finite(word.startTime),
      endTime: finite(word.endTime),
    })),
  };
};

/**
 * controller.getSnapshot() → 协议快照。
 *
 * 行间空隙里 controller 仍保留刚唱完的一行（避免闪烁），但 lineIndex 会是 -1；
 * 这里从 lines 里找回它的真实序号。
 */
export const buildLyricSnapshot = (snapshot) => {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const lines = Array.isArray(source.lines) ? source.lines : [];
  let lineIndex = Number.isInteger(source.lineIndex) ? source.lineIndex : -1;
  if (lineIndex < 0 && source.line) lineIndex = lines.indexOf(source.line);

  const song = source.song && typeof source.song === 'object'
    ? {
      id: String(source.song.id ?? ''),
      title: String(source.song.title ?? ''),
      artist: String(source.song.artist ?? ''),
      album: String(source.song.album ?? ''),
      coverUrl: String(source.song.coverUrl ?? source.song.cover ?? ''),
    }
    : null;
  const line = lineSnapshot(source.line, lineIndex);
  const neighbor = (offset) => {
    if (!Number.isInteger(lineIndex) || lineIndex < 0) return null;
    const target = lineIndex + offset;
    if (target < 0 || target >= lines.length) return null;
    return lineSnapshot(lines[target], target);
  };

  return {
    song,
    state: String(source.playbackState ?? 'stopped'),
    position: finite(source.position),
    duration: finite(source.duration),
    lineCount: Math.max(0, Math.trunc(finite(source.lineCount))),
    revealedWords: Math.max(0, Math.trunc(finite(source.revealedWords))),
    line,
    previousLine: neighbor(-1),
    nextLine: neighbor(1),
  };
};

const linePayload = (line) => (line
  ? {
    index: line.index,
    text: line.text,
    translation: line.translation,
    startTime: line.startTime,
    endTime: line.endTime,
  }
  : null);

/**
 * 生成一条 WS 消息。
 *
 * - `line`：逐行，只带当前行的文字 / 翻译 / 起止时间。
 * - `word`：逐词，在逐行字段之外多带 `word`（当前唱到的词）、`words`（整行分词与时间）
 *   和 `revealedWords` / `wordCount`。
 */
export const buildLyricPayload = (snapshot, mode) => {
  const current = buildLyricSnapshot(snapshot);
  const payload = {
    type: 'lyric',
    mode,
    song: current.song,
    state: current.state,
    position: current.position,
    duration: current.duration,
    lineCount: current.lineCount,
    line: linePayload(current.line),
    previousLine: linePayload(current.previousLine),
    nextLine: linePayload(current.nextLine),
  };
  if (mode !== 'word') return payload;

  const words = current.line?.words ?? [];
  const revealedWords = Math.min(Math.max(current.revealedWords, 0), words.length);
  const currentWord = revealedWords > 0 ? words[revealedWords - 1] : null;
  return {
    ...payload,
    revealedWords,
    wordCount: words.length,
    word: currentWord
      ? {
        index: revealedWords - 1,
        text: currentWord.text,
        startTime: currentWord.startTime,
        endTime: currentWord.endTime,
      }
      : null,
    words: words.map((word, index) => ({
      index,
      text: word.text,
      startTime: word.startTime,
      endTime: word.endTime,
      revealed: index < revealedWords,
    })),
  };
};

export default buildLyricPayload;

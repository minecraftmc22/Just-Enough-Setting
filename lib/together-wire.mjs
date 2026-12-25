// mods/Just-Enough-Setting/lib/together-wire.mjs
// 一起听（Listen Together）共用的纯数据转换：歌词序列化/分片、队列分片、规范曲目（Canonical song）与歌曲键。

// 同级导入带上入口的 ?v=<内容摘要>：渲染进程的 ES 模块表按完整 URL 缓存，相对导入解析出来的 URL
// 会丢掉查询串，改完代码重载模组时会命中旧模块。详见 client.mjs 顶部说明。
const VERSION = new URL(import.meta.url).search;
const { alignWordsToLine, lineTranslation } = await import(`./compose.mjs${VERSION}`);

// 这里只放纯函数：渲染桥、匹配器和检查脚本共用同一套序列化与规范曲目规则，不依赖任何宿主状态。

export const LIMITS = Object.freeze({
  LYRICS_CHUNK_BYTES: 49152,
  LYRICS_MAX_LINES: 2000,
  LYRICS_MAX_CHUNKS: 20,
  QUEUE_MAX: 200,
});

const MAX_SOURCE = 64;
const MAX_ID = 128;
const MAX_TEXT = 200;
const MAX_COVER_URL = 2048;
const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i;

const numberOrZero = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};

/** UTF-8 字节数：服务端按 UTF-8 字节校验 48KB，不能拿 JS 字符串的 length 当字节数（中文会超限）。 */
const utf8ByteLength = (text) => {
  if (typeof TextEncoder === 'function') {
    try { return new TextEncoder().encode(text).length; } catch { /* 走下面的兜底 */ }
  }
  let bytes = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
};

/**
 * 把宿主歌词行序列化成协议里的 wire DTO。
 *
 * 除了时间戳，还带上整行文本 `fullText`：西文歌词的词通常不带空格（空格只在 fullText 里），
 * 先用 alignWordsToLine 把词间空隙补回词尾，保证 `words.map(w => w.text).join('') === fullText`。
 */
export const serializeLyrics = (lines) => {
  if (!Array.isArray(lines)) return [];
  return lines.map((rawLine) => {
    const line = rawLine && typeof rawLine === 'object' ? rawLine : {};
    const fullText = String(line.fullText ?? line.text ?? '');
    const rawWords = Array.isArray(line.words)
      ? line.words.filter((word) => word && typeof word === 'object')
      : [];
    const aligned = alignWordsToLine(
      rawWords.map((word) => ({ text: String(word.text ?? '') })),
      fullText,
    );
    return {
      startTime: numberOrZero(line.startTime),
      endTime: numberOrZero(line.endTime),
      fullText,
      translation: lineTranslation(line),
      words: rawWords.map((word, index) => ({
        text: aligned[index] ?? String(word.text ?? ''),
        startTime: numberOrZero(word.startTime),
        endTime: numberOrZero(word.endTime),
      })),
    };
  });
};

/**
 * 按序列化后的 JSON 字节数把歌词行切成多片，每片不超过 limitBytes（默认 48KB）。
 *
 * 单行本身就超限时仍单独成片（协议没有「把一行切开」的表示，宁可这一片大些也不丢行）；
 * 空输入返回 `[[]]`，让调用方始终能拿到至少一个 chunk（chunkCount >= 1）。
 */
export const chunkLines = (lines, limitBytes = LIMITS.LYRICS_CHUNK_BYTES) => {
  const list = Array.isArray(lines) ? lines : [];
  const limit = Number.isFinite(Number(limitBytes)) && Number(limitBytes) > 0
    ? Number(limitBytes)
    : LIMITS.LYRICS_CHUNK_BYTES;
  const chunks = [];
  let current = [];
  let bytes = 2; // 数组自身的 '[' 和 ']'
  for (const line of list) {
    let serialized;
    try { serialized = JSON.stringify(line ?? null) ?? 'null'; } catch { serialized = 'null'; }
    const lineBytes = utf8ByteLength(serialized) + (current.length ? 1 : 0); // 元素之间的逗号
    if (current.length > 0 && bytes + lineBytes > limit) {
      chunks.push(current);
      current = [];
      bytes = 2;
    }
    current.push(line);
    bytes += lineBytes;
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length === 0) chunks.push([]);
  return chunks;
};

/** 当前唱到第几行（最后一个 startTime <= position 的下标），没有时返回 -1。 */
export const pickLyricLine = (lines, position) => {
  const list = Array.isArray(lines) ? lines : [];
  if (list.length === 0) return -1;
  const time = Number(position);
  if (!Number.isFinite(time)) return -1;
  let low = 0;
  let high = list.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const start = Number(list[middle]?.startTime);
    if (Number.isFinite(start) && start <= time) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
};

/** 歌曲的规范键：`${source}:${id}`；缺任一项返回空串。 */
export const songKey = (song) => {
  if (!song || typeof song !== 'object') return '';
  const source = typeof song.source === 'string' ? song.source.trim() : '';
  const id = song.id === null || song.id === undefined ? '' : String(song.id).trim();
  return source && id ? `${source}:${id}` : '';
};

const cleanText = (value) => String(value ?? '').slice(0, MAX_TEXT);

const cleanCoverUrl = (value) => {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_COVER_URL) return null;
  return HTTP_URL_PATTERN.test(value) ? value : null;
};

const finiteNonNegative = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};

/**
 * 校验并清洗一个已经是规范曲目形状的对象（例如房间队列/锚点里服务端发来的 song）。
 * 只保留协议字段，绝不带 ref / extra；source/id 不合法时返回 null。
 */
export const sanitizeCanonicalSong = (song) => {
  if (!song || typeof song !== 'object' || Array.isArray(song)) return null;
  const source = typeof song.source === 'string' ? song.source.trim() : '';
  const id = song.id === null || song.id === undefined ? '' : String(song.id).trim();
  if (!source || source.length > MAX_SOURCE || !id || id.length > MAX_ID) return null;
  return {
    source,
    id,
    title: cleanText(song.title),
    artist: cleanText(song.artist),
    album: cleanText(song.album),
    durationMs: finiteNonNegative(song.durationMs),
    coverUrl: cleanCoverUrl(song.coverUrl),
  };
};

/**
 * 把渲染进程里的 FoliumSong 转成可以发给服务端的规范曲目。
 *
 * 需要 `song.source` 和 `song.id`；时长与封面只从 `describeFn(song)`（通常是
 * `folium.omni.describeSong`）取，取不到就是 null；返回对象里不会包含 `ref`。
 */
export const canonicalSongFromFolium = (song, describeFn = null) => {
  if (!song || typeof song !== 'object') return null;
  const source = typeof song.source === 'string' ? song.source.trim() : '';
  const id = song.id === null || song.id === undefined ? '' : String(song.id).trim();
  if (!source || !id) return null;
  let details = null;
  if (typeof describeFn === 'function') {
    try { details = describeFn(song); } catch { details = null; }
  }
  const durationMs = details && typeof details === 'object' ? finiteNonNegative(details.durationMs) : null;
  const coverUrl = details && typeof details === 'object' ? cleanCoverUrl(details.coverUrl) : null;
  return sanitizeCanonicalSong({
    source,
    id,
    title: song.title,
    artist: song.artist,
    album: song.album,
    durationMs,
    coverUrl,
  });
};

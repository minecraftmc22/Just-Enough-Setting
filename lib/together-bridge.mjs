// mods/Just-Enough-Setting/lib/together-bridge.mjs
// 一起听（Listen Together）的渲染桥：把 folium.playback / folium.omni / folium.lyrics 与
// main 侧 together 客户端（经 folium.rpc）接起来。房主推锚点、镜像队列、上传歌词；
// 成员按锚点匹配并校准本地播放；同时给「一起听」面板提供快照、搜索与手动匹配。

// 同级导入带上入口的 ?v=<内容摘要>，避免改完代码重载模组时命中旧模块。详见 client.mjs 顶部说明。
const VERSION = new URL(import.meta.url).search;
const {
  serializeLyrics,
  chunkLines,
  pickLyricLine,
  canonicalSongFromFolium,
  sanitizeCanonicalSong,
  songKey,
  LIMITS,
} = await import(`./together-wire.mjs${VERSION}`);
const { createTogetherMatcher } = await import(`./together-match.mjs${VERSION}`);
const { createTranslator } = await import(`./i18n.mjs${VERSION}`);

// 所有 ref 与搜索结果只留在这一层的内存里（会话有效），发给服务端的永远只有规范曲目字段。

const ANCHOR_PERIODIC_MS = 5000;
const GUEST_TICK_MS = 1000;
const STATUS_POLL_MS = 10000;
const ANCHOR_DEBOUNCE_MS = 30;
const MIRROR_DEBOUNCE_MS = 120;
const LOCAL_QUEUE_PUSH_DEBOUNCE_MS = 300;
const LYRICS_UPLOAD_DEBOUNCE_MS = 300;
const DRIFT_SEEK_THRESHOLD = 0.75;
const FOLLOW_SEEK_THRESHOLD = 0.5;
const QUEUE_MAX = LIMITS.QUEUE_MAX;
const QUEUE_PAGE_LIMIT = 500;
const LYRICS_CHUNK_BYTES = LIMITS.LYRICS_CHUNK_BYTES;
const LYRICS_MAX_LINES = LIMITS.LYRICS_MAX_LINES;
const LYRICS_MAX_CHUNKS = LIMITS.LYRICS_MAX_CHUNKS;
const SEARCH_CACHE_LIMIT = 10;
const SEARCH_RESULT_LIMIT = 30;
const HOST_QUEUE_SUPPRESS_MS = 1500;
const UNMATCHED_RETRY_MS = 8000;
const MIRROR_MAX_ATTEMPTS = 8;
const MIRROR_STALE_ATTEMPTS = 4;
const INTERNAL_LOCAL_SONG_TTL_MS = 2500;
const GUEST_MANUAL_CHANGE_DEBOUNCE_MS = 800;
const DESCRIBE_CACHE_LIMIT = 1500;
const LOCAL_LYRICS_CACHE_LIMIT = 8;
const ROOM_LYRICS_CACHE_LIMIT = 8;
const NOTIFICATION_LIMIT = 50;
const NON_ONLINE_SOURCES = new Set(['local', 'stage']);

let singleton = null;

const clampOffsetValue = (value) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(Math.max(Math.round(number * 100) / 100, -600), 600);
};

const normalizeLoopMode = (value) => (value === 'all' || value === 'one' ? value : 'off');
const normalizePlaybackState = (value) => (value === 'playing' || value === 'paused' ? value : 'stopped');
const finiteNonNegative = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
};
const clampPosition = (value, duration) => {
  let position = Number(value);
  if (!Number.isFinite(position) || position < 0) position = 0;
  const total = Number(duration);
  if (Number.isFinite(total) && total > 0) position = Math.min(position, total);
  return position;
};
const emptyMainStatus = () => ({
  available: true,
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
  connection: { state: 'disconnected', reconnectCount: 0, lastConnectedAt: 0 },
  settings: { autoRejoin: true, offsetSeconds: 0, soundEnabled: true },
  lastError: '',
  rttMs: 0,
});

/**
 * 创建渲染桥。通常经 getTogetherBridge 拿模块级单例（client.mjs 与面板共享同一份订阅）。
 */
export const createTogetherBridge = ({ folium, log = null } = {}) => {
  const matcher = createTogetherMatcher({ folium, log });

  // ---------------------------------------------------------------- 基础状态
  const listeners = new Set();
  let started = false;
  let disposed = false;
  let lifecycle = 0;
  let rpcEventOff = null;
  const eventOffs = [];

  let anchorTicker = null;
  let statusTicker = null;
  let anchorPushTimer = null;
  let anchorPushForce = false;
  let statusInFlight = false;
  let guestTicker = null;
  let lyricsUploadTimer = null;
  let pendingLyricsUpload = null;

  // host 镜像队列调度
  let mirrorTimer = null;
  let mirrorRetryTimer = null;
  let mirrorRunning = false;
  let mirrorRerun = false;
  let mirrorPending = false;
  let mirrorUnresolved = [];
  let mirrorLastError = '';
  let mirrorAttemptState = { signature: '', count: 0 };
  let mirrorSkipKeys = new Set();
  let mirrorRetryWaitingForQueue = false;
  let hostQueueSuppressUntil = 0;

  // host 本地队列 → 房间
  let localQueuePushTimer = null;
  let localQueuePushRunning = false;
  let localQueuePushRerun = false;
  let lastLocalPush = { signature: '', at: 0 };
  let queueMirrorSkippedLocal = 0;

  // 主状态与房间状态
  let mainStatus = emptyMainStatus();
  let role = 'none';
  let room = null;
  let members = [];
  let queue = [];
  let queueComplete = true;
  let favorites = [];
  let messages = [];
  let joinRequests = [];
  let lyricsMeta = null;
  let roomPlayback = null;
  let syncTarget = null;
  let roomCanControlOverride = null;
  let roomCanEditQueueOverride = null;
  let offsetSeconds = 0;
  let rttMs = 0;
  let lastDriftMs = 0;
  let lastClosed = null;
  let lastNotify = null;
  let notifications = [];
  let lastInvite = null;
  let dmMessages = [];
  let dmUnreadByUser = {};
  let lastDmHistory = null;

  // 成员跟随状态
  let appliedSongKey = '';
  let appliedRef = null;
  let appliedCanonical = null;
  let appliedLocalSong = null;
  let appliedProvider = '';
  let pendingFollow = null;
  let followGeneration = 0;
  let localMismatchSince = 0;
  let lastFollowAttemptAt = 0;
  let guestRetry = { key: '', attempts: 0, nextAt: 0 };
  // 成员本地暂停（只影响本地，不回推房间）与本地手动切歌检测
  let guestLocalPaused = false;
  let guestPlaybackObservedPlaying = false;
  let internalPlaybackActionDepth = 0;
  let internalSongChangeDepth = 0;
  let expectedLocalSong = null;
  let expectedLocalSongAt = 0;
  let guestManualAction = { key: '', targetKey: '', at: 0 };
  let guestRevertActive = false;
  let guestRevertPending = false;

  // 缓存
  const matchStates = new Map();
  const searchCache = new Map();
  const describeCache = new Map();
  const roomLyricsCache = new Map();
  const roomLyricsPending = new Map();
  const roomLyricsChunks = new Map();
  const roomLyricsFailedAt = new Map();
  const localLyricsCache = new Map();
  const lastAnchor = { signature: '', at: 0 };
  let searchSeq = 0;

  let emitting = false;
  let emitAgain = false;
  let bridge = null;

  const now = () => Date.now();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

  const logWarn = (message, error) => {
    try {
      if (error !== undefined) log?.warn?.(`[together] ${message}`, error);
      else log?.warn?.(`[together] ${message}`);
    } catch { /* 日志失败不影响功能 */ }
  };

  const codeOf = (error) => {
    if (!error) return '';
    const raw = String(error.code ?? error.message ?? error);
    if (raw.includes('rate-limited')) return 'rate-limited';
    if (raw === 'network' || raw.includes('network')) return 'network';
    return raw;
  };

  const rpcSend = async (name, payload) => {
    if (disposed) return null;
    const rpc = folium?.rpc;
    if (typeof rpc?.call !== 'function') return null;
    try {
      return await rpc.call(name, payload);
    } catch (error) {
      logWarn(`rpc ${name} failed`, error);
      return null;
    }
  };

  const callRpc = async (name, payload) => {
    if (disposed) {
      const error = new Error('disposed');
      error.code = 'disposed';
      throw error;
    }
    const rpc = folium?.rpc;
    if (typeof rpc?.call !== 'function') {
      const error = new Error('rpc-unavailable');
      error.code = 'rpc-unavailable';
      throw error;
    }
    return rpc.call(name, payload);
  };

  const normalizeRpcResult = (result) => {
    if (result === undefined || result === null) return { ok: true };
    if (typeof result !== 'object') return { ok: true, value: result };
    if (typeof result.ok === 'boolean') return { ...result };
    return { ok: true, ...result };
  };

  // ---------------------------------------------------------------- 宿主能力检测

  const omniHostAllowed = () => {
    const host = folium?.host;
    const info = host?.folium ?? (host && typeof host.minor === 'number' ? host : null);
    if (info && typeof info.minor === 'number') {
      const major = typeof info.major === 'number' ? info.major : 1;
      if (major > 1) return true;
      if (major < 1) return false;
      if (info.minor < 7) return false;
    }
    return Boolean(folium?.omni);
  };

  const describeSongSafe = (song) => {
    if (!song || typeof song !== 'object') return null;
    const key = songKey(song) || (song.ref ? String(song.ref) : '') || `${song.title ?? ''}|${song.artist ?? ''}`;
    if (describeCache.has(key)) return describeCache.get(key);
    let details = null;
    if (omniHostAllowed() && typeof folium?.omni?.describeSong === 'function') {
      try {
        const raw = folium.omni.describeSong(song);
        if (raw && typeof raw === 'object') {
          const duration = Number(raw.durationMs);
          details = {
            durationMs: Number.isFinite(duration) && duration >= 0 ? duration : null,
            coverUrl: typeof raw.coverUrl === 'string' ? raw.coverUrl : null,
          };
        }
      } catch (error) {
        logWarn('describeSong failed', error);
        details = null;
      }
    }
    if (details) {
      describeCache.set(key, details);
      if (describeCache.size > DESCRIBE_CACHE_LIMIT) describeCache.delete(describeCache.keys().next().value);
    }
    return details;
  };

  const canonicalOf = (song) => canonicalSongFromFolium(song, (item) => describeSongSafe(item));
  const canonicalOfOnline = (song) => {
    const canonical = canonicalOf(song);
    if (!canonical || NON_ONLINE_SOURCES.has(canonical.source)) return null;
    return canonical;
  };

  const onlineSongKeyOf = (song) => {
    if (!song || typeof song !== 'object') return '';
    const source = typeof song.source === 'string' ? song.source.trim() : '';
    const id = song.id === null || song.id === undefined ? '' : String(song.id).trim();
    if (!source || !id || NON_ONLINE_SOURCES.has(source)) return '';
    return `${source}:${id}`;
  };

  const trimMap = (map, limit) => {
    while (map.size > limit) map.delete(map.keys().next().value);
  };

  const getLocalState = () => {
    const playback = folium?.playback;
    if (!playback || typeof playback.getState !== 'function') return null;
    try { return playback.getState() ?? null; } catch (error) {
      logWarn('playback state unavailable', error);
      return null;
    }
  };

  const readLocalLoopMode = (state) => {
    const playback = folium?.playback;
    if (typeof playback?.getLoopMode === 'function') {
      try { return normalizeLoopMode(playback.getLoopMode()); } catch { /* 退回 state / 目标 */ }
    }
    return normalizeLoopMode(state?.loopMode ?? syncTarget?.loopMode);
  };

  const currentTargetCanonical = () => {
    if (role === 'host') {
      const local = canonicalOfOnline(getLocalState()?.song);
      if (local) return local;
    }
    return syncTarget?.song || null;
  };

  const currentTargetKey = () => {
    if (role === 'host') {
      const local = canonicalOfOnline(getLocalState()?.song);
      return local ? songKey(local) : '';
    }
    return syncTarget?.song ? songKey(syncTarget.song) : '';
  };

  const lyricsSongKey = () => {
    if (role === 'host') {
      const local = canonicalOfOnline(getLocalState()?.song);
      return local ? songKey(local) : '';
    }
    if (syncTarget?.song) return songKey(syncTarget.song);
    if (roomPlayback?.song) return songKey(roomPlayback.song);
    return '';
  };

  const reconnectCountNow = () => {
    const count = Number(mainStatus.connection?.reconnectCount);
    return Number.isFinite(count) && count > 0 ? count : 0;
  };

  const selfMemberNow = () => {
    const selfId = mainStatus.user?.id;
    if (!selfId || !Array.isArray(members)) return null;
    return members.find((member) => member && (member.id === selfId || member.userId === selfId)) || null;
  };

  const canControlNow = () => {
    if (role === 'host') return true;
    if (selfMemberNow()?.playbackPermission === true) return true;
    if (roomCanControlOverride !== null) return roomCanControlOverride;
    return Boolean(room?.allowMemberPlayback);
  };

  const canEditQueueNow = () => {
    if (role === 'host') return true;
    if (selfMemberNow()?.queuePermission === true) return true;
    if (roomCanEditQueueOverride !== null) return roomCanEditQueueOverride;
    return Boolean(room?.allowMemberQueue);
  };

  /** 房间内所有角色（房主或成员）都把房间队列镜像到自己的 Folia 播放器播放列表。 */
  const inTogetherRoom = () => Boolean(room) && (role === 'host' || role === 'guest');
  /** 谁有资格把本地 Folia 播放列表的改动回推到房间队列（房主，或开启成员编辑队列时的成员）。 */
  const canPushLocalQueue = () => role === 'host' || (role === 'guest' && canEditQueueNow());

  // ---------------------------------------------------------------- 歌词缓存

  const setRoomLyricsCache = (key, lines) => {
    if (!key) return;
    roomLyricsCache.delete(key);
    roomLyricsCache.set(key, lines);
    while (roomLyricsCache.size > ROOM_LYRICS_CACHE_LIMIT) roomLyricsCache.delete(roomLyricsCache.keys().next().value);
  };

  const cacheLocalLyrics = (key, lines) => {
    if (!key || !Array.isArray(lines)) return;
    const serialized = serializeLyrics(lines);
    localLyricsCache.delete(key);
    localLyricsCache.set(key, serialized);
    while (localLyricsCache.size > LOCAL_LYRICS_CACHE_LIMIT) localLyricsCache.delete(localLyricsCache.keys().next().value);
  };

  const localLyricsFor = (key) => {
    if (!key) return [];
    if (localLyricsCache.has(key)) return localLyricsCache.get(key) || [];
    const localState = getLocalState();
    const stateSong = localState?.song;
    if (!stateSong) return [];
    const sameTarget = songKey(stateSong) === key;
    const sameApplied = role === 'guest' && appliedSongKey === key && matchesAppliedSong(stateSong);
    if (!sameTarget && !sameApplied) return [];
    let raw = [];
    try {
      raw = typeof folium?.lyrics?.getLines === 'function' ? (folium.lyrics.getLines() ?? []) : [];
    } catch (error) {
      logWarn('local lyrics unavailable', error);
      raw = [];
    }
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const serialized = serializeLyrics(raw);
    localLyricsCache.set(key, serialized);
    while (localLyricsCache.size > LOCAL_LYRICS_CACHE_LIMIT) localLyricsCache.delete(localLyricsCache.keys().next().value);
    return serialized;
  };

  const extractLyricsResult = (result) => {
    if (result === null || result === undefined) return { lines: null, notFound: false, known: false };
    if (Array.isArray(result)) return { lines: result, notFound: false, known: true };
    if (typeof result !== 'object') return { lines: null, notFound: false, known: false };
    if (result.ok === false) {
      const error = String(result.error ?? '');
      return { lines: null, notFound: error === 'lyrics-not-found', known: error === 'lyrics-not-found' };
    }
    if (Array.isArray(result.lines)) return { lines: result.lines, notFound: false, known: true };
    if (Array.isArray(result.chunks)) {
      const sorted = result.chunks.slice().sort((a, b) => Number(a?.chunkIndex ?? 0) - Number(b?.chunkIndex ?? 0));
      const lines = [];
      for (const chunk of sorted) {
        if (Array.isArray(chunk)) lines.push(...chunk);
        else if (Array.isArray(chunk?.lines)) lines.push(...chunk.lines);
      }
      return { lines, notFound: false, known: true };
    }
    if (result.lyrics && Array.isArray(result.lyrics.lines)) {
      return { lines: result.lyrics.lines, notFound: false, known: true };
    }
    if (result.data && typeof result.data === 'object') return extractLyricsResult(result.data);
    return { lines: null, notFound: false, known: false };
  };

  const ensureRoomLyrics = async (key) => {
    if (!key || disposed || !room) return null;
    if (roomLyricsCache.has(key)) return roomLyricsCache.get(key);
    if (roomLyricsPending.has(key)) return roomLyricsPending.get(key);
    if (now() - (roomLyricsFailedAt.get(key) || 0) < 5000) return null;
    if (typeof folium?.rpc?.call !== 'function') return null;
    const scope = lifecycle;
    const promise = (async () => {
      try {
        const result = await callRpc('together.lyrics.get', { songKey: key });
        const extracted = extractLyricsResult(result);
        if (extracted.known) {
          const lines = extracted.lines ? serializeLyrics(extracted.lines) : [];
          setRoomLyricsCache(key, lines);
          roomLyricsFailedAt.delete(key);
          return lines;
        }
        roomLyricsFailedAt.set(key, now());
        trimMap(roomLyricsFailedAt, 16);
        return null;
      } catch (error) {
        const code = codeOf(error);
        if (code === 'lyrics-not-found') {
          setRoomLyricsCache(key, []);
          roomLyricsFailedAt.delete(key);
          return [];
        }
        if (code !== 'disposed') logWarn('could not fetch room lyrics', error);
        roomLyricsFailedAt.set(key, now());
        trimMap(roomLyricsFailedAt, 16);
        return null;
      } finally {
        roomLyricsPending.delete(key);
        if (scope === lifecycle && !disposed) notify();
      }
    })();
    roomLyricsPending.set(key, promise);
    trimMap(roomLyricsPending, 16);
    return promise;
  };

  const getLyrics = ({ autoFetch = true } = {}) => {
    const key = lyricsSongKey();
    if (!key) return { songKey: '', lines: [], source: 'none' };
    if (autoFetch && room && (role === 'guest' || role === 'host')
      && !roomLyricsCache.has(key) && !roomLyricsPending.has(key)
      && now() - (roomLyricsFailedAt.get(key) || 0) >= 5000 && started) {
      void ensureRoomLyrics(key);
    }
    const roomLines = roomLyricsCache.get(key);
    if (Array.isArray(roomLines) && roomLines.length > 0) {
      return { songKey: key, lines: roomLines, source: 'room' };
    }
    const localLines = localLyricsFor(key);
    if (localLines.length > 0) return { songKey: key, lines: localLines, source: 'local' };
    return { songKey: key, lines: [], source: 'none' };
  };

  const normalizeLyricsMeta = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const key = String(raw.songKey ?? '');
    if (!key) return null;
    return { songKey: key, chunks: Number(raw.chunks) || 0, bytes: Number(raw.bytes) || 0 };
  };

  // ---------------------------------------------------------------- 快照与订阅

  const publicMatchState = (state) => ({
    songKey: state.songKey,
    status: state.status,
    provider: state.provider || '',
    title: state.title || '',
    artist: state.artist || '',
    error: state.error || '',
    score: Number(state.score) || 0,
    how: state.how || '',
    at: Number(state.at) || 0,
  });

  const currentMatchInfo = () => {
    const canonical = currentTargetCanonical();
    const key = canonical ? songKey(canonical) : '';
    if (!key) return { songKey: '', status: 'none', provider: '', title: '', artist: '' };
    const state = matchStates.get(key);
    if (state) {
      return {
        songKey: key,
        status: state.status || 'unmatched',
        provider: state.provider || '',
        title: state.title || canonical.title || '',
        artist: state.artist || canonical.artist || '',
      };
    }
    if (role === 'host') {
      return {
        songKey: key,
        status: 'matched',
        provider: canonical.source || '',
        title: canonical.title || '',
        artist: canonical.artist || '',
      };
    }
    return {
      songKey: key,
      status: 'unmatched',
      provider: appliedSongKey === key ? appliedProvider : '',
      title: canonical.title || '',
      artist: canonical.artist || '',
    };
  };

  const computeTargetPosition = (nowMs = now()) => {
    if (!syncTarget) return 0;
    let target = Number.isFinite(syncTarget.position) ? syncTarget.position : 0;
    if (syncTarget.state === 'playing') {
      target += Math.max(0, (nowMs - syncTarget.receivedAt) / 1000);
    }
    target += Number(offsetSeconds) || 0;
    target = clampPosition(target, syncTarget.duration);
    return target;
  };

  /**
   * 本地时钟安全的播放进度：成员按「收到锚点/tick 的本地时间 + 状态」外推（含校准 offset），
   * 房主用本地播放器真实状态。面板的进度条、歌词高亮与 seek 都应读这份，不要用 serverTime - Date.now()。
   */
  const getPlaybackNow = () => {
    const localTime = now();
    const localState = getLocalState();
    const localPosition = Number(localState?.position);
    const localDuration = Number(localState?.duration);
    const localCanonical = canonicalOfOnline(localState?.song);
    if (role === 'host' || !syncTarget) {
      const state = normalizePlaybackState(localState?.state ?? 'stopped');
      return {
        songKey: (role === 'host' ? lyricsSongKey() : '') || (localCanonical ? songKey(localCanonical) : '')
          || (localState?.song ? songKey(localState.song) : ''),
        state,
        position: Number.isFinite(localPosition) && localPosition >= 0 ? localPosition : 0,
        duration: Number.isFinite(localDuration) && localDuration >= 0 ? localDuration : 0,
        loopMode: readLocalLoopMode(localState),
        seq: syncTarget?.seq ?? roomPlayback?.seq ?? null,
        serverTime: syncTarget?.serverTime ?? 0,
        receivedAt: syncTarget?.receivedAt ?? localTime,
        localTime,
        offsetSeconds,
        playing: state === 'playing',
        song: localCanonical || syncTarget?.song || null,
      };
    }
    const targetState = normalizePlaybackState(syncTarget.state);
    return {
      songKey: syncTarget.song ? songKey(syncTarget.song) : '',
      state: targetState,
      position: computeTargetPosition(localTime),
      duration: Number.isFinite(syncTarget.duration) && syncTarget.duration > 0 ? syncTarget.duration : 0,
      loopMode: normalizeLoopMode(syncTarget.loopMode),
      seq: syncTarget.seq,
      serverTime: syncTarget.serverTime,
      receivedAt: syncTarget.receivedAt,
      localTime,
      offsetSeconds,
      playing: targetState === 'playing',
      song: syncTarget.song ? { ...syncTarget.song } : null,
    };
  };

  const currentDisplayPosition = () => getPlaybackNow().position;

  const getSnapshot = () => {
    const playbackNow = getPlaybackNow();
    const position = playbackNow.position;
    const lyrics = getLyrics({ autoFetch: false });
    const snapshotRoom = room ? { ...room } : null;
    return {
      ...mainStatus,
      user: mainStatus.user ? { ...mainStatus.user } : null,
      friends: Array.isArray(mainStatus.friends) ? mainStatus.friends.slice() : [],
      blocks: Array.isArray(mainStatus.blocks) ? mainStatus.blocks.slice() : [],
      roomsHistory: Array.isArray(mainStatus.roomsHistory) ? mainStatus.roomsHistory.slice() : [],
      unread: { ...(mainStatus.unread || {}) },
      connection: { ...(mainStatus.connection || {}) },
      settings: { ...(mainStatus.settings || {}), offsetSeconds },
      role,
      isHost: role === 'host',
      canControl: canControlNow(),
      canEditQueue: canEditQueueNow(),
      room: snapshotRoom,
      members: members.slice(),
      queue: queue.slice(),
      favorites: favorites.slice(),
      playback: roomPlayback ? { ...roomPlayback } : null,
      lyricsMeta: lyricsMeta ? { ...lyricsMeta } : null,
      messages: messages.slice(),
      joinRequests: joinRequests.slice(),
      offsetSeconds,
      rttMs,
      reconnectCount: reconnectCountNow(),
      driftMs: lastDriftMs,
      localPaused: guestLocalPaused,
      guestLocalPaused,
      position,
      targetPosition: position,
      playbackNow,
      match: currentMatchInfo(),
      matches: Array.from(matchStates.values()).map(publicMatchState),
      appliedSongKey,
      lyrics: { songKey: lyrics.songKey, source: lyrics.source, lineCount: lyrics.lines.length },
      lyricIndex: pickLyricLine(lyrics.lines, position),
      lastClosed: lastClosed ? { ...lastClosed } : null,
      lastNotify: lastNotify ? { ...lastNotify } : null,
      notifications: notifications.map((item) => ({ ...item })),
      lastInvite: lastInvite ? { ...lastInvite } : null,
      dmMessages: dmMessages.slice(),
      dmUnreadByUser: { ...dmUnreadByUser },
      lastDmHistory: lastDmHistory ? { ...lastDmHistory } : null,
      queueMirror: {
        pending: mirrorPending,
        unresolved: mirrorUnresolved.map((song) => ({ ...song })),
        error: mirrorLastError,
        skippedLocal: queueMirrorSkippedLocal,
      },
      running: started,
    };
  };

  const getDiagnostics = () => ({
    role,
    driftMs: lastDriftMs,
    rttMs,
    localPaused: guestLocalPaused,
    guestLocalPaused,
    match: currentMatchInfo(),
    reconnectCount: reconnectCountNow(),
    offsetSeconds,
    playbackNow: getPlaybackNow(),
  });

  const notify = () => {
    if (disposed) return;
    if (emitting) {
      emitAgain = true;
      return;
    }
    emitting = true;
    try {
      do {
        emitAgain = false;
        const snapshot = getSnapshot();
        for (const listener of Array.from(listeners)) {
          try { listener(snapshot); } catch (error) { logWarn('a together listener threw', error); }
        }
      } while (emitAgain && !disposed);
    } finally {
      emitting = false;
    }
  };

  const setMatchState = (key, patch, { emit = true } = {}) => {
    if (!key) return;
    const previous = matchStates.get(key) || { songKey: key };
    const next = {
      songKey: key,
      status: patch.status ?? previous.status ?? 'unmatched',
      provider: patch.provider !== undefined ? String(patch.provider || '') : (previous.provider || ''),
      title: patch.title !== undefined ? String(patch.title || '') : (previous.title || ''),
      artist: patch.artist !== undefined ? String(patch.artist || '') : (previous.artist || ''),
      error: patch.error !== undefined ? String(patch.error || '') : (previous.error || ''),
      score: patch.score !== undefined ? Number(patch.score) || 0 : (Number(previous.score) || 0),
      how: patch.how !== undefined ? String(patch.how || '') : (previous.how || ''),
      at: now(),
    };
    const canonical = patch.canonical || previous.canonical || null;
    if (canonical) {
      next.canonical = canonical;
      if (!next.title) next.title = canonical.title || '';
      if (!next.artist) next.artist = canonical.artist || '';
    }
    matchStates.set(key, next);
    if (matchStates.size > 100) {
      const oldest = matchStates.keys().next().value;
      if (oldest && oldest !== currentTargetKey()) matchStates.delete(oldest);
    }
    if (emit) notify();
  };

  // ---------------------------------------------------------------- 目标与锚点

  const normalizeAnchor = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const song = raw.song && typeof raw.song === 'object' ? sanitizeCanonicalSong(raw.song) : null;
    const position = Number(raw.position);
    const duration = Number(raw.duration);
    const at = Number(raw.at);
    const serverTime = Number(raw.serverTime);
    const seq = Number(raw.seq);
    return {
      song,
      state: normalizePlaybackState(raw.state),
      position: Number.isFinite(position) && position >= 0 ? position : 0,
      duration: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      loopMode: normalizeLoopMode(raw.loopMode),
      seq: Number.isFinite(seq) ? seq : 0,
      at: Number.isFinite(at) ? at : now(),
      serverTime: Number.isFinite(serverTime) ? serverTime : (Number.isFinite(at) ? at : now()),
    };
  };

  const setSyncTargetFromAnchor = (raw) => {
    const anchor = normalizeAnchor(raw);
    if (!anchor) return null;
    roomPlayback = { ...anchor };
    let base = anchor.position;
    if (anchor.state === 'playing' && anchor.serverTime > anchor.at) {
      base += (anchor.serverTime - anchor.at) / 1000;
    }
    syncTarget = {
      song: anchor.song,
      state: anchor.state,
      position: clampPosition(base, anchor.duration),
      duration: anchor.duration,
      loopMode: anchor.loopMode,
      seq: anchor.seq,
      receivedAt: now(),
      serverTime: anchor.serverTime,
      at: anchor.at,
    };
    return anchor;
  };

  const normalizeTick = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.state !== 'playing' && raw.state !== 'paused' && raw.state !== 'stopped') return null;
    const position = Number(raw.position);
    if (!Number.isFinite(position)) return null;
    const duration = Number(raw.duration);
    const seq = Number(raw.seq);
    const serverTime = Number(raw.serverTime);
    return {
      state: raw.state,
      position: position >= 0 ? position : 0,
      duration: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      loopMode: normalizeLoopMode(raw.loopMode),
      seq: Number.isFinite(seq) ? seq : null,
      serverTime: Number.isFinite(serverTime) ? serverTime : now(),
    };
  };

  const applyTick = (raw) => {
    const tick = normalizeTick(raw);
    if (!tick) return;
    if (syncTarget && tick.seq !== null && Number.isFinite(syncTarget.seq) && tick.seq < syncTarget.seq) return;
    const base = clampPosition(tick.position, tick.duration);
    if (syncTarget) {
      if (tick.seq !== null) syncTarget.seq = tick.seq;
      syncTarget.state = tick.state;
      syncTarget.position = base;
      syncTarget.duration = tick.duration;
      syncTarget.loopMode = tick.loopMode;
      syncTarget.receivedAt = now();
      syncTarget.serverTime = tick.serverTime;
    }
    if (roomPlayback) {
      roomPlayback.state = tick.state;
      roomPlayback.position = base;
      roomPlayback.duration = tick.duration;
      roomPlayback.loopMode = tick.loopMode;
      if (tick.seq !== null) roomPlayback.seq = tick.seq;
      roomPlayback.serverTime = tick.serverTime;
    } else if (tick.seq !== null) {
      roomPlayback = {
        song: null,
        state: tick.state,
        position: base,
        duration: tick.duration,
        loopMode: tick.loopMode,
        seq: tick.seq,
        at: tick.serverTime,
        serverTime: tick.serverTime,
      };
    }
    notify();
  };

  const resetGuestRetry = () => {
    guestRetry = { key: '', attempts: 0, nextAt: 0 };
  };

  const armGuestRetry = (key) => {
    if (!key) return;
    if (guestRetry.key !== key || guestRetry.attempts === 0 || !guestRetry.nextAt) {
      guestRetry = { key, attempts: 0, nextAt: now() + UNMATCHED_RETRY_MS };
    }
  };

  const resetGuestLocalPauseState = () => {
    guestLocalPaused = false;
    guestPlaybackObservedPlaying = false;
  };

  const resetGuestApplied = () => {
    appliedSongKey = '';
    appliedRef = null;
    appliedCanonical = null;
    appliedLocalSong = null;
    appliedProvider = '';
    localMismatchSince = 0;
    resetGuestRetry();
    resetGuestLocalPauseState();
    expectedLocalSong = null;
    expectedLocalSongAt = 0;
    guestManualAction = { key: '', targetKey: '', at: 0 };
    guestRevertPending = false;
  };

  const localSongMatchesRaw = (stateSong, rawSong, targetCanonical) => {
    if (!stateSong || typeof stateSong !== 'object') return false;
    const stateKey = songKey(stateSong);
    const targetKey = targetCanonical ? songKey(targetCanonical) : '';
    if (stateKey && targetKey && stateKey === targetKey) return true;
    if (!rawSong) return false;
    if (rawSong.ref !== null && rawSong.ref !== undefined && stateSong.ref !== null && stateSong.ref !== undefined
      && stateSong.ref === rawSong.ref) return true;
    if (rawSong.source && rawSong.id !== null && rawSong.id !== undefined) {
      if (stateSong.source === rawSong.source && stateSong.id !== null && stateSong.id !== undefined
        && String(stateSong.id) === String(rawSong.id)) return true;
    } else if (rawSong.id !== null && rawSong.id !== undefined) {
      if (stateSong.id !== null && stateSong.id !== undefined && String(stateSong.id) === String(rawSong.id)) return true;
    }
    if (!stateKey && rawSong.title && stateSong.title === rawSong.title
      && (stateSong.artist ?? '') === (rawSong.artist ?? '')) return true;
    return false;
  };

  const matchesAppliedSong = (stateSong) => {
    if (!stateSong) return false;
    if (localSongMatchesRaw(stateSong, appliedLocalSong, appliedCanonical)) return true;
    if (appliedRef && stateSong.ref !== null && stateSong.ref !== undefined && stateSong.ref === appliedRef) return true;
    if (appliedSongKey && songKey(stateSong) === appliedSongKey) return true;
    return false;
  };

  const sameSongIdentity = (a, b) => {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const aRef = a.ref !== null && a.ref !== undefined ? String(a.ref) : '';
    const bRef = b.ref !== null && b.ref !== undefined ? String(b.ref) : '';
    if (aRef && bRef && aRef === bRef) return true;
    const aKey = songKey(a);
    const bKey = songKey(b);
    if (aKey && bKey && aKey === bKey) return true;
    const aOnline = onlineSongKeyOf(a);
    const bOnline = onlineSongKeyOf(b);
    if (aOnline && bOnline && aOnline === bOnline) return true;
    const aCanonical = canonicalOfOnline(a);
    const bCanonical = canonicalOfOnline(b);
    if (aCanonical && bCanonical && songKey(aCanonical) === songKey(bCanonical)) return true;
    const aTitle = String(a.title ?? '');
    const bTitle = String(b.title ?? '');
    if (!aKey && !bKey && aTitle && aTitle === bTitle && String(a.artist ?? '') === String(b.artist ?? '')) return true;
    return false;
  };

  const localSongIdentityKey = (song) => {
    if (!song || typeof song !== 'object') return '';
    return onlineSongKeyOf(song) || songKey(song)
      || `${String(song.source ?? '')}|${String(song.title ?? '')}|${String(song.artist ?? '')}`;
  };

  const rememberInternalLocalSong = (song) => {
    if (!song || typeof song !== 'object') return;
    expectedLocalSong = song;
    expectedLocalSongAt = now();
  };

  const isExpectedInternalLocalSong = (song) => {
    if (!song || !expectedLocalSong) return false;
    if (now() - expectedLocalSongAt > INTERNAL_LOCAL_SONG_TTL_MS) {
      expectedLocalSong = null;
      expectedLocalSongAt = 0;
      return false;
    }
    return sameSongIdentity(song, expectedLocalSong);
  };

  const isInternalLocalSongChange = (song) => (
    internalSongChangeDepth > 0 || isExpectedInternalLocalSong(song)
  );

  const isAppliedGuestSong = (stateSong) => {
    if (!syncTarget?.song) return false;
    const key = songKey(syncTarget.song);
    if (!key || appliedSongKey !== key) return false;
    return matchesAppliedSong(stateSong);
  };

  /** 目标切走 / 清空时，如果本地正在播放的正是上一首跟随的歌，先暂停，避免旧歌盖住新房主。 */
  const pauseLocalIfFollowing = () => {
    const state = getLocalState();
    const playback = folium?.playback;
    if (!state || !playback) return false;
    const wasFollowing = Boolean(appliedSongKey || appliedLocalSong || pendingFollow);
    if (!wasFollowing) return false;
    const matchesOld = matchesAppliedSong(state.song)
      || Boolean(pendingFollow?.key && songKey(state.song) === pendingFollow.key);
    if (!matchesOld) return false;
    if (state.state === 'playing' && typeof playback.pause === 'function') {
      internalPlaybackActionDepth += 1;
      try { playback.pause(); } catch (error) {
        logWarn('pause failed', error);
      } finally {
        internalPlaybackActionDepth = Math.max(0, internalPlaybackActionDepth - 1);
      }
      guestPlaybackObservedPlaying = false;
      return true;
    }
    return false;
  };

  const applyGuestLoopMode = () => {
    if (!syncTarget?.loopMode) return;
    const playback = folium?.playback;
    if (!playback || typeof playback.getLoopMode !== 'function' || typeof playback.setLoopMode !== 'function') return;
    let current;
    try { current = playback.getLoopMode(); } catch (error) {
      logWarn('getLoopMode failed', error);
      return;
    }
    if (normalizeLoopMode(current) !== syncTarget.loopMode) {
      try { playback.setLoopMode(syncTarget.loopMode); } catch (error) {
        logWarn('setLoopMode failed', error);
      }
    }
  };

  const applyGuestPlayback = ({
    threshold = DRIFT_SEEK_THRESHOLD, applyLoop = false, forceSeek = false, detectLocalPause = true,
  } = {}) => {
    if (disposed || role !== 'guest' || !room || !syncTarget || !syncTarget.song) return { ok: false };
    if (guestLocalPaused) return { ok: false, reason: 'local-paused' };
    if (appliedSongKey !== songKey(syncTarget.song)) return { ok: false, reason: 'not-applied' };
    const playback = folium?.playback;
    if (!playback || typeof playback.getState !== 'function') return { ok: false };
    const state = getLocalState();
    if (!state) return { ok: false };
    if (!matchesAppliedSong(state.song)) return { ok: false, reason: 'song-mismatch' };
    if (normalizePlaybackState(state.state) === 'playing') guestPlaybackObservedPlaying = true;
    if (detectLocalPause && maybeEnterGuestLocalPause(state)) return { ok: false, reason: 'local-paused' };
    const target = computeTargetPosition();
    const localPosition = Number.isFinite(Number(state.position)) && Number(state.position) >= 0 ? Number(state.position) : 0;
    const drift = localPosition - target;
    lastDriftMs = Math.round(drift * 1000);
    const shouldSeek = forceSeek || Math.abs(drift) > threshold;
    if (shouldSeek && typeof playback.seek === 'function') {
      try { playback.seek(target); } catch (error) { logWarn('seek failed', error); }
    }
    const desiredState = syncTarget.state;
    if (desiredState === 'playing' && state.state !== 'playing' && typeof playback.play === 'function') {
      internalPlaybackActionDepth += 1;
      try {
        playback.play();
        guestPlaybackObservedPlaying = true;
      } catch (error) {
        logWarn('play failed', error);
      } finally {
        internalPlaybackActionDepth = Math.max(0, internalPlaybackActionDepth - 1);
      }
    } else if ((desiredState === 'paused' || desiredState === 'stopped') && state.state === 'playing'
      && typeof playback.pause === 'function') {
      internalPlaybackActionDepth += 1;
      try { playback.pause(); } catch (error) {
        logWarn('pause failed', error);
      } finally {
        internalPlaybackActionDepth = Math.max(0, internalPlaybackActionDepth - 1);
      }
      guestPlaybackObservedPlaying = false;
    }
    if (applyLoop) applyGuestLoopMode();
    return { ok: true, driftMs: lastDriftMs, target, localPosition, seeked: shouldSeek };
  };

  const refreshGuestDrift = (state) => {
    if (!state) return;
    const target = computeTargetPosition();
    const position = Number(state.position);
    const localPosition = Number.isFinite(position) && position >= 0 ? position : 0;
    lastDriftMs = Math.round((localPosition - target) * 1000);
  };

  const canEnterGuestLocalPause = () => (
    !disposed && role === 'guest' && Boolean(room) && Boolean(syncTarget?.song)
    && normalizePlaybackState(syncTarget.state) === 'playing' && !canControlNow()
  );

  const maybeEnterGuestLocalPause = (state) => {
    if (guestLocalPaused) return false;
    if (internalPlaybackActionDepth > 0) return false;
    if (!canEnterGuestLocalPause()) return false;
    if (!state || normalizePlaybackState(state.state) !== 'paused') return false;
    if (!guestPlaybackObservedPlaying) return false;
    if (!isAppliedGuestSong(state.song)) return false;
    guestLocalPaused = true;
    refreshGuestDrift(state);
    return true;
  };

  const resumeGuestLocalPause = () => {
    if (!guestLocalPaused) return false;
    guestLocalPaused = false;
    if (disposed || role !== 'guest' || !room || !syncTarget?.song) return false;
    const state = getLocalState();
    if (!state || !isAppliedGuestSong(state.song)) return false;
    applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: true, detectLocalPause: false });
    return true;
  };

  const tryPlayMatchedSong = async (song) => {
    const playback = folium?.playback;
    if (!song || typeof playback?.playSong !== 'function') return false;
    internalSongChangeDepth += 1;
    try {
      const result = await playback.playSong(song);
      if (result !== false) {
        const stateSong = getLocalState()?.song;
        rememberInternalLocalSong(stateSong && typeof stateSong === 'object' ? stateSong : song);
      }
      return result !== false;
    } catch (error) {
      logWarn('playSong failed', error);
      return false;
    } finally {
      internalSongChangeDepth = Math.max(0, internalSongChangeDepth - 1);
    }
  };

  const waitForLocalSong = async (targetCanonical, matchedSong, timeoutMs = 5000, shouldAbort = null) => {
    const check = () => {
      const state = getLocalState();
      return localSongMatchesRaw(state?.song, matchedSong, targetCanonical);
    };
    if (check()) return true;
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (disposed || role !== 'guest' || (shouldAbort && shouldAbort())) return false;
      await sleep(150);
      if (shouldAbort && shouldAbort()) return false;
      if (check()) return true;
    }
    return check();
  };

  const ensureMatchAndFollow = async ({ canonical, key, force = false }) => {
    if (disposed || !started || role !== 'guest' || !room || !canonical || !key) return;
    if (currentTargetKey() !== key) return;
    if (!force && pendingFollow && pendingFollow.key === key) {
      await pendingFollow.promise;
      return;
    }
    if (!force && appliedSongKey === key) {
      const state = getLocalState();
      if (matchesAppliedSong(state?.song)) {
        applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: false });
        return;
      }
    }
    const existing = matchStates.get(key);
    if (!force && existing && existing.status === 'unmatched' && now() - (existing.at || 0) < UNMATCHED_RETRY_MS) {
      return;
    }
    const scope = lifecycle;
    const generation = ++followGeneration;
    if (force) pendingFollow = null;
    lastFollowAttemptAt = now();
    setMatchState(key, {
      status: 'searching',
      canonical,
      provider: existing?.provider ?? '',
      title: canonical.title,
      artist: canonical.artist,
      error: '',
    });
    let matchedSong = null;
    const isStale = () => disposed || scope !== lifecycle || generation !== followGeneration
      || role !== 'guest' || currentTargetKey() !== key;
    const bailIfStale = () => {
      if (!isStale()) return false;
      if (matchedSong) {
        const state = getLocalState();
        if (state && state.state === 'playing' && localSongMatchesRaw(state.song, matchedSong, canonical)) {
          internalPlaybackActionDepth += 1;
          try { folium?.playback?.pause?.(); } catch { /* 旧歌已停不下来也继续新流程 */ } finally {
            internalPlaybackActionDepth = Math.max(0, internalPlaybackActionDepth - 1);
          }
          guestPlaybackObservedPlaying = false;
        }
      }
      return true;
    };
    const promise = (async () => {
      let result;
      try {
        result = await matcher.resolveSong(canonical);
      } catch (error) {
        result = { status: 'error', error: codeOf(error) || 'resolve-failed' };
      }
      if (bailIfStale()) return;
      if (!result || result.status !== 'matched' || !result.song || result.song.ref === null
        || result.song.ref === undefined || result.song.ref === '') {
        const error = result?.error || (result?.status === 'unmatched' ? 'unmatched' : 'match-failed');
        setMatchState(key, {
          status: 'unmatched',
          canonical,
          provider: '',
          title: canonical.title,
          artist: canonical.artist,
          error,
        });
        armGuestRetry(key);
        return;
      }
      matchedSong = result.song;
      let matchedProvider = String(result.provider || matchedSong.source || '');
      let how = String(result.how || 'search');
      let score = Number(result.score) || 0;
      let played = await tryPlayMatchedSong(matchedSong);
      if (bailIfStale()) return;
      if (!played && how !== 'manual') {
        // 同一来源的 ref 播不出来时，换掉来源再搜一次。
        matcher.clearCache?.(key);
        let retry = null;
        try {
          retry = await matcher.resolveSong(canonical, { excludeProviders: matchedProvider ? [matchedProvider] : [] });
        } catch (error) {
          retry = { status: 'error', error: codeOf(error) || 'resolve-failed' };
        }
        if (bailIfStale()) return;
        if (retry?.status === 'matched' && retry.song && retry.song.ref !== null && retry.song.ref !== undefined && retry.song.ref !== '') {
          matchedSong = retry.song;
          matchedProvider = String(retry.provider || matchedSong.source || '');
          how = String(retry.how || 'search');
          score = Number(retry.score) || 0;
          played = await tryPlayMatchedSong(matchedSong);
        }
        if (bailIfStale()) return;
      }
      if (!played) {
        setMatchState(key, {
          status: 'unmatched',
          canonical,
          provider: matchedProvider,
          title: canonical.title,
          artist: canonical.artist,
          error: 'play-failed',
          score,
          how,
        });
        armGuestRetry(key);
        return;
      }
      const gotSong = await waitForLocalSong(canonical, matchedSong, 5000, isStale);
      if (bailIfStale()) return;
      if (!gotSong) {
        setMatchState(key, {
          status: 'unmatched',
          canonical,
          provider: matchedProvider,
          title: canonical.title,
          artist: canonical.artist,
          error: 'song-not-started',
          score,
          how,
        });
        armGuestRetry(key);
        return;
      }
      appliedSongKey = key;
      appliedRef = matchedSong.ref ?? null;
      appliedCanonical = canonical;
      appliedLocalSong = matchedSong;
      appliedProvider = matchedProvider;
      localMismatchSince = 0;
      const finalStatus = how === 'manual' ? 'manual' : 'matched';
      setMatchState(key, {
        status: finalStatus,
        canonical,
        provider: matchedProvider,
        title: canonical.title,
        artist: canonical.artist,
        error: '',
        score,
        how,
      }, { emit: false });
      applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: true });
      notify();
    })();
    pendingFollow = { key, promise, startedAt: now() };
    try {
      await promise;
    } finally {
      if (pendingFollow && pendingFollow.promise === promise) pendingFollow = null;
    }
  };

  const triggerGuestTarget = () => {
    if (disposed || !started || role !== 'guest' || !room) return;
    startGuestTicker();
    const canonical = syncTarget?.song || null;
    const key = canonical ? songKey(canonical) : '';
    if (!key) {
      // 房间没有可跟随的在线歌曲：如果本地还在放上一首跟随的歌，先暂停而不是让它继续放。
      pauseLocalIfFollowing();
      if (appliedSongKey || pendingFollow) {
        followGeneration += 1;
        pendingFollow = null;
        resetGuestApplied();
      } else {
        resetGuestRetry();
      }
      lastDriftMs = 0;
      localMismatchSince = 0;
      return;
    }
    const keyChanged = Boolean((appliedSongKey && appliedSongKey !== key)
      || (pendingFollow && pendingFollow.key !== key));
    if (keyChanged) {
      pauseLocalIfFollowing();
      followGeneration += 1;
      pendingFollow = null;
      resetGuestApplied();
    } else if (guestRetry.key && guestRetry.key !== key) {
      resetGuestRetry();
    }
    // 目标变化/收到新锚点时都尝试拉取房间歌词；即使 lyricsMeta 缺失或不匹配也问一次（带缓存与退避）。
    void ensureRoomLyrics(key);
    if (pendingFollow && pendingFollow.key === key) return;
    const applied = appliedSongKey === key && matchesAppliedSong(getLocalState()?.song);
    if (!applied) {
      void ensureMatchAndFollow({ canonical, key, force: true });
      return;
    }
    applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: false });
  };

  const maybeRetryGuestMatch = (canonical, key) => {
    const current = now();
    if (guestRetry.key !== key) guestRetry = { key, attempts: 0, nextAt: current + UNMATCHED_RETRY_MS };
    if (current < guestRetry.nextAt) return false;
    guestRetry.attempts += 1;
    const delay = Math.min(UNMATCHED_RETRY_MS * (2 ** guestRetry.attempts), UNMATCHED_RETRY_MS * 2);
    guestRetry.nextAt = current + delay;
    lastFollowAttemptAt = current;
    void ensureMatchAndFollow({ canonical, key, force: true });
    return true;
  };

  const guestTick = () => {
    if (disposed || !started || role !== 'guest' || !room) return;
    const canonical = syncTarget?.song || null;
    const key = canonical ? songKey(canonical) : '';
    if (!key) {
      if (guestLocalPaused) resetGuestLocalPauseState();
      lastDriftMs = 0;
      localMismatchSince = 0;
      notify();
      return;
    }
    const stateInfo = matchStates.get(key);
    const status = stateInfo?.status || '';
    const matched = status === 'matched' || status === 'manual';
    const followPending = pendingFollow && pendingFollow.key === key;
    if (!matched) {
      lastDriftMs = 0;
      localMismatchSince = 0;
      if (followPending) {
        // 匹配请求卡死（宿主 promise 一直不返回）：取消并重新来一次。
        if (now() - (pendingFollow.startedAt || 0) > 15000) {
          followGeneration += 1;
          pendingFollow = null;
          lastFollowAttemptAt = now();
          void ensureMatchAndFollow({ canonical, key, force: true });
        }
      } else if (status === 'unmatched' || status === '' || status === 'searching') {
        maybeRetryGuestMatch(canonical, key);
      }
      notify();
      return;
    }
    if (followPending) {
      notify();
      return;
    }
    if (appliedSongKey !== key) {
      if (now() - lastFollowAttemptAt > 3000) {
        lastFollowAttemptAt = now();
        void ensureMatchAndFollow({ canonical, key });
      }
      notify();
      return;
    }
    const localState = getLocalState();
    if (!localState) {
      notify();
      return;
    }
    if (!matchesAppliedSong(localState.song)) {
      if (guestLocalPaused) resetGuestLocalPauseState();
      if (localMismatchSince === 0) localMismatchSince = now();
      if (now() - localMismatchSince >= 2000 && !pendingFollow && now() - lastFollowAttemptAt >= 2000) {
        localMismatchSince = now();
        lastFollowAttemptAt = now();
        void ensureMatchAndFollow({ canonical, key, force: true });
      }
      notify();
      return;
    }
    localMismatchSince = 0;
    if (guestLocalPaused) {
      // 本地暂停只影响这台设备：不 seek、不 play，等用户自己点播放或房间换歌。
      if (normalizePlaybackState(localState.state) === 'playing' && isAppliedGuestSong(localState.song)) {
        resumeGuestLocalPause();
      } else {
        refreshGuestDrift(localState);
      }
      notify();
      return;
    }
    if (normalizePlaybackState(localState.state) === 'playing' && isAppliedGuestSong(localState.song)) {
      guestPlaybackObservedPlaying = true;
    } else if (maybeEnterGuestLocalPause(localState)) {
      notify();
      return;
    }
    applyGuestPlayback({ threshold: DRIFT_SEEK_THRESHOLD, applyLoop: false, forceSeek: false });
    notify();
  };

  const startGuestTicker = () => {
    if (guestTicker !== null || disposed || !started) return;
    guestTicker = setInterval(guestTick, GUEST_TICK_MS);
  };

  const stopGuestTicker = () => {
    if (guestTicker !== null) {
      clearInterval(guestTicker);
      guestTicker = null;
    }
  };

  // ---------------------------------------------------------------- 歌词上传（房主）

  const clearLyricsUploadTimer = () => {
    if (lyricsUploadTimer !== null) {
      clearTimeout(lyricsUploadTimer);
      lyricsUploadTimer = null;
    }
    pendingLyricsUpload = null;
  };

  const uploadLyricsNow = async (pending) => {
    const scope = lifecycle;
    if (disposed || !started || role !== 'host' || !room) return;
    const localCanonical = canonicalOfOnline(getLocalState()?.song);
    let key = String(pending?.eventKey || '');
    if (key && localCanonical && songKey(localCanonical) !== key) return; // 迟到的上一首歌词
    if (!key) {
      key = localCanonical ? songKey(localCanonical) : '';
    }
    if (!key) return;
    let rawLines = pending?.lines;
    if (!Array.isArray(rawLines)) {
      try {
        rawLines = typeof folium?.lyrics?.getLines === 'function' ? (folium.lyrics.getLines() ?? []) : [];
      } catch (error) {
        logWarn('lyrics unavailable for upload', error);
        return;
      }
    }
    if (!Array.isArray(rawLines) || rawLines.length === 0) return;
    let serialized = serializeLyrics(rawLines);
    if (serialized.length === 0) return;
    if (serialized.length > LYRICS_MAX_LINES) serialized = serialized.slice(0, LYRICS_MAX_LINES);
    const chunks = chunkLines(serialized, LYRICS_CHUNK_BYTES);
    if (chunks.length === 0) return;
    let sendChunks = chunks;
    if (chunks.length > LYRICS_MAX_CHUNKS) {
      logWarn(`lyrics need ${chunks.length} chunks (max ${LYRICS_MAX_CHUNKS}); sending the first ${LYRICS_MAX_CHUNKS}`);
      sendChunks = chunks.slice(0, LYRICS_MAX_CHUNKS);
    }
    if (typeof folium?.rpc?.call !== 'function') return;
    const chunkCount = sendChunks.length;
    for (let index = 0; index < chunkCount; index += 1) {
      if (disposed || scope !== lifecycle || !started || role !== 'host' || !room) return;
      const result = await rpcSend('together.lyrics.push', {
        songKey: key,
        chunkIndex: index,
        chunkCount,
        lines: sendChunks[index],
      });
      if (result === null) return;
      if (result && typeof result === 'object' && result.ok === false) {
        logWarn(`lyrics.push failed: ${result.error || 'unknown'}`);
        return;
      }
    }
  };

  const scheduleLyricsUpload = ({ lines = null, eventKey = '', delay = LYRICS_UPLOAD_DEBOUNCE_MS } = {}) => {
    if (disposed || !started || role !== 'host' || !room) return;
    pendingLyricsUpload = {
      lines: Array.isArray(lines) ? lines : null,
      eventKey: typeof eventKey === 'string' ? eventKey : '',
    };
    if (lyricsUploadTimer !== null) clearTimeout(lyricsUploadTimer);
    lyricsUploadTimer = setTimeout(() => {
      lyricsUploadTimer = null;
      const pending = pendingLyricsUpload;
      pendingLyricsUpload = null;
      void uploadLyricsNow(pending);
    }, Math.max(0, delay));
  };

  const handleLyricsLoaded = (fields) => {
    const eventSong = fields.song && typeof fields.song === 'object' ? fields.song : null;
    const rawLines = Array.isArray(fields.lines) ? fields.lines : null;
    const eventCanonical = canonicalOfOnline(eventSong);
    const eventKey = eventCanonical ? songKey(eventCanonical) : '';
    if (rawLines) {
      if (eventKey) cacheLocalLyrics(eventKey, rawLines);
      if (role === 'guest' && appliedSongKey) {
        const matchesApplied = eventKey === appliedSongKey
          || (eventSong && localSongMatchesRaw(eventSong, appliedLocalSong, appliedCanonical))
          || (!eventSong && localSongMatchesRaw(getLocalState()?.song, appliedLocalSong, appliedCanonical));
        if (matchesApplied) cacheLocalLyrics(appliedSongKey, rawLines);
      }
    }
    if (role === 'host' && room) {
      const canonical = eventCanonical || canonicalOfOnline(getLocalState()?.song);
      const key = canonical ? songKey(canonical) : eventKey;
      scheduleLyricsUpload({ lines: rawLines, eventKey: key, delay: LYRICS_UPLOAD_DEBOUNCE_MS });
    }
    notify();
  };

  // ---------------------------------------------------------------- 队列读取与替换

  const readLocalQueue = ({ maxItems = QUEUE_MAX } = {}) => {
    const playback = folium?.playback;
    if (typeof playback?.getQueue !== 'function') return { ok: false, error: 'queue-unavailable', items: [], page: null };
    const items = [];
    const seenIndexes = new Set();
    let version = null;
    let length = 0;
    let offset = 0;
    let attempts = 0;
    let page = null;
    try {
      while (items.length < maxItems && attempts < 5) {
        attempts += 1;
        const limit = Math.min(QUEUE_PAGE_LIMIT, Math.max(1, maxItems - items.length));
        const current = playback.getQueue({ offset, limit });
        if (!current || typeof current !== 'object') break;
        if (page === null) page = current;
        const kind = current.kind ?? 'queue';
        if (kind !== 'queue') return { ok: false, error: 'not-queue', kind, items: [], page: current };
        const currentVersion = String(current.version ?? '');
        if (version === null) version = currentVersion;
        else if (currentVersion !== version) break;
        const currentItems = Array.isArray(current.items) ? current.items : [];
        length = Number.isFinite(Number(current.length)) ? Math.max(Number(current.length), items.length + currentItems.length) : items.length + currentItems.length;
        let added = 0;
        let lastIndex = offset - 1;
        currentItems.forEach((item, positionInPage) => {
          const index = Number.isFinite(Number(item?.index)) ? Number(item.index) : offset + positionInPage;
          lastIndex = index;
          if (seenIndexes.has(index)) return;
          seenIndexes.add(index);
          if (items.length < maxItems) {
            items.push(item);
            added += 1;
          }
        });
        if (added === 0 || items.length >= length || currentItems.length === 0) break;
        offset = Math.max(offset + currentItems.length, lastIndex + 1);
      }
    } catch (error) {
      logWarn('queue unavailable', error);
      return { ok: false, error: 'queue-unavailable', items: [], page: null };
    }
    if (page === null) return { ok: false, error: 'queue-unavailable', items: [], page: null };
    return {
      ok: true,
      items: items.slice(0, maxItems),
      length: length || items.length,
      kind: 'queue',
      version: version ?? '',
      page,
    };
  };

  const isReplaceSuccess = (result) => Boolean(
    result === undefined
    || result === true
    || (result && typeof result === 'object' && (result.status === 'replaced' || result.replaced === true || result.ok === true)),
  );

  const replaceLocalQueueOnce = async (songs) => {
    const playback = folium?.playback;
    if (!playback || typeof playback.replaceQueue !== 'function') return { status: 'error', error: 'replace-unavailable' };
    if (typeof playback.getQueue !== 'function') return { status: 'error', error: 'queue-unavailable' };
    let page;
    try {
      page = playback.getQueue({ offset: 0, limit: QUEUE_PAGE_LIMIT });
    } catch (error) {
      logWarn('could not read queue before replaceQueue', error);
      return { status: 'error', error: 'queue-unavailable' };
    }
    if (!page || typeof page !== 'object') return { status: 'error', error: 'queue-unavailable' };
    const expectedVersion = String(page.version ?? '');
    let result;
    internalSongChangeDepth += 1;
    try {
      result = await playback.replaceQueue(songs.slice(), { expectedVersion });
    } catch (error) {
      const code = codeOf(error);
      if (code === 'rate-limited') {
        const retryAfter = Number(error?.retryAfterMs);
        return {
          status: 'refused',
          reason: 'rate-limited',
          retryAfterMs: Number.isFinite(retryAfter) ? retryAfter : null,
          index: null,
          version: String(page.version ?? ''),
        };
      }
      logWarn('replaceQueue failed', error);
      return { status: 'error', error: code || 'replace-failed' };
    } finally {
      internalSongChangeDepth = Math.max(0, internalSongChangeDepth - 1);
      const stateSong = result !== undefined ? getLocalState()?.song : null;
      if (stateSong && typeof stateSong === 'object') rememberInternalLocalSong(stateSong);
    }
    if (isReplaceSuccess(result)) return { status: 'replaced', result, expectedVersion };
    const reason = String(result?.reason ?? result?.error ?? '') || 'unknown';
    return {
      status: 'refused',
      reason,
      index: Number.isInteger(result?.index) ? result.index : null,
      retryAfterMs: Number.isFinite(Number(result?.retryAfterMs)) ? Number(result.retryAfterMs) : null,
      version: String(result?.version ?? ''),
    };
  };

  const queuePayloadInfo = (source) => {
    if (!source || typeof source !== 'object') return { present: false, partial: true, items: null };
    const raw = source.queue !== undefined ? source.queue : (source.queueItems !== undefined ? source.queueItems : undefined);
    if (raw === undefined || raw === null) return { present: false, partial: true, items: null };
    let items = null;
    let container = source;
    if (Array.isArray(raw)) {
      items = raw;
    } else if (raw && typeof raw === 'object') {
      container = raw;
      if (Array.isArray(raw.items)) items = raw.items;
      else if (Array.isArray(raw.queue)) items = raw.queue;
    }
    if (!Array.isArray(items)) return { present: false, partial: true, items: null };
    const declared = Number(container.queueCount ?? container.count ?? source.queueCount ?? source.queueTotal);
    const partial = container.queuePartial === true || container.partial === true
      || source.queuePartial === true || source.partialQueue === true
      || (Number.isFinite(declared) && declared > items.length);
    return { present: true, partial, items };
  };

  const roomQueueCanonicalSongs = () => queue
    .map((item) => sanitizeCanonicalSong(item?.song))
    .filter(Boolean)
    .slice(0, QUEUE_MAX);

  const roomQueueSignatureOf = (list) => (Array.isArray(list) ? list : [])
    .map((item) => sanitizeCanonicalSong(item?.song))
    .filter(Boolean)
    .slice(0, QUEUE_MAX)
    .map(songKey)
    .join('\n');

  const roomQueueSignature = () => roomQueueCanonicalSongs().map(songKey).join('\n');
  const localOnlineSignature = (items) => (Array.isArray(items) ? items : [])
    .map((item) => onlineSongKeyOf(item?.song))
    .filter(Boolean)
    .join('\n');

  const scheduleMirrorRetry = (ms) => {
    if (disposed || !started || !inTogetherRoom()) return;
    if (mirrorRetryTimer !== null) return;
    mirrorRetryTimer = setTimeout(() => {
      mirrorRetryTimer = null;
      if (disposed || !started || !inTogetherRoom()) return;
      void runMirrorQueue();
    }, Math.max(20, ms));
  };

  const scheduleMirrorQueue = (delayMs = MIRROR_DEBOUNCE_MS) => {
    if (disposed || !started || !inTogetherRoom()) return;
    if (mirrorTimer !== null) return;
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      if (disposed || !started || !inTogetherRoom()) return;
      void runMirrorQueue();
    }, Math.max(0, delayMs));
  };

  const bumpMirrorAttempts = (signature) => {
    if (mirrorAttemptState.signature !== signature) mirrorAttemptState = { signature, count: 0 };
    mirrorAttemptState.count += 1;
    return mirrorAttemptState.count;
  };

  const runMirrorQueue = async () => {
    if (disposed || !started || !inTogetherRoom()) return;
    if (mirrorRunning) {
      mirrorRerun = true;
      return;
    }
    const playback = folium?.playback;
    if (typeof playback?.replaceQueue !== 'function' || typeof playback?.getQueue !== 'function') {
      if (mirrorLastError !== 'queue-permission') logWarn('mirrorQueue needs playback.getQueue/replaceQueue (playback.queue permission)');
      mirrorLastError = 'queue-permission';
      mirrorUnresolved = [];
      notify();
      return;
    }
    mirrorRunning = true;
    const scope = lifecycle;
    const scopeRole = role;
    const roomId = room.id;
    try {
      const canonicalSongs = roomQueueCanonicalSongs();
      const roomSignature = canonicalSongs.map(songKey).join('\n');
      if (!queueComplete) {
        // 队列快照不完整：绝不用它覆盖本地播放队列。
        mirrorPending = false;
        return;
      }
      if (canonicalSongs.length === 0) {
        // 房间队列为空时不清空本地已有的队列（显式导入/本地推送才会改变房间队列）。
        mirrorUnresolved = [];
        mirrorLastError = '';
        mirrorPending = false;
        return;
      }
      const before = readLocalQueue({ maxItems: QUEUE_MAX });
      if (before.ok && localOnlineSignature(before.items) === roomSignature) {
        mirrorUnresolved = [];
        mirrorLastError = '';
        mirrorAttemptState = { signature: roomSignature, count: 0 };
        mirrorPending = false;
        return;
      }
      mirrorPending = true;
      if (mirrorAttemptState.signature !== roomSignature) {
        mirrorAttemptState = { signature: roomSignature, count: 0 };
        mirrorSkipKeys = new Set();
      }
      notify();
      const targets = canonicalSongs.filter((canonical) => !mirrorSkipKeys.has(songKey(canonical)));
      const resolvedSongs = [];
      const unresolved = [];
      for (const canonical of targets) {
        if (disposed || scope !== lifecycle || !started || role !== scopeRole || !room || room.id !== roomId) {
          mirrorPending = false;
          return;
        }
        let result;
        try {
          result = await matcher.resolveSong(canonical);
        } catch (error) {
          result = { status: 'error', error: codeOf(error) || 'resolve-failed' };
        }
        if (disposed || scope !== lifecycle || !started || role !== scopeRole || !room || room.id !== roomId) {
          mirrorPending = false;
          return;
        }
        if (result?.status === 'matched' && result.song && result.song.ref !== null
          && result.song.ref !== undefined && result.song.ref !== '') {
          resolvedSongs.push(result.song);
        } else {
          unresolved.push(canonical);
        }
      }
      mirrorUnresolved = unresolved.slice();
      if (roomQueueSignature() !== roomSignature) {
        mirrorPending = false;
        scheduleMirrorQueue(20, 'queue-changed');
        return;
      }
      const fresh = readLocalQueue({ maxItems: QUEUE_MAX });
      if (fresh.ok && localOnlineSignature(fresh.items) === roomSignature) {
        mirrorPending = false;
        mirrorLastError = '';
        mirrorAttemptState = { signature: roomSignature, count: 0 };
        notify();
        return;
      }
      if (targets.length > 0 && resolvedSongs.length === 0) {
        mirrorPending = false;
        mirrorLastError = unresolved.length ? 'unmatched' : '';
        notify();
        return;
      }
      hostQueueSuppressUntil = now() + HOST_QUEUE_SUPPRESS_MS;
      const result = await replaceLocalQueueOnce(resolvedSongs);
      if (disposed || scope !== lifecycle || !started || role !== scopeRole || !room || room.id !== roomId) {
        mirrorPending = false;
        return;
      }
      mirrorPending = false;
      if (result.status === 'replaced') {
        mirrorUnresolved = unresolved.slice();
        mirrorLastError = '';
        mirrorAttemptState = { signature: roomSignature, count: 0 };
        mirrorRetryWaitingForQueue = false;
        if (mirrorRetryTimer !== null) {
          clearTimeout(mirrorRetryTimer);
          mirrorRetryTimer = null;
        }
        notify();
        if (roomQueueSignature() !== roomSignature) scheduleMirrorQueue(30, 'queue-changed');
        return;
      }
      if (result.status === 'refused') {
        const reason = result.reason || 'unknown';
        if (reason === 'rate-limited') {
          if (bumpMirrorAttempts(roomSignature) <= MIRROR_MAX_ATTEMPTS) {
            const waitMs = Math.min(Math.max(Number(result.retryAfterMs) || 800, 20), 5000);
            mirrorLastError = reason;
            mirrorRetryWaitingForQueue = false;
            notify();
            scheduleMirrorRetry(waitMs);
            return;
          }
        } else if (reason === 'stale-version') {
          if (bumpMirrorAttempts(roomSignature) <= MIRROR_STALE_ATTEMPTS) {
            mirrorLastError = reason;
            notify();
            scheduleMirrorRetry(60);
            return;
          }
        } else if (reason === 'stale-ref') {
          const index = result.index;
          if (Number.isInteger(index) && index >= 0 && index < resolvedSongs.length) {
            const staleKey = songKey(resolvedSongs[index]);
            if (staleKey) matcher.clearCache?.(staleKey);
          } else {
            matcher.clearCache?.();
          }
          if (bumpMirrorAttempts(roomSignature) <= MIRROR_STALE_ATTEMPTS) {
            mirrorLastError = reason;
            notify();
            scheduleMirrorRetry(60);
            return;
          }
        } else if (reason === 'not-queueable') {
          const index = result.index;
          if (Number.isInteger(index) && index >= 0 && index < resolvedSongs.length) {
            const badKey = songKey(resolvedSongs[index]);
            if (badKey) mirrorSkipKeys.add(badKey);
          }
          if (bumpMirrorAttempts(roomSignature) <= MIRROR_STALE_ATTEMPTS) {
            mirrorLastError = reason;
            notify();
            scheduleMirrorRetry(60);
            return;
          }
        } else {
          // transition / stage / 未知原因都当作暂时性冲突：等队列事件或 800ms 后重试。
          if (bumpMirrorAttempts(roomSignature) <= MIRROR_MAX_ATTEMPTS) {
            mirrorLastError = reason;
            mirrorRetryWaitingForQueue = reason === 'transition' || reason === 'stage';
            notify();
            scheduleMirrorRetry(800);
            return;
          }
        }
        mirrorLastError = reason;
        mirrorRetryWaitingForQueue = false;
        notify();
        return;
      }
      if (bumpMirrorAttempts(roomSignature) <= 3) {
        mirrorLastError = result.error || 'replace-failed';
        notify();
        scheduleMirrorRetry(1000);
        return;
      }
      mirrorLastError = result.error || 'replace-failed';
      notify();
    } finally {
      mirrorRunning = false;
      mirrorPending = false;
      if (mirrorRerun) {
        mirrorRerun = false;
        scheduleMirrorQueue(20, 'rerun');
      }
    }
  };

  const scheduleLocalQueueToRoom = (delayMs = LOCAL_QUEUE_PUSH_DEBOUNCE_MS, ignoreSuppress = false) => {
    if (disposed || !started || !canPushLocalQueue()) return;
    if (localQueuePushTimer !== null) clearTimeout(localQueuePushTimer);
    localQueuePushTimer = setTimeout(() => {
      localQueuePushTimer = null;
      if (disposed || !started || !canPushLocalQueue()) return;
      void sendLocalQueueToRoom({ ignoreSuppress });
    }, Math.max(0, delayMs));
  };

  const sendLocalQueueToRoom = async ({ ignoreSuppress = false } = {}) => {
    if (disposed || !started || !canPushLocalQueue()) return;
    if (localQueuePushRunning) {
      localQueuePushRerun = true;
      return;
    }
    const scope = lifecycle;
    localQueuePushRunning = true;
    try {
      const read = readLocalQueue({ maxItems: QUEUE_MAX });
      if (!read.ok) return;
      if (!ignoreSuppress && now() < hostQueueSuppressUntil) {
        scheduleLocalQueueToRoom((hostQueueSuppressUntil - now()) + 40);
        return;
      }
      const songs = [];
      let skipped = 0;
      for (const item of read.items.slice(0, QUEUE_MAX)) {
        const canonical = canonicalOfOnline(item?.song);
        if (canonical) songs.push(canonical);
        else skipped += 1;
      }
      queueMirrorSkippedLocal = skipped;
      const signature = songs.map(songKey).join('\n');
      if (signature === roomQueueSignature()) return;
      if (songs.length === 0) {
        // 本地队列全是本地歌曲：不能把房间里的在线队列清空。
        notify();
        return;
      }
      if (lastLocalPush.signature === signature && now() - lastLocalPush.at < 5000) return;
      lastLocalPush = { signature, at: now() };
      try {
        const result = await callRpc('together.queue.replace', { songs });
        if (result && typeof result === 'object' && result.ok === false) {
          logWarn(`queue.replace refused: ${result.error || 'unknown'}`);
          lastLocalPush = { signature: '', at: 0 };
        }
      } catch (error) {
        logWarn('queue.replace failed', error);
        lastLocalPush = { signature: '', at: 0 };
      }
      if (scope !== lifecycle || disposed) return;
      notify();
    } finally {
      localQueuePushRunning = false;
      if (localQueuePushRerun) {
        localQueuePushRerun = false;
        scheduleLocalQueueToRoom(150);
      }
    }
  };

  const mapLimit = async (items, limit, worker) => {
    const results = new Array(items.length);
    let nextIndex = 0;
    const count = Math.min(Math.max(1, limit), items.length);
    const runners = Array.from({ length: count }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index], index);
      }
    });
    await Promise.all(runners);
    return results;
  };

  const importCurrentQueue = async () => {
    const read = readLocalQueue({ maxItems: QUEUE_MAX });
    if (!read.ok) {
      return {
        songs: [],
        skipped: 0,
        total: 0,
        error: read.error || 'queue-unavailable',
        ...(read.kind ? { kind: read.kind } : {}),
      };
    }
    const items = read.items.slice(0, QUEUE_MAX);
    const songs = [];
    let skipped = 0;
    for (const item of items) {
      const canonical = canonicalOfOnline(item?.song);
      if (canonical) songs.push(canonical);
      else skipped += 1;
    }
    return { songs, skipped, total: items.length, queueLength: read.length };
  };

  const applyRoomQueueToFolia = async () => {
    if (disposed) return { total: 0, resolved: 0, failed: [], error: 'disposed' };
    const items = queue.slice(0, QUEUE_MAX);
    const total = items.length;
    if (total === 0) return { total: 0, resolved: 0, failed: [] };
    const failed = [];
    const targets = items.map((item) => ({ item, canonical: sanitizeCanonicalSong(item?.song) }));
    const resolvedList = await mapLimit(targets, 4, async (target) => {
      if (!target.canonical) return { canonical: null, source: target.item?.song ?? null, error: 'invalid-song' };
      let result;
      try {
        result = await matcher.resolveSong(target.canonical);
      } catch (error) {
        result = { status: 'error', error: codeOf(error) || 'resolve-failed' };
      }
      if (result?.status === 'matched' && result.song && result.song.ref !== null
        && result.song.ref !== undefined && result.song.ref !== '') {
        return { canonical: target.canonical, song: result.song };
      }
      return { canonical: target.canonical, error: result?.error || (result?.status === 'error' ? 'error' : 'unmatched') };
    });
    const songs = [];
    for (const entry of resolvedList) {
      if (entry.song) songs.push(entry.song);
      else failed.push({ song: entry.canonical || entry.source, reason: entry.error || 'unmatched' });
    }
    const matchedCount = songs.length;
    if (matchedCount === 0) return { total, resolved: 0, failed, error: 'none-resolved' };
    let attempts = 0;
    let applied = false;
    let lastError = '';
    while (attempts < 5 && !disposed) {
      attempts += 1;
      if (songs.length === 0) break;
      const result = await replaceLocalQueueOnce(songs);
      if (result.status === 'replaced') {
        applied = true;
        break;
      }
      if (result.status === 'refused') {
        lastError = result.reason || 'refused';
        if (result.reason === 'rate-limited') {
          await sleep(Math.min(Math.max(Number(result.retryAfterMs) || 1000, 20), 5000));
          continue;
        }
        if (result.reason === 'transition' || result.reason === 'stage') {
          await sleep(800);
          continue;
        }
        if (result.reason === 'stale-version') {
          await sleep(100);
          continue;
        }
        if (result.reason === 'not-queueable' && Number.isInteger(result.index)
          && result.index >= 0 && result.index < songs.length) {
          const [removed] = songs.splice(result.index, 1);
          failed.push({ song: sanitizeCanonicalSong(removed) || removed, reason: 'not-queueable' });
          continue;
        }
        if (result.reason === 'stale-ref' && Number.isInteger(result.index)
          && result.index >= 0 && result.index < songs.length) {
          const canonical = sanitizeCanonicalSong(songs[result.index]);
          let retry = null;
          if (canonical) {
            matcher.clearCache?.(songKey(canonical));
            try { retry = await matcher.resolveSong(canonical); } catch (error) {
              retry = { status: 'error', error: codeOf(error) || 'resolve-failed' };
            }
          }
          if (retry?.status === 'matched' && retry.song && retry.song.ref !== null
            && retry.song.ref !== undefined && retry.song.ref !== '') {
            songs[result.index] = retry.song;
            continue;
          }
          const [removed] = songs.splice(result.index, 1);
          failed.push({ song: canonical || sanitizeCanonicalSong(removed) || removed, reason: 'stale-ref' });
          continue;
        }
        break;
      }
      lastError = result.error || 'replace-failed';
      if (lastError === 'network' || lastError === 'rate-limited') {
        await sleep(1000);
        continue;
      }
      break;
    }
    if (!applied && songs.length === 0) {
      return { total, resolved: 0, failed, applied: false, error: lastError || 'none-resolved' };
    }
    return {
      total,
      resolved: applied ? songs.length : matchedCount,
      failed,
      applied,
      ...(applied ? {} : { error: lastError || 'replace-refused', reason: lastError || '' }),
    };
  };

  // ---------------------------------------------------------------- 房主锚点与命令

  const pushAnchor = ({ force = false, periodic = false } = {}) => {
    if (disposed || !started || role !== 'host' || !room) return null;
    const playback = folium?.playback;
    if (!playback || typeof playback.getState !== 'function') return null;
    const state = getLocalState();
    if (!state) return null;
    const song = canonicalOfOnline(state.song);
    let loopMode = 'off';
    try {
      if (typeof playback.getLoopMode === 'function') loopMode = normalizeLoopMode(playback.getLoopMode());
      else if (state.loopMode) loopMode = normalizeLoopMode(state.loopMode);
    } catch (error) {
      logWarn('getLoopMode failed', error);
    }
    const anchor = {
      song,
      state: normalizePlaybackState(state.state),
      position: finiteNonNegative(state.position),
      duration: finiteNonNegative(state.duration),
      loopMode,
    };
    const signature = `${song ? songKey(song) : ''}|${anchor.state}|${anchor.loopMode}|${Math.round(anchor.position * 10)}`;
    if (!force) {
      if (periodic) {
        if (signature === lastAnchor.signature) {
          if (!(anchor.state === 'playing' && song)) return null;
        }
      } else if (signature === lastAnchor.signature) {
        return null;
      }
    }
    lastAnchor.signature = signature;
    lastAnchor.at = now();
    // 先在本地记一份：房主转成员或面板显示时能立刻有目标，服务端回播后会带真实 seq 覆盖。
    const optimistic = {
      ...anchor,
      seq: syncTarget?.seq ?? roomPlayback?.seq ?? 0,
      at: now(),
      serverTime: now(),
    };
    roomPlayback = optimistic;
    if (role === 'host') {
      syncTarget = {
        song: anchor.song,
        state: anchor.state,
        position: anchor.position,
        duration: anchor.duration,
        loopMode: anchor.loopMode,
        seq: optimistic.seq,
        receivedAt: now(),
        serverTime: optimistic.serverTime,
        at: optimistic.at,
      };
    }
    void rpcSend('together.playback.anchor', anchor).then((result) => {
      if (result && typeof result === 'object' && result.ok === false) {
        logWarn(`playback.anchor refused: ${result.error || 'unknown'}`);
      }
    });
    return anchor;
  };

  const scheduleAnchorPush = ({ force = false, delay = ANCHOR_DEBOUNCE_MS } = {}) => {
    if (disposed || !started || role !== 'host' || !room) return;
    anchorPushForce = anchorPushForce || force;
    if (anchorPushTimer !== null) return;
    anchorPushTimer = setTimeout(() => {
      anchorPushTimer = null;
      const forced = anchorPushForce;
      anchorPushForce = false;
      void pushAnchor({ force: forced });
    }, Math.max(0, delay));
  };

  const handleAnchorUpdate = (rawAnchor) => {
    if (rawAnchor === null || rawAnchor === undefined) {
      if (role === 'guest') pauseLocalIfFollowing();
      roomPlayback = null;
      syncTarget = null;
      lyricsMeta = null;
      if (role === 'guest') {
        followGeneration += 1;
        pendingFollow = null;
        resetGuestApplied();
        resetGuestRetry();
        lastDriftMs = 0;
      }
      return;
    }
    const anchor = setSyncTargetFromAnchor(rawAnchor);
    if (!anchor) return;
    const targetKey = role === 'host' ? currentTargetKey() : (syncTarget?.song ? songKey(syncTarget.song) : '');
    if (lyricsMeta && (!targetKey || lyricsMeta.songKey !== targetKey)) lyricsMeta = null;
    if (role === 'guest') {
      resetGuestRetry(); // 新锚点重置未匹配退避
      triggerGuestTarget({ reason: 'anchor' });
    }
  };

  const executeHostCommand = async (command) => {
    const playback = folium?.playback;
    if (!playback) return { ok: false, error: 'playback-unavailable' };
    const action = String(command?.action ?? '');
    switch (action) {
      case 'play':
        if (typeof playback.play !== 'function') return { ok: false, error: 'unsupported' };
        playback.play();
        scheduleAnchorPush({ delay: 30 });
        return { ok: true };
      case 'pause':
        if (typeof playback.pause !== 'function') return { ok: false, error: 'unsupported' };
        playback.pause();
        scheduleAnchorPush({ delay: 30 });
        return { ok: true };
      case 'seek': {
        const position = Number(command?.position);
        if (!Number.isFinite(position)) return { ok: false, error: 'invalid-position' };
        if (typeof playback.seek !== 'function') return { ok: false, error: 'unsupported' };
        playback.seek(Math.max(0, position));
        scheduleAnchorPush({ delay: 30 });
        return { ok: true };
      }
      case 'next':
        if (typeof playback.next !== 'function') return { ok: false, error: 'unsupported' };
        playback.next();
        scheduleAnchorPush({ delay: 60 });
        return { ok: true };
      case 'previous':
        if (typeof playback.previous !== 'function') return { ok: false, error: 'unsupported' };
        playback.previous();
        scheduleAnchorPush({ delay: 60 });
        return { ok: true };
      case 'loop': {
        const mode = normalizeLoopMode(command?.mode);
        if (typeof playback.setLoopMode !== 'function') return { ok: false, error: 'unsupported' };
        playback.setLoopMode(mode);
        scheduleAnchorPush({ delay: 30 });
        return { ok: true };
      }
      case 'shuffle': {
        if (typeof playback.shuffleQueue !== 'function') return { ok: false, error: 'unsupported' };
        const shuffled = playback.shuffleQueue();
        if (shuffled === false) return { ok: false, error: 'shuffle-failed' };
        scheduleLocalQueueToRoom(150);
        return { ok: true };
      }
      case 'playQueue': {
        const itemId = command?.itemId;
        const item = queue.find((entry) => entry && (entry.id === itemId || String(entry.id) === String(itemId)));
        const canonical = item ? sanitizeCanonicalSong(item.song) : null;
        if (!canonical) return { ok: false, error: 'item-not-found' };
        const localRead = readLocalQueue({ maxItems: 500 });
        if (localRead.ok) {
          const foundIndex = localRead.items.findIndex((entry) => entry?.song
            && entry.song.source === canonical.source
            && entry.song.id !== null && entry.song.id !== undefined
            && String(entry.song.id) === String(canonical.id));
          if (foundIndex >= 0 && typeof playback.playQueueItem === 'function') {
            const entry = localRead.items[foundIndex];
            const index = Number.isFinite(Number(entry?.index)) ? Number(entry.index) : foundIndex;
            const ref = typeof entry?.song?.ref === 'string' && entry.song.ref ? entry.song.ref : undefined;
            try {
              const played = await playback.playQueueItem(index, ref);
              if (played !== false) {
                scheduleAnchorPush({ delay: 120 });
                return { ok: true };
              }
            } catch (error) {
              logWarn('playQueueItem failed', error);
            }
          }
        }
        let resolved;
        try {
          resolved = await matcher.resolveSong(canonical);
        } catch (error) {
          resolved = { status: 'error', error: codeOf(error) || 'resolve-failed' };
        }
        if (resolved?.status !== 'matched' || !resolved.song || resolved.song.ref === null
          || resolved.song.ref === undefined || resolved.song.ref === '') {
          return { ok: false, error: resolved?.error || 'unmatched' };
        }
        if (typeof playback.playSong !== 'function') return { ok: false, error: 'unsupported' };
        let played;
        try { played = await playback.playSong(resolved.song); } catch (error) {
          logWarn('playSong failed', error);
          played = false;
        }
        if (played === false) return { ok: false, error: 'play-failed' };
        scheduleAnchorPush({ delay: 150 });
        return { ok: true };
      }
      case 'playSong': {
        const canonical = sanitizeCanonicalSong(command?.song);
        if (!canonical) return { ok: false, error: 'invalid-song' };
        let resolved;
        try {
          resolved = await matcher.resolveSong(canonical);
        } catch (error) {
          resolved = { status: 'error', error: codeOf(error) || 'resolve-failed' };
        }
        if (resolved?.status !== 'matched' || !resolved.song || resolved.song.ref === null
          || resolved.song.ref === undefined || resolved.song.ref === '') {
          return { ok: false, error: resolved?.error || 'unmatched' };
        }
        if (typeof playback.playSong !== 'function') return { ok: false, error: 'unsupported' };
        let played;
        try { played = await playback.playSong(resolved.song); } catch (error) {
          logWarn('playSong failed', error);
          played = false;
        }
        if (played === false) return { ok: false, error: 'play-failed' };
        scheduleAnchorPush({ delay: 150 });
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown-action' };
    }
  };

  const handleCommandEvent = async (fields) => {
    const requestId = fields?.requestId ?? fields?.command?.requestId ?? null;
    const rawCommand = fields?.command && typeof fields.command === 'object' ? fields.command : fields;
    const command = {
      action: String(rawCommand?.action ?? rawCommand?.type ?? ''),
      itemId: rawCommand?.itemId,
      position: rawCommand?.position ?? rawCommand?.seconds,
      mode: rawCommand?.mode,
      song: rawCommand?.song,
    };
    const reply = (ok, error) => {
      if (requestId === null || requestId === undefined) return;
      const payload = { requestId, ok: ok === true };
      if (ok !== true) payload.error = String(error || 'failed');
      void rpcSend('together.execResult', payload);
    };
    if (disposed || !started || role !== 'host' || !room) {
      reply(false, 'not-host');
      return;
    }
    let result;
    try {
      result = await executeHostCommand(command);
    } catch (error) {
      logWarn(`command ${command.action} failed`, error);
      result = { ok: false, error: codeOf(error) || 'command-failed' };
    }
    if (disposed || !started || role !== 'host' || !room) {
      reply(false, 'not-host');
      return;
    }
    if (result?.ok === false) {
      reply(false, result.error);
      return;
    }
    reply(true);
    scheduleAnchorPush({ delay: 60 });
  };

  const sendPlaybackCommand = async (action, payload = {}) => {
    const act = String(action ?? '');
    const allowed = ['play', 'pause', 'seek', 'next', 'previous', 'loop', 'shuffle', 'playQueue', 'playSong'];
    if (!allowed.includes(act)) return { ok: false, error: 'invalid-action' };
    if (!room) return { ok: false, error: 'not-in-room' };
    const data = payload && typeof payload === 'object' ? { ...payload } : {};
    if (act === 'loop' && data.mode === undefined && data.value !== undefined) data.mode = data.value;
    if (role === 'host') {
      return executeHostCommand({ action: act, ...data });
    }
    const body = { action: act };
    for (const key of ['position', 'mode', 'itemId', 'song']) {
      if (data[key] !== undefined) body[key] = data[key];
    }
    try {
      const result = await callRpc('together.playback.command', body);
      return normalizeRpcResult(result);
    } catch (error) {
      // 当前 main 侧尚未注册 together.playback.command 时，队列点播仍可走已存在的 queue.play。
      if (act === 'playQueue' && body.itemId) {
        try {
          const fallback = await callRpc('together.queue.play', { itemId: body.itemId });
          return normalizeRpcResult(fallback);
        } catch (fallbackError) {
          logWarn('queue.play failed', fallbackError);
          return { ok: false, error: codeOf(fallbackError) || 'rpc-failed' };
        }
      }
      logWarn(`playback command ${act} failed`, error);
      return { ok: false, error: codeOf(error) || 'rpc-failed' };
    }
  };

  const setLoopMode = (mode) => sendPlaybackCommand('loop', { mode: normalizeLoopMode(mode) });

  const requestPlayback = (action, value) => {
    if (value && typeof value === 'object') return sendPlaybackCommand(action, value);
    if (value === undefined) return sendPlaybackCommand(action, {});
    if (action === 'seek') return sendPlaybackCommand(action, { position: value });
    if (action === 'loop') return sendPlaybackCommand(action, { mode: value });
    return sendPlaybackCommand(action, { value });
  };

  // ---------------------------------------------------------------- 搜索与手动匹配

  const readSearchProviders = () => {
    if (!omniHostAllowed()) return [];
    const list = listProvidersSafe();
    const mapped = [];
    for (const provider of list) {
      if (provider?.configured === false) continue;
      if (provider?.supports?.search === false) continue;
      const id = String(provider?.providerId ?? provider?.id ?? '');
      if (!id) continue;
      mapped.push({
        id,
        label: String(provider?.displayName ?? provider?.shortName ?? provider?.name ?? id),
        selected: provider?.selected === true,
      });
    }
    return mapped;
  };

  const listProvidersSafe = () => {
    if (!omniHostAllowed() || typeof folium?.omni?.listProviders !== 'function') return [];
    try {
      const list = folium.omni.listProviders();
      return Array.isArray(list) ? list : [];
    } catch (error) {
      logWarn('listProviders failed', error);
      return [];
    }
  };

  const searchSongs = async (query, providerId = undefined) => {
    const providers = readSearchProviders();
    const trimmed = String(query ?? '').trim();
    const pid = typeof providerId === 'string' && providerId.trim() ? providerId.trim() : '';
    if (!omniHostAllowed() || typeof folium?.omni?.searchSongs !== 'function') {
      return { searchId: '', providers, results: [], error: 'omni-unavailable' };
    }
    if (!trimmed) return { searchId: '', providers, results: [], error: 'empty-query' };
    const q = trimmed.slice(0, 200);
    let page;
    try {
      page = await folium.omni.searchSongs(q, { ...(pid ? { providerId: pid } : {}), limit: SEARCH_RESULT_LIMIT });
    } catch (error) {
      const code = codeOf(error) || 'search-failed';
      logWarn(`search failed: ${code}`, error);
      return { searchId: '', providers, results: [], error: code };
    }
    const items = Array.isArray(page?.items)
      ? page.items.slice(0, SEARCH_RESULT_LIMIT)
      : (Array.isArray(page?.results) ? page.results.slice(0, SEARCH_RESULT_LIMIT) : []);
    searchSeq += 1;
    const searchId = `s${Date.now().toString(36)}${searchSeq.toString(36)}`;
    searchCache.set(searchId, { songs: items, query: q, providerId: pid, at: now() });
    while (searchCache.size > SEARCH_CACHE_LIMIT) searchCache.delete(searchCache.keys().next().value);
    const results = items.map((song, index) => ({
      index,
      title: String(song?.title ?? ''),
      artist: String(song?.artist ?? ''),
      album: String(song?.album ?? ''),
      coverUrl: describeSongSafe(song)?.coverUrl ?? null,
      song,
    }));
    return { searchId, providers, results, error: '' };
  };

  const getManualSearch = async (query, providerId = undefined) => {
    let q = '';
    let pid = providerId;
    if (query && typeof query === 'object') {
      q = String(query.query ?? '').trim();
      if (!pid && query.providerId) pid = query.providerId;
    } else {
      q = String(query ?? '').trim();
    }
    if (!q) {
      const canonical = currentTargetCanonical();
      if (canonical) q = `${canonical.title} ${canonical.artist}`.trim();
    }
    if (!q) return { searchId: '', providers: readSearchProviders(), results: [], error: 'no-query' };
    return searchSongs(q, pid);
  };

  const addSearchResult = async ({ searchId, index, position } = {}) => {
    const cached = searchCache.get(String(searchId ?? ''));
    const idx = Number(index);
    const raw = cached && Number.isInteger(idx) && idx >= 0 ? cached.songs[idx] : null;
    if (!raw) return { ok: false, error: 'search-not-found' };
    const canonical = canonicalOfOnline(raw);
    if (!canonical) return { ok: false, error: 'invalid-song' };
    const pos = position === 'next' ? 'next' : 'end';
    try {
      const result = await callRpc('together.queue.add', { song: canonical, position: pos });
      return { ...normalizeRpcResult(result), song: canonical, position: pos };
    } catch (error) {
      logWarn('queue.add failed', error);
      return { ok: false, error: codeOf(error) || 'rpc-failed' };
    }
  };

  const setManualMatch = async (searchId, index) => {
    const cached = searchCache.get(String(searchId ?? ''));
    const idx = Number(index);
    const raw = cached && Number.isInteger(idx) && idx >= 0 ? cached.songs[idx] : null;
    if (!raw) return { ok: false, error: 'match-not-found' };
    if (raw.ref === null || raw.ref === undefined || raw.ref === '') return { ok: false, error: 'invalid-song' };
    const canonical = currentTargetCanonical();
    if (!canonical) return { ok: false, error: 'no-current-song' };
    const key = songKey(canonical);
    if (!matcher.setManualMatch(key, raw)) return { ok: false, error: 'manual-failed' };
    const provider = String(raw.source || canonical.source || '');
    setMatchState(key, {
      status: 'manual',
      canonical,
      provider,
      title: canonical.title,
      artist: canonical.artist,
      error: '',
      how: 'manual',
      score: 100,
    });
    if (role === 'guest' && room) {
      await ensureMatchAndFollow({ canonical, key, force: true });
    } else if (role === 'host' && room) {
      scheduleMirrorQueue(0, 'manual');
      scheduleAnchorPush({ delay: 30 });
    }
    notify();
    return {
      ok: true,
      provider,
      title: canonical.title,
      artist: canonical.artist,
      song: canonical,
      match: currentMatchInfo(),
    };
  };

  const toggleFavoriteCurrent = async () => {
    const canonical = currentTargetCanonical();
    if (!canonical) return { ok: false, error: 'no-song' };
    try {
      const result = await callRpc('together.favorites.toggle', { song: canonical });
      return normalizeRpcResult(result);
    } catch (error) {
      logWarn('favorites.toggle failed', error);
      return { ok: false, error: codeOf(error) || 'rpc-failed' };
    }
  };

  // ---------------------------------------------------------------- 状态与房间应用

  const clearHostSchedules = () => {
    if (mirrorTimer !== null) { clearTimeout(mirrorTimer); mirrorTimer = null; }
    if (mirrorRetryTimer !== null) { clearTimeout(mirrorRetryTimer); mirrorRetryTimer = null; }
    if (localQueuePushTimer !== null) { clearTimeout(localQueuePushTimer); localQueuePushTimer = null; }
    if (anchorPushTimer !== null) { clearTimeout(anchorPushTimer); anchorPushTimer = null; }
    anchorPushForce = false;
    mirrorRetryWaitingForQueue = false;
    mirrorPending = false;
    mirrorRerun = false;
    localQueuePushRerun = false;
    mirrorUnresolved = [];
    mirrorLastError = '';
  };

  const clearRoomState = () => {
    if (role === 'guest') pauseLocalIfFollowing();
    room = null;
    members = [];
    queue = [];
    queueComplete = true;
    favorites = [];
    lyricsMeta = null;
    messages = [];
    joinRequests = [];
    roomCanControlOverride = null;
    roomCanEditQueueOverride = null;
    roomPlayback = null;
    syncTarget = null;
    roomLyricsCache.clear();
    roomLyricsPending.clear();
    roomLyricsChunks.clear();
    roomLyricsFailedAt.clear();
    matchStates.clear();
    matcher.clearCache?.();
    matcher.clearManualMatches?.();
    stopGuestTicker();
    clearHostSchedules();
    clearLyricsUploadTimer();
    followGeneration += 1;
    pendingFollow = null;
    resetGuestApplied();
    lastDriftMs = 0;
    localMismatchSince = 0;
    lastLocalPush = { signature: '', at: 0 };
    queueMirrorSkippedLocal = 0;
    mirrorAttemptState = { signature: '', count: 0 };
    mirrorSkipKeys = new Set();
    hostQueueSuppressUntil = 0;
    role = 'none';
  };

  const syncRole = (prevRole, { snapshot = false, triggerGuest = true, fullHost = true } = {}) => {
    const nextRole = room
      ? (mainStatus.user && room.hostId === mainStatus.user.id ? 'host' : 'guest')
      : 'none';
    role = nextRole;
    if (role === 'guest' && room && started) {
      if (prevRole !== 'guest') {
        clearHostSchedules();
        resetGuestApplied();
        lastDriftMs = 0;
        localMismatchSince = 0;
        followGeneration += 1;
        pendingFollow = null;
      }
      startGuestTicker();
      if (prevRole !== 'guest' || (snapshot && fullHost)) scheduleMirrorQueue(60, 'guest');
      if (triggerGuest && (snapshot || prevRole !== 'guest')) {
        triggerGuestTarget({ reason: snapshot ? 'snapshot' : 'role' });
      }
    } else if (role === 'host' && room && started) {
      stopGuestTicker();
      if (prevRole !== 'host') {
        followGeneration += 1;
        pendingFollow = null;
        resetGuestApplied();
        lastDriftMs = 0;
        localMismatchSince = 0;
        scheduleMirrorQueue(50, 'host');
        scheduleAnchorPush({ force: true, delay: 20 });
        scheduleLyricsUpload({ delay: 250 });
        const hostLyricsKey = currentTargetKey();
        if (hostLyricsKey) void ensureRoomLyrics(hostLyricsKey);
      } else if (snapshot && fullHost) {
        scheduleMirrorQueue(60, 'snapshot');
        scheduleAnchorPush({ force: true, delay: 20 });
        scheduleLyricsUpload({ delay: 250 });
        const hostLyricsKey = currentTargetKey();
        if (hostLyricsKey) void ensureRoomLyrics(hostLyricsKey);
      }
    } else if (role === 'none') {
      stopGuestTicker();
      clearHostSchedules();
      if (room === null) {
        followGeneration += 1;
        pendingFollow = null;
        resetGuestApplied();
        lastDriftMs = 0;
        localMismatchSince = 0;
      }
    }
  };

  const applyRoomSnapshot = (raw, { emit: shouldEmit = true, preserveTarget = false, fullHostActions = false } = {}) => {
    if (disposed) return;
    const source = raw && typeof raw === 'object'
      ? (raw.snapshot && typeof raw.snapshot === 'object'
        && (raw.snapshot.room !== undefined || raw.snapshot.queue || raw.snapshot.playback)
        ? raw.snapshot
        : raw)
      : null;
    if (!source) return;
    if (source.room === null) {
      clearRoomState();
      if (shouldEmit) notify();
      return;
    }
    if (!source.room || typeof source.room !== 'object') return;
    lastClosed = null;
    const prevRole = role;
    const prevRoomId = room?.id || '';
    const prevHostId = room?.hostId || '';
    const prevQueueSignature = roomQueueSignature();
    const prevQueueComplete = queueComplete;
    const prevSongKey = syncTarget?.song ? songKey(syncTarget.song) : '';
    const nextRoom = { ...source.room };
    const nextRoomId = nextRoom.id || '';
    const roomChanged = !prevRoomId || prevRoomId !== nextRoomId;
    const queueInfo = queuePayloadInfo(source);
    const partialQueue = queueInfo.partial;
    const nextQueue = partialQueue ? null : queueInfo.items.slice(0, QUEUE_MAX);
    const queueChanged = nextQueue !== null && roomQueueSignatureOf(nextQueue) !== prevQueueSignature;
    const incomingLyricsMeta = normalizeLyricsMeta(source.lyricsMeta);
    room = nextRoom;
    members = Array.isArray(source.members) ? source.members.slice() : [];
    if (nextQueue !== null) {
      queue = nextQueue;
      queueComplete = true;
    } else if (prevRoomId && prevRoomId !== nextRoomId) {
      // 换了房间又只拿到不完整队列：不要沿用上一间房的队列，并等完整队列再镜像。
      queue = [];
      queueComplete = false;
    } else {
      // 队列省略 / 被截断：保留当前已确认的队列，不按这份数据镜像或回推。
      queueComplete = prevRoomId && prevRoomId === nextRoomId ? prevQueueComplete : false;
    }
    favorites = Array.isArray(source.favorites) ? source.favorites.slice() : [];
    lyricsMeta = null; // 等角色与目标歌曲确定后，只接受与当前歌曲匹配的歌词元数据
    messages = Array.isArray(source.messages) ? source.messages.slice(-200) : [];
    joinRequests = Array.isArray(source.joinRequests) ? source.joinRequests.slice() : [];
    roomCanControlOverride = typeof source.canControl === 'boolean' ? source.canControl : null;
    roomCanEditQueueOverride = typeof source.canEditQueue === 'boolean' ? source.canEditQueue : null;
    if (preserveTarget && syncTarget) {
      // 已有同步目标时不用 status 里可能较旧的锚点覆盖它：ticks/anchor 才是实时位置。
      if (!roomPlayback && source.playback && typeof source.playback === 'object') {
        setSyncTargetFromAnchor(source.playback);
      }
    } else if (source.playback && typeof source.playback === 'object') {
      setSyncTargetFromAnchor(source.playback);
    } else {
      roomPlayback = null;
      syncTarget = null;
    }
    if (prevRoomId && nextRoomId && prevRoomId !== nextRoomId) {
      if (prevRole === 'guest') pauseLocalIfFollowing();
      roomLyricsCache.clear();
      roomLyricsPending.clear();
      roomLyricsChunks.clear();
      roomLyricsFailedAt.clear();
      matchStates.clear();
      matcher.clearCache?.();
      matcher.clearManualMatches?.();
      resetGuestApplied();
      resetGuestRetry();
      followGeneration += 1;
      pendingFollow = null;
    } else if (!preserveTarget) {
      resetGuestRetry();
    }
    const nextHostId = room.hostId || '';
    const hostChanged = Boolean(prevHostId && nextHostId && prevHostId !== nextHostId);
    const hadMirrorTimer = mirrorTimer !== null;
    syncRole(prevRole, {
      snapshot: true,
      triggerGuest: !preserveTarget || prevRole !== 'guest',
      fullHost: fullHostActions || roomChanged || hostChanged,
    });
    if (partialQueue && !hadMirrorTimer && mirrorTimer !== null) {
      // 这份快照的队列不完整：由它触发的镜像调度直接撤掉，等完整队列事件/状态。
      clearTimeout(mirrorTimer);
      mirrorTimer = null;
    }
    const currentKey = currentTargetKey();
    if (incomingLyricsMeta && currentKey && incomingLyricsMeta.songKey === currentKey) {
      lyricsMeta = incomingLyricsMeta;
    }
    if (role === 'host' && prevRole === 'host' && !roomChanged && !fullHostActions) {
      // 同一房间的 status 广播：只对真正变化的队列/歌曲做补动作，避免每个 status 都推锚点/歌词。
      if (queueChanged) scheduleMirrorQueue(80, 'snapshot-queue');
      const nextSongKey = syncTarget?.song ? songKey(syncTarget.song) : '';
      if (nextSongKey && nextSongKey !== prevSongKey) scheduleLyricsUpload({ delay: 250 });
    } else if (role === 'guest' && queueChanged) {
      scheduleMirrorQueue(80, 'snapshot-queue');
    }
    if (shouldEmit) notify();
  };

  const applyRoomUpdated = (fields) => {
    const nextRoom = fields?.room && typeof fields.room === 'object' ? fields.room : null;
    if (!nextRoom) {
      if (fields?.room === null) {
        clearRoomState();
        notify();
      }
      return;
    }
    const prevRole = role;
    const prevHostId = room?.hostId || '';
    room = { ...nextRoom };
    // 权限可能随 room.updated 改动：清掉旧快照里的覆盖值，按新的 allowMember* 重新计算。
    roomCanControlOverride = typeof fields.canControl === 'boolean' ? fields.canControl : null;
    roomCanEditQueueOverride = typeof fields.canEditQueue === 'boolean' ? fields.canEditQueue : null;
    const hostChanged = Boolean(prevHostId && room.hostId && prevHostId !== room.hostId);
    syncRole(prevRole, { snapshot: false, fullHost: hostChanged });
    notify();
  };

  const applyStatusSnapshot = (raw, { emit: shouldEmit = true } = {}) => {
    const status = raw && typeof raw === 'object' ? raw : null;
    if (!status) return;
    const prevRole = role;
    const prevOffset = offsetSeconds;
    if (status.available !== undefined) mainStatus.available = Boolean(status.available);
    if (typeof status.reason === 'string') mainStatus.reason = status.reason;
    if (typeof status.serverUrl === 'string') mainStatus.serverUrl = status.serverUrl;
    if (typeof status.defaultServerUrl === 'string') mainStatus.defaultServerUrl = status.defaultServerUrl;
    if (status.loggedIn !== undefined) mainStatus.loggedIn = Boolean(status.loggedIn);
    if ('user' in status) mainStatus.user = status.user && typeof status.user === 'object' ? { ...status.user } : null;
    if (status.user === null && status.loggedIn === undefined) mainStatus.loggedIn = false;
    if (Array.isArray(status.friends)) mainStatus.friends = status.friends.slice();
    if (status.friendRequests && typeof status.friendRequests === 'object') {
      mainStatus.friendRequests = {
        incoming: Array.isArray(status.friendRequests.incoming) ? status.friendRequests.incoming.slice() : [],
        outgoing: Array.isArray(status.friendRequests.outgoing) ? status.friendRequests.outgoing.slice() : [],
      };
    }
    if (Array.isArray(status.blocks)) mainStatus.blocks = status.blocks.slice();
    if (Array.isArray(status.roomsHistory)) mainStatus.roomsHistory = status.roomsHistory.slice();
    if ('announcement' in status) mainStatus.announcement = status.announcement;
    if (status.unread && typeof status.unread === 'object') mainStatus.unread = { ...status.unread };
    if (status.connection && typeof status.connection === 'object') {
      mainStatus.connection = { ...(mainStatus.connection || {}), ...status.connection };
    }
    if (status.settings && typeof status.settings === 'object') {
      mainStatus.settings = { ...(mainStatus.settings || {}), ...status.settings };
      if (status.settings.offsetSeconds !== undefined && Number.isFinite(Number(status.settings.offsetSeconds))) {
        offsetSeconds = clampOffsetValue(status.settings.offsetSeconds);
        mainStatus.settings.offsetSeconds = offsetSeconds;
      }
    }
    if (typeof status.lastError === 'string') mainStatus.lastError = status.lastError;
    if (status.rttMs !== undefined && Number.isFinite(Number(status.rttMs))) {
      rttMs = Math.max(0, Math.round(Number(status.rttMs)));
    }
    if (mainStatus.loggedIn === false) {
      mainStatus.user = null;
      if (room) clearRoomState();
      else {
        stopGuestTicker();
        clearHostSchedules();
        role = 'none';
        resetGuestApplied();
        lastDriftMs = 0;
      }
      if (shouldEmit) notify();
      return;
    }
    let roomHandled = false;
    if (status.room && typeof status.room === 'object') {
      const isSnapshot = Boolean(status.room.room || status.room.queue || status.room.playback
        || status.room.members || status.room.favorites || status.room.messages);
      if (isSnapshot) {
        const snapshotRoom = status.room.room && typeof status.room.room === 'object' ? status.room.room : null;
        const sameRoom = Boolean(room && snapshotRoom && room.id === snapshotRoom.id);
        applyRoomSnapshot(status.room, {
          emit: false,
          preserveTarget: sameRoom && Boolean(syncTarget),
          fullHostActions: !sameRoom,
        });
        roomHandled = true;
      } else if ((status.room.id || status.room.code) && (!room || room.id !== status.room.id)) {
        if (role === 'guest') pauseLocalIfFollowing();
        room = { ...status.room };
        queue = [];
        queueComplete = false;
        matchStates.clear();
        matcher.clearCache?.();
        matcher.clearManualMatches?.();
        resetGuestApplied();
        followGeneration += 1;
        pendingFollow = null;
        syncRole(prevRole, { snapshot: false });
        roomHandled = true;
      }
    }
    if (!roomHandled) syncRole(prevRole, { snapshot: false });
    if (offsetSeconds !== prevOffset && role === 'guest' && syncTarget?.song
      && appliedSongKey === songKey(syncTarget.song) && started) {
      applyGuestPlayback({ forceSeek: true, threshold: 0.5, applyLoop: false });
    }
    if (shouldEmit) notify();
  };

  const applySessionEvent = (fields) => {
    if (!fields || typeof fields !== 'object') return;
    const kind = String(fields.state ?? fields.reason ?? fields.session ?? fields.action ?? fields.event ?? '').toLowerCase();
    const logout = fields.loggedIn === false || fields.user === null || fields.banned === true
      || ['logout', 'logged-out', 'loggedout', 'banned', 'force.logout', 'force-logout', 'forcelogout'].includes(kind);
    if (logout) {
      mainStatus.loggedIn = false;
      mainStatus.user = null;
      if (fields.reason || fields.lastError) mainStatus.lastError = String(fields.reason ?? fields.lastError ?? '');
      clearRoomState();
      role = 'none';
      notify();
      return;
    }
    const nested = fields.status && typeof fields.status === 'object' ? fields.status : null;
    if (nested) {
      applyStatusSnapshot(nested);
      return;
    }
    const hasStatus = ['loggedIn', 'user', 'available', 'serverUrl', 'connection', 'settings', 'room',
      'friends', 'blocks', 'announcement', 'unread', 'lastError'].some((key) => key in fields);
    if (hasStatus) {
      applyStatusSnapshot(fields);
      return;
    }
    notify();
  };

  // ---------------------------------------------------------------- main → renderer 事件

  const fieldsOf = (event) => {
    if (!event || typeof event !== 'object') return {};
    const merged = { ...event };
    for (const part of [event.snapshot, event.data, event.payload]) {
      if (part && typeof part === 'object' && !Array.isArray(part)) Object.assign(merged, part);
    }
    return merged;
  };

  const handleRoomQueueUpdate = (fields) => {
    const info = queuePayloadInfo(fields);
    if (!info.present || info.partial) return; // 截断/不完整队列：保留现有队列，不镜像也不回推
    const nextQueue = info.items.slice(0, QUEUE_MAX);
    const prevSignature = roomQueueSignature();
    queue = nextQueue;
    queueComplete = true;
    const nextSignature = roomQueueSignature();
    if (inTogetherRoom()) {
      if (nextSignature !== prevSignature) {
        mirrorAttemptState = { signature: '', count: 0 };
        mirrorSkipKeys = new Set();
        if (mirrorRetryTimer !== null) {
          clearTimeout(mirrorRetryTimer);
          mirrorRetryTimer = null;
        }
        mirrorRetryWaitingForQueue = false;
      }
      scheduleMirrorQueue(MIRROR_DEBOUNCE_MS, 'queue');
    }
    notify();
  };

  const handleLyricsChunk = (fields) => {
    const key = String(fields?.songKey ?? '');
    if (!key) return;
    const lines = Array.isArray(fields.lines) ? fields.lines : [];
    const chunkIndex = Number(fields.chunkIndex);
    const chunkCount = Number(fields.chunkCount);
    if (!Number.isInteger(chunkIndex) || !Number.isInteger(chunkCount) || chunkIndex < 0 || chunkCount <= 0) return;
    let entry = roomLyricsChunks.get(key);
    if (!entry || entry.chunkCount !== chunkCount) {
      entry = { chunkCount, chunks: new Map() };
      roomLyricsChunks.delete(key);
      roomLyricsChunks.set(key, entry);
      trimMap(roomLyricsChunks, 8);
    }
    entry.chunks.set(chunkIndex, lines);
    if (entry.chunks.size < chunkCount) return;
    for (let index = 0; index < chunkCount; index += 1) {
      if (!entry.chunks.has(index)) return;
    }
    const merged = [];
    for (let index = 0; index < chunkCount; index += 1) merged.push(...entry.chunks.get(index));
    roomLyricsChunks.delete(key);
    setRoomLyricsCache(key, serializeLyrics(merged));
    if (currentTargetKey() === key) {
      lyricsMeta = { songKey: key, chunks: chunkCount, bytes: lyricsMeta?.bytes || 0 };
    } else if (lyricsMeta && lyricsMeta.songKey !== currentTargetKey()) {
      lyricsMeta = null;
    }
    notify();
  };

  const handleLyricsUpdated = (fields) => {
    const key = String(fields?.songKey ?? '');
    if (!key) return;
    const currentKey = currentTargetKey();
    if (currentKey && currentKey === key) {
      lyricsMeta = {
        songKey: key,
        chunks: Number(fields.chunks) || 0,
        bytes: Number(fields.bytes) || 0,
      };
    } else if (lyricsMeta && lyricsMeta.songKey !== currentKey) {
      lyricsMeta = null;
    }
    roomLyricsCache.delete(key);
    roomLyricsFailedAt.delete(key);
    roomLyricsChunks.delete(key);
    if (Array.isArray(fields.lines)) {
      setRoomLyricsCache(key, serializeLyrics(fields.lines));
    } else if (room && (role === 'guest' || role === 'host') && currentKey === key) {
      void ensureRoomLyrics(key);
    }
    notify();
  };

  const handleMatchEvent = (fields) => {
    const key = String(fields?.songKey ?? '');
    if (!key) return;
    const rawStatus = String(fields.status ?? 'unmatched');
    const status = ['searching', 'matched', 'unmatched', 'manual'].includes(rawStatus)
      ? rawStatus
      : (rawStatus === 'error' ? 'unmatched' : 'unmatched');
    const previous = matchStates.get(key) || { songKey: key };
    const canonicalInput = fields.song ? sanitizeCanonicalSong(fields.song) : null;
    setMatchState(key, {
      status,
      provider: fields.provider ?? fields.source ?? previous.provider ?? '',
      title: fields.title ?? previous.title ?? '',
      artist: fields.artist ?? previous.artist ?? '',
      error: fields.error ?? previous.error ?? '',
      canonical: canonicalInput || previous.canonical || null,
    });
  };

  const handleNotifyEvent = (fields) => {
    const payload = {
      kind: String(fields.kind ?? ''),
      text: fields.text !== undefined ? String(fields.text) : '',
      data: fields.data,
      at: now(),
    };
    lastNotify = payload;
    notifications.push(payload);
    if (notifications.length > NOTIFICATION_LIMIT) notifications = notifications.slice(-NOTIFICATION_LIMIT);
    notify();
  };

  const handleEvent = (event) => {
    if (disposed || !started || !event || typeof event !== 'object') return;
    const type = String(event.type ?? event.kind ?? '');
    const fields = fieldsOf(event);
    switch (type) {
      case 'status': {
        const status = fields.status && typeof fields.status === 'object' ? fields.status : fields;
        applyStatusSnapshot(status);
        return;
      }
      case 'session': {
        applySessionEvent(fields);
        return;
      }
      case 'room':
      case 'room.snapshot': {
        applyRoomSnapshot(fields, { emit: true, fullHostActions: true });
        return;
      }
      case 'room.updated': {
        applyRoomUpdated(fields);
        return;
      }
      case 'room.members': {
        if (Array.isArray(fields.members)) members = fields.members.slice();
        notify();
        return;
      }
      case 'room.queue': {
        handleRoomQueueUpdate(fields);
        return;
      }
      case 'room.favorites': {
        if (Array.isArray(fields.favorites)) favorites = fields.favorites.slice();
        notify();
        return;
      }
      case 'room.playback': {
        const rawAnchor = fields.playback !== undefined
          ? fields.playback
          : (fields.anchor !== undefined ? fields.anchor : ((fields.song !== undefined || fields.state !== undefined) ? fields : undefined));
        if (rawAnchor !== undefined) handleAnchorUpdate(rawAnchor);
        notify();
        return;
      }
      case 'room.tick': {
        const tick = fields.tick && typeof fields.tick === 'object' ? { ...fields, ...fields.tick } : fields;
        applyTick(tick);
        return;
      }
      case 'lyrics.updated': {
        handleLyricsUpdated(fields);
        return;
      }
      case 'lyrics.chunk': {
        handleLyricsChunk(fields);
        return;
      }
      case 'chat.message': {
        const message = fields.message && typeof fields.message === 'object' ? fields.message : fields;
        if (message && (message.id || message.text !== undefined)) {
          messages.push({ ...message });
          if (messages.length > 200) messages = messages.slice(-200);
        }
        notify();
        return;
      }
      case 'chat.clear': {
        messages = [];
        notify();
        return;
      }
      case 'dm.message': {
        const message = fields.message && typeof fields.message === 'object' ? fields.message : fields;
        if (message && (message.id || message.text !== undefined)) {
          dmMessages.push({ ...message });
          if (dmMessages.length > 200) dmMessages = dmMessages.slice(-200);
        }
        notify();
        return;
      }
      case 'dm.history': {
        const list = Array.isArray(fields.messages) ? fields.messages : [];
        const byId = new Map();
        for (const item of [...dmMessages, ...list]) {
          if (item && typeof item === 'object') byId.set(item.id || `${item.createdAt}:${item.text}`, item);
        }
        dmMessages = Array.from(byId.values()).slice(-200);
        lastDmHistory = { withUserId: String(fields.withUserId ?? ''), messages: list.map((item) => ({ ...item })) };
        notify();
        return;
      }
      case 'dm.unread': {
        if (fields.unread && typeof fields.unread === 'object') dmUnreadByUser = { ...fields.unread };
        if (fields.total !== undefined && Number.isFinite(Number(fields.total))) {
          mainStatus.unread = { ...(mainStatus.unread || {}), dm: Math.max(0, Number(fields.total)) };
        }
        notify();
        return;
      }
      case 'friend.updated': {
        if (Array.isArray(fields.friends)) mainStatus.friends = fields.friends.slice();
        if (fields.friendRequests && typeof fields.friendRequests === 'object') {
          mainStatus.friendRequests = {
            incoming: Array.isArray(fields.friendRequests.incoming) ? fields.friendRequests.incoming.slice() : [],
            outgoing: Array.isArray(fields.friendRequests.outgoing) ? fields.friendRequests.outgoing.slice() : [],
          };
        }
        notify();
        return;
      }
      case 'friend.request': {
        if (fields.from && typeof fields.from === 'object') {
          const incoming = Array.isArray(mainStatus.friendRequests?.incoming) ? mainStatus.friendRequests.incoming.slice() : [];
          incoming.push({ id: fields.from.id, user: fields.from, createdAt: now() });
          mainStatus.friendRequests = { ...(mainStatus.friendRequests || {}), incoming };
        }
        notify();
        return;
      }
      case 'blocks.updated': {
        if (Array.isArray(fields.blocks)) mainStatus.blocks = fields.blocks.slice();
        notify();
        return;
      }
      case 'room.invite': {
        lastInvite = {
          from: fields.from && typeof fields.from === 'object' ? { ...fields.from } : null,
          room: fields.room && typeof fields.room === 'object' ? { ...fields.room } : null,
          at: now(),
        };
        notify();
        return;
      }
      case 'room.closed': {
        lastClosed = {
          kind: 'closed',
          roomId: String(fields.roomId ?? room?.id ?? ''),
          reason: String(fields.reason ?? ''),
          banned: false,
          at: now(),
        };
        clearRoomState();
        notify();
        return;
      }
      case 'kicked': {
        lastClosed = {
          kind: 'kicked',
          roomId: String(fields.roomId ?? room?.id ?? ''),
          reason: String(fields.reason ?? ''),
          banned: fields.banned === true,
          at: now(),
        };
        clearRoomState();
        notify();
        return;
      }
      case 'announce': {
        mainStatus.announcement = fields.announcement ?? null;
        notify();
        return;
      }
      case 'notify': {
        handleNotifyEvent(fields);
        return;
      }
      case 'command': {
        void handleCommandEvent(fields);
        return;
      }
      case 'match': {
        handleMatchEvent(fields);
        return;
      }
      case 'error': {
        const code = String(fields.error ?? '');
        if (code && code !== 'lyrics-not-found') mainStatus.lastError = String(fields.message ?? code);
        notify();
        return;
      }
      default:
        return;
    }
  };

  // ---------------------------------------------------------------- 宿主播放/歌词事件

  const currentUiLocale = () => {
    try {
      if (typeof document !== 'undefined' && document?.documentElement?.lang) return document.documentElement.lang;
    } catch { /* 没有 DOM 的宿主退回 navigator */ }
    try {
      if (typeof navigator !== 'undefined' && navigator?.language) return navigator.language;
    } catch { /* 都没有就按 en */ }
    return 'en';
  };

  const toastNoControl = () => {
    try {
      const ui = folium?.ui;
      if (typeof ui?.toast !== 'function') return;
      const t = createTranslator(currentUiLocale());
      ui.toast(t('together.room.noControlToast'), { type: 'error', durationMs: 2800 });
    } catch (error) {
      logWarn('no-control toast failed', error);
    }
  };

  const findRoomQueueItemForSong = (song) => {
    const canonical = canonicalOfOnline(song);
    const key = canonical ? songKey(canonical) : onlineSongKeyOf(song);
    if (!key) return null;
    for (const entry of queue) {
      const itemCanonical = sanitizeCanonicalSong(entry?.song);
      if (!itemCanonical) continue;
      if (songKey(itemCanonical) === key) return entry;
    }
    return null;
  };

  const routeGuestManualSongChange = async (localSong) => {
    const item = findRoomQueueItemForSong(localSong);
    if (item && item.id !== null && item.id !== undefined && item.id !== '') {
      try {
        const result = await callRpc('together.queue.play', { itemId: item.id });
        if (result && typeof result === 'object' && result.ok === false) {
          logWarn(`queue.play refused: ${result.error || 'unknown'}`);
        }
      } catch (error) {
        logWarn('queue.play failed', error);
      }
      return;
    }
    try {
      const result = await callRpc('together.playback.command', { action: 'next' });
      if (result && typeof result === 'object' && result.ok === false) {
        logWarn(`playback command next refused: ${result.error || 'unknown'}`);
      }
    } catch (error) {
      logWarn('playback command next failed', error);
    }
  };

  /** 无操控权限的成员在本地切到别的歌后，回到房间当前目标歌与时间线。 */
  const revertGuestToRoomTarget = async () => {
    if (disposed || !started || role !== 'guest' || !room || !syncTarget?.song) return;
    const canonical = syncTarget.song;
    const key = songKey(canonical);
    if (!key) return;
    if (guestRevertActive) {
      guestRevertPending = true;
      return;
    }
    guestRevertActive = true;
    try {
      do {
        guestRevertPending = false;
        if (disposed || !started || role !== 'guest' || !room || currentTargetKey() !== key) return;
        const localState = getLocalState();
        if (localState?.song && matchesAppliedSong(localState.song) && appliedSongKey === key) {
          applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: true });
          return;
        }
        const matched = appliedSongKey === key ? appliedLocalSong : null;
        if (matched && await tryPlayMatchedSong(matched)) {
          if (disposed || !started || role !== 'guest' || !room || currentTargetKey() !== key) return;
          const got = await waitForLocalSong(canonical, matched, 2000,
            () => disposed || !started || role !== 'guest' || !room || currentTargetKey() !== key);
          if (disposed || !started || role !== 'guest' || !room || currentTargetKey() !== key) return;
          if (got) {
            const stateNow = getLocalState();
            if (stateNow && matchesAppliedSong(stateNow.song)) {
              applyGuestPlayback({ threshold: FOLLOW_SEEK_THRESHOLD, applyLoop: true, forceSeek: true });
              continue;
            }
          }
        }
        await ensureMatchAndFollow({ canonical, key, force: true });
      } while (guestRevertPending && !disposed);
    } finally {
      guestRevertActive = false;
      guestRevertPending = false;
    }
  };

  const handleGuestLocalSongChanged = (event) => {
    if (disposed || !started || role !== 'guest' || !room || !syncTarget?.song) return;
    const targetKey = songKey(syncTarget.song);
    if (!targetKey || appliedSongKey !== targetKey) return;
    const localState = getLocalState();
    const eventSong = event && typeof event === 'object' && event.song && typeof event.song === 'object'
      ? event.song
      : null;
    const localSong = localState?.song && typeof localState.song === 'object' ? localState.song : eventSong;
    if (!localSong) return;
    if (matchesAppliedSong(localSong)) return;
    if (isInternalLocalSongChange(localSong)) return;
    const foreignKey = localSongIdentityKey(localSong);
    if (!foreignKey) return;
    resetGuestLocalPauseState();
    if (canControlNow()) {
      if (guestManualAction.key === foreignKey && guestManualAction.targetKey === targetKey
        && now() - guestManualAction.at < GUEST_MANUAL_CHANGE_DEBOUNCE_MS) {
        return;
      }
      guestManualAction = { key: foreignKey, targetKey, at: now() };
      void routeGuestManualSongChange(localSong);
      notify();
      return;
    }
    if (guestRevertActive) return;
    guestManualAction = { key: foreignKey, targetKey, at: now() };
    toastNoControl();
    void revertGuestToRoomTarget();
    notify();
  };

  const handleLocalSongChanged = (event) => {
    if (role === 'host' && room) {
      scheduleAnchorPush();
      return;
    }
    handleGuestLocalSongChanged(event);
  };

  const handleLocalStateChanged = (event) => {
    if (role === 'host' && room) {
      scheduleAnchorPush();
      return;
    }
    if (disposed || !started || role !== 'guest' || !room) return;
    const localState = getLocalState();
    if (!localState) return;
    if (internalPlaybackActionDepth > 0) return;
    const localStateName = normalizePlaybackState(localState.state);
    const eventStateName = event && typeof event.state === 'string' ? normalizePlaybackState(event.state) : '';
    const stateName = eventStateName || localStateName;
    const effectiveState = eventStateName && eventStateName !== localStateName
      ? { ...localState, state: eventStateName }
      : localState;
    if (guestLocalPaused) {
      if (stateName === 'playing' && isAppliedGuestSong(effectiveState.song)) {
        resumeGuestLocalPause();
        notify();
      } else if (stateName === 'paused') {
        refreshGuestDrift(effectiveState);
      }
      return;
    }
    if (stateName === 'playing' && isAppliedGuestSong(effectiveState.song)) {
      guestPlaybackObservedPlaying = true;
      return;
    }
    if (maybeEnterGuestLocalPause(effectiveState)) notify();
  };

  const handleLocalSeeked = () => {
    if (role === 'host' && room) scheduleAnchorPush();
  };

  const handleLocalLoopModeChanged = () => {
    if (role === 'host' && room) scheduleAnchorPush();
  };

  const handleLocalQueueChanged = (change) => {
    if (disposed || !started || !inTogetherRoom()) return;
    const byThisMod = Boolean(change && change.byThisMod === true);
    if (mirrorRetryWaitingForQueue) {
      mirrorRetryWaitingForQueue = false;
      if (mirrorRetryTimer !== null) {
        clearTimeout(mirrorRetryTimer);
        mirrorRetryTimer = null;
      }
      scheduleMirrorQueue(40, 'queue-changed');
    }
    if (byThisMod) return;
    if (mirrorRunning || mirrorPending) return;
    if (!canPushLocalQueue()) {
      // 成员没有编辑队列权限：在 Folia 播放器里改了播放列表，就用房间队列把它覆盖回来。
      scheduleMirrorQueue(MIRROR_DEBOUNCE_MS, 'queue-revert');
      return;
    }
    const explicitNotOurs = Boolean(change && change.byThisMod === false);
    if (!explicitNotOurs && now() < hostQueueSuppressUntil) {
      scheduleLocalQueueToRoom(Math.max(hostQueueSuppressUntil - now(), 50) + 40);
      return;
    }
    scheduleLocalQueueToRoom(LOCAL_QUEUE_PUSH_DEBOUNCE_MS, explicitNotOurs);
  };

  // ---------------------------------------------------------------- 状态刷新（RTT 与初始快照）

  const refreshStatus = async ({ periodic = false } = {}) => {
    if (disposed || !started || statusInFlight) return null;
    const rpc = folium?.rpc;
    if (typeof rpc?.call !== 'function') return null;
    statusInFlight = true;
    const startedAt = now();
    try {
      const result = await rpc.call('together.status');
      if (disposed) return null;
      const elapsed = now() - startedAt;
      const status = result && typeof result === 'object' && result.status && typeof result.status === 'object'
        ? result.status
        : result;
      if (status && typeof status === 'object' && status.rttMs !== undefined && Number.isFinite(Number(status.rttMs))) {
        rttMs = Math.max(0, Math.round(Number(status.rttMs)));
      } else if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < 60000) {
        rttMs = Math.round(elapsed);
      }
      if (status && typeof status === 'object') applyStatusSnapshot(status);
      return status;
    } catch (error) {
      if (!periodic) logWarn('status request failed', error);
      return null;
    } finally {
      statusInFlight = false;
    }
  };

  // ---------------------------------------------------------------- 生命周期

  const start = () => {
    if (started || disposed) return;
    if (typeof folium?.rpc?.call !== 'function') {
      logWarn('rpc.call unavailable; together bridge stays idle');
      return;
    }
    started = true;
    lifecycle += 1;
    if (typeof folium.rpc.on === 'function') {
      try {
        rpcEventOff = folium.rpc.on('together.event', (payload) => handleEvent(payload));
      } catch (error) {
        logWarn('could not subscribe to together.event', error);
      }
    } else {
      logWarn('rpc.on unavailable; room events will not arrive');
    }
    const subscribeEvent = (name, handler) => {
      try {
        const off = folium.events?.on?.(name, handler);
        if (typeof off === 'function') eventOffs.push(off);
      } catch {
        // 老宿主没有这个事件名：该来源的同步退化，别的照常。
      }
    };
    subscribeEvent('playback.songChanged', handleLocalSongChanged);
    subscribeEvent('playback.stateChanged', handleLocalStateChanged);
    subscribeEvent('playback.seeked', handleLocalSeeked);
    subscribeEvent('playback.queueChanged', handleLocalQueueChanged);
    subscribeEvent('playback.loopModeChanged', handleLocalLoopModeChanged);
    subscribeEvent('lyrics.loaded', (event) => handleLyricsLoaded(event && typeof event === 'object' ? event : {}));
    anchorTicker = setInterval(() => {
      if (started && !disposed && role === 'host' && room) void pushAnchor({ periodic: true });
    }, ANCHOR_PERIODIC_MS);
    statusTicker = setInterval(() => {
      if (started && !disposed && mainStatus.loggedIn) void refreshStatus({ periodic: true });
    }, STATUS_POLL_MS);
    // stop() 之后重新 start()：缓存里还在房间里就把成员 ticker 接回来（host 用全局 anchorTicker）。
    if (room) syncRole(role, { snapshot: false, triggerGuest: false, fullHost: false });
    void refreshStatus();
  };

  const stop = () => {
    started = false;
    lifecycle += 1;
    if (rpcEventOff) {
      try { rpcEventOff(); } catch { /* noop */ }
      rpcEventOff = null;
    }
    eventOffs.splice(0).forEach((off) => {
      try { off?.(); } catch { /* noop */ }
    });
    if (anchorTicker !== null) { clearInterval(anchorTicker); anchorTicker = null; }
    if (statusTicker !== null) { clearInterval(statusTicker); statusTicker = null; }
    stopGuestTicker();
    clearHostSchedules();
    clearLyricsUploadTimer();
    followGeneration += 1;
    pendingFollow = null;
    resetGuestLocalPauseState();
    guestRevertPending = false;
  };

  const dispose = () => {
    stop();
    disposed = true;
    listeners.clear();
    searchCache.clear();
    describeCache.clear();
    roomLyricsCache.clear();
    roomLyricsPending.clear();
    roomLyricsChunks.clear();
    roomLyricsFailedAt.clear();
    localLyricsCache.clear();
    matchStates.clear();
    try { matcher.dispose(); } catch { /* noop */ }
    if (singleton === bridge) singleton = null;
  };

  bridge = {
    start,
    stop,
    dispose,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot,
    getState: getSnapshot,
    getDiagnostics,
    getPlaybackNow,
    searchSongs,
    addSearchResult,
    importCurrentQueue,
    applyRoomQueueToFolia,
    getManualSearch,
    setManualMatch,
    getLyrics,
    setOffset(seconds) {
      const value = Number(seconds);
      if (!Number.isFinite(value)) return offsetSeconds;
      offsetSeconds = clampOffsetValue(value);
      mainStatus.settings = { ...(mainStatus.settings || {}), offsetSeconds };
      if (started && role === 'guest' && syncTarget?.song && appliedSongKey === songKey(syncTarget.song)) {
        applyGuestPlayback({ forceSeek: true, threshold: 0.5, applyLoop: false });
      }
      void rpcSend('together.settings.offset', { seconds: offsetSeconds });
      notify();
      return offsetSeconds;
    },
    getOffset() {
      return offsetSeconds;
    },
    sendPlaybackCommand,
    requestPlayback,
    setLoopMode,
    toggleFavoriteCurrent,
    get running() { return started; },
    get disposed() { return disposed; },
  };
  return bridge;
};

/** 取模块级单例（client.mjs 与面板共用）；已有实例直接返回，没有则创建并启动。 */
export const getTogetherBridge = ({ folium, log = null } = {}) => {
  if (singleton && !singleton.disposed) return singleton;
  singleton = createTogetherBridge({ folium, log });
  singleton.start();
  return singleton;
};

/** 停用模组时停掉并丢掉单例；异步任务通过 generation 自行作废。 */
export const disposeTogetherBridge = () => {
  const current = singleton;
  singleton = null;
  if (!current) return;
  try { current.dispose(); } catch { /* noop */ }
};

export default createTogetherBridge;

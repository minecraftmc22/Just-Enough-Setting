// mods/Just-Enough-Setting/lib/together-match.mjs
// 一起听的跨平台歌曲匹配：同平台 resolveSongs 优先，找不到再按标题/歌手/时长/专辑评分搜索；
// 宿主调用排队串行、遵守 120/分钟与 8 并发的 Omni 限制，限流/网络错误退避重试一次。

// 同级导入带上入口的 ?v=<内容摘要>，避免改完代码重载模组时命中旧模块。详见 client.mjs 顶部说明。
const VERSION = new URL(import.meta.url).search;
const { songKey, sanitizeCanonicalSong } = await import(`./together-wire.mjs${VERSION}`);

// 匹配器只依赖 folium.omni / folium.playback 的只读部分；不写任何持久化数据，缓存只在内存里。

export const MATCH_THRESHOLD = 40;
const SEARCH_RESULT_LIMIT = 30;
const RATE_LIMIT_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60 * 1000;
const RETRY_NETWORK_MS = 1200;
const RETRY_RATE_LIMITED_MS = 2500;
const MAX_SEARCH_PROVIDERS = 3;
const MATCH_CACHE_LIMIT = 300;
const MANUAL_MATCH_LIMIT = 200;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

const errorWithCode = (message, code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const codeOf = (error) => {
  if (!error) return '';
  const raw = String(error.code ?? error.message ?? error);
  if (raw.includes('rate-limited')) return 'rate-limited';
  if (raw === 'network' || raw.includes('network')) return 'network';
  return raw;
};

const hasRef = (song) => Boolean(song && song.ref !== null && song.ref !== undefined && song.ref !== '');

const providerIdOf = (provider) => String(provider?.providerId ?? provider?.id ?? '');

const isProviderConfigured = (provider) => provider?.configured !== false;

// 契约里 supports 缺省读作 false；这里对 search 宽容（老假宿主/简化对象没有 supports 也当作能搜），
// 对 resolve 严格要求显式 supports.resolve === true。
const providerCanSearch = (provider) => provider?.supports?.search !== false;
const providerCanResolve = (provider) => provider?.supports?.resolve === true;

const stripBracketsAndFeat = (value) => String(value ?? '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/\([^)]*\)|\[[^\]]*\]|（[^）]*）|【[^】]*】/gu, ' ')
  .replace(/\b(?:feat|ft|featuring)\.?\s+.*$/iu, ' ');

/** 归一化标题/歌手/专辑：小写、去括号与 feat、只留字母数字（含 CJK）。 */
export const normalizeSongText = (value) => stripBracketsAndFeat(value)
  .replace(/[^\p{L}\p{N}]+/gu, '');

const tokenizeSongText = (value) => stripBracketsAndFeat(value)
  .split(/[^\p{L}\p{N}]+/gu)
  .filter(Boolean);

const artistUnits = (value) => String(value ?? '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/\((?:feat|ft|featuring)[^)]*\)|\[(?:feat|ft|featuring)[^\]]*\]/giu, ' ')
  .replace(/\b(?:feat|ft|featuring)\.?\s+/giu, '/')
  .split(/[/&,;、×]+|\s+x\s+/iu)
  .map((unit) => normalizeSongText(unit))
  .filter(Boolean);

const titleScore = (canonicalTitle, candidateTitle) => {
  const a = normalizeSongText(canonicalTitle);
  const b = normalizeSongText(candidateTitle);
  if (!a || !b) return 0;
  if (a === b) return 50;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (shorter.length >= 2 && longer.includes(shorter)) return 25;
  const tokensA = tokenizeSongText(canonicalTitle);
  const tokensB = new Set(tokenizeSongText(candidateTitle));
  if (tokensA.length === 0 || tokensB.size === 0) return 0;
  let hits = 0;
  for (const token of tokensA) if (tokensB.has(token)) hits += 1;
  const ratio = hits / Math.max(tokensA.length, tokensB.size);
  return ratio > 0 ? Math.round(25 * ratio) : 0;
};

const artistScore = (canonicalArtist, candidateArtist) => {
  const a = normalizeSongText(canonicalArtist);
  const b = normalizeSongText(candidateArtist);
  if (!a || !b) return 0;
  if (a === b) return 30;
  const unitsA = artistUnits(canonicalArtist);
  const unitsB = new Set(artistUnits(candidateArtist));
  if (unitsA.length > 0 && unitsB.size > 0) {
    let hits = 0;
    for (const unit of unitsA) if (unitsB.has(unit)) hits += 1;
    if (hits > 0) return Math.round(30 * (hits / unitsA.length));
  }
  const tokensA = tokenizeSongText(canonicalArtist);
  const tokensB = new Set(tokenizeSongText(candidateArtist));
  if (tokensA.length === 0 || tokensB.size === 0) return 0;
  let tokenHits = 0;
  for (const token of tokensA) if (tokensB.has(token)) tokenHits += 1;
  if (tokenHits === 0) return 0;
  return Math.round(15 * (tokenHits / tokensA.length));
};

const durationScore = (canonicalMs, candidateMs) => {
  const a = Number(canonicalMs);
  const b = Number(candidateMs);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 0;
  const diffSeconds = Math.abs(a - b) / 1000;
  if (diffSeconds <= 2) return 20;
  if (diffSeconds <= 5) return 10;
  return 0;
};

const albumScore = (canonicalAlbum, candidateAlbum) => {
  const a = normalizeSongText(canonicalAlbum);
  const b = normalizeSongText(candidateAlbum);
  return a && b && a === b ? 10 : 0;
};

/**
 * 给一个搜索结果打分：标题 50/25/相似度、歌手 30、时长 ≤2s +20 / ≤5s +10、专辑相同 +10。
 * 返回整数总分（最高 110）；低于 MATCH_THRESHOLD(40) 不作为匹配。
 */
export const scoreCandidate = (canonical, candidate, details = null) => {
  if (!canonical || typeof canonical !== 'object' || !candidate || typeof candidate !== 'object') return 0;
  const title = titleScore(canonical.title, candidate.title);
  const artist = artistScore(canonical.artist, candidate.artist);
  const candidateDuration = details && typeof details === 'object' && details.durationMs !== undefined
    ? details.durationMs
    : candidate.durationMs;
  const duration = durationScore(canonical.durationMs, candidateDuration);
  const album = albumScore(canonical.album, candidate.album);
  return title + artist + duration + album;
};

const hostSupportsOmni = (folium) => {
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

/**
 * 创建匹配器。resolveSong 返回：
 *   { status:'matched', song: FoliumSong, provider, how:'resolve'|'search'|'manual', score }
 *   { status:'unmatched', ... , error }
 *   { status:'error', ..., error }
 * 返回的 song 是宿主给的原始 DTO（含 ref，仅本会话有效），绝不整包发给服务端。
 */
export const createTogetherMatcher = ({
  folium,
  log = null,
  now = Date.now,
  sleep = defaultSleep,
  maxConcurrent = 1,
  rateLimit = RATE_LIMIT_PER_MINUTE,
  rateWindowMs = RATE_WINDOW_MS,
  maxSearchProviders = MAX_SEARCH_PROVIDERS,
  retryNetworkMs = RETRY_NETWORK_MS,
  retryRateLimitedMs = RETRY_RATE_LIMITED_MS,
} = {}) => {
  const matchCache = new Map();
  const manualMatches = new Map();
  const inFlight = new Map();
  const callStamps = [];
  const pendingTasks = [];
  let activeCalls = 0;
  let disposed = false;

  const cacheSet = (map, key, value, limit) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value);
  };

  const logWarn = (message, error) => {
    try {
      if (error !== undefined) log?.warn?.(`[together] ${message}`, error);
      else log?.warn?.(`[together] ${message}`);
    } catch { /* 日志失败不影响匹配 */ }
  };

  const omniInstance = () => {
    if (!hostSupportsOmni(folium)) return null;
    return folium?.omni ?? null;
  };

  const listProviders = () => {
    const omni = omniInstance();
    if (!omni || typeof omni.listProviders !== 'function') return [];
    try {
      const providers = omni.listProviders();
      return Array.isArray(providers) ? providers : [];
    } catch (error) {
      logWarn('listProviders failed', error);
      return [];
    }
  };

  const waitForRateSlot = async () => {
    while (!disposed) {
      const current = now();
      while (callStamps.length > 0 && current - callStamps[0] >= rateWindowMs) callStamps.shift();
      if (callStamps.length < rateLimit) return;
      const waitMs = Math.max(1, callStamps[0] + rateWindowMs - current);
      await sleep(Math.min(waitMs, rateWindowMs));
    }
    throw errorWithCode('matcher disposed', 'disposed');
  };

  const runWithRetry = async (fn) => {
    let attempt = 0;
    while (true) {
      if (disposed) throw errorWithCode('matcher disposed', 'disposed');
      await waitForRateSlot();
      if (disposed) throw errorWithCode('matcher disposed', 'disposed');
      callStamps.push(now());
      try {
        return await fn();
      } catch (error) {
        const code = codeOf(error);
        if (attempt >= 1 || (code !== 'rate-limited' && code !== 'network')) throw error;
        attempt += 1;
        let waitMs = code === 'rate-limited' ? retryRateLimitedMs : retryNetworkMs;
        if (code === 'rate-limited') {
          const suggested = Number(error?.retryAfterMs);
          if (Number.isFinite(suggested) && suggested >= 0) waitMs = Math.min(suggested, 5000);
        }
        logWarn(`host call ${code}; retrying once in ${waitMs}ms`, error);
        await sleep(waitMs);
      }
    }
  };

  const pump = () => {
    while (activeCalls < maxConcurrent && pendingTasks.length > 0) {
      const task = pendingTasks.shift();
      activeCalls += 1;
      (async () => {
        try {
          task.resolve(await runWithRetry(task.fn));
        } catch (error) {
          task.reject(error);
        } finally {
          activeCalls -= 1;
          pump();
        }
      })();
    }
  };

  const enqueueHostCall = (fn) => new Promise((resolve, reject) => {
    if (disposed) {
      reject(errorWithCode('matcher disposed', 'disposed'));
      return;
    }
    pendingTasks.push({ fn, resolve, reject });
    pump();
  });

  const doResolve = async (canonical, key, exclude) => {
    const omni = omniInstance();
    if (!omni) {
      return { status: 'unmatched', song: null, provider: null, how: null, score: 0, error: 'omni-unavailable' };
    }
    const providers = listProviders();
    let lastError = '';
    let hadSuccess = false;

    // 1) 同平台同 ID 优先：只在来源出现在 listProviders 里、已配置且支持 resolve 时尝试。
    if (!exclude.has(canonical.source) && typeof omni.resolveSongs === 'function') {
      const provider = providers.find((item) => providerIdOf(item) === canonical.source);
      if (provider && isProviderConfigured(provider) && providerCanResolve(provider)) {
        try {
          const resolution = await enqueueHostCall(async () => {
            const result = await omni.resolveSongs([{ source: canonical.source, id: canonical.id }]);
            const list = Array.isArray(result) ? result : (Array.isArray(result?.results) ? result.results : []);
            const first = list[0] ?? null;
            if (first?.status === 'failed' && (first.code === 'rate-limited' || first.code === 'network')) {
              throw errorWithCode(`resolveSongs ${first.code}`, String(first.code));
            }
            return first;
          });
          if (resolution?.status === 'found' && hasRef(resolution.song)) {
            const matched = {
              status: 'matched',
              song: resolution.song,
              provider: canonical.source,
              how: 'resolve',
              score: 100,
            };
            cacheSet(matchCache, key, matched, MATCH_CACHE_LIMIT);
            return { ...matched };
          }
          if (resolution?.status === 'failed') lastError = String(resolution.code || 'failed');
        } catch (error) {
          lastError = codeOf(error) || 'resolve-failed';
          logWarn(`resolveSongs failed for ${canonical.source}`, error);
        }
      }
    }

    // 2) 搜索：宿主当前选中的源优先，其余按宿主顺序；最多尝试 maxSearchProviders 个源。
    const query = `${canonical.title} ${canonical.artist}`.trim().slice(0, 200);
    if (!query) {
      return { status: 'unmatched', song: null, provider: null, how: null, score: 0, error: 'empty-query' };
    }
    let best = null;
    let attempts = 0;
    if (typeof omni.searchSongs === 'function') {
      const searchProviders = providers
        .filter((provider) => {
          const id = providerIdOf(provider);
          return id && !exclude.has(id) && isProviderConfigured(provider) && providerCanSearch(provider);
        })
        .sort((a, b) => Number(b?.selected === true) - Number(a?.selected === true));
      for (const provider of searchProviders) {
        if (attempts >= maxSearchProviders) break;
        const providerId = providerIdOf(provider);
        attempts += 1;
        let page;
        try {
          page = await enqueueHostCall(() => omni.searchSongs(query, { providerId, limit: SEARCH_RESULT_LIMIT }));
          hadSuccess = true;
        } catch (error) {
          lastError = codeOf(error) || 'search-failed';
          logWarn(`searchSongs failed for ${providerId}`, error);
          continue;
        }
        const items = Array.isArray(page?.items)
          ? page.items
          : (Array.isArray(page?.results) ? page.results : []);
        for (const candidate of items) {
          if (!hasRef(candidate)) continue;
          let details = null;
          if (typeof omni.describeSong === 'function') {
            try { details = omni.describeSong(candidate); } catch { details = null; }
          }
          const score = scoreCandidate(canonical, candidate, details);
          if (!best || score > best.score) {
            best = {
              status: 'matched',
              song: candidate,
              provider: providerId,
              how: 'search',
              score,
            };
          }
        }
        // 选中的源已经给出强匹配（标题完全一致 + 歌手重合等），不必再消耗其它来源的额度。
        if (best && best.score >= 80) break;
      }
    }

    if (best && best.score >= MATCH_THRESHOLD) {
      cacheSet(matchCache, key, { ...best }, MATCH_CACHE_LIMIT);
      return { ...best };
    }
    if (!hadSuccess && lastError) {
      return { status: 'error', song: null, provider: null, how: null, score: best?.score ?? 0, error: lastError };
    }
    return {
      status: 'unmatched',
      song: null,
      provider: null,
      how: null,
      score: best?.score ?? 0,
      error: lastError || '',
    };
  };

  const resolveSong = async (canonicalInput, options = {}) => {
    const canonical = sanitizeCanonicalSong(canonicalInput);
    if (!canonical) {
      return { status: 'unmatched', song: null, provider: null, how: null, score: 0, error: 'invalid-song' };
    }
    const key = songKey(canonical);
    if (!key) {
      return { status: 'unmatched', song: null, provider: null, how: null, score: 0, error: 'invalid-song' };
    }
    const rawExclude = options?.excludeProviders;
    const exclude = new Set(
      Array.isArray(rawExclude)
        ? rawExclude.map(String)
        : (rawExclude && typeof rawExclude[Symbol.iterator] === 'function' ? [...rawExclude].map(String) : []),
    );
    const manual = manualMatches.get(key);
    if (manual && hasRef(manual)) {
      return {
        status: 'matched',
        song: manual,
        provider: String(manual.source || canonical.source || ''),
        how: 'manual',
        score: 100,
      };
    }
    if (matchCache.has(key)) return { ...matchCache.get(key) };
    if (disposed) {
      return { status: 'error', song: null, provider: null, how: null, score: 0, error: 'disposed' };
    }
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = doResolve(canonical, key, exclude)
      .catch((error) => ({
        status: 'error',
        song: null,
        provider: null,
        how: null,
        score: 0,
        error: codeOf(error) || 'resolve-failed',
      }))
      .finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return promise;
  };

  const setManualMatch = (canonicalKey, foliumSong) => {
    const key = typeof canonicalKey === 'string' ? canonicalKey : songKey(canonicalKey);
    if (!key || !foliumSong || typeof foliumSong !== 'object') return false;
    cacheSet(manualMatches, key, { ...foliumSong }, MANUAL_MATCH_LIMIT);
    matchCache.delete(key);
    return true;
  };

  const getManualMatch = (canonicalKey) => {
    const key = typeof canonicalKey === 'string' ? canonicalKey : songKey(canonicalKey);
    if (!key) return null;
    return manualMatches.get(key) ?? null;
  };

  const clearManualMatch = (canonicalKey) => {
    const key = typeof canonicalKey === 'string' ? canonicalKey : songKey(canonicalKey);
    if (!key) return;
    manualMatches.delete(key);
  };

  const clearCache = (canonicalKey) => {
    if (canonicalKey === undefined || canonicalKey === null) {
      matchCache.clear();
      return;
    }
    const key = typeof canonicalKey === 'string' ? canonicalKey : songKey(canonicalKey);
    if (key) matchCache.delete(key);
  };

  const dispose = () => {
    disposed = true;
    matchCache.clear();
    manualMatches.clear();
    inFlight.clear();
    while (pendingTasks.length > 0) {
      const task = pendingTasks.shift();
      task.reject(errorWithCode('matcher disposed', 'disposed'));
    }
  };

  return {
    resolveSong,
    setManualMatch,
    getManualMatch,
    clearManualMatch,
    clearCache,
    clearManualMatches: () => manualMatches.clear(),
    dispose,
    scoreCandidate,
    normalizeSongText,
    _test: {
      scoreCandidate,
      normalizeSongText,
      tokenizeSongText,
      titleScore,
      artistScore,
      durationScore,
      albumScore,
      MATCH_THRESHOLD,
    },
    get disposed() { return disposed; },
  };
};

export default createTogetherMatcher;

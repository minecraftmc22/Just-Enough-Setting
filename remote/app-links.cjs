/*
 * 手机配套 App 的下载地址：从 GitHub Releases 取安卓 / iOS 各自最新的那一个版本。
 *
 * 为什么要在主进程里查：面板上的「手机配套 APP 下载」和扫二维码后手机打开的那个网页，
 * 都得给出「最新版」的链接。写死版本号过几天就过期，而 GitHub 的 releases 是同一个仓库
 * 里混着两套 tag（安卓 `v1.10.9`、iOS `ios-v1.10.9`），`/releases/latest` 只会给其中最新
 * 建的那个，所以必须自己拉列表按 tag 前缀筛。
 *
 * 网络不可达（大陆直连 GitHub API 常失败）时不报错：沿用上一次成功的结果，没有就退回
 * releases 页面。缓存落 api.storage，重启 Folia 也不会每次重新查。
 */

'use strict';

const REPO = 'minecraftmc22/folia-remote';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=50`;
const STORAGE_KEY = 'remote.applinks.v1';
/** 成功查过一次就 6 小时内不再查：版本号不会按分钟变，没必要每个面板都打一次 API。 */
const REFRESH_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 7000;

/**
 * 兜底地址：查询失败且从未成功过时用。「latest」对安卓基本够用（iOS 的 tag 也在这个仓库，
 * 但 `q=ios-` 能在 releases 页面上筛出 iOS 那几条）。
 */
const FALLBACK = Object.freeze({
  android: {
    version: '',
    tag: '',
    url: `https://github.com/${REPO}/releases/latest`,
    apkUrl: '',
  },
  ios: {
    version: '',
    tag: '',
    url: `https://github.com/${REPO}/releases?q=ios-`,
    apkUrl: '',
  },
});

/** `v1.10.9` / `ios-v1.10.9` → [1,10,9]；不是纯数字版本返回 null。 */
const versionParts = (tag) => {
  const text = String(tag || '').trim().replace(/^ios-v/i, '').replace(/^v/i, '');
  if (!/^\d+(\.\d+)*$/.test(text)) return null;
  return text.split('.').map((part) => Number(part) || 0);
};

/** 比较两个 tag 的版本号（大者在前）。解析不了的排到最后。 */
const compareTags = (a, b) => {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  const size = Math.max(left.length, right.length);
  for (let i = 0; i < size; i += 1) {
    const diff = (right[i] || 0) - (left[i] || 0);
    if (diff) return diff;
  }
  return 0;
};

const shapeRelease = (release) => {
  const tag = String(release?.tag_name || '');
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const apk = assets.find((asset) => /\.apk$/i.test(String(asset?.name || '')));
  return {
    version: tag.replace(/^ios-v/i, '').replace(/^v/i, ''),
    tag,
    url: String(release?.html_url || ''),
    apkUrl: apk ? String(apk.browser_download_url || '') : '',
  };
};

/**
 * @param {object} options
 * @param {object} [options.storage] `api.storage`（异步 get/set）
 * @param {object} [options.log] `api.log`
 */
function createAppLinks({ storage = null, log = null } = {}) {
  /** @type {{android: object|null, ios: object|null, fetchedAt: number}} */
  let state = { android: null, ios: null, fetchedAt: 0 };
  /** 同时在跑的查询：面板和手机网页可能几乎同时问，别打两份 API。 */
  let inflight = null;

  const persist = () => {
    if (!storage?.set) return;
    Promise.resolve(storage.set(STORAGE_KEY, state)).catch((error) => {
      log?.warn?.('remote: could not persist the app download links', error);
    });
  };

  /** 恢复缓存。恢复完才允许查网络，否则会把刚读到的旧值又当成「没有」再查一次。 */
  const ready = (storage?.get
    ? Promise.resolve(storage.get(STORAGE_KEY)).then((stored) => {
      if (stored && typeof stored === 'object') {
        const android = stored.android && typeof stored.android === 'object' ? stored.android : null;
        const ios = stored.ios && typeof stored.ios === 'object' ? stored.ios : null;
        state = {
          android: android && android.url ? android : null,
          ios: ios && ios.url ? ios : null,
          fetchedAt: Number(stored.fetchedAt) || 0,
        };
      }
    }).catch((error) => {
      log?.warn?.('remote: could not restore the app download links', error);
    })
    : Promise.resolve());

  /** 当前能给的地址：查到的优先，没查过就退回固定页面（永远有东西可点）。 */
  const links = () => ({
    android: state.android || FALLBACK.android,
    ios: state.ios || FALLBACK.ios,
    fetchedAt: state.fetchedAt,
    resolved: Boolean(state.android || state.ios),
  });

  const fetchLatest = async () => {
    if (typeof fetch !== 'function') return links();
    let response = null;
    try {
      response = await fetch(RELEASES_API, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: 'application/vnd.github+json',
          // GitHub 对没有 User-Agent 的请求直接 403。
          'User-Agent': 'Just-Enough-Setting-Folia-Mod',
        },
      });
    } catch (error) {
      log?.warn?.('remote: could not reach GitHub for the app download links', error);
      return links();
    }
    if (!response.ok) {
      log?.warn?.(`remote: GitHub releases returned ${response.status}`);
      return links();
    }
    let list = null;
    try {
      list = await response.json();
    } catch (error) {
      log?.warn?.('remote: could not parse the GitHub releases list', error);
      return links();
    }
    if (!Array.isArray(list)) return links();
    // 草稿不对外；预发布（beta）只在没有正式版时兜底——用户点「下载」是要能直接装的版本。
    const stable = list.filter((item) => item && !item.draft && !item.prerelease);
    const pool = stable.length ? stable : list.filter((item) => item && !item.draft);
    const android = pool
      .filter((item) => /^v\d/.test(String(item.tag_name || '')))
      .sort((a, b) => compareTags(a.tag_name, b.tag_name))[0];
    const ios = pool
      .filter((item) => /^ios-v\d/i.test(String(item.tag_name || '')))
      .sort((a, b) => compareTags(a.tag_name, b.tag_name))[0];
    if (android) state.android = shapeRelease(android);
    if (ios) state.ios = shapeRelease(ios);
    if (android || ios) {
      state.fetchedAt = Date.now();
      persist();
    }
    return links();
  };

  /**
   * 保证拿到尽量新的地址。
   * `force` 只给「用户刚点了下载按钮、结果还是旧值」这一种情况用——正常打开面板不强制刷新。
   */
  const refresh = ({ force = false } = {}) => {
    if (inflight) return inflight;
    if (!force && state.fetchedAt && Date.now() - state.fetchedAt < REFRESH_MS) {
      return Promise.resolve(links());
    }
    inflight = ready.then(fetchLatest).catch((error) => {
      log?.warn?.('remote: app download link refresh failed', error);
      return links();
    }).finally(() => { inflight = null; });
    return inflight;
  };

  return { links, refresh, ready };
}

module.exports = { createAppLinks };

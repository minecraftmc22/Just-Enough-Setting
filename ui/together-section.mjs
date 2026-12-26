// mods/Just-Enough-Setting/ui/together-section.mjs
// 首页整页里的「一起听」区块：三份文件同意门、登录 / 注册、大厅、房间、好友、私信、歌单、历史、通知与诊断。
//
// 使用任何一起听功能前要先过同意门：《用户协议》《隐私政策》《免责声明》读完并同意才放行；
// 门开着时整个区块只画同意页（门禁细节见下面的「功能门」一节）。
//
// 所有服务器读写都经 folium.rpc.call 走 main 侧的 together.* handlers；播放 / 搜索 / 歌词等
// 渲染侧本地能力经 bridge（lib/together-bridge.mjs）拿。界面只画状态，不自己持有房间状态。
// 1.5 秒轮询与 remote-section 一致；列表按数据签名决定是否重画，输入框与表单只建一次，
// 轮询不会把正在输入的文本框或二次确认状态冲掉。

const VERSION = new URL(import.meta.url).search;

const {
  TOKENS, copyText, createButton, createButtonRow, createConfirmButton, createDisclosure,
  createSelect, createSlider, createSwitch, createTextarea, createTextInput,
  debounce, el, setText,
} = await import(`./dom.mjs${VERSION}`);
const { renderQr } = await import(`./qr.mjs${VERSION}`);
const { TOGETHER_STYLE } = await import(`./together-style.mjs${VERSION}`);

const STATUS_POLL_MS = 1500;
const MAX_MEMBERS_MIN = 2;
const MAX_MEMBERS_MAX = 50;
const MAX_COVER_BYTES = 262144;
const SLOW_MODES = Object.freeze([0, 3, 5, 10, 30, 60]);
const PROVIDER_IDS = Object.freeze(['netease', 'qq', 'kugou', 'bodian', 'ytm', 'spotify', 'qishui', 'appleMusic', 'fnmusic']);
const ERROR_CODES = new Set([
  'unauthorized', 'invalid-credentials', 'weak-password', 'invalid-username', 'username-taken',
  'registration-closed', 'banned', 'ip-banned', 'rate-limited', 'invalid-password',
  'not-found', 'forbidden', 'not-member', 'not-host', 'disabled', 'invalid-arguments',
  'invalid-max-members', 'payload-too-large', 'sensitive-word',
  'room-not-found', 'room-closed', 'room-full', 'room-banned', 'password-required',
  'wrong-password', 'friends-only', 'approval-required', 'already-member',
  'muted', 'slow-mode', 'blocked', 'dm-not-allowed',
  'queue-full', 'invalid-song', 'queue-empty',
  'playback-not-allowed', 'queue-not-allowed',
  'lyrics-not-found',
  'not-admin', 'ip-not-allowed', 'admin-protected',
  'network', 'timeout', 'disconnected', 'invalid-response', 'http-error', 'internal',
  'server-changed', 'invalid-server-url', 'insecure-server-url', 'redirect-blocked',
]);

const toInt = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
};

const songKeyOf = (song) => (song && song.source && song.id ? `${song.source}:${song.id}` : '');

const formatTime = (timestamp) => {
  const number = Number(timestamp);
  if (!Number.isFinite(number) || number <= 0) return '';
  try {
    const date = new Date(number);
    const pad = (value) => String(value).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } catch {
    return '';
  }
};

const formatDateTime = (timestamp) => {
  const number = Number(timestamp);
  if (!Number.isFinite(number) || number <= 0) return '—';
  try {
    const date = new Date(number);
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  } catch {
    return '—';
  }
};

const formatClock = (value) => {
  const total = Math.max(0, Math.floor(Number(value) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

/** 回环主机：与主进程 together/client.cjs 的 isLoopbackHost 同判 —— 只有这些地址允许明文（本机调试例外）。 */
const isLoopbackHost = (hostname) => {
  let host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    host = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  if (host === 'localhost' || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(v4) && v4.slice(1).every((part) => Number(part) <= 255) && v4[1] === '127';
};

/**
 * 服务器地址输入的分类，与主进程的 parseServerUrl 同判（together 检查逐条对照）：
 *   invalid  —— 不是地址；
 *   insecure —— 非回环主机的显式 http:// / ws://，主进程会拒绝，不会建立明文连接；
 *   loopback —— 回环主机的显式明文，本机调试例外；
 *   secure   —— https://，或不带协议（默认按 HTTPS 连接）。
 * 这里只决定提示文字，真正的拦截在主进程。
 */
export const describeServerInput = (raw) => {
  let text = String(raw || '').trim();
  if (!text) return { kind: 'invalid', explicit: false, loopback: false, url: '' };
  const explicit = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!explicit) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { return { kind: 'invalid', explicit, loopback: false, url: '' }; }
  let proto = url.protocol.toLowerCase();
  if (proto === 'ws:') proto = 'http:';
  else if (proto === 'wss:') proto = 'https:';
  if ((proto !== 'http:' && proto !== 'https:') || !url.hostname || url.username || url.password) {
    return { kind: 'invalid', explicit, loopback: false, url: '' };
  }
  const loopback = isLoopbackHost(url.hostname);
  const kind = proto === 'https:' ? 'secure' : (loopback ? 'loopback' : 'insecure');
  return { kind, explicit, loopback, url: `${proto}//${url.host}` };
};

/**
 * 邀请链接指向的服务器：非回环主机的明文 http 一律改按 https 连接，主机、端口、路径都保留
 * （与主进程迁移旧地址同一规则）。http(s) 链接取的是 origin，canopy:// 链接的 server 参数可以带路径。
 */
const secureServerTarget = (server) => {
  const text = String(server || '').trim().replace(/\/+$/, '');
  if (describeServerInput(server).kind !== 'insecure') return text;
  try {
    const url = new URL(text);
    url.protocol = 'https:';
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return describeServerInput(server).url.replace(/^http:/, 'https:');
  }
};

const normalizeInvite = (raw) => {
  const text = String(raw || '').trim();
  const result = { code: '', server: '', password: '', message: '' };
  if (!text) return result;
  if (/^\d{6}$/.test(text)) {
    result.code = text;
    return result;
  }
  try {
    const url = new URL(text);
    if (url.protocol === 'canopy:') {
      result.code = String(url.searchParams.get('code') || url.searchParams.get('room') || '').trim();
      result.server = String(url.searchParams.get('server') || '').trim();
    } else if (url.protocol === 'http:' || url.protocol === 'https:') {
      result.server = url.origin;
      const hash = url.hash.replace(/^#/, '').trim();
      const codeParam = url.searchParams.get('code') || url.searchParams.get('room') || '';
      const segments = url.pathname.split('/').filter(Boolean);
      result.code = String(codeParam || hash || segments[segments.length - 1] || '').trim();
    }
    result.password = String(url.searchParams.get('password') || '');
    result.message = String(url.searchParams.get('message') || '');
    if (url.protocol === 'canopy:' && /^\d{6}$/.test(result.code)) result.server = result.server || '';
  } catch { /* 不是合法 URL，下面从文本里找 6 位数字 */ }
  if (!/^\d{6}$/.test(result.code)) {
    const match = text.match(/(?:^|\D)(\d{6})(?:\D|$)/);
    result.code = match ? match[1] : '';
  }
  return result;
};

const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
  try {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(file);
  } catch (error) {
    reject(error);
  }
});

/** 节点是不是真的拿着焦点：宿主 Shadow DOM 里 document.activeElement 不可信。 */
const isFocusedNode = (node) => {
  try {
    const scope = node?.getRootNode?.();
    const active = scope && 'activeElement' in scope ? scope.activeElement : null;
    return (active ?? document.activeElement) === node;
  } catch {
    return false;
  }
};

/** 给节点加 class（垫片没有 classList，直接改 className 两边都认）。 */
const addClass = (node, ...names) => {
  if (!node) return node;
  const current = String(node.className || '').split(/\s+/).filter(Boolean);
  names.forEach((name) => { if (name && !current.includes(name)) current.push(name); });
  node.className = current.join(' ');
  return node;
};

/** 设置节点的完整 class（用于切换 is-active 这类状态类）。 */
const setClass = (node, ...names) => {
  if (!node) return node;
  node.className = names.filter(Boolean).join(' ');
  return node;
};

/** 包一张卡片：结构统一由 .jes-tg-card 负责。 */
const createCard = (...children) => {
  const node = el('section', null, ...children);
  return addClass(node, 'jes-tg-card');
};

/** 卡片标题文本。 */
const createCardTitle = (text) => addClass(el('div', null, text), 'jes-tg-card-title');

/**
 * @param {object} options
 * @param {object} options.folium 宿主给的 folium（rpc / ui / playback）
 * @param {(key:string, params?:object)=>string} options.t 翻译函数
 * @param {(message:string, type?:string)=>void} options.toast
 * @param {object|null} [options.bridge] 渲染桥（lib/together-bridge.mjs 的单例），没有时只显示状态
 * @param {boolean} [options.compact] 紧凑布局：挂在播放页右侧面板的标签页里（约 336px 宽）时用，
 *   根节点加 .is-compact，规则在 together-style.mjs；首页整页不传。
 */
export const createTogetherSection = ({ folium, t, toast, bridge = null, compact = false }) => {
  const root = el('section');
  addClass(root, 'jes-tg');
  if (compact) addClass(root, 'is-compact');
  root.style.width = '100%';
  // 紧凑版写在样式表里会被这行内联的 max-width 盖掉，所以在这里直接放开。
  root.style.maxWidth = compact ? 'none' : '1100px';
  root.style.margin = '0 auto';
  root.style.boxSizing = 'border-box';
  const styleNode = el('style', null, TOGETHER_STYLE);
  root.append(styleNode);
  const body = el('div');
  addClass(body, 'jes-tg-body');
  const cleanups = [];

  let disposed = false;
  let status = null;
  let statusLoaded = false;
  let statusError = '';
  let activeTab = 'lobby';
  let authMode = 'login';
  let authError = '';
  let authBusy = false;
  let publicRooms = [];
  let publicRoomsLoading = false;
  let publicRoomsError = '';
  let lastPublicRoomsAt = 0;
  const playlistsState = { list: [], loaded: false, loading: false, error: '', lastAt: 0 };
  const historyState = { sessions: [], played: [], loaded: false, loading: false, error: '', lastAt: 0 };
  let notifications = [];
  let unreadNotifications = 0;
  let notificationSeq = 0;

  const logWarn = (message, error) => {
    try {
      if (typeof folium?.log?.warn === 'function') folium.log.warn(`[together] ${message}`, error);
    } catch { /* 日志失败不影响界面 */ }
  };

  const rpc = async (name, ...args) => {
    try {
      const result = await folium.rpc.call(name, ...args);
      if (result && typeof result === 'object') return result;
      return { ok: result !== false };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };
  const isFailure = (result) => !result || result.ok === false;
  const errorOf = (result) => {
    const code = typeof result?.error === 'string' ? result.error : '';
    if (code && ERROR_CODES.has(code)) return t(`together.error.${code}`);
    const raw = result?.message || result?.error;
    return raw ? String(raw) : t('together.error.generic');
  };
  const failToast = (result) => toast(errorOf(result), 'error');

  const applyStatusPayload = (next) => {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return false;
    if (!('available' in next || 'loggedIn' in next || 'serverUrl' in next || 'user' in next || 'room' in next || 'connection' in next)) {
      return false;
    }
    status = next;
    statusLoaded = true;
    statusError = '';
    return true;
  };

  const user = () => (status?.user && typeof status.user === 'object' ? status.user : null);

  const roomSnapshot = () => {
    const value = status?.room;
    if (!value || typeof value !== 'object') return null;
    if (value.room && typeof value.room === 'object') return value;
    return { room: value, members: [], queue: [], favorites: [], playback: null, messages: [], joinRequests: [] };
  };

  const roomRole = () => {
    const snap = roomSnapshot();
    const room = snap?.room || null;
    const me = user();
    if (!room || !me) {
      return { room, self: null, isHost: false, canPlay: false, canQueue: false, snap };
    }
    const members = Array.isArray(snap.members) ? snap.members : [];
    const self = members.find((member) => member && member.id === me.id) || null;
    const isHost = Boolean(self?.isHost || room.hostId === me.id);
    return {
      room,
      self,
      isHost,
      canPlay: isHost || Boolean(room.allowMemberPlayback) || self?.playbackPermission === true,
      canQueue: isHost || Boolean(room.allowMemberQueue) || self?.queuePermission === true,
      snap,
    };
  };

  const unreadInfo = () => {
    const raw = status?.unread?.dm;
    let bridgeByUser = null;
    try {
      const snapshot = typeof bridge?.getSnapshot === 'function' ? bridge.getSnapshot() : null;
      if (snapshot && snapshot.dmUnreadByUser && typeof snapshot.dmUnreadByUser === 'object') {
        bridgeByUser = snapshot.dmUnreadByUser;
      }
    } catch { /* 桥快照拿不到时只显示总数 */ }
    const mapFor = (value) => {
      const byUser = {};
      let total = 0;
      Object.keys(value || {}).forEach((key) => {
        const count = Number(value[key]) || 0;
        if (count > 0) {
          byUser[key] = count;
          total += count;
        }
      });
      return { byUser, total };
    };
    if (typeof raw === 'number') {
      const mapped = bridgeByUser ? mapFor(bridgeByUser) : null;
      return { total: raw > 0 ? raw : 0, byUser: mapped ? mapped.byUser : null };
    }
    if (raw && typeof raw === 'object') {
      const mapped = mapFor(raw);
      return { total: mapped.total, byUser: mapped.byUser };
    }
    if (bridgeByUser) {
      const mapped = mapFor(bridgeByUser);
      return { total: mapped.total, byUser: mapped.byUser };
    }
    return { total: 0, byUser: {} };
  };

  // ---------------------------------------------------------------- 轮询
  let refreshing = false;
  let refreshQueued = false;
  let pollTick = 0;

  const refreshActiveData = async () => {
    if (disposed || !status?.loggedIn || gateNeedsConsent()) return;
    pollTick += 1;
    if (activeTab === 'lobby') await refreshPublicRooms();
    else if (activeTab === 'playlists') await refreshPlaylists();
    else if (activeTab === 'history') {
      if (!historyState.loaded || pollTick % 4 === 0) await refreshHistory();
    } else if (activeTab === 'room') {
      if (!playlistsState.loaded) await refreshPlaylists();
    } else if (activeTab === 'dm') {
      if (dmTargetId && pollTick % 3 === 0) await loadDmHistory();
    }
  };

  const refresh = async () => {
    if (disposed) return;
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    const result = await rpc('together.status');
    refreshing = false;
    if (disposed) return;
    const payload = result?.status && typeof result.status === 'object' ? result.status : result;
    if (!applyStatusPayload(payload)) {
      statusLoaded = true;
      if (isFailure(result)) statusError = errorOf(result);
    }
    render();
    void evaluateGate();
    if (refreshQueued) {
      refreshQueued = false;
      void refresh();
    }
    await refreshActiveData();
  };

  // ---------------------------------------------------------------- 通用小组件
  const stateSwitch = (label, description, initial, onChange = null) => {
    let value = Boolean(initial);
    const item = createSwitch({
      label,
      description,
      checked: value,
      onChange: (next) => {
        value = Boolean(next);
        onChange?.(value);
      },
    });
    return {
      root: item.root,
      get value() { return value; },
      setChecked(next) {
        value = Boolean(next);
        item.setChecked(value);
      },
      setValue(next) {
        value = Boolean(next);
        item.setChecked(value);
      },
    };
  };

  const makeButtonRow = (...children) => createButtonRow(...children);

  const loadingText = addClass(el('div', null, t('together.loading')), 'jes-tg-empty');

  // ---------------------------------------------------------------- 连接状态
  const connectionDot = el('span', {
    width: '8px', height: '8px', borderRadius: '50%', background: TOKENS.muted, display: 'inline-block', flex: '0 0 auto',
  });
  const connectionText = el('span', { fontSize: '11px', opacity: '0.85' }, '—');
  const connectionRow = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
    connectionDot,
    el('span', { fontSize: '11px', opacity: TOKENS.muted }, `${t('together.connection.label')}:`),
    connectionText), 'jes-tg-pill');

  const renderConnection = () => {
    const connection = status?.connection || {};
    const state = String(connection.state || 'disconnected');
    const available = status?.available !== false;
    let label = t('together.connection.disconnected');
    let color = TOKENS.muted;
    if (!available) {
      label = t('together.unavailable');
      color = '#e5484d';
    } else if (state === 'connected') {
      label = t('together.connection.connected');
      color = '#30a46c';
    } else if (state === 'connecting') {
      label = t('together.connection.connecting');
      color = '#e2a336';
    }
    setText(connectionText, label);
    connectionText.style.color = color;
    connectionDot.style.background = color;
  };

  // ---------------------------------------------------------------- 资源地址 / 头像
  const resolveAssetUrl = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^data:image\//i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith('/')) {
      const base = String(status?.serverUrl || status?.defaultServerUrl || '').trim();
      if (!base) return '';
      try {
        return new URL(raw, base).href;
      } catch {
        return '';
      }
    }
    return '';
  };

  const createAvatarNode = ({ avatar, name, size = 24 }) => {
    const initial = String(name || '').trim().slice(0, 1).toUpperCase() || '?';
    const fallback = el('div', {
      width: `${size}px`, height: `${size}px`, borderRadius: '50%', background: TOKENS.accent, color: '#ffffff',
      display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: '700',
      fontSize: `${Math.max(9, Math.round(size * 0.42))}px`, flex: '0 0 auto', overflow: 'hidden',
    }, initial);
    const wrapper = el('span', {
      width: `${size}px`, height: `${size}px`, borderRadius: '50%', overflow: 'hidden', flex: '0 0 auto', display: 'inline-flex',
    });
    const url = resolveAssetUrl(avatar);
    if (!url) {
      wrapper.append(fallback);
      return wrapper;
    }
    const image = el('img', { width: `${size}px`, height: `${size}px`, objectFit: 'cover', display: 'block', background: TOKENS.soft });
    image.src = url;
    image.alt = String(name || '');
    image.addEventListener('error', () => {
      try {
        if (image.parentNode === wrapper) wrapper.replaceChildren(fallback);
      } catch { /* noop */ }
    });
    wrapper.append(image);
    return wrapper;
  };

  const resolveUserDisplayName = (userId) => {
    const id = String(userId || '');
    if (!id) return '';
    const me = user();
    if (me && me.id === id) return String(me.nickname || me.username || id);
    const friends = Array.isArray(status?.friends) ? status.friends : [];
    const friend = friends.find((item) => item && item.id === id);
    if (friend) return String(friend.nickname || friend.username || id);
    const snap = roomSnapshot();
    const members = Array.isArray(snap?.members) ? snap.members : [];
    const member = members.find((item) => item && item.id === id);
    if (member) return String(member.nickname || member.username || id);
    return id;
  };

  const findRoomMember = (userId) => {
    const snap = roomSnapshot();
    const members = Array.isArray(snap?.members) ? snap.members : [];
    return members.find((item) => item && item.id === userId) || null;
  };

  // 房间封面 / 公开房间封面：保留占位底，加载失败就隐藏图片，不抛出。
  const createCoverNode = (cover, width, height) => {
    const url = resolveAssetUrl(cover);
    if (!url) return null;
    const wrap = el('span', {
      width: `${width}px`, height: `${height}px`, borderRadius: '6px', overflow: 'hidden', flex: '0 0 auto',
      background: TOKENS.soft, display: 'inline-block',
    });
    const image = el('img', { width: `${width}px`, height: `${height}px`, objectFit: 'cover', display: 'block' });
    image.src = url;
    image.alt = '';
    image.addEventListener('error', () => {
      try {
        image.style.display = 'none';
        wrap.style.display = 'none';
      } catch { /* noop */ }
    });
    wrap.append(image);
    return wrap;
  };

  // ---------------------------------------------------------------- 未登录
  const SERVER_HINT_TONES = Object.freeze({
    insecure: Object.freeze({ border: '1px solid rgba(229, 72, 77, 0.6)', background: 'rgba(229, 72, 77, 0.12)', color: '#c92a2a' }),
    notice: Object.freeze({ border: '1px solid rgba(226, 163, 54, 0.55)', background: 'rgba(226, 163, 54, 0.12)', color: '#c98a1a' }),
  });
  const createServerEditor = () => {
    let dirty = false;
    // 输入时跟着变的提示：被拦下的明文地址（红）、本机调试例外 / 默认按 HTTPS（黄）。
    const warning = el('div', {
      display: 'none', fontSize: '11px', lineHeight: '1.5', padding: '5px 7px', borderRadius: '8px',
      ...SERVER_HINT_TONES.notice,
    }, '');
    // 旧版本保存的明文地址被主进程升级成 HTTPS 后的说明（status.serverUpgrade），换服务器即消失。
    const upgradeNotice = addClass(el('div', {
      display: 'none', fontSize: '11px', lineHeight: '1.5', padding: '5px 7px', borderRadius: '8px',
      border: TOKENS.border, background: TOKENS.softer,
    }, ''), 'jes-tg-server-upgrade');
    const updateWarning = (value) => {
      const described = describeServerInput(value);
      let text = '';
      let tone = SERVER_HINT_TONES.notice;
      if (described.kind === 'insecure') {
        text = t('together.auth.insecureBlocked');
        tone = SERVER_HINT_TONES.insecure;
      } else if (described.kind === 'loopback') {
        text = t('together.auth.loopbackDebug');
      } else if (described.kind === 'secure' && !described.explicit) {
        text = t('together.auth.httpsDefault', { url: described.url });
      }
      setText(warning, text);
      warning.style.display = text ? 'block' : 'none';
      warning.style.border = tone.border;
      warning.style.background = tone.background;
      warning.style.color = tone.color;
    };
    const input = createTextInput({
      label: t('together.auth.serverUrl'),
      description: t('together.auth.serverUrlHint'),
      placeholder: t('together.auth.serverUrlPlaceholder'),
      onChange: () => {
        dirty = true;
        updateWarning(input.value);
      },
      onEnter: () => { void save(); },
    });
    const hint = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');
    const button = addClass(createButton({ label: t('together.auth.saveServer'), onClick: () => { void save(); } }), 'jes-tg-primary');
    const save = async () => {
      const described = describeServerInput(input.value);
      if (described.kind === 'invalid') {
        toast(t('together.auth.serverInvalid'), 'error');
        return false;
      }
      if (described.kind === 'insecure') {
        // 主进程同样会拒绝（insecure-server-url）；地址还没离开界面就直接说明原因。
        toast(t('together.error.insecure-server-url'), 'error');
        return false;
      }
      button.disabled = true;
      const result = await rpc('together.setServer', { url: String(input.value || '').trim().replace(/\/+$/, '') });
      button.disabled = false;
      if (disposed) return false;
      if (isFailure(result)) {
        failToast(result);
        return false;
      }
      dirty = false;
      if (result.status) applyStatusPayload(result.status);
      toast(t('together.auth.serverSaved'), 'success');
      await refresh();
      return true;
    };
    const root = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '8px' },
      input.root,
      warning,
      upgradeNotice,
      makeButtonRow(button),
      hint), 'jes-tg-server-editor');
    return {
      root,
      input,
      sync() {
        if (!status) return;
        const serverUrl = String(status.serverUrl || '');
        const defaultUrl = String(status.defaultServerUrl || '');
        setText(hint, defaultUrl ? t('together.auth.defaultServer', { url: defaultUrl }) : '');
        if (!dirty && !isFocusedNode(input.input)) input.setValue(serverUrl);
        updateWarning(input.value);
        const upgrade = status.serverUpgrade;
        const upgradeText = upgrade?.from && upgrade?.to
          ? t('together.auth.upgradedNotice', { from: String(upgrade.from), to: String(upgrade.to) })
          : '';
        setText(upgradeNotice, upgradeText);
        upgradeNotice.style.display = upgradeText ? 'block' : 'none';
      },
      save,
    };
  };

  const authPane = addClass(el('div', { display: 'none', flexDirection: 'column', gap: '12px' }), 'jes-tg-auth');
  const authServer = createServerEditor();
  const loginTabButton = addClass(createButton({ label: t('together.auth.modeLogin'), onClick: () => setAuthMode('login') }), 'jes-tg-seg-btn');
  const registerTabButton = addClass(createButton({ label: t('together.auth.modeRegister'), onClick: () => setAuthMode('register') }), 'jes-tg-seg-btn');
  const authUsername = createTextInput({
    label: t('together.auth.username'),
    description: t('together.auth.usernameHint'),
    placeholder: t('together.auth.usernamePlaceholder'),
    maxLength: 20,
  });
  const authPassword = createTextInput({
    label: t('together.auth.password'),
    description: t('together.auth.passwordHint'),
    placeholder: t('together.auth.passwordPlaceholder'),
    type: 'password',
    maxLength: 128,
    onEnter: () => { void submitAuth(); },
  });
  const authNickname = createTextInput({
    label: t('together.auth.nickname'),
    description: t('together.auth.nicknameHint'),
    placeholder: t('together.auth.nicknamePlaceholder'),
    maxLength: 32,
    onEnter: () => { void submitAuth(); },
  });
  addClass(authNickname.root, 'jes-tg-span-all');
  const authSubmitButton = addClass(createButton({ label: t('together.auth.loginButton'), onClick: () => { void submitAuth(); } }), 'jes-tg-primary');
  const authMessage = addClass(el('div', { fontSize: '11px', lineHeight: '1.5', minHeight: '16px' }, ''), 'jes-tg-auth-message');

  // ---------------------------------------------------------------- 功能门（三份文件同意）
  // 使用任何一起听功能前，必须先读完并同意《用户协议》《隐私政策》《免责声明》：
  // 门开着时整个区块只画这张同意页，登录 / 注册、大厅、房间与它们的数据轮询全部停掉。
  // 文档正文取 together.consent.get 的 server 字段（服务器优先，拉不到就退回 i18n 内置兜底）；
  // 同意记录由 main 侧按服务器地址落盘，任何一份有版本号的文档与记录不一致时重新开门。
  // 勾选只留在区块内存里（默认不勾、不落盘）；「不同意」只收起页面，不撤销已存的记录。
  const CONSENT_DOC_IDS = ['userAgreement', 'privacyPolicy', 'disclaimer'];
  const CONSENT_DOC_LABEL_KEYS = {
    userAgreement: 'together.consent.tab.userAgreement',
    privacyPolicy: 'together.consent.tab.privacyPolicy',
    disclaimer: 'together.consent.tab.disclaimer',
  };
  const CONSENT_DOC_DEFAULT_KEYS = {
    userAgreement: 'together.auth.agreement.defaultBody',
    privacyPolicy: 'together.consent.defaultPrivacy',
    disclaimer: 'together.consent.defaultDisclaimer',
  };
  const gateState = {
    phase: 'pending', // pending：还没问过 main；open：要门禁；passed：已同意且文档没变
    declined: false,
    declinedSig: '',
    agreed: false,
    activeDoc: 'userAgreement',
    loading: false,
    acceptBusy: false,
    stored: null,
    fetchedFor: null,
    docs: {},
    docUpdatedAt: {},
    docsSig: '',
  };

  const normalizeServerUrl = (value) => String(value || '').trim().replace(/\/+$/, '');
  const currentServerUrl = () => normalizeServerUrl(status?.serverUrl || status?.defaultServerUrl || '');
  const hasDocVersion = (value) => value !== '' && value !== 0 && value !== null && value !== undefined;

  /** 某份文档当前的版本号：没有版本信息（内置兜底或服务器没给）时返回空串，门禁比对会跳过它。 */
  const docUpdatedAtOf = (id) => {
    const value = gateState.docUpdatedAt?.[id];
    return hasDocVersion(value) ? value : '';
  };

  /** 记录比对（拿到数据之后才算）：当前服务器没有同意记录，或任何一份有版本号的文档与记录里的版本不一致，都要重新同意。 */
  function consentMissingFor(stored) {
    if (!stored || typeof stored !== 'object') return true;
    return CONSENT_DOC_IDS.some((id) => {
      const current = docUpdatedAtOf(id);
      return current !== '' && String(stored[`${id}UpdatedAt`]) !== String(current);
    });
  }

  /** 门禁是否还拦着：pending（还没问到结果）与 open（要同意）都算拦着，数据轮询在期间暂停。 */
  function gateNeedsConsent() {
    return gateState.phase !== 'passed';
  }

  /** 文档正文：服务器文档按 locale 选 zh / en；没有服务器文档时取 i18n 内置兜底（渲染时现取，换语言也跟着换）。 */
  function docTextFor(id) {
    const doc = gateState.docs[id];
    if (!doc || !doc.fromServer) return t(CONSENT_DOC_DEFAULT_KEYS[id]);
    const preferZh = String(t.locale || '').startsWith('zh');
    if (preferZh) return doc.zh || doc.en;
    return doc.en || doc.zh;
  }

  /** 解析 together.consent.get 的 server 字段；哪份文档缺正文就把那份退回内置兜底。 */
  function applyServerDocs(server, failed) {
    const raw = server && typeof server === 'object' ? server : null;
    const docs = {};
    CONSENT_DOC_IDS.forEach((id) => {
      let doc = raw && raw[id] && typeof raw[id] === 'object' ? raw[id] : null;
      if (id === 'userAgreement' && (!doc || (!doc.zh && !doc.en))) {
        doc = raw && raw.agreement && typeof raw.agreement === 'object' ? raw.agreement : doc;
      }
      const fromServer = Boolean(!failed && doc && (doc.zh || doc.en));
      docs[id] = {
        zh: fromServer ? String(doc.zh || '') : '',
        en: fromServer ? String(doc.en || '') : '',
        fromServer,
      };
    });
    const updatedAtRaw = raw && raw.updatedAt && typeof raw.updatedAt === 'object' ? raw.updatedAt : {};
    gateState.docUpdatedAt = {
      userAgreement: updatedAtRaw.userAgreement ?? '',
      privacyPolicy: updatedAtRaw.privacyPolicy ?? '',
      disclaimer: updatedAtRaw.disclaimer ?? '',
    };
    const sig = JSON.stringify([gateState.docUpdatedAt, docs]);
    const changed = sig !== gateState.docsSig;
    gateState.docsSig = sig;
    gateState.docs = docs;
    if (changed) gateState.agreed = false; // 文档换新：勾选不复用，重新读完再勾
  }

  /** 更新时间显示：毫秒数字（或纯数字字符串）格式化成日期，服务器自带的其它写法原样显示。 */
  const formatDocUpdatedAt = (value) => {
    const text = String(value ?? '').trim();
    if (text && !/^\d+$/.test(text)) return text;
    return formatDateTime(value);
  };

  /**
   * 问一次 main：拉当前服务器的三份文档与已存的同意记录，算出开门还是放行。
   * 每次 refresh 与 status 事件都会进来，但只有服务器地址变了（或 force）才真的发 RPC——
   * main 侧的 consent.get 每次都会去抓一遍 /api/agreement，不能按 1.5 秒的轮询频率发。
   */
  async function evaluateGate(force = false) {
    if (disposed || gateState.loading) return;
    const serverUrl = currentServerUrl();
    if (!force && gateState.phase !== 'pending' && gateState.fetchedFor === serverUrl) return;
    gateState.loading = true;
    const result = await rpc('together.consent.get');
    gateState.loading = false;
    if (disposed) return;
    gateState.fetchedFor = currentServerUrl();
    applyServerDocs(result?.server, isFailure(result));
    gateState.stored = result?.consent && typeof result.consent === 'object' ? result.consent : null;
    // 拿到记录后直接按比对结果定门：不能用「门还开着/还没问」当依据，否则首次求值会永远开门。
    gateState.phase = consentMissingFor(gateState.stored) ? 'open' : 'passed';
    if (gateState.declined && gateState.declinedSig !== `${gateState.fetchedFor}|${gateState.docsSig}`) {
      gateState.declined = false; // 服务器或文档换了：收回「暂不使用」的收起态，重新展示全文
    }
    render();
  }

  /** 同意并继续：把三份文档当前的 updatedAt 交给 main 落盘，成功后重跑门禁（这次应放行）。 */
  async function acceptConsent() {
    if (gateState.acceptBusy || !gateState.agreed) return;
    gateState.acceptBusy = true;
    renderGate();
    const result = await rpc('together.consent.accept', {
      userAgreementUpdatedAt: docUpdatedAtOf('userAgreement'),
      privacyPolicyUpdatedAt: docUpdatedAtOf('privacyPolicy'),
      disclaimerUpdatedAt: docUpdatedAtOf('disclaimer'),
    });
    gateState.acceptBusy = false;
    if (disposed) return;
    if (isFailure(result)) {
      failToast(result);
      renderGate();
      return;
    }
    gateState.agreed = false; // 勾选不复用：下次文档更新再开门时重新勾
    toast(t('together.consent.acceptedToast'), 'success');
    await evaluateGate(true);
  }

  function declineConsent() {
    gateState.declined = true;
    gateState.agreed = false;
    gateState.declinedSig = `${gateState.fetchedFor}|${gateState.docsSig}`;
    toast(t('together.consent.declinedToast'), 'info');
    renderGate();
  }

  function resumeGate() {
    gateState.declined = false;
    renderGate();
  }

  const gateTitle = addClass(el('div', { lineHeight: '1.5' }, t('together.consent.title')), 'jes-tg-gate-title');
  const gateIntro = addClass(el('div', { lineHeight: '1.5' }, t('together.consent.intro')), 'jes-tg-muted');

  const gateTabButtons = new Map();
  const gateTabsRow = addClass(el('div'), 'jes-tg-segmented');
  CONSENT_DOC_IDS.forEach((id) => {
    const button = addClass(el('button', { fontFamily: TOKENS.font }, t(CONSENT_DOC_LABEL_KEYS[id])), 'jes-tg-seg-btn');
    button.type = 'button';
    button.addEventListener('click', () => {
      gateState.activeDoc = id;
      renderGate();
    });
    gateTabButtons.set(id, button);
    gateTabsRow.append(button);
  });

  const gateDocBody = addClass(el('div', {
    maxHeight: '220px', overflowY: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  }, ''), 'jes-tg-doc');
  const gateDocMeta = addClass(el('div', { lineHeight: '1.45' }, ''), 'jes-tg-muted');
  const gateRefreshButton = createButton({
    label: t('together.action.refresh'),
    onClick: () => { void evaluateGate(true); },
  });
  const gateDocMetaRow = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    gateDocMeta,
    gateRefreshButton), 'jes-tg-card-head');

  const gateCheckbox = el('input', { flex: '0 0 auto', width: '16px', height: '16px', accentColor: TOKENS.accent, cursor: 'pointer', margin: '0' });
  gateCheckbox.type = 'checkbox';
  gateCheckbox.setAttribute('aria-label', t('together.consent.checkboxLabel'));
  gateCheckbox.addEventListener('change', () => {
    gateState.agreed = gateCheckbox.checked === true;
    renderGate();
  });
  const gateConsentRow = addClass(el('label', {
    display: 'flex', alignItems: 'flex-start', gap: '6px', cursor: 'pointer', lineHeight: '1.5',
  }, gateCheckbox, t('together.consent.checkboxLabel')), 'jes-tg-checkrow');

  const gateAcceptButton = addClass(createButton({ label: t('together.consent.accept'), onClick: () => { void acceptConsent(); } }), 'jes-tg-primary');
  const gateDeclineButton = createButton({ label: t('together.consent.decline'), onClick: () => { declineConsent(); } });
  const gateActionsRow = addClass(el('div'), 'jes-tg-form-actions');
  gateActionsRow.append(gateAcceptButton, gateDeclineButton);
  const gateDeclinedBlock = addClass(el('div', { display: 'none', flexDirection: 'column', gap: '6px' },
    el('div', { fontSize: '12px', fontWeight: '600' }, t('together.consent.declinedTitle')),
    el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.5' }, t('together.consent.declinedHint')),
    createButton({ label: t('together.consent.reRead'), onClick: () => { resumeGate(); } })), 'jes-tg-declined');

  const gateContent = el('div', { display: 'flex', flexDirection: 'column', gap: '10px' },
    gateTabsRow,
    gateDocBody,
    gateDocMetaRow,
    gateConsentRow,
    gateActionsRow);
  const gateBox = addClass(el('div', {
    display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px',
    border: TOKENS.border, borderRadius: TOKENS.radius, background: TOKENS.softer,
  }, gateTitle, gateIntro, gateContent, gateDeclinedBlock), 'jes-tg-card', 'jes-tg-gate');
  const consentPane = addClass(el('div', { display: 'none', flexDirection: 'column', gap: '8px' }, gateBox), 'jes-tg-consent');

  function renderGate() {
    const declined = gateState.declined;
    gateTabButtons.forEach((button, id) => {
      const active = id === gateState.activeDoc;
      setClass(button, 'jes-tg-seg-btn', active ? 'is-active' : '');
      button.disabled = declined || gateState.acceptBusy;
    });
    gateContent.style.display = declined ? 'none' : 'flex';
    gateDeclinedBlock.style.display = declined ? 'flex' : 'none';
    const id = gateState.activeDoc;
    const doc = gateState.docs[id] || { fromServer: false };
    setText(gateDocBody, gateState.loading ? t('together.consent.docsLoading') : docTextFor(id));
    const metaParts = [];
    if (!gateState.loading) {
      metaParts.push(`${t('together.auth.agreement.source')}: ${doc.fromServer ? t('together.auth.agreement.sourceServer') : t('together.auth.agreement.sourceDefault')}`);
      const updated = docUpdatedAtOf(id);
      if (updated !== '') metaParts.push(`${t('together.auth.agreement.updatedAt')} ${formatDocUpdatedAt(updated)}`);
      if (!doc.fromServer) metaParts.push(t('together.auth.agreement.fetchFailed'));
    }
    setText(gateDocMeta, metaParts.join(' · '));
    gateRefreshButton.disabled = gateState.loading || gateState.acceptBusy;
    gateRefreshButton.style.opacity = gateRefreshButton.disabled ? '0.55' : '1';
    gateCheckbox.checked = gateState.agreed === true;
    gateAcceptButton.disabled = !gateState.agreed || gateState.acceptBusy;
    gateAcceptButton.style.opacity = gateAcceptButton.disabled ? '0.55' : '1';
    gateDeclineButton.disabled = gateState.acceptBusy;
    gateDeclineButton.style.opacity = gateState.acceptBusy ? '0.55' : '1';
  }

  function setAuthMode(mode) {
    authMode = mode === 'register' ? 'register' : 'login';
    authError = '';
    renderAuth();
  }

  const renderAuth = () => {
    authServer.sync();
    const login = authMode === 'login';
    const paintTab = (button, active) => {
      setClass(button, 'jes-tg-seg-btn', active ? 'is-active' : '');
    };
    paintTab(loginTabButton, login);
    paintTab(registerTabButton, !login);
    authNickname.root.style.display = login ? 'none' : 'flex';
    authSubmitButton.textContent = login ? t('together.auth.loginButton') : t('together.auth.registerButton');
    authSubmitButton.disabled = authBusy;
    authSubmitButton.style.opacity = authBusy ? '0.55' : '1';
    const text = authError || (status?.lastError ? `${t('together.diagnostics.lastError')}: ${status.lastError}` : '');
    setText(authMessage, text);
    authMessage.style.color = authError ? '#e5484d' : '';
    authMessage.style.opacity = authError ? '1' : TOKENS.muted;
  };

  const submitAuth = async () => {
    if (authBusy) return;
    const username = String(authUsername.value || '').trim();
    const password = String(authPassword.value || '');
    const nickname = String(authNickname.value || '').trim();
    if (!username) {
      authError = t('together.auth.missingUsername');
      renderAuth();
      toast(authError, 'error');
      return;
    }
    if (!password) {
      authError = t('together.auth.missingPassword');
      renderAuth();
      toast(authError, 'error');
      return;
    }
    if (authMode === 'register' && password.length < 8) {
      authError = t('together.auth.passwordTooShort');
      renderAuth();
      toast(authError, 'error');
      return;
    }
    authBusy = true;
    authError = '';
    renderAuth();
    const payload = { username, password };
    if (authMode === 'register' && nickname) payload.nickname = nickname;
    const result = await rpc(authMode === 'register' ? 'together.register' : 'together.login', payload);
    authBusy = false;
    if (disposed) return;
    if (isFailure(result)) {
      authError = errorOf(result);
      renderAuth();
      toast(authError, 'error');
      return;
    }
    authError = '';
    authPassword.setValue('');
    if (result.status) applyStatusPayload(result.status);
    toast(t(authMode === 'register' ? 'together.auth.registerSuccess' : 'together.auth.loginSuccess'), 'success');
    activeTab = 'lobby';
    render();
    await refresh();
    void refreshPublicRooms(true);
  };

  const authTabs = addClass(el('div'), 'jes-tg-segmented');
  authTabs.append(loginTabButton, registerTabButton);
  const authFields = addClass(el('div'), 'jes-tg-form-grid');
  authFields.append(authUsername.root, authPassword.root, authNickname.root);
  const authActions = addClass(el('div'), 'jes-tg-form-actions');
  authActions.append(authSubmitButton);
  authPane.append(
    addClass(createCard(authTabs, authFields, authActions, authMessage), 'jes-tg-auth-card'),
    addClass(el('div', null, authServer.root), 'jes-tg-card', 'jes-tg-server-card'),
  );

  // ---------------------------------------------------------------- 已登录外壳
  const mainPane = addClass(el('div', { display: 'none', flexDirection: 'column', gap: '12px' }), 'jes-tg-main');

  const avatarHost = addClass(el('div', { display: 'flex', alignItems: 'center', flex: '0 0 auto' }), 'jes-tg-avatar');
  const profileName = addClass(el('div', {}, ''), 'jes-tg-user-name');
  const profileHandle = addClass(el('div', {}, ''), 'jes-tg-user-handle');
  const profileLogoutButton = addClass(createConfirmButton({
    label: t('together.profile.logout'),
    confirmLabel: t('together.profile.logoutConfirm'),
    onConfirm: async () => {
      const result = await rpc('together.logout');
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      toast(t('together.profile.loggedOut'), 'success');
      resetSessionState();
      await refresh();
    },
  }), 'jes-tg-ghost');
  const profileServer = createServerEditor();
  const profileServerDisclosure = createDisclosure(t('together.profile.server'));
  const profileServerSummary = profileServerDisclosure.root.children[0];
  addClass(profileServerDisclosure.root, 'jes-tg-disclosure');
  profileServerDisclosure.body.append(
    profileServer.root,
    addClass(el('div', {}, t('together.profile.serverHint')), 'jes-tg-muted'));

  // ---------------------------------------------------------------- 个人资料
  let profileNicknameDirty = false;
  const saveProfileNickname = async () => {
    const nickname = String(profileNicknameInput.value || '').trim();
    if (!nickname) {
      toast(t('together.profile.nicknameRequired'), 'error');
      return;
    }
    const result = await rpc('together.updateProfile', { nickname });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    profileNicknameDirty = false;
    if (result.status) applyStatusPayload(result.status);
    toast(t('together.profile.nicknameSaved'), 'success');
    await refresh();
  };
  const profileNicknameInput = createTextInput({
    label: t('together.profile.nickname'),
    description: t('together.profile.nicknameHint'),
    placeholder: t('together.profile.nicknamePlaceholder'),
    maxLength: 32,
    onChange: () => { profileNicknameDirty = true; },
    onEnter: () => { void saveProfileNickname(); },
  });
  const profileNicknameButton = createButton({
    label: t('together.profile.saveNickname'),
    onClick: () => { void saveProfileNickname(); },
  });

  const profileAvatarInput = el('input');
  profileAvatarInput.type = 'file';
  profileAvatarInput.accept = 'image/png,image/jpeg,image/webp';
  profileAvatarInput.style.display = 'none';
  profileAvatarInput.addEventListener('change', async () => {
    const file = profileAvatarInput.files && profileAvatarInput.files[0];
    if (!file) return;
    try {
      if (Number(file.size) > MAX_COVER_BYTES) {
        toast(t('together.profile.avatarTooLarge'), 'error');
        return;
      }
      const dataUrl = await readFileAsDataUrl(file);
      const result = await rpc('together.uploadAvatar', { dataUrl });
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      toast(t('together.profile.avatarSaved'), 'success');
      await refresh();
    } catch {
      toast(t('together.profile.avatarFailed'), 'error');
    } finally {
      profileAvatarInput.value = '';
    }
  });
  const profileAvatarButton = createButton({
    label: t('together.profile.changeAvatar'),
    onClick: () => profileAvatarInput.click(),
  });
  const profileClearAvatarButton = createConfirmButton({
    label: t('together.profile.clearAvatar'),
    confirmLabel: t('together.profile.clearAvatarConfirm'),
    onConfirm: async () => {
      const result = await rpc('together.clearAvatar');
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      toast(t('together.profile.avatarCleared'), 'success');
      await refresh();
    },
  });

  const profileOldPassword = createTextInput({
    label: t('together.profile.oldPassword'),
    placeholder: t('together.profile.passwordPlaceholder'),
    type: 'password',
    maxLength: 128,
  });
  const saveProfilePassword = async () => {
    const oldPassword = String(profileOldPassword.value || '');
    const newPassword = String(profileNewPassword.value || '');
    if (!oldPassword) {
      toast(t('together.profile.oldPasswordRequired'), 'error');
      return;
    }
    if (!newPassword) {
      toast(t('together.profile.newPasswordRequired'), 'error');
      return;
    }
    if (newPassword.length < 8) {
      toast(t('together.auth.passwordTooShort'), 'error');
      return;
    }
    const result = await rpc('together.changePassword', { oldPassword, newPassword });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    profileOldPassword.setValue('');
    profileNewPassword.setValue('');
    toast(t('together.profile.passwordSaved'), 'success');
  };
  const profileNewPassword = createTextInput({
    label: t('together.profile.newPassword'),
    description: t('together.profile.passwordHint'),
    placeholder: t('together.profile.passwordPlaceholder'),
    type: 'password',
    maxLength: 128,
    onEnter: () => { void saveProfilePassword(); },
  });
  const profilePasswordButton = createButton({
    label: t('together.profile.changePassword'),
    onClick: () => { void saveProfilePassword(); },
  });

  const profileEditorDisclosure = createDisclosure(t('together.profile.edit'));
  const profileEditorSummary = profileEditorDisclosure.root.children[0];
  addClass(profileEditorDisclosure.root, 'jes-tg-disclosure');
  addClass(profileNicknameInput.root, 'jes-tg-span-all');
  const profileFieldsGrid = addClass(el('div'), 'jes-tg-form-grid');
  profileFieldsGrid.append(profileNicknameInput.root, profileOldPassword.root, profileNewPassword.root);
  profileEditorDisclosure.body.append(
    profileFieldsGrid,
    addClass(makeButtonRow(profileNicknameButton, profilePasswordButton), 'jes-tg-form-actions'),
    addClass(el('div', {}, t('together.profile.avatar')), 'jes-tg-card-title'),
    addClass(el('div', {}, t('together.profile.avatarHint')), 'jes-tg-muted'),
    makeButtonRow(profileAvatarButton, profileClearAvatarButton, profileAvatarInput),
  );

  const profileUserInfo = el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
    profileName, profileHandle);
  const profileUserChip = addClass(el('div', null, avatarHost, profileUserInfo, profileLogoutButton), 'jes-tg-userchip');
  const profileAccountTools = addClass(el('div', null, profileServerDisclosure.root, profileEditorDisclosure.root), 'jes-tg-account-tools');
  const profileHeader = addClass(el('div', null, profileUserChip, profileAccountTools), 'jes-tg-accountbar');

  let avatarSig = '';
  const renderAvatar = (me) => {
    const avatar = String(me?.avatar || '');
    const name = String(me?.nickname || me?.username || '');
    const url = resolveAssetUrl(avatar);
    const sig = `${url}|${name}|${status?.serverUrl || ''}`;
    if (sig === avatarSig) return;
    avatarSig = sig;
    avatarHost.replaceChildren(createAvatarNode({ avatar, name, size: 36 }));
  };

  const announcementText = addClass(el('div', { flex: '1 1 auto' }, ''), 'jes-tg-announcement-text');
  let announcementSig = '';
  let dismissedAnnouncementId = null;
  const announcementCloseButton = addClass(createButton({
    label: t('together.announcement.dismiss'),
    onClick: () => {
      dismissedAnnouncementId = announcementSig;
      announcementBanner.style.display = 'none';
    },
  }), 'jes-tg-ghost');
  const announcementBanner = addClass(el('div', {
    display: 'none', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
  },
  el('span', { fontSize: '11px', fontWeight: '600' }, t('together.announcement.title')),
  announcementText,
  announcementCloseButton), 'jes-tg-announcement');

  const renderAnnouncement = () => {
    const value = status?.announcement;
    const id = typeof value === 'object' && value ? String(value.id ?? value.text ?? '') : String(value || '');
    const text = typeof value === 'object' && value ? String(value.text || '') : String(value || '');
    announcementSig = id;
    if (!text || (id && dismissedAnnouncementId !== null && id === dismissedAnnouncementId)) {
      announcementBanner.style.display = 'none';
      return;
    }
    setText(announcementText, text);
    announcementBanner.style.display = 'flex';
  };

  const renderProfile = () => {
    const me = user() || {};
    const nickname = String(me.nickname || me.username || '—');
    const username = String(me.username || '');
    setText(profileName, nickname);
    setText(profileHandle, username ? `@${username}` : '');
    const serverUrl = String(status?.serverUrl || status?.defaultServerUrl || '');
    // 明文只可能是回环主机（本机调试例外），在服务器一行里标出来。
    const plainLoopback = describeServerInput(serverUrl).kind === 'loopback';
    setText(
      profileServerSummary,
      serverUrl
        ? `${t('together.profile.server')} · ${serverUrl}${plainLoopback ? ` · ${t('together.auth.transportLoopback')}` : ''}`
        : t('together.profile.server'),
    );
    const displayName = String(me.nickname || me.username || '');
    setText(profileEditorSummary, displayName ? `${t('together.profile.edit')} · ${displayName}` : t('together.profile.edit'));
    renderAvatar(me);
    profileServer.sync();
    if (!profileNicknameDirty && !isFocusedNode(profileNicknameInput.input)) {
      profileNicknameInput.setValue(String(me.nickname || ''));
    }
  };

  // ---------------------------------------------------------------- 标签页
  const TABS = ['lobby', 'room', 'friends', 'dm', 'playlists', 'history', 'notifications', 'diagnostics'];
  const tabNav = addClass(el('div'), 'jes-tg-tabs');
  const tabButtons = new Map();
  const tabBadges = new Map();
  const panes = new Map();
  TABS.forEach((id) => {
    const badge = addClass(el('span', { display: 'none' }, ''), 'jes-tg-tab-badge');
    const button = addClass(el('button', {}, t(`together.tab.${id}`)), 'jes-tg-tab');
    button.type = 'button';
    button.addEventListener('click', () => selectTab(id));
    tabButtons.set(id, button);
    tabBadges.set(id, badge);
    const tabWrap = addClass(el('span', null, button, badge), 'jes-tg-tab-wrap');
    tabNav.append(tabWrap);
    const pane = addClass(el('div', { display: 'none' }), 'jes-tg-pane');
    pane.style.flexDirection = 'column';
    pane.style.gap = '14px';
    panes.set(id, pane);
  });

  const applyTabVisibility = () => {
    TABS.forEach((id) => {
      const button = tabButtons.get(id);
      const active = id === activeTab;
      setClass(button, 'jes-tg-tab', active ? 'is-active' : '');
      panes.get(id).style.display = active ? 'flex' : 'none';
    });
  };

  const renderTabBadges = () => {
    const setBadge = (id, count) => {
      const node = tabBadges.get(id);
      if (!node) return;
      const number = Math.max(0, Number(count) || 0);
      setText(node, number > 99 ? '99+' : String(number));
      node.style.display = number > 0 ? 'inline-block' : 'none';
    };
    const info = unreadInfo();
    setBadge('dm', info.total);
    setBadge('notifications', unreadNotifications);
    setBadge('friends', Array.isArray(status?.friendRequests?.incoming) ? status.friendRequests.incoming.length : 0);
  };

  const renderTabs = () => {
    applyTabVisibility();
    renderTabBadges();
  };

  function selectTab(id) {
    if (!TABS.includes(id)) return;
    activeTab = id;
    applyTabVisibility();
    renderTabBadges();
    if (id === 'lobby') {
      void refreshPublicRooms(true);
    } else if (id === 'playlists') {
      void refreshPlaylists(true);
    } else if (id === 'history') {
      void refreshHistory(true);
    } else if (id === 'dm') {
      if (dmTargetId) {
        void loadDmHistory();
        void markDmRead();
      }
    } else if (id === 'room') {
      void refreshPlaylists();
      syncLyricsState();
      renderRoom();
    } else if (id === 'notifications') {
      unreadNotifications = 0;
      renderNotifications();
      renderTabBadges();
    } else if (id === 'diagnostics') {
      renderDiagnostics();
    }
    renderActiveTab();
  }

  // ---------------------------------------------------------------- 大厅
  const lobbyPane = panes.get('lobby');
  const autoRejoinSwitch = stateSwitch(
    t('together.lobby.autoRejoin'),
    t('together.lobby.autoRejoinHint'),
    true,
    async (value) => {
      const result = await rpc('together.settings.autoRejoin', { enabled: Boolean(value) });
      if (isFailure(result)) failToast(result);
      await refresh();
    },
  );
  const soundSwitch = stateSwitch(
    t('together.lobby.sound'),
    t('together.lobby.soundHint'),
    true,
    async (value) => {
      const result = await rpc('together.settings.sound', { enabled: Boolean(value) });
      if (isFailure(result)) failToast(result);
      await refresh();
    },
  );
  const refreshRoomsButton = addClass(createButton({ label: t('together.action.refresh'), onClick: () => { void refreshPublicRooms(true); } }), 'jes-tg-ghost');
  const publicRoomsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' }), 'jes-tg-list');
  const publicRoomsMessage = addClass(el('div', { display: 'none' }), 'jes-tg-empty');
  const publicRoomRows = new Map();
  const publicRoomsHeader = addClass(el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
    createCardTitle(t('together.lobby.publicRooms')),
    refreshRoomsButton), 'jes-tg-card-head');

  const joinCodeInput = createTextInput({
    label: t('together.lobby.codeLabel'),
    description: t('together.lobby.joinByCodeHint'),
    placeholder: t('together.lobby.codePlaceholder'),
  });
  const joinPasswordInput = createTextInput({
    label: t('together.lobby.joinPassword'),
    placeholder: t('together.lobby.passwordPlaceholder'),
    type: 'password',
    maxLength: 64,
    onEnter: () => { void submitJoinByCode(); },
  });
  const joinMessageInput = createTextInput({
    label: t('together.lobby.joinMessage'),
    placeholder: t('together.lobby.joinMessagePlaceholder'),
  });
  const joinByCodeButton = addClass(createButton({ label: t('together.lobby.joinButton'), onClick: () => { void submitJoinByCode(); } }), 'jes-tg-primary');
  addClass(joinCodeInput.root, 'jes-tg-span-all');
  const joinFields = addClass(el('div', null, joinCodeInput.root, joinPasswordInput.root, joinMessageInput.root), 'jes-tg-form-grid');
  const joinActions = addClass(el('div', null, joinByCodeButton), 'jes-tg-form-actions');
  const joinByCodeBox = addClass(el('section', null,
    createCardTitle(t('together.lobby.joinByCode')),
    joinFields,
    joinActions), 'jes-tg-card', 'jes-tg-join-card');

  const createRoomDisclosure = createDisclosure(t('together.lobby.createRoom'));
  const createTitleInput = createTextInput({ label: t('together.field.title'), placeholder: t('together.field.titlePlaceholder'), maxLength: 60 });
  const createPublicSwitch = stateSwitch(t('together.field.public'), t('together.field.publicHint'), true);
  const createMaxMembersInput = createTextInput({
    label: t('together.field.maxMembers'),
    description: t('together.field.maxMembersHint', { min: MAX_MEMBERS_MIN, max: MAX_MEMBERS_MAX }),
    value: '8',
    type: 'number',
  });
  const createPlaybackSwitch = stateSwitch(t('together.field.allowMemberPlayback'), t('together.field.allowMemberPlaybackHint'), false);
  const createQueueSwitch = stateSwitch(t('together.field.allowMemberQueue'), t('together.field.allowMemberQueueHint'), true);
  const createPasswordInput = createTextInput({
    label: t('together.field.password'),
    description: t('together.field.passwordHint'),
    placeholder: t('together.field.passwordPlaceholder'),
    type: 'password',
    maxLength: 64,
  });
  const createFriendsSwitch = stateSwitch(t('together.field.friendsOnly'), t('together.field.friendsOnlyHint'), false);
  const createApprovalSwitch = stateSwitch(t('together.field.requireApproval'), t('together.field.requireApprovalHint'), false);
  const createInitialQueueSwitch = stateSwitch(
    t('together.lobby.useCurrentQueue'),
    t('together.lobby.useCurrentQueueHint'),
    false,
  );
  const createAnnouncementArea = createTextarea({ rows: 2, placeholder: t('together.field.announcementPlaceholder') });
  createAnnouncementArea.maxLength = 500;
  const createAnnouncementField = el('label', { display: 'flex', flexDirection: 'column', gap: '4px' },
    el('div', { fontSize: '12px' }, t('together.field.announcement')),
    createAnnouncementArea);
  const createDescriptionInput = createTextInput({
    label: t('together.field.description'),
    placeholder: t('together.field.descriptionPlaceholder'),
    maxLength: 200,
  });
  const createThemeInput = createTextInput({
    label: t('together.field.themeColor'),
    description: t('together.field.themeColorHint'),
    value: '#7C9CFF',
    placeholder: '#7C9CFF',
    maxLength: 7,
  });
  let createSlowModeValue = '0';
  const createSlowModeSelect = createSelect({
    label: t('together.field.slowMode'),
    description: t('together.field.slowModeHint'),
    value: '0',
    options: SLOW_MODES.map((seconds) => ({
      value: String(seconds),
      label: seconds === 0 ? t('together.field.slowModeOff') : t('together.field.slowModeSeconds', { n: seconds }),
    })),
    onChange: (value) => { createSlowModeValue = value; },
  });
  let createCoverDataUrl = '';
  const createCoverInput = el('input');
  createCoverInput.type = 'file';
  createCoverInput.accept = 'image/png,image/jpeg,image/webp';
  createCoverInput.style.display = 'none';
  const createCoverName = el('span', { fontSize: '11px', opacity: TOKENS.muted }, t('together.lobby.coverNone'));
  const createCoverButton = createButton({ label: t('together.field.cover'), onClick: () => createCoverInput.click() });
  createCoverInput.addEventListener('change', async () => {
    const file = createCoverInput.files && createCoverInput.files[0];
    if (!file) return;
    try {
      if (Number(file.size) > MAX_COVER_BYTES) {
        toast(t('together.lobby.coverTooLarge'), 'error');
        return;
      }
      createCoverDataUrl = await readFileAsDataUrl(file);
      setText(createCoverName, String(file.name || t('together.field.cover')));
    } catch {
      toast(t('together.lobby.coverFailed'), 'error');
    } finally {
      createCoverInput.value = '';
    }
  });
  const createCoverField = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' },
    el('div', { fontSize: '12px' }, t('together.field.cover')),
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.field.coverHint')),
    makeButtonRow(createCoverButton, createCoverName, createCoverInput));
  const createRoomButton = addClass(createButton({ label: t('together.lobby.createButton'), onClick: () => { void submitCreateRoom(); } }), 'jes-tg-primary');
  addClass(createRoomDisclosure.root, 'jes-tg-disclosure', 'jes-tg-side-disclosure', 'jes-tg-create-room');
  const createFields = addClass(el('div', null,
    createTitleInput.root,
    createDescriptionInput.root,
    createMaxMembersInput.root,
    createPasswordInput.root,
    createThemeInput.root,
    createSlowModeSelect.root), 'jes-tg-form-grid');
  const createSwitches = addClass(el('div', null,
    createPublicSwitch.root,
    createPlaybackSwitch.root,
    createQueueSwitch.root,
    createFriendsSwitch.root,
    createApprovalSwitch.root,
    createInitialQueueSwitch.root), 'jes-tg-switch-grid');
  const createExtras = addClass(el('div', null, createAnnouncementField, createCoverField), 'jes-tg-form-stack', 'jes-tg-span-all');
  const createActions = addClass(makeButtonRow(createRoomButton), 'jes-tg-form-actions');
  createRoomDisclosure.body.append(createFields, createSwitches, createExtras, createActions);

  const lobbySettingsCard = addClass(el('section', null,
    createCardTitle(t('together.lobby.settings')),
    autoRejoinSwitch.root,
    soundSwitch.root), 'jes-tg-card', 'jes-tg-settings-card');
  const publicRoomsCard = addClass(el('section', null, publicRoomsHeader, publicRoomsMessage, publicRoomsHost), 'jes-tg-card', 'jes-tg-public-rooms');
  const lobbyLobbyCol = addClass(el('div', null, publicRoomsCard, joinByCodeBox), 'jes-tg-col');
  const lobbySideCol = addClass(el('div', null, lobbySettingsCard, createRoomDisclosure.root), 'jes-tg-col');
  const lobbyGrid = addClass(el('div', null, lobbyLobbyCol, lobbySideCol), 'jes-tg-grid', 'jes-tg-lobby-grid');
  lobbyPane.append(lobbyGrid);

  // 公开房间按 room.id 复用行：轮询只更新行里的文本/封面，不重建 DOM，
  // 房间密码输入框里正在打的内容与焦点因此不会被 1.5 秒一次的刷新冲掉。
  const buildPublicRoomRow = () => {
    const coverWrap = addClass(el('span', {
      width: '38px', height: '38px', borderRadius: '6px', overflow: 'hidden', flex: '0 0 auto',
      background: TOKENS.soft, display: 'none',
    }), 'jes-tg-room-cover');
    const coverImg = el('img', { width: '38px', height: '38px', objectFit: 'cover', display: 'block' });
    coverImg.addEventListener('error', () => {
      try { coverWrap.style.display = 'none'; } catch { /* noop */ }
    });
    coverWrap.append(coverImg);
    const themeDot = el('span', {
      width: '8px', height: '8px', borderRadius: '50%', display: 'none', flex: '0 0 auto',
    });
    const titleEl = el('span', { fontSize: '12px', fontWeight: '600' }, '');
    const badgesEl = el('span', { display: 'inline-flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' });
    const metaEl = el('div', { fontSize: '11px', opacity: TOKENS.muted }, '');
    const songEl = el('div', { fontSize: '11px', opacity: TOKENS.muted }, '');
    const passwordSlot = el('span', { display: 'inline-flex' });
    const row = {
      root: null, room: null, sig: '', coverSig: '',
      coverWrap, coverImg, themeDot, titleEl, badgesEl, metaEl, songEl, passwordSlot, passwordInput: null,
    };
    const joinButton = createButton({
      label: t('together.action.join'),
      onClick: () => {
        const current = row.room || {};
        void joinRoom({
          code: String(current.code || ''),
          password: row.passwordInput ? String(row.passwordInput.value || '') : '',
          message: '',
        });
      },
    });
    const actionsRow = addClass(el('div', { display: 'flex', gap: '6px', alignItems: 'flex-end', flexWrap: 'wrap' }, passwordSlot, joinButton), 'jes-tg-row-actions');
    row.root = addClass(el('div', {
      display: 'flex', gap: '8px', alignItems: 'flex-start',
    },
    coverWrap,
    el('div', { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 auto', minWidth: '0' },
      el('div', { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }, themeDot, titleEl, badgesEl),
      metaEl,
      songEl,
      actionsRow)), 'jes-tg-list-item', 'jes-tg-room-item');
    return row;
  };

  const updatePublicRoomRow = (row, room) => {
    const coverUrl = resolveAssetUrl(room.cover);
    const badges = [];
    if (room.hasPassword) badges.push(t('together.lobby.badgePassword'));
    if (room.friendsOnly) badges.push(t('together.lobby.badgeFriendsOnly'));
    if (room.requireApproval) badges.push(t('together.lobby.badgeApproval'));
    const hostName = room.host?.nickname || room.host?.username || room.hostNickname || '';
    const song = room.song && typeof room.song === 'object'
      ? `${room.song.title || ''}${room.song.artist ? ` - ${room.song.artist}` : ''}`
      : '';
    const count = Number(room.memberCount) || 0;
    const max = Number(room.maxMembers) || 0;
    const sig = [
      coverUrl, room.title || '', room.code || '', room.hasPassword ? '1' : '0', room.friendsOnly ? '1' : '0',
      room.requireApproval ? '1' : '0', room.themeColor || '', hostName, count, max, room.isPlaying ? '1' : '0', song,
    ].join('|');
    row.room = room;
    if (sig === row.sig) return;
    row.sig = sig;
    if (coverUrl) {
      if (row.coverSig !== coverUrl) {
        row.coverSig = coverUrl;
        row.coverImg.style.display = 'block';
        row.coverImg.src = coverUrl;
      }
      row.coverWrap.style.display = 'inline-block';
    } else {
      row.coverSig = '';
      row.coverWrap.style.display = 'none';
    }
    if (room.themeColor) {
      row.themeDot.style.display = 'inline-block';
      row.themeDot.style.background = String(room.themeColor);
    } else {
      row.themeDot.style.display = 'none';
    }
    setText(row.titleEl, String(room.title || room.code || ''));
    row.badgesEl.replaceChildren(...badges.map((badge) => el('span', {
      fontSize: '10px', padding: '1px 5px', borderRadius: '999px', border: TOKENS.border, opacity: '0.85',
    }, badge)));
    const metaParts = [];
    if (hostName) metaParts.push(t('together.lobby.host', { name: hostName }));
    metaParts.push(t('together.lobby.members', { count, max }));
    setText(row.metaEl, metaParts.join(' · '));
    setText(row.songEl, room.isPlaying || song
      ? t('together.lobby.song', { title: song || t('together.lobby.noSong') })
      : t('together.lobby.noSong'));
    if (room.hasPassword && !row.passwordInput) {
      row.passwordInput = createTextInput({
        label: t('together.lobby.joinPassword'),
        placeholder: t('together.lobby.passwordPlaceholder'),
        type: 'password',
      });
      row.passwordSlot.replaceChildren(row.passwordInput.root);
    } else if (!room.hasPassword && row.passwordInput) {
      row.passwordInput = null;
      row.passwordSlot.replaceChildren();
    }
  };

  const renderPublicRooms = () => {
    const roomById = new Map();
    const order = [];
    publicRooms.forEach((room, index) => {
      if (!room || typeof room !== 'object') return;
      const key = String(room.id || room.code || `idx-${index}`);
      if (!roomById.has(key)) {
        roomById.set(key, room);
        order.push(key);
      }
    });
    Array.from(publicRoomRows.keys()).forEach((key) => {
      if (roomById.has(key)) return;
      const row = publicRoomRows.get(key);
      row.root.remove();
      publicRoomRows.delete(key);
    });
    publicRoomsMessage.style.display = 'none';
    if (publicRoomsError && !roomById.size) {
      setText(publicRoomsMessage, publicRoomsError);
      publicRoomsMessage.style.display = 'block';
      return;
    }
    if (!roomById.size) {
      setText(publicRoomsMessage, publicRoomsLoading ? t('together.lobby.loading') : t('together.lobby.empty'));
      publicRoomsMessage.style.display = 'block';
      return;
    }
    order.forEach((key, index) => {
      let row = publicRoomRows.get(key);
      if (!row) {
        row = buildPublicRoomRow();
        publicRoomRows.set(key, row);
      }
      updatePublicRoomRow(row, roomById.get(key));
      const reference = publicRoomsHost.childNodes[index] || null;
      if (row.root !== reference) publicRoomsHost.insertBefore(row.root, reference);
    });
  };

  const renderLobby = () => {
    autoRejoinSwitch.setValue(status?.settings?.autoRejoin !== false);
    soundSwitch.setValue(status?.settings?.soundEnabled !== false);
    renderPublicRooms();
  };

  const refreshPublicRooms = async (force = false) => {
    if (disposed || !status?.loggedIn) return;
    if (!force && Date.now() - lastPublicRoomsAt < 2500) return;
    if (publicRoomsLoading) return;
    publicRoomsLoading = true;
    lastPublicRoomsAt = Date.now();
    const result = await rpc('together.rooms.public');
    publicRoomsLoading = false;
    if (disposed) return;
    if (isFailure(result)) {
      publicRoomsError = errorOf(result);
      if (!publicRooms.length) renderPublicRooms();
      return;
    }
    publicRoomsError = '';
    const list = Array.isArray(result)
      ? result
      : (Array.isArray(result.rooms) ? result.rooms : (Array.isArray(status?.publicRooms) ? status.publicRooms : []));
    publicRooms = list;
    renderPublicRooms();
  };

  const joinRoom = async ({ code, password = '', message = '' }) => {
    if (!code) {
      toast(t('together.lobby.codeRequired'), 'error');
      return null;
    }
    const result = await rpc('together.rooms.join', { code, password, message });
    if (isFailure(result)) {
      failToast(result);
      return result;
    }
    if (result.pending) {
      toast(t('together.lobby.joinPending'), 'info');
    } else {
      toast(t('together.lobby.joined'), 'success');
      activeTab = 'room';
      applyTabVisibility();
    }
    await refresh();
    return result;
  };

  const submitJoinByCode = async () => {
    const parsed = normalizeInvite(joinCodeInput.value);
    if (!/^\d{6}$/.test(parsed.code)) {
      toast(t('together.lobby.codeInvalid'), 'error');
      return;
    }
    if (parsed.server) {
      const current = String(status?.serverUrl || '').replace(/\/+$/, '');
      const target = secureServerTarget(parsed.server);
      if (target && target !== current) {
        const saved = await rpc('together.setServer', { url: target });
        if (isFailure(saved)) {
          failToast(saved);
          return;
        }
        if (saved.status) applyStatusPayload(saved.status);
        else await refresh();
      }
    }
    const result = await joinRoom({
      code: parsed.code,
      password: String(joinPasswordInput.value || parsed.password || ''),
      message: String(joinMessageInput.value || parsed.message || ''),
    });
    if (result && !isFailure(result)) {
      joinCodeInput.setValue('');
      joinPasswordInput.setValue('');
      joinMessageInput.setValue('');
    }
  };

  const submitCreateRoom = async () => {
    const title = String(createTitleInput.value || '').trim();
    if (!title) {
      toast(t('together.lobby.titleRequired'), 'error');
      return;
    }
    const maxMembers = Number(String(createMaxMembersInput.value || '').trim());
    if (!Number.isInteger(maxMembers) || maxMembers < MAX_MEMBERS_MIN || maxMembers > MAX_MEMBERS_MAX) {
      toast(t('together.lobby.maxMembersInvalid'), 'error');
      return;
    }
    const payload = {
      title,
      isPublic: createPublicSwitch.value,
      maxMembers,
      allowMemberPlayback: createPlaybackSwitch.value,
      allowMemberQueue: createQueueSwitch.value,
      password: String(createPasswordInput.value || ''),
      friendsOnly: createFriendsSwitch.value,
      requireApproval: createApprovalSwitch.value,
      announcement: String(createAnnouncementArea.value || '').trim(),
      description: String(createDescriptionInput.value || '').trim(),
      themeColor: String(createThemeInput.value || '').trim(),
      slowModeSec: toInt(createSlowModeValue, 0),
    };
    let initialSkipped = 0;
    if (createInitialQueueSwitch.value) {
      if (typeof bridge?.importCurrentQueue === 'function') {
        try {
          const imported = await bridge.importCurrentQueue();
          const songs = Array.isArray(imported?.songs) ? imported.songs : [];
          initialSkipped = Number(imported?.skipped) || 0;
          if (songs.length) payload.initialQueue = songs;
          if (imported?.error) toast(t('together.lobby.initialQueueFailed'), 'error');
        } catch {
          toast(t('together.lobby.initialQueueFailed'), 'error');
        }
      } else {
        toast(t('together.error.bridgeUnavailable'), 'error');
      }
    }
    createRoomButton.disabled = true;
    const result = await rpc('together.rooms.create', payload);
    createRoomButton.disabled = false;
    if (disposed) return;
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    if (createCoverDataUrl) {
      const upload = await rpc('together.rooms.uploadCover', { dataUrl: createCoverDataUrl });
      if (isFailure(upload)) failToast(upload);
      createCoverDataUrl = '';
      setText(createCoverName, t('together.lobby.coverNone'));
    }
    createTitleInput.setValue('');
    createPasswordInput.setValue('');
    createAnnouncementArea.value = '';
    createDescriptionInput.setValue('');
    createInitialQueueSwitch.setValue(false);
    toast(t('together.lobby.created'), 'success');
    if (initialSkipped > 0) toast(t('together.lobby.initialQueueSkipped', { n: initialSkipped }), 'info');
    activeTab = 'room';
    applyTabVisibility();
    await refresh();
    void refreshPublicRooms(true);
  };

  // ---------------------------------------------------------------- 房间
  const roomPane = panes.get('room');
  const roomEmpty = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' },
    addClass(el('div', {}, t('together.room.none')), 'jes-tg-card-title'),
    addClass(el('div', {}, t('together.room.noneHint')), 'jes-tg-muted')), 'jes-tg-card', 'jes-tg-empty-state');
  const roomContent = addClass(el('div', { display: 'none', flexDirection: 'column', gap: '10px' }), 'jes-tg-room-content');
  const roomHeaderHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' }), 'jes-tg-room-hero-host');
  const roomLeaveButton = createConfirmButton({
    label: t('together.room.leave'),
    confirmLabel: t('together.room.leaveConfirm'),
    onConfirm: async () => {
      const result = await rpc('together.rooms.leave');
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      toast(t('together.room.left'), 'success');
      activeTab = 'lobby';
      applyTabVisibility();
      await refresh();
    },
  });
  const roomTopRow = addClass(el('div'), 'jes-tg-room-toolbar');
  roomTopRow.append(roomLeaveButton);

  const membersTitle = createCardTitle(t('together.room.members'));
  const membersHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const joinRequestsTitle = addClass(el('div', {}, t('together.room.joinRequests')), 'jes-tg-subtitle-heading');
  const joinRequestsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const roomSettingsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' }), 'jes-tg-settings-host');

  const playbackTitle = createCardTitle(t('together.room.playback'));
  const nowSongText = addClass(el('div', {}, t('together.room.noSong')), 'jes-tg-now-song');
  const playbackRoleText = addClass(el('div', { opacity: TOKENS.muted }, ''), 'jes-tg-role-pill');
  const prevButton = createButton({ label: t('together.room.playbackPrev'), onClick: () => { void playbackCommand('previous'); } });
  const backButton = createButton({ label: t('together.room.playbackBackward'), onClick: () => { void seekPlaybackBy(-10); } });
  const playPauseButton = addClass(createButton({ label: t('together.room.playbackPlay'), onClick: () => { void togglePlayback(); } }), 'jes-tg-primary');
  const forwardButton = createButton({ label: t('together.room.playbackForward'), onClick: () => { void seekPlaybackBy(10); } });
  const nextButton = createButton({ label: t('together.room.playbackNext'), onClick: () => { void playbackCommand('next'); } });
  const favoriteButton = createButton({ label: t('together.room.favorite'), onClick: () => { void toggleCurrentFavorite(); } });
  const loopButton = createButton({ label: t('together.room.loopOff'), onClick: () => { void cycleLoopMode(); } });
  const shuffleButton = createButton({ label: t('together.room.shuffle'), onClick: () => { void playbackCommand('shuffle'); } });
  const playbackControls = addClass(makeButtonRow(
    prevButton, backButton, playPauseButton, forwardButton, nextButton, favoriteButton, loopButton, shuffleButton,
  ), 'jes-tg-controls');
  const progressFill = el('div', { height: '4px', width: '0%', background: TOKENS.accent, borderRadius: '999px' });
  const progressTrack = el('div', {
    height: '4px', borderRadius: '999px', background: TOKENS.soft, overflow: 'hidden', width: '100%',
  }, progressFill);
  const positionText = el('span', {
    fontSize: '11px', opacity: TOKENS.muted, fontVariantNumeric: 'tabular-nums',
  }, `0:00 / --:--`);
  const progressRow = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '2px' }, progressTrack, positionText), 'jes-tg-progress');

  const manualMatchButton = createButton({ label: t('together.room.manualMatch'), onClick: () => { void runManualSearch(); } });
  const manualMatchHint = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');
  const manualMatchHost = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' });
  const manualMatchBox = el('div', { display: 'none', flexDirection: 'column', gap: '4px' },
    makeButtonRow(manualMatchButton),
    manualMatchHint,
    manualMatchHost);
  const manualMatchSlot = el('div', { display: 'flex', flexDirection: 'column' });

  const syncMatchText = el('span', null, '—');
  const syncDriftText = el('span', null, '—');
  const syncRttText = el('span', null, '—');
  const makeDiagRow = (label, node) => el('div', { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '11px', flexWrap: 'wrap' },
    el('span', { opacity: TOKENS.muted }, label), node);
  const syncBox = el('div', { display: 'flex', flexDirection: 'column', gap: '2px' },
    makeDiagRow(t('together.room.syncMatch'), syncMatchText),
    makeDiagRow(t('together.room.syncDrift'), syncDriftText),
    makeDiagRow(t('together.room.syncRtt'), syncRttText));

  let offsetValue = 0;
  let offsetDirty = false;
  const saveOffsetDebounced = debounce((seconds) => { void applyOffset(seconds); }, 180);
  cleanups.push(() => saveOffsetDebounced.cancel());
  const applyOffset = async (seconds) => {
    const value = Math.max(-2, Math.min(2, Number(seconds) || 0));
    if (typeof bridge?.setOffset === 'function') {
      try {
        bridge.setOffset(value);
      } catch { /* 桥失败时仍保存设置 */ }
    }
    const result = await rpc('together.settings.offset', { seconds: value });
    if (isFailure(result)) {
      failToast(result);
    } else {
      offsetDirty = false;
    }
  };
  const offsetSlider = createSlider({
    label: t('together.room.syncOffset'),
    description: t('together.room.syncOffsetHint'),
    value: 0,
    min: -2,
    max: 2,
    step: 0.05,
    format: (value) => `${value >= 0 ? '+' : ''}${Number(value).toFixed(2)} s`,
    onChange: (value) => {
      offsetValue = value;
      offsetDirty = true;
      saveOffsetDebounced(value);
    },
  });

  const lyricsTitle = createCardTitle(t('together.room.lyrics'));
  const lyricsSourceText = addClass(el('div', {}, ''), 'jes-tg-muted');
  const lyricsHost = addClass(el('div', {
    display: 'flex', flexDirection: 'column', gap: '3px', maxHeight: '170px', overflowY: 'auto',
    padding: '4px 6px', borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
  }), 'jes-tg-lyrics-host');
  let lyricsData = { songKey: '', lines: [], source: 'none', currentIndex: null };
  let lyricsSig = '';
  let lyricLineNodes = [];
  let lyricLineIndex = -1;

  const normalizeLyrics = (value) => {
    if (!value || typeof value !== 'object') return { songKey: '', lines: [], source: 'none', currentIndex: null };
    return {
      songKey: String(value.songKey || ''),
      lines: Array.isArray(value.lines) ? value.lines : [],
      source: String(value.source || 'none'),
      currentIndex: Number.isInteger(value.currentIndex) ? value.currentIndex : null,
    };
  };

  const syncLyricsState = () => {
    if (typeof bridge?.getLyrics !== 'function') {
      lyricsData = { songKey: '', lines: [], source: 'none', currentIndex: null };
      return;
    }
    try {
      const value = bridge.getLyrics();
      if (value && typeof value.then === 'function') {
        value.then((next) => {
          if (disposed) return;
          lyricsData = normalizeLyrics(next);
          renderLyrics();
        }, () => { /* 保留上一份歌词 */ });
        return;
      }
      lyricsData = normalizeLyrics(value);
    } catch { /* 保留上一份歌词 */ }
  };

  const estimateLyricIndex = (lines, playback) => {
    if (!Array.isArray(lines) || !lines.length) return -1;
    let position = 0;
    const local = playback ? readLocalPlaybackNow() : null;
    if (local !== null) {
      // 渲染桥的本地收据位置已经含成员的校准 offset，这里不再重复叠加。
      position = local;
    } else {
      if (playback && playback.song) {
        position = Number(playback.position) || 0;
        if (playback.state === 'playing') {
          const at = Number(playback.at) || Date.now();
          position += Math.max(0, (Date.now() - at) / 1000);
        }
        const duration = Number(playback.duration) || 0;
        if (duration > 0) position = Math.min(position, duration);
      }
      position = Math.max(0, position + (Number(status?.settings?.offsetSeconds) || 0));
    }
    const lyricDuration = Number(playback?.duration) || 0;
    if (lyricDuration > 0) position = Math.min(position, lyricDuration);
    let found = -1;
    lines.forEach((line, index) => {
      const start = Number(line?.startTime);
      if (Number.isFinite(start) && start <= position + 0.05) found = index;
    });
    return found;
  };

  const renderLyrics = () => {
    if (!lyricsHost) return;
    const snap = roomSnapshot();
    const lyrics = lyricsData;
    const sig = `${lyrics.songKey}|${lyrics.source}|${lyrics.lines.length}|${lyrics.lines.map((line) => line?.fullText || '').join('\n')}`;
    if (sig !== lyricsSig) {
      lyricsSig = sig;
      lyricsHost.replaceChildren();
      lyricLineNodes = [];
      lyricLineIndex = -1;
      if (!lyrics.lines.length) {
        lyricsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted, padding: '4px 0' }, t('together.room.lyricsEmpty')));
        setText(lyricsSourceText, t('together.room.lyricsSource.none'));
        return;
      }
      const sourceKey = lyrics.source === 'local' ? 'local' : (lyrics.source === 'room' ? 'room' : 'none');
      setText(lyricsSourceText, t(`together.room.lyricsSource.${sourceKey}`));
      lyrics.lines.forEach((line) => {
        const row = el('div', {
          display: 'flex', flexDirection: 'column', gap: '1px', padding: '2px 4px', borderRadius: '6px',
          fontSize: '11px', lineHeight: '1.45',
        },
        el('span', null, String(line?.fullText ?? line?.text ?? '')),
        line?.translation ? el('span', { fontSize: '10px', opacity: TOKENS.muted }, String(line.translation)) : null);
        lyricsHost.append(row);
        lyricLineNodes.push(row);
      });
    }
    let activeIndex = lyrics.currentIndex;
    if (!Number.isInteger(activeIndex)) {
      activeIndex = estimateLyricIndex(lyrics.lines, snap?.playback || null);
    }
    if (activeIndex === lyricLineIndex) return;
    lyricLineIndex = activeIndex;
    lyricLineNodes.forEach((node, index) => {
      const on = index === activeIndex;
      node.style.fontWeight = on ? '600' : '400';
      node.style.color = on ? TOKENS.accent : '';
      node.style.opacity = on ? '1' : '0.72';
    });
    if (activeIndex >= 0) {
      try {
        // 只滚动歌词容器自己，不调用 scrollIntoView——否则会把整页一起拽到歌词上。
        const node = lyricLineNodes[activeIndex];
        if (node && lyricsHost) {
          const top = Number(node.offsetTop) || 0;
          const height = Number(node.offsetHeight) || 0;
          const viewHeight = Number(lyricsHost.clientHeight) || 0;
          const target = Math.max(0, top - Math.max(0, (viewHeight - height) / 2));
          if (Math.abs((Number(lyricsHost.scrollTop) || 0) - target) > 4) lyricsHost.scrollTop = target;
        }
      } catch { /* 滚动失败不影响歌词高亮 */ }
    }
  };

  const queueTitle = createCardTitle(t('together.room.queue'));
  const queueHint = addClass(el('div', {}, t('together.room.queueSyncHint')), 'jes-tg-muted');
  const queueHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const searchInput = createTextInput({
    label: t('together.room.search'),
    placeholder: t('together.room.searchPlaceholder'),
    onEnter: () => { void runSearch(); },
  });
  let searchProvider = 'auto';
  const providerSelect = createSelect({
    label: t('together.room.searchProvider'),
    value: 'auto',
    options: [
      { value: 'auto', label: t('together.provider.auto') },
      ...PROVIDER_IDS.map((id) => ({ value: id, label: t(`together.provider.${id}`) })),
    ],
    onChange: (value) => { searchProvider = value; },
  });
  const searchButton = addClass(createButton({ label: t('together.room.searchButton'), onClick: () => { void runSearch(); } }), 'jes-tg-primary');
  const searchResultsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  let searchState = { searchId: '', results: [], providers: [], loading: false, error: '', query: '' };
  let searchSig = '';
  const applyPlaylistHost = addClass(el('div'), 'jes-tg-inline-form');
  let applyPlaylistSig = '';
  let selectedPlaylistId = '';

  const importQueueButton = createConfirmButton({
    label: t('together.room.importQueue'),
    confirmLabel: t('together.room.importQueueConfirm'),
    onConfirm: async () => {
      const { isHost, canQueue } = roomRole();
      if (!isHost && !canQueue) {
        toast(t('together.room.queuePermission'), 'error');
        return;
      }
      if (typeof bridge?.importCurrentQueue !== 'function') {
        toast(t('together.error.bridgeUnavailable'), 'error');
        return;
      }
      let imported;
      try {
        imported = await bridge.importCurrentQueue();
      } catch (error) {
        toast(error?.message || t('together.error.generic'), 'error');
        return;
      }
      const songs = Array.isArray(imported?.songs) ? imported.songs : [];
      const skipped = Number(imported?.skipped) || 0;
      if (!songs.length) {
        toast(t('together.room.importQueueEmpty'), 'info');
        return;
      }
      const result = await rpc('together.queue.replace', { songs });
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      toast(t('together.room.importQueueDone', { added: songs.length, skipped }), 'success');
      await refresh();
    },
  });
  const queuePlaylistNameInput = createTextInput({
    label: t('together.room.playlistName'),
    placeholder: t('together.room.playlistNamePlaceholder'),
    maxLength: 60,
  });
  const saveQueuePlaylistButton = addClass(createButton({
    label: t('together.room.savePlaylist'),
    onClick: async () => {
      const { room, snap } = roomRole();
      if (!room) return;
      const name = String(queuePlaylistNameInput.value || '').trim();
      if (!name) {
        toast(t('together.room.playlistNameRequired'), 'error');
        return;
      }
      const songs = (Array.isArray(snap?.queue) ? snap.queue : []).map((item) => item?.song).filter(Boolean);
      const result = await rpc('together.playlists.create', { name, songs, sourceRoomId: room.id });
      if (isFailure(result)) {
        failToast(result);
        return;
      }
      queuePlaylistNameInput.setValue('');
      toast(t('together.room.playlistSaved'), 'success');
      await refreshPlaylists(true);
    },
  }), 'jes-tg-primary');

  const favoritesTitle = createCardTitle(t('together.room.favorites'));
  const favoritesHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');

  const chatTitle = createCardTitle(t('together.room.chat'));
  const chatMessagesHost = addClass(el('div', {
    display: 'flex', flexDirection: 'column', gap: '3px', maxHeight: '180px', overflowY: 'auto',
    padding: '4px 6px', borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
  }), 'jes-tg-messages');
  const chatInput = createTextInput({
    label: t('together.room.chat'),
    placeholder: t('together.room.chatPlaceholder'),
    maxLength: 500,
    onEnter: () => { void sendChat(); },
  });
  const chatSendButton = addClass(createButton({ label: t('together.room.chatSend'), onClick: () => { void sendChat(); } }), 'jes-tg-primary');
  const chatHint = addClass(el('div', {}, ''), 'jes-tg-muted');

  const playbackHead = addClass(el('div', null, playbackTitle, playbackRoleText), 'jes-tg-card-head');
  const lyricsBlock = addClass(el('div', null, lyricsTitle, lyricsSourceText, lyricsHost), 'jes-tg-lyrics-block');
  const playbackDetails = addClass(el('details'), 'jes-tg-disclosure');
  const playbackDetailsBody = el('div', { display: 'flex', flexDirection: 'column', gap: '10px' },
    syncBox,
    manualMatchSlot,
    offsetSlider.root);
  playbackDetails.append(el('summary', null, t('together.room.syncDetails')), playbackDetailsBody);
  const playbackCard = createCard(playbackHead, nowSongText, progressRow, playbackControls, lyricsBlock, playbackDetails);

  const queueHead = addClass(el('div', null, queueTitle, makeButtonRow(importQueueButton)), 'jes-tg-card-head');
  const queueSearchRow = addClass(el('div', null, searchInput.root, providerSelect.root, searchButton), 'jes-tg-search-row');
  const queueSaveRow = addClass(el('div', null, queuePlaylistNameInput.root, saveQueuePlaylistButton), 'jes-tg-inline-form');
  const queueCard = createCard(queueHead, queueHint, queueHost, queueSearchRow, searchResultsHost, applyPlaylistHost, queueSaveRow);
  const favoritesCard = createCard(favoritesTitle, favoritesHost);
  const membersCard = createCard(membersTitle, membersHost, joinRequestsTitle, joinRequestsHost);
  const chatComposer = addClass(el('div', { display: 'flex', alignItems: 'flex-end', gap: '8px', flexWrap: 'wrap' },
    el('div', { flex: '1 1 220px', minWidth: '160px' }, chatInput.root),
    chatSendButton), 'jes-tg-composer');
  const chatCard = createCard(chatTitle, chatMessagesHost, chatComposer, chatHint);
  const roomLeftCol = addClass(el('div', null, playbackCard, queueCard, favoritesCard), 'jes-tg-col');
  const roomRightCol = addClass(el('div', null, membersCard, chatCard, roomSettingsHost), 'jes-tg-col');
  const roomColumns = addClass(el('div', null, roomLeftCol, roomRightCol), 'jes-tg-room-columns');
  roomContent.append(roomTopRow, roomHeaderHost, roomColumns);
  roomPane.append(roomEmpty, roomContent);

  let renderedRoomId = '';
  let roomHeaderSig = '';
  let roomMembersSig = '';
  let roomRequestsSig = '';
  let roomSettingsSig = '';
  let roomQueueSig = '';
  let roomFavoritesSig = '';
  let roomChatSig = '';

  const currentPlayback = () => roomSnapshot()?.playback || null;
  const currentSong = () => currentPlayback()?.song || null;

  /** D 的渲染桥会暴露本地收据位置（getPlaybackNow）；没有它时退回按锚点 + 经过时间估算。 */
  const readLocalPlaybackNow = () => {
    if (typeof bridge?.getPlaybackNow !== 'function') return null;
    try {
      const value = bridge.getPlaybackNow();
      if (value && typeof value.then === 'function') return null;
      let position = Number.NaN;
      if (typeof value === 'number') position = value;
      else if (typeof value === 'string' && value.trim() !== '') position = Number(value);
      else if (value && typeof value === 'object') {
        position = Number(value.position ?? value.currentPosition ?? value.targetPosition);
      }
      if (!Number.isFinite(position)) return null;
      return Math.max(0, position);
    } catch {
      return null;
    }
  };

  const playbackPositionNow = () => {
    const playback = currentPlayback();
    const local = playback ? readLocalPlaybackNow() : null;
    if (local !== null) {
      const duration = Number(playback.duration) || 0;
      return duration > 0 ? Math.min(local, duration) : local;
    }
    if (!playback) return 0;
    let position = Number(playback.position) || 0;
    if (playback.state === 'playing') {
      const at = Number(playback.at) || Date.now();
      position += Math.max(0, (Date.now() - at) / 1000);
    }
    const duration = Number(playback.duration) || 0;
    if (duration > 0) position = Math.min(position, duration);
    return Math.max(0, position);
  };

  let diagCache = {};
  let diagPending = false;
  const readDiagnostics = () => {
    if (typeof bridge?.getDiagnostics !== 'function' || diagPending) return diagCache;
    try {
      const value = bridge.getDiagnostics();
      if (value && typeof value.then === 'function') {
        diagPending = true;
        value.then((next) => {
          diagPending = false;
          if (disposed || !next || typeof next !== 'object') return;
          diagCache = next;
          if (activeTab === 'room') renderPlayback();
          if (activeTab === 'diagnostics') renderDiagnostics();
        }, () => { diagPending = false; });
      } else if (value && typeof value === 'object') {
        diagCache = value;
      }
    } catch { /* 保留上一份诊断 */ }
    return diagCache;
  };

  const sendPlaybackCommand = async (action, payload = {}) => {
    const { canPlay } = roomRole();
    if (!canPlay) {
      toast(t('together.room.playbackNotAllowed'), 'error');
      return null;
    }
    const bridgeFn = bridge?.sendPlaybackCommand || bridge?.playbackCommand || bridge?.sendCommand;
    if (typeof bridgeFn === 'function') {
      try {
        const result = await bridgeFn.call(bridge, action, payload);
        return result ?? { ok: true };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    }
    return rpc('together.playback.command', { action, ...payload });
  };
  const playbackCommand = async (action, payload = {}) => {
    const result = await sendPlaybackCommand(action, payload);
    if (result && result.ok === false) failToast(result);
    return result;
  };
  const togglePlayback = async () => {
    const playback = currentPlayback();
    if (!playback?.song || !roomRole().canPlay) {
      if (!roomRole().canPlay) toast(t('together.room.playbackNotAllowed'), 'error');
      return;
    }
    await playbackCommand(playback.state === 'playing' ? 'pause' : 'play');
  };
  const seekPlaybackBy = async (delta) => {
    const playback = currentPlayback();
    if (!playback?.song) return;
    const duration = Number(playback.duration) || 0;
    let position = playbackPositionNow() + delta;
    position = Math.max(0, position);
    if (duration > 0) position = Math.min(position, duration);
    await playbackCommand('seek', { position });
  };
  const cycleLoopMode = async () => {
    const current = String(currentPlayback()?.loopMode || 'off');
    const next = current === 'off' ? 'all' : (current === 'all' ? 'one' : 'off');
    const result = await playbackCommand('loop', { mode: next });
    if (result && result.ok !== false) await refresh();
  };
  const renderProgress = () => {
    if (!progressFill) return;
    const playback = currentPlayback();
    const hasSong = Boolean(playback?.song);
    const position = hasSong ? playbackPositionNow() : 0;
    const duration = Number(playback?.duration) || 0;
    setText(positionText, `${formatClock(position)} / ${duration > 0 ? formatClock(duration) : '--:--'}`);
    const percent = duration > 0 ? Math.max(0, Math.min(100, (position / duration) * 100)) : 0;
    progressFill.style.width = `${percent.toFixed(1)}%`;
  };

  let manualMatchState = { searchId: '', results: [], loading: false, error: '', open: false };
  let manualMatchSig = '';
  const runManualSearch = async () => {
    if (typeof bridge?.getManualSearch !== 'function') {
      toast(t('together.error.bridgeUnavailable'), 'error');
      return;
    }
    const diag = readDiagnostics();
    const match = diag?.match && typeof diag.match === 'object' ? diag.match : null;
    const song = currentSong() || {};
    const query = [match?.title || song.title || '', match?.artist || song.artist || ''].filter(Boolean).join(' ').trim();
    manualMatchState = { searchId: '', results: [], loading: true, error: '', open: true };
    renderManualMatch();
    let result;
    try {
      result = await bridge.getManualSearch(query || undefined);
    } catch (error) {
      result = { error: error?.message || String(error) };
    }
    if (disposed) return;
    if (!result || result.error) {
      manualMatchState = {
        searchId: '', results: [], loading: false,
        error: String(result?.error || t('together.room.manualMatchFailed')), open: true,
      };
    } else {
      manualMatchState = {
        searchId: String(result.searchId || ''),
        results: Array.isArray(result.results) ? result.results : [],
        loading: false,
        error: '',
        open: true,
      };
    }
    renderManualMatch();
  };
  const chooseManualMatch = async (entry, fallbackIndex) => {
    if (typeof bridge?.setManualMatch !== 'function') {
      toast(t('together.error.bridgeUnavailable'), 'error');
      return;
    }
    const index = Number.isInteger(entry?.index) ? entry.index : fallbackIndex;
    let result;
    try {
      result = await bridge.setManualMatch(manualMatchState.searchId, index);
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    if (result && result.ok === false) {
      failToast(result);
      return;
    }
    manualMatchState = { searchId: '', results: [], loading: false, error: '', open: false };
    toast(t('together.room.manualMatchDone'), 'success');
    diagCache = {};
    readDiagnostics();
    await refresh();
    syncLyricsState();
    renderPlayback();
    renderManualMatch();
  };

  const renderManualMatch = () => {
    if (!manualMatchBox) return;
    const { room, isHost, snap } = roomRole();
    const visible = Boolean(room && !isHost);
    if (!visible) {
      manualMatchBox.remove();
      return;
    }
    if (manualMatchBox.parentNode !== manualMatchSlot) manualMatchSlot.append(manualMatchBox);
    manualMatchBox.style.display = 'flex';
    const diag = readDiagnostics();
    const match = diag?.match && typeof diag.match === 'object' ? diag.match : {};
    const status = String(match?.status || '');
    const label = ['searching', 'matched', 'unmatched', 'manual'].includes(status)
      ? t(`together.room.match.${status}`)
      : t('together.room.match.none');
    setText(manualMatchHint, t('together.room.manualMatchHint', { status: label }));
    const sig = JSON.stringify({
      searchId: manualMatchState.searchId,
      loading: manualMatchState.loading,
      error: manualMatchState.error,
      open: manualMatchState.open,
      hasSong: Boolean(snap?.playback?.song),
      results: manualMatchState.results.map((entry) => [entry?.index, entry?.title, entry?.artist, entry?.album]),
    });
    if (sig === manualMatchSig) return;
    manualMatchSig = sig;
    manualMatchHost.replaceChildren();
    if (!manualMatchState.open) return;
    if (manualMatchState.loading) {
      manualMatchHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.manualMatchSearching')));
      return;
    }
    if (manualMatchState.error) {
      manualMatchHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, manualMatchState.error));
      return;
    }
    if (!manualMatchState.results.length) {
      manualMatchHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.manualMatchEmpty')));
      return;
    }
    manualMatchState.results.forEach((entry, position) => {
      if (!entry || typeof entry !== 'object') return;
      const title = String(entry.title || entry.song?.title || '');
      const sub = [entry.artist || entry.song?.artist, entry.album || entry.song?.album].filter(Boolean).join(' · ');
      manualMatchHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, title),
        el('div', { fontSize: '11px', opacity: TOKENS.muted }, sub)),
      createButton({ label: t('together.room.manualMatchChoose'), onClick: () => { void chooseManualMatch(entry, position); } })), 'jes-tg-list-item'));
    });
  };

  const toggleCurrentFavorite = async () => {
    const song = currentSong();
    if (!song) return;
    const key = songKeyOf(song);
    const favorites = Array.isArray(roomSnapshot()?.favorites) ? roomSnapshot().favorites : [];
    const isFavorite = Boolean(key) && favorites.some((item) => item && (item.songKey === key || songKeyOf(item.song) === key));
    const result = await rpc('together.favorites.toggle', { song });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    toast(t(isFavorite ? 'together.room.unfavorited' : 'together.room.favorited'), 'success');
    await refresh();
  };

  const playQueueItem = async (itemId) => {
    if (!roomRole().canPlay) {
      toast(t('together.room.playbackNotAllowed'), 'error');
      return;
    }
    const result = await rpc('together.queue.play', { itemId });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    await refresh();
  };
  const removeQueueItem = async (itemId) => {
    if (!roomRole().canQueue) {
      toast(t('together.room.queuePermission'), 'error');
      return;
    }
    const result = await rpc('together.queue.remove', { itemId });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    toast(t('together.room.queueRemoveToast'), 'success');
    await refresh();
  };
  const moveQueueItem = async (itemId, toIndex) => {
    if (!roomRole().canQueue) {
      toast(t('together.room.queuePermission'), 'error');
      return;
    }
    if (toIndex < 0) return;
    const result = await rpc('together.queue.move', { itemId, toIndex });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    toast(t('together.room.queueMoveToast'), 'success');
    await refresh();
  };

  const runSearch = async () => {
    const query = String(searchInput.value || '').trim();
    if (!query) return;
    if (typeof bridge?.searchSongs !== 'function') {
      toast(t('together.error.bridgeUnavailable'), 'error');
      return;
    }
    searchState = { searchId: '', results: [], providers: [], loading: true, error: '', query };
    renderSearchResults();
    let result;
    try {
      result = await bridge.searchSongs(query, searchProvider === 'auto' ? undefined : searchProvider);
    } catch (error) {
      result = { error: error?.message || String(error) };
    }
    if (disposed) return;
    if (!result || result.error) {
      searchState = {
        searchId: '', results: [], providers: [], loading: false,
        error: String(result?.error || t('together.room.searchFailed')), query,
      };
    } else {
      searchState = {
        searchId: String(result.searchId || ''),
        results: Array.isArray(result.results) ? result.results : [],
        providers: Array.isArray(result.providers) ? result.providers : [],
        loading: false,
        error: '',
        query,
      };
    }
    renderSearchResults();
  };

  const addSearchResult = async (entry, position, fallbackIndex) => {
    if (!roomRole().canQueue) {
      toast(t('together.room.queuePermission'), 'error');
      return;
    }
    const index = Number.isInteger(entry?.index) ? entry.index : fallbackIndex;
    if (typeof bridge?.addSearchResult === 'function') {
      try {
        const result = await bridge.addSearchResult({ searchId: searchState.searchId, index, position });
        if (result && result.ok === false) {
          failToast(result);
          return;
        }
      } catch (error) {
        toast(error?.message || t('together.error.generic'), 'error');
        return;
      }
    } else if (entry?.song) {
      const result = await rpc('together.queue.add', { song: entry.song, position });
      if (isFailure(result)) {
        failToast(result);
        return;
      }
    } else {
      toast(t('together.error.bridgeUnavailable'), 'error');
      return;
    }
    toast(t(position === 'next' ? 'together.room.queueNextToast' : 'together.room.queueAddToast'), 'success');
    await refresh();
  };

  const renderSearchResults = () => {
    if (!searchResultsHost) return;
    const sig = JSON.stringify(searchState);
    if (sig === searchSig) return;
    searchSig = sig;
    searchResultsHost.replaceChildren();
    if (searchState.loading) {
      searchResultsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.searching')));
      return;
    }
    if (searchState.error) {
      searchResultsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, searchState.error));
      return;
    }
    if (!searchState.results.length) {
      if (searchState.query) {
        searchResultsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.searchEmpty')));
      }
      return;
    }
    searchState.results.forEach((entry, position) => {
      if (!entry || typeof entry !== 'object') return;
      const title = String(entry.title || entry.song?.title || '');
      const sub = [entry.artist || entry.song?.artist, entry.album || entry.song?.album].filter(Boolean).join(' · ');
      searchResultsHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, title),
        el('div', { fontSize: '11px', opacity: TOKENS.muted }, sub)),
      createButton({ label: t('together.room.queueAdd'), onClick: () => { void addSearchResult(entry, 'end', position); } }),
      createButton({ label: t('together.room.queueNext'), onClick: () => { void addSearchResult(entry, 'next', position); } })),
      'jes-tg-list-item'));
    });
  };

  const renderQueue = () => {
    const { room, snap, canPlay, canQueue } = roomRole();
    const queue = Array.isArray(snap?.queue) ? snap.queue : [];
    const sig = JSON.stringify({
      roomId: room?.id || '',
      canPlay,
      canQueue,
      items: queue.map((item) => [item?.id, item?.song, item?.addedBy]),
    });
    if (sig === roomQueueSig) return;
    roomQueueSig = sig;
    queueHost.replaceChildren();
    if (!queue.length) {
      queueHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.queueEmpty')));
      return;
    }
    queue.forEach((item, index) => {
      if (!item || typeof item !== 'object') return;
      const song = item.song || {};
      const artist = String(song.artist || '');
      const addedBy = item.addedBy?.nickname || item.addedBy?.username || '';
      const queueRow = addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('span', { fontSize: '11px', opacity: TOKENS.muted, flex: '0 0 auto', minWidth: '18px', textAlign: 'right' }, String(index + 1)),
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, String(song.title || '—')),
        el('div', { fontSize: '11px', opacity: TOKENS.muted }, [artist, addedBy ? t('together.room.queueAddedBy', { name: addedBy }) : ''].filter(Boolean).join(' · '))),
      addClass(makeButtonRow(
        createButton({ label: t('together.room.queuePlay'), disabled: !canPlay, onClick: () => { void playQueueItem(item.id); } }),
        createButton({ label: t('together.room.queueMoveUp'), disabled: !canQueue || index === 0, onClick: () => { void moveQueueItem(item.id, index - 1); } }),
        createButton({ label: t('together.room.queueMoveDown'), disabled: !canQueue || index === queue.length - 1, onClick: () => { void moveQueueItem(item.id, index + 1); } }),
        createButton({ label: t('together.action.remove'), disabled: !canQueue, onClick: () => { void removeQueueItem(item.id); } })), 'jes-tg-row-actions')));
      queueHost.append(queueRow);
    });
  };

  const applyPlaylistToRoom = async (playlistId) => {
    const { room, canQueue } = roomRole();
    if (!room) {
      toast(t('together.playlists.applyNoRoom'), 'error');
      return;
    }
    if (!canQueue) {
      toast(t('together.room.queuePermission'), 'error');
      return;
    }
    if (!playlistId) return;
    const result = await rpc('together.queue.applyPlaylist', { playlistId });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    toast(t('together.room.applyPlaylistDone'), 'success');
    await refresh();
  };

  const renderApplyPlaylist = () => {
    if (!applyPlaylistHost) return;
    const list = playlistsState.list;
    const { room, canQueue } = roomRole();
    if (list.length && (!selectedPlaylistId || !list.some((playlist) => String(playlist?.id) === selectedPlaylistId))) {
      selectedPlaylistId = String(list[0].id);
    }
    const sig = JSON.stringify({ list: list.map((playlist) => [playlist?.id, playlist?.name]), selected: selectedPlaylistId, canQueue, hasRoom: Boolean(room) });
    if (sig === applyPlaylistSig) return;
    applyPlaylistSig = sig;
    applyPlaylistHost.replaceChildren();
    if (!list.length) {
      applyPlaylistHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.applyPlaylistEmpty')));
      return;
    }
    const select = createSelect({
      label: t('together.room.applyPlaylistSelect'),
      value: selectedPlaylistId,
      options: list.map((playlist) => ({ value: String(playlist.id), label: String(playlist.name || playlist.id) })),
      onChange: (value) => { selectedPlaylistId = value; },
    });
    applyPlaylistHost.append(
      select.root,
      createButton({
        label: t('together.room.applyPlaylist'),
        disabled: !canQueue || !room,
        onClick: () => { void applyPlaylistToRoom(selectedPlaylistId); },
      }),
    );
  };

  const renderFavorites = () => {
    const { snap } = roomRole();
    const favorites = Array.isArray(snap?.favorites) ? snap.favorites : [];
    const sig = JSON.stringify(favorites.map((item) => [item?.songKey || songKeyOf(item?.song), item?.song, item?.addedBy]));
    if (sig === roomFavoritesSig) return;
    roomFavoritesSig = sig;
    favoritesHost.replaceChildren();
    if (!favorites.length) {
      favoritesHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.room.favoritesEmpty')));
      return;
    }
    favorites.forEach((item) => {
      if (!item || typeof item !== 'object') return;
      const song = item.song || {};
      const addedBy = item.addedBy?.nickname || item.addedBy?.username || '';
      favoritesHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, String(song.title || '')),
        el('div', { fontSize: '11px', opacity: TOKENS.muted }, [song.artist, addedBy ? t('together.room.queueAddedBy', { name: addedBy }) : ''].filter(Boolean).join(' · '))),
      createButton({
        label: t('together.action.remove'),
        onClick: async () => {
          const result = await rpc('together.favorites.toggle', { song });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.room.unfavorited'), 'success');
          await refresh();
        },
      })), 'jes-tg-list-item'));
    });
  };

  const slowRemaining = (room, messages) => {
    const slow = Number(room?.slowModeSec) || 0;
    if (slow <= 0) return 0;
    const me = user();
    if (!me) return 0;
    let last = 0;
    (Array.isArray(messages) ? messages : []).forEach((message) => {
      if (message && message.kind !== 'system' && message.userId === me.id) {
        last = Math.max(last, Number(message.createdAt) || 0);
      }
    });
    if (!last) return 0;
    const remain = slow - Math.floor((Date.now() - last) / 1000);
    return remain > 0 ? remain : 0;
  };

  const renderChat = () => {
    const { room, self, snap } = roomRole();
    const messages = Array.isArray(snap?.messages) ? snap.messages : [];
    const sig = JSON.stringify(messages.map((message) => [
      message?.id, message?.kind, message?.userId, message?.nickname, message?.text, message?.createdAt, message?.deletedAt,
    ]));
    if (sig !== roomChatSig) {
      roomChatSig = sig;
      chatMessagesHost.replaceChildren();
      if (!messages.length) {
        chatMessagesHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted, padding: '2px 0' }, t('together.room.chatEmpty')));
      } else {
        const me = user();
        messages.forEach((message) => {
          if (!message || typeof message !== 'object') return;
          if (message.kind === 'system') {
            chatMessagesHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted, fontStyle: 'italic', lineHeight: '1.45' },
              [`${formatTime(message.createdAt)}`, String(message.text || '')].filter(Boolean).join(' ')));
            return;
          }
          const own = Boolean(me && message.userId === me.id);
          chatMessagesHost.append(el('div', { display: 'flex', flexDirection: 'column', gap: '1px', padding: '2px 4px', borderRadius: '6px' },
            el('div', { fontSize: '10px', opacity: TOKENS.muted },
              [String(message.nickname || ''), formatTime(message.createdAt)].filter(Boolean).join(' · ')),
            el('div', { fontSize: '12px', lineHeight: '1.45', fontWeight: own ? '600' : '400' }, String(message.text || ''))));
        });
      }
    }
    const muted = Boolean(self?.muted);
    const remain = slowRemaining(room, messages);
    const disabled = muted || remain > 0 || !room;
    chatInput.input.disabled = disabled;
    chatSendButton.disabled = disabled;
    chatSendButton.style.opacity = disabled ? '0.45' : '1';
    chatInput.root.style.opacity = disabled ? '0.6' : '1';
    setText(chatHint, muted
      ? t('together.room.chatMuted')
      : (remain > 0 ? t('together.room.chatSlow', { n: remain }) : ''));
  };

  const sendChat = async () => {
    const { self } = roomRole();
    if (self?.muted) {
      toast(t('together.room.chatMuted'), 'error');
      return;
    }
    const text = String(chatInput.value || '').trim();
    if (!text) {
      toast(t('together.room.chatEmptyError'), 'error');
      return;
    }
    const result = await rpc('together.chat.send', { text });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    chatInput.setValue('');
    await refresh();
  };

  const renderRoomHeader = () => {
    const { room, snap } = roomRole();
    if (!room) return;
    const serverBase = String(status?.serverUrl || status?.defaultServerUrl || '').replace(/\/+$/, '');
    const inviteLink = room.code && serverBase ? `${serverBase}/join#${room.code}` : '';
    const memberCount = Array.isArray(snap?.members) && snap.members.length
      ? snap.members.length
      : (Number(room.memberCount) || 0);
    const coverUrl = resolveAssetUrl(room.cover);
    const sig = JSON.stringify([
      room.id, room.code, room.title, memberCount, room.maxMembers, room.cover, coverUrl,
      room.themeColor, room.announcement, room.description, inviteLink,
    ]);
    if (sig === roomHeaderSig) return;
    roomHeaderSig = sig;
    roomHeaderHost.replaceChildren();
    const codeText = addClass(el('span', {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '18px', fontWeight: '700', letterSpacing: '3px',
    }, String(room.code || '')), 'jes-tg-room-code');
    const copyCodeButton = addClass(createButton({
      label: t('together.room.copyCode'),
      onClick: async () => {
        const copied = await copyText(String(room.code || ''), copyCodeButton);
        toast(copied ? t('together.copied') : t('together.copyFailed'), copied ? 'success' : 'error');
      },
    }), 'jes-tg-ghost');
    const copyInviteButton = addClass(createButton({
      label: t('together.room.copyInvite'),
      onClick: async () => {
        if (!inviteLink) return;
        const copied = await copyText(inviteLink, copyInviteButton);
        toast(copied ? t('together.copied') : t('together.copyFailed'), copied ? 'success' : 'error');
      },
    }), 'jes-tg-ghost');
    const titleRow = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      room.themeColor ? el('span', {
        width: '12px', height: '12px', borderRadius: '50%', background: String(room.themeColor),
        border: TOKENS.border, display: 'inline-block', flex: '0 0 auto',
      }) : null,
      addClass(el('span', {}, String(room.title || '')), 'jes-tg-room-title'),
      addClass(el('span', {},
        t('together.room.membersCount', { count: memberCount, max: Number(room.maxMembers) || 0 })), 'jes-tg-members-count')), 'jes-tg-room-title-row');
    const coverNode = createCoverNode(room.cover, 64, 64);
    const topRow = coverNode
      ? addClass(el('div', { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' },
        coverNode,
        el('div', { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 160px', minWidth: '0' }, titleRow)), 'jes-tg-room-top')
      : titleRow;
    const codeRow = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      addClass(el('span', {}, `${t('together.room.code')}:`), 'jes-tg-muted'),
      codeText,
      copyCodeButton,
      copyInviteButton), 'jes-tg-code-row');
    const inviteText = addClass(el('div', {}, inviteLink || '—'), 'jes-tg-invite-link');
    const canvas = el('canvas', {
      width: '140px', height: '140px', borderRadius: '8px', background: '#ffffff', display: 'block',
    });
    let qrShown = false;
    if (inviteLink) {
      try {
        renderQr(canvas, inviteLink);
        qrShown = true;
      } catch {
        qrShown = false;
      }
    }
    const qrWrap = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' },
      addClass(el('div', {}, t('together.room.qrHint')), 'jes-tg-muted'),
      qrShown ? canvas : addClass(el('div', {}, t('together.room.qrFail')), 'jes-tg-muted')), 'jes-tg-qr');
    const infoCol = addClass(el('div', null,
      topRow,
      room.announcement ? addClass(el('div', { lineHeight: '1.5' },
        el('div', { fontWeight: '600', marginBottom: '2px' }, t('together.room.announcement')),
        el('div', null, String(room.announcement))), 'jes-tg-announcement-block') : null,
      room.description
        ? addClass(el('div', {}, `${t('together.room.description')}: ${String(room.description)}`), 'jes-tg-description')
        : null), 'jes-tg-room-info');
    const joinCol = addClass(el('div', null, codeRow, inviteText, qrWrap), 'jes-tg-room-join');
    const hero = addClass(createCard(infoCol, joinCol), 'jes-tg-room-hero');
    roomHeaderHost.append(hero);
  };

  const renderMembers = () => {
    const { room, isHost, snap } = roomRole();
    const members = Array.isArray(snap?.members) ? snap.members : [];
    const me = user();
    const playbackHint = room?.allowMemberPlayback
      ? t('together.room.permRoomWidePlayback')
      : t('together.room.permPlaybackHint');
    const queueHint = room?.allowMemberQueue
      ? t('together.room.permRoomWideQueue')
      : t('together.room.permQueueHint');
    const sig = JSON.stringify({
      roomId: room?.id || '', isHost, me: me?.id || '',
      allowPlayback: Boolean(room?.allowMemberPlayback), allowQueue: Boolean(room?.allowMemberQueue),
      members: members.map((member) => [
        member?.id, member?.nickname, member?.username, member?.avatar, member?.online, member?.isHost, member?.muted,
        Boolean(member?.playbackPermission), Boolean(member?.queuePermission),
      ]),
    });
    if (sig === roomMembersSig) return;
    roomMembersSig = sig;
    membersHost.replaceChildren();
    members.forEach((member) => {
      if (!member || typeof member !== 'object') return;
      const isSelf = Boolean(me && member.id === me.id);
      const name = String(member.nickname || member.username || member.id || '');
      const badges = [];
      if (member.isHost) badges.push(t('together.room.hostBadge'));
      if (isSelf) badges.push(t('together.room.selfBadge'));
      if (member.muted) badges.push(t('together.room.mutedBadge'));
      if (!member.isHost && member.playbackPermission) badges.push(t('together.room.permBadgePlayback'));
      if (!member.isHost && member.queuePermission) badges.push(t('together.room.permBadgeQueue'));
      const actions = [];
      if (!isSelf) {
        actions.push(createButton({
          label: t('together.room.dm'),
          onClick: () => { openDmWith(member.id); },
        }));
      }
      if (isHost && !isSelf && !member.isHost) {
        const updatePermission = async (field, next) => {
          const payload = { userId: member.id };
          payload[field] = next;
          const result = await rpc('together.rooms.permissions', payload);
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          if (field === 'playback') {
            if (next) toast(t('together.room.permPlaybackGranted', { name }), 'success');
            else toast(t('together.room.permPlaybackRevoked', { name }), 'success');
          } else if (next) {
            toast(t('together.room.permQueueGranted', { name }), 'success');
          } else {
            toast(t('together.room.permQueueRevoked', { name }), 'success');
          }
          await refresh();
        };
        const createPermissionButton = ({ field, granted, label, grantedLabel, hint }) => {
          const button = createButton({
            label: granted ? grantedLabel : label,
            title: hint,
            onClick: () => { void updatePermission(field, !granted); },
          });
          if (granted) addClass(button, 'jes-tg-primary');
          return button;
        };
        actions.push(createPermissionButton({
          field: 'playback',
          granted: Boolean(member.playbackPermission),
          label: t('together.room.permPlayback'),
          grantedLabel: t('together.room.permPlaybackOn'),
          hint: playbackHint,
        }));
        actions.push(createPermissionButton({
          field: 'queue',
          granted: Boolean(member.queuePermission),
          label: t('together.room.permQueue'),
          grantedLabel: t('together.room.permQueueOn'),
          hint: queueHint,
        }));
        actions.push(createConfirmButton({
          label: t('together.room.transferHost'),
          confirmLabel: t('together.room.transferHostConfirm'),
          onConfirm: async () => {
            const result = await rpc('together.rooms.transferHost', { userId: member.id });
            if (isFailure(result)) {
              failToast(result);
              return;
            }
            toast(t('together.room.transferHostDone'), 'success');
            await refresh();
          },
        }));
        actions.push(createButton({
          label: member.muted ? t('together.room.unmute') : t('together.room.mute'),
          onClick: async () => {
            const result = await rpc('together.rooms.mute', { userId: member.id, muted: !member.muted });
            if (isFailure(result)) {
              failToast(result);
              return;
            }
            toast(t(member.muted ? 'together.room.unmutedToast' : 'together.room.mutedToast', { name }), 'success');
            await refresh();
          },
        }));
        actions.push(createConfirmButton({
          label: t('together.room.kick'),
          confirmLabel: t('together.room.kickConfirm'),
          onConfirm: async () => {
            const result = await rpc('together.rooms.kick', { userId: member.id, ban: false });
            if (isFailure(result)) {
              failToast(result);
              return;
            }
            toast(t('together.room.kickedToast', { name }), 'success');
            await refresh();
          },
        }));
        actions.push(createConfirmButton({
          label: t('together.room.ban'),
          confirmLabel: t('together.room.banConfirm'),
          onConfirm: async () => {
            const result = await rpc('together.rooms.kick', { userId: member.id, ban: true });
            if (isFailure(result)) {
              failToast(result);
              return;
            }
            toast(t('together.room.bannedToast', { name }), 'success');
            await refresh();
          },
        }));
      }
      membersHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      createAvatarNode({ avatar: member.avatar, name, size: 22 }),
      el('span', {
        width: '7px', height: '7px', borderRadius: '50%',
        background: member.online ? '#30a46c' : 'rgba(127, 127, 127, 0.5)', display: 'inline-block', flex: '0 0 auto',
      }),
      el('span', { fontSize: '12px', fontWeight: isSelf ? '600' : '400' }, name),
      el('span', { fontSize: '10px', opacity: TOKENS.muted }, member.online ? t('together.room.online') : t('together.room.offline')),
      ...badges.map((badge) => el('span', {
        fontSize: '10px', padding: '1px 5px', borderRadius: '999px', border: TOKENS.border, opacity: '0.9',
      }, badge)),
      actions.length ? addClass(el('div', { display: 'flex', gap: '4px', flexWrap: 'wrap', marginLeft: 'auto' }, ...actions), 'jes-tg-row-actions') : null), 'jes-tg-list-item'));
    });
  };

  const renderJoinRequests = () => {
    const { room, isHost, snap } = roomRole();
    const requests = Array.isArray(snap?.joinRequests) ? snap.joinRequests : [];
    const visible = Boolean(room && isHost && requests.length);
    joinRequestsTitle.style.display = visible ? 'block' : 'none';
    joinRequestsHost.style.display = visible ? 'flex' : 'none';
    if (!visible) return;
    const sig = JSON.stringify(requests.map((request) => [
      request?.id, request?.userId, request?.nickname, request?.username, request?.avatar, request?.message,
    ]));
    if (sig === roomRequestsSig) return;
    roomRequestsSig = sig;
    joinRequestsHost.replaceChildren();
    requests.forEach((request) => {
      if (!request || typeof request !== 'object') return;
      const name = String(request.nickname || request.username || request.userId || '');
      const respond = async (accept) => {
        const result = await rpc('together.rooms.respondJoin', { requestId: request.id, accept });
        if (isFailure(result)) {
          failToast(result);
          return;
        }
        toast(t(accept ? 'together.room.approved' : 'together.room.rejected', { name }), 'success');
        await refresh();
      };
      joinRequestsHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      createAvatarNode({ avatar: request.avatar, name, size: 22 }),
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, name),
        el('div', { fontSize: '11px', opacity: TOKENS.muted }, String(request.message || t('together.room.noMessage')))),
      createButton({ label: t('together.room.approve'), onClick: () => { void respond(true); } }),
      createButton({ label: t('together.room.reject'), onClick: () => { void respond(false); } })), 'jes-tg-list-item'));
    });
  };

  const buildRoomSettingsForm = () => {
    const dirty = {
      title: false, max: false, announcement: false, description: false, theme: false,
      password: false, public: false, playback: false, queue: false, friends: false,
      approval: false, clearPassword: false, slow: false,
    };
    const titleInput = createTextInput({
      label: t('together.field.title'), maxLength: 60, onChange: () => { dirty.title = true; },
    });
    const publicSwitch = stateSwitch(t('together.field.public'), t('together.field.publicHint'), true, () => { dirty.public = true; });
    const maxInput = createTextInput({
      label: t('together.field.maxMembers'),
      description: t('together.room.maxMembersHint'),
      type: 'number',
      onChange: () => { dirty.max = true; },
    });
    const playbackSwitch = stateSwitch(
      t('together.field.allowMemberPlayback'), t('together.field.allowMemberPlaybackHint'), false,
      () => { dirty.playback = true; },
    );
    const queueSwitch = stateSwitch(
      t('together.field.allowMemberQueue'), t('together.field.allowMemberQueueHint'), false,
      () => { dirty.queue = true; },
    );
    const passwordInput = createTextInput({
      label: t('together.field.password'),
      description: t('together.field.passwordHint'),
      placeholder: t('together.room.passwordKeep'),
      type: 'password',
      maxLength: 64,
      onChange: () => { dirty.password = true; },
    });
    const clearPasswordSwitch = stateSwitch(t('together.room.clearPassword'), null, false, () => { dirty.clearPassword = true; });
    const friendsSwitch = stateSwitch(
      t('together.field.friendsOnly'), t('together.field.friendsOnlyHint'), false,
      () => { dirty.friends = true; },
    );
    const approvalSwitch = stateSwitch(
      t('together.field.requireApproval'), t('together.field.requireApprovalHint'), false,
      () => { dirty.approval = true; },
    );
    const announcementArea = createTextarea({ rows: 2, placeholder: t('together.field.announcementPlaceholder') });
    announcementArea.maxLength = 500;
    announcementArea.addEventListener('input', () => { dirty.announcement = true; });
    const announcementField = el('label', { display: 'flex', flexDirection: 'column', gap: '4px' },
      el('div', { fontSize: '12px' }, t('together.field.announcement')),
      announcementArea);
    const descriptionInput = createTextInput({
      label: t('together.field.description'),
      placeholder: t('together.field.descriptionPlaceholder'),
      maxLength: 200,
      onChange: () => { dirty.description = true; },
    });
    const themeInput = createTextInput({
      label: t('together.field.themeColor'),
      description: t('together.field.themeColorHint'),
      placeholder: '#7C9CFF',
      maxLength: 7,
      onChange: () => { dirty.theme = true; },
    });
    let slowModeValue = '0';
    const slowSelect = createSelect({
      label: t('together.field.slowMode'),
      description: t('together.field.slowModeHint'),
      value: slowModeValue,
      options: SLOW_MODES.map((seconds) => ({
        value: String(seconds),
        label: seconds === 0 ? t('together.field.slowModeOff') : t('together.field.slowModeSeconds', { n: seconds }),
      })),
      onChange: (value) => {
        slowModeValue = value;
        dirty.slow = true;
      },
    });
    const coverInput = el('input');
    coverInput.type = 'file';
    coverInput.accept = 'image/png,image/jpeg,image/webp';
    coverInput.style.display = 'none';
    const coverButton = createButton({ label: t('together.room.coverUpload'), onClick: () => coverInput.click() });
    coverInput.addEventListener('change', async () => {
      const file = coverInput.files && coverInput.files[0];
      if (!file) return;
      try {
        if (Number(file.size) > MAX_COVER_BYTES) {
          toast(t('together.lobby.coverTooLarge'), 'error');
          return;
        }
        const dataUrl = await readFileAsDataUrl(file);
        const result = await rpc('together.rooms.uploadCover', { dataUrl });
        if (isFailure(result)) {
          failToast(result);
          return;
        }
        toast(t('together.room.settingsSaved'), 'success');
        await refresh();
      } catch {
        toast(t('together.lobby.coverFailed'), 'error');
      } finally {
        coverInput.value = '';
      }
    });
    const removeCoverButton = createConfirmButton({
      label: t('together.room.removeCover'),
      confirmLabel: t('together.room.removeCoverConfirm'),
      onConfirm: async () => {
        const result = await rpc('together.rooms.settings', { cover: null });
        if (isFailure(result)) {
          failToast(result);
          return;
        }
        toast(t('together.room.settingsSaved'), 'success');
        await refresh();
      },
    });
    const clearDirty = () => {
      Object.keys(dirty).forEach((key) => { dirty[key] = false; });
    };
    const saveButton = createButton({
      label: t('together.room.saveSettings'),
      onClick: async () => {
        const title = String(titleInput.value || '').trim();
        if (!title) {
          toast(t('together.lobby.titleRequired'), 'error');
          return;
        }
        const maxMembers = Number(String(maxInput.value || '').trim());
        if (!Number.isInteger(maxMembers) || maxMembers < MAX_MEMBERS_MIN || maxMembers > MAX_MEMBERS_MAX) {
          toast(t('together.lobby.maxMembersInvalid'), 'error');
          return;
        }
        const payload = {
          title,
          isPublic: publicSwitch.value,
          maxMembers,
          allowMemberPlayback: playbackSwitch.value,
          allowMemberQueue: queueSwitch.value,
          friendsOnly: friendsSwitch.value,
          requireApproval: approvalSwitch.value,
          announcement: String(announcementArea.value || '').trim(),
          description: String(descriptionInput.value || '').trim(),
          themeColor: String(themeInput.value || '').trim(),
          slowModeSec: toInt(slowModeValue, 0),
        };
        if (clearPasswordSwitch.value) payload.password = '';
        else if (String(passwordInput.value || '')) payload.password = String(passwordInput.value || '');
        saveButton.disabled = true;
        const result = await rpc('together.rooms.settings', payload);
        saveButton.disabled = false;
        if (disposed) return;
        if (isFailure(result)) {
          failToast(result);
          return;
        }
        passwordInput.setValue('');
        clearPasswordSwitch.setValue(false);
        clearDirty();
        toast(t('together.room.settingsSaved'), 'success');
        await refresh();
      },
    });
    addClass(saveButton, 'jes-tg-primary');
    const settingsFields = addClass(el('div', null,
      titleInput.root,
      maxInput.root,
      passwordInput.root,
      descriptionInput.root,
      themeInput.root,
      slowSelect.root), 'jes-tg-form-grid');
    const settingsSwitches = addClass(el('div', null,
      publicSwitch.root,
      playbackSwitch.root,
      queueSwitch.root,
      clearPasswordSwitch.root,
      friendsSwitch.root,
      approvalSwitch.root), 'jes-tg-switch-grid');
    const settingsExtras = addClass(el('div', null,
      announcementField,
      makeButtonRow(coverButton, removeCoverButton, coverInput)), 'jes-tg-form-stack', 'jes-tg-span-all');
    const settingsActions = addClass(makeButtonRow(saveButton), 'jes-tg-form-actions');
    const root = addClass(el('div', null, settingsFields, settingsSwitches, settingsExtras, settingsActions), 'jes-tg-room-settings-form');
    return {
      root,
      sync(room) {
        if (!dirty.title && !isFocusedNode(titleInput.input)) titleInput.setValue(String(room.title || ''));
        if (!dirty.max && !isFocusedNode(maxInput.input)) maxInput.setValue(String(room.maxMembers ?? 8));
        if (!dirty.public) publicSwitch.setValue(room.isPublic !== false);
        if (!dirty.playback) playbackSwitch.setValue(Boolean(room.allowMemberPlayback));
        if (!dirty.queue) queueSwitch.setValue(Boolean(room.allowMemberQueue));
        if (!dirty.friends) friendsSwitch.setValue(Boolean(room.friendsOnly));
        if (!dirty.approval) approvalSwitch.setValue(Boolean(room.requireApproval));
        if (!dirty.clearPassword) clearPasswordSwitch.setValue(false);
        if (!dirty.announcement && !isFocusedNode(announcementArea)) announcementArea.value = String(room.announcement || '');
        if (!dirty.description && !isFocusedNode(descriptionInput.input)) descriptionInput.setValue(String(room.description || ''));
        if (!dirty.theme && !isFocusedNode(themeInput.input)) themeInput.setValue(String(room.themeColor || ''));
        if (!dirty.slow) {
          let nextSlow = String(room.slowModeSec ?? 0);
          if (!SLOW_MODES.includes(Number(nextSlow))) nextSlow = '0';
          if (nextSlow !== slowModeValue) {
            slowModeValue = nextSlow;
            slowSelect.setValue(nextSlow);
          }
        }
        removeCoverButton.disabled = !room.cover;
        removeCoverButton.style.opacity = room.cover ? '1' : '0.45';
      },
    };
  };

  let roomSettingsForm = null;
  let roomSettingsRoomId = '';
  const renderRoomSettings = () => {
    const { room, isHost } = roomRole();
    const visible = Boolean(room && isHost);
    roomSettingsHost.style.display = visible ? 'flex' : 'none';
    if (!visible) {
      roomSettingsForm = null;
      roomSettingsRoomId = '';
      roomSettingsSig = '';
      return;
    }
    const roomId = String(room.id || '');
    if (!roomSettingsForm || roomSettingsRoomId !== roomId) {
      roomSettingsRoomId = roomId;
      roomSettingsSig = roomId;
      roomSettingsHost.replaceChildren();
      roomSettingsForm = buildRoomSettingsForm();
      const disclosure = createDisclosure(t('together.room.settings'));
      addClass(disclosure.root, 'jes-tg-disclosure');
      disclosure.body.append(
        addClass(el('div', {}, t('together.room.settingsHint')), 'jes-tg-muted'),
        roomSettingsForm.root);
      roomSettingsHost.append(disclosure.root);
    }
    roomSettingsForm.sync(room);
  };

  const renderPlayback = () => {
    const { isHost, canPlay, snap } = roomRole();
    const playback = snap?.playback || null;
    const song = playback?.song || null;
    const title = song ? String(song.title || '') : '';
    const artist = song ? String(song.artist || '') : '';
    setText(nowSongText, song ? [title, artist].filter(Boolean).join(' - ') : t('together.room.noSong'));
    setText(playbackRoleText, `${t('together.room.roleLabel')}: ${isHost ? t('together.room.role.host') : t('together.room.role.member')}`);
    const playable = Boolean(song) && canPlay;
    [prevButton, backButton, playPauseButton, forwardButton, nextButton].forEach((button) => {
      button.disabled = !playable;
      button.style.opacity = playable ? '1' : '0.45';
    });
    [loopButton, shuffleButton].forEach((button) => {
      button.disabled = !canPlay;
      button.style.opacity = canPlay ? '1' : '0.45';
    });
    const loopMode = ['off', 'all', 'one'].includes(String(playback?.loopMode || 'off'))
      ? String(playback?.loopMode || 'off')
      : 'off';
    loopButton.textContent = t(`together.room.loop${loopMode === 'all' ? 'All' : (loopMode === 'one' ? 'One' : 'Off')}`);
    playPauseButton.textContent = playback?.state === 'playing' ? t('together.room.playbackPause') : t('together.room.playbackPlay');
    const key = songKeyOf(song);
    const favorites = Array.isArray(snap?.favorites) ? snap.favorites : [];
    const isFavorite = Boolean(key) && favorites.some((item) => item && (item.songKey === key || songKeyOf(item.song) === key));
    favoriteButton.textContent = isFavorite ? t('together.room.unfavorite') : t('together.room.favorite');
    favoriteButton.disabled = !song;
    favoriteButton.style.opacity = song ? '1' : '0.45';

    const diag = readDiagnostics();
    const match = diag?.match && typeof diag.match === 'object' ? diag.match : null;
    const matchStatus = match?.status ? String(match.status) : '';
    const matchLabel = ['searching', 'matched', 'unmatched', 'manual'].includes(matchStatus)
      ? t(`together.room.match.${matchStatus}`)
      : t('together.room.match.none');
    setText(syncMatchText, match?.title ? `${matchLabel} · ${match.title}` : matchLabel);
    setText(syncDriftText, Number.isFinite(Number(diag?.driftMs)) ? `${Number(diag.driftMs)} ms` : '—');
    setText(syncRttText, Number.isFinite(Number(diag?.rttMs)) ? `${Number(diag.rttMs)} ms` : '—');

    if (!offsetDirty) {
      const settingsOffset = Number(status?.settings?.offsetSeconds);
      const diagOffset = Number(diag?.offsetSeconds);
      const next = Number.isFinite(settingsOffset) ? settingsOffset : (Number.isFinite(diagOffset) ? diagOffset : 0);
      const clamped = Math.max(-2, Math.min(2, next));
      if (clamped !== offsetValue) {
        offsetValue = clamped;
        offsetSlider.setValue(clamped);
      }
    }
    renderProgress();
    renderLyrics();
    renderManualMatch();
  };

  const resetRoomSignatures = () => {
    roomHeaderSig = '';
    roomMembersSig = '';
    roomRequestsSig = '';
    roomSettingsSig = '';
    roomSettingsForm = null;
    roomSettingsRoomId = '';
    roomQueueSig = '';
    roomFavoritesSig = '';
    roomChatSig = '';
    lyricsSig = '';
    lyricLineIndex = -1;
    lyricLineNodes = [];
    manualMatchState = { searchId: '', results: [], loading: false, error: '', open: false };
    manualMatchSig = '';
    manualMatchBox.remove();
    manualMatchHost.replaceChildren();
    searchState = { searchId: '', results: [], providers: [], loading: false, error: '', query: '' };
    searchSig = '';
    searchResultsHost.replaceChildren();
  };

  const renderRoom = () => {
    const snap = roomSnapshot();
    const room = snap?.room || null;
    if (!room) {
      roomEmpty.style.display = 'flex';
      roomContent.style.display = 'none';
      if (renderedRoomId) {
        renderedRoomId = '';
        resetRoomSignatures();
        searchInput.setValue('');
        lyricsData = { songKey: '', lines: [], source: 'none', currentIndex: null };
      }
      return;
    }
    if (renderedRoomId !== room.id) {
      renderedRoomId = String(room.id || '');
      resetRoomSignatures();
    }
    roomEmpty.style.display = 'none';
    roomContent.style.display = 'flex';
    renderRoomHeader();
    renderMembers();
    renderJoinRequests();
    renderRoomSettings();
    syncLyricsState();
    renderPlayback();
    renderQueue();
    renderApplyPlaylist();
    renderSearchResults();
    renderFavorites();
    renderChat();
  };

  // ---------------------------------------------------------------- 好友
  const friendsPane = panes.get('friends');
  const friendUsernameInput = createTextInput({
    label: t('together.friends.add'),
    placeholder: t('together.friends.addPlaceholder'),
    maxLength: 20,
    onEnter: () => { void addFriend(); },
  });
  const addFriendButton = addClass(createButton({ label: t('together.friends.addButton'), onClick: () => { void addFriend(); } }), 'jes-tg-primary');
  const friendsListTitle = createCardTitle(t('together.friends.title'));
  const friendsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const friendRequestsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const blocksTitle = createCardTitle(t('together.friends.blocks'));
  const blocksHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const friendAddRow = addClass(el('div', null, friendUsernameInput.root, addFriendButton), 'jes-tg-create-playlist');
  friendsPane.append(
    createCard(friendAddRow),
    createCard(friendRequestsHost, friendsListTitle, friendsHost),
    createCard(blocksTitle, blocksHost),
  );

  const addFriend = async () => {
    const username = String(friendUsernameInput.value || '').trim();
    if (!username) return;
    const result = await rpc('together.friends.request', { username });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    friendUsernameInput.setValue('');
    toast(t('together.friends.requestSent'), 'success');
    await refresh();
  };

  let friendsRenderSig = '';
  const renderFriends = () => {
    const friends = Array.isArray(status?.friends) ? status.friends : [];
    const incoming = Array.isArray(status?.friendRequests?.incoming) ? status.friendRequests.incoming : [];
    const outgoing = Array.isArray(status?.friendRequests?.outgoing) ? status.friendRequests.outgoing : [];
    const blocks = Array.isArray(status?.blocks) ? status.blocks : [];
    const inRoom = Boolean(roomSnapshot()?.room);
    const sig = JSON.stringify({
      friends, incoming, outgoing, inRoom,
      blocks: blocks.map((block) => {
        if (block && typeof block === 'object') {
          return [block.id ?? block.userId, block.nickname, block.username, block.avatar];
        }
        const id = String(block);
        return [id, resolveUserDisplayName(id), '', findRoomMember(id)?.avatar || ''];
      }),
      serverUrl: status?.serverUrl || '',
    });
    if (sig === friendsRenderSig) return;
    friendsRenderSig = sig;

    friendRequestsHost.replaceChildren();
    if (incoming.length || outgoing.length) {
      friendRequestsHost.append(createCardTitle(t('together.friends.requests')));
    }
    if (incoming.length) {
      friendRequestsHost.append(addClass(el('div', {}, t('together.friends.incoming')), 'jes-tg-muted'));
      incoming.forEach((request) => {
        if (!request || typeof request !== 'object') return;
        const requestUser = request.user && typeof request.user === 'object' ? request.user : {};
        const requesterId = requestUser.id || request.requesterId || request.userId || request.requester?.id || request.id || '';
        const name = String(requestUser.nickname || requestUser.username || request.nickname || requesterId);
        const respond = async (accept) => {
          const result = await rpc('together.friends.respond', { requesterId, accept });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t(accept ? 'together.friends.accepted' : 'together.friends.rejected', { name }), 'success');
          await refresh();
        };
        friendRequestsHost.append(addClass(el('div', {
          display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
          borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
        },
        createAvatarNode({ avatar: requestUser.avatar || request.avatar, name, size: 20 }),
        el('span', { fontSize: '12px', flex: '1 1 auto' }, name),
        createButton({ label: t('together.friends.accept'), onClick: () => { void respond(true); } }),
        createButton({ label: t('together.friends.reject'), onClick: () => { void respond(false); } })), 'jes-tg-list-item'));
      });
    }
    if (outgoing.length) {
      friendRequestsHost.append(addClass(el('div', {}, t('together.friends.outgoing')), 'jes-tg-muted'));
      outgoing.forEach((request) => {
        const target = request?.user && typeof request.user === 'object' ? request.user : (request || {});
        const name = String(target.nickname || target.username || request?.toNickname || request?.toUserId || request?.id || '');
        friendRequestsHost.append(addClass(el('div', {
          display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
          borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
        },
        createAvatarNode({ avatar: target.avatar, name, size: 20 }),
        el('span', { fontSize: '12px', flex: '1 1 auto' }, name),
        el('span', { fontSize: '11px', opacity: TOKENS.muted }, t('together.friends.pending'))), 'jes-tg-list-item'));
      });
    }

    friendsHost.replaceChildren();
    if (!friends.length) {
      friendsHost.append(addClass(el('div', {}, t('together.friends.empty')), 'jes-tg-empty'));
    }
    friends.forEach((friend) => {
      if (!friend || typeof friend !== 'object') return;
      const name = String(friend.nickname || friend.username || friend.id || '');
      const inviteButton = createButton({
        label: t('together.friends.invite'),
        disabled: !inRoom,
        title: inRoom ? null : t('together.friends.inviteNoRoom'),
        onClick: async () => {
          if (!roomSnapshot()?.room) {
            toast(t('together.friends.inviteNoRoom'), 'error');
            return;
          }
          const result = await rpc('together.rooms.invite', { userId: friend.id });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.friends.invited', { name }), 'success');
          await refresh();
        },
      });
      const blockButton = createConfirmButton({
        label: t('together.friends.block'),
        confirmLabel: t('together.friends.blockConfirm'),
        onConfirm: async () => {
          const result = await rpc('together.blocks.add', { userId: friend.id });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.friends.blocked', { name }), 'success');
          await refresh();
        },
      });
      const removeButton = createConfirmButton({
        label: t('together.friends.remove'),
        confirmLabel: t('together.friends.removeConfirm'),
        onConfirm: async () => {
          const result = await rpc('together.friends.remove', { userId: friend.id });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.friends.removed', { name }), 'success');
          await refresh();
        },
      });
      friendsHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      createAvatarNode({ avatar: friend.avatar, name, size: 22 }),
      el('span', {
        width: '7px', height: '7px', borderRadius: '50%',
        background: friend.online ? '#30a46c' : 'rgba(127, 127, 127, 0.5)', display: 'inline-block', flex: '0 0 auto',
      }),
      el('span', { fontSize: '12px', flex: '1 1 auto' }, name),
      el('span', { fontSize: '10px', opacity: TOKENS.muted }, friend.online ? t('together.friends.online') : t('together.friends.offline')),
      addClass(makeButtonRow(inviteButton, blockButton, removeButton), 'jes-tg-row-actions')), 'jes-tg-list-item'));
    });

    blocksHost.replaceChildren();
    if (!blocks.length) {
      blocksHost.append(addClass(el('div', {}, t('together.friends.blocksEmpty')), 'jes-tg-empty'));
    }
    blocks.forEach((block) => {
      const entry = block && typeof block === 'object' ? block : { id: String(block) };
      const userId = String(entry.id || entry.userId || block);
      const name = String(entry.nickname || entry.username || resolveUserDisplayName(userId) || userId);
      const avatar = entry.avatar || findRoomMember(userId)?.avatar || '';
      blocksHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      createAvatarNode({ avatar, name, size: 20 }),
      el('span', { fontSize: '12px', flex: '1 1 auto' }, name),
      createButton({
        label: t('together.friends.unblock'),
        onClick: async () => {
          const result = await rpc('together.blocks.remove', { userId });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.friends.unblocked', { name }), 'success');
          await refresh();
        },
      })), 'jes-tg-list-item'));
    });
  };

  // ---------------------------------------------------------------- 私信
  const dmPane = panes.get('dm');
  const dmConversationsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '150px', flex: '0 1 190px' }), 'jes-tg-list');
  const dmHeader = createCardTitle(t('together.dm.history'));
  const dmMessagesHost = addClass(el('div', {
    display: 'flex', flexDirection: 'column', gap: '3px', maxHeight: '220px', overflowY: 'auto',
    padding: '4px 6px', borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
  }), 'jes-tg-messages');
  const dmInput = createTextInput({
    label: t('together.dm.message'),
    placeholder: t('together.dm.placeholder'),
    maxLength: 500,
    onEnter: () => { void sendDm(); },
  });
  const dmSendButton = addClass(createButton({ label: t('together.dm.send'), onClick: () => { void sendDm(); } }), 'jes-tg-primary');
  const dmComposer = addClass(el('div', null,
    el('div', { flex: '1 1 180px', minWidth: '140px' }, dmInput.root),
    dmSendButton), 'jes-tg-composer');
  const dmSidebarCard = addClass(el('section', null, dmConversationsHost), 'jes-tg-card', 'jes-tg-dm-sidebar');
  const dmMainCard = addClass(el('section', null, dmHeader, dmMessagesHost, dmComposer), 'jes-tg-card', 'jes-tg-dm-main');
  dmPane.append(addClass(el('div', null, dmSidebarCard, dmMainCard), 'jes-tg-dm-layout'));

  let dmTargetId = '';
  let dmMessages = [];
  let dmMessagesSig = '';
  let dmConversationsSig = '';
  let dmLoading = false;

  const dmTargetName = () => {
    const friends = Array.isArray(status?.friends) ? status.friends : [];
    const found = friends.find((friend) => friend && friend.id === dmTargetId);
    if (found) return String(found.nickname || found.username || found.id);
    const member = findRoomMember(dmTargetId);
    if (member) return String(member.nickname || member.username || member.id);
    return resolveUserDisplayName(dmTargetId) || String(dmTargetId || '');
  };

  const renderDmConversations = () => {
    const friends = Array.isArray(status?.friends) ? status.friends : [];
    const info = unreadInfo();
    const rows = friends.filter((friend) => friend && typeof friend === 'object').map((friend) => ({ ...friend }));
    const ensureRow = (id) => {
      if (!id || rows.some((friend) => friend.id === id)) return;
      const member = findRoomMember(id);
      rows.push({
        id,
        nickname: member ? (member.nickname || member.username || id) : resolveUserDisplayName(id),
        username: member?.username || '',
        avatar: member?.avatar || '',
        online: Boolean(member?.online),
      });
    };
    if (info.byUser) Object.keys(info.byUser).forEach((id) => ensureRow(id));
    if (dmTargetId) ensureRow(dmTargetId);
    const sig = JSON.stringify({
      rows: rows.map((friend) => [
        friend.id, friend.nickname, friend.username, friend.avatar, friend.online,
        findRoomMember(friend.id)?.avatar || '', findRoomMember(friend.id)?.online || false,
      ]),
      target: dmTargetId,
      unread: info.byUser || info.total,
      serverUrl: status?.serverUrl || '',
    });
    if (sig === dmConversationsSig) return;
    dmConversationsSig = sig;
    dmConversationsHost.replaceChildren();
    if (!rows.length) {
      dmConversationsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.dm.empty')));
      return;
    }
    rows.forEach((friend) => {
      const member = findRoomMember(friend.id);
      const name = String(friend.nickname || friend.username || resolveUserDisplayName(friend.id) || friend.id || '');
      const avatar = friend.avatar || member?.avatar || '';
      const online = Boolean(friend.online || member?.online);
      const unread = info.byUser ? Number(info.byUser[friend.id] || 0) : 0;
      const item = addClass(el('button', {
        fontFamily: TOKENS.font, fontSize: '12px', lineHeight: '1.45', padding: '5px 8px', borderRadius: '8px',
        border: TOKENS.border, background: 'transparent', color: 'inherit',
        cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', textAlign: 'left', width: '100%',
      },
      createAvatarNode({ avatar, name, size: 20 }),
      el('span', {
        width: '7px', height: '7px', borderRadius: '50%',
        background: online ? '#30a46c' : 'rgba(127, 127, 127, 0.5)', display: 'inline-block', flex: '0 0 auto',
      }),
      el('span', { flex: '1 1 auto' }, name),
      unread > 0 ? el('span', {
        fontSize: '10px', fontWeight: '600', padding: '0 5px', borderRadius: '999px', background: TOKENS.accent, color: '#ffffff',
      }, String(unread)) : null), 'jes-tg-conversation-item', friend.id === dmTargetId ? 'is-active' : '');
      item.type = 'button';
      item.addEventListener('click', () => { void selectDmTarget(friend.id); });
      dmConversationsHost.append(item);
    });
  };

  const renderDmMessages = (placeholder = '') => {
    if (placeholder) {
      dmMessagesHost.replaceChildren(el('div', { fontSize: '11px', opacity: TOKENS.muted }, placeholder));
      return;
    }
    if (!dmTargetId) {
      dmMessagesHost.replaceChildren(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.dm.selectHint')));
      return;
    }
    const sig = JSON.stringify(dmMessages.map((message) => [message?.id, message?.senderId, message?.recipientId, message?.text, message?.createdAt]));
    if (sig === dmMessagesSig) return;
    dmMessagesSig = sig;
    dmMessagesHost.replaceChildren();
    if (!dmMessages.length) {
      dmMessagesHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.dm.noMessages')));
      return;
    }
    const me = user();
    const friends = Array.isArray(status?.friends) ? status.friends : [];
    dmMessages.forEach((message) => {
      if (!message || typeof message !== 'object') return;
      const own = Boolean(me && message.senderId === me.id);
      const senderName = own
        ? t('together.dm.you')
        : (friends.find((friend) => friend && friend.id === message.senderId)?.nickname
          || resolveUserDisplayName(message.senderId) || message.senderId || '');
      dmMessagesHost.append(el('div', {
        display: 'flex', flexDirection: 'column', gap: '1px', alignItems: own ? 'flex-end' : 'flex-start', padding: '2px 4px',
      },
      el('div', { fontSize: '10px', opacity: TOKENS.muted }, [String(senderName || ''), formatTime(message.createdAt)].filter(Boolean).join(' · ')),
      el('div', {
        fontSize: '12px', lineHeight: '1.45', padding: '3px 7px', borderRadius: '8px',
        background: own ? TOKENS.soft : 'transparent', border: own ? TOKENS.border : 'none',
        maxWidth: '90%', wordBreak: 'break-word',
      }, String(message.text || ''))));
    });
    try {
      dmMessagesHost.scrollTop = dmMessagesHost.scrollHeight;
    } catch { /* noop */ }
  };

  const renderDmPane = () => {
    renderDmConversations();
    const info = unreadInfo();
    if (dmTargetId) {
      dmHeader.textContent = t('together.dm.with', { name: dmTargetName() });
    } else if (info.total > 0) {
      dmHeader.textContent = `${t('together.dm.history')} · ${t('together.dm.unread', { n: info.total })}`;
    } else {
      dmHeader.textContent = t('together.dm.history');
    }
    const enabled = Boolean(dmTargetId);
    dmInput.input.disabled = !enabled;
    dmSendButton.disabled = !enabled;
    dmSendButton.style.opacity = enabled ? '1' : '0.45';
    renderDmMessages();
  };

  const loadDmHistory = async () => {
    if (!dmTargetId || dmLoading) return;
    dmLoading = true;
    const target = dmTargetId;
    const result = await rpc('together.dm.history', { withUserId: target });
    dmLoading = false;
    if (disposed || dmTargetId !== target) return;
    if (isFailure(result)) {
      dmMessages = [];
      dmMessagesSig = '';
      renderDmMessages(t('together.dm.loadFailed'));
      return;
    }
    dmMessages = Array.isArray(result) ? result : (Array.isArray(result.messages) ? result.messages : []);
    dmMessagesSig = '';
    renderDmMessages();
  };

  const markDmRead = async () => {
    if (!dmTargetId) return;
    const result = await rpc('together.dm.read', { fromUserId: dmTargetId });
    if (!isFailure(result)) await refresh();
  };

  const selectDmTarget = async (id) => {
    if (!id) return;
    dmTargetId = String(id);
    dmMessages = [];
    dmMessagesSig = '';
    dmConversationsSig = '';
    renderDmPane();
    await loadDmHistory();
    await markDmRead();
  };

  const openDmWith = (userId) => {
    if (!userId) return;
    activeTab = 'dm';
    dmTargetId = String(userId);
    dmMessages = [];
    dmMessagesSig = '';
    dmConversationsSig = '';
    applyTabVisibility();
    renderTabBadges();
    renderDmPane();
    void loadDmHistory();
    void markDmRead();
  };

  const sendDm = async () => {
    if (!dmTargetId) return;
    const text = String(dmInput.value || '').trim();
    if (!text) {
      toast(t('together.dm.emptyError'), 'error');
      return;
    }
    const result = await rpc('together.dm.send', { toUserId: dmTargetId, text });
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    dmInput.setValue('');
    await loadDmHistory();
    await refresh();
  };

  // ---------------------------------------------------------------- 歌单
  const playlistsPane = panes.get('playlists');
  const playlistsRefreshButton = addClass(createButton({ label: t('together.action.refresh'), onClick: () => { void refreshPlaylists(true); } }), 'jes-tg-ghost');
  const playlistNameInput = createTextInput({
    label: t('together.playlists.name'),
    description: t('together.playlists.fromRoomHint'),
    placeholder: t('together.playlists.namePlaceholder'),
    maxLength: 60,
  });
  const createPlaylistButton = addClass(createButton({ label: t('together.playlists.create'), onClick: () => { void createPlaylist(); } }), 'jes-tg-primary');
  const playlistsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' }), 'jes-tg-list');
  const playlistsHeader = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    createCardTitle(t('together.playlists.title')),
    playlistsRefreshButton), 'jes-tg-card-head');
  const playlistCreateRow = addClass(el('div', null, playlistNameInput.root, createPlaylistButton), 'jes-tg-create-playlist');
  playlistsPane.append(
    addClass(el('section', null, playlistsHeader, playlistCreateRow), 'jes-tg-card'),
    playlistsHost,
  );

  let playlistsRenderSig = '';

  const refreshPlaylists = async (force = false) => {
    if (disposed || !status?.loggedIn) return;
    if (playlistsState.loading) return;
    if (!force && playlistsState.loaded && Date.now() - playlistsState.lastAt < 5000) return;
    playlistsState.loading = true;
    const result = await rpc('together.playlists.list');
    playlistsState.loading = false;
    if (disposed) return;
    playlistsState.lastAt = Date.now();
    if (isFailure(result)) {
      playlistsState.error = errorOf(result);
      if (!playlistsState.list.length) renderPlaylists();
      return;
    }
    playlistsState.error = '';
    playlistsState.loaded = true;
    playlistsState.list = Array.isArray(result) ? result : (Array.isArray(result.playlists) ? result.playlists : []);
    renderPlaylists();
    renderApplyPlaylist();
  };

  const createPlaylist = async () => {
    const name = String(playlistNameInput.value || '').trim();
    if (!name) {
      toast(t('together.playlists.nameRequired'), 'error');
      return;
    }
    const { room, snap } = roomRole();
    const songs = (Array.isArray(snap?.queue) ? snap.queue : []).map((item) => item?.song).filter(Boolean);
    const payload = { name, songs };
    if (room?.id) payload.sourceRoomId = room.id;
    const result = await rpc('together.playlists.create', payload);
    if (isFailure(result)) {
      failToast(result);
      return;
    }
    playlistNameInput.setValue('');
    toast(t('together.playlists.created'), 'success');
    await refreshPlaylists(true);
  };

  const renderPlaylists = () => {
    const { room, canQueue } = roomRole();
    const list = playlistsState.list;
    const sig = JSON.stringify({ list, error: playlistsState.error, canQueue, roomId: room?.id || '' });
    if (sig === playlistsRenderSig) return;
    playlistsRenderSig = sig;
    playlistsHost.replaceChildren();
    if (playlistsState.error && !list.length) {
      playlistsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, playlistsState.error));
      return;
    }
    if (!list.length) {
      playlistsHost.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('together.playlists.empty')));
      return;
    }
    list.forEach((playlist) => {
      if (!playlist || typeof playlist !== 'object') return;
      const id = String(playlist.id || '');
      const name = String(playlist.name || id);
      const songs = Array.isArray(playlist.songs) ? playlist.songs : [];
      const exportJson = () => JSON.stringify(playlist, null, 2);
      const copyButton = createButton({
        label: t('together.playlists.copyJson'),
        onClick: async () => {
          const copied = await copyText(exportJson(), copyButton);
          toast(copied ? t('together.playlists.copied') : t('together.copyFailed'), copied ? 'success' : 'error');
        },
      });
      const exportButton = createButton({
        label: t('together.playlists.exportJson'),
        onClick: () => {
          try {
            const blob = new Blob([exportJson()], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const anchor = el('a');
            anchor.href = url;
            anchor.download = `${String(name).replace(/[\\/:*?"<>|]+/g, '_') || 'playlist'}.json`;
            anchor.style.display = 'none';
            root.append(anchor);
            anchor.click();
            anchor.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            toast(t('together.playlists.exported'), 'success');
          } catch {
            toast(t('together.copyFailed'), 'error');
          }
        },
      });
      const deleteButton = createConfirmButton({
        label: t('together.playlists.delete'),
        confirmLabel: t('together.playlists.deleteConfirm'),
        onConfirm: async () => {
          const result = await rpc('together.playlists.delete', { id });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.playlists.deleted'), 'success');
          await refreshPlaylists(true);
        },
      });
      const renameInput = createTextInput({
        label: t('together.playlists.rename'),
        placeholder: t('together.playlists.renamePlaceholder'),
        value: name,
        maxLength: 60,
      });
      const renameButton = createButton({
        label: t('together.playlists.saveRename'),
        onClick: async () => {
          const nextName = String(renameInput.value || '').trim();
          if (!nextName) {
            toast(t('together.playlists.nameRequired'), 'error');
            return;
          }
          const result = await rpc('together.playlists.update', { id, name: nextName });
          if (isFailure(result)) {
            failToast(result);
            return;
          }
          toast(t('together.playlists.renamed'), 'success');
          await refreshPlaylists(true);
        },
      });
      const renameDisclosure = createDisclosure(t('together.playlists.rename'));
      addClass(renameDisclosure.root, 'jes-tg-disclosure');
      renameDisclosure.body.append(renameInput.root, makeButtonRow(renameButton));
      const songTitles = songs.slice(0, 5).map((song) => String(song?.title || '')).filter(Boolean).join(' / ');
      playlistsHost.append(addClass(el('div', {
        display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px 8px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('div', { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
        addClass(el('span', {}, name), 'jes-tg-card-title'),
        addClass(el('span', {}, t('together.playlists.songsCount', { n: songs.length })), 'jes-tg-muted')),
      songTitles ? addClass(el('div', {}, songTitles), 'jes-tg-muted') : null,
      makeButtonRow(
        createButton({
          label: t('together.playlists.applyToRoom'),
          disabled: !room || !canQueue,
          onClick: () => { void applyPlaylistToRoom(id); },
        }),
        copyButton,
        exportButton,
        deleteButton),
      renameDisclosure.root), 'jes-tg-list-item', 'jes-tg-playlist-item'));
    });
  };

  // ---------------------------------------------------------------- 历史
  const historyPane = panes.get('history');
  const historyRefreshButton = addClass(createButton({ label: t('together.action.refresh'), onClick: () => { void refreshHistory(true); } }), 'jes-tg-ghost');
  const historyHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '6px' }), 'jes-tg-list');
  const historyHeader = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    createCardTitle(t('together.history.title')),
    historyRefreshButton), 'jes-tg-card-head');
  historyPane.append(addClass(el('section', null, historyHeader, historyHost), 'jes-tg-card'));

  let historyRenderSig = '';
  const refreshHistory = async (force = false) => {
    if (disposed || !status?.loggedIn) return;
    if (historyState.loading) return;
    if (!force && historyState.loaded && Date.now() - historyState.lastAt < 5000) return;
    historyState.loading = true;
    const result = await rpc('together.history');
    historyState.loading = false;
    if (disposed) return;
    historyState.lastAt = Date.now();
    if (isFailure(result)) {
      historyState.error = errorOf(result);
      renderHistory();
      return;
    }
    historyState.error = '';
    historyState.loaded = true;
    historyState.sessions = Array.isArray(result) ? [] : (Array.isArray(result.sessions) ? result.sessions : []);
    historyState.played = Array.isArray(result) ? [] : (Array.isArray(result.played) ? result.played : []);
    renderHistory();
  };

  const renderHistory = () => {
    const rooms = Array.isArray(status?.roomsHistory) ? status.roomsHistory : [];
    const sig = JSON.stringify({ rooms, sessions: historyState.sessions, played: historyState.played, error: historyState.error });
    if (sig === historyRenderSig) return;
    historyRenderSig = sig;
    historyHost.replaceChildren();
    if (historyState.error) {
      historyHost.append(addClass(el('div', {}, historyState.error), 'jes-tg-empty'));
    }
    historyHost.append(addClass(el('div', {}, t('together.history.rooms')), 'jes-tg-card-title'));
    if (!rooms.length) {
      historyHost.append(addClass(el('div', {}, t('together.history.roomsEmpty')), 'jes-tg-empty'));
    }
    rooms.forEach((entry) => {
      if (!entry || typeof entry !== 'object') return;
      const closed = Boolean(entry.closedAt);
      const name = String(entry.title || entry.code || '');
      const meta = [
        entry.host?.nickname ? t('together.lobby.host', { name: entry.host.nickname }) : '',
        entry.code ? `${t('together.room.code')}: ${entry.code}` : '',
        closed ? t('together.history.closed') : '',
      ].filter(Boolean).join(' · ');
      historyHost.append(addClass(el('div', {
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 auto', minWidth: '120px' },
        el('div', { fontSize: '12px' }, name),
        meta ? el('div', { fontSize: '11px', opacity: TOKENS.muted }, meta) : null),
      createButton({
        label: t('together.history.rejoin'),
        disabled: closed || !entry.code,
        onClick: () => { void joinRoom({ code: String(entry.code || ''), password: '', message: '' }); },
      })), 'jes-tg-list-item'));
    });

    historyHost.append(addClass(el('div', {}, t('together.history.sessions')), 'jes-tg-subtitle-heading'));
    if (!historyState.sessions.length) {
      historyHost.append(addClass(el('div', {}, t('together.history.sessionsEmpty')), 'jes-tg-empty'));
    }
    historyState.sessions.forEach((session) => {
      if (!session || typeof session !== 'object') return;
      historyHost.append(addClass(el('div', {},
        `${String(session.roomTitle || session.roomId || '')} · ${t('together.history.joinedAt')} ${formatDateTime(session.joinedAt)}${session.leftAt ? ` · ${t('together.history.leftAt')} ${formatDateTime(session.leftAt)}` : ''}`), 'jes-tg-history-item'));
    });

    historyHost.append(addClass(el('div', {}, t('together.history.played')), 'jes-tg-subtitle-heading'));
    if (!historyState.played.length) {
      historyHost.append(addClass(el('div', {}, t('together.history.playedEmpty')), 'jes-tg-empty'));
    }
    historyState.played.forEach((entry) => {
      if (!entry || typeof entry !== 'object') return;
      const song = entry.song || {};
      const by = entry.playedBy?.nickname || entry.playedBy?.username || '';
      historyHost.append(addClass(el('div', {},
        `${String(song.title || '')}${song.artist ? ` - ${song.artist}` : ''} · ${String(entry.roomTitle || '')}${by ? ` · ${t('together.history.playedBy')} ${by}` : ''} · ${formatDateTime(entry.playedAt)}`), 'jes-tg-history-item'));
    });
  };

  // ---------------------------------------------------------------- 通知
  const notificationsPane = panes.get('notifications');
  const notificationsClearButton = addClass(createButton({
    label: t('together.notifications.clear'),
    onClick: () => {
      notifications = [];
      unreadNotifications = 0;
      renderNotifications();
      renderTabBadges();
      toast(t('together.notifications.cleared'), 'success');
    },
  }), 'jes-tg-ghost');
  const notificationsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  const notificationsHeader = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    createCardTitle(t('together.tab.notifications')),
    notificationsClearButton), 'jes-tg-card-head');
  notificationsPane.append(addClass(el('section', null, notificationsHeader, notificationsHost), 'jes-tg-card'));

  let notificationsSig = '';
  const seenNotificationKeys = new Set();
  const notifyKindLabel = (kind) => {
    const key = `together.notify.${kind}`;
    const label = t(key);
    return label === key ? t('together.notify.generic') : label;
  };
  const hydrateNotificationsFromBridge = () => {
    if (typeof bridge?.getSnapshot !== 'function') return;
    try {
      const snapshot = bridge.getSnapshot();
      const list = Array.isArray(snapshot?.notifications) ? snapshot.notifications : [];
      let added = 0;
      list.forEach((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const kind = String(raw.kind || 'generic');
        const text = raw.text ? String(raw.text) : notifyKindLabel(kind);
        const at = Number(raw.at) || Date.now();
        const key = `${kind}|${at}|${text}`;
        if (seenNotificationKeys.has(key)) return;
        seenNotificationKeys.add(key);
        notifications.push({ id: ++notificationSeq, kind, text, at });
        added += 1;
      });
      if (!added) return;
      notifications.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
      if (notifications.length > 50) notifications.length = 50;
      if (activeTab !== 'notifications') unreadNotifications += added;
      notificationsSig = '';
      renderNotifications();
      renderTabBadges();
    } catch { /* 桥快照拿不到时只显示实时通知 */ }
  };
  const renderNotifications = () => {
    if (!notificationsHost) return;
    const sig = JSON.stringify(notifications);
    if (sig === notificationsSig) return;
    notificationsSig = sig;
    notificationsHost.replaceChildren();
    if (!notifications.length) {
      notificationsHost.append(addClass(el('div', {}, t('together.notifications.empty')), 'jes-tg-empty'));
      return;
    }
    notifications.forEach((item) => {
      notificationsHost.append(addClass(el('div', {
        display: 'flex', flexDirection: 'column', gap: '1px', padding: '4px 6px',
        borderRadius: '8px', border: TOKENS.border, background: TOKENS.soft,
      },
      addClass(el('div', {}, [formatTime(item.at), item.kind ? notifyKindLabel(item.kind) : ''].filter(Boolean).join(' · ')), 'jes-tg-muted'),
      el('div', { fontSize: '12px', lineHeight: '1.45' }, item.text)), 'jes-tg-list-item'));
    });
  };

  const playBeep = () => {
    if (status?.settings?.soundEnabled === false) return;
    try {
      const AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AudioCtor) return;
      const context = new AudioCtor();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = 880;
      gain.gain.value = 0.04;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.12);
      setTimeout(() => {
        try { context.close(); } catch { /* noop */ }
      }, 400);
    } catch { /* 提示音失败不影响通知 */ }
  };

  const pushNotification = (payload) => {
    const kind = String(payload?.kind || 'generic');
    const text = payload?.text ? String(payload.text) : notifyKindLabel(kind);
    const item = { id: ++notificationSeq, kind, text, at: Date.now() };
    seenNotificationKeys.add(`${kind}|${item.at}|${text}`);
    notifications.unshift(item);
    if (notifications.length > 50) notifications.length = 50;
    if (activeTab !== 'notifications') unreadNotifications += 1;
    renderNotifications();
    renderTabBadges();
    toast(text, 'info');
    playBeep();
  };

  // ---------------------------------------------------------------- 诊断
  const diagnosticsPane = panes.get('diagnostics');
  const diagnosticsHost = addClass(el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }), 'jes-tg-list');
  let diagnosticsSig = '';
  const buildDiagnosticsPayload = () => {
    const diag = readDiagnostics();
    const { room, isHost, snap } = roomRole();
    const me = user();
    let bridgeSnapshot = null;
    try {
      bridgeSnapshot = typeof bridge?.getSnapshot === 'function' ? bridge.getSnapshot() : null;
    } catch { bridgeSnapshot = null; }
    const queueMirror = bridgeSnapshot?.queueMirror && typeof bridgeSnapshot.queueMirror === 'object'
      ? bridgeSnapshot.queueMirror
      : null;
    const matches = Array.isArray(bridgeSnapshot?.matches) ? bridgeSnapshot.matches : [];
    const matchErrors = matches
      .filter((item) => item && item.error)
      .map((item) => ({
        songKey: String(item.songKey || ''),
        status: String(item.status || ''),
        error: String(item.error || ''),
        title: String(item.title || ''),
        artist: String(item.artist || ''),
      }));
    return {
      serverUrl: status?.serverUrl || '',
      connection: status?.connection || null,
      user: me ? { id: me.id, username: me.username, nickname: me.nickname } : null,
      room: room ? {
        id: room.id, code: room.code, title: room.title, role: isHost ? 'host' : 'member',
        members: Array.isArray(snap?.members) ? snap.members.length : 0,
      } : null,
      diagnostics: diag || null,
      queueMirror: queueMirror ? {
        pending: Boolean(queueMirror.pending),
        unresolved: Array.isArray(queueMirror.unresolved) ? queueMirror.unresolved.length : 0,
        unresolvedTitles: Array.isArray(queueMirror.unresolved)
          ? queueMirror.unresolved.slice(0, 3).map((song) => String(song?.title || song?.id || ''))
          : [],
        error: String(queueMirror.error || ''),
        skippedLocal: Number(queueMirror.skippedLocal) || 0,
      } : null,
      matchErrors,
      matchError: String(diag?.match?.error || bridgeSnapshot?.match?.error || ''),
      lyrics: { source: lyricsData.source, songKey: lyricsData.songKey, lines: lyricsData.lines.length },
      lyricsMeta: snap?.lyricsMeta || null,
      lastError: status?.lastError || '',
    };
  };
  const copyDiagnosticsButton = addClass(createButton({
    label: t('together.diagnostics.copy'),
    onClick: async () => {
      const text = JSON.stringify(buildDiagnosticsPayload(), null, 2);
      const copied = await copyText(text, copyDiagnosticsButton);
      toast(copied ? t('together.diagnostics.copied') : t('together.diagnostics.copyFailed'), copied ? 'success' : 'error');
    },
  }), 'jes-tg-primary');
  const diagnosticsHeader = addClass(el('div', { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    createCardTitle(t('together.tab.diagnostics')),
    copyDiagnosticsButton), 'jes-tg-card-head');
  diagnosticsPane.append(addClass(el('section', null, diagnosticsHeader, diagnosticsHost), 'jes-tg-card'));

  const renderDiagnostics = () => {
    if (!diagnosticsHost) return;
    const payload = buildDiagnosticsPayload();
    const sig = JSON.stringify(payload);
    if (sig === diagnosticsSig) return;
    diagnosticsSig = sig;
    diagnosticsHost.replaceChildren();
    const none = t('together.diagnostics.none');
    const rawOffset = Number(payload.diagnostics?.offsetSeconds ?? status?.settings?.offsetSeconds ?? 0);
    const offset = Number.isFinite(rawOffset) ? rawOffset : 0;
    const describeQueueMirror = (mirror) => {
      if (!mirror) return none;
      const parts = [mirror.pending ? t('together.diagnostics.queueMirrorPending') : t('together.diagnostics.queueMirrorReady')];
      if (mirror.unresolved > 0) {
        const titles = mirror.unresolvedTitles.filter(Boolean).join(', ');
        parts.push(`${t('together.diagnostics.queueUnresolved', { n: mirror.unresolved })}${titles ? ` (${titles})` : ''}`);
      }
      if (mirror.skippedLocal > 0) parts.push(t('together.diagnostics.queueSkippedLocal', { n: mirror.skippedLocal }));
      if (mirror.error) parts.push(`${t('together.diagnostics.queueMirrorError')}: ${mirror.error}`);
      return parts.join(' · ');
    };
    const matchErrorText = payload.matchErrors.length
      ? payload.matchErrors.map((item) => `${item.title || item.songKey || ''}: ${item.error}`).join('; ')
      : (payload.matchError || none);
    const rows = [
      [t('together.diagnostics.connection'), String(payload.connection?.state || 'disconnected')],
      [t('together.diagnostics.reconnect'), String(Number(payload.connection?.reconnectCount) || 0)],
      [t('together.diagnostics.server'), payload.serverUrl || none],
      [t('together.diagnostics.transport'), (() => {
        const transport = describeServerInput(payload.serverUrl).kind;
        if (transport === 'loopback') return t('together.diagnostics.transportLoopback');
        return transport === 'secure' ? t('together.diagnostics.transportSecure') : none;
      })()],
      [t('together.diagnostics.userId'), payload.user?.id || none],
      [t('together.diagnostics.username'), payload.user?.username || none],
      [t('together.diagnostics.role'), payload.room
        ? (payload.room.role === 'host' ? t('together.room.role.host') : t('together.room.role.member'))
        : none],
      [t('together.diagnostics.drift'), Number.isFinite(Number(payload.diagnostics?.driftMs)) ? `${Number(payload.diagnostics.driftMs)} ms` : none],
      [t('together.diagnostics.rtt'), Number.isFinite(Number(payload.diagnostics?.rttMs)) ? `${Number(payload.diagnostics.rttMs)} ms` : none],
      [t('together.diagnostics.match'), String(payload.diagnostics?.match?.status || none)],
      [t('together.diagnostics.matchProvider'), String(payload.diagnostics?.match?.provider || none)],
      [t('together.diagnostics.matchSong'), [payload.diagnostics?.match?.title, payload.diagnostics?.match?.artist].filter(Boolean).join(' - ') || none],
      [t('together.diagnostics.matchError'), matchErrorText],
      [t('together.diagnostics.queueMirror'), describeQueueMirror(payload.queueMirror)],
      [t('together.diagnostics.offset'), `${offset.toFixed(2)} s`],
      [t('together.diagnostics.lyricsSource'), String(payload.lyrics.source || 'none')],
      [t('together.diagnostics.lyricsLines'), String(payload.lyrics.lines)],
      [t('together.diagnostics.room'), payload.room ? `${payload.room.title || ''} (${payload.room.code || ''})` : none],
      [t('together.diagnostics.lastError'), payload.lastError || none],
    ];
    rows.forEach(([label, value]) => {
      diagnosticsHost.append(addClass(el('div', {
        display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '11px', lineHeight: '1.5',
        padding: '3px 6px', borderRadius: '8px', border: TOKENS.border,
      },
      el('span', { opacity: TOKENS.muted, flex: '0 0 110px' }, label),
      el('span', { wordBreak: 'break-all', flex: '1 1 auto' }, value)), 'jes-tg-diag-row'));
    });
  };

  // ---------------------------------------------------------------- 事件 / 轮询
  const triggerRefresh = debounce(() => { void refresh(); }, 120);
  cleanups.push(() => triggerRefresh.cancel());

  const bridgeChanged = debounce(() => {
    if (disposed || !status?.loggedIn || gateNeedsConsent()) return;
    readDiagnostics();
    syncLyricsState();
    if (activeTab === 'room' && roomSnapshot()?.room) {
      renderPlayback();
    } else if (activeTab === 'diagnostics') {
      renderDiagnostics();
    }
  }, 100);
  cleanups.push(() => bridgeChanged.cancel());

  if (typeof bridge?.subscribe === 'function') {
    try {
      const off = bridge.subscribe(() => { bridgeChanged(); });
      if (typeof off === 'function') cleanups.push(() => { try { off(); } catch { /* noop */ } });
    } catch (error) {
      logWarn('could not subscribe to the bridge', error);
    }
  }

  function handleTogetherEvent(payload) {
    if (disposed || !payload || typeof payload !== 'object') return;
    const type = String(payload.type || payload.kind || '');
    if (type === 'notify') {
      pushNotification(payload);
      return;
    }
    if (type === 'status' && applyStatusPayload(payload)) {
      render();
      void evaluateGate();
      void refreshActiveData();
      return;
    }
    if (type === 'dm.message') {
      const message = payload.message || payload;
      const senderId = message?.senderId || message?.fromUserId || '';
      if (senderId && dmTargetId && senderId === dmTargetId) {
        void loadDmHistory();
        if (activeTab === 'dm') void markDmRead();
      }
      triggerRefresh();
      return;
    }
    if (type === 'command') return;
    if (type === 'room.tick') {
      if (activeTab === 'room') {
        renderProgress();
        renderLyrics();
      }
      return;
    }
    if (type === 'match') {
      bridgeChanged();
      return;
    }
    triggerRefresh();
  }

  try {
    if (typeof folium.rpc?.on === 'function') {
      const off = folium.rpc.on('together.event', (payload) => { handleTogetherEvent(payload); });
      if (typeof off === 'function') cleanups.push(() => { try { off(); } catch { /* noop */ } });
      else if (off && typeof off.dispose === 'function') cleanups.push(() => { try { off.dispose(); } catch { /* noop */ } });
      else if (off && typeof off.off === 'function') cleanups.push(() => { try { off.off(); } catch { /* noop */ } });
    }
  } catch (error) {
    logWarn('could not subscribe to together.event', error);
  }

  // ---------------------------------------------------------------- 重画
  const renderActiveTab = () => {
    if (activeTab === 'lobby') renderLobby();
    else if (activeTab === 'room') renderRoom();
    else if (activeTab === 'friends') renderFriends();
    else if (activeTab === 'dm') renderDmPane();
    else if (activeTab === 'playlists') renderPlaylists();
    else if (activeTab === 'history') renderHistory();
    else if (activeTab === 'notifications') renderNotifications();
    else if (activeTab === 'diagnostics') renderDiagnostics();
  };

  const announcementsReset = () => {
    dismissedAnnouncementId = null;
    announcementSig = '';
  };

  const resetSessionState = () => {
    dmTargetId = '';
    dmMessages = [];
    dmMessagesSig = '';
    dmConversationsSig = '';
    announcementsReset();
  };

  function render() {
    if (disposed) return;
    renderConnection();
    if (!status) {
      consentPane.style.display = 'none';
      authPane.style.display = 'none';
      mainPane.style.display = 'none';
      loadingText.style.display = 'block';
      if (statusLoaded && statusError) setText(loadingText, `${t('together.unavailable')} (${statusError})`);
      return;
    }
    if (status.available === false) {
      consentPane.style.display = 'none';
      authPane.style.display = 'none';
      mainPane.style.display = 'none';
      loadingText.style.display = 'block';
      setText(loadingText, t('together.unavailable'));
      return;
    }
    if (gateState.phase === 'pending') {
      // 门禁还没问到结果：先只显示加载行，避免先闪一帧登录页再被门禁盖掉。
      consentPane.style.display = 'none';
      authPane.style.display = 'none';
      mainPane.style.display = 'none';
      loadingText.style.display = 'block';
      setText(loadingText, t('together.loading'));
      return;
    }
    loadingText.style.display = 'none';
    if (gateState.phase === 'open') {
      // 门禁开着：整个区块只画同意页，登录 / 注册、大厅、房间全部隐藏。
      connectionRow.style.display = 'none';
      consentPane.style.display = 'flex';
      authPane.style.display = 'none';
      mainPane.style.display = 'none';
      renderGate();
      return;
    }
    connectionRow.style.display = 'flex';
    consentPane.style.display = 'none';
    const loggedIn = Boolean(status.loggedIn && status.user);
    authPane.style.display = loggedIn ? 'none' : 'flex';
    mainPane.style.display = loggedIn ? 'flex' : 'none';
    if (!loggedIn) {
      renderAuth();
      return;
    }
    renderProfile();
    renderAnnouncement();
    renderTabs();
    renderActiveTab();
  }

  const brandBlock = addClass(el('div', null,
    addClass(el('h2', { margin: '0' }, t('together.title')), 'jes-tg-title'),
    addClass(el('p', { margin: '0' }, t('together.subtitle')), 'jes-tg-subtitle')), 'jes-tg-brand');
  const header = addClass(el('header', null, brandBlock, connectionRow), 'jes-tg-header');
  root.append(header);

  mainPane.append(profileHeader, announcementBanner, tabNav, ...TABS.map((id) => panes.get(id)));
  body.append(loadingText, consentPane, authPane, mainPane);
  root.append(body);

  hydrateNotificationsFromBridge();

  // 首次拉状态，之后每 1.5 秒轮询（与手机遥控区一致）。
  void refresh();
  const timer = setInterval(() => { void refresh(); }, STATUS_POLL_MS);
  timer.unref?.();
  cleanups.push(() => clearInterval(timer));
  // 房间内进度条与歌词高亮按半秒刷新；桥通知（ticks）到达时也会立刻刷新。
  const progressTimer = setInterval(() => {
    if (disposed || !status?.loggedIn || activeTab !== 'room') return;
    const playback = currentPlayback();
    if (!playback?.song) return;
    renderProgress();
    renderLyrics();
  }, 500);
  progressTimer.unref?.();
  cleanups.push(() => clearInterval(progressTimer));

  return {
    root,
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanups.splice(0).forEach((cleanup) => {
        try {
          cleanup();
        } catch { /* 卸载失败不该影响模组停用 */ }
      });
      try { styleNode.remove(); } catch { /* 样式节点跟随根节点一起移除 */ }
      root.remove();
    },
  };
};

export default createTogetherSection;

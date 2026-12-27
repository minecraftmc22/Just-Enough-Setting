// mods/Just-Enough-Setting/together/client.cjs
// Listen Together 主进程客户端：持有 Canopy-Server 的 HTTP/WS 连接与权威快照缓存。
//
// - 身份凭据只把 token 与规范化后的服务器地址一起写进 api.storage 的 together.session.v1；密码不落盘、不写日志。
// - 恢复与每次发送前都核对 token 绑定的服务器地址；来源不明或不匹配时丢弃会话并要求重新登录。
// - HTTP 负责账号、好友、公开房间、歌单、历史等 CRUD；房间内实时动作走 WS。
// - 每个服务端帧更新本地缓存，再以 together.event 推给渲染进程（单条 < 60KB），
//   同时把房间视图交给 onRemoteFrame 供手机遥控转发（remote.ingest）。
// - 连接断开按指数退避重连；登出/被封/强制下线/改服务器时停止重连。

'use strict';

const config = require('./config.cjs');
const protocol = require('./protocol.cjs');
const { createWsClient } = require('./ws-client.cjs');

const {
    LIMITS,
    sessionStorageKeys: PROTOCOL_KEYS,
    songKey,
    validateSong,
    sanitizeSong,
    isValidUsername,
    isValidPassword,
    isValidRoomCode,
    normalizeLoopMode,
    THEME_COLOR_PATTERN,
    DATA_IMAGE_PATTERN,
    URL_PATTERN,
    PLAYBACK_STATES,
} = protocol;

// 存储键 = 服务器镜像键（protocol.cjs）+ 模组自有键（config.cjs，如同意记录 together.consent.v1）。
const KEYS = { ...PROTOCOL_KEYS, ...config.sessionStorageKeys };

const MAX_EVENT_BYTES = 60 * 1024;
const WS_ACK_TIMEOUT_MS = 8000;
const WS_CMD_TIMEOUT_MS = 5000;
const LYRICS_CACHE_MAX = 20;
const FAVORITES_STATUS_MAX = 200;
const JOIN_REQUESTS_STATUS_MAX = 50;
const DM_CACHE_MAX_USERS = 40;
const DM_MESSAGES_MAX = LIMITS.DM_HISTORY_LIMIT * 2;
const OFFSET_MIN = -600;
const OFFSET_MAX = 600;
const RECONNECT_RETRY_ERRORS = new Set(['disconnected', 'timeout', 'network']);
const OUTGOING_REQUEST_TTL_MS = 60 * 1000;

const DEFAULT_SERVER_URL = normalizeServerUrl(config.DEFAULT_SERVER_URL) || 'https://canopy.example.com';

/**
 * 内置三份政策文档兜底文案（用户协议 / 隐私政策 / 免责声明）：与 Canopy-Server
 * `GET /api/agreement` 的默认值同文。服务器拉不到（离线 / 地址配错 / 还没部署该接口 /
 * 应答缺任何一份文档）时整体用它，`source` 标成 'default'；
 * 只放在内存里，不进状态快照、不进设置导出、不落盘，也绝不进同意记录。
 */
const DEFAULT_USER_AGREEMENT = Object.freeze({
    zh: [
        'Canopy-Server 用户协议',
        '',
        '1. 服务性质：Canopy-Server（下称“本服务”）为 Folia「一起听」提供账号、好友、房间与播放同步的中转。本服务不存储、不分发任何音频文件；播放内容均来自用户自己的本地曲库或有权使用的在线音源。',
        '2. 账号安全：请妥善保管账号与密码。密码不落盘，凭据只保存在你自己的设备上；通过你的账号进行的一切操作视为你本人的行为。',
        '3. 房间与内容：房主对房间内播放的内容与房间秩序负责。不得利用本服务分享违法违规或侵犯他人合法权益的内容。',
        '4. 使用规范：不得攻击或干扰本服务的正常运行，不得滥用接口、批量抓取数据或妨碍其他用户使用。',
        '5. 隐私：服务器只保存运行所必需的数据（账号、好友关系、房间记录等）；你可以随时注销账号并删除相应数据。',
        '6. 免责声明：本服务按“现状”提供，对服务中断、数据丢失或使用本服务造成的间接损失不承担责任。',
        '7. 协议变更：本协议可能随服务更新调整，变更后在本页公布；继续使用即视为接受更新后的协议。',
    ].join('\n'),
    en: [
        'Canopy-Server User Agreement',
        '',
        '1. Nature of the service: Canopy-Server (the "Service") relays accounts, friends, rooms and playback synchronization for the Folia Listen Together feature. The Service neither stores nor distributes any audio files; playback content always comes from your own local library or online sources you are entitled to use.',
        '2. Account safety: Keep your username and password safe. Passwords are never persisted; credentials live only on your own device, and actions taken through your account are considered your own.',
        '3. Rooms and content: Room hosts are responsible for what is played in their rooms and for room order. Do not use the Service to share unlawful content or content that infringes the rights of others.',
        '4. Acceptable use: Do not attack or disrupt the Service, abuse its APIs, bulk-scrape data, or interfere with other users.',
        '5. Privacy: The server keeps only the data required to run the Service (account, friend relationships, room history, etc.). You may delete your account and its data at any time.',
        '6. Disclaimer: The Service is provided "as is", with no liability for interruptions, data loss or indirect damages arising from its use.',
        '7. Changes: This agreement may change as the Service evolves; updates are published on this page. Continued use means you accept the updated agreement.',
    ].join('\n'),
});

/** 兜底隐私政策：与 Canopy-Server 默认隐私政策同文（fallback-only，服务器优先）。 */
const DEFAULT_PRIVACY_POLICY = Object.freeze({
    zh: [
        'Canopy-Server 隐私政策',
        '',
        '1. 收集范围：用户名、昵称、头像、好友关系、歌单与一起听历史、房间聊天与私信内容、登录 IP 与时间，仅用于提供服务与安全、滥用审核。',
        '2. 存储位置：上述数据保存在服务器的数据库与文件中；本服务不存储、不转发任何音频。',
        '3. 可见范围：管理员可在管理面板查看与删除相关内容。',
        '4. 保留期限：数据在账号存续期间保留，注销或删除账号后随账号数据一并清理。',
        '5. 第三方：不向任何第三方出售或共享你的数据，托管基础设施正常运行所必需的除外。',
        '6. 你的权利：你可以联系运营者导出或删除你的数据。',
    ].join('\n'),
    en: [
        'Canopy-Server Privacy Policy',
        '',
        '1. Scope of collection: username, nickname, avatar, friend relationships, playlists and listen-together history, room chat and direct message content, login IP addresses and timestamps; collected only to provide the service and for security and abuse review.',
        '2. Storage location: the data above is stored in the server\'s database and files; this service does not store or forward any audio.',
        '3. Visibility: administrators may view and delete such content from the admin panel.',
        '4. Retention: data is retained while the account exists and is cleaned up together with the account data after deletion or deregistration.',
        '5. Third parties: your data is not sold to or shared with any third party, except as required for the hosting infrastructure to operate.',
        '6. Your rights: you may contact the operator to export or delete your data.',
    ].join('\n'),
});

/** 兜底免责声明：与 Canopy-Server 默认免责声明同文（fallback-only，服务器优先）。 */
const DEFAULT_DISCLAIMER = Object.freeze({
    zh: [
        'Canopy-Server 免责声明',
        '',
        '1. 本服务按「现状」提供，不对可用性、准确性作出任何担保。',
        '2. 房间内播放音乐的版权与合规责任由使用者自行承担。',
        '3. 服务端不存储、不转发任何音频。',
        '4. 自托管运营者对其服务器上的内容与日志负责。',
        '5. 对因数据丢失或服务中断造成的损失不承担责任。',
        '6. 管理员删除内容不构成对内容合规性的认可。',
    ].join('\n'),
    en: [
        'Canopy-Server Disclaimer',
        '',
        '1. This service is provided "as is", with no guarantee of availability or accuracy.',
        '2. Responsibility for the copyright and compliance of music played in rooms lies entirely with the users who play it.',
        '3. The server does not store or forward any audio.',
        '4. Self-hosting operators are responsible for the content and logs on their own servers.',
        '5. No liability is accepted for losses caused by data loss or service interruptions.',
        '6. Deletion of content by administrators does not constitute an endorsement of that content\'s compliance.',
    ].join('\n'),
});

/**
 * 回环主机：只有这些地址允许明文 http:// / ws://（本机调试例外），其余地址一律走 HTTPS / WSS。
 * URL 解析器会把 127.1 / 0177.0.0.1 这类写法归一成 127.0.0.1，把 IPv4 映射的 ::ffff:127.0.0.1
 * 写成十六进制组 ::ffff:7f00:1；带主机名的（127.0.0.1.evil.test）或八位组越界的都不算。
 */
function isLoopbackHost(hostname) {
    let host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
        const high = parseInt(mapped[1], 16);
        const low = parseInt(mapped[2], 16);
        host = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    if (host === 'localhost' || host === '::1') return true;
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!v4) return false;
    const octets = v4.slice(1).map(Number);
    if (octets.some((part) => part > 255)) return false;
    return octets[0] === 127;
}

/**
 * 解析服务器地址，去掉尾部斜杠与 /ws 路径。返回 null 表示不是合法地址，否则：
 *   { url, secure, loopback }。不带协议的输入一律按 HTTPS；显式的 http:// / ws:// 只有回环主机
 *   才是允许的明文例外（loopback = true），非回环主机的明文地址由调用方拒绝（setServer）
 *   或升级成 HTTPS（restore 读到旧版本存下的地址）。
 */
function parseServerUrl(input) {
    let text = String(input ?? '').trim();
    if (!text) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
    let parsed;
    try {
        parsed = new URL(text);
    } catch {
        return null;
    }
    let proto = parsed.protocol.toLowerCase();
    if (proto === 'ws:') proto = 'http:';
    else if (proto === 'wss:') proto = 'https:';
    if (proto !== 'http:' && proto !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    let pathname = parsed.pathname.replace(/\/+$/, '');
    if (/\/ws$/i.test(pathname)) pathname = pathname.slice(0, -3).replace(/\/+$/, '');
    return {
        url: `${proto}//${parsed.host}${pathname}`,
        secure: proto === 'https:',
        loopback: isLoopbackHost(parsed.hostname),
    };
}

/** 可直接使用的服务器地址：HTTPS，或回环主机的明文地址；非回环主机的明文地址返回 null。 */
function normalizeServerUrl(input) {
    const parsed = parseServerUrl(input);
    return parsed && (parsed.secure || parsed.loopback) ? parsed.url : null;
}

/** 两个网络出口（HTTP 请求、WS 握手）共用的闸：不是 HTTPS、也不是回环主机的明文地址，就不发。 */
function isTransportAllowed(serverUrl) {
    let parsed;
    try {
        parsed = new URL(String(serverUrl || ''));
    } catch {
        return false;
    }
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
}

const insecureServerUrlError = () => ({
    ok: false,
    error: 'insecure-server-url',
    message: 'Non-loopback servers must use https:// or wss://; plain http:// is only allowed for 127.0.0.1 / localhost / ::1',
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

/**
 * 跳转目标能不能跟：只跟同源的（同协议、主机、端口）。fetch 默认会把带密码 / token 的请求原样发往
 * Location，包括降级成明文的 http:// 或另一个主机；这里只在同源之内放行，并按 fetch 的惯例决定
 * 307 / 308 保留方法与正文、301 / 302 / 303 改成不带正文的 GET。返回 { path, keepBody }，不能跟返回 null。
 */
function resolveRedirect(status, location, requestUrl) {
    if (!REDIRECT_STATUSES.has(status) || typeof location !== 'string' || !location) return null;
    let current;
    let next;
    try {
        current = new URL(requestUrl);
        next = new URL(location, requestUrl);
    } catch {
        return null;
    }
    if (next.origin !== current.origin || next.username || next.password) return null;
    return { path: `${next.pathname}${next.search}`, keepBody: status === 307 || status === 308 };
}

/** 跳转目标写进错误与日志时去掉查询串：Location 里可能带着服务器放进去的凭据。相对地址只留路径。 */
const describeRedirectTarget = (location) => {
    const text = String(location || '').trim();
    if (!text) return 'an invalid address';
    try {
        const url = new URL(text);
        return `${url.origin === 'null' ? '' : url.origin}${url.pathname}`;
    } catch {
        return text.split(/[?#]/)[0];
    }
};

const redirectBlockedError = (target) => ({
    ok: false,
    error: 'redirect-blocked',
    message: `Refused to follow a redirect to ${target || 'an invalid address'}; set the final address as the server URL`,
});

/** 由归一化后的 base 地址得到 ws(s)://.../ws 地址（token 加在查询串里）。 */
function toWsUrl(serverUrl, token) {
    const parsed = new URL(serverUrl);
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/ws`;
    parsed.search = '';
    parsed.hash = '';
    if (token) parsed.searchParams.set('token', token);
    return parsed.toString();
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 解析持久化的会话记录：token 必须与规范化后的服务器地址一起保存。
 * 旧版只存裸 token（或缺少 serverUrl）无法确认来源，返回 null 要求重新登录。
 */
function parseStoredSessionRecord(value) {
    if (!isObject(value)) return null;
    const token = typeof value.token === 'string' ? value.token : '';
    if (!token || typeof value.serverUrl !== 'string') return null;
    const serverUrl = normalizeServerUrl(value.serverUrl);
    if (!serverUrl) return null;
    return { token, serverUrl };
}
const jsonBytes = (value) => {
    try {
        return Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
        return Number.POSITIVE_INFINITY;
    }
};
const clampOffset = (value) => Math.max(OFFSET_MIN, Math.min(OFFSET_MAX, Math.round(Number(value) * 100) / 100));
const dataUrlBytes = (value) => {
    const comma = String(value).indexOf(',');
    if (comma < 0) return Number.POSITIVE_INFINITY;
    try {
        return Buffer.byteLength(String(value).slice(comma + 1), 'base64');
    } catch {
        return Number.POSITIVE_INFINITY;
    }
};
const isDataUrlImage = (value) => typeof value === 'string' && DATA_IMAGE_PATTERN.test(value);
const normalizeFriendRequests = (value) => {
    const obj = isObject(value) ? value : {};
    return {
        incoming: Array.isArray(obj.incoming) ? obj.incoming : [],
        outgoing: Array.isArray(obj.outgoing) ? obj.outgoing : [],
    };
};

const EVENT_ARRAY_KEYS = ['queue', 'favorites', 'messages', 'joinRequests', 'members', 'friends', 'rooms', 'roomsHistory', 'songs', 'blocks', 'playlists'];
const ROOM_VIEW_ARRAY_KEYS = ['queue', 'favorites', 'messages', 'joinRequests', 'members'];
const COVER_KEYS = new Set(['cover', 'coverUrl']);
const COVER_DATA_PREFIX = /^data:image\//i;

/** data:image 封面不能进缓存/事件（可能几百 KB）；只保留短 URL 或 null。 */
const sanitizeCover = (cover) => (
    typeof cover === 'string' && !COVER_DATA_PREFIX.test(cover) ? cover : null
);

const sanitizeRoom = (room) => {
    if (!isObject(room)) return room;
    const cover = sanitizeCover(room.cover);
    return cover === room.cover ? room : { ...room, cover };
};

/** 把 blocks 归一化成 { id, ...metadata }，保留已知对象的 username/nickname/avatar。 */
const normalizeBlocks = (value, previous = []) => {
    const previousById = new Map();
    for (const item of Array.isArray(previous) ? previous : []) {
        const id = typeof item === 'string' ? item : (isObject(item) ? String(item.id ?? item.userId ?? '') : '');
        if (!id) continue;
        previousById.set(id, isObject(item) ? item : { id });
    }
    const blocks = [];
    const seen = new Set();
    for (const item of Array.isArray(value) ? value : []) {
        let id = '';
        let block = null;
        if (typeof item === 'string') {
            id = item;
            block = { ...(previousById.get(id) || {}), id };
        } else if (isObject(item)) {
            id = String(item.id ?? item.userId ?? '');
            if (!id) continue;
            block = { ...(previousById.get(id) || {}), ...item, id };
        } else {
            continue;
        }
        if (!id || seen.has(id)) continue;
        seen.add(id);
        blocks.push(block);
    }
    return blocks;
};

const hasCompleteBlockMetadata = (blocks) => (
    Array.isArray(blocks) && blocks.every((item) => (
        isObject(item) && (typeof item.username === 'string' || typeof item.nickname === 'string')
    ))
);

/** 允许 renderer/手机把 requestId 透传进 RPC；数字与字符串原样保留以便按手机 id 关联。 */
const extractRequestId = (payload) => {
    if (!isObject(payload)) return null;
    const value = payload.requestId;
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return null;
};

const hasRequestId = (value) => value !== null && value !== undefined && value !== '';

/** 递归剥掉嵌套对象里的 data:image 封面（只在确实有变化时复制）。 */
function scrubInlineCovers(value) {
    if (Array.isArray(value)) {
        let changed = false;
        const next = value.map((item) => {
            const cleaned = scrubInlineCovers(item);
            if (cleaned !== item) changed = true;
            return cleaned;
        });
        return changed ? next : value;
    }
    if (!isObject(value)) return value;
    let changed = false;
    const out = {};
    for (const [key, item] of Object.entries(value)) {
        const cleaned = COVER_KEYS.has(key) && typeof item === 'string' && COVER_DATA_PREFIX.test(item)
            ? null
            : scrubInlineCovers(item);
        if (cleaned !== item) changed = true;
        out[key] = cleaned;
    }
    return changed ? out : value;
}

/** 数量上限（非字节）：超过 max 就裁掉并打 Partial/Count 标，renderer 才不会把裁剪结果当成完整镜像。 */
function capArrayWithFlag(view, key, max, keepEnd = false) {
    const arr = view[key];
    if (!Array.isArray(arr) || arr.length <= max) return;
    view[`${key}Partial`] = true;
    view[`${key}Count`] = arr.length;
    view[key] = keepEnd ? arr.slice(arr.length - max) : arr.slice(0, max);
}

/** 把指定数组缩到刚好能让整个 payload 的 JSON 不超过 limit 字节（保留最近的 messages）。 */
function shrinkArrayToFit(out, key, limit) {
    const arr = out[key];
    if (!Array.isArray(arr) || !arr.length) return;
    if (jsonBytes(out) <= limit) return;
    const fromEnd = key === 'messages';
    let best = 0;
    let lo = 0;
    let hi = arr.length;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        out[key] = fromEnd ? arr.slice(arr.length - mid) : arr.slice(0, mid);
        if (jsonBytes(out) <= limit) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    out[key] = fromEnd ? arr.slice(arr.length - best) : arr.slice(0, best);
}

/** 截断数组并标出原始数量，renderer 才会忽略不完整镜像而不是当成真值。 */
function shrinkArrayWithFlags(out, key, limit) {
    const arr = out[key];
    if (!Array.isArray(arr) || !arr.length) return;
    if (jsonBytes(out) <= limit) return;
    const originalCount = out[`${key}Partial`] === true && Number.isFinite(Number(out[`${key}Count`]))
        ? Number(out[`${key}Count`])
        : arr.length;
    shrinkArrayToFit(out, key, limit);
    if (out[key].length < originalCount || out[`${key}Partial`] === true) {
        out[`${key}Partial`] = true;
        out[`${key}Count`] = originalCount;
        // 标记字段本身也占字节：若超限再缩一次，避免刚贴边又触发整体清空。
        if (jsonBytes(out) > limit) shrinkArrayToFit(out, key, limit);
    }
}

/** 保证单条 rpc.send 事件小于宿主 64KB 上限；绝不抛错，并为被截断的数组留下 Partial/Count 标记。 */
function fitPayload(payload, limit = MAX_EVENT_BYTES) {
    if (!isObject(payload)) return payload;
    const clean = scrubInlineCovers(payload);
    if (jsonBytes(clean) <= limit) return clean;
    const out = { ...clean };
    for (const key of EVENT_ARRAY_KEYS) shrinkArrayWithFlags(out, key, limit);
    if (jsonBytes(out) > limit) {
        for (const key of EVENT_ARRAY_KEYS) {
            if (!Array.isArray(out[key])) continue;
            const originalCount = out[`${key}Partial`] === true && Number.isFinite(Number(out[`${key}Count`]))
                ? Number(out[`${key}Count`])
                : out[key].length;
            out[`${key}Partial`] = true;
            out[`${key}Count`] = originalCount;
            out[key] = [];
        }
    }
    if (jsonBytes(out) > limit) {
        const minimal = {
            ...(out.type ? { type: out.type } : {}),
            ...(out.room !== undefined ? { room: out.room } : {}),
            truncated: true,
        };
        for (const key of EVENT_ARRAY_KEYS) {
            if (out[`${key}Partial`] === true) {
                minimal[`${key}Partial`] = true;
                minimal[`${key}Count`] = out[`${key}Count`];
            }
        }
        return minimal;
    }
    return out;
}

/** 房间视图事件（room / status.room）的专用收缩：优先保留 room 主体，队列等被截断时打标记。 */
function fitRoomViewForEvent(view, limit = MAX_EVENT_BYTES) {
    if (!isObject(view)) return view;
    const clean = scrubInlineCovers(view);
    if (jsonBytes(clean) <= limit) return clean;
    const out = { ...clean };
    for (const key of ROOM_VIEW_ARRAY_KEYS) shrinkArrayWithFlags(out, key, limit);
    if (jsonBytes(out) > limit) {
        for (const key of ROOM_VIEW_ARRAY_KEYS) {
            if (!Array.isArray(out[key])) continue;
            const originalCount = out[`${key}Partial`] === true && Number.isFinite(Number(out[`${key}Count`]))
                ? Number(out[`${key}Count`])
                : out[key].length;
            out[`${key}Partial`] = true;
            out[`${key}Count`] = originalCount;
            out[key] = [];
        }
    }
    if (jsonBytes(out) > limit) {
        const minimal = {
            room: out.room ?? null,
            members: [],
            queue: [],
            favorites: [],
            playback: out.playback ?? null,
            lyricsMeta: out.lyricsMeta ?? null,
            messages: [],
            joinRequests: [],
            serverTime: out.serverTime ?? 0,
            role: out.role ?? null,
            isHost: out.isHost === true,
            canControl: out.canControl === true,
            canEditQueue: out.canEditQueue === true,
            truncated: true,
        };
        for (const key of ROOM_VIEW_ARRAY_KEYS) {
            const source = Array.isArray(clean[key]) ? clean[key] : [];
            minimal[`${key}Partial`] = true;
            minimal[`${key}Count`] = out[`${key}Partial`] === true && Number.isFinite(Number(out[`${key}Count`]))
                ? Number(out[`${key}Count`])
                : source.length;
        }
        return minimal;
    }
    return out;
}

/**
 * @param {object} options
 * @param {object} [options.api] 宿主 api（回调缺省时用它发 together.event）
 * @param {object} [options.storage] api.storage（或旧的 api.storage.data），异步 get/set/delete
 * @param {object} [options.log] api.log
 * @param {(payload:object)=>void} [options.onEvent]
 * @param {(kind:string, payload:object)=>void} [options.onRemoteFrame]
 * @param {(payload:object)=>void} [options.onCommand]
 */
function createTogetherClient({
    api = null,
    storage = null,
    log = null,
    onEvent = null,
    onRemoteFrame = null,
    onCommand = null,
} = {}) {
    const defaultServerUrl = DEFAULT_SERVER_URL;

    // 兼容 Folium 1.5 的 api.storage.data 与现在的 api.storage（都可能是 null）。
    let storageApi = storage && typeof storage.get === 'function' ? storage : null;
    if (!storageApi && api?.storage && typeof api.storage.get === 'function') storageApi = api.storage;
    if (!storageApi) {
        const candidate = storage || api?.storage || null;
        if (candidate && !candidate.get && candidate.data && typeof candidate.data.get === 'function') storageApi = candidate.data;
    }

    const state = {
        serverUrl: defaultServerUrl,
        token: '',
        // 当前 token 绑定的规范化服务器地址；为空或与 serverUrl 不一致时必须重新登录。
        sessionServerUrl: '',
        user: null,
        friends: [],
        friendRequests: { incoming: [], outgoing: [] },
        blocks: [],
        roomsHistory: [],
        announcement: null,
        // 三份政策文档的最近一次抓取结果（含 source）：只在这里缓存（内存），
        // 不进 status() 快照、不落盘、不进同意记录。
        policies: null,
        unread: { dm: 0 },
        unreadByUser: {},
        room: null,
        connection: { state: 'disconnected', reconnectCount: 0, lastConnectedAt: 0 },
        settings: { autoRejoin: true, offsetSeconds: 0, soundEnabled: true },
        lastError: '',
        rttMs: 0,
        lastRoom: null,
        lastPongAt: 0,
    };

    let ready = Promise.resolve();
    let disposed = false;
    let wantConnection = false;
    /** 会话因来源不明 / 地址不匹配 / 被吊销而作废后，登录前不要再发需要身份的请求。 */
    let requiresRelogin = false;
    /** 每次切服务器 / 退出 / 停用递增，让旧请求与晚回的响应作废。 */
    let transportEpoch = 0;
    const activeHttpControllers = new Set();
    let ws = null;
    let reconnectTimer = null;
    let pingTimer = null;
    let reconnectDelay = config.RECONNECT_BASE_MS;
    let lastSessionKey = '';
    let requestSeq = 0;
    let autoRejoinInFlight = false;
    let pendingJoinCode = '';
    let lastExecResult = null;
    // 恢复时把旧版本存下的明文地址升级成了 HTTPS：{ from, to }，只用于界面说明，换服务器就清掉。
    let serverUpgrade = null;

    const waiters = new Map();
    const outgoingRequests = new Map();
    const lyricsInflight = new Map();
    const lyricsChunks = new Map();
    const lyricsCache = new Map();
    const dmCache = new Map();

    // ---------------------------------------------------------------- storage

    const storageGet = async (key) => {
        if (!storageApi?.get) return null;
        try { return await storageApi.get(key); } catch (error) {
            log?.warn?.('[together] could not read local state', error);
            return null;
        }
    };
    const storageSet = async (key, value) => {
        if (!storageApi?.set) return;
        try { await storageApi.set(key, value); } catch (error) {
            log?.warn?.('[together] could not persist local state', error);
        }
    };
    const storageDelete = async (key) => {
        if (!storageApi?.delete) return;
        try { await storageApi.delete(key); } catch (error) {
            log?.warn?.('[together] could not clear local state', error);
        }
    };

    /** 当前会话是否确实归属于当前服务器地址（恢复与每次发送前都核对）。 */
    const sessionBoundToServer = () => Boolean(
        state.token
        && state.sessionServerUrl
        && state.sessionServerUrl === state.serverUrl
        && isTransportAllowed(state.serverUrl),
    );

    /** 取消所有在途 HTTP 请求：切服务器 / 登出 / 停用前先把旧会话的请求停掉。 */
    const abortActiveHttp = () => {
        for (const controller of [...activeHttpControllers]) {
            try { controller.abort(); } catch { /* 已结束 */ }
        }
        activeHttpControllers.clear();
    };

    // ---------------------------------------------------------------- events / status

    const deliverEvent = (payload) => {
        try {
            if (typeof onEvent === 'function') onEvent(payload);
            else api?.rpc?.send?.('together.event', payload);
        } catch (error) {
            log?.warn?.('[together] could not deliver event to renderer', error);
        }
    };

    const emitEvent = (payload) => {
        if (!isObject(payload)) return;
        deliverEvent(fitPayload(payload));
    };

    const emitRemote = (kind, payload) => {
        if (typeof onRemoteFrame !== 'function') return;
        try { onRemoteFrame(kind, payload); } catch (error) {
            log?.warn?.('[together] remote relay failed', error);
        }
    };

    const notify = (kind, text = '', data = undefined) => {
        const payload = { type: 'notify', kind };
        if (text) payload.text = String(text).slice(0, 200);
        if (data !== undefined) payload.data = data;
        emitEvent(payload);
    };

    const buildRoomView = ({ full = false } = {}) => {
        const snap = state.room;
        if (!snap || !snap.room) {
            return {
                room: null,
                members: [],
                queue: [],
                favorites: [],
                playback: null,
                lyricsMeta: null,
                messages: [],
                joinRequests: [],
                serverTime: 0,
                role: null,
                isHost: false,
                canControl: false,
                canEditQueue: false,
            };
        }
        const isHost = Boolean(state.user && snap.room.hostId && snap.room.hostId === state.user.id);
        const room = sanitizeRoom(snap.room);
        const members = Array.isArray(snap.members) ? snap.members : [];
        const selfMember = state.user ? members.find((member) => isObject(member) && member.id === state.user.id) : null;
        const view = {
            room,
            members,
            // 缓存本身已被服务器上限约束（队列 QUEUE_MAX=200），这里不再额外裁剪。
            queue: Array.isArray(snap.queue) ? snap.queue : [],
            favorites: Array.isArray(snap.favorites) ? snap.favorites : [],
            playback: snap.playback || null,
            lyricsMeta: snap.lyricsMeta || null,
            messages: Array.isArray(snap.messages) ? snap.messages : [],
            joinRequests: Array.isArray(snap.joinRequests) ? snap.joinRequests : [],
            serverTime: Number(snap.serverTime) || 0,
            role: isHost ? 'host' : 'guest',
            isHost,
            canControl: isHost || Boolean(room.allowMemberPlayback) || selfMember?.playbackPermission === true,
            canEditQueue: isHost || Boolean(room.allowMemberQueue) || selfMember?.queuePermission === true,
        };
        if (!full) {
            // 事件/遥控视图走数量上限；被裁掉的数组显式打标（Partial/Count），renderer 才不会当成完整镜像。
            capArrayWithFlag(view, 'queue', config.MAX_STATUS_QUEUE);
            capArrayWithFlag(view, 'favorites', FAVORITES_STATUS_MAX);
            capArrayWithFlag(view, 'messages', config.MAX_STATUS_MESSAGES, true);
            capArrayWithFlag(view, 'joinRequests', JOIN_REQUESTS_STATUS_MAX);
        }
        return view;
    };

    const status = () => {
        // 完整房间视图（缓存上限即服务器上限：队列 QUEUE_MAX=200、消息 MESSAGES_KEEP=200）：
        // RPC 结果不走 64KB 的 rpc.send 限制，绝不静默裁剪；事件路径才用 fitRoomViewForEvent 收缩并打标。
        const view = buildRoomView({ full: true });
        return {
            available: true,
            serverUrl: state.serverUrl,
            defaultServerUrl,
            loggedIn: Boolean(state.token),
            user: state.user ? { ...state.user } : null,
            friends: state.friends,
            friendRequests: state.friendRequests,
            blocks: state.blocks.map((item) => ({ ...item })),
            roomsHistory: state.roomsHistory,
            announcement: state.announcement,
            unread: { dm: Number(state.unread.dm) || 0 },
            room: view.room ? view : null,
            connection: { ...state.connection },
            settings: { ...state.settings },
            lastError: state.lastError || '',
            rttMs: Number(state.rttMs) || 0,
            serverUpgrade: serverUpgrade ? { ...serverUpgrade } : null,
        };
    };

    const emitStatus = () => {
        const current = status();
        const eventCopy = { ...current };
        if (eventCopy.room) eventCopy.room = fitRoomViewForEvent(eventCopy.room, 48 * 1024);
        deliverEvent(fitPayload({ type: 'status', ...eventCopy }, MAX_EVENT_BYTES));
    };

    const emitRoomView = () => {
        const fitted = fitRoomViewForEvent(buildRoomView(), MAX_EVENT_BYTES - 256);
        deliverEvent(fitPayload({ type: 'room', ...fitted }, MAX_EVENT_BYTES));
    };

    const getRemoteSnapshot = () => {
        const view = buildRoomView();
        return {
            kind: 'together.room',
            active: Boolean(view.room),
            room: view.room,
            members: view.members,
            queue: view.queue,
            favorites: view.favorites,
            playback: view.playback,
            canControl: view.canControl,
            canEditQueue: view.canEditQueue,
            messages: view.messages,
            lyricsMeta: view.lyricsMeta,
            isHost: view.isHost,
            role: view.role,
        };
    };

    const emitRemoteRoom = () => {
        if (typeof onRemoteFrame !== 'function') return;
        const payload = getRemoteSnapshot();
        delete payload.kind;
        emitRemote('together.room', payload);
    };

    const announceSession = (loggedIn, extra = {}, force = false) => {
        const key = loggedIn && state.user ? `u:${state.user.id}` : 'out';
        const changed = force || key !== lastSessionKey;
        lastSessionKey = key;
        if (changed) {
            emitEvent({
                type: 'session',
                loggedIn,
                user: loggedIn ? state.user : null,
                ...extra,
            });
        }
    };

    // ---------------------------------------------------------------- timers / ws lifecycle

    const clearPing = () => {
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = null;
    };

    const startPing = () => {
        clearPing();
        pingTimer = setInterval(() => {
            if (!ws || !ws.isOpen()) return;
            if (state.lastPongAt && Date.now() - state.lastPongAt > config.PING_INTERVAL_MS * 3) {
                log?.warn?.('[together] websocket heartbeat timed out');
                try { ws.close(4000, 'heartbeat timeout'); } catch { /* 已断开 */ }
                return;
            }
            sendWsFrame({ type: 'ping', t: Date.now() });
        }, config.PING_INTERVAL_MS);
        pingTimer.unref?.();
    };

    const sendWsFrame = (frame) => {
        if (!ws || !ws.isOpen()) return false;
        if (!state.token || !sessionBoundToServer()) return false;
        try { return ws.send(JSON.stringify(frame)); } catch { return false; }
    };

    const setConnectionState = (next) => {
        if (state.connection.state === next) return;
        state.connection.state = next;
        emitStatus();
    };

    const disconnectWs = () => {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        clearPing();
        const current = ws;
        ws = null;
        if (current) {
            try { current.close(1000, ''); } catch { /* 已断开 */ }
        }
    };

    const failAllWaiters = (error, message = '') => {
        for (const waiter of [...waiters.values()]) {
            waiter.finish({ ok: false, error, ...(message ? { message } : {}) });
        }
    };

    const settleLyrics = (key, result) => {
        const pending = lyricsInflight.get(key);
        if (!pending) return result;
        lyricsInflight.delete(key);
        if (pending.timer) clearTimeout(pending.timer);
        markRequestErrorHandled(pending.requestId);
        pending.resolve(result);
        return result;
    };

    const failAllLyrics = (error, message = '') => {
        for (const key of [...lyricsInflight.keys()]) {
            settleLyrics(key, { ok: false, error, ...(message ? { message } : {}) });
        }
    };

    const connectWs = () => {
        if (disposed || !state.token || !wantConnection) return;
        if (!sessionBoundToServer()) {
            dropUnboundSession();
            return;
        }
        // 重连也过闸：非回环地址绝不用 ws:// 明文握手。
        if (!isTransportAllowed(state.serverUrl)) {
            state.lastError = 'insecure-server-url';
            emitStatus();
            return;
        }
        if (ws && (ws.isOpen() || ws.getState() === 'connecting')) return;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        let url;
        try {
            url = toWsUrl(state.serverUrl, state.token);
        } catch {
            state.lastError = 'invalid-server-url';
            emitStatus();
            return;
        }
        setConnectionState('connecting');
        const client = createWsClient({
            url,
            log,
            onOpen: () => { if (ws === client) handleWsOpen(); },
            onMessage: (text) => { if (ws === client) handleWsText(text); },
            onClose: (info) => { if (ws === client) handleWsClose(info); },
            onError: (error) => { if (ws === client) handleWsError(error); },
        });
        ws = client;
        client.connect();
    };

    const scheduleReconnect = () => {
        if (disposed || !wantConnection || !state.token) return;
        if (!sessionBoundToServer()) {
            dropUnboundSession();
            return;
        }
        if (reconnectTimer) return;
        const delay = reconnectDelay;
        reconnectDelay = Math.min(reconnectDelay * 2, config.RECONNECT_MAX_MS);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (disposed || !wantConnection || !state.token) return;
            state.connection.reconnectCount = (Number(state.connection.reconnectCount) || 0) + 1;
            connectWs();
        }, delay);
        reconnectTimer.unref?.();
    };

    const handleWsOpen = () => {
        reconnectDelay = config.RECONNECT_BASE_MS;
        state.connection.state = 'connected';
        state.connection.lastConnectedAt = Date.now();
        state.lastPongAt = Date.now();
        startPing();
        sendWsFrame({ type: 'ping', t: Date.now() });
        emitStatus();
    };

    const handleWsClose = (info) => {
        ws = null;
        clearPing();
        failAllWaiters('disconnected', 'Connection closed');
        failAllLyrics('disconnected', 'Connection closed');
        state.connection.state = 'disconnected';
        emitStatus();
        if (info && info.code && info.code !== 1000 && info.code !== 1001) {
            log?.warn?.(`[together] websocket closed (${info.code})`);
        }
        scheduleReconnect();
    };

    const handleWsError = (error) => {
        const statusCode = Number(error?.statusCode) || 0;
        if (statusCode === 401 || statusCode === 403) {
            // 握手就被拒：token 失效或被 IP 封禁，别再重连。
            log?.warn?.(`[together] websocket handshake rejected (${statusCode})`);
            const current = ws;
            ws = null;
            wantConnection = false;
            if (current) { try { current.close(1000, ''); } catch { /* 已断开 */ } }
            handleAuthInvalid(statusCode === 401 ? 'unauthorized' : 'forbidden', '');
            return;
        }
        log?.warn?.('[together] websocket error', error?.message || String(error));
    };

    // ---------------------------------------------------------------- waiters / correlation

    const trackOutgoingRequest = (requestId, kind, expose = false) => {
        if (!hasRequestId(requestId)) return;
        if (outgoingRequests.size > 512) {
            const now = Date.now();
            for (const [key, entry] of outgoingRequests) {
                if (entry && now - entry.at > OUTGOING_REQUEST_TTL_MS) outgoingRequests.delete(key);
            }
        }
        const entry = { kind, expose: expose === true, errorHandled: false, at: Date.now() };
        outgoingRequests.set(requestId, entry);
        const timer = setTimeout(() => {
            const current = outgoingRequests.get(requestId);
            if (current === entry) outgoingRequests.delete(requestId);
        }, OUTGOING_REQUEST_TTL_MS);
        timer.unref?.();
    };

    const markRequestErrorHandled = (requestId) => {
        if (!hasRequestId(requestId)) return;
        const entry = outgoingRequests.get(requestId);
        if (entry) entry.errorHandled = true;
    };

    const newRequestId = () => {
        let id = '';
        do {
            requestSeq += 1;
            id = `int_${Date.now().toString(36)}_${requestSeq.toString(36)}`;
        } while (waiters.has(id) || outgoingRequests.has(id));
        return id;
    };

    function wsCall(type, payload, {
        match = null,
        timeoutMs = WS_ACK_TIMEOUT_MS,
        fallbackOk = false,
        requestId: callerRequestId = null,
    } = {}) {
        if (!ws || !ws.isOpen()) return Promise.resolve({ ok: false, error: 'disconnected', message: 'Not connected to server' });
        const expose = hasRequestId(callerRequestId);
        const requestId = expose ? callerRequestId : newRequestId();
        const frame = { type, ...(payload || {}), requestId };
        trackOutgoingRequest(requestId, 'waiter', expose);
        return new Promise((resolve) => {
            let done = false;
            let timer = null;
            const finish = (result, { markHandled = true } = {}) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                waiters.delete(requestId);
                if (markHandled) markRequestErrorHandled(requestId);
                resolve(result);
            };
            timer = setTimeout(
                () => finish(
                    fallbackOk ? { ok: true } : { ok: false, error: 'timeout', message: 'Server did not respond' },
                    { markHandled: !fallbackOk },
                ),
                timeoutMs,
            );
            timer.unref?.();
            waiters.set(requestId, { requestId, match, finish, allowUnscopedError: true });
            if (!sendWsFrame(frame)) finish({ ok: false, error: 'disconnected', message: 'Not connected to server' });
        });
    }

    const sendWsCommand = (type, payload, callerRequestId = null) => {
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        const expose = hasRequestId(callerRequestId);
        const requestId = expose ? callerRequestId : newRequestId();
        const sent = sendWsFrame({ type, ...(payload || {}), requestId });
        if (sent) trackOutgoingRequest(requestId, 'async', expose);
        return sent ? { ok: true } : { ok: false, error: 'disconnected', message: 'Not connected to server' };
    };

    const sendWsRaw = (frame, { track = false, expose = false, kind = 'raw' } = {}) => {
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        const sent = sendWsFrame(frame);
        if (sent && track) trackOutgoingRequest(frame?.requestId, kind, expose);
        return sent ? { ok: true } : { ok: false, error: 'disconnected', message: 'Not connected to server' };
    };

    function settleWaiters(frame) {
        if (!waiters.size) return;
        if (frame.kind === 'error') {
            const result = { ok: false, error: frame.error || 'error', ...(frame.message ? { message: frame.message } : {}) };
            if (hasRequestId(frame.requestId)) {
                const waiter = waiters.get(frame.requestId);
                if (waiter) waiter.finish(result);
                return;
            }
            // 服务端没回传 requestId 时，按顺序交给最早等待的命令，避免 RPC 干等超时。
            const first = waiters.values().next().value;
            if (first && first.allowUnscopedError !== false) first.finish(result);
            return;
        }
        for (const waiter of [...waiters.values()]) {
            if (typeof waiter.match !== 'function') continue;
            let matched = null;
            try { matched = waiter.match(frame); } catch { matched = null; }
            if (matched) waiter.finish(matched === true ? { ok: true, frame } : matched);
        }
    }

    // ---------------------------------------------------------------- lyrics helpers

    const setLyricsCache = (key, entry) => {
        if (lyricsCache.has(key)) lyricsCache.delete(key);
        lyricsCache.set(key, entry);
        while (lyricsCache.size > LYRICS_CACHE_MAX) {
            const oldest = lyricsCache.keys().next().value;
            if (oldest === undefined) break;
            lyricsCache.delete(oldest);
        }
    };

    const emitRemoteLyrics = (key, lines) => {
        if (typeof onRemoteFrame !== 'function') return;
        if (!Array.isArray(lines) || !lines.length) {
            emitRemote('together.lyrics', { songKey: key, lines: [], chunkIndex: 0, chunkCount: 1 });
            return;
        }
        const parts = [];
        let currentPart = [];
        let currentBytes = 0;
        for (const line of lines) {
            const lineBytes = jsonBytes(line) + 1;
            if (currentPart.length && currentBytes + lineBytes > 40 * 1024) {
                parts.push(currentPart);
                currentPart = [];
                currentBytes = 0;
            }
            currentPart.push(line);
            currentBytes += lineBytes;
        }
        if (currentPart.length) parts.push(currentPart);
        parts.forEach((part, index) => {
            emitRemote('together.lyrics', {
                songKey: key,
                lines: part,
                chunkIndex: index,
                chunkCount: parts.length,
            });
        });
    };

    const handleLyricsError = (errorCode, requestId) => {
        if (!lyricsInflight.size) return;
        if (hasRequestId(requestId)) {
            for (const [key, pending] of lyricsInflight) {
                if (pending.requestId === requestId) {
                    settleLyrics(key, { ok: false, error: errorCode });
                    return;
                }
            }
        }
        if (errorCode === 'lyrics-not-found') {
            for (const key of [...lyricsInflight.keys()]) settleLyrics(key, { ok: false, error: 'lyrics-not-found' });
        }
    };

    const requestLyrics = (key, { auto = false, requestId: callerRequestId = null } = {}) => {
        const cached = lyricsCache.get(key);
        if (cached) {
            return Promise.resolve({
                ok: true,
                songKey: key,
                chunkCount: cached.chunkCount,
                bytes: cached.bytes,
                lines: cached.lines,
            });
        }
        const inflight = lyricsInflight.get(key);
        if (inflight) return inflight.promise;
        if (!ws || !ws.isOpen()) {
            return Promise.resolve({ ok: false, error: 'disconnected', message: 'Not connected to server' });
        }
        const expose = hasRequestId(callerRequestId);
        const requestId = expose ? callerRequestId : newRequestId();
        trackOutgoingRequest(requestId, 'lyrics', expose);
        let resolveFn;
        const promise = new Promise((resolve) => { resolveFn = resolve; });
        const entry = { requestId, auto: auto === true, timer: null, promise, resolve: resolveFn };
        entry.timer = setTimeout(() => {
            settleLyrics(key, { ok: false, error: 'timeout', message: 'Lyrics request timed out' });
        }, WS_ACK_TIMEOUT_MS);
        entry.timer.unref?.();
        lyricsInflight.set(key, entry);
        if (!sendWsFrame({ type: 'lyrics.get', songKey: key, requestId })) {
            settleLyrics(key, { ok: false, error: 'disconnected', message: 'Not connected to server' });
        }
        return promise;
    };

    const maybeFetchCurrentLyrics = ({ unconditional = false } = {}) => {
        const snap = state.room;
        if (!snap || !snap.room) return;
        const key = songKey(snap.playback?.song || null);
        if (!key) return;
        const meta = snap.lyricsMeta;
        const metaMatches = Boolean(meta && meta.songKey === key && Number(meta.chunks) > 0);
        if (!metaMatches && !unconditional) return;
        void requestLyrics(key, { auto: true });
    };

    // ---------------------------------------------------------------- state mutations

    const clearLastRoom = () => {
        state.lastRoom = null;
        void storageDelete(KEYS.lastRoom);
    };

    const persistLastRoom = (room) => {
        if (!isObject(room)) return;
        const info = {
            roomId: String(room.id || ''),
            code: String(room.code || ''),
            title: String(room.title || ''),
        };
        if (!info.roomId && !info.code) return;
        state.lastRoom = info;
        void storageSet(KEYS.lastRoom, info);
    };

    const clearSessionCaches = () => {
        state.token = '';
        state.sessionServerUrl = '';
        state.user = null;
        state.friends = [];
        state.friendRequests = { incoming: [], outgoing: [] };
        state.blocks = [];
        state.roomsHistory = [];
        state.announcement = null;
        state.unread = { dm: 0 };
        state.unreadByUser = {};
        state.room = null;
        state.lastRoom = null;
        state.rttMs = 0;
        state.lastError = '';
        state.connection.reconnectCount = 0;
        reconnectDelay = config.RECONNECT_BASE_MS;
        pendingJoinCode = '';
        outgoingRequests.clear();
        dmCache.clear();
        lyricsCache.clear();
        lyricsChunks.clear();
    };

    const handleAuthInvalid = (reason, message = '') => {
        requiresRelogin = true;
        transportEpoch += 1;
        abortActiveHttp();
        const hadRoom = Boolean(state.room);
        wantConnection = false;
        failAllWaiters(reason, message);
        failAllLyrics(reason, message);
        disconnectWs();
        clearSessionCaches();
        state.connection.state = 'disconnected';
        state.lastError = message || reason;
        void Promise.all([storageDelete(KEYS.session), storageDelete(KEYS.lastRoom)]);
        if (hadRoom) emitRoomView();
        emitRemoteRoom();
        announceSession(false, { reason, ...(message ? { message } : {}) }, true);
        emitStatus();
    };

    /** 会话与当前服务器不匹配 / 来源不明：不发送旧 token，直接要求重新登录。 */
    const dropUnboundSession = () => {
        log?.warn?.('[together] session is not bound to the current server; sign-in required');
        handleAuthInvalid('server-changed', '');
    };

    const applyRoomSnapshot = (frame) => {
        if (!isObject(frame) || !isObject(frame.room)) {
            state.room = null;
            emitRoomView();
            emitRemoteRoom();
            return;
        }
        const prev = state.room;
        const members = Array.isArray(frame.members) ? frame.members : [];
        const baseRoom = sanitizeRoom(frame.room);
        const room = isObject(baseRoom) ? { ...baseRoom, memberCount: members.length } : baseRoom;
        const snapshot = {
            room,
            members,
            queue: Array.isArray(frame.queue) ? frame.queue.slice(0, LIMITS.QUEUE_MAX) : [],
            favorites: Array.isArray(frame.favorites) ? frame.favorites : [],
            playback: frame.playback || null,
            lyricsMeta: frame.lyricsMeta ?? null,
            messages: Array.isArray(frame.messages) ? frame.messages.slice(-LIMITS.MESSAGES_KEEP) : [],
            joinRequests: Array.isArray(frame.joinRequests) ? frame.joinRequests : [],
            serverTime: Number(frame.serverTime) || 0,
        };
        state.room = snapshot;
        pendingJoinCode = '';
        persistLastRoom(room);
        if (prev?.room?.hostId && room.hostId && prev.room.hostId !== room.hostId) {
            notify('host_transfer', '', {
                roomId: room.id,
                hostId: room.hostId,
                previousHostId: prev.room.hostId,
                you: Boolean(state.user && room.hostId === state.user.id),
            });
        }
        emitRoomView();
        emitRemoteRoom();
        emitStatus();
        maybeFetchCurrentLyrics();
    };

    const clearRoomState = (roomId = '', clearLast = true) => {
        const currentId = state.room?.room?.id || '';
        const hadRoom = Boolean(state.room);
        if (hadRoom && roomId && currentId && roomId !== currentId) return false;
        if (hadRoom) {
            state.room = null;
            emitRoomView();
            emitRemoteRoom();
        }
        if (clearLast && (!roomId || !state.lastRoom?.roomId || state.lastRoom.roomId === roomId || hadRoom)) {
            clearLastRoom();
        }
        return hadRoom;
    };

    // ---------------------------------------------------------------- frame handlers

    const joinMatch = (frame) => {
        if (frame.kind === 'room.snapshot') {
            return { ok: true, pending: false, room: state.room?.room ?? frame.room ?? null };
        }
        if (frame.kind === 'join.pending') {
            return { ok: true, pending: true, requestId: frame.requestId || '' };
        }
        if (frame.kind === 'join.result') {
            if (frame.ok) return { ok: true, pending: false, room: state.room?.room ?? null };
            return { ok: false, error: frame.error || 'join-rejected', ...(frame.message ? { message: frame.message } : {}) };
        }
        return null;
    };

    const autoRejoin = async () => {
        if (autoRejoinInFlight || !state.lastRoom || state.room || !state.settings.autoRejoin || !ws?.isOpen()) return;
        const target = { ...state.lastRoom };
        autoRejoinInFlight = true;
        try {
            const result = await wsCall('room.join', { code: target.code }, { match: joinMatch, timeoutMs: WS_ACK_TIMEOUT_MS });
            if (result?.ok) {
                if (result.pending) pendingJoinCode = target.code;
                return;
            }
            if (!RECONNECT_RETRY_ERRORS.has(result?.error) && state.lastRoom && state.lastRoom.code === target.code) {
                // 房间不存在 / 已关闭 / 需要密码等：静默清掉上次房间，别再自动尝试。
                clearLastRoom();
            }
        } finally {
            autoRejoinInFlight = false;
        }
    };

    const handleHello = (frame) => {
        state.friends = Array.isArray(frame.friends) ? frame.friends : [];
        state.friendRequests = normalizeFriendRequests(frame.friendRequests);
        state.blocks = normalizeBlocks(frame.blocks, state.blocks);
        state.roomsHistory = Array.isArray(frame.roomsHistory) ? frame.roomsHistory.map(sanitizeRoom) : [];
        state.announcement = frame.announcement ?? null;
        state.unread.dm = Math.max(0, Number(frame.unread?.dm) || 0);
        state.unreadByUser = {};
        if (isObject(frame.user)) state.user = frame.user;
        state.lastError = '';
        const hadRoom = Boolean(state.room);
        if (isObject(frame.room)) {
            applyRoomSnapshot(frame.room);
        } else {
            if (hadRoom) {
                state.room = null;
                emitRoomView();
            }
            emitRemoteRoom();
        }
        announceSession(true);
        emitStatus();
        if (state.blocks.length && !hasCompleteBlockMetadata(state.blocks)) void refreshBlocks();
        if (!frame.room && state.lastRoom && state.settings.autoRejoin) void autoRejoin();
    };

    const handleRoomUpdated = (frame) => {
        const room = sanitizeRoom(frame.room);
        if (state.room && isObject(room) && (!state.room.room?.id || room.id === state.room.room.id)) {
            const prevHostId = state.room.room?.hostId || '';
            state.room.room = room;
            if (prevHostId && room.hostId && prevHostId !== room.hostId) {
                notify('host_transfer', '', {
                    roomId: room.id,
                    hostId: room.hostId,
                    previousHostId: prevHostId,
                    you: Boolean(state.user && room.hostId === state.user.id),
                });
            }
            persistLastRoom(room);
            emitRemoteRoom();
            emitStatus();
        }
        emitEvent({ type: 'room.updated', room, ...(frame.reason ? { reason: frame.reason } : {}) });
    };

    const handleRoomMembers = (frame) => {
        if (!state.room) return;
        const members = Array.isArray(frame.members) ? frame.members : [];
        state.room.members = members;
        if (isObject(state.room.room)) {
            state.room.room = { ...state.room.room, memberCount: members.length };
        }
        emitEvent({ type: 'room.members', members });
        emitRemoteRoom();
        emitStatus();
    };

    const handleRoomQueue = (frame) => {
        if (!state.room) return;
        state.room.queue = Array.isArray(frame.queue) ? frame.queue.slice(0, LIMITS.QUEUE_MAX) : [];
        emitEvent({ type: 'room.queue', queue: state.room.queue });
        emitRemote('together.queue', { queue: state.room.queue });
        emitRemoteRoom();
    };

    const handleRoomFavorites = (frame) => {
        if (!state.room) return;
        state.room.favorites = Array.isArray(frame.favorites) ? frame.favorites : [];
        emitEvent({ type: 'room.favorites', favorites: state.room.favorites });
        emitRemote('together.favorites', { favorites: state.room.favorites });
        emitRemoteRoom();
    };

    const handleRoomPlayback = (frame) => {
        if (!state.room) return;
        const playback = frame.playback || null;
        const prevKey = songKey(state.room.playback?.song || null);
        const nextKey = songKey(playback?.song || null);
        state.room.playback = playback;
        if (state.room.lyricsMeta && state.room.lyricsMeta.songKey !== nextKey) state.room.lyricsMeta = null;
        emitEvent({ type: 'room.playback', playback });
        if (nextKey && prevKey && nextKey !== prevKey) {
            notify('song_changed', playback?.song?.title || '', { song: playback?.song || null, songKey: nextKey });
        }
        emitRemote('together.playback', { playback });
        emitRemoteRoom();
        if (nextKey && nextKey !== prevKey) {
            // 换歌后本地 lyricsMeta 可能被清空；主动向服务器问一次当前曲目的歌词（有存储则返回分片）。
            void requestLyrics(nextKey, { auto: true });
        } else {
            maybeFetchCurrentLyrics();
        }
    };

    const handleRoomTick = (frame) => {
        if (!state.room) return;
        const tick = {
            seq: frame.seq,
            state: frame.state,
            position: frame.position,
            duration: frame.duration,
            loopMode: frame.loopMode,
            serverTime: frame.serverTime,
        };
        emitEvent({ type: 'room.tick', ...tick });
        emitRemote('together.playback', { playback: state.room.playback, tick });
    };

    const handleJoinRequest = (frame) => {
        const request = frame.request;
        if (state.room && isObject(request) && Array.isArray(state.room.joinRequests)) {
            const exists = state.room.joinRequests.some((item) => item && item.id === request.id);
            if (!exists) state.room.joinRequests.push(request);
        }
        emitEvent({ type: 'room.joinRequest', request });
        if (isObject(request)) {
            notify('join_request', request.nickname || request.username || '', { request });
        }
        emitStatus();
    };

    const handleJoinPending = (frame) => {
        emitEvent({ type: 'join.pending', requestId: frame.requestId || '' });
    };

    const handleJoinResult = (frame) => {
        const ok = frame.ok === true;
        const error = frame.error || '';
        emitEvent({ type: 'join.result', ok, ...(error ? { error } : {}) });
        if (ok) {
            notify('join_approved', '');
            if (!state.room && pendingJoinCode) {
                const code = pendingJoinCode;
                pendingJoinCode = '';
                // 有的实现批准后只发 join.result；等一小会儿若仍没收到快照，再走「已是成员」的 room.join。
                const timer = setTimeout(() => {
                    if (state.room || !ws?.isOpen()) return;
                    void wsCall('room.join', { code }, { match: joinMatch, timeoutMs: WS_ACK_TIMEOUT_MS }).then((result) => {
                        if (result && !result.ok && !RECONNECT_RETRY_ERRORS.has(result.error)
                            && state.lastRoom && state.lastRoom.code === code) {
                            clearLastRoom();
                        }
                    });
                }, 300);
                timer.unref?.();
            }
        } else {
            notify('join_rejected', error, { error });
            if (pendingJoinCode && state.lastRoom && state.lastRoom.code === pendingJoinCode) clearLastRoom();
            pendingJoinCode = '';
        }
    };

    const handleLyricsUpdated = (frame) => {
        const key = String(frame.songKey || '');
        if (!key) return;
        const chunks = Number(frame.chunks ?? frame.chunkCount ?? 0) || 0;
        const bytes = Number(frame.bytes ?? 0) || 0;
        lyricsCache.delete(key);
        lyricsChunks.delete(key);
        const currentKey = state.room ? songKey(state.room.playback?.song || null) : '';
        if (state.room && key === currentKey) {
            state.room.lyricsMeta = { songKey: key, chunks, bytes };
        }
        emitEvent({ type: 'lyrics.updated', songKey: key, chunks, bytes });
        emitRemoteRoom();
        if (state.room && key === currentKey) maybeFetchCurrentLyrics();
    };

    const handleLyricsChunk = (frame) => {
        const key = String(frame.songKey || '');
        const chunkIndex = Number(frame.chunkIndex);
        const chunkCount = Number(frame.chunkCount);
        const lines = Array.isArray(frame.lines) ? frame.lines : null;
        if (!key || !Number.isInteger(chunkIndex) || !Number.isInteger(chunkCount) || !lines) return;
        if (chunkIndex < 0 || chunkCount < 1 || chunkCount > LIMITS.LYRICS_MAX_CHUNKS || chunkIndex >= chunkCount) return;
        let acc = lyricsChunks.get(key);
        if (!acc || acc.chunkCount !== chunkCount) {
            acc = { chunkCount, parts: new Map() };
            lyricsChunks.set(key, acc);
        }
        acc.parts.set(chunkIndex, lines);
        if (acc.parts.size < chunkCount) return;
        const merged = [];
        for (let i = 0; i < chunkCount; i += 1) {
            const part = acc.parts.get(i);
            if (!Array.isArray(part)) return; // 还缺片
            for (const line of part) {
                if (merged.length >= LIMITS.LYRICS_MAX_LINES) break;
                merged.push(line);
            }
        }
        lyricsChunks.delete(key);
        const entry = {
            chunkCount,
            bytes: jsonBytes(merged),
            lines: merged,
        };
        setLyricsCache(key, entry);
        settleLyrics(key, { ok: true, songKey: key, chunkCount: entry.chunkCount, bytes: entry.bytes, lines: entry.lines });
        emitRemoteLyrics(key, merged);
    };

    const handleChatMessage = (frame) => {
        const message = frame.message;
        if (!isObject(message)) return;
        if (!state.room) return;
        if (message.roomId && state.room.room?.id && message.roomId !== state.room.room.id) return;
        state.room.messages.push(message);
        if (state.room.messages.length > LIMITS.MESSAGES_KEEP) {
            state.room.messages = state.room.messages.slice(-LIMITS.MESSAGES_KEEP);
        }
        emitEvent({ type: 'chat.message', message });
        emitRemote('together.chat', { message });
        emitRemoteRoom();
    };

    const handleChatClear = (frame) => {
        if (state.room) {
            if (frame.roomId && state.room.room?.id && frame.roomId !== state.room.room.id) return;
            state.room.messages = [];
        }
        emitEvent({ type: 'chat.clear', roomId: frame.roomId || state.room?.room?.id || '' });
        emitRemote('together.chatClear', {});
        emitRemoteRoom();
    };

    const handleDmMessage = (frame) => {
        const message = frame.message;
        if (!isObject(message)) return;
        const me = state.user?.id || '';
        const peerId = message.senderId === me ? message.recipientId : message.senderId;
        if (peerId) {
            const entry = dmCache.get(peerId) || { messages: [] };
            entry.messages.push(message);
            if (entry.messages.length > DM_MESSAGES_MAX) entry.messages = entry.messages.slice(-DM_MESSAGES_MAX);
            dmCache.delete(peerId);
            dmCache.set(peerId, entry);
            while (dmCache.size > DM_CACHE_MAX_USERS) {
                const oldest = dmCache.keys().next().value;
                if (oldest === undefined) break;
                dmCache.delete(oldest);
            }
        }
        if (me && message.senderId && message.senderId !== me && peerId) {
            state.unreadByUser[peerId] = (Number(state.unreadByUser[peerId]) || 0) + 1;
            state.unread.dm = (Number(state.unread.dm) || 0) + 1;
            notify('dm', String(message.text || '').slice(0, 120), { message });
            emitEvent({ type: 'dm.unread', unread: { ...state.unreadByUser }, total: state.unread.dm });
            emitStatus();
        }
        emitEvent({ type: 'dm.message', message });
    };

    const handleDmHistory = (frame) => {
        const withUserId = String(frame.withUserId || '');
        const messages = Array.isArray(frame.messages) ? frame.messages : [];
        if (withUserId) {
            dmCache.delete(withUserId);
            dmCache.set(withUserId, { messages });
            while (dmCache.size > DM_CACHE_MAX_USERS) {
                const oldest = dmCache.keys().next().value;
                if (oldest === undefined) break;
                dmCache.delete(oldest);
            }
        }
        emitEvent({ type: 'dm.history', withUserId, messages });
    };

    const handleDmUnread = (frame) => {
        const raw = isObject(frame.unread) ? frame.unread : {};
        const map = {};
        let total = 0;
        for (const [userId, count] of Object.entries(raw)) {
            const n = Math.max(0, Number(count) || 0);
            if (n > 0) {
                map[userId] = n;
                total += n;
            }
        }
        state.unreadByUser = map;
        state.unread.dm = total;
        emitEvent({ type: 'dm.unread', unread: { ...map }, total });
        emitStatus();
    };

    const handleFriendRequest = (frame) => {
        const from = frame.from;
        if (isObject(from) && from.id) {
            const exists = state.friendRequests.incoming.some((item) => item && (item.id === from.id || item.user?.id === from.id));
            if (!exists) {
                state.friendRequests.incoming.push({ id: from.id, user: from, createdAt: Date.now() });
                emitEvent({ type: 'friend.updated', friends: state.friends, friendRequests: state.friendRequests });
            }
            notify('friend_request', from.nickname || from.username || '', { from });
        }
        emitEvent({ type: 'friend.request', from });
        emitStatus();
    };

    const handleFriendUpdated = (frame) => {
        state.friends = Array.isArray(frame.friends) ? frame.friends : [];
        state.friendRequests = normalizeFriendRequests(frame.friendRequests);
        emitEvent({ type: 'friend.updated', friends: state.friends, friendRequests: state.friendRequests });
        emitStatus();
    };

    const handleBlocksUpdated = (frame) => {
        state.blocks = normalizeBlocks(frame.blocks, state.blocks);
        emitEvent({ type: 'blocks.updated', blocks: state.blocks.map((item) => ({ ...item })) });
        emitStatus();
    };

    const handleRoomInvite = (frame) => {
        const room = sanitizeRoom(frame.room);
        emitEvent({ type: 'room.invite', from: frame.from, room });
        notify('room_invite', isObject(room) ? room.title || '' : '', { from: frame.from, room });
    };

    const handleRoomClosed = (frame) => {
        const roomId = String(frame.roomId || '');
        clearRoomState(roomId, true);
        emitEvent({ type: 'room.closed', roomId, reason: frame.reason || '' });
        notify('room_closed', frame.reason || '', { roomId, reason: frame.reason || '' });
        emitStatus();
    };

    const handleKicked = (frame) => {
        const roomId = String(frame.roomId || '');
        clearRoomState(roomId, true);
        emitEvent({ type: 'kicked', roomId, reason: frame.reason || '', banned: frame.banned === true });
        notify('kicked', frame.reason || '', { roomId, reason: frame.reason || '', banned: frame.banned === true });
        emitStatus();
    };

    const handleAnnounce = (frame) => {
        const announcement = frame.announcement ?? null;
        state.announcement = announcement;
        emitEvent({ type: 'announce', announcement });
        if (isObject(announcement)) notify('announce', announcement.text || '', { announcement });
        emitStatus();
    };

    const handlePong = (frame) => {
        const t = Number(frame.t);
        if (Number.isFinite(t) && t > 0) {
            state.rttMs = Math.max(0, Math.min(60000, Date.now() - t));
        }
        state.lastPongAt = Date.now();
    };

    const handleErrorFrame = (frame) => {
        const code = String(frame.error || 'error');
        const reqId = frame.requestId;
        const hasId = hasRequestId(reqId);
        const meta = hasId ? outgoingRequests.get(reqId) : null;
        const waiter = hasId ? waiters.get(reqId) : null;
        const unscopedWaiter = !hasId && waiters.size ? waiters.values().next().value : null;
        const settlesWaiter = Boolean(waiter || (unscopedWaiter && unscopedWaiter.allowUnscopedError !== false));
        let lyricsPending = null;
        if (hasId) {
            for (const pending of lyricsInflight.values()) {
                if (pending.requestId === reqId) {
                    lyricsPending = pending;
                    break;
                }
            }
        }
        const settlesLyrics = Boolean(lyricsPending || (code === 'lyrics-not-found' && lyricsInflight.size > 0));
        const autoLyricsOnly = settlesLyrics && (
            lyricsPending ? lyricsPending.auto === true : [...lyricsInflight.values()].every((item) => item.auto === true)
        );
        const settlesInternal = settlesWaiter || settlesLyrics;
        const duplicate = Boolean(meta && meta.errorHandled);
        const suppressEvent = duplicate || autoLyricsOnly;
        if (code !== 'lyrics-not-found') state.lastError = frame.message || code;
        handleLyricsError(code, reqId);
        if (!suppressEvent) {
            emitEvent({
                type: 'error',
                error: code,
                ...(frame.message ? { message: frame.message } : {}),
                ...(hasId ? { requestId: reqId } : {}),
            });
        }
        if (meta) meta.errorHandled = true;
        if (!settlesInternal && !duplicate) {
            // 关联到 RPC 等待者的错误由 RPC 结果返回（remote-bridge 会带手机 requestId 自己发一条）；
            // 这里只中继无法回给调用方（fire-and-forget）的服务端错误，每条最多一次。
            const payload = {
                error: code,
                ...(frame.message ? { message: frame.message } : {}),
            };
            if (hasId && meta && meta.expose === true) payload.requestId = reqId;
            emitRemote('together.error', payload);
        }
        if (code !== 'lyrics-not-found' && !suppressEvent) emitStatus();
    };

    const handleCommandFrame = (frame) => {
        const command = { action: frame.action };
        if (frame.itemId !== undefined) command.itemId = frame.itemId;
        if (frame.position !== undefined) command.position = frame.position;
        if (frame.mode !== undefined) command.mode = frame.mode;
        if (frame.song !== undefined) command.song = frame.song;
        const payload = {
            type: 'command',
            requestId: frame.requestId || '',
            command,
            fromUserId: frame.fromUserId || '',
        };
        if (typeof onCommand === 'function') {
            try { onCommand(payload); } catch (error) { log?.warn?.('[together] command handler failed', error); }
        } else {
            emitEvent(payload);
        }
    };

    const handleFrame = (frame) => {
        try {
            if (frame.kind === 'playback.command') {
                handleCommandFrame(frame);
                return;
            }
            switch (frame.kind) {
                case 'hello': handleHello(frame); break;
                case 'room.snapshot': applyRoomSnapshot(frame); break;
                case 'room.updated': handleRoomUpdated(frame); break;
                case 'room.members': handleRoomMembers(frame); break;
                case 'room.queue': handleRoomQueue(frame); break;
                case 'room.favorites': handleRoomFavorites(frame); break;
                case 'room.playback': handleRoomPlayback(frame); break;
                case 'room.tick': handleRoomTick(frame); break;
                case 'room.joinRequest': handleJoinRequest(frame); break;
                case 'join.pending': handleJoinPending(frame); break;
                case 'join.result': handleJoinResult(frame); break;
                case 'lyrics.updated': handleLyricsUpdated(frame); break;
                case 'lyrics.chunk': handleLyricsChunk(frame); break;
                case 'chat.message': handleChatMessage(frame); break;
                case 'chat.clear': handleChatClear(frame); break;
                case 'dm.message': handleDmMessage(frame); break;
                case 'dm.history': handleDmHistory(frame); break;
                case 'dm.unread': handleDmUnread(frame); break;
                case 'friend.request': handleFriendRequest(frame); break;
                case 'friend.updated': handleFriendUpdated(frame); break;
                case 'blocks.updated': handleBlocksUpdated(frame); break;
                case 'room.invite': handleRoomInvite(frame); break;
                case 'room.closed': handleRoomClosed(frame); break;
                case 'kicked': handleKicked(frame); break;
                case 'announce': handleAnnounce(frame); break;
                case 'account.banned': handleAuthInvalid('banned', frame.reason || ''); break;
                case 'force.logout': handleAuthInvalid('force-logout', frame.reason || ''); break;
                case 'pong': handlePong(frame); break;
                case 'error': handleErrorFrame(frame); break;
                default:
                    // 未知帧忽略，保持向前兼容。
                    break;
            }
        } catch (error) {
            log?.warn?.(`[together] frame handler failed (${frame.kind})`, error);
        } finally {
            settleWaiters(frame);
        }
    };

    const handleWsText = (text) => {
        let frame;
        try {
            frame = JSON.parse(text);
        } catch {
            log?.warn?.('[together] ignoring malformed server frame');
            return;
        }
        if (!isObject(frame) || typeof frame.kind !== 'string') return;
        handleFrame(frame);
    };

    // ---------------------------------------------------------------- HTTP helper

    const httpRequest = async (method, path, { body, auth = true, timeoutMs = config.HTTP_TIMEOUT_MS, handleAuthError = true } = {}) => {
        // 登录、注册、会话恢复与其余全部 HTTP 请求都从这里出去：非回环地址绝不用 http:// 明文发。
        if (!isTransportAllowed(state.serverUrl)) return insecureServerUrlError();
        if (auth && state.token && !sessionBoundToServer()) {
            dropUnboundSession();
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        if (auth && !state.token && requiresRelogin) {
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        if (typeof fetch !== 'function') return { ok: false, error: 'network', message: 'fetch is not available' };
        const myEpoch = transportEpoch;
        const myServer = state.serverUrl;
        const staleRequest = () => disposed || myEpoch !== transportEpoch || myServer !== state.serverUrl;
        const cancelledRequest = (code, message) => {
            const error = new Error(message);
            error.code = code;
            return error;
        };
        let payload;
        if (body !== undefined) {
            try {
                payload = JSON.stringify(body);
            } catch (error) {
                return { ok: false, error: 'invalid-arguments', message: error?.message || 'Invalid request body' };
            }
        }
        const controller = new AbortController();
        activeHttpControllers.add(controller);
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        /** 发一跳。请求头在这里同步构造：logout 靠它在清掉本地状态之前就把 token 带出去。 */
        const send = async (request) => {
            if (staleRequest()) throw cancelledRequest('server-changed', 'Server changed');
            if (auth && state.token && !sessionBoundToServer()) {
                dropUnboundSession();
                throw cancelledRequest('server-changed', 'Sign in again');
            }
            const headers = { Accept: 'application/json' };
            if (request.payload !== undefined) headers['Content-Type'] = 'application/json';
            if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
            return fetch(`${state.serverUrl}${request.path}`, {
                method: request.method,
                headers,
                body: request.payload,
                signal: controller.signal,
                // 不让 fetch 自己跟跳转：它会把带密码 / token 的请求原样发往 Location，包括降级成明文的 http://。
                redirect: 'manual',
            });
        };
        try {
            let request = { method, path, payload };
            let response = await send(request);
            if (staleRequest()) {
                try { response.body?.cancel?.()?.catch?.(() => {}); } catch { /* 已取消 */ }
                throw cancelledRequest('server-changed', 'Server changed');
            }
            for (let hop = 0; REDIRECT_STATUSES.has(response.status); hop += 1) {
                const location = response.headers.get('location');
                try { response.body?.cancel?.()?.catch?.(() => {}); } catch { /* 释放连接失败不影响判断 */ }
                const next = resolveRedirect(response.status, location, `${state.serverUrl}${request.path}`);
                if (!next || hop >= MAX_REDIRECTS) {
                    log?.warn?.('[together] refused to follow a redirect', { target: describeRedirectTarget(location) });
                    return redirectBlockedError(describeRedirectTarget(location));
                }
                // 只跟同源跳转：307 / 308 原样重发，301 / 302 / 303 按惯例改成不带正文的 GET。
                request = next.keepBody ? { ...request, path: next.path } : { method: 'GET', path: next.path };
                response = await send(request);
                if (staleRequest()) {
                    try { response.body?.cancel?.()?.catch?.(() => {}); } catch { /* 已取消 */ }
                    throw cancelledRequest('server-changed', 'Server changed');
                }
            }
            let text = '';
            try { text = await response.text(); } catch { text = ''; }
            if (staleRequest()) throw cancelledRequest('server-changed', 'Server changed');
            let data = null;
            if (text) {
                try { data = JSON.parse(text); } catch { data = null; }
            }
            let result;
            if (isObject(data)) {
                if (data.ok === true || data.ok === false) result = data;
                else if (response.ok) result = { ok: true, ...data };
                else result = { ok: false, error: 'http-error', message: `HTTP ${response.status}` };
            } else if (response.ok) {
                result = { ok: true };
            } else {
                const error = response.status === 401 ? 'unauthorized' : (response.status === 429 ? 'rate-limited' : 'http-error');
                result = { ok: false, error, message: `HTTP ${response.status}` };
            }
            if (!result.ok && response.status === 401 && !result.error) result.error = 'unauthorized';
            if (auth && state.token && handleAuthError && result.ok === false
                && (result.error === 'unauthorized' || result.error === 'banned')) {
                handleAuthInvalid(result.error, result.message || '');
            }
            return result;
        } catch (error) {
            if (error?.code === 'server-changed' || staleRequest()) {
                return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
            }
            const timedOut = error?.name === 'AbortError';
            return {
                ok: false,
                error: 'network',
                message: timedOut ? 'Request timed out' : (error?.message || String(error)),
            };
        } finally {
            clearTimeout(timer);
            activeHttpControllers.delete(controller);
        }
    };

    // ---------------------------------------------------------------- auth / session methods

    const establishSession = async (token, user, serverUrl = state.serverUrl) => {
        const boundServerUrl = normalizeServerUrl(serverUrl);
        if (!boundServerUrl || boundServerUrl !== state.serverUrl) return false;
        const epoch = transportEpoch;
        state.token = String(token);
        state.sessionServerUrl = boundServerUrl;
        state.user = isObject(user) ? user : null;
        state.friends = [];
        state.friendRequests = { incoming: [], outgoing: [] };
        state.blocks = [];
        state.roomsHistory = [];
        state.announcement = null;
        state.unread = { dm: 0 };
        state.unreadByUser = {};
        state.room = null;
        state.lastRoom = null;
        state.lastError = '';
        state.connection.reconnectCount = 0;
        state.connection.state = 'disconnected';
        state.rttMs = 0;
        reconnectDelay = config.RECONNECT_BASE_MS;
        pendingJoinCode = '';
        autoRejoinInFlight = false;
        dmCache.clear();
        lyricsCache.clear();
        lyricsChunks.clear();
        const sessionRecord = { token: state.token, serverUrl: boundServerUrl };
        await Promise.all([
            storageSet(KEYS.session, sessionRecord),
            storageDelete(KEYS.lastRoom),
        ]);
        if (disposed || epoch !== transportEpoch || boundServerUrl !== state.serverUrl || !sessionBoundToServer()) {
            // 如果这条会话记录在取消之后才落盘，且仍是本次写入的那条，就补删掉；不覆盖期间新建立的会话。
            try {
                const stored = await storageGet(KEYS.session);
                if (isObject(stored) && stored.token === sessionRecord.token && stored.serverUrl === sessionRecord.serverUrl) {
                    await storageDelete(KEYS.session);
                }
            } catch { /* 存储失败只记日志 */ }
            return false;
        }
        requiresRelogin = false;
        wantConnection = true;
        announceSession(true, {}, true);
        emitRoomView();
        emitRemoteRoom();
        emitStatus();
        connectWs();
        return true;
    };

    const resetToLoggedOut = async (reason) => {
        transportEpoch += 1;
        requiresRelogin = false;
        wantConnection = false;
        failAllWaiters(reason, '');
        failAllLyrics(reason, '');
        disconnectWs();
        clearSessionCaches();
        state.connection.state = 'disconnected';
        state.lastError = '';
        await Promise.all([storageDelete(KEYS.session), storageDelete(KEYS.lastRoom)]);
    };

    const logout = async () => {
        await ready;
        // 先用当前 token 发起请求（httpRequest 同步构造请求头），随后立刻清本地状态，不等网络。
        const remoteLogout = httpRequest('POST', '/api/logout', { handleAuthError: false });
        void remoteLogout;
        await resetToLoggedOut('logout');
        announceSession(false, { reason: 'logout' }, true);
        emitRoomView();
        emitRemoteRoom();
        emitStatus();
        return { ok: true, status: status() };
    };

    const register = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const username = typeof p.username === 'string' ? p.username.trim() : '';
        const password = typeof p.password === 'string' ? p.password : '';
        if (!isValidUsername(username)) {
            return { ok: false, error: 'invalid-username', message: 'Username must be 3-20 letters, digits or underscores' };
        }
        if (!isValidPassword(password)) {
            return { ok: false, error: 'weak-password', message: 'Password must be 8-128 characters' };
        }
        const body = { username, password };
        if (typeof p.nickname === 'string' && p.nickname.trim()) {
            body.nickname = p.nickname.trim().slice(0, LIMITS.NICKNAME_MAX);
        }
        const requestEpoch = transportEpoch;
        const requestServer = state.serverUrl;
        const result = await httpRequest('POST', '/api/register', { body, auth: false });
        if (!result.ok) return result;
        if (requestEpoch !== transportEpoch || requestServer !== state.serverUrl) {
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        if (typeof result.token !== 'string' || !result.token) {
            return { ok: false, error: 'invalid-response', message: 'Server did not return a token' };
        }
        if (!(await establishSession(result.token, result.user, requestServer))) {
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        return { ok: true, user: state.user, status: status() };
    };

    const login = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const username = typeof p.username === 'string' ? p.username.trim() : '';
        const password = typeof p.password === 'string' ? p.password : '';
        if (!username || !password) {
            return { ok: false, error: 'invalid-arguments', message: 'Username and password are required' };
        }
        const requestEpoch = transportEpoch;
        const requestServer = state.serverUrl;
        const result = await httpRequest('POST', '/api/login', { body: { username, password }, auth: false });
        if (!result.ok) return result;
        if (requestEpoch !== transportEpoch || requestServer !== state.serverUrl) {
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        if (typeof result.token !== 'string' || !result.token) {
            return { ok: false, error: 'invalid-response', message: 'Server did not return a token' };
        }
        if (!(await establishSession(result.token, result.user, requestServer))) {
            return { ok: false, error: 'server-changed', message: 'Server changed — sign in again' };
        }
        return { ok: true, user: state.user, status: status() };
    };

    const updateProfile = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        if (typeof p.nickname !== 'string') return { ok: false, error: 'invalid-arguments', message: 'Nickname is required' };
        const nickname = p.nickname.trim();
        if (nickname.length > LIMITS.NICKNAME_MAX) {
            return { ok: false, error: 'invalid-arguments', message: 'Nickname must be at most 32 characters' };
        }
        const result = await httpRequest('PATCH', '/api/me', { body: { nickname } });
        if (!result.ok) return result;
        if (isObject(result.user)) state.user = result.user;
        emitStatus();
        return { ok: true, user: state.user, status: status() };
    };

    const uploadAvatar = async (payload) => {
        await ready;
        const dataUrl = typeof payload === 'string' ? payload : (isObject(payload) ? payload.dataUrl : null);
        if (!isDataUrlImage(dataUrl)) {
            return { ok: false, error: 'invalid-arguments', message: 'Avatar must be a PNG, JPEG or WebP data URL' };
        }
        if (dataUrlBytes(dataUrl) > LIMITS.AVATAR_MAX_BYTES) {
            return { ok: false, error: 'payload-too-large', message: 'Avatar is larger than 256 KB' };
        }
        const result = await httpRequest('POST', '/api/me/avatar', { body: { dataUrl } });
        if (!result.ok) return result;
        if (isObject(result.user)) state.user = result.user;
        emitStatus();
        return { ok: true, user: state.user, status: status() };
    };

    const clearAvatar = async () => {
        await ready;
        const result = await httpRequest('DELETE', '/api/me/avatar');
        if (!result.ok) return result;
        if (isObject(result.user)) state.user = result.user;
        emitStatus();
        return { ok: true, user: state.user, status: status() };
    };

    const changePassword = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const oldPassword = typeof p.oldPassword === 'string' ? p.oldPassword : '';
        const newPassword = typeof p.newPassword === 'string' ? p.newPassword : '';
        if (!oldPassword) return { ok: false, error: 'invalid-arguments', message: 'Current password is required' };
        if (!isValidPassword(newPassword)) {
            return { ok: false, error: 'weak-password', message: 'Password must be 8-128 characters' };
        }
        const result = await httpRequest('POST', '/api/me/password', { body: { oldPassword, newPassword } });
        if (!result.ok) return result;
        return { ok: true, status: status() };
    };

    const refreshFriends = async () => {
        const result = await httpRequest('GET', '/api/friends');
        if (!result.ok) return;
        state.friends = Array.isArray(result.friends) ? result.friends : [];
        state.friendRequests = normalizeFriendRequests(result.requests);
        emitEvent({ type: 'friend.updated', friends: state.friends, friendRequests: state.friendRequests });
        emitStatus();
    };

    const refreshBlocks = async () => {
        const result = await httpRequest('GET', '/api/blocks');
        if (!result.ok) return;
        // /api/blocks 返回完整 { id, username, nickname, avatar, createdAt }；若退化成 id 串，
        // 也并入已有元数据，别把 UI 正在显示的昵称/头像弄丢。
        state.blocks = normalizeBlocks(result.blocks, state.blocks);
        emitEvent({ type: 'blocks.updated', blocks: state.blocks.map((item) => ({ ...item })) });
        emitStatus();
    };

    const friendsRequest = async (payload) => {
        await ready;
        const username = (typeof payload === 'string' ? payload : (isObject(payload) ? payload.username : '')).trim();
        if (!username) return { ok: false, error: 'invalid-arguments' };
        if (!isValidUsername(username)) return { ok: false, error: 'invalid-username' };
        const result = await httpRequest('POST', '/api/friends/request', { body: { username } });
        if (!result.ok) return result;
        await refreshFriends();
        return { ok: true, friends: state.friends, friendRequests: state.friendRequests };
    };

    const friendsRespond = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const requesterId = typeof p.requesterId === 'string' ? p.requesterId : '';
        if (!requesterId) return { ok: false, error: 'invalid-arguments' };
        const result = await httpRequest('POST', '/api/friends/respond', {
            body: { requesterId, accept: p.accept === true },
        });
        if (!result.ok) return result;
        await refreshFriends();
        return { ok: true, friends: state.friends, friendRequests: state.friendRequests };
    };

    const friendsRemove = async (payload) => {
        await ready;
        const userId = typeof payload === 'string' ? payload : (isObject(payload) ? payload.userId : '');
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const result = await httpRequest('DELETE', `/api/friends/${encodeURIComponent(userId)}`);
        if (!result.ok) return result;
        await refreshFriends();
        return { ok: true, friends: state.friends, friendRequests: state.friendRequests };
    };

    const blocksAdd = async (payload) => {
        await ready;
        const userId = typeof payload === 'string' ? payload : (isObject(payload) ? payload.userId : '');
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const result = await httpRequest('POST', '/api/blocks', { body: { userId } });
        if (!result.ok) return result;
        if (!state.blocks.some((item) => item && item.id === userId)) {
            state.blocks = [...state.blocks, { id: userId }];
            emitEvent({ type: 'blocks.updated', blocks: state.blocks.map((item) => ({ ...item })) });
        }
        await refreshBlocks();
        return { ok: true, blocks: state.blocks.map((item) => ({ ...item })) };
    };

    const blocksRemove = async (payload) => {
        await ready;
        const userId = typeof payload === 'string' ? payload : (isObject(payload) ? payload.userId : '');
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const result = await httpRequest('DELETE', `/api/blocks/${encodeURIComponent(userId)}`);
        if (!result.ok) return result;
        state.blocks = state.blocks.filter((item) => item && item.id !== userId);
        emitEvent({ type: 'blocks.updated', blocks: state.blocks.map((item) => ({ ...item })) });
        await refreshBlocks();
        return { ok: true, blocks: state.blocks.map((item) => ({ ...item })) };
    };

    // ---------------------------------------------------------------- rooms

    const roomSnapshotMatch = (frame) => (
        frame.kind === 'room.snapshot'
            ? { ok: true, room: state.room?.room ?? frame.room ?? null }
            : null
    );

    const roomsPublic = async () => {
        await ready;
        const result = await httpRequest('GET', '/api/rooms/public');
        if (result && result.ok === true && Array.isArray(result.rooms)) {
            return { ...result, rooms: result.rooms.map(sanitizeRoom) };
        }
        return result;
    };

    const roomsHistory = async () => {
        await ready;
        const result = await httpRequest('GET', '/api/rooms/history');
        if (result.ok && Array.isArray(result.rooms)) {
            // 服务器理论上一律发短 URL 封面；防御性洗一遍，数据 URL 封面不进缓存/状态。
            state.roomsHistory = result.rooms.map(sanitizeRoom);
            emitStatus();
        }
        return result;
    };

    const roomsCreate = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const title = typeof p.title === 'string' ? p.title.trim() : '';
        if (!title || title.length > LIMITS.ROOM_TITLE_MAX) {
            return { ok: false, error: 'invalid-arguments', message: 'Room title must be 1-60 characters' };
        }
        const body = { title };
        if (typeof p.isPublic === 'boolean') body.isPublic = p.isPublic;
        if (typeof p.allowMemberPlayback === 'boolean') body.allowMemberPlayback = p.allowMemberPlayback;
        if (typeof p.allowMemberQueue === 'boolean') body.allowMemberQueue = p.allowMemberQueue;
        if (typeof p.friendsOnly === 'boolean') body.friendsOnly = p.friendsOnly;
        if (typeof p.requireApproval === 'boolean') body.requireApproval = p.requireApproval;
        if (p.maxMembers !== undefined) {
            const n = Number(p.maxMembers);
            if (!Number.isInteger(n) || n < LIMITS.MAX_MEMBERS_MIN || n > LIMITS.MAX_MEMBERS_MAX) {
                return { ok: false, error: 'invalid-max-members' };
            }
            body.maxMembers = n;
        }
        if (p.slowModeSec !== undefined) {
            const n = Number(p.slowModeSec);
            if (!Number.isInteger(n) || n < 0 || n > LIMITS.SLOW_MODE_MAX) return { ok: false, error: 'invalid-arguments' };
            body.slowModeSec = n;
        }
        if (p.password !== undefined && p.password !== null && p.password !== '') {
            if (typeof p.password !== 'string' || p.password.length < 4 || p.password.length > 64) {
                return { ok: false, error: 'invalid-arguments', message: 'Room password must be 4-64 characters' };
            }
            body.password = p.password;
        }
        if (p.announcement !== undefined) {
            if (typeof p.announcement !== 'string' || p.announcement.length > LIMITS.ROOM_ANNOUNCEMENT_MAX) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.announcement = p.announcement;
        }
        if (p.description !== undefined) {
            if (typeof p.description !== 'string' || p.description.length > LIMITS.ROOM_DESCRIPTION_MAX) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.description = p.description;
        }
        if (p.themeColor !== undefined) {
            if (typeof p.themeColor !== 'string' || (p.themeColor && !THEME_COLOR_PATTERN.test(p.themeColor))) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.themeColor = p.themeColor;
        }
        if (p.initialQueue !== undefined) {
            if (!Array.isArray(p.initialQueue) || p.initialQueue.length > LIMITS.QUEUE_MAX) {
                return { ok: false, error: 'invalid-arguments' };
            }
            const songs = [];
            for (const song of p.initialQueue) {
                if (validateSong(song)) return { ok: false, error: 'invalid-song' };
                songs.push(sanitizeSong(song));
            }
            body.initialQueue = songs;
        }
        const result = await wsCall('room.create', body, {
            match: roomSnapshotMatch,
            timeoutMs: WS_ACK_TIMEOUT_MS,
            requestId: extractRequestId(p),
        });
        if (!result.ok) return result;
        return { ok: true, room: state.room?.room ?? sanitizeRoom(result.room) ?? null, status: status() };
    };

    const roomsJoin = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const code = String(p.code ?? '').trim();
        if (!isValidRoomCode(code)) {
            return { ok: false, error: 'invalid-arguments', message: 'Room code must be 6 digits' };
        }
        const body = { code };
        if (typeof p.password === 'string' && p.password) body.password = p.password;
        if (typeof p.message === 'string' && p.message.trim()) body.message = p.message.trim().slice(0, 200);
        const result = await wsCall('room.join', body, {
            match: joinMatch,
            timeoutMs: WS_ACK_TIMEOUT_MS,
            requestId: extractRequestId(p),
        });
        if (!result.ok) return result;
        if (result.pending) {
            pendingJoinCode = code;
            return { ok: true, pending: true, requestId: result.requestId || '' };
        }
        pendingJoinCode = '';
        return { ok: true, pending: false, room: state.room?.room ?? result.room ?? null, status: status() };
    };

    const roomsLeave = async (payload) => {
        await ready;
        const prevRoomId = state.room?.room?.id || '';
        if (!state.room) return { ok: true, status: status() };
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        const callerId = extractRequestId(payload);
        const expose = hasRequestId(callerId);
        const requestId = expose ? callerId : newRequestId();
        if (sendWsFrame({ type: 'room.leave', requestId })) trackOutgoingRequest(requestId, 'async', expose);
        clearRoomState(prevRoomId, true);
        emitEvent({ type: 'room.closed', roomId: prevRoomId, reason: 'left' });
        emitStatus();
        return { ok: true, status: status() };
    };

    const roomsSettings = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member', message: 'You are not in a room' };
        const p = isObject(payload) ? payload : {};
        const has = (key) => Object.prototype.hasOwnProperty.call(p, key);
        const body = {};
        if (has('title')) {
            const title = typeof p.title === 'string' ? p.title.trim() : '';
            if (!title || title.length > LIMITS.ROOM_TITLE_MAX) return { ok: false, error: 'invalid-arguments' };
            body.title = title;
        }
        for (const key of ['isPublic', 'allowMemberPlayback', 'allowMemberQueue', 'friendsOnly', 'requireApproval']) {
            if (has(key)) {
                if (typeof p[key] !== 'boolean') return { ok: false, error: 'invalid-arguments' };
                body[key] = p[key];
            }
        }
        if (has('maxMembers')) {
            const n = Number(p.maxMembers);
            if (!Number.isInteger(n) || n < LIMITS.MAX_MEMBERS_MIN || n > LIMITS.MAX_MEMBERS_MAX) {
                return { ok: false, error: 'invalid-max-members' };
            }
            body.maxMembers = n;
        }
        if (has('slowModeSec')) {
            const n = Number(p.slowModeSec);
            if (!Number.isInteger(n) || n < 0 || n > LIMITS.SLOW_MODE_MAX) return { ok: false, error: 'invalid-arguments' };
            body.slowModeSec = n;
        }
        if (has('password')) {
            if (p.password === null || p.password === '') {
                body.password = '';
            } else if (typeof p.password === 'string' && p.password.length >= 4 && p.password.length <= 64) {
                body.password = p.password;
            } else {
                return { ok: false, error: 'invalid-arguments', message: 'Room password must be 4-64 characters' };
            }
        }
        if (has('announcement')) {
            if (typeof p.announcement !== 'string' || p.announcement.length > LIMITS.ROOM_ANNOUNCEMENT_MAX) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.announcement = p.announcement;
        }
        if (has('description')) {
            if (typeof p.description !== 'string' || p.description.length > LIMITS.ROOM_DESCRIPTION_MAX) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.description = p.description;
        }
        if (has('themeColor')) {
            if (typeof p.themeColor !== 'string' || (p.themeColor && !THEME_COLOR_PATTERN.test(p.themeColor))) {
                return { ok: false, error: 'invalid-arguments' };
            }
            body.themeColor = p.themeColor;
        }
        if (has('cover')) {
            if (p.cover === null) {
                body.cover = null;
            } else if (typeof p.cover === 'string' && URL_PATTERN.test(p.cover)) {
                body.cover = p.cover;
            } else if (isDataUrlImage(p.cover)) {
                if (dataUrlBytes(p.cover) > LIMITS.AVATAR_MAX_BYTES) return { ok: false, error: 'payload-too-large' };
                body.cover = p.cover;
            } else {
                return { ok: false, error: 'invalid-arguments' };
            }
        }
        if (!Object.keys(body).length) return { ok: false, error: 'invalid-arguments', message: 'No room settings to update' };
        const roomId = state.room.room.id;
        const result = await wsCall('room.settings', body, {
            match: (frame) => (
                frame.kind === 'room.updated' && (!frame.room?.id || frame.room.id === roomId)
                    ? { ok: true, room: sanitizeRoom(frame.room) }
                    : null
            ),
            requestId: extractRequestId(p),
        });
        if (!result.ok) return result;
        return { ok: true, room: state.room?.room ?? sanitizeRoom(result.room) ?? null, status: status() };
    };

    const roomsTransferHost = async (payload) => {
        await ready;
        const userId = typeof payload === 'string' ? payload : (isObject(payload) ? payload.userId : '');
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const roomId = state.room.room.id;
        const result = await wsCall('room.transferHost', { userId }, {
            match: (frame) => (
                frame.kind === 'room.updated' && (!frame.room?.id || frame.room.id === roomId) ? { ok: true } : null
            ),
            requestId: extractRequestId(payload),
        });
        return result.ok ? { ok: true, status: status() } : result;
    };

    const roomsKick = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const userId = typeof p.userId === 'string' ? p.userId : '';
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const body = { userId };
        if (p.ban === true) body.ban = true;
        const result = await wsCall('room.kick', body, {
            match: (frame) => (frame.kind === 'room.members' || frame.kind === 'room.updated' ? { ok: true } : null),
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const roomsMute = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const userId = typeof p.userId === 'string' ? p.userId : '';
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const result = await wsCall('room.mute', { userId, muted: p.muted === true }, {
            match: (frame) => (frame.kind === 'room.members' || frame.kind === 'room.updated' ? { ok: true } : null),
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const roomsPermissions = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const userId = typeof p.userId === 'string' ? p.userId : '';
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        const body = { userId };
        if (typeof p.playback === 'boolean') body.playback = p.playback;
        if (typeof p.queue === 'boolean') body.queue = p.queue;
        if (body.playback === undefined && body.queue === undefined) {
            return { ok: false, error: 'invalid-arguments', message: 'No permissions to update' };
        }
        const result = await wsCall('room.permissions', body, {
            match: (frame) => (frame.kind === 'room.members' || frame.kind === 'room.updated' ? { ok: true } : null),
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const roomsInvite = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const userId = typeof payload === 'string' ? payload : p.userId;
        if (!userId) return { ok: false, error: 'invalid-arguments' };
        return sendWsCommand('room.invite', { userId }, extractRequestId(p));
    };

    const roomsRespondJoin = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const requestId = p.requestId === undefined || p.requestId === null ? '' : String(p.requestId);
        if (!requestId) return { ok: false, error: 'invalid-arguments' };
        // join.respond 的 requestId 是入房申请 id，不是关联用的客户端 id，不能再覆盖。
        const result = sendWsRaw({ type: 'join.respond', requestId, accept: p.accept === true }, { track: true });
        if (!result.ok) return result;
        if (state.room && Array.isArray(state.room.joinRequests)) {
            state.room.joinRequests = state.room.joinRequests.filter((item) => !item || String(item.id) !== requestId);
            emitStatus();
        }
        return { ok: true };
    };

    const roomsUploadCover = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const dataUrl = typeof payload === 'string' ? payload : p.dataUrl;
        const roomId = (typeof p.roomId === 'string' && p.roomId) ? p.roomId : (state.room?.room?.id || '');
        if (!roomId) return { ok: false, error: 'not-member', message: 'Not in a room' };
        if (!isDataUrlImage(dataUrl)) {
            return { ok: false, error: 'invalid-arguments', message: 'Cover must be a PNG, JPEG or WebP data URL' };
        }
        if (dataUrlBytes(dataUrl) > LIMITS.AVATAR_MAX_BYTES) {
            return { ok: false, error: 'payload-too-large', message: 'Cover is larger than 256 KB' };
        }
        const result = await httpRequest('POST', `/api/rooms/${encodeURIComponent(roomId)}/cover`, { body: { dataUrl } });
        if (!result.ok) return result;
        const cover = sanitizeCover(result.cover);
        if (state.room?.room?.id === roomId && result.cover !== undefined) {
            state.room.room = { ...state.room.room, cover };
            emitEvent({ type: 'room.updated', room: state.room.room });
            emitRemoteRoom();
            emitStatus();
        }
        return { ok: true, cover, status: status() };
    };

    // ---------------------------------------------------------------- queue / favorites

    const roomQueueMatch = (frame) => (frame.kind === 'room.queue' ? { ok: true, queue: state.room?.queue ?? frame.queue ?? [] } : null);
    const roomFavoritesMatch = (frame) => (frame.kind === 'room.favorites' ? { ok: true, favorites: state.room?.favorites ?? frame.favorites ?? [] } : null);

    const queueAdd = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const song = isObject(p.song) ? p.song : (p.source && p.id ? p : null);
        if (validateSong(song)) return { ok: false, error: 'invalid-song' };
        const body = { song: sanitizeSong(song) };
        if (p.position !== undefined) {
            if (p.position !== 'end' && p.position !== 'next') return { ok: false, error: 'invalid-arguments' };
            body.position = p.position;
        }
        const result = await wsCall('queue.add', body, {
            match: roomQueueMatch,
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const queueRemove = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const itemId = typeof payload === 'string' ? payload : p.itemId;
        if (!itemId) return { ok: false, error: 'invalid-arguments' };
        const result = await wsCall('queue.remove', { itemId }, {
            match: roomQueueMatch,
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const queueMove = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const itemId = typeof p.itemId === 'string' ? p.itemId : '';
        const toIndex = Number(p.toIndex);
        if (!itemId || !Number.isInteger(toIndex) || toIndex < 0) return { ok: false, error: 'invalid-arguments' };
        const result = await wsCall('queue.move', { itemId, toIndex }, {
            match: roomQueueMatch,
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const queuePlay = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const itemId = typeof payload === 'string' ? payload : p.itemId;
        if (!itemId) return { ok: false, error: 'invalid-arguments' };
        return sendWsCommand('queue.play', { itemId }, extractRequestId(p));
    };

    const queueReplace = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        if (!Array.isArray(p.songs) || p.songs.length > LIMITS.QUEUE_MAX) return { ok: false, error: 'invalid-arguments' };
        const songs = [];
        for (const song of p.songs) {
            if (validateSong(song)) return { ok: false, error: 'invalid-song' };
            songs.push(sanitizeSong(song));
        }
        const result = await wsCall('queue.replace', { songs }, {
            match: roomQueueMatch,
            timeoutMs: WS_ACK_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const queueApplyPlaylist = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const playlistId = typeof payload === 'string' ? payload : p.playlistId;
        if (!playlistId) return { ok: false, error: 'invalid-arguments' };
        const result = await wsCall('queue.applyPlaylist', { playlistId }, {
            match: roomQueueMatch,
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true } : result;
    };

    const favoritesToggle = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const song = isObject(p.song) ? p.song : (p.source && p.id ? p : null);
        if (validateSong(song)) return { ok: false, error: 'invalid-song' };
        const result = await wsCall('room.favorite.toggle', { song: sanitizeSong(song) }, {
            match: roomFavoritesMatch,
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true, favorites: state.room?.favorites ?? result.favorites ?? [] } : result;
    };

    const lyricsGet = async (payload) => {
        await ready;
        const key = typeof payload === 'string'
            ? payload.trim()
            : (isObject(payload) && typeof payload.songKey === 'string' ? payload.songKey.trim() : '');
        if (!key) return { ok: false, error: 'invalid-arguments' };
        return requestLyrics(key, { auto: false, requestId: extractRequestId(payload) });
    };

    // ---------------------------------------------------------------- chat / dm

    const chatSend = async (payload) => {
        await ready;
        if (!state.room?.room) return { ok: false, error: 'not-member' };
        const p = isObject(payload) ? payload : {};
        const raw = typeof payload === 'string' ? payload : p.text;
        const text = typeof raw === 'string' ? raw.trim() : '';
        if (!text || text.length > LIMITS.CHAT_MAX) return { ok: false, error: 'invalid-arguments' };
        const me = state.user?.id || '';
        const result = await wsCall('chat.send', { text }, {
            match: (frame) => (
                frame.kind === 'chat.message' && frame.message && frame.message.userId === me
                    ? { ok: true, message: frame.message }
                    : null
            ),
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true, ...(result.message ? { message: result.message } : {}) } : result;
    };

    const dmSend = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const toUserId = typeof p.toUserId === 'string' ? p.toUserId : '';
        const text = typeof p.text === 'string' ? p.text.trim() : '';
        if (!toUserId || !text || text.length > LIMITS.DM_MAX) return { ok: false, error: 'invalid-arguments' };
        const me = state.user?.id || '';
        const result = await wsCall('dm.send', { toUserId, text }, {
            match: (frame) => (
                frame.kind === 'dm.message' && frame.message
                && frame.message.senderId === me && frame.message.recipientId === toUserId
                    ? { ok: true, message: frame.message }
                    : null
            ),
            timeoutMs: WS_CMD_TIMEOUT_MS,
            fallbackOk: true,
            requestId: extractRequestId(p),
        });
        return result.ok ? { ok: true, ...(result.message ? { message: result.message } : {}) } : result;
    };

    const dmHistory = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const withUserId = typeof p.withUserId === 'string' ? p.withUserId : '';
        if (!withUserId) return { ok: false, error: 'invalid-arguments' };
        let limit = Number(p.limit);
        if (!Number.isFinite(limit)) limit = LIMITS.DM_HISTORY_LIMIT;
        limit = Math.max(1, Math.min(LIMITS.DM_HISTORY_LIMIT, Math.trunc(limit)));
        const result = await wsCall('dm.history', { withUserId, limit }, {
            match: (frame) => (
                frame.kind === 'dm.history' && frame.withUserId === withUserId
                    ? { ok: true, withUserId, messages: Array.isArray(frame.messages) ? frame.messages : [] }
                    : null
            ),
            timeoutMs: WS_ACK_TIMEOUT_MS,
            requestId: extractRequestId(p),
        });
        return result;
    };

    const dmRead = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const fromUserId = typeof payload === 'string' ? payload : p.fromUserId;
        if (!fromUserId) return { ok: false, error: 'invalid-arguments' };
        const result = sendWsCommand('dm.read', { fromUserId }, extractRequestId(p));
        if (!result.ok) return result;
        const unread = Number(state.unreadByUser[fromUserId]) || 0;
        if (unread > 0) {
            delete state.unreadByUser[fromUserId];
            state.unread.dm = Math.max(0, (Number(state.unread.dm) || 0) - unread);
            emitEvent({ type: 'dm.unread', unread: { ...state.unreadByUser }, total: state.unread.dm });
            emitStatus();
        }
        return { ok: true };
    };

    // ---------------------------------------------------------------- playlists / history

    const validatePlaylistSongs = (songs) => {
        if (!Array.isArray(songs) || songs.length > LIMITS.PLAYLIST_SONGS_MAX) return null;
        const out = [];
        for (const song of songs) {
            if (validateSong(song)) return null;
            out.push(sanitizeSong(song));
        }
        return out;
    };

    const playlistsList = async () => {
        await ready;
        return httpRequest('GET', '/api/playlists');
    };

    const playlistsCreate = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const name = typeof p.name === 'string' ? p.name.trim() : '';
        if (!name || name.length > LIMITS.PLAYLIST_NAME_MAX) return { ok: false, error: 'invalid-arguments' };
        const songs = validatePlaylistSongs(p.songs ?? []);
        if (!songs) return { ok: false, error: 'invalid-arguments' };
        const body = { name, songs };
        if (typeof p.sourceRoomId === 'string' && p.sourceRoomId) body.sourceRoomId = p.sourceRoomId;
        return httpRequest('POST', '/api/playlists', { body });
    };

    const playlistsUpdate = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const id = typeof p.id === 'string' ? p.id : (typeof payload === 'string' ? payload : '');
        if (!id) return { ok: false, error: 'invalid-arguments' };
        const body = {};
        if (Object.prototype.hasOwnProperty.call(p, 'name')) {
            const name = typeof p.name === 'string' ? p.name.trim() : '';
            if (!name || name.length > LIMITS.PLAYLIST_NAME_MAX) return { ok: false, error: 'invalid-arguments' };
            body.name = name;
        }
        if (Object.prototype.hasOwnProperty.call(p, 'songs')) {
            const songs = validatePlaylistSongs(p.songs);
            if (!songs) return { ok: false, error: 'invalid-arguments' };
            body.songs = songs;
        }
        if (!Object.keys(body).length) return { ok: false, error: 'invalid-arguments' };
        return httpRequest('PATCH', `/api/playlists/${encodeURIComponent(id)}`, { body });
    };

    const playlistsDelete = async (payload) => {
        await ready;
        const id = typeof payload === 'string' ? payload : (isObject(payload) ? payload.id : '');
        if (!id) return { ok: false, error: 'invalid-arguments' };
        return httpRequest('DELETE', `/api/playlists/${encodeURIComponent(id)}`);
    };

    const history = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        let limit = Number(p.limit);
        if (!Number.isFinite(limit)) limit = 50;
        limit = Math.max(1, Math.min(200, Math.trunc(limit)));
        return httpRequest('GET', `/api/history?limit=${limit}`);
    };

    // ---------------------------------------------------------------- agreement / consent

    /** 单份政策文档：要求 { zh, en } 都是字符串，其余形状一律视为缺失。 */
    const normalizePolicyDoc = (value) => (
        isObject(value) && typeof value.zh === 'string' && typeof value.en === 'string'
            ? { zh: value.zh, en: value.en }
            : null
    );

    /** updatedAt 条目：毫秒数字或字符串原样保留，其余为空。 */
    const normalizeUpdatedAtEntry = (value) => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string') return value;
        return '';
    };

    /**
     * 服务器的 /api/agreement 应答 → 三份文档 + 各自 updatedAt；缺任何一份文档
     * （旧服务器只发 agreement 别名时用它补 userAgreement）返回 null，整体走内置兜底。
     */
    const normalizePolicies = (result) => {
        const legacyAgreement = normalizePolicyDoc(result?.agreement);
        const userAgreement = normalizePolicyDoc(result?.userAgreement) || legacyAgreement;
        const privacyPolicy = normalizePolicyDoc(result?.privacyPolicy);
        const disclaimer = normalizePolicyDoc(result?.disclaimer);
        if (!userAgreement || !privacyPolicy || !disclaimer) return null;
        const raw = isObject(result?.updatedAt) ? result.updatedAt : {};
        return {
            userAgreement,
            privacyPolicy,
            disclaimer,
            updatedAt: {
                userAgreement: normalizeUpdatedAtEntry(raw.userAgreement),
                privacyPolicy: normalizeUpdatedAtEntry(raw.privacyPolicy),
                disclaimer: normalizeUpdatedAtEntry(raw.disclaimer),
            },
            source: 'server',
        };
    };

    /** 内置兜底快照：每次返回 fresh 副本，调用方改不动冻结的默认文案。 */
    const defaultPolicies = () => ({
        userAgreement: { ...DEFAULT_USER_AGREEMENT },
        privacyPolicy: { ...DEFAULT_PRIVACY_POLICY },
        disclaimer: { ...DEFAULT_DISCLAIMER },
        updatedAt: { userAgreement: '', privacyPolicy: '', disclaimer: '' },
        source: 'default',
    });

    /**
     * 三份政策文档：公开接口（不带 token）。每次 UI 询问都抓一次并把结果（含 source）
     * 写进内存缓存 state.policies；失败（离线 / 地址配错 / 应答缺文档）整体回兜底文案，
     * 由 source 区分来源。缓存只在这里写，不进 status() 快照、不落盘。
     */
    const fetchPolicies = async () => {
        const result = await httpRequest('GET', '/api/agreement', { auth: false });
        const normalized = result.ok ? normalizePolicies(result) : null;
        const policies = normalized || defaultPolicies();
        state.policies = policies;
        return policies;
    };

    /** together.agreement RPC：在快照上补 agreement 别名，旧调用方仍按单文档 { agreement:{zh,en} } 读。 */
    const agreement = async () => {
        await ready;
        const policies = await fetchPolicies();
        return { ok: true, ...policies, agreement: policies.userAgreement };
    };

    // ---------------------------------------------------------------- consent record

    /** 存储里的同意记录形状校验：不是对象、缺 serverUrl 或 agreedAt 非数字都按没有记录处理。 */
    const normalizeStoredConsent = (value) => {
        if (!isObject(value) || typeof value.serverUrl !== 'string' || !value.serverUrl) return null;
        if (!Number.isFinite(Number(value.agreedAt))) return null;
        return value;
    };

    /** 当前服务器的同意记录：记录按 serverUrl 归属，换了服务器就是未同意。 */
    const loadConsent = async () => {
        const stored = normalizeStoredConsent(await storageGet(KEYS.consent));
        return stored && stored.serverUrl === state.serverUrl ? stored : null;
    };

    /** together.consent.get：顺带抓一次政策（服务器优先，失败走兜底），UI 拿它跟记录里的 updatedAt 比对。 */
    const consentGet = async () => {
        await ready;
        const [consent, server] = await Promise.all([loadConsent(), fetchPolicies()]);
        return { ok: true, consent, server };
    };

    /** updatedAt 三件套的合法值：字符串或有限数字，原样入库；政策正文绝不进记录。 */
    const isTimestampValue = (value) => (
        typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
    );

    /**
     * together.consent.accept：校验三个 updatedAt 后写 together.consent.v1。
     * 一台机器只留一条记录（最后一次接受的服务器）；换了服务器再 accept 会整体覆盖。
     */
    const consentAccept = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        for (const field of ['userAgreementUpdatedAt', 'privacyPolicyUpdatedAt', 'disclaimerUpdatedAt']) {
            if (!isTimestampValue(p[field])) {
                return { ok: false, error: 'invalid-arguments', message: `${field} must be a string or a finite number` };
            }
        }
        const consent = {
            serverUrl: state.serverUrl,
            userAgreementUpdatedAt: p.userAgreementUpdatedAt,
            privacyPolicyUpdatedAt: p.privacyPolicyUpdatedAt,
            disclaimerUpdatedAt: p.disclaimerUpdatedAt,
            agreedAt: Date.now(),
        };
        await storageSet(KEYS.consent, consent);
        return { ok: true, consent };
    };

    /** together.consent.revoke：删掉同意记录（无论它属于哪台服务器）。 */
    const consentRevoke = async () => {
        await ready;
        await storageDelete(KEYS.consent);
        return { ok: true };
    };

    // ---------------------------------------------------------------- settings

    const settingsAutoRejoin = async (payload) => {
        await ready;
        const enabled = typeof payload === 'boolean' ? payload : (isObject(payload) ? payload.enabled : undefined);
        if (typeof enabled !== 'boolean') return { ok: false, error: 'invalid-arguments' };
        state.settings.autoRejoin = enabled;
        await storageSet(KEYS.autoRejoin, enabled);
        emitStatus();
        if (enabled && state.token && !state.room && state.lastRoom && ws?.isOpen()) void autoRejoin();
        return { ok: true, settings: { ...state.settings }, status: status() };
    };

    const settingsOffset = async (payload) => {
        await ready;
        const raw = typeof payload === 'number' ? payload : (isObject(payload) ? payload.seconds ?? payload.offsetSeconds : undefined);
        const seconds = Number(raw);
        if (!Number.isFinite(seconds)) return { ok: false, error: 'invalid-arguments' };
        const value = clampOffset(seconds);
        state.settings.offsetSeconds = value;
        await storageSet(KEYS.offset, value);
        emitStatus();
        return { ok: true, settings: { ...state.settings }, status: status() };
    };

    const settingsSound = async (payload) => {
        await ready;
        const enabled = typeof payload === 'boolean' ? payload : (isObject(payload) ? payload.enabled : undefined);
        if (typeof enabled !== 'boolean') return { ok: false, error: 'invalid-arguments' };
        state.settings.soundEnabled = enabled;
        await storageSet(KEYS.sound, enabled);
        emitStatus();
        return { ok: true, settings: { ...state.settings }, status: status() };
    };

    // ---------------------------------------------------------------- playback / lyrics / bridge

    const playbackAnchor = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        let song = null;
        if (p.song !== null && p.song !== undefined) {
            if (validateSong(p.song)) return { ok: false, error: 'invalid-song' };
            song = sanitizeSong(p.song);
        }
        if (!PLAYBACK_STATES.includes(p.state)) return { ok: false, error: 'invalid-arguments' };
        const position = p.position === undefined || p.position === null ? 0 : Number(p.position);
        if (!Number.isFinite(position) || position < 0) return { ok: false, error: 'invalid-arguments' };
        let duration = Number(p.duration);
        if (!Number.isFinite(duration) || duration < 0) duration = 0;
        const loopMode = normalizeLoopMode(p.loopMode);
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        const callerId = extractRequestId(p);
        const expose = hasRequestId(callerId);
        const requestId = expose ? callerId : newRequestId();
        const sent = sendWsFrame({
            type: 'playback.anchor',
            song,
            state: p.state,
            position,
            duration,
            loopMode,
            requestId,
        });
        if (sent) trackOutgoingRequest(requestId, 'async', expose);
        return sent ? { ok: true } : { ok: false, error: 'disconnected', message: 'Not connected to server' };
    };

    /**
     * 播放控制命令：主人在房间内直接在本地播放器执行（发 command 事件给渲染桥），
     * 其他成员把 playback.command 发给 Canopy 服务器，由服务器校验权限后转发给房主。
     */
    const playbackCommand = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const action = typeof p.action === 'string' ? p.action : '';
        if (!action) return { ok: false, error: 'invalid-arguments', message: 'Playback action is required' };
        const command = { action };
        for (const key of ['position', 'mode', 'itemId', 'song']) {
            if (p[key] !== undefined) command[key] = p[key];
        }
        const callerId = extractRequestId(p);
        const expose = hasRequestId(callerId);
        const requestId = expose ? callerId : newRequestId();
        const isHost = Boolean(state.room?.room && state.user && state.room.room.hostId === state.user.id);
        if (isHost) {
            trackOutgoingRequest(requestId, 'command', expose);
            emitEvent({ type: 'command', requestId, command });
            return { ok: true };
        }
        if (!ws || !ws.isOpen()) {
            return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        }
        const sent = sendWsFrame({ type: 'playback.command', ...command, requestId });
        if (sent) trackOutgoingRequest(requestId, 'async', expose);
        return sent ? { ok: true } : { ok: false, error: 'disconnected', message: 'Not connected to server' };
    };

    const lyricsPush = async (payload) => {
        await ready;
        const p = isObject(payload) ? payload : {};
        const key = typeof p.songKey === 'string' ? p.songKey.trim() : '';
        if (!key) return { ok: false, error: 'invalid-arguments' };
        const chunkIndex = Number(p.chunkIndex);
        const chunkCount = Number(p.chunkCount);
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0) return { ok: false, error: 'invalid-arguments' };
        if (!Number.isInteger(chunkCount) || chunkCount < 1 || chunkCount > LIMITS.LYRICS_MAX_CHUNKS) {
            return { ok: false, error: 'invalid-arguments' };
        }
        if (chunkIndex >= chunkCount) return { ok: false, error: 'invalid-arguments' };
        if (!Array.isArray(p.lines)) return { ok: false, error: 'invalid-arguments' };
        if (p.lines.length > LIMITS.LYRICS_MAX_LINES) return { ok: false, error: 'payload-too-large' };
        const bytes = jsonBytes(p.lines);
        if (bytes > LIMITS.LYRICS_CHUNK_BYTES) {
            return { ok: false, error: 'payload-too-large', message: 'Lyrics chunk exceeds 48 KB' };
        }
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected', message: 'Not connected to server' };
        const callerId = extractRequestId(p);
        const expose = hasRequestId(callerId);
        const requestId = expose ? callerId : newRequestId();
        const sent = sendWsFrame({
            type: 'lyrics.push',
            songKey: key,
            chunkIndex,
            chunkCount,
            lines: p.lines,
            requestId,
        });
        if (sent) trackOutgoingRequest(requestId, 'async', expose);
        return sent ? { ok: true } : { ok: false, error: 'disconnected', message: 'Not connected to server' };
    };

    const execResult = async (payload) => {
        const p = isObject(payload) ? payload : {};
        const rawRequestId = p.requestId;
        const requestId = rawRequestId === undefined || rawRequestId === null ? '' : String(rawRequestId);
        const ok = p.ok === true;
        const error = typeof p.error === 'string' ? p.error : '';
        lastExecResult = { requestId, ok, error, at: Date.now() };
        const meta = hasRequestId(rawRequestId) ? outgoingRequests.get(rawRequestId) : null;
        const alreadyHandled = Boolean(meta && meta.errorHandled);
        if (meta) meta.errorHandled = true;
        if (!ok && requestId) {
            log?.warn?.(`[together] host command ${requestId} failed: ${error || 'unknown'}`);
            if (meta && meta.expose === true && !alreadyHandled) {
                emitRemote('together.error', {
                    error: error || 'command-failed',
                    ...(hasRequestId(rawRequestId) ? { requestId: rawRequestId } : {}),
                });
            }
        }
        return { ok: true };
    };

    const ping = () => {
        if (!ws || !ws.isOpen()) return { ok: false, error: 'disconnected' };
        const t = Date.now();
        return sendWsFrame({ type: 'ping', t }) ? { ok: true } : { ok: false, error: 'disconnected' };
    };

    // ---------------------------------------------------------------- setServer

    /** 切换地址前先暂停旧会话：取消在途请求、停掉重连并断开 WS、清掉内存里的旧 token / 缓存。 */
    const pauseSessionForSwitch = () => {
        transportEpoch += 1;
        wantConnection = false;
        abortActiveHttp();
        failAllWaiters('server-changed', 'Server changed');
        failAllLyrics('server-changed', 'Server changed');
        disconnectWs();
        clearSessionCaches();
        state.connection.state = 'disconnected';
        state.lastError = '';
    };

    const setServer = async (payload) => {
        await ready;
        const raw = typeof payload === 'string' ? payload : (isObject(payload) ? payload.url : '');
        const parsed = parseServerUrl(raw);
        if (!parsed) {
            return { ok: false, error: 'invalid-arguments', message: 'Server URL must be a host name or an https:// / wss:// address' };
        }
        // 非回环地址只收 HTTPS / WSS：明文地址在进入状态之前就拒绝，不改状态、不落盘、不发请求。
        if (!parsed.secure && !parsed.loopback) return insecureServerUrlError();
        const normalized = parsed.url;
        const changed = normalized !== state.serverUrl;
        if (!changed) {
            if (state.token && !sessionBoundToServer()) {
                dropUnboundSession();
            } else {
                state.lastError = '';
            }
            await storageSet(KEYS.server, normalized);
            if (state.token && wantConnection && sessionBoundToServer()
                && (!ws || (!ws.isOpen() && ws.getState() !== 'connecting'))) connectWs();
            emitStatus();
            return { ok: true, status: status() };
        }
        const hadSession = Boolean(state.token || state.user || state.room);
        // 先暂停旧会话的请求与重连，再写入新地址；旧会话记录带了原服务器地址，
        // 即使后面的删除失败或中途退出，重启时也会因地址不匹配而被拒绝。
        pauseSessionForSwitch();
        state.serverUrl = normalized;
        serverUpgrade = null;
        await storageSet(KEYS.server, normalized);
        await Promise.all([storageDelete(KEYS.session), storageDelete(KEYS.lastRoom)]);
        emitRoomView();
        emitRemoteRoom();
        if (hadSession) announceSession(false, { reason: 'server-changed' }, true);
        emitStatus();
        return { ok: true, status: status() };
    };

    // ---------------------------------------------------------------- restore / bootstrap

    /**
     * 旧版本把不带协议的地址补成 http:// 原样保存，恢复时在这里升级成 HTTPS：主机、端口、路径都保留
     * （写了 :80 的地址在解析时就已经省略端口，升级后自然走 HTTPS 的默认端口），会话 token 保留 ——
     * 它从这一刻起只走加密连接。同意记录按 serverUrl 归属，跟着改到新地址，一次安全迁移不该逼用户
     * 重新同意三份文件；文档版本仍由门禁照常比对。
     */
    const upgradeLegacyServer = async (legacy, storedConsent) => {
        const target = new URL(legacy.url);
        target.protocol = 'https:';
        const upgraded = `${target.protocol}//${target.host}${target.pathname.replace(/\/+$/, '')}`;
        state.serverUrl = upgraded;
        serverUpgrade = { from: legacy.url, to: upgraded };
        const writes = [storageSet(KEYS.server, upgraded)];
        if (normalizeStoredConsent(storedConsent)?.serverUrl === legacy.url) {
            writes.push(storageSet(KEYS.consent, { ...storedConsent, serverUrl: upgraded }));
        }
        await Promise.all(writes);
        log?.warn?.('[together] saved server address upgraded to HTTPS', serverUpgrade);
    };

    const restore = async () => {
        const [storedServer, storedSession, storedLastRoom, storedAutoRejoin, storedOffset, storedSound, storedConsent] = await Promise.all([
            storageGet(KEYS.server),
            storageGet(KEYS.session),
            storageGet(KEYS.lastRoom),
            storageGet(KEYS.autoRejoin),
            storageGet(KEYS.offset),
            storageGet(KEYS.sound),
            storageGet(KEYS.consent),
        ]);
        if (disposed) return;
        if (typeof storedServer === 'string' && storedServer.trim()) {
            const normalized = normalizeServerUrl(storedServer);
            if (normalized) {
                state.serverUrl = normalized;
            } else {
                // 已保存的旧地址也要过闸：能解析但不是 HTTPS、也不是回环主机的明文地址，升级后再用。
                const legacy = parseServerUrl(storedServer);
                if (legacy) {
                    await upgradeLegacyServer(legacy, storedConsent);
                    if (disposed) return;
                }
            }
        }
        const storedRecord = parseStoredSessionRecord(storedSession);
        const hasStoredSession = storedSession !== null && storedSession !== undefined && storedSession !== '';
        let sessionRejected = false;
        if (storedRecord && storedRecord.serverUrl === state.serverUrl) {
            state.token = storedRecord.token;
            state.sessionServerUrl = storedRecord.serverUrl;
        } else if (hasStoredSession) {
            // 旧版裸 token 或绑定到别的服务器的会话都无法确认来源，不能拿来向当前服务器认证。
            sessionRejected = true;
            requiresRelogin = true;
            state.lastError = 'server-changed';
            log?.warn?.('[together] discarding saved session for an unknown or mismatched server');
        }
        if (sessionRejected) {
            await Promise.all([storageDelete(KEYS.session), storageDelete(KEYS.lastRoom)]);
            if (disposed) return;
        }
        if (!sessionRejected && isObject(storedLastRoom) && typeof storedLastRoom.code === 'string' && isValidRoomCode(storedLastRoom.code)) {
            state.lastRoom = {
                roomId: String(storedLastRoom.roomId || ''),
                code: storedLastRoom.code,
                title: String(storedLastRoom.title || ''),
            };
        }
        if (typeof storedAutoRejoin === 'boolean') state.settings.autoRejoin = storedAutoRejoin;
        if (typeof storedSound === 'boolean') state.settings.soundEnabled = storedSound;
        const offset = Number(storedOffset);
        if (Number.isFinite(offset)) state.settings.offsetSeconds = clampOffset(offset);
        if (state.token && sessionBoundToServer()) wantConnection = true;
    };

    const bootstrapSession = async () => {
        if (disposed || !state.token || !sessionBoundToServer()) return;
        try {
            const result = await httpRequest('GET', '/api/me', { auth: true });
            if (disposed || !state.token || !sessionBoundToServer()) return;
            if (result.ok && isObject(result.user)) {
                state.user = result.user;
                state.lastError = '';
                announceSession(true);
                emitStatus();
            }
        } catch (error) {
            log?.warn?.('[together] could not verify the saved session', error);
        }
        if (disposed || !state.token || !wantConnection || !sessionBoundToServer()) return;
        connectWs();
    };

    ready = restore().catch((error) => {
        log?.warn?.('[together] could not restore local session state', error);
    });
    void ready.then(() => {
        if (disposed) return;
        if (state.token) void bootstrapSession();
    });

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        transportEpoch += 1;
        abortActiveHttp();
        wantConnection = false;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        clearPing();
        failAllWaiters('disposed', 'Client disposed');
        failAllLyrics('disposed', 'Client disposed');
        const current = ws;
        ws = null;
        if (current) {
            try { current.close(1000, ''); } catch { /* 已断开 */ }
        }
        state.connection.state = 'disconnected';
    };

    return {
        ready,
        status,
        getRemoteSnapshot,
        setServer,
        register,
        login,
        logout,
        updateProfile,
        uploadAvatar,
        clearAvatar,
        changePassword,
        friendsRequest,
        friendsRespond,
        friendsRemove,
        blocksAdd,
        blocksRemove,
        roomsPublic,
        roomsHistory,
        roomsCreate,
        roomsJoin,
        roomsLeave,
        roomsSettings,
        roomsTransferHost,
        roomsKick,
        roomsMute,
        roomsPermissions,
        roomsInvite,
        roomsRespondJoin,
        roomsUploadCover,
        queueAdd,
        queueRemove,
        queueMove,
        queuePlay,
        queueReplace,
        queueApplyPlaylist,
        favoritesToggle,
        lyricsGet,
        chatSend,
        dmSend,
        dmHistory,
        dmRead,
        playlistsList,
        playlistsCreate,
        playlistsUpdate,
        playlistsDelete,
        history,
        agreement,
        consentGet,
        consentAccept,
        consentRevoke,
        settingsAutoRejoin,
        settingsOffset,
        settingsSound,
        playbackAnchor,
        playbackCommand,
        lyricsPush,
        execResult,
        ping,
        dispose,
    };
}

module.exports = {
    createTogetherClient,
    normalizeServerUrl,
    parseServerUrl,
    toWsUrl,
    isLoopbackHost,
    isTransportAllowed,
    resolveRedirect,
};

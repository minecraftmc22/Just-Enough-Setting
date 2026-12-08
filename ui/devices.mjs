// mods/Just-Enough-Setting/ui/devices.mjs
// 「已配对设备」列表：面板整页与设置面板共用一份。
//
// 这里最要紧的一条：**轮询不能重建行**。
// 列表每 1.5 秒刷一次，如果每次都 replaceChildren，那么「移除 → 确认移除」的两步按钮
// 会在你抬手之前就被换成新节点 —— 第二下点在新按钮上，又变回第一步，永远删不掉。
// 所以行元素按 tokenHash 复用，只改文本与颜色；确认按钮的 armed 状态才能活到你点第二次。

const VERSION = new URL(import.meta.url).search;

const {
  TOKENS, createButton, createConfirmButton, createSection, el, setText,
} = await import(`./dom.mjs${VERSION}`);
const { HOME_TAB_ID } = await import(`../lib/config.mjs${VERSION}`);

const STATUS_POLL_MS = 1500;

/** 相对时间：轮询频繁，绝对时间每秒都在跳，反而看不出「最近有没有连过」。 */
const formatAgo = (ts, t) => {
  if (!ts) return t('remote.never');
  const diff = Math.max(0, Date.now() - Number(ts));
  if (diff < 60_000) return t('remote.agoNow');
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return t('remote.agoMinutes', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('remote.agoHours', { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return t('remote.agoDays', { n: days });
  try {
    return new Date(Number(ts)).toLocaleDateString();
  } catch {
    return '—';
  }
};

/**
 * 设备列表本体（不含轮询）。
 *
 * @param {object} options
 * @param {(key:string, values?:object)=>string} options.t 翻译函数
 * @param {(message:string, type?:string)=>void} options.toast 提示条
 * @param {(tokenHash:string)=>Promise<boolean>} options.onRevoke 真正删设备；true = 删成功了
 */
export const createDeviceList = ({ t, toast, onRevoke }) => {
  /** 行容器：只放设备行，空状态那行单独挂在旁边，避免 index 计算把它算进去。 */
  const root = el('div', { display: 'flex', flexDirection: 'column', gap: '6px' });
  const empty = el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.devicesEmpty'));
  /** tokenHash → { root, dot, name, meta, button, device } */
  const rows = new Map();

  const createRow = (device) => {
    const dot = el('span', {
      width: '7px', height: '7px', borderRadius: '50%', flex: '0 0 auto',
      background: 'rgba(127,127,127,0.55)',
    });
    const name = el('span', { fontWeight: '600', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
    const meta = el('span', { fontSize: '10px', opacity: TOKENS.muted });
    const texts = el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 140px', minWidth: '0' },
      el('div', { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' }, dot, name),
      meta);

    const row = { root: null, dot, name, meta, button: null, device };

    const button = createConfirmButton({
      label: t('remote.revoke'),
      confirmLabel: t('remote.revokeConfirm'),
      // 两步确认默认 4 秒，这里放宽一点：删设备是不可逆的，慢一点没关系。
      timeoutMs: 6000,
      onConfirm: async () => {
        const target = row.device; // 用最新一次渲染的字段（名字可能刚被改过）
        button.disabled = true;
        const ok = await onRevoke(target.tokenHash);
        button.disabled = false;
        if (!ok) {
          toast(t('remote.revokeFailed'), 'error');
          return;
        }
        toast(t('remote.revoked', { name: target.deviceName || target.ip || '—' }), 'success');
        // 立刻收掉这一行：等到下一次轮询才消失，会让人以为没点中又去点一次。
        const current = rows.get(target.tokenHash);
        if (current) {
          current.root.remove();
          rows.delete(target.tokenHash);
        }
        empty.style.display = rows.size ? 'none' : 'block';
      },
    });

    row.button = button;
    row.root = el('div', {
      display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center',
      padding: '6px 8px', borderRadius: '8px',
      background: 'var(--folium-surface-2, rgba(127,127,127,0.10))',
    }, texts, button);
    return row;
  };

  /** 用一份新的设备表刷新：新设备补行、旧设备改文本、消失的设备收行。 */
  const render = (devices) => {
    const list = (Array.isArray(devices) ? devices : [])
      .filter((device) => device && typeof device.tokenHash === 'string' && device.tokenHash);
    empty.style.display = list.length ? 'none' : 'block';

    const seen = new Set();
    list.forEach((device, index) => {
      seen.add(device.tokenHash);
      let row = rows.get(device.tokenHash);
      if (!row) {
        row = createRow(device);
        rows.set(device.tokenHash, row);
      }
      row.device = device;
      // connection 由电脑端算好：online=真连着，idle=宽限期内没动静（锁屏被系统冻结，
      // 别谎报离线），offline=真断了。老版本没有这个字段时退回 online 布尔。
      const connection = device.connection
        || (device.online ? 'online' : 'offline');
      row.dot.style.background = connection === 'online'
        ? '#30a46c'
        : connection === 'idle' ? '#d9a05b' : 'rgba(127,127,127,0.55)';
      setText(row.name, device.deviceName || t('remote.deviceUnnamed'));
      setText(row.meta, [
        connection === 'online'
          ? t('remote.devicesOnline')
          : connection === 'idle' ? t('remote.devicesIdle') : t('remote.devicesOffline'),
        device.ip || '—',
        `${t('remote.lastSeen')} ${formatAgo(device.lastSeen, t)}`,
      ].join(' · '));

      // 顺序跟着电脑端的设备表走（按配对时间）。已经是这一格就不动，免得每轮都触发重排。
      const target = root.children[index] ?? null;
      if (target !== row.root) root.insertBefore(row.root, target);
    });

    rows.forEach((row, hash) => {
      if (seen.has(hash)) return;
      row.root.remove();
      rows.delete(hash);
    });
  };

  return { root, empty, render };
};

/**
 * 自带轮询的「已配对设备」区块：给设置面板用（整页那边由 remote-section 统一刷新）。
 *
 * @param {object} options
 * @param {object} options.folium 宿主桥
 * @param {(key:string, values?:object)=>string} options.t
 * @param {(message:string, type?:string)=>void} options.toast
 */
export const createDevicesSection = ({ folium, t, toast }) => {
  const section = createSection(t('remote.devices'), t('remote.devicesHint'));
  const rpc = async (name, ...args) => {
    try {
      return await folium.rpc.call(name, ...args);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };
  const list = createDeviceList({
    t,
    toast,
    onRevoke: async (tokenHash) => {
      const result = await rpc('remote.revoke', tokenHash);
      // 主进程回的是 { ok, status }；老版本可能只回 { ok }，两种都认。
      if (result && result.status) list.render(result.status.devices);
      return Boolean(result?.ok);
    },
  });
  const note = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');

  // 加设备要扫码，二维码在首页整页上：先要一张新码，再把用户送过去，
  // 落地时那张码已经是新的，不用再点一次。
  const addButton = createButton({
    label: t('remote.addDevice'),
    onClick: async () => {
      const result = await rpc('remote.addDevice');
      if (!result?.ok && result?.error === 'not-enabled') toast(t('remote.addDeviceOff'), 'error');
      else if (!result?.ok) toast(t('remote.addDeviceFailed'), 'error');
      try { folium.ui.openHomeTab?.(HOME_TAB_ID); } catch { /* 老宿主没有整页 */ }
    },
  });
  if (typeof folium?.ui?.openHomeTab !== 'function') addButton.style.display = 'none';
  section.body.append(list.root, list.empty, note, addButton);

  let disposed = false;
  let warned = false;
  const refresh = async () => {
    if (disposed) return;
    const status = await rpc('remote.status');
    if (disposed) return;
    // 宿主没这个 rpc（或在设置面板里主进程还没就绪）时回的是 { ok:false, error }：
    // 没有 devices 数组就当读不到，别把「空」画成「还没配对过」。
    if (!status || typeof status !== 'object' || !Array.isArray(status.devices)) {
      if (!warned) {
        warned = true;
        setText(note, t('remote.devicesLoadFailed'));
      }
      return;
    }
    warned = false;
    list.render(status.devices);
    setText(note, status.available === false
      ? t('remote.devicesUnavailable')
      : (status.enabled ? '' : t('remote.devicesServerOff')));
  };

  void refresh();
  const timer = setInterval(() => { void refresh(); }, STATUS_POLL_MS);
  timer.unref?.();

  return {
    root: section.root,
    refresh,
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
};

export default createDevicesSection;

// mods/Just-Enough-Setting/ui/remote-section.mjs
// 首页整页顶部的「手机遥控」区块：开关、二维码、配对码、地址、设备列表。
//
// 所有读写都经 folium.rpc.call 走 main 侧的 remote.* handlers；这里只画界面 + 轮询状态。
// 与面板其余部分一样用 dom.mjs 的手写组件，样式跟随宿主 CSS 变量/TOKENS。

const VERSION = new URL(import.meta.url).search;

const {
  TOKENS, copyText, createButton, createButtonRow, createConfirmButton,
  createSection, createSwitch, createTextInput, el,
} = await import(`./dom.mjs${VERSION}`);
const { renderQr } = await import(`./qr.mjs${VERSION}`);

const STATUS_POLL_MS = 1500;

const formatTime = (ts) => {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleTimeString();
  } catch { return '—'; }
};

/** 组装给手机 App 扫的短 URI：fmp://host:port/code（短到 QR 单块即可容纳）。 */
const pairUri = (status) => (status && status.host && status.port && status.code
  ? `fmp://${status.host}:${status.port}/${status.code}`
  : '');

export const createRemoteSection = ({ folium, t, toast }) => {
  const rpc = async (name, ...args) => {
    try {
      return await folium.rpc.call(name, ...args);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };

  const section = createSection(t('remote.title'), t('remote.subtitle'));
  const root = section.root;
  const body = section.body;
  const cleanups = [];
  let status = null;
  let disposed = false;

  // ---- 开关 ----
  const enableSwitch = createSwitch({
    label: t('remote.enable'),
    description: t('remote.enableHint'),
    checked: false,
    onChange: async (value) => {
      const result = await rpc('remote.setEnabled', value);
      if (result && result.ok) {
        toast(t(value ? 'remote.started' : 'remote.stopped'), 'success');
      } else {
        toast(`${t('remote.startFailed')}: ${result?.error || ''}`, 'error');
      }
      await refresh();
    },
  });

  // ---- 状态行 ----
  const stateText = el('span', { fontWeight: '600' }, '—');
  const addressText = el('code', {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '12px',
    wordBreak: 'break-all',
  }, '—');
  const stateRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' },
    el('span', { opacity: TOKENS.muted }, t('remote.onlineCount')), stateText);

  const copyButton = createButton({
    label: t('remote.copyAddress'),
    onClick: async () => {
      const uri = pairUri(status);
      if (!uri) return;
      const copied = await copyText(uri, copyButton.root);
      toast(copied ? t('message.copied') : t('message.copyFailed'), copied ? 'success' : 'error');
    },
  });

  const altText = el('div', { fontSize: '11px', opacity: TOKENS.muted, wordBreak: 'break-all' }, '');
  const addressRow = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.addressHint')),
    el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }, addressText, copyButton.root),
    altText);

  // ---- 二维码 + 配对码 ----
  const canvas = el('canvas', {
    width: '240px', height: '240px', maxWidth: '100%',
    borderRadius: '10px', background: '#ffffff', display: 'block',
  });
  const qrWrap = el('div', { display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.qrHint')),
    canvas);

  const codeText = el('div', {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '28px', fontWeight: '700', letterSpacing: '6px',
  }, '——————');
  const expireText = el('div', { fontSize: '11px', opacity: TOKENS.muted }, '');
  const refreshButton = createButton({
    label: t('remote.refreshCode'),
    onClick: async () => {
      const result = await rpc('remote.regenerate');
      if (result && result.code) {
        status = { ...(status || {}), ...result };
        renderStatus();
        toast(t('remote.refreshed'), 'success');
      }
    },
  });
  const codeWrap = el('div', { display: 'flex', flexDirection: 'column', gap: '6px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.codeHint')),
    codeText, expireText, refreshButton.root);

  const pairRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'flex-start' },
    qrWrap, codeWrap);

  // ---- 端口设置 ----
  const portInput = createTextInput({
    label: t('remote.port'),
    description: t('remote.portHint'),
    value: '0',
    placeholder: '0',
    type: 'number',
    onChange: () => {},
  });
  const setPortButton = createButton({
    label: t('remote.setPort'),
    onClick: async () => {
      const value = Number(portInput.value || 0);
      const result = await rpc('remote.setPort', value);
      if (result && result.ok) await refresh();
    },
  });
  const portRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'flex-end' },
    portInput.root, setPortButton.root);

  // ---- 设备列表 ----
  const deviceList = el('div', { display: 'flex', flexDirection: 'column', gap: '6px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.devicesEmpty')));

  const renderDevices = () => {
    const devices = Array.isArray(status?.devices) ? status.devices : [];
    deviceList.replaceChildren();
    if (!devices.length) {
      deviceList.append(el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.devicesEmpty')));
      return;
    }
    devices.forEach((device) => {
      const revokeButton = createConfirmButton({
        label: t('remote.revoke'),
        confirmLabel: t('remote.revokeConfirm'),
        onConfirm: async () => {
          const result = await rpc('remote.revoke', device.tokenHash);
          if (result?.ok) {
            toast(t('remote.revoke'), 'success');
            await refresh();
          }
        },
      });
      deviceList.append(el('div', {
        display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center',
        padding: '6px 8px', borderRadius: '8px', background: 'var(--folium-surface-2, rgba(127,127,127,0.10))',
      },
        el('div', { display: 'flex', flexDirection: 'column', gap: '1px', flex: '1 1 140px' },
          el('span', { fontWeight: '600' }, String(device.deviceName || '设备')),
          el('span', { fontSize: '10px', opacity: TOKENS.muted },
            `${device.ip || '—'} · ${t('remote.lastSeen')} ${formatTime(device.lastSeen)}`)),
        revokeButton.root));
    });
  };

  const renderStatus = () => {
    const running = Boolean(status?.running);
    const available = status?.available !== false;
    let stateLabel = t('remote.state.off');
    let color = TOKENS.muted;
    if (!available) { stateLabel = t('remote.state.unavailable'); color = '#e5484d'; }
    else if (running) { stateLabel = t('remote.state.running'); color = '#30a46c'; }
    else if (status?.reason) { stateLabel = `${t('remote.state.error')}: ${status.reason}`; color = '#e5484d'; }
    stateText.textContent = `${stateLabel} · ${status?.online ?? 0}`;
    stateText.style.color = color;

    enableSwitch.setChecked(Boolean(status?.enabled));
    addressText.textContent = pairUri(status) || '—';

    // 备用网卡地址：主地址可能是虚拟网卡（Hyper-V / VMware / Tailscale），手机连不上时手输这些。
    const others = (Array.isArray(status?.addresses) ? status.addresses : [])
      .filter((item) => item && item.address && item.address !== status?.host);
    altText.textContent = others.length
      ? `${t('remote.addresses')}: ${others.map((item) => `${item.address} (${item.name})`).join(' · ')}`
      : '';
    altText.style.display = others.length ? 'block' : 'none';

    const code = status?.code || '';
    codeText.textContent = code ? code.split('').join(' ') : '—— —— ——';
    if (status?.expiresAt && code) {
      const left = Math.max(0, Math.ceil((status.expiresAt - Date.now()) / 1000));
      expireText.textContent = `${t('remote.expiresIn')} ${left} ${t('remote.seconds')}`;
    } else {
      expireText.textContent = '';
    }

    // 二维码：只在开启且有地址时画。
    const uri = pairUri(status);
    canvas.style.display = uri ? 'block' : 'none';
    if (uri) {
      try {
        renderQr(canvas, uri);
      } catch {
        canvas.style.display = 'none';
        toast(t('remote.qrFail'), 'error');
      }
    }
    if (Number.isInteger(status?.port) && document.activeElement !== portInput.input) {
      portInput.setValue(String(status.port));
    }
    renderDevices();
  };

  const refresh = async () => {
    if (disposed) return;
    const next = await rpc('remote.status');
    if (next && typeof next === 'object') {
      status = next;
      renderStatus();
      await refreshExpiredCode();
    }
  };

  // 配对码只有 90 秒。过期后界面还挂着一个「扫了也配对失败」的码，很容易被当成扫码坏了：
  // 这里发现过期就自动换一张新码（3 秒内不重复请求）。
  let lastAutoRefresh = 0;
  const refreshExpiredCode = async () => {
    if (disposed || !status?.enabled || !status?.code) return;
    if (!status.expiresAt || status.expiresAt > Date.now()) return;
    if (Date.now() - lastAutoRefresh < 3000) return;
    lastAutoRefresh = Date.now();
    const result = await rpc('remote.regenerate');
    if (result && result.code) {
      status = { ...status, ...result };
      renderStatus();
    }
  };

  body.append(
    enableSwitch.root,
    stateRow,
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.manualHint')),
    addressRow,
    pairRow,
    portRow,
    el('div', { fontSize: '12px', fontWeight: '600', marginTop: '6px' }, t('remote.devices')),
    deviceList,
  );

  // 初始拉一次状态，然后轮询刷新倒计时/在线数/设备列表。
  void refresh();
  const timer = setInterval(() => { void refresh(); }, STATUS_POLL_MS);
  timer.unref?.();
  cleanups.push(() => clearInterval(timer));

  return {
    root,
    dispose() {
      disposed = true;
      cleanups.splice(0).forEach((cleanup) => {
        try { cleanup(); } catch { /* noop */ }
      });
      root.remove();
    },
  };
};

export default createRemoteSection;

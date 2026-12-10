// mods/Just-Enough-Setting/ui/remote-section.mjs
// 首页整页顶部的「手机遥控」区块：开关、二维码、配对码、地址、设备列表。
//
// 所有读写都经 folium.rpc.call 走 main 侧的 remote.* handlers；这里只画界面 + 轮询状态。
// 与面板其余部分一样用 dom.mjs 的手写组件，样式跟随宿主 CSS 变量/TOKENS。

const VERSION = new URL(import.meta.url).search;

const {
  TOKENS, copyText, createButton, createSection, createSwitch, createTextInput, el, setText,
} = await import(`./dom.mjs${VERSION}`);
const { renderQr } = await import(`./qr.mjs${VERSION}`);
const { createDeviceList } = await import(`./devices.mjs${VERSION}`);

const STATUS_POLL_MS = 1500;

/** 组装给手机扫的二维码内容：http://host:port/pair#code。
 *
 * 以前编码的是 `fmp://host:port/code`：配套 App 自带的扫码器认，但系统相机 / 微信 / 支付宝
 * 扫出来只是一段没人认得的文本，用户根本不知道下一步做什么。改成 http 地址后任何扫码器都能
 * 打开一个落地页：页面先尝试用 fmp:// 把 App 拉起来，拉不起来就给下载按钮与配对码。
 * 配套 App 的扫码器同样认这个地址（解析出 host/port/code 直接配对）。
 */
const pairUri = (status) => (status && status.host && status.port && status.code
  ? `http://${status.host}:${status.port}/pair#${status.code}`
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
  /** 上一轮见过的 tokenHash：用来判断「是不是刚有新设备配上」。null = 还没渲染过。 */
  let knownDevices = null;
  /** 已经画过的配对 URI：1.5 秒一次的轮询不该每次都重新编码一遍二维码。 */
  let renderedUri = '';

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
  // 局域网发现的实况：手机端「局域网」页靠 UDP 广播找这台电脑，绑定失败（防火墙拦了、端口被占）
  // 时这里直接说清楚，比让用户对着「搜不到」猜要好。
  const discoveryText = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');

  const copyButton = createButton({
    label: t('remote.copyAddress'),
    onClick: async () => {
      const uri = pairUri(status);
      if (!uri) return;
      const copied = await copyText(uri, copyButton);
      toast(copied ? t('message.copied') : t('message.copyFailed'), copied ? 'success' : 'error');
    },
  });

  const altText = el('div', { fontSize: '11px', opacity: TOKENS.muted, wordBreak: 'break-all' }, '');
  const addressRow = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.addressHint')),
    el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }, addressText, copyButton),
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
  // 「添加配对设备」：要一张新码。一次配对只消耗一张（用过立刻作废），随时可以再要，
  // 所以多台设备可以连着配——不用先关开关再打开。
  const refreshButton = createButton({
    label: t('remote.addDevice'),
    onClick: async () => {
      const result = await rpc('remote.addDevice');
      if (result?.status) status = result.status;
      if (result?.ok) {
        renderStatus();
        toast(t('remote.addDeviceToast'), 'success');
        // 二维码在页面顶部，手机要扫的是它：滚回去省得用户自己找。
        try { canvas.scrollIntoView?.({ block: 'nearest' }); } catch { /* 老宿主没有 */ }
        return;
      }
      toast(result?.error === 'not-enabled' ? t('remote.addDeviceOff') : t('remote.addDeviceFailed'), 'error');
    },
  });
  const codeWrap = el('div', { display: 'flex', flexDirection: 'column', gap: '6px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.codeHint')),
    codeText, expireText, refreshButton);

  const pairRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '18px', alignItems: 'flex-start' },
    qrWrap, codeWrap);

  // ---- 手机配套 APP 下载 ----
  //
  // 手机上没装 App 的时候，扫码只能在浏览器里看到配对说明；这个按钮让用户直接在电脑上
  // 拿到对应系统的最新版 Release。地址由 main 侧查 GitHub（6 小时缓存，查不到退回 Releases 页），
  // 打开浏览器交给宿主处理（`<a target="_blank">`，模组不碰 window.electron 这类私有桥）。
  const REPO_PAGE = 'https://github.com/minecraftmc22/folia-remote';
  const appLinks = { android: null, ios: null, fetchedAt: 0 };
  let appLinksPending = false;

  const openExternal = (url) => {
    if (!url) return;
    const anchor = el('a', { display: 'none' });
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  };

  const versionLabel = (entry) => (entry && entry.version ? ` · v${entry.version}` : '');

  const downloadRow = el('div', { display: 'none', flexWrap: 'wrap', gap: '8px', alignItems: 'center' });
  const downloadHint = el('div', {
    display: 'none', fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45',
  }, t('remote.downloadHint'));

  /** 两个按钮按拿到的最新版本重画：版本号变了才看得出「点下去是最新版」。 */
  const renderDownloads = () => {
    downloadRow.replaceChildren(
      createButton({
        label: `${t('remote.downloadAndroid')}${versionLabel(appLinks.android)}`,
        onClick: () => openExternal(appLinks.android?.url || `${REPO_PAGE}/releases/latest`),
      }),
      createButton({
        label: `${t('remote.downloadIos')}${versionLabel(appLinks.ios)}`,
        onClick: () => openExternal(appLinks.ios?.url || `${REPO_PAGE}/releases?q=ios-`),
      }),
      createButton({
        label: t('remote.downloadAll'),
        title: t('remote.downloadAllHint'),
        onClick: () => openExternal(`${REPO_PAGE}/releases`),
      }),
    );
  };

  const loadAppLinks = async () => {
    if (appLinksPending) return;
    appLinksPending = true;
    const result = await rpc('remote.appLinks');
    appLinksPending = false;
    if (result?.android) appLinks.android = result.android;
    if (result?.ios) appLinks.ios = result.ios;
    appLinks.fetchedAt = Number(result?.fetchedAt) || 0;
    renderDownloads();
    // 两个平台都没查到版本号 = 没连上 GitHub；按钮仍然能点（退回 Releases 页面），但要说明白。
    if (!appLinks.android?.version && !appLinks.ios?.version) {
      toast(t('remote.downloadFallback'), 'error');
    }
  };

  let downloadsShown = false;
  const downloadButton = createButton({
    label: t('remote.downloadApp'),
    title: t('remote.downloadAppHint'),
    onClick: async () => {
      downloadsShown = !downloadsShown;
      downloadRow.style.display = downloadsShown ? 'flex' : 'none';
      downloadHint.style.display = downloadsShown ? 'block' : 'none';
      downloadButton.textContent = downloadsShown ? t('remote.downloadAppHide') : t('remote.downloadApp');
      if (downloadsShown) await loadAppLinks();
    },
  });
  renderDownloads();

  const downloadBlock = el('div', { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' },
    downloadButton, downloadRow, downloadHint);

  // ---- 端口设置 ----
  //
  // 这个输入框以前会被 1.5 秒一次的轮询「吃掉」输入：判断焦点用的是 document.activeElement，
  // 但整页挂在宿主的 Shadow DOM 里，那里永远返回宿主元素（不是 input），于是每次都判定「没在输入」，
  // 刚敲一个字就被 setValue 改回去。现在两重保险：
  //   - 用 getRootNode().activeElement 取真正的焦点；
  //   - 用户改过（dirty）就不覆盖，直到点「设置端口」或失焦。
  let portDirty = false;

  /** 输入框是不是真的拿着焦点（Shadow DOM 里 document.activeElement 不可信）。 */
  const portFocused = () => {
    const node = portInput.input;
    const scope = node.getRootNode?.();
    const active = scope && 'activeElement' in scope ? scope.activeElement : null;
    return (active ?? document.activeElement) === node;
  };

  const portInput = createTextInput({
    label: t('remote.port'),
    description: t('remote.portHint'),
    value: '0',
    placeholder: '0',
    type: 'number',
    onChange: () => { portDirty = true; },
    onEnter: () => { void applyPort(); },
  });
  // 失焦且没提交：放弃草稿，回到电脑端的真值（不然会一直挂着一个没生效的数字）。
  portInput.input.addEventListener('blur', () => {
    portDirty = false;
    void refresh();
  });

  const setPortButton = createButton({
    label: t('remote.setPort'),
    onClick: () => { void applyPort(); },
  });

  /** 提交端口：电脑端会按新端口原地重启（以前只停不起，开关亮着却连不上）。 */
  async function applyPort() {
    const raw = String(portInput.value ?? '').trim();
    const value = raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      toast(t('remote.portInvalid'), 'error');
      return;
    }
    setPortButton.disabled = true;
    const result = await rpc('remote.setPort', value);
    setPortButton.disabled = false;
    if (result?.status) {
      status = result.status;
      portDirty = false;
      renderStatus();
    }
    if (result && result.ok) {
      // 服务起来了但没能用上填的端口：如实说改成哪个了，别让用户以为 1919 生效了。
      const fb = result.status?.portFallback;
      toast(fb
        ? t('remote.portFallbackShort', { requested: fb.requested, actual: fb.actual })
        : t('remote.portApplied', { port: result.port || 0 }), fb ? 'info' : 'success');
      await refresh();
      return;
    }
    toast(`${t('remote.portFailed')}: ${result?.error || ''}`, 'error');
  }

  const portRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'flex-end' },
    portInput.root, setPortButton);

  // 固定端口被系统保留/占用时，服务会自动改用系统分配的端口。这里如实说明，
  // 不然用户会对着「填了 1919、二维码里却是 5xxxx」发懵。
  const portNotice = el('div', {
    fontSize: '11px',
    lineHeight: '1.5',
    padding: '6px 8px',
    borderRadius: '8px',
    border: TOKENS.border,
    background: TOKENS.soft,
    color: '#e2a336',
    display: 'none',
  }, '');

  // ---- 设备列表 ----
  // 行由 devices.mjs 按 tokenHash 复用：这里每 1.5 秒刷一次状态，重建的话「移除 → 确认移除」
  // 会一直被打断，永远点不到第二下。
  const devices = createDeviceList({
    t,
    toast,
    onRevoke: async (tokenHash) => {
      const result = await rpc('remote.revoke', tokenHash);
      // 删完立刻按新表重画（含标题上的数量），不等下一轮轮询。
      if (result?.status) renderDeviceList(result.status.devices);
      return Boolean(result?.ok);
    },
    // 断开连接（保留配对）：手机端会收到 kind=disconnected，停在未连接等用户手动连回来。
    onDisconnect: async (tokenHash) => {
      const result = await rpc('remote.disconnect', tokenHash);
      if (result?.status) renderDeviceList(result.status.devices);
      return { ok: Boolean(result?.ok), closed: Number(result?.closed) || 0 };
    },
    // 备注：只写电脑端设备表，不动 token；返回后按新表重画，备注立刻出现在行里。
    onNote: async (tokenHash, note) => {
      const result = await rpc('remote.note', { tokenHash, note });
      if (result?.status) renderDeviceList(result.status.devices);
      return Boolean(result?.ok);
    },
  });
  const deviceBlock = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' }, devices.root, devices.empty);
  const devicesTitle = el('div', { fontSize: '12px', fontWeight: '600', marginTop: '6px' }, t('remote.devices'));

  /** 画设备表 + 标题：删掉最后一台时不用往下扫列表才知道是不是空了。 */
  function renderDeviceList(list) {
    const rows = Array.isArray(list) ? list : [];
    devices.render(rows);
    setText(devicesTitle, rows.length
      ? `${t('remote.devices')} · ${t('remote.deviceCount', { n: rows.length })}`
      : t('remote.devices'));
  }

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

    // 发现只在服务真的在跑时才有意义；绑不上就说明「手机搜不到这台电脑」，如实写出来。
    setText(discoveryText, !running ? '' : (status?.discovery === false
      ? t('remote.discoveryOff')
      : t('remote.discoveryOn')));
    discoveryText.style.display = running ? 'block' : 'none';

    // 端口回退：地址 / 二维码用的是实际端口，输入框仍显示用户配置的那个值。
    const fallback = status?.portFallback || null;
    if (fallback && Number.isInteger(fallback.requested)) {
      setText(portNotice, t('remote.portFallback', {
        requested: fallback.requested,
        actual: fallback.actual,
        reason: fallback.reason || 'EACCES',
      }));
      portNotice.style.display = 'block';
    } else {
      portNotice.style.display = 'none';
    }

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

    // 二维码：只在开启且有地址时画；URI 没变就不重画（编码 + 逐格绘制，没必要每秒来一遍）。
    const uri = pairUri(status);
    canvas.style.display = uri ? 'block' : 'none';
    if (!uri) {
      renderedUri = '';
    } else if (uri !== renderedUri) {
      try {
        renderQr(canvas, uri);
        renderedUri = uri;
      } catch {
        renderedUri = '';
        canvas.style.display = 'none';
        toast(t('remote.qrFail'), 'error');
      }
    }
    if (Number.isInteger(status?.port) && !portDirty && !portFocused()) {
      // 发生回退时继续显示用户配置的值，别把临时端口写成「当前端口」（那是本次会话专用的）。
      portInput.setValue(String(fallback?.requested ?? status.port));
    }
    const list = Array.isArray(status?.devices) ? status.devices : [];
    renderDeviceList(list);
    // 手机刚配上：面板上给一句，不然只有设备表里悄悄多一行。
    // 第一次渲染不算（那是「本来就已经配对过的」，不该冒提示）。
    if (knownDevices) {
      const added = list.find((device) => !knownDevices.has(device.tokenHash));
      if (added) toast(t('remote.paired', { name: added.deviceName || added.ip || '—' }), 'success');
    }
    knownDevices = new Set(list.map((device) => device.tokenHash));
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
    discoveryText,
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('remote.manualHint')),
    addressRow,
    pairRow,
    downloadBlock,
    portRow,
    portNotice,
    devicesTitle,
    deviceBlock,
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
